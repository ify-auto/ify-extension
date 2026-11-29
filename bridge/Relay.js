/**
 * THE RELAY — the page ↔ worker lane. ISOLATED world. No debugger, anywhere.
 *
 * WHAT IT IS
 *   A content script the Injector injects with `chrome.scripting.executeScript` into the frame it is about to
 *   give a payload. It holds ONE Port to the service worker and moves messages between that Port and the
 *   page's MAIN world:
 *
 *     page        window.postMessage({ __ifyPage: 'request', … }, origin)
 *     relay       port.postMessage({ … })                       ──▶ worker
 *     relay       window.postMessage({ __ifyWorker: 'answer' }, origin)   ◀── worker
 *     page        the promise the payload is awaiting settles
 *
 * WHY A CONTENT SCRIPT AND NOT A CDP BINDING
 *   `Runtime.addBinding` only exists while `chrome.debugger` is attached. Attaching the debugger to run a
 *   payload is exactly what this architecture removes: a payload must execute with the debugger detached.
 *   The Port is owned by the document, so a navigation closes it — which is also a stronger document
 *   identity than a CDP context id.
 *
 * WHAT IT CANNOT DO
 *   It cannot evaluate anything in the page, it holds no session, no variable, no mailbox and no CDP
 *   permission. It forwards bytes. Every decision stays in the worker.
 *
 * THIS FILE IS A CLASSIC SCRIPT, not a module: `chrome.scripting.executeScript({ files })` injects it as
 * one, and the guard below makes a second injection into the same document a no-op.
 */
(() => {
  const RELAY = '__ifyRelayInstalled';
  const PORT_NAME = 'ify-bridge';
  const PAGE_MARK = '__ifyPage';
  const WORKER_MARK = '__ifyWorker';

  if (window[RELAY] === true) return;

  try {
    Object.defineProperty(window, RELAY, { value: true, configurable: true, enumerable: false, writable: false });
  } catch {
    // A document that refuses the marker would otherwise be relayed twice; the guard below still holds.
  }

  /** The origin this document may safely be addressed at. */
  const target = () => {
    const origin = window.location && window.location.origin;
    return typeof origin === 'string' && origin !== 'null' ? origin : '*';
  };

  let port = null;
  let closed = false;
  /** True while this document is in the back/forward cache: the Port is closed by Chrome and must wait. */
  let suspended = false;

  /** Posts one worker message into the page. A page that is gone cannot be posted to. */
  const toPage = (message) => {
    try {
      window.postMessage({ [WORKER_MARK]: true, ...message }, target());
    } catch {
      // The document was replaced between the Port message and this post.
    }
  };

  const connect = () => {
    if (closed || suspended) return;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch (error) {
      // The extension context was invalidated (a reload of the whole extension). Nothing to do here.
      port = null;
      return;
    }

    port.onMessage.addListener((message) => {
      if (!message || typeof message !== 'object') return;
      /**
       * THE WORKER IS DONE WITH THIS DOCUMENT (a session stopped). The relay must NOT reconnect: a Port that
       * re-opens itself for ever would keep the service worker awake with nothing to serve.
       */
      if (message.kind === 'close') {
        shutdown();
        return;
      }
      toPage(message);
    });

    const current = port;
    port.onDisconnect.addListener(() => {
      /**
       * CONSUME THE DISCONNECT REASON. Chrome sets `runtime.lastError` when it closes this channel — most
       * commonly because the page entered the back/forward cache. Reading it here is what keeps Chrome
       * from reporting an UNCHECKED runtime error; the value itself is expected and needs no action.
       */
      void chrome.runtime?.lastError;
      // A Port that was already replaced (a reconnect won the race) must not close the NEW lane.
      if (port !== current) return;
      port = null;
      if (closed || suspended) return;
      /**
       * THE WORKER WENT AWAY (a suspended worker, a reloaded extension), not the document. Reconnect
       * immediately: the document is still the same document, so the worker re-binds this Port to the same
       * execution. If the extension itself is gone, `connect` above throws and the relay stays quiet.
       */
      connect();
    });

    /**
     * THE READY REPORT, and it carries the evidence of WHEN this relay ran.
     *
     * `readyState: 'loading'` plus a few milliseconds on the document's clock is what a `document_start`
     * arrival looks like; the worker reports both with the injection, so "it started at document_start" is
     * a measured fact rather than a claim.
     */
    port.postMessage({
      kind: 'ready',
      url: window.location ? window.location.href : null,
      readyState: typeof document !== 'undefined' && document ? document.readyState : null,
      at: (() => {
        try {
          return Math.round(performance.now());
        } catch {
          return null;
        }
      })()
    });
  };

  /**
   * THE PAGE'S OWN MESSAGES.
   *
   * `event.source === window` is what makes this a lane for THIS document: a nested iframe's message would
   * carry a different source. The marker is a plain string, so a page script could post one — and that is
   * not an escalation, because the payload already holds `window.IFY` and every request is authorised in
   * the worker against the execution the Port belongs to.
   */
  function onPageMessage(event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data[PAGE_MARK] !== true) return;
    if (port === null && suspended !== true) connect();
    if (port === null) {
      toPage({
        kind: 'error',
        id: data.id ?? null,
        error: 'bridge_unavailable',
        message: 'the IFY runtime is not connected to this page'
      });
      return;
    }
    try {
      port.postMessage(data);
    } catch {
      // The worker is gone; the next page message reconnects.
      port = null;
    }
  }

  function onPageHide(event) {
    /**
     * THE BACK/FORWARD CACHE IS NOT A DEPARTURE. Chrome closes the Port and freezes this document; it will
     * fire `pageshow` with `persisted: true` when the page is restored. Reconnecting while frozen would
     * fight the cache and leave a Port nobody serves, so the relay waits.
     */
    if (event && event.persisted === true) {
      suspended = true;
      port = null;
      return;
    }
    closed = true;
  }

  /** The bfcache restored this document: re-open the Port the browser closed on the way in. */
  function onPageShow(event) {
    if (!event || event.persisted !== true) return;
    suspended = false;
    if (!closed && port === null) connect();
  }

  /**
   * THE WORKER SAID IT IS DONE WITH THIS DOCUMENT, so this relay goes away completely: no reconnect, no
   * listeners, and NO INSTALL MARKER — a later session may inject a fresh relay into the same document, and
   * it must be able to do that.
   */
  function shutdown() {
    closed = true;
    try {
      port?.disconnect();
    } catch {
      // Already gone.
    }
    port = null;
    try {
      window.removeEventListener('message', onPageMessage);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      delete window[RELAY];
    } catch {
      // A frozen window keeps the marker; the session can still be re-injected on the next document.
    }
  }

  window.addEventListener('message', onPageMessage);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);

  connect();
})();
