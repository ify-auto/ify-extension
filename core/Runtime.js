/**
 * THE RUNTIME — the composition root, and the one lifecycle.
 *
 *   connect → hello (identity) → ready → payload package → start (observe) → match → inject → report
 *
 * It wires the modules and owns their ORDER, and it exposes exactly one state machine to the outside:
 * disconnected, connecting, authenticating, synchronized, observing, stopped. Everything it reports is a
 * status message on the EVENT endpoint; there is no status endpoint and no second channel.
 *
 * The local server remains the manager: it decides WHICH session exists, WHICH payload is active and WHAT
 * a variable is worth. This runtime decides only WHEN and WHERE the delivered payload runs, and reports
 * what happened.
 */

import { Config } from './Config.js';
import { Registry } from './Registry.js';
import { BRIDGE, CONTROL, ENDPOINTS, ERRORS, EVENT, KINDS, PAYLOAD, envelope, uid } from './Protocol.js';
import { isPlain, isText } from './Errors.js';
import { Socket } from '../transport/Socket.js';
import { Router } from '../transport/Router.js';
import { Engine } from '../cdp/Engine.js';
import { Targets } from '../cdp/Targets.js';
import { Domains } from '../cdp/Domains.js';
import { Store } from '../payload/Store.js';
import { Sync } from '../payload/Sync.js';
import { Dispatcher } from '../events/Dispatcher.js';
import { Injector } from '../inject/Injector.js';
import { Bridge } from '../bridge/Bridge.js';
import { Frame } from '../bridge/Frame.js';
import { Tabs } from '../browser/Tabs.js';
import { Page } from '../browser/Page.js';
import { Proxy as ProxyAdapter } from '../browser/Proxy.js';
import { Observer } from '../browser/Observer.js';

/** What this build calls itself in the local server's inventory. */
export const VERSION = '1.0.0';

/** How long the handshake may take before it is reported as failed. */
const HANDSHAKE_TIMEOUT_MS = 15000;

/** The bounded log ring the options page reads. */
const LOG_LIMIT = 80;

export class Runtime {
  /**
   * @param {object} [options]
   * @param {object} [options.chrome]
   * @param {Function|null} [options.socketFactory] - `(url) => WebSocket`, for a test
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ chrome = globalThis.chrome, socketFactory = null, log = () => {} } = {}) {
    this.chrome = chrome;
    this.sink = log;
    this.ring = [];
    this.log = (step, detail) => {
      const line = {
        step,
        detail: detail === undefined ? null : typeof detail === 'string' ? detail : JSON.stringify(detail),
        at: new Date().toISOString()
      };
      this.ring.push(line);
      while (this.ring.length > LOG_LIMIT) this.ring.shift();
      try {
        this.sink(step, detail);
      } catch {
        // A sink that throws must never break the runtime.
      }
    };

    this.config = new Config({ chrome });
    this.registry = new Registry({ log: this.log });
    this.engine = new Engine({ chrome, log: this.log });
    this.targets = new Targets({ engine: this.engine, log: this.log });
    this.domains = new Domains({ engine: this.engine, log: this.log });
    this.tabs = new Tabs({ chrome, log: this.log });
    this.page = new Page({ engine: this.engine, targets: this.targets, tabs: this.tabs, log: this.log });
    /**
     * THE PAGE LANE — the relay registry and the page adapter. Neither can reach `chrome.debugger`: the
     * bridge holds Ports, the frame holds DOM-over-the-bridge and a navigation consumer it must release.
     */
    this.bridge = new Bridge({ chrome, log: this.log });
    this.frame = new Frame({ bridge: this.bridge, page: this.page, engine: this.engine, log: this.log });
    this.proxies = new ProxyAdapter({ chrome, log: this.log });
    this.store = new Store({ config: this.config });
    this.sync = new Sync({ store: this.store, log: this.log });

    /** The ONE socket, the router, and the EVENT dispatcher. */
    this.socket = new Socket({
      url: () => this.config.socketUrl(),
      factory: socketFactory,
      onMessage: (text) => this.receive(text),
      onOpen: () => this.handshake(),
      onClose: (info) => this.disconnected(info),
      log: this.log
    });
    this.router = new Router({ socket: this.socket, log: this.log });
    this.dispatcher = new Dispatcher({ socket: this.socket, log: this.log });

    this.injector = new Injector({
      sync: this.sync,
      registry: this.registry,
      engine: this.engine,
      targets: this.targets,
      domains: this.domains,
      tabs: this.tabs,
      page: this.page,
      frame: this.frame,
      bridge: this.bridge,
      proxy: this.proxies,
      dispatcher: this.dispatcher,
      log: this.log
    });

    this.observer = new Observer({
      chrome,
      onNavigate: (event) => this.injector.run(event),
      onRemoved: (tabId) => this.injector.forget(tabId),
      /**
       * A DEBUGGER DETACH IS A CDP EVENT, NOT AN EXECUTION EVENT.
       *
       * Chrome dropped the session (DevTools opened, the tab crashed). The CDP state of that target is
       * invalidated — domains, listeners and pending commands — and PAYLOAD EXECUTIONS ARE UNTOUCHED: a
       * payload's run belongs to its document, and a debugger that went away must not take the runtime's
       * IFY context with it. A later `IFY.cdp` call attaches again.
       */
      onDetach: ({ tabId, reason = null, expected = false }) => {
        this.domains.purge(Number(tabId));
        this.targets.forget(Number(tabId));
        this.log(
          expected ? 'cdp.state.purged' : 'cdp.invalidated',
          `tab=${tabId} reason=${reason ?? '-'} executions=${this.registry.executionsIn(Number(tabId)).length}`
        );
      },
      filter: (url) => this.sync.interesting(url),
      log: this.log
    });

    /** The externally visible state. */
    this.state = 'idle';
    this.started = null;
    this.installed = false;
  }

  // ---- lifecycle ---------------------------------------------------------------

  /** Wires Chrome listeners and the three endpoint handlers. Idempotent. */
  install() {
    if (this.installed === true) return this;
    this.installed = true;

    this.engine.install();
    this.targets.install();
    this.proxies.install();
    this.observer.bind(this.engine);

    /**
     * THE PAGE → WORKER CHANNEL, and it holds no debugger.
     *
     * The relay injected by the Injector connects a `chrome.runtime.Port`; Chrome fills in `port.sender` with
     * the tab, the frame and the DOCUMENT the message came from. That triple — not anything the page wrote —
     * is what identifies the execution, and it is why a payload runs and talks to the runtime with the
     * debugger detached.
     */
    this.bridge.handle({
      onMessage: (session, message) => {
        this.pageMessage(session, message).catch((error) =>
          this.log('page-message-failed', error?.message ?? String(error))
        );
      },
      onDisconnect: (session) => {
        // A document that is gone (or a worker that was suspended; the relay reconnects). Executions are
        // NOT ended here: a document's lifetime is decided by navigation and target closure.
        this.log('bridge.closed', `tab=${session.tabId} frame=${session.frameId}`);
      }
    });

    if (this.chrome?.runtime?.onConnect) {
      this.chrome.runtime.onConnect.addListener((port) => {
        if (port?.name !== BRIDGE.port) return;
        const session = this.bridge.bind(port);
        if (!session) this.log('bridge.refused', 'a port with no tab was ignored');
      });
    }

    this.router
      .on(ENDPOINTS.control, CONTROL.start, (message) => this.onStart(message))
      .on(ENDPOINTS.control, CONTROL.stop, (message) => this.onStop(message))
      .on(ENDPOINTS.control, CONTROL.config, (message) => this.onConfig(message))
      .on(ENDPOINTS.control, CONTROL.open, (message) => this.onOpen(message))
      .on(ENDPOINTS.control, CONTROL.navigate, (message) => this.onOpen(message))
      .on(ENDPOINTS.control, CONTROL.proxy, (message) => this.onProxy(message))
      .on(ENDPOINTS.control, CONTROL.sync, () => this.onSync())
      .on(ENDPOINTS.control, CONTROL.ping, () => ({
        ok: true,
        action: CONTROL.result,
        data: { at: new Date().toISOString() }
      }))
      .on(ENDPOINTS.payload, PAYLOAD.package, (message) => this.onPackage(message))
      .on(ENDPOINTS.payload, PAYLOAD.update, (message) => this.onPackage(message))
      .on(ENDPOINTS.payload, PAYLOAD.revoke, (message) => this.onRevoke(message))
      .on(ENDPOINTS.event, EVENT.query, () => ({ ok: true, action: EVENT.result, data: this.status() }));

    return this;
  }

  /** Starts the runtime: hydrate the stored payload, install, and connect. */
  async start() {
    if (this.started !== null) return this.started;
    this.install();
    await this.store.hydrate();
    this.started = this.connect();
    return this.started;
  }

  /** Connects the one socket. */
  async connect() {
    this.state = 'connecting';
    this.dispatcher.status('runtime.connecting', { version: VERSION });
    const opened = await this.socket.connect();
    if (opened.ok !== true) {
      this.state = 'disconnected';
      this.dispatcher.status('runtime.disconnected', { error: opened.error ?? null, message: opened.message ?? null });
    }
    return opened;
  }

  /** Closes the socket deliberately, and releases everything the runtime was holding. */
  async stop(reason = 'stopped') {
    this.state = 'stopped';
    this.observer.stop();
    await this.injector.reset(reason);
    this.registry.reset(reason);
    this.registry.observing = false;
    this.socket.close(reason);
    this.router.release(ERRORS.not_connected);
    this.dispatcher.release(ERRORS.not_connected);
    this.log('stopped', reason);
    return { ok: true, state: this.state };
  }

  // ---- the handshake and the transport -----------------------------------------

  /**
   * THE HANDSHAKE — one CONTROL `hello`, and the identity the local server answers with.
   *
   * The id is only ever STORED, never invented: a locally minted id is one the server refuses to attach a
   * session to. The `executing` field is what lets the server reconcile a command that was in flight when
   * this worker was suspended.
   */
  async handshake() {
    this.state = 'authenticating';
    this.dispatcher.status('runtime.authenticating', { version: VERSION });

    const [storedId, label, executing] = await Promise.all([
      this.config.id(),
      this.config.label(),
      this.config.executing()
    ]);

    const message = envelope({
      endpoint: ENDPOINTS.control,
      action: CONTROL.hello,
      id: uid('HELLO'),
      data: {
        extensionId: storedId,
        profile: label ?? 'Default',
        label,
        version: VERSION,
        executing
      }
    });

    const waiting = this.router.wait(message.id, HANDSHAKE_TIMEOUT_MS);
    const sent = this.router.send(message);
    if (sent.ok !== true) {
      this.state = 'disconnected';
      this.dispatcher.status('runtime.disconnected', { error: sent.error ?? ERRORS.not_connected });
      return { ok: false, error: sent.error ?? ERRORS.not_connected };
    }

    const ready = await waiting;
    if (!ready || ready.ok !== true) {
      this.state = 'refused';
      this.dispatcher.status('runtime.refused', {
        error: ready?.error ?? ERRORS.registration_refused,
        message: ready?.message ?? 'the local server did not accept this instance'
      });
      this.log('handshake-refused', ready?.message ?? 'no answer');
      return { ok: false, error: ready?.error ?? ERRORS.registration_refused, message: ready?.message ?? null };
    }

    const issued = ready.data?.extensionId ?? null;
    if (isText(issued) && issued !== storedId) await this.config.saveId(issued);
    this.registry.extensionId = issued ?? storedId;
    this.registry.connectionId = ready.data?.connectionId ?? null;
    this.state = 'authenticated';
    this.log('handshake', `${this.registry.extensionId} ${this.registry.connectionId ?? ''}`);

    const payload = await this.sync.status();
    this.dispatcher.status('payload.state', {
      connectionId: this.registry.connectionId,
      payload: {
        payloadId: payload.payloadId,
        version: payload.version,
        state: payload.state,
        scripts: payload.scripts
      }
    });
    return { ok: true, extensionId: this.registry.extensionId, connectionId: this.registry.connectionId };
  }

  /** The socket closed. Nothing is left awaiting an answer that cannot arrive. */
  disconnected(info = {}) {
    this.router.release(ERRORS.not_connected);
    this.dispatcher.release(ERRORS.not_connected);
    if (this.state !== 'stopped') this.state = 'disconnected';
    this.log('disconnected', info);
    try {
      this.dispatcher.status('runtime.disconnected', { code: info.code ?? null, reason: info.reason ?? null });
    } catch {
      // A socket that is already gone cannot carry the report; the next connection will.
    }
  }

  /** One inbound message: EVENT replies settle a promise; everything else is routed. */
  receive(text) {
    let message = null;
    try {
      message = JSON.parse(text);
    } catch {
      this.log('message-invalid', String(text).slice(0, 120));
      return;
    }
    if (isPlain(message) && message.endpoint === ENDPOINTS.event && typeof message.replyTo === 'string') {
      const settled = this.dispatcher.settle(message);
      if (settled !== true) this.router.settle(message);
      return;
    }
    // A CONTROL ack/result that answers nothing is a stale frame, not a command: answering it would start
    // a conversation between two servers about a message neither of them is waiting for.
    if (
      isPlain(message) &&
      message.endpoint === ENDPOINTS.control &&
      (message.action === CONTROL.ack || message.action === CONTROL.result) &&
      typeof message.replyTo !== 'string'
    ) {
      return;
    }
    this.router.handle(message).catch((error) => this.log('route-failed', error?.message ?? String(error)));
  }

  /**
   * One message from a page, over the bridge.
   *
   * The document it belongs to comes from `port.sender` (tab, frame, document id) — never from the page. The
   * run id and the token the facade names are compared against the LIVE execution registry, so a page cannot
   * address another document's runtime even if it guesses ids.
   */
  async pageMessage(session, message) {
    if (message.kind === KINDS.domResult) {
      this.frame.settle(message.id ?? null, message.result ?? null);
      return { ok: true };
    }
    if (message.kind === KINDS.ready) {
      /**
       * THE `document_start` ARRIVAL — the earliest a document can be offered to the runtime.
       *
       * The relay reports itself the moment the content script runs, which is before the page's own
       * scripts. It decides NOTHING: the session's claim, the manifest match and the document claim are all
       * still made by the injector, and a relay that reconnects (a bfcache restore, a suspended worker) is
       * refused as a duplicate of the document that is already running.
       */
      const arrival = this.injector.arrived({
        session,
        url: isText(message.url) ? message.url : null,
        readyState: isText(message.readyState) ? message.readyState : null
      });
      Promise.resolve(arrival).catch((error) => this.log('arrival-failed', error?.message ?? String(error)));
      return { ok: true };
    }
    if (message.kind !== KINDS.request) {
      // Anything a later relay version adds is information, not a request.
      return { ok: true, ignored: true };
    }
    if (!isText(message.id) || !isText(message.use)) {
      return { ok: false, code: ERRORS.invalid_request, message: 'a page request needs an id and a use' };
    }
    return this.injector.handle({
      id: message.id,
      executionId: isText(message.executionId) ? message.executionId : null,
      token: isText(message.token) ? message.token : null,
      sessionId: isText(message.sessionId) ? message.sessionId : null,
      documentId: session.documentId ?? null,
      tabId: session.tabId,
      frameId: session.frameId,
      session,
      use: message.use,
      payload: isPlain(message.payload) ? message.payload : {}
    });
  }

  // ---- CONTROL handlers --------------------------------------------------------

  /**
   * CONTROL `start` — bind a session, claim its tab(s), and begin observing.
   *
   * The session context (id, run id, variables, agreement) comes from the local server. The extension
   * adopts it and never invents one; variables are held in memory for the session and never logged.
   */
  async onStart(message) {
    const data = isPlain(message.data) ? message.data : {};
    const sessionId = isText(data.sessionId) ? data.sessionId : null;
    if (!sessionId) return { ok: false, error: ERRORS.invalid_request, message: 'start names no session' };

    const bound = this.registry.bind({
      sessionId,
      executionId: isText(data.executionId) ? data.executionId : null,
      variables: isPlain(data.variables) ? data.variables : {},
      agreement: Array.isArray(data.agreement) ? data.agreement : [],
      pageId: isText(data.pageId) ? data.pageId : null,
      url: isText(data.url) ? data.url : null,
      pageTabId: Number.isInteger(data.pageTabId) ? data.pageTabId : null
    });
    if (bound.ok !== true) return bound;

    const tabs = [];
    if (Number.isInteger(data.tabId)) tabs.push(this.registry.claim(data.tabId, sessionId));
    for (const entry of Array.isArray(data.tabs) ? data.tabs : []) {
      if (Number.isInteger(entry)) tabs.push(this.registry.claim(entry, sessionId));
    }

    this.registry.observing = true;
    /**
     * THE `document_start` LANE IS ARMED BEFORE OBSERVATION STARTS, so the FIRST navigation of the session
     * already finds a relay waiting in the document instead of reaching it after `onCommitted`. It is an
     * optimisation: a browser without `chrome.scripting.registerContentScripts` reports the refusal and the
     * observer lane carries on unchanged.
     */
    const early = await this.injector.arm();
    this.observer.start();
    this.state = 'observing';

    // A tab that is ALREADY on a matching page is injected now: observation alone would wait for the next
    // navigation, and a session started on an open page must not look like it did nothing.
    const injected = [];
    for (const tabId of tabs.filter((entry) => Number.isInteger(entry))) {
      const tab = await this.tabs.get(tabId);
      if (!tab || typeof tab.url !== 'string') continue;
      const result = await this.injector.run({ tabId, frameId: 0, url: tab.url, transition: 'started' });
      injected.push({ tabId, url: tab.url, ok: result.ok === true, pageId: result.pageId ?? null });
    }

    const opened = [];
    for (const entry of Array.isArray(data.targets) ? data.targets : []) {
      const url = isText(entry) ? entry : isText(entry?.target) ? entry.target : null;
      if (!url) continue;
      const result = await this.openTarget({ sessionId, url, pageId: isText(entry?.pageId) ? entry.pageId : null });
      opened.push({ url, ok: result.ok === true, tabId: result.tabId ?? null, error: result.error ?? null });
    }

    this.log('started', `${sessionId} tabs=${tabs.filter(Boolean).join(',')}`);
    this.dispatcher.status('runtime.started', {
      sessionId,
      executionId: bound.session.executionId,
      observing: true,
      tabs: tabs.filter(Boolean),
      opened,
      injected,
      // WHAT THE `document_start` LANE COVERS, or why it is not there.
      early:
        early?.ok === true
          ? { id: early.id ?? null, matches: early.matches ?? [], reused: early.reused === true }
          : { error: early?.error ?? 'early_unavailable' }
    });
    return {
      ok: true,
      data: {
        sessionId,
        executionId: bound.session.executionId,
        observing: true,
        tabs: tabs.filter(Boolean),
        opened,
        injected,
        early:
          early?.ok === true
            ? { id: early.id ?? null, matches: early.matches ?? [], reused: early.reused === true }
            : { error: early?.error ?? 'early_unavailable' }
      }
    };
  }

  /**
   * CONTROL `stop` — end one session (or every session), close the tabs it opened, and stop observing when
   * none is left.
   *
   * A STOP IS THE OPERATOR CLOSING THE WORK, so the window the session opened for it goes with it: leaving
   * it behind leaves a page running nothing, and the next start would open a second one. ONLY the tabs this
   * runtime OPENED are closed — a tab the operator had already (the one a `start` claimed) is theirs and is
   * never touched. The answer names what was closed, so the local server can see the difference between
   * "closed" and "already gone".
   */
  async onStop(message) {
    const data = isPlain(message.data) ? message.data : {};
    const sessionId = isText(data.sessionId) ? data.sessionId : null;
    // THE TABS ARE READ BEFORE THE SESSION IS DROPPED: unbinding/resetting forgets what it opened.
    const closing = sessionId
      ? this.registry.openedBy(sessionId)
      : this.registry.openedTabs().map((entry) => entry.tabId);

    const ended = sessionId
      ? this.registry.unbind(sessionId)
      : { removed: true, ended: this.registry.reset('runtime_stopped').ended };

    // The session's live runtimes end with it: their subscriptions, domains and pending requests belong to
    // the session that just stopped, and leaving them registered would keep a debugger lease alive.
    if (sessionId) await this.injector.revoke(sessionId);

    if (this.registry.started().length === 0) {
      this.registry.observing = false;
      this.observer.stop();
      await this.injector.reset('runtime_stopped');
      this.state = 'authenticated';
    }

    const closed = [];
    for (const tabId of closing) {
      const result = await this.tabs.close(tabId);
      this.registry.forgetOpened(tabId);
      this.registry.unclaim(tabId);
      closed.push({ tabId, closed: result?.closed === true });
    }

    this.log('stopped', `${sessionId ?? 'all'}${closed.length ? ` tabs=${closed.map((entry) => entry.tabId).join(',')}` : ''}`);
    this.dispatcher.status('runtime.stopped', { sessionId, ended: ended.ended ?? [], closed });
    return {
      ok: true,
      data: { sessionId, ended: ended.ended ?? [], closed, observing: this.registry.observing === true }
    };
  }

  /** CONTROL `config` — a session's variables, run id or event agreement changed. */
  async onConfig(message) {
    const data = isPlain(message.data) ? message.data : {};
    const sessionId = isText(data.sessionId) ? data.sessionId : this.registry.started()[0]?.sessionId ?? null;
    const session = this.registry.session(sessionId);
    if (!session) return { ok: false, error: ERRORS.session_unknown, message: 'that session is not running' };
    session.update({
      executionId: data.executionId,
      variables: data.variables,
      agreement: data.agreement,
      pageId: data.pageId,
      url: data.url
    });
    if (Array.isArray(data.tabs)) for (const tabId of data.tabs) this.registry.claim(tabId, session.sessionId);
    this.dispatcher.status('runtime.configured', { sessionId: session.sessionId });
    return { ok: true, data: { sessionId: session.sessionId, executionId: session.executionId } };
  }

  /** CONTROL `open` / `navigate` — open one url the local server named, then inject if it matches. */
  async onOpen(message) {
    const data = isPlain(message.data) ? message.data : {};
    const sessionId = isText(data.sessionId) ? data.sessionId : null;
    if (!sessionId) return { ok: false, error: ERRORS.invalid_request, message: 'open names no session' };
    if (!this.registry.session(sessionId)) {
      return { ok: false, error: ERRORS.session_unknown, message: 'that session is not running' };
    }
    if (!isText(data.url)) return { ok: false, error: ERRORS.invalid_request, message: 'open names no url' };
    const result = await this.openTarget({
      sessionId,
      url: data.url,
      pageId: isText(data.pageId) ? data.pageId : null
    });
    return result.ok === true ? { ok: true, data: result } : result;
  }

  /**
   * Opens one url for a session, waits for the document, claims the tab, and lets the manifest decide
   * whether anything runs. The extension never opens a url the local server did not name.
   *
   * THE TAB IS REMEMBERED AS THE SESSION'S OWN (`markOpened`), because a tab this runtime created has to be
   * closable when the operator stops the session — a claim alone also covers the operator's own window,
   * which a stop must never close.
   */
  async openTarget({ sessionId, url, pageId = null }) {
    const opened = await this.tabs.open(url);
    if (opened.ok !== true) return opened;

    this.registry.claim(opened.tabId, sessionId);
    this.registry.markOpened(opened.tabId, sessionId);
    const ready = await this.tabs.wait(opened.tabId);
    const landed = ready.url ?? opened.url ?? url;
    this.log('target-opened', `tab=${opened.tabId} url=${landed} page=${pageId ?? '-'}`);

    const injected = await this.injector.run({
      tabId: opened.tabId,
      frameId: 0,
      url: landed,
      transition: 'opened'
    });
    return {
      ok: true,
      tabId: opened.tabId,
      url: landed,
      pageId,
      requested: url,
      injected: injected.ok === true ? injected : null,
      ...(injected.ok === true
        ? {}
        : { injection: { error: injected.error ?? null, ignored: injected.ignored === true } })
    };
  }

  /** CONTROL `proxy` — apply or clear the proxy of this Chrome profile. */
  async onProxy(message) {
    const data = isPlain(message.data) ? message.data : {};
    const applied = await this.proxies.apply(isPlain(data.proxy) ? data.proxy : null);
    this.dispatcher.status('proxy.state', { applied: applied.applied ?? null, error: applied.error ?? null });
    return applied.ok === true ? { ok: true, data: { applied: applied.applied ?? null } } : applied;
  }

  /** CONTROL `sync` — what this instance holds, so the local server can re-deliver if it is behind. */
  async onSync() {
    const payload = await this.sync.status();
    return {
      ok: true,
      data: {
        payload: { payloadId: payload.payloadId, version: payload.version, state: payload.state },
        extensionId: this.registry.extensionId,
        connectionId: this.registry.connectionId,
        observing: this.registry.observing === true
      }
    };
  }

  // ---- PAYLOAD handlers --------------------------------------------------------

  /** PAYLOAD `package` / `update` — validate, verify, store, and report. */
  async onPackage(message) {
    const data = isPlain(message.data) ? message.data : {};
    const applied = await this.sync.apply(data);
    if (applied.ok !== true) {
      this.dispatcher.status('payload.refused', { error: applied.error ?? null, message: applied.message ?? null });
      return applied;
    }

    this.state = this.registry.started().length > 0 ? 'observing' : 'synchronized';
    /**
     * A NEW PACKAGE MAY NAME DIFFERENT ORIGINS, so a session that is already running re-registers the
     * `document_start` lane from the manifest that just arrived.
     */
    if (this.registry.started().length > 0) await this.injector.arm();
    this.dispatcher.status('payload.synchronized', applied.data ?? {});
    return applied;
  }

  /** PAYLOAD `revoke` — the local server withdrew the package this instance holds. */
  async onRevoke(message) {
    const data = isPlain(message.data) ? message.data : {};
    const revoked = await this.sync.revoke({
      payloadId: isText(data.payloadId) ? data.payloadId : null,
      version: isText(data.version) ? data.version : null
    });
    if (revoked.ok === true && revoked.data?.revoked === true) {
      await this.injector.reset('payload_revoked');
      this.state = 'authenticated';
    }
    this.dispatcher.status('payload.revoked', revoked.data ?? {});
    return revoked;
  }

  // ---- state -------------------------------------------------------------------

  /** The stored configuration, for the options page (never a credential: there is none). */
  async configSnapshot() {
    const [url, label, id] = await Promise.all([this.config.url(), this.config.label(), this.config.id()]);
    return { url, label, id };
  }

  /** Asks the local server to re-deliver the payload package (a CONTROL `sync`). */
  async requestPackage() {
    if (this.socket.connected !== true) return { ok: false, error: ERRORS.not_connected };
    const message = envelope({
      endpoint: ENDPOINTS.control,
      action: CONTROL.sync,
      id: uid('SYNC'),
      data: {}
    });
    const waiting = this.router.wait(message.id, HANDSHAKE_TIMEOUT_MS);
    const sent = this.router.send(message);
    if (sent.ok !== true) return sent;
    const answer = await waiting;
    return answer ? { ok: answer.ok === true, data: answer.data ?? {} } : { ok: false, error: ERRORS.request_timeout };
  }

  /** The whole non-secret snapshot a status query and the options page read. */
  status() {
    return {
      version: VERSION,
      state: this.state,
      extensionId: this.registry.extensionId,
      connectionId: this.registry.connectionId,
      socket: this.socket.state(),
      registry: this.registry.state(),
      router: this.router.state(),
      dispatcher: this.dispatcher.state(),
      bridge: this.bridge.state(),
      debugger: this.engine.state(),
      domains: this.domains.state(),
      targets: this.targets.state(),
      injector: this.injector.state(),
      observer: this.observer.state(),
      proxy: this.proxies.state(),
      payload: {
        state: this.sync.last.state,
        at: this.sync.last.at,
        payloadId: this.sync.last.payloadId,
        version: this.sync.last.version,
        error: this.sync.last.error ?? null
      },
      log: this.ring.slice(-40)
    };
  }
}
