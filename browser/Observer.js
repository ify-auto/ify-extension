/**
 * THE BROWSER OBSERVER — when the runtime is allowed to look at navigation at all.
 *
 * CONTROL `start` begins observation; CONTROL `stop` ends it. Between those two messages this class
 * watches the signals that mean "a document is there":
 *
 *   webNavigation.onCommitted             a document committed (including a redirect and a server render)
 *   webNavigation.onHistoryStateUpdated   a single-page route change (no commit, no loader change)
 *   webNavigation.onReferenceFragmentUpdated  an in-page anchor route change
 *   webNavigation.onCreatedNavigationTarget   a new tab opened BY a page
 *
 * plus `tabs.onUpdated` for a tab that finished loading without a navigation event, `tabs.onRemoved` for
 * cleanup, and the engine's own detach (Chrome closed the session under us).
 *
 * IT DECIDES NOTHING. It reports `{ tabId, frameId, url, transition }` to the Injector, which matches the
 * manifest and decides. A duplicate signal for one document is filtered here by a short window, and the
 * Injector's document-level claim is the authoritative dedupe.
 */

const HTTP = /^https?:\/\//i;

export class Observer {
  /**
   * @param {object} options
   * @param {object} [options.chrome]
   * @param {(event: object) => any} options.onNavigate - the Injector's entry point
   * @param {(tabId: number) => any} [options.onRemoved]
   * @param {(info: object) => any} [options.onDetach]
   * @param {(url: string) => Promise<boolean>} [options.filter] - a prefilter (the manifest's match strings)
   * @param {(step: string, detail?: any) => any} [options.log]
   * @param {number} [options.windowMs] - how long one url is treated as already reported
   */
  constructor({
    chrome = globalThis.chrome,
    onNavigate,
    onRemoved = () => {},
    onDetach = () => {},
    filter = null,
    log = () => {},
    windowMs = 1500
  }) {
    this.chrome = chrome;
    this.onNavigate = onNavigate;
    this.onRemoved = onRemoved;
    this.onDetach = onDetach;
    this.filter = filter;
    this.log = log;
    this.windowMs = windowMs;
    this.running = false;
    this.recent = new Map();
    this.listeners = [];
    this.uninstallDetach = null;
    this.engine = null;
  }

  /** Binds the CDP engine's detach signal (the engine outlives start/stop). */
  bind(engine) {
    if (this.uninstallDetach !== null) return this;
    this.engine = engine;
    this.uninstallDetach = engine.onDetach((info) => {
      try {
        this.onDetach(info);
      } catch (error) {
        this.log('detach-failed', error?.message ?? String(error));
      }
    });
    return this;
  }

  /** Whether observation is running. */
  get active() {
    return this.running === true;
  }

  /** Registers one Chrome listener and returns its removal. */
  add(target, name, handler, ...args) {
    const listener = target?.[name];
    if (!listener || typeof listener.addListener !== 'function') return false;
    listener.addListener(handler, ...args);
    this.listeners.push(() => {
      try {
        listener.removeListener(handler);
      } catch {
        // The listener was already removed by a reload.
      }
    });
    return true;
  }

  /** Stops observing. Every listener this class installed is removed. */
  stop() {
    if (this.running !== true) return { ok: true, stopped: false };
    this.running = false;
    for (const remove of this.listeners.splice(0)) remove();
    this.recent.clear();
    this.log('observing', false);
    return { ok: true, stopped: true };
  }

  /** Starts observing. Idempotent: a second start does not register a second set of listeners. */
  start() {
    if (this.running === true) return { ok: true, started: false };
    this.running = true;
    this.recent.clear();

    const navigation = this.chrome?.webNavigation;
    if (navigation?.onCommitted) {
      this.add(navigation, 'onCommitted', (details) => this.report(details, 'committed'));
    }
    if (navigation?.onHistoryStateUpdated) {
      this.add(navigation, 'onHistoryStateUpdated', (details) => this.report(details, 'history'));
    }
    if (navigation?.onReferenceFragmentUpdated) {
      this.add(navigation, 'onReferenceFragmentUpdated', (details) => this.report(details, 'fragment'));
    }
    if (navigation?.onCreatedNavigationTarget) {
      // A page opened a tab: the target may already be committed, so its url is re-read from Chrome.
      this.add(navigation, 'onCreatedNavigationTarget', (details) => this.inspect(details.tabId, 'created'));
    }

    if (this.chrome?.tabs?.onUpdated) {
      this.add(this.chrome.tabs, 'onUpdated', (tabId, info) => {
        if (info?.status !== 'complete' && typeof info?.url !== 'string') return;
        this.inspect(tabId, info?.status === 'complete' ? 'complete' : 'url');
      });
    }
    if (this.chrome?.tabs?.onRemoved) {
      this.add(this.chrome.tabs, 'onRemoved', (tabId) => {
        this.recent.clear();
        try {
          this.onRemoved(Number(tabId));
        } catch (error) {
          this.log('remove-failed', error?.message ?? String(error));
        }
      });
    }
    if (this.chrome?.tabs?.onReplaced) {
      this.add(this.chrome.tabs, 'onReplaced', (added, removed) => {
        try {
          this.onRemoved(Number(removed));
        } catch (error) {
          this.log('replace-failed', error?.message ?? String(error));
        }
        this.inspect(added, 'replaced');
      });
    }

    this.log('observing', true);
    return { ok: true, started: true };
  }

  /** Re-reads one tab's url from Chrome and reports it (a target event carries no url). */
  async inspect(tabId, transition) {
    if (this.running !== true) return { ok: false, error: 'runtime_stopped' };
    if (!this.chrome?.tabs?.get) return { ok: false, error: 'target_gone' };
    try {
      const tab = await this.chrome.tabs.get(Number(tabId));
      if (!tab || typeof tab.url !== 'string') return { ok: false, error: 'target_gone' };
      return this.report({ tabId: Number(tabId), frameId: 0, url: tab.url }, transition);
    } catch {
      return { ok: false, error: 'target_gone' };
    }
  }

  /** The one place a navigation becomes a candidate. */
  async report(details, transition) {
    if (this.running !== true) return { ok: false, error: 'runtime_stopped' };
    const tabId = Number(details?.tabId);
    const frameId = Number.isInteger(details?.frameId) ? details.frameId : 0;
    const url = typeof details?.url === 'string' ? details.url : '';
    if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, error: 'target_gone' };
    if (!HTTP.test(url)) return { ok: false, error: 'invalid_target' };

    // DEDUPE BY DOCUMENT, NOT ONLY BY URL. `webNavigation` reports a `documentId` that is unique per
    // document, so the two signals for ONE commit (computed + onCommitted) collapse into one report — while a
    // RELOAD of the same url (a new document, 700 ms later, measured) is still reported. A url-only window of
    // 1.5 s silently dropped that reload, and the payload then never ran in the new document.
    const documentId = typeof details?.documentId === 'string' && details.documentId ? details.documentId : null;
    const key = documentId ? `${tabId}:${frameId}:doc:${documentId}` : `${tabId}:${frameId}:${url}`;
    const now = Date.now();
    const seen = this.recent.get(key);
    if (seen && now - seen < this.windowMs) return { ok: true, duplicate: true };
    this.recent.set(key, now);
    for (const [entry, at] of this.recent.entries()) {
      if (now - at > this.windowMs * 8) this.recent.delete(entry);
    }

    if (typeof this.filter === 'function') {
      let interesting = true;
      try {
        interesting = (await this.filter(url)) !== false;
      } catch {
        interesting = true;
      }
      if (interesting !== true) return { ok: true, ignored: true };
    }

    try {
      await this.onNavigate({ tabId, frameId, url, transition, documentId });
      return { ok: true, reported: true };
    } catch (error) {
      this.log('navigate-failed', error?.message ?? String(error));
      return { ok: false, error: 'injection_failed', message: String(error?.message ?? error) };
    }
  }

  /** What the options page may show. */
  state() {
    return { observing: this.running === true, listeners: this.listeners.length, recent: this.recent.size };
  }
}

