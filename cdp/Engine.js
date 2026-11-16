/**
 * THE CDP ENGINE — the debugger lifecycle manager, and the ONLY place `chrome.debugger` is called.
 *
 * WHAT IT OWNS
 *   - the ATTACHMENT STATE of a Chrome target and the CONSUMERS keeping it attached. A target is attached on
 *     the first consumer and detached when the last one releases it. Nothing attaches at extension startup,
 *     at session startup, at payload synchronization, at injection, or because a payload is running: the
 *     first operation that genuinely needs CDP acquires a consumer.
 *   - concurrent attach requests: two operations needing the same tab SHARE one `chrome.debugger.attach`,
 *     and one release never detaches a target another consumer is still using.
 *   - sending one allowlisted CDP command to one target (or its flattened child session), bounded, with the
 *     command settled by a structured error when the target goes away underneath it;
 *   - receiving CDP events and routing them to the listeners that asked for them;
 *   - an explicit COMMAND ALLOWLIST. `chrome.debugger` does not expose every CDP domain, so an unknown or
 *     unsupported method is refused BY NAME instead of being forwarded in hope.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   - it never enables a domain by itself: `cdp/Domains.js` owns enable/disable with reference counts;
 *   - it never exposes debugger access to a page: a payload reaches it only through `IFY.cdp`, which checks
 *     the manifest capability first;
 *   - it never evaluates payload code. Injection and the IFY request lane are served by `bridge/`, which
 *     holds no debugger at all and is what makes a payload run with the debugger detached.
 */

import { IFYError } from '../core/Errors.js';
import { ERRORS } from '../core/Protocol.js';

/** The CDP methods this runtime will send. Everything else is refused explicitly. */
export const COMMANDS = Object.freeze({
  Runtime: ['enable', 'disable', 'evaluate', 'callFunctionOn', 'addBinding', 'releaseObject', 'getProperties'],
  Page: ['enable', 'disable', 'navigate', 'reload', 'getFrameTree', 'getNavigationHistory', 'bringToFront', 'captureScreenshot'],
  DOM: ['enable', 'disable', 'getDocument', 'querySelector', 'querySelectorAll', 'getOuterHTML', 'describeNode'],
  Network: ['enable', 'disable', 'getAllCookies', 'getCookies', 'setCookie'],
  Log: ['enable', 'disable'],
  Console: ['enable', 'disable'],
  Input: ['dispatchMouseEvent', 'dispatchKeyEvent', 'insertText'],
  Emulation: ['setDeviceMetricsOverride', 'clearDeviceMetricsOverride', 'setTimezoneOverride', 'setUserAgentOverride'],
  Target: ['getTargets', 'attachToTarget', 'detachFromTarget', 'setAutoAttach', 'setDiscoverTargets']
});

/** The domains this runtime will ENABLE for a payload subscription (each has `enable`/`disable`). */
export const DOMAINS = Object.freeze(['Runtime', 'Page', 'DOM', 'Network', 'Log']);

/**
 * THE DOMAINS A PAYLOAD MAY COMMAND. Wider than the subscription set on purpose: `Input` and `Emulation` are
 * page-interaction commands a payload needs (`Input.dispatchMouseEvent`, `Input.insertText`), and they expose
 * no event stream for a listener to own.
 */
export const COMMAND_DOMAINS = Object.freeze([...DOMAINS, 'Input', 'Emulation']);

/** The domains a payload may subscribe to — the ones that actually emit events worth owning. */
export const EVENT_DOMAINS = DOMAINS;

/** Whether a method is in the allowlist. Never guesses from the prefix alone. */
export function supported(method) {
  if (typeof method !== 'string') return false;
  const dot = method.indexOf('.');
  if (dot <= 0) return false;
  const domain = method.slice(0, dot);
  const command = method.slice(dot + 1);
  const list = COMMANDS[domain];
  return Array.isArray(list) && list.includes(command);
}

/** The domain a method belongs to. */
export function domainOf(method) {
  const dot = typeof method === 'string' ? method.indexOf('.') : -1;
  return dot > 0 ? method.slice(0, dot) : null;
}

/**
 * Maps a Chrome refusal to ONE of this runtime's structured codes. The distinctions matter: a payload author
 * reacts differently to "the target is closed" than to "another debugger owns this tab".
 */
export function mapError(error, fallback = ERRORS.cdp_command_failed) {
  const message = String(error?.message ?? error ?? 'the debugger refused the operation');
  if (error?.code === ERRORS.cdp_detached || /not attached|detached|session not found|Session closed/i.test(message)) {
    return new IFYError(ERRORS.cdp_detached, message);
  }
  if (/another debugger|already attached|debugger is already/i.test(message)) {
    return new IFYError(ERRORS.cdp_attach_failed, `another debugger is attached to this tab (${message})`, {
      reason: 'busy'
    });
  }
  if (/no tab with given id|no target|target closed|has been closed|Cannot find/i.test(message)) {
    return new IFYError(ERRORS.cdp_target_closed, message);
  }
  if (/cannot access|chrome:\/\/|not allowed|permission/i.test(message)) {
    return new IFYError(ERRORS.cdp_permission_denied, message);
  }
  return new IFYError(fallback, message);
}

/** The total number of acquisitions on a record. */
const total = (record) => [...(record?.consumers?.values() ?? [])].reduce((sum, count) => sum + count, 0);

export class Engine {
  /**
   * @param {object} options
   * @param {object} [options.chrome]
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ chrome = globalThis.chrome, log = () => {} } = {}) {
    this.chrome = chrome;
    this.log = log;
    /**
     * tabId -> { tabId, consumers: Map<owner, count>, attachedAt, attaching, reason }
     *
     * `consumers` is the ONLY thing that keeps a target attached. A record is removed together with the
     * attachment, so `attachments.has(tabId)` is exactly "this engine holds a live CDP session".
     */
    this.attachments = new Map();
    /** `${tabId}:${sessionId ?? ''}:${method}` -> Set<{ owner, handler }> */
    this.listeners = new Map();
    /** Handlers for every CDP event, registered once. */
    this.handlers = new Set();
    this.detachHandlers = new Set();
    /**
     * commandId -> { tabId, method, reject }. A command in flight is settled explicitly when the target is
     * detached underneath it, so a caller receives `cdp_detached` instead of an unexplained Chrome string.
     */
    this.pending = new Map();
    this.commandSeq = 0;
    this.installed = false;
  }

  /** Installs the Chrome listeners ONCE per worker life. */
  install() {
    if (this.installed === true) return this;
    this.installed = true;
    this.chrome?.debugger?.onEvent?.addListener((source, method, params) => {
      this.dispatch(source, method, params);
    });
    this.chrome?.debugger?.onDetach?.addListener((source, reason) => {
      this.unexpected(source, reason);
    });
    return this;
  }

  /** Whether this engine currently holds a session for one tab. */
  attached(tabId) {
    return this.attachments.has(Number(tabId));
  }

  /** The consumers of one target, for status and diagnostics. */
  consumers(tabId) {
    const record = this.attachments.get(Number(tabId));
    return [...(record?.consumers?.entries() ?? [])].map(([owner, count]) => ({ owner, count }));
  }

  /**
   * ACQUIRES one CDP consumer on a target, attaching only when no session exists.
   *
   * Concurrent acquisitions SHARE one attach: the second caller awaits the first caller's promise instead of
   * starting a second `chrome.debugger.attach` (which Chrome would refuse as "already attached", turning an
   * operation that is about to succeed into a failure).
   *
   * @returns {Promise<{ok: true, attached: true, reused: boolean, consumers: number}|{ok: false, error: string, message: string}>}
   */
  async acquire(tabId, { owner = null, reason = 'cdp' } = {}) {
    this.install();
    const id = Number(tabId);
    if (!Number.isInteger(id) || id < 0) {
      return { ok: false, error: ERRORS.invalid_request, message: 'a debugger consumer needs a tab id' };
    }
    const wanted = String(owner ?? reason);

    let record = this.attachments.get(id);
    if (!record) {
      record = { tabId: id, consumers: new Map(), attachedAt: null, attaching: null, reason };
      this.attachments.set(id, record);
    }

    let reused = true;
    if (record.attaching) {
      const joined = await record.attaching;
      if (joined.ok !== true) return joined;
    } else if (record.attachedAt === null) {
      reused = false;
      const attempt = this.attach(id, reason);
      record.attaching = attempt;
      let settled = null;
      try {
        settled = await attempt;
      } finally {
        if (record.attaching === attempt) record.attaching = null;
      }
      if (settled?.ok !== true) {
        if (this.attachments.get(id) === record && record.attachedAt === null && total(record) === 0) {
          this.attachments.delete(id);
        }
        return settled ?? { ok: false, error: ERRORS.cdp_attach_failed, message: 'the debugger did not attach' };
      }
    }

    const live = this.attachments.get(id);
    if (!live || live.attachedAt === null) {
      return { ok: false, error: ERRORS.cdp_detached, message: 'the debugger session ended before it was used' };
    }

    live.consumers.set(wanted, (live.consumers.get(wanted) ?? 0) + 1);
    this.log('cdp.consumer.acquire', `tab=${id} owner=${wanted} consumers=${total(live)} reason=${reason}`);
    return { ok: true, attached: true, reused, consumers: total(live) };
  }

  /** The attach itself. Resolves to the same shape `acquire` returns, and never throws. */
  async attach(tabId, reason) {
    this.log('cdp.attach.start', `tab=${tabId} reason=${reason}`);
    try {
      await this.chrome.debugger.attach({ tabId }, '1.3');
    } catch (error) {
      const mapped = mapError(error, ERRORS.cdp_attach_failed);
      const refusal = {
        ok: false,
        error: mapped.code === ERRORS.cdp_detached ? ERRORS.cdp_attach_failed : mapped.code,
        message: mapped.message
      };
      this.log('cdp.attach.failed', `tab=${tabId} ${refusal.error}: ${refusal.message}`);
      return refusal;
    }
    const record = this.attachments.get(tabId);
    if (!record) {
      // The target went away while the attach was in flight (a closed tab, DevTools opening). The session is
      // not usable; a later request may attach again.
      this.log('cdp.attach.failed', `tab=${tabId} cdp_detached: the target went away during the attach`);
      return { ok: false, error: ERRORS.cdp_detached, message: 'the target went away during the attach' };
    }
    record.attachedAt = Date.now();
    record.reason = reason;
    this.log('cdp.attach.success', `tab=${tabId} reason=${reason}`);
    return { ok: true, attached: true, reused: false };
  }

  /**
   * RELEASES one consumer. The target detaches only when NO consumer remains — one operation ending never
   * pulls the session from under another.
   */
  async release(tabId, { owner = null, reason = 'release' } = {}) {
    const id = Number(tabId);
    const record = this.attachments.get(id);
    if (!record) return { ok: true, detached: false, consumers: 0, leases: 0 };

    const key = String(owner ?? reason);
    const held = record.consumers.get(key) ?? 0;
    if (held > 1) record.consumers.set(key, held - 1);
    else record.consumers.delete(key);
    const remaining = total(record);
    this.log('cdp.consumer.release', `tab=${id} owner=${key} consumers=${remaining} reason=${reason}`);
    if (remaining > 0) return { ok: true, detached: false, consumers: remaining, leases: remaining };

    // An attach still in flight must settle before the detach, or the two would race.
    if (record.attaching) await record.attaching.catch(() => {});
    const again = this.attachments.get(id);
    if (!again) return { ok: true, detached: false, consumers: 0, leases: 0 };
    if (total(again) > 0) return { ok: true, detached: false, consumers: total(again), leases: total(again) };
    const detached = await this.detach(id, { reason });
    return { ...detached, consumers: 0, leases: 0 };
  }

  /**
   * THE LEASE — one acquisition named by its reason.
   *
   * `lease`/`release` are a real, useful API for a caller that holds a target for a while; they are a thin
   * alias over the consumer model, so a lease count and a consumer count cannot disagree.
   */
  async lease(tabId, { reason = 'lease' } = {}) {
    const result = await this.acquire(tabId, { owner: reason, reason });
    return result.ok === true ? { ...result, leases: result.consumers } : result;
  }

  /**
   * Detaches one target. Unconditional by design (a stop, a closed tab, a failed session); a caller that must
   * respect other consumers uses `release`.
   */
  async detach(tabId, { reason = 'detach' } = {}) {
    const id = Number(tabId);
    const record = this.attachments.get(id);
    if (!record) {
      this.purge(id);
      return { ok: true, detached: false };
    }
    this.log('cdp.detach.start', `tab=${id} reason=${reason}`);
    this.attachments.delete(id);
    this.purge(id);
    this.settle(reason === 'target_closed' ? ERRORS.cdp_target_closed : ERRORS.cdp_detached, id);
    try {
      await this.chrome.debugger.detach({ tabId: id });
      this.log('cdp.detach.success', `tab=${id} reason=${reason}`);
    } catch {
      // A tab that closed itself is already detached; that is not a failure of this release.
      this.log('cdp.detach.success', `tab=${id} reason=${reason} (Chrome had already dropped it)`);
    }
    /**
     * EVERY DETACH INVALIDATES THE TARGET'S CDP STATE — domain reference counts included. A new session
     * starts with no domain enabled, so a bookkeeping entry that survived would make the next
     * `Network.enable` look unnecessary and the next command fail on a domain that is not enabled. The
     * listeners that asked for this are told, and they purge what belongs to the target.
     */
    for (const handler of this.detachHandlers) {
      try {
        handler({ tabId: id, reason, consumers: 0, expected: true });
      } catch (error) {
        this.log('cdp.detach.handler.failed', error?.message ?? String(error));
      }
    }
    return { ok: true, detached: true };
  }

  /** Detaches every target (a runtime stop). */
  async detachAll(reason = 'runtime_stopped') {
    const tabs = [...this.attachments.keys()];
    for (const tabId of tabs) await this.detach(tabId, { reason });
    return { ok: true, detached: tabs.length };
  }

  /**
   * A target that is GONE (the tab closed). Pending commands settle with `cdp_target_closed` and the session
   * is dropped; a later request for the same tab id (Chrome reuses them) attaches cleanly.
   */
  async targetClosed(tabId) {
    const id = Number(tabId);
    this.log('cdp.target.closed', `tab=${id}`);
    this.settle(ERRORS.cdp_target_closed, id);
    return this.detach(id, { reason: 'target_closed' });
  }

  /** Chrome dropped the session itself (DevTools opened, the tab crashed, the page closed it). */
  unexpected(source, reason) {
    const tabId = Number(source?.tabId);
    const record = this.attachments.get(tabId) ?? null;
    this.attachments.delete(tabId);
    this.purge(tabId);
    this.log('cdp.detach.unexpected', `tab=${tabId} reason=${reason ?? 'unknown'} consumers=${total(record)}`);
    this.settle(ERRORS.cdp_detached, tabId);
    for (const handler of this.detachHandlers) {
      try {
        handler({ tabId, reason: reason ?? null, consumers: total(record) });
      } catch (error) {
        this.log('cdp.detach.handler.failed', error?.message ?? String(error));
      }
    }
    return { ok: true };
  }

  /** Settles every command in flight for one tab (a detach, a closed target). */
  settle(code, tabId = null) {
    let rejected = 0;
    for (const [commandId, entry] of this.pending.entries()) {
      if (tabId !== null && entry.tabId !== Number(tabId)) continue;
      this.pending.delete(commandId);
      rejected += 1;
      try {
        entry.reject(new IFYError(code, `${entry.method} was interrupted: the debugger session ended`));
      } catch {
        // The caller attached no handler.
      }
    }
    return rejected;
  }

  /**
   * Sends one allowlisted CDP command.
   *
   * EVERY CALL IS BOUNDED. `chrome.debugger.sendCommand` can fail to answer at all while a target replaces
   * its document, and a caller that awaits forever stops every later operation on that tab. The command is
   * also TRACKED, so a detach settles it with a structured code instead of leaving it to its own timeout.
   */
  async send(tabId, method, params = {}, sessionId = null, timeoutMs = 15000) {
    if (!supported(method)) {
      throw new IFYError(ERRORS.unsupported_command, `"${method}" is not a command this runtime supports`);
    }
    const id = Number(tabId);
    if (!this.attachments.has(id)) {
      throw new IFYError(ERRORS.cdp_detached, `no debugger session is attached to tab ${id}`);
    }

    this.commandSeq += 1;
    const commandId = this.commandSeq;
    this.log('cdp.command.start', `tab=${id} ${method} cmd=${commandId}${sessionId ? ` session=${sessionId}` : ''}`);

    let timer = null;
    const timeout = new Promise((_resolve, rejectSlow) => {
      timer = setTimeout(() => {
        rejectSlow(new IFYError(ERRORS.cdp_command_failed, `${method} did not answer in ${timeoutMs} ms`));
      }, timeoutMs);
      timer?.unref?.();
    });

    const tracked = new Promise((_resolve, rejectTracked) => {
      this.pending.set(commandId, { tabId: id, method, reject: rejectTracked });
    });
    // A tracked command that settles after the race resolved must not become an unhandled rejection.
    tracked.catch(() => {});

    try {
      const answer = await Promise.race([
        this.chrome.debugger.sendCommand({ tabId: id, ...(sessionId ? { sessionId } : {}) }, method, params),
        timeout,
        tracked
      ]);
      this.log('cdp.command.success', `tab=${id} ${method} cmd=${commandId}`);
      return answer ?? {};
    } catch (error) {
      const mapped = mapError(error, ERRORS.cdp_command_failed);
      this.log('cdp.command.failed', `tab=${id} ${method} cmd=${commandId} ${mapped.code}: ${mapped.message}`);
      throw mapped;
    } finally {
      clearTimeout(timer);
      this.pending.delete(commandId);
    }
  }

  /** Registers one CDP event listener for an owner. The same owner may listen twice for one method. */
  listen({ tabId, method, owner, handler, sessionId = null }) {
    const key = `${Number(tabId)}:${sessionId ?? ''}:${method}`;
    const set = this.listeners.get(key) ?? new Set();
    set.add({ owner: String(owner ?? 'unknown'), handler });
    this.listeners.set(key, set);
    return { ok: true, key, listeners: set.size };
  }

  /** Removes one owner's listeners for a tab (optionally one method). Other owners are untouched. */
  unlisten({ tabId, method = null, owner, sessionId = null }) {
    const id = Number(tabId);
    let removed = 0;
    for (const [key, set] of this.listeners.entries()) {
      const [tab, session, name] = key.split(':');
      if (Number(tab) !== id) continue;
      if (method !== null && name !== method) continue;
      if (sessionId !== null && session !== String(sessionId)) continue;
      for (const entry of [...set]) {
        if (entry.owner !== String(owner)) continue;
        set.delete(entry);
        removed += 1;
      }
      if (set.size === 0) this.listeners.delete(key);
    }
    return { ok: true, removed };
  }

  /** Removes every listener one owner has, on every tab (an execution ended). */
  releaseOwner(owner) {
    const wanted = String(owner);
    let removed = 0;
    for (const [key, set] of this.listeners.entries()) {
      for (const entry of [...set]) {
        if (entry.owner !== wanted) continue;
        set.delete(entry);
        removed += 1;
      }
      if (set.size === 0) this.listeners.delete(key);
    }
    return { ok: true, removed };
  }

  /** Removes every listener for one tab (a detach, a closed tab). */
  purge(tabId) {
    const id = Number(tabId);
    let removed = 0;
    for (const [key, set] of this.listeners.entries()) {
      const tab = Number(key.split(':')[0]);
      if (tab !== id) continue;
      removed += set.size;
      this.listeners.delete(key);
    }
    return { ok: true, removed };
  }

  /** Routes one CDP event to the listeners that asked for it. */
  dispatch(source, method, params) {
    const tabId = Number(source?.tabId);
    const sessionId = source?.sessionId ?? null;
    for (const handler of this.handlers) {
      try {
        handler({ tabId, sessionId, method, params, source });
      } catch (error) {
        this.log('cdp.event.handler.failed', error?.message ?? String(error));
      }
    }
    const key = `${tabId}:${sessionId ?? ''}:${method}`;
    const set = this.listeners.get(key);
    if (!set) return 0;
    let delivered = 0;
    for (const entry of [...set]) {
      try {
        entry.handler({ tabId, sessionId, method, params });
        delivered += 1;
      } catch (error) {
        this.log('cdp.listener.failed', `${entry.owner} ${method}: ${error?.message ?? error}`);
      }
    }
    return delivered;
  }

  /** Subscribes to every CDP event (target tracking). Returns an unsubscribe. */
  onEvent(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Subscribes to a debugger detach. Returns an unsubscribe. */
  onDetach(handler) {
    this.detachHandlers.add(handler);
    return () => this.detachHandlers.delete(handler);
  }

  /** The options page's non-secret view. */
  state() {
    return {
      attached: [...this.attachments.entries()].map(([tabId, record]) => ({
        tabId,
        consumers: total(record),
        owners: [...record.consumers.keys()],
        attachedAt: record.attachedAt,
        reason: record.reason ?? null,
        attaching: record.attaching !== null
      })),
      commands: this.pending.size,
      listeners: [...this.listeners.entries()].map(([key, set]) => ({
        key,
        owners: [...set].map((entry) => entry.owner)
      }))
    };
  }
}
