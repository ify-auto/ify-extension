/**
 * THE BRIDGE REGISTRY — the worker's end of the page lane.
 *
 * It owns three things and nothing else:
 *
 *   1. INSTALLING the relay into one frame of one tab (`chrome.scripting`, ISOLATED world);
 *   2. BINDING one `chrome.runtime.Port` to the document it came from — the tab, the frame and the document
 *      id are read from `port.sender`, which the page cannot forge;
 *   3. moving messages: `send(session, …)` to the page, `onMessage(session, …)` from it.
 *
 * WHY `port.sender` IS THE IDENTITY
 *   It is filled in by Chrome, not by the page: `sender.tab.id`, `sender.frameId` and `sender.documentId`
 *   name the document the Port belongs to. A navigation destroys the Port with the document, so a stale
 *   document cannot speak at all — which is a stronger guarantee than a remembered CDP context id.
 *
 * NO DEBUGGER. Nothing in this file can attach, send a CDP command or enable a domain.
 */

import { BRIDGE, ERRORS, KINDS } from '../core/Protocol.js';
import { isText } from '../core/Errors.js';

/** How long an injected relay may take to connect its Port. */
const CONNECT_TIMEOUT_MS = 5000;

/** The key a Port is bound under: one relay per document per frame. */
const keyOf = ({ tabId, frameId, documentId }) => `${Number(tabId)}:${Number(frameId) ?? 0}:${documentId ?? ''}`;

export class Bridge {
  /**
   * @param {object} options
   * @param {object} [options.chrome]
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ chrome = globalThis.chrome, log = () => {} } = {}) {
    this.chrome = chrome;
    this.log = log;
    /** key -> { key, id, tabId, frameId, documentId, url, port, connectedAt, seq } */
    this.sessions = new Map();
    /** Waiters: { match, resolve, timer } — one-shot, settled by the FIRST matching Port. */
    this.waiters = new Set();
    /**
     * Documents the worker has CLOSED. A relay that was disconnected while its `close` message was still in
     * flight reconnects once; this set is what makes that reconnect end immediately instead of re-opening a
     * lane nobody is serving.
     */
    this.closed = new Set();
    this.seq = 0;
    this.handlers = { onMessage: () => {}, onDisconnect: () => {} };
  }

  /** Wires the message/disconnect handlers the Runtime serves a page with. */
  handle({ onMessage = () => {}, onDisconnect = () => {} } = {}) {
    this.handlers = { onMessage, onDisconnect };
    return this;
  }

  /** The scripting API, or null (a test environment may not have one). */
  get scripting() {
    return this.chrome?.scripting ?? null;
  }

  /**
   * Injects the relay into one frame. Idempotent inside a document: the relay guards itself, so a second
   * injection is a no-op that leaves the SAME Port in place.
   */
  async install({ tabId, frameId = 0 }) {
    const id = Number(tabId);
    const frame = Number.isInteger(frameId) ? frameId : 0;
    if (!Number.isInteger(id) || id < 0) {
      return { ok: false, error: ERRORS.invalid_request, message: 'a relay needs a tab id' };
    }
    const scripting = this.scripting;
    if (!scripting?.executeScript) {
      return { ok: false, error: ERRORS.bridge_unavailable, message: 'this browser exposes no scripting API' };
    }
    // A NEW INJECTION RE-OPENS THE LANE for this tab: the document is about to be served again.
    this.reopen(id);
    try {
      await scripting.executeScript({
        target: { tabId: id, frameIds: [frame] },
        files: [BRIDGE.file],
        injectImmediately: true
      });
      this.log('bridge.install.success', `tab=${id} frame=${frame}`);
      return { ok: true, tabId: id, frameId: frame };
    } catch (error) {
      const message = String(error?.message ?? error);
      this.log('bridge.install.failed', `tab=${id} frame=${frame} ${message}`);
      return {
        ok: false,
        error: /no frame|frame with id|Invalid frame/i.test(message)
          ? ERRORS.frame_unavailable
          : /cannot access|chrome:\/\//i.test(message)
            ? ERRORS.bridge_unavailable
            : ERRORS.target_gone,
        message
      };
    }
  }

  /** Binds one Port. Returns the session record, or null when the sender names no tab. */
  bind(port) {
    const sender = port?.sender ?? {};
    const tabId = Number(sender.tab?.id);
    const frameId = Number.isInteger(sender.frameId) ? sender.frameId : 0;
    if (!Number.isInteger(tabId) || tabId < 0) return null;

    const documentId = isText(sender.documentId) ? sender.documentId : null;
    const key = keyOf({ tabId, frameId, documentId });
    if (this.closed.has(key)) {
      /**
       * A RELAY FOR A DOCUMENT THE WORKER ALREADY CLOSED (its `close` message raced the disconnect). It is
       * told to stop again and refused here, so the lane does not re-open for a session that has gone.
       */
      try {
        port.postMessage({ kind: KINDS.close });
        port.disconnect();
      } catch {
        // Already gone.
      }
      this.closed.delete(key);
      this.log('bridge.refused', `tab=${tabId} frame=${frameId} document=${documentId ?? '-'} (closed)`);
      return null;
    }
    const existing = this.sessions.get(key);
    if (existing) {
      // A RECONNECTING RELAY (a suspended worker): the same document, a new Port. The record and therefore
      // the execution it belongs to are kept; only the pipe is swapped. The OLD Port is closed first so the
      // document never has two live channels, and its disconnect cannot forget the session we just kept.
      const previous = existing.port;
      existing.port = port;
      existing.connectedAt = Date.now();
      try {
        previous?.disconnect();
      } catch {
        // The old Port was already gone.
      }
      this.log('bridge.rebound', `tab=${tabId} frame=${frameId} document=${documentId ?? '-'}`);
      this.wire(existing);
      this.settle(existing);
      return existing;
    }

    this.seq += 1;
    const session = {
      key,
      id: `BRG-${tabId}-${frameId}-${this.seq}`,
      tabId,
      frameId,
      documentId,
      url: isText(sender.url) ? sender.url : null,
      origin: isText(sender.origin) ? sender.origin : null,
      port,
      connectedAt: Date.now(),
      /** What the relay reported about the document when it arrived (`document_start` evidence). */
      readyState: null,
      readyAt: null,
      seq: this.seq
    };
    this.sessions.set(key, session);
    this.wire(session);
    this.log('bridge.connected', `tab=${tabId} frame=${frameId} document=${documentId ?? '-'}`);
    this.settle(session);
    return session;
  }

  /** Attaches the two Port listeners to one session. */
  wire(session) {
    const port = session.port;
    port.onMessage?.addListener((message) => {
      if (!message || typeof message !== 'object') return;
      /**
       * THE RELAY'S ARRIVAL REPORT IS KEPT ON THE SESSION. `readyState: 'loading'` plus a small `at` (the
       * page's own clock) is the evidence that this document was reached at `document_start`; it is what a
       * status snapshot and a live test read instead of trusting a claim.
       */
      if (message.kind === KINDS.ready) {
        session.readyState = isText(message.readyState) ? message.readyState : null;
        session.readyAt = Number.isFinite(message.at) ? message.at : null;
      }
      try {
        this.handlers.onMessage(session, message);
      } catch (error) {
        this.log('bridge.handler-failed', error?.message ?? String(error));
      }
    });
    port.onDisconnect?.addListener(() => {
      /**
       * CONSUME the disconnect reason. Chrome sets `runtime.lastError` when a page holding this Port is put
       * into the back/forward cache (and on a worker suspension); an unread error is reported by Chrome as
       * an unchecked runtime error. The relay on the page reconnects after a bfcache restore.
       */
      void this.chrome?.runtime?.lastError;
      // A closed Port is a document that is gone, or a worker that went away (the relay reconnects either
      // way). The session is forgotten only when THIS Port is still the live one — a reconnected document
      // must not be forgotten by the Port it replaced.
      const current = this.sessions.get(session.key);
      if (current === session && session.port === port) this.sessions.delete(session.key);
      this.log('bridge.disconnected', `tab=${session.tabId} frame=${session.frameId} document=${session.documentId ?? '-'}`);
      try {
        this.handlers.onDisconnect(session);
      } catch (error) {
        this.log('bridge.disconnect-failed', error?.message ?? String(error));
      }
    });
    return session;
  }

  /** The session for one tab/frame/document, or the most recent one for the frame. */
  session({ tabId, frameId = 0, documentId = null } = {}) {
    if (documentId) {
      const exact = this.sessions.get(keyOf({ tabId, frameId, documentId }));
      if (exact) return exact;
    }
    let best = null;
    for (const session of this.sessions.values()) {
      if (session.tabId !== Number(tabId) || session.frameId !== Number(frameId)) continue;
      if (best === null || session.seq > best.seq) best = session;
    }
    return best;
  }

  /**
   * THE RELAY BOUND TO EXACTLY THIS DOCUMENT, or null.
   *
   * A `document_start` relay connects before the worker has been told anything about the document, so the
   * injector looks it up by the identity Chrome reported on the Port. This is a STRICT lookup: unlike
   * `session()`, it never falls back to another document of the same frame — the whole point is to prove
   * that THIS document is already listening.
   */
  exact({ tabId, frameId = 0, documentId = null } = {}) {
    if (!isText(documentId)) return null;
    return this.sessions.get(keyOf({ tabId, frameId, documentId })) ?? null;
  }

  /** Every session of one tab (a tab closed, or the runtime stopped). */
  sessionsOf(tabId) {
    return [...this.sessions.values()].filter((session) => session.tabId === Number(tabId));
  }

  /**
   * Waits for the relay of one frame to connect. A session that is already bound is returned immediately, so
   * an already-injected document never waits.
   */
  wait({ tabId, frameId = 0, documentId = null, url = null, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    const found = this.pick({ tabId, frameId, documentId, url });
    if (found) return Promise.resolve({ ok: true, session: found });

    return new Promise((resolve) => {
      const waiter = {
        match: { tabId: Number(tabId), frameId: Number(frameId), documentId, url },
        resolve,
        timer: null
      };
      waiter.timer = setTimeout(() => {
        this.waiters.delete(waiter);
        resolve({
          ok: false,
          error: ERRORS.bridge_unavailable,
          message: `the page bridge did not connect within ${timeoutMs} ms`
        });
      }, timeoutMs);
      waiter.timer?.unref?.();
      this.waiters.add(waiter);
    });
  }

  /** The best matching CONNECTED session for a wait. */
  pick({ tabId, frameId = 0, documentId = null, url = null }) {
    if (documentId) {
      const exact = this.sessions.get(keyOf({ tabId, frameId, documentId }));
      if (exact) return exact;
    }
    const candidates = [...this.sessions.values()].filter(
      (session) => session.tabId === Number(tabId) && session.frameId === Number(frameId)
    );
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    // Several documents of one frame are connected (an old report raced a new one): the newest document is
    // the one that was just injected, and a matching url confirms it.
    const byUrl = url ? candidates.filter((session) => session.url === url) : [];
    const pool = byUrl.length > 0 ? byUrl : candidates;
    return pool.reduce((best, session) => (best === null || session.seq > best.seq ? session : best), null);
  }

  /** Settles every waiter this new session satisfies. */
  settle(session) {
    for (const waiter of [...this.waiters]) {
      const match = waiter.match;
      if (match.tabId !== session.tabId) continue;
      if (match.frameId !== session.frameId) continue;
      if (match.documentId && session.documentId && match.documentId !== session.documentId) continue;
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: true, session });
    }
  }

  /** Sends one message to the page. A dead Port is a reported failure, never a silent drop. */
  send(session, message) {
    if (!session || !session.port) {
      return { ok: false, error: ERRORS.execution_stale, message: 'this document has no live page bridge' };
    }
    try {
      session.port.postMessage(message);
      return { ok: true };
    } catch (error) {
      this.log('bridge.send-failed', `tab=${session.tabId} ${error?.message ?? error}`);
      return { ok: false, error: ERRORS.execution_stale, message: String(error?.message ?? error) };
    }
  }

  /** Forgets every session of one tab (the tab closed, or the runtime stopped). */
  forget(tabId) {
    let dropped = 0;
    for (const session of this.sessionsOf(tabId)) {
      this.close(session);
      dropped += 1;
    }
    return { ok: true, dropped };
  }

  /**
   * Closes ONE session: the relay is told to stop (it would otherwise reconnect), the Port is disconnected,
   * and the record is dropped so nothing is ever sent into a dead pipe.
   */
  close(session) {
    if (!session) return { ok: true, closed: false };
    this.sessions.delete(session.key);
    this.closed.add(session.key);
    try {
      session.port.postMessage({ kind: KINDS.close });
    } catch {
      // A Port that is already gone cannot be told anything.
    }
    try {
      session.port.disconnect();
    } catch {
      // Already gone.
    }
    this.log('bridge.close', `tab=${session.tabId} frame=${session.frameId} document=${session.documentId ?? '-'}`);
    return { ok: true, closed: true };
  }

  /** Re-opens every document of one tab (a new injection is about to serve it). */
  reopen(tabId) {
    const prefix = `${Number(tabId)}:`;
    for (const key of [...this.closed]) {
      if (key.startsWith(prefix)) this.closed.delete(key);
    }
    return { ok: true };
  }

  /** Forgets every session (a stop). Every waiter is refused, never left hanging. */
  reset() {
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, error: ERRORS.runtime_stopped, message: 'the runtime stopped' });
    }
    for (const session of [...this.sessions.values()]) this.close(session);
    return { ok: true };
  }

  /** The options page's non-secret view. */
  state() {
    return {
      sessions: [...this.sessions.values()].map((session) => ({
        id: session.id,
        tabId: session.tabId,
        frameId: session.frameId,
        documentId: session.documentId,
        url: session.url,
        connectedAt: session.connectedAt,
        // WHEN THE RELAY ARRIVED, as the page itself measured it (null until its `ready` report).
        readyState: session.readyState ?? null,
        readyAt: session.readyAt ?? null
      })),
      waiting: this.waiters.size
    };
  }
}
