/**
 * THE CDP ENGINE — the primary browser-control interface, and the ONLY place `chrome.debugger` is called.
 *
 * WHAT IT OWNS
 *   - attaching to a tab and detaching from it, with a LEASE COUNT so two executions sharing a tab do not
 *     tear each other's session down;
 *   - sending one CDP command to one target (and, when a flattened child session exists, to that session);
 *   - receiving CDP events and routing them to the listeners that asked for them;
 *   - an explicit COMMAND ALLOWLIST. `chrome.debugger` does not expose every CDP domain, and this engine
 *     refuses an unknown or unsupported method by name instead of forwarding it and hoping.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   - it never enables a domain by itself: `cdp/Domains.js` owns enable/disable with reference counts,
 *     and only enables what a live execution or a declared subscription actually asked for;
 *   - it never exposes raw debugger access to a page. A payload reaches it only through `IFY.cdp`, which
 *     validates the method again and requires the manifest to declare the capability.
 *
 * ATTACHMENT IS DEMAND-DRIVEN. The normal lifecycle of a matching page is: attach → inject → detach. The
 * debugger banner therefore does not follow the operator around, and no CDP domain is left enabled.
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
 * THE DOMAINS A PAYLOAD MAY COMMAND. Wider than the subscription set on purpose: `Input` and `Emulation`
 * are page-interaction commands a payload needs (`Input.dispatchMouseEvent`, `Input.insertText`), and they
 * expose no event stream for a listener to own.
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

/** Maps a Chrome refusal to one of this runtime's stable codes. */
function mapError(error, fallback = ERRORS.debugger_unavailable) {
  const message = String(error?.message ?? error ?? 'the debugger refused the operation');
  if (/another debugger|already attached|debugger is already/i.test(message)) {
    return new IFYError(ERRORS.debugger_busy, `another debugger is attached to this tab (${message})`);
  }
  if (/no tab with given id|no target|not attached|detached/i.test(message)) {
    return new IFYError(ERRORS.target_gone, message);
  }
  if (/cannot access|chrome:\/\//i.test(message)) {
    return new IFYError(ERRORS.debugger_unavailable, message);
  }
  return new IFYError(fallback, message);
}


export class Engine {
  /**
   * @param {object} options
   * @param {object} [options.chrome]
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ chrome = globalThis.chrome, log = () => {} } = {}) {
    this.chrome = chrome;
    this.log = log;
    /** tabId -> { leases, attachedAt, reasons:Set } */
    this.attachments = new Map();
    /** `${tabId}:${sessionId ?? ''}:${method}` -> Set<{ owner, handler }> */
    this.listeners = new Map();
    /** Handlers for every CDP event, registered once. */
    this.handlers = new Set();
    this.detachHandlers = new Set();
    this.installed = false;
  }

  /** Installs the Chrome event listeners once per worker life. */
  install() {
    if (this.installed === true) return this;
    this.installed = true;
    this.chrome?.debugger?.onEvent?.addListener((source, method, params) => {
      this.dispatch(source, method, params);
    });
    this.chrome?.debugger?.onDetach?.addListener((source, reason) => {
      const tabId = Number(source?.tabId);
      this.attachments.delete(tabId);
      this.purge(tabId);
      this.log('debugger-detached', `tab=${tabId} reason=${reason}`);
      for (const handler of this.detachHandlers) {
        try {
          handler({ tabId, reason });
        } catch (error) {
          this.log('detach-handler-failed', error?.message ?? String(error));
        }
      }
    });
    return this;
  }

  /** Whether this engine currently holds a session for one tab. */
  attached(tabId) {
    return this.attachments.has(Number(tabId));
  }

  /**
   * Takes one lease on a tab, attaching only on the first.
   *
   * @returns {Promise<{ok: boolean, attached?: boolean, reused?: boolean, error?: string, message?: string}>}
   */
  async lease(tabId, { reason = 'execution' } = {}) {
    this.install();
    const id = Number(tabId);
    if (!Number.isInteger(id) || id < 0) {
      return { ok: false, error: ERRORS.invalid_request, message: 'a debugger lease needs a tab id' };
    }

    const existing = this.attachments.get(id);
    if (existing) {
      existing.leases += 1;
      existing.reasons.add(reason);
      return { ok: true, attached: true, reused: true };
    }

    try {
      await this.chrome.debugger.attach({ tabId: id }, '1.3');
    } catch (error) {
      const mapped = mapError(error);
      this.log('attach-failed', `tab=${id} ${mapped.code}: ${mapped.message}`);
      return { ok: false, error: mapped.code, message: mapped.message };
    }

    this.attachments.set(id, { leases: 1, attachedAt: Date.now(), reasons: new Set([reason]) });
    this.log('attached', `tab=${id} reason=${reason}`);
    return { ok: true, attached: true, reused: false };
  }

  /** Gives one lease back. The tab is detached when the last lease is gone. */
  async release(tabId, { reason = 'release' } = {}) {
    const id = Number(tabId);
    const existing = this.attachments.get(id);
    if (!existing) return { ok: true, detached: false };
    existing.leases -= 1;
    existing.reasons.delete(reason);
    if (existing.leases > 0) return { ok: true, detached: false, leases: existing.leases };
    return this.detach(id);
  }

  /** Detaches unconditionally (a stop, a closed tab, a failed execution). */
  async detach(tabId) {
    const id = Number(tabId);
    if (!this.attachments.has(id)) return { ok: true, detached: false };
    this.attachments.delete(id);
    this.purge(id);
    try {
      await this.chrome.debugger.detach({ tabId: id });
      this.log('detached', `tab=${id}`);
      return { ok: true, detached: true };
    } catch (error) {
      // A tab that closed itself is already detached; that is not a failure.
      this.log('detach-refused', `tab=${id} ${error?.message ?? error}`);
      return { ok: true, detached: false, message: String(error?.message ?? error) };
    }
  }

  /** Detaches every tab (a runtime stop). */
  async detachAll() {
    const tabs = [...this.attachments.keys()];
    for (const tabId of tabs) await this.detach(tabId);
    return { ok: true, detached: tabs.length };
  }

  /**
   * Sends one allowlisted CDP command.
   *
   * EVERY CALL IS BOUNDED. `chrome.debugger.sendCommand` can fail to answer at all while a target is
   * replacing its document (a redirect in flight was measured doing exactly that), and a caller that awaits
   * forever stops injecting into that tab for the rest of the session. The timeout turns a stuck target into
   * a reported failure the injector can recover from.
   *
   * @throws {IFYError} `unsupported_command` for a method outside the allowlist, `target_gone` when the
   *         session is gone, `debugger_unavailable` for anything else Chrome refuses.
   */
  async send(tabId, method, params = {}, sessionId = null, timeoutMs = 15000) {
    if (!supported(method)) {
      throw new IFYError(ERRORS.unsupported_command, `"${method}" is not a command this runtime supports`);
    }
    const id = Number(tabId);
    if (!this.attachments.has(id)) {
      throw new IFYError(ERRORS.debugger_unavailable, `no debugger session is attached to tab ${id}`);
    }
    try {
      let timer = null;
      const timeout = new Promise((resolveSlow, rejectSlow) => {
        timer = setTimeout(() => {
          rejectSlow(new IFYError(ERRORS.target_gone, `${method} did not answer in ${timeoutMs} ms`));
        }, timeoutMs);
        timer?.unref?.();
      });
      try {
        const answer = await Promise.race([
          this.chrome.debugger.sendCommand({ tabId: id, ...(sessionId ? { sessionId } : {}) }, method, params),
          timeout
        ]);
        return answer ?? {};
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      throw mapError(error);
    }
  }

  /** Installs a page-world binding (page → worker). The binding is Chrome's, not the payload's. */
  async binding(tabId, name, sessionId = null) {
    return this.send(tabId, 'Runtime.addBinding', { name }, sessionId);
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
        this.log('event-handler-failed', error?.message ?? String(error));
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
        this.log('listener-failed', `${entry.owner} ${method}: ${error?.message ?? error}`);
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
        leases: record.leases,
        attachedAt: record.attachedAt,
        reasons: [...record.reasons]
      })),
      listeners: [...this.listeners.entries()].map(([key, set]) => ({
        key,
        owners: [...set].map((entry) => entry.owner)
      }))
    };
  }
}

