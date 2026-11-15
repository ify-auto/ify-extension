/**
 * INJECTION OWNERSHIP — one document is injected once.
 *
 * The key is `tabId:frameId:loaderId:url:pageId`. It answers exactly one question: "has this payload page
 * already run in this document?" — and it answers it BEFORE any script is evaluated, so two observers
 * firing for the same commit cannot produce two executions.
 *
 * A navigation changes the `loaderId` (and usually the url), which makes a new key: a redirect, a reload or
 * a repeated navigation is a new document and is allowed to run again. That is the difference between
 * "run once per document" and "run once per tab".
 *
 * A claim is held for the duration of the injection (`begin`/`finish`), so a second attempt that arrives
 * while the first is still running is refused as `in_flight` rather than racing it.
 */

const LIMIT = 1024;

export class Ownership {
  /** @param {object} [options] @param {(step: string, detail?: any) => any} [options.log] */
  constructor({ log = () => {} } = {}) {
    this.log = log;
    /** key -> { at, executionIds: string[] } — documents that were injected. */
    this.done = new Map();
    /** key -> true — injections currently running. */
    this.inflight = new Map();
  }

  /** The key for one document and one manifest page. */
  static key({ tabId, frameId = '0', documentId = null, url = null, pageId = null }) {
    return `${Number(tabId)}:${String(frameId)}:${documentId ?? 'unknown'}:${url ?? 'unknown'}:${pageId ?? 'unknown'}`;
  }

  /** Starts an injection. Refuses a duplicate and a concurrent attempt. */
  begin(key) {
    if (this.inflight.has(key)) return { ok: false, error: 'duplicate_ignored', message: 'that document is being injected right now' };
    if (this.done.has(key)) return { ok: false, error: 'duplicate_ignored', message: 'that document was already injected' };
    this.inflight.set(key, Date.now());
    return { ok: true };
  }

  /** Records the outcome of a started injection. An execution is remembered even when it failed, so a
   * failing document is not retried in a tight loop by every observer signal it produces. */
  finish(key, { executionIds = [], ok = false } = {}) {
    this.inflight.delete(key);
    this.done.set(key, { at: Date.now(), executionIds: [...executionIds], ok: ok === true });
    while (this.done.size > LIMIT) this.done.delete(this.done.keys().next().value);
    this.log('injection-owned', `ok=${ok === true} executions=${executionIds.length}`);
    return { ok: true };
  }

  /** Abandons an in-flight claim without recording a document (the target disappeared). */
  abandon(key) {
    this.inflight.delete(key);
    return { ok: true };
  }

  /** Whether a document is known, in flight or done. */
  has(key) {
    return this.inflight.has(key) || this.done.has(key);
  }

  /** Whether any injection for one tab is running right now. */
  busy(tabId) {
    const prefix = `${Number(tabId)}:`;
    for (const key of this.inflight.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /** Forgets every claim for one tab (the tab closed, or was replaced). */
  purge(tabId) {
    const prefix = `${Number(tabId)}:`;
    let removed = 0;
    for (const key of [...this.done.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.done.delete(key);
      removed += 1;
    }
    for (const key of [...this.inflight.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.inflight.delete(key);
      removed += 1;
    }
    return { ok: true, removed };
  }

  /** Forgets everything (a stop). */
  reset() {
    this.done.clear();
    this.inflight.clear();
    return { ok: true };
  }

  /** The options page's non-secret view. */
  state() {
    return {
      done: [...this.done.entries()].map(([key, record]) => ({ key, ...record })),
      inflight: [...this.inflight.keys()]
    };
  }
}
