/**
 * ONE EXECUTION — a single script, in a single document, for a single session.
 *
 * It is the unit of ownership: CDP listeners, domain acquisitions and pending IFY requests all carry
 * `execution.id`, and ending an execution ends exactly those. Nothing is identified by "the current
 * page" or "the closest tab"; a request arrives with an execution id and a CDP context id, and both must
 * match this record or it is refused.
 *
 * `documentId` is the CDP loader id. `key()` is what the ownership registry dedupes on, so the same
 * document is never injected twice, while a navigation (a new loader id) is a new document.
 */

import { isText } from '../core/Errors.js';

export class Execution {
  /**
   * @param {object} options
   * @param {string} options.id - the run's execution id (minted by the local server, echoed here)
   * @param {string} options.sessionId
   * @param {string} options.payloadId
   * @param {string} options.payloadVersion
   * @param {string} options.pageId
   * @param {string} options.script
   * @param {number} options.tabId
   * @param {string} [options.frameId]
   * @param {string|null} [options.documentId]
   * @param {string|null} [options.url]
   */
  constructor({
    id,
    runId = null,
    sessionId,
    payloadId,
    payloadVersion,
    pageId,
    script,
    tabId,
    frameId = '0',
    documentId = null,
    url = null
  } = {}) {
    this.id = String(id ?? '');
    /** The LOCAL SERVER's execution id for this run. Every request carries THIS value, never `id`. */
    this.runId = isText(runId) ? runId : null;
    this.sessionId = String(sessionId ?? '');
    this.payloadId = payloadId ?? null;
    this.payloadVersion = payloadVersion ?? null;
    this.pageId = isText(pageId) ? pageId : null;
    this.script = isText(script) ? script : null;
    this.tabId = Number(tabId);
    this.frameId = String(frameId ?? '0');
    this.documentId = documentId ?? null;
    this.url = url ?? null;
    this.contextId = null;
    this.startedAt = new Date().toISOString();
    this.endedAt = null;
    /**
     * THE PHASE, not `state`: `state()` is this class's report method, and a property named `state` would
     * shadow it — which is exactly how a status snapshot broke once every live execution was kept.
     */
    this.phase = 'running';
    this.reason = null;
    /** CDP method -> disposer, owned by this execution alone. */
    this.subscriptions = new Map();
    /** Domain -> true, so a dispose releases only what this execution acquired. */
    this.domains = new Map();
  }

  /** The ownership key: one document, one page, one script. */
  key() {
    return `${this.tabId}:${this.frameId}:${this.documentId ?? 'unknown'}:${this.pageId ?? 'unknown'}:${this.script ?? 'unknown'}`;
  }

  /** The document key, without the script (used to end every execution of a replaced document). */
  document() {
    return `${this.tabId}:${this.frameId}:${this.documentId ?? 'unknown'}:${this.pageId ?? 'unknown'}`;
  }

  /** Records the CDP execution context this execution runs in. */
  bind(contextId) {
    this.contextId = contextId === undefined ? null : contextId;
    return this;
  }

  /** Whether this execution still owns the context a request arrived from. */
  holds(contextId) {
    if (this.contextId === null) return true;
    return contextId === undefined || contextId === null || contextId === this.contextId;
  }

  /** Whether it has ended. */
  get ended() {
    return this.phase !== 'running';
  }

  /** Registers one subscription disposer under this execution's ownership. */
  subscribe(method, dispose) {
    const existing = this.subscriptions.get(method);
    if (typeof existing === 'function') existing();
    this.subscriptions.set(method, typeof dispose === 'function' ? dispose : () => {});
    return this;
  }

  /** Ends one subscription (the payload unsubscribed; other executions are untouched). */
  unsubscribe(method) {
    const dispose = this.subscriptions.get(method);
    if (typeof dispose !== 'function') return false;
    this.subscriptions.delete(method);
    dispose();
    return true;
  }

  /** Ends every subscription this execution owns. */
  release() {
    let released = 0;
    for (const [method, dispose] of this.subscriptions.entries()) {
      this.subscriptions.delete(method);
      try {
        dispose();
        released += 1;
      } catch {
        // A disposer that throws has still been removed from ownership.
      }
    }
    this.domains.clear();
    return released;
  }

  /** Ends the execution. Idempotent: a second dispose is not a second failure. */
  dispose(reason = 'execution_ended') {
    if (this.ended) return this;
    this.phase = 'ended';
    this.reason = reason;
    this.endedAt = new Date().toISOString();
    this.release();
    return this;
  }

  /** The non-secret snapshot a status message carries. */
  state() {
    return {
      id: this.id,
      runId: this.runId,
      sessionId: this.sessionId,
      pageId: this.pageId,
      script: this.script,
      tabId: this.tabId,
      frameId: this.frameId,
      documentId: this.documentId,
      contextId: this.contextId,
      url: this.url,
      started: this.phase === 'running',
      endedAt: this.endedAt,
      phase: this.phase,
      reason: this.reason,
      subscriptions: [...this.subscriptions.keys()],
      domains: [...this.domains.keys()]
    };
  }
}
