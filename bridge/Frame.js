/**
 * FRAME — the page operations adapter a payload's execution is served by.
 *
 * TWO LANES, AND THE SPLIT IS THE WHOLE POINT:
 *
 *   DOM and the document url   → the page. The operation is sent over the bridge to the facade, which runs it
 *                                with `document`. No debugger, no CDP domain, no attachment.
 *   navigation                 → CDP. `Page.navigate` / `Page.reload` are browser-level commands, so this
 *                                class acquires ONE CDP consumer, sends the command, and releases it. The
 *                                attachment lives exactly as long as the command.
 *
 * A DOM operation never touches the debugger, and a navigation never leaves one attached.
 */

import { IFYError } from '../core/Errors.js';
import { ERRORS, KINDS } from '../core/Protocol.js';

/** How long a page-side DOM operation may take before it is reported. */
const DOM_TIMEOUT_MS = 20000;

export class Frame {
  /**
   * @param {object} options
   * @param {object} options.bridge - the Bridge registry
   * @param {object} options.page - the CDP navigation adapter
   * @param {object} options.engine - the CDP Engine (for the navigation consumer)
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ bridge, page, engine, log = () => {} }) {
    this.bridge = bridge;
    this.page = page;
    this.engine = engine;
    this.log = log;
    /** request id -> { resolve, reject, timer } — one DOM round trip each. */
    this.pending = new Map();
    this.seq = 0;
  }

  /** The live bridge session an execution's document is served by, or null. */
  session(execution) {
    if (!execution) return null;
    return this.bridge.session({
      tabId: execution.tabId,
      frameId: Number(execution.frameId) || 0,
      documentId: execution.documentId
    });
  }

  /** Settles one page-side DOM operation with its answer. Called by the Injector's bridge handler. */
  settle(id, result) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (result && result.ok === true) entry.resolve(result.data === undefined ? null : result.data);
    else {
      entry.reject(
        new IFYError(
          (result && (result.code || result.error)) || ERRORS.request_failed,
          (result && result.message) || 'the page refused the operation'
        )
      );
    }
    return true;
  }

  /**
   * One DOM operation, performed BY THE PAGE and awaited here.
   *
   * The round trip exists so the worker can serve `IFY.dom` for a caller that addresses the runtime directly;
   * a payload's own `IFY.dom` call runs inside the page and never travels.
   */
  async dom(execution, op, args = {}, timeoutMs = DOM_TIMEOUT_MS) {
    if (!execution || execution.ended === true) {
      throw new IFYError(ERRORS.execution_stale, 'this execution has ended');
    }
    const session = this.session(execution);
    if (!session) {
      throw new IFYError(ERRORS.bridge_unavailable, 'this document has no live page bridge');
    }
    this.seq += 1;
    const id = `DOM-${this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new IFYError(ERRORS.request_timeout, `the page did not answer ${op} in ${timeoutMs} ms`));
      }, timeoutMs);
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer, owner: execution.id });
      const sent = this.bridge.send(session, { kind: KINDS.dom, id, op, args });
      if (sent.ok !== true) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new IFYError(sent.error ?? ERRORS.bridge_unavailable, sent.message ?? 'the page bridge refused'));
      }
    });
  }

  // ---- the page adapter interface ------------------------------------------------

  query(execution, selector) {
    return this.dom(execution, 'query', { selector });
  }

  text(execution, selector) {
    return this.dom(execution, 'text', { selector });
  }

  click(execution, selector) {
    return this.dom(execution, 'click', { selector });
  }

  fill(execution, selector, value) {
    return this.dom(execution, 'fill', { selector, value });
  }

  wait(execution, selector, timeoutMs = 15000) {
    const limit = Math.max(1000, Number(timeoutMs) || 15000);
    return this.dom(execution, 'wait', { selector, timeoutMs: limit }, limit + 5000);
  }

  /**
   * The document's url, as the runtime recorded it at injection. `IFY.browser.url()` in a payload is answered
   * by the page itself; this is the worker-side answer, and it needs no debugger.
   */
  url(execution) {
    return Promise.resolve(execution?.url ?? null);
  }

  // ---- browser-level navigation (CDP, one command at a time) ---------------------

  /** One CDP consumer around ONE navigation command. */
  async onDemand(execution, reason, task) {
    const tabId = Number(execution?.tabId);
    const owner = execution?.id ?? 'navigation';
    const acquired = await this.engine.acquire(tabId, { owner, reason });
    if (acquired.ok !== true) {
      throw new IFYError(acquired.error ?? ERRORS.cdp_attach_failed, acquired.message ?? 'the debugger refused');
    }
    try {
      return await task();
    } finally {
      await this.engine.release(tabId, { owner, reason });
    }
  }

  navigate(execution, url) {
    return this.onDemand(execution, 'navigate', () => this.page.navigate(execution, url));
  }

  reload(execution, ignoreCache = false) {
    return this.onDemand(execution, 'reload', () => this.page.reload(execution, ignoreCache));
  }

  /**
   * Ends pending DOM operations — of ONE execution when it is named (the usual case: that execution ended),
   * of every execution when it is not (a full stop).
   */
  release(owner = null) {
    let rejected = 0;
    const wanted = owner === null || owner === undefined ? null : String(owner);
    for (const [id, entry] of this.pending.entries()) {
      if (wanted !== null && String(entry.owner) !== wanted) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      rejected += 1;
      entry.reject(new IFYError(ERRORS.execution_stale, 'the document is gone'));
    }
    return rejected;
  }

  /** The options page's non-secret view. */
  state() {
    return { pending: this.pending.size };
  }
}
