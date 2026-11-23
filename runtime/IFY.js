/**
 * IFY — the abstract application runtime a payload script is written against.
 *
 * THIS CLASS IS THE RUNTIME. It owns:
 *   - the execution context (extension, session, payload, execution, page, tab, frame, document);
 *   - request correlation: every `variables.get` / `mailbox.get` / `proxy.rotate` becomes ONE correlated
 *     EVENT message, and the answer resolves exactly the promise that asked;
 *   - CDP: `IFY.cdp` is a thin wrapper around `chrome.debugger` with NO method allowlist and NO manifest
 *     capability — any method Chrome accepts is sent, and any event the target emits can be subscribed to;
 *     only the attach lifecycle, correlation, timeouts and subscription ownership are added here;
 *   - proxy gating: `IFY.proxy` still requires the manifest's `proxy` capability;
 *   - subscription ownership: a CDP event listener belongs to this execution, and ending the execution
 *     removes exactly those listeners and nothing else;
 *   - lifecycle: `dispose()` releases subscriptions, domains and pending requests.
 *
 * THE PAGE FACADE IS NOT THIS CLASS. The page only gets a forwarding shell (runtime/Facade.js) that sends
 * `{ use, payload }` over the page bridge (bridge/Relay.js → a `chrome.runtime` Port); every decision below
 * happens in the worker. That boundary is what keeps debugger privilege out of the page — and it is also
 * why a payload runs and talks to the runtime with the debugger detached.
 */

import { IFYError } from '../core/Errors.js';
import { ERRORS, USES, notify as notification } from '../core/Protocol.js';
import { DOMAINS, domainOf, isMethodName } from '../cdp/Engine.js';
import { isPlain, isText } from '../core/Errors.js';

/** The uses a page may ask for. Anything else is refused by name. */
const ALLOWED_USES = new Set([
  'variables.get',
  'mailbox.get',
  'event.send',
  'proxy.rotate',
  'cdp.command',
  'cdp.subscribe',
  'cdp.unsubscribe',
  'cdp.enabled',
  'dom.query',
  'dom.text',
  'dom.click',
  'dom.fill',
  'dom.upload',
  'dom.wait',
  'browser.url',
  'browser.open',
  'browser.navigate',
  'browser.reload',
  'proxy.set',
  'proxy.clear'
]);

/** The domains this runtime can ENABLE for an owner. Everything else is the payload's to enable. */
const ENABLEABLE = new Set(DOMAINS);

/**
 * A FILE VARIABLE, as the local server resolves it: the reference plus the absolute path of the
 * stored bytes. The payload never sees a filename pretending to be a file.
 */
function isFileReference(value) {
  return isPlain(value) && value.kind === 'file' && isText(value.path);
}

export class IFY {
  /**
   * @param {object} options
   * @param {object} options.execution - the Execution this runtime serves
   * @param {object} options.session - the Session that owns it
   * @param {object} options.manifest - the payload Manifest
   * @param {object} options.dispatcher - the EVENT Dispatcher
   * @param {object} options.engine - the CDP Engine
   * @param {object} options.domains - the Domains registry
   * @param {object} options.page - the page operations adapter
   * @param {object} options.tabs - the tab helper
   * @param {object} options.proxy - the proxy adapter
   * @param {(id: string, method: string, params: object) => any} options.deliver - sends a CDP event to the page
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({
    execution,
    session,
    manifest,
    dispatcher,
    engine,
    domains,
    page,
    tabs,
    proxy,
    targets = null,
    deliver = () => {},
    log = () => {}
  }) {
    this.execution = execution;
    this.session = session;
    this.manifest = manifest;
    this.dispatcher = dispatcher;
    this.engine = engine;
    this.domains = domains;
    this.page = page;
    this.tabs = tabs;
    /** The proxy ADAPTER. The public `proxy` handle is a getter, so the adapter is stored under its own name. */
    this.proxies = proxy;
    this.targets = targets;
    this.deliver = deliver;
    this.log = log;
    /** subscription id -> { method, domain } */
    this.subscriptions = new Map();
    /** The CDP consumer of this execution (its debugger session), or null when it never used CDP. */
    this.cdpConsumer = null;
    /** Every CDP consumer token this runtime holds, for dispose. */
    this.consumers = new Set();
    this.disposed = false;
  }

  /** This execution's context, as the local server will see it. */
  context() {
    return Object.freeze({
      extensionId: this.session?.extensionId ?? null,
      sessionId: this.session.sessionId,
      executionId: this.execution.runId ?? this.execution.id,
      payloadId: this.execution.payloadId,
      payloadVersion: this.execution.payloadVersion,
      pageId: this.execution.pageId,
      tabId: this.execution.tabId,
      frameId: this.execution.frameId,
      documentId: this.execution.documentId,
      url: this.execution.url,
      script: this.execution.script,
      pageTabId: this.session?.pageTabId ?? null
    });
  }

  /**
   * THE CONTEXT A REQUEST CARRIES.
   *
   * The local server authorizes a read or an event against the RUN that owns the page key it issued
   * (`pageTabId`), not against Chrome's tab id — which it has never seen. The browser's own tab and frame
   * travel alongside, for diagnostics, and are never used as the page key.
   */
  server() {
    return {
      ...this.context(),
      tabId: this.session?.pageTabId ?? null,
      frameId: 0,
      browserTabId: this.execution.tabId,
      documentFrameId: this.execution.frameId
    };
  }

  /** Whether the payload declared a capability. */
  allows(capability) {
    return this.manifest?.allows?.(capability) === true;
  }

  /** Refuses a request from an execution that has ended (a stale context never leaks data). */
  assert() {
    if (this.disposed || this.execution?.ended === true) {
      throw new IFYError(ERRORS.execution_stale, 'this execution has ended; its context is closed');
    }
  }

  /** One correlated EVENT request. */
  async request(use, input = {}, { timeoutMs = 60000 } = {}) {
    this.assert();
    return this.dispatcher.request(use, input, this.server(), { execution: this.execution, timeoutMs });
  }

  /** Routes one use the page sent. This is the page → runtime entry point. */
  async handle(use, payload = {}) {
    this.assert();
    if (!ALLOWED_USES.has(use)) {
      throw new IFYError(ERRORS.unknown_action, `"${use}" is not a request the IFY runtime serves`);
    }
    if (!isPlain(payload)) throw new IFYError(ERRORS.invalid_request, 'a request payload must be an object');

    switch (use) {
      case 'variables.get':
        return this.variables.get(payload.path);
      case 'mailbox.get':
        return this.mailbox.get(payload);
      case 'event.send':
        return this.event.send(payload);
      case 'proxy.rotate':
        return this.proxy.rotate(payload);
      case 'cdp.command':
        return this.cdp.command(payload.method, payload.params);
      case 'cdp.subscribe':
        return this.cdp.subscribe(payload.method, payload.id);
      case 'cdp.unsubscribe':
        return this.cdp.unsubscribe(payload.id);
      case 'cdp.enabled':
        return this.cdp.enabled(payload.domain);
      case 'dom.query':
        return this.dom.query(payload.selector);
      case 'dom.text':
        return this.dom.text(payload.selector);
      case 'dom.click':
        return this.dom.click(payload.selector);
      case 'dom.fill':
        return this.dom.fill(payload.selector, payload.value);
      case 'dom.upload':
        return this.dom.upload(payload.selector, payload.file);
      case 'dom.wait':
        return this.dom.wait(payload.selector, payload.timeoutMs);
      case 'browser.url':
        return this.browser.url();
      case 'browser.open':
        return this.browser.open(payload.url);
      case 'browser.navigate':
        return this.browser.navigate(payload.url);
      case 'browser.reload':
        return this.browser.reload(payload.ignoreCache === true);
      case 'proxy.set':
        return this.proxy.set(payload.proxy);
      case 'proxy.clear':
        return this.proxy.clear();
      default:
        throw new IFYError(ERRORS.unknown_action, `"${use}" is not a request the IFY runtime serves`);
    }
  }

  // ---- variables ---------------------------------------------------------------

  /** `await IFY.variables.get('email')` — resolved by the local server, never by this extension. */
  get variables() {
    const runtime = this;
    return Object.freeze({
      get: async (path) => {
        runtime.assert();
        if (!isText(path)) throw new IFYError(ERRORS.invalid_request, 'variables.get() takes a declared path');
        const answer = await runtime.request(USES.variables, { path: path.trim(), pageId: runtime.execution.pageId });
        if (answer === null || answer === undefined) return null;
        if (isPlain(answer) && answer.ok === false) throw runtime.refuse(answer);
        return isPlain(answer) && Object.prototype.hasOwnProperty.call(answer, 'value') ? answer.value : answer;
      },
      /** Whether the manifest declares the path (a payload cannot read what it did not declare). */
      declares: (path) => runtime.manifest?.declares?.(path) === true
    });
  }

  // ---- mailbox -----------------------------------------------------------------

  /** `await IFY.mailbox.get({ folder: 'inbox' })` — the session profile's mailbox, read-only. */
  get mailbox() {
    const runtime = this;
    return Object.freeze({
      get: async (options = {}) => {
        runtime.assert();
        const input = typeof options === 'string' ? { filter: options } : isPlain(options) ? options : {};
        let filter = isText(input.filter) ? input.filter.trim() : null;
        if (isText(input.folder)) {
          const scope = `in:${input.folder.trim()}`;
          filter = filter ? `${filter} ${scope}` : scope;
        }
        if (!filter) throw new IFYError(ERRORS.invalid_request, 'mailbox.get() takes a folder or a Gmail filter');
        const answer = await runtime.request(USES.mailbox, {
          filter,
          limit: Number.isInteger(input.limit) ? input.limit : null,
          pageToken: isText(input.pageToken) ? input.pageToken : null
        });
        if (isPlain(answer) && answer.ok === false) throw runtime.refuse(answer);
        return Array.isArray(answer?.emails) ? answer.emails : [];
      }
    });
  }

  // ---- events ------------------------------------------------------------------

  /** `IFY.event.send('booking.started', { … })` — one application event on the EVENT endpoint. */
  get event() {
    const runtime = this;
    return Object.freeze({
      /** A fresh name that satisfies the manifest's own declaration. */
      name: (type) => runtime.name(type),

      send: async (first, second) => {
        runtime.assert();
        const input = typeof first === 'string' ? { type: first, data: second } : isPlain(first) ? first : {};
        const type = isText(input.type) ? input.type.trim() : '';
        if (!type) throw new IFYError(ERRORS.invalid_request, 'an event needs a type');
        if (runtime.session?.allows(type) !== true) {
          throw new IFYError(ERRORS.unauthorized, `this session did not agree to "${type}"`);
        }
        const name = isText(input.name) ? input.name.trim() : runtime.name(type);

        /**
         * PROGRESS IS A NOTIFICATION, NOT AN EVENT RECORD.
         *
         * The local server owns progress: it associates the event with the session the execution belongs
         * to and publishes it to the Sessions page. It must NOT reach the main server, so it travels on the
         * existing `event/notify` action — the one-way delivery contract — instead of `event.send`'s
         * request/answer path, which records an application event upstream.
         *
         * Nothing here interprets a status or a sound: the payload's object is forwarded as it is, together
         * with the execution context the server resolves the session by. The send result is the transport's
         * own answer (connected or not); the server's delivery acknowledgement arrives as `event/result`
         * and needs no one to wait for it.
         */
        if (type === 'progress') {
          const context_ = runtime.server();
          const sent = runtime.dispatcher.send(
            notification(type, {
              name,
              sessionId: context_.sessionId ?? null,
              executionId: context_.executionId ?? null,
              url: context_.url ?? null,
              pageId: context_.pageId ?? null,
              data: input.data === undefined ? {} : input.data
            })
          );
          if (sent?.ok !== true) {
            throw new IFYError(
              sent?.error ?? ERRORS.not_connected,
              sent?.message ?? 'the local server did not receive the progress event'
            );
          }
          return { ok: true, type, notified: true };
        }

        const answer = await runtime.request('event.send', {
          name,
          type,
          data: input.data === undefined ? {} : input.data,
          pageId: runtime.execution.pageId,
          url: runtime.execution.url
        });
        if (isPlain(answer) && answer.ok === false) throw runtime.refuse(answer);
        return answer?.event ?? answer ?? null;
      }
    });
  }

  // ---- CDP ---------------------------------------------------------------------

  /** The flattened CDP child session for this execution's frame, or null for the page target itself. */
  attach() {
    return this.targets?.session?.(this.execution.tabId, this.execution.frameId)?.sessionId ?? null;
  }

  /**
   * CDP — a thin wrapper around `chrome.debugger`, with NO allowlist and NO capability.
   *
   * `command` sends ANY method Chrome accepts; `subscribe` listens to ANY event the target emits. The
   * runtime adds only what a page cannot do for itself: the attach lifecycle (first use attaches, the
   * session stays for the execution), correlation, timeouts, and subscription ownership (a listener belongs
   * to ONE execution and is removed when it ends).
   *
   * Domain ownership is separate from permission: the domains this runtime knows how to enable (`DOMAINS`)
   * are acquired/disabled with reference counts; any other domain (`Fetch`, `Debugger`, `Storage`, …) is the
   * payload's to enable with `<Domain>.enable` before it subscribes to that domain's events.
   */
  get cdp() {
    const runtime = this;
    return Object.freeze({
      command: async (method, params = {}) => {
        runtime.assert();
        if (!isMethodName(method)) {
          throw new IFYError(ERRORS.invalid_request, 'cdp.command(method, params) takes a CDP method name like DOM.getDocument');
        }
        const domain = domainOf(method);
        const command = method.slice(method.indexOf('.') + 1);

        /**
         * THE DEBUGGER IS ACQUIRED HERE, on the payload's FIRST CDP operation, and kept for the execution so
         * the session stays stateful (node ids, object ids, contexts). A DOM read, a variable, an event and a
         * mailbox never reach this line, which is why they work with no debugger at all.
         */
        const run = async () => {
          await runtime.holdCdP('cdp.command');
          // ONLY a domain this runtime can own is acquired here. Every other domain is left untouched: the
          // command is forwarded as-is and Chrome is the authority on whether it exists.
          if (command !== 'enable' && command !== 'disable' && ENABLEABLE.has(domain)) {
            const acquired = await runtime.domains.acquire(runtime.owner(), runtime.execution.tabId, domain, {
              sessionId: runtime.attach()
            });
            if (acquired.ok !== true) throw new IFYError(acquired.error, acquired.message);
            runtime.execution.domains.set(domain, true);
          }
          return runtime.engine.send(runtime.execution.tabId, method, params ?? {}, runtime.attach());
        };

        try {
          return await run();
        } catch (error) {
          /**
           * AN UNEXPECTED DETACH IS NOT A DEAD END. Chrome dropped the session (DevTools opened, the tab
           * reloaded); this execution's consumer is stale, so it is replaced and the command is retried ONCE.
           * A second failure is reported as it is.
           */
          if (error?.code === ERRORS.cdp_detached) {
            await runtime.refreshCdP('cdp.command');
            return run();
          }
          throw error;
        }
      },

      /** One event subscription, owned by this execution. A duplicate method replaces the previous one. */
      subscribe: async (method, id) => {
        runtime.assert();
        if (!isMethodName(method)) {
          throw new IFYError(ERRORS.invalid_request, 'cdp.on() takes a CDP event name like Network.requestWillBeSent');
        }
        const wanted = method.trim();
        const domain = domainOf(wanted);
        const tag = isText(id) ? id.trim() : null;
        if (!tag) throw new IFYError(ERRORS.invalid_request, 'a subscription needs an id');

        // A SUBSCRIPTION USES THE EXECUTION'S CDP SESSION (attaching it on first CDP use). The events only
        // exist while the target is attached, and the target stays attached while this execution lives — the
        // subscription ending does not detach a session a later command of the same payload may still need.
        await runtime.holdCdP('cdp.subscribe');

        // Only a domain this runtime can own is enabled here. A raw domain (`Fetch`, `Debugger`, …) is the
        // payload's to enable itself; subscribing does not pretend to own it.
        const owned = ENABLEABLE.has(domain);
        if (owned) {
          const acquired = await runtime.domains.acquire(runtime.owner(), runtime.execution.tabId, domain, {
            sessionId: runtime.attach()
          });
          if (acquired.ok !== true) throw new IFYError(acquired.error, acquired.message);
        }

        // One listener per execution+method: a second subscription replaces the first rather than doubling.
        runtime.engine.unlisten({
          tabId: runtime.execution.tabId,
          method: wanted,
          owner: runtime.execution.id,
          sessionId: runtime.attach()
        });
        runtime.engine.listen({
          tabId: runtime.execution.tabId,
          method: wanted,
          owner: runtime.execution.id,
          sessionId: runtime.attach(),
          handler: (event) => runtime.deliver(tag, wanted, event.params)
        });

        runtime.subscriptions.set(tag, { method: wanted, domain });
        runtime.execution.domains.set(domain, owned);
        runtime.execution.subscribe(wanted, () => {
          runtime.engine.unlisten({
            tabId: runtime.execution.tabId,
            method: wanted,
            owner: runtime.execution.id,
            sessionId: runtime.attach()
          });
          // Only a domain this runtime owns is released here; a raw domain was never acquired by it.
          if (owned) {
            runtime.domains.release(runtime.owner(), runtime.execution.tabId, domain, { sessionId: runtime.attach() });
          }
          runtime.subscriptions.delete(tag);
        });

        return { ok: true, id: tag, method: wanted, domain };
      },

      /**
       * Ends ONE subscription. A domain still used by another execution stays enabled, and the execution's
       * CDP session is released separately (when nothing else needs it).
       */
      unsubscribe: async (id) => {
        runtime.assert();
        const tag = isText(id) ? id.trim() : null;
        const entry = tag ? runtime.subscriptions.get(tag) : null;
        if (!entry) return { ok: true, removed: false };
        // `Execution.unsubscribe` REMOVES the disposer and runs it, so the ownership map does not keep a
        // subscription that no longer exists (which would keep the debugger attached for ever).
        const removed = runtime.execution.unsubscribe(entry.method);
        if (removed !== true) {
          runtime.subscriptions.delete(tag);
          runtime.engine.unlisten({
            tabId: runtime.execution.tabId,
            method: entry.method,
            owner: runtime.execution.id,
            sessionId: runtime.attach()
          });
        }
        return { ok: true, removed: true, method: entry.method };
      },

      enabled: async (domain) => {
        runtime.assert();
        return { ok: true, domain, enabled: runtime.domains.active(runtime.execution.tabId, domain, runtime.attach()) };
      }
    });
  }

  // ---- DOM, browser and proxy --------------------------------------------------

  /** Page operations, performed by the worker through CDP in this execution's own context. */
  get dom() {
    const runtime = this;
    const guard = (selector) => {
      runtime.assert();
      if (!isText(selector)) throw new IFYError(ERRORS.invalid_request, 'a DOM operation needs a selector');
      return selector.trim();
    };
    return Object.freeze({
      query: (selector) => runtime.page.query(runtime.execution, guard(selector)),
      text: (selector) => runtime.page.text(runtime.execution, guard(selector)),
      click: (selector) => runtime.page.click(runtime.execution, guard(selector)),
      fill: (selector, value) =>
        isFileReference(value)
          ? runtime.uploadFile(guard(selector), value)
          : runtime.page.fill(runtime.execution, guard(selector), value ?? ''),
      /**
       * Put a file variable into a real `<input type="file">`.
       *
       * `value` is what `IFY.variables.get('…')` returned: a reference with the resolved local path.
       * A browser will not let page script assign that path to an input, so the worker uses CDP
       * `DOM.setFileInputFiles` — the same upload interaction a person's file picker performs.
       */
      upload: (selector, file) => runtime.uploadFile(guard(selector), file),
      wait: (selector, timeoutMs) =>
        runtime.page.wait(runtime.execution, guard(selector), Number.isFinite(timeoutMs) ? timeoutMs : 15000)
    });
  }

  /**
   * Upload one stored file into the page's own file input.
   *
   * `Runtime.evaluate` finds the input and returns a REMOTE OBJECT id (never a copied path string);
   * `DOM.setFileInputFiles` then hands Chrome the resolved local path. That is the browser's real
   * file-selection operation, so an application that reads `input.files` (rather than a text value)
   * receives the file. The object is released immediately, and the reference is checked before any
   * CDP command so a path-less object is refused as a request mistake.
   */
  async uploadFile(selector, file) {
    this.assert();
    if (!isFileReference(file)) {
      throw new IFYError(
        ERRORS.invalid_request,
        'dom.upload() takes a file variable (IFY.variables.get of a type:file declaration)'
      );
    }

    const wanted = isText(selector) ? selector.trim() : '';
    if (!wanted) throw new IFYError(ERRORS.invalid_request, 'a DOM operation needs a selector');

    const expression =
      `(() => { const element = document.querySelector(${JSON.stringify(wanted)});` +
      ` return element instanceof HTMLInputElement && element.type === 'file' ? element : null; })()`;
    const found = await this.cdp.command('Runtime.evaluate', {
      expression,
      returnByValue: false,
      objectGroup: 'ify-file-upload'
    });
    const objectId = found?.result?.objectId;
    if (!objectId) {
      throw new IFYError(ERRORS.invalid_request, `no file input matches "${wanted}"`);
    }

    try {
      await this.cdp.command('DOM.setFileInputFiles', { files: [file.path], objectId });
    } finally {
      try {
        await this.cdp.command('Runtime.releaseObject', { objectId });
      } catch {
        // Releasing the remote handle is housekeeping; the upload has already been decided.
      }
    }

    return {
      ok: true,
      selector: wanted,
      uploaded: true,
      name: typeof file.name === 'string' ? file.name : null,
      size: Number.isInteger(file.size) ? file.size : null,
      fileType: typeof file.fileType === 'string' ? file.fileType : null
    };
  }

  /** Browser-level operations that do not need the payload to hold any CDP privilege itself. */
  get browser() {
    const runtime = this;
    return Object.freeze({
      url: () => runtime.page.url(runtime.execution),
      open: async (url) => {
        runtime.assert();
        if (!/^https?:\/\//i.test(String(url ?? ''))) {
          throw new IFYError(ERRORS.invalid_request, 'browser.open() takes an http(s) url');
        }
        return runtime.tabs.open(String(url));
      },
      navigate: async (url) => {
        runtime.assert();
        if (!/^https?:\/\//i.test(String(url ?? ''))) {
          throw new IFYError(ERRORS.invalid_request, 'browser.navigate() takes an http(s) url');
        }
        return runtime.page.navigate(runtime.execution, String(url));
      },
      reload: (ignoreCache = false) => {
        runtime.assert();
        return runtime.page.reload(runtime.execution, ignoreCache === true);
      }
    });
  }

  /**
   * The proxy interface.
   *
   * `rotate()` asks the LOCAL SERVER which proxy is next and applies what it returns; `set`/`clear` apply a
   * configuration this instance already holds. Applying a proxy is a Chrome-profile operation, so it needs
   * the payload to declare the `proxy` capability.
   */
  get proxy() {
    const runtime = this;
    const capable = () => {
      if (runtime.allows('proxy') !== true) {
        throw new IFYError(ERRORS.unsupported_capability, 'the active payload does not declare the proxy capability');
      }
    };
    return Object.freeze({
      rotate: async (options = {}) => {
        runtime.assert();
        capable();
        const reason = isText(options?.reason) ? options.reason : null;
        const answer = await runtime.request(USES.proxyRotate, { reason }, { timeoutMs: 90000 });
        if (isPlain(answer) && answer.ok === false) throw runtime.refuse(answer);
        const next = isPlain(answer?.proxy) ? answer.proxy : isPlain(answer?.next) ? answer.next : null;
        if (!next) return answer ?? null;
        const applied = await runtime.proxies.apply(next);
        if (applied.ok !== true) throw runtime.refuse(applied);
        return { ...answer, applied };
      },
      set: async (proxy) => {
        runtime.assert();
        capable();
        if (!isPlain(proxy)) throw new IFYError(ERRORS.invalid_request, 'proxy.set() takes a proxy object');
        return runtime.proxies.apply(proxy);
      },
      clear: async () => {
        runtime.assert();
        capable();
        return runtime.proxies.clear();
      }
    });
  }

  // ---- CDP consumers -----------------------------------------------------------

  /**
   * Takes the CDP consumer of this execution, attaching the debugger on FIRST use only.
   *
   * ONE CONSUMER PER EXECUTION, ON PURPOSE. A CDP session is stateful: `DOM.getDocument` returns a node id
   * that only means something inside the session that produced it, and `Runtime.enable` reports the contexts
   * that session can evaluate in. Detaching between two commands of the same payload (measured in Chrome)
   * makes the second command fail on a node id the new session has never seen. So the consumer is the
   * EXECUTION'S CDP session: it starts with the payload's first CDP operation and ends when the execution
   * ends — no earlier, and never for a payload that does not use CDP at all.
   *
   * The engine still counts consumers per target, so two executions (two documents, two tabs) attach once,
   * share the session, and detach only when the LAST of them is gone.
   */
  async holdCdP(reason = 'cdp') {
    if (this.cdpConsumer && this.cdpConsumer.held === true) {
      this.cdpConsumer.reasons.add(String(reason));
      return this.cdpConsumer;
    }
    const tabId = Number(this.execution.tabId);
    const acquired = await this.engine.acquire(tabId, { owner: this.execution.id, reason });
    if (acquired.ok !== true) {
      throw new IFYError(
        acquired.error ?? ERRORS.cdp_attach_failed,
        acquired.message ?? 'the debugger could not be attached to this tab'
      );
    }
    const token = { tabId, reason, reasons: new Set([String(reason)]), held: true };
    this.cdpConsumer = token;
    this.consumers.add(token);
    return token;
  }

  /** Gives one consumer back. The target detaches only when no consumer is left. */
  async releaseCdP(token) {
    if (!token || token.held !== true) return { ok: true, detached: false };
    token.held = false;
    this.consumers.delete(token);
    if (this.cdpConsumer === token) this.cdpConsumer = null;
    return this.engine.release(token.tabId, { owner: this.execution.id, reason: token.reason });
  }

  /**
   * Gives the CDP session back when this execution is not using it any more.
   *
   * Called when a payload script's run completes. A script that ran CDP commands and asked for nothing else
   * is DONE with the debugger, so the target detaches instead of following the document around. A script that
   * holds a CDP event subscription keeps its session — the events only exist while attached — and the last
   * `off()` (or the execution ending) releases it.
   */
  async releaseCdpIfIdle() {
    if (!this.cdpConsumer) return { ok: true, detached: false, idle: true };
    if (this.execution.subscriptions.size > 0) return { ok: true, detached: false, idle: false };
    return this.releaseCdP(this.cdpConsumer);
  }

  /** Drops this execution's consumer and takes a fresh one — used after an UNEXPECTED detach. */
  async refreshCdP(reason = 'cdp') {
    if (this.cdpConsumer) await this.releaseCdP(this.cdpConsumer);
    return this.holdCdP(reason);
  }

  // ---- lifecycle ---------------------------------------------------------------

  /** The owner tag every domain acquisition and CDP listener carries. */
  owner() {
    return this.execution.id;
  }

  /**
   * A fresh event name for one declared type.
   *
   * The name is generated FROM the declaration's own pattern, so a manifest with a different shape is
   * satisfied instead of being assumed to look like this one.
   */
  name(type) {
    const wanted = isText(type) ? type.trim() : '';
    const declaration = this.manifest?.declaration?.(wanted) ?? null;
    if (!declaration) {
      throw new IFYError(ERRORS.undeclared_event_type, `the active payload declares no event "${wanted}"`);
    }
    let pattern = /^EVNT(-[0-9A-Z]{2,8}){2,6}$/;
    if (isText(declaration.name)) {
      try {
        pattern = new RegExp(`^(?:${declaration.name.trim()})$`);
      } catch {
        // A declaration the runtime cannot compile falls back to the approved generic shape.
      }
    }
    const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const segment = () => {
      let out = '';
      for (let index = 0; index < 4; index += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
      return out;
    };
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = `EVNT-${segment()}-${segment()}`;
      if (pattern.test(candidate)) return candidate;
    }
    throw new IFYError(ERRORS.undeclared_event_type, 'no usable event name could be generated');
  }

  /** One structured refusal, from the local server's own code. */
  refuse(answer) {
    return new IFYError(answer?.error ?? 'request_refused', answer?.message ?? 'the request was refused', {
      sessionId: this.execution.sessionId,
      pageId: this.execution.pageId
    });
  }

  /**
   * Ends the runtime: subscriptions, domains, pending requests.
   *
   * The page's facade is left in place (it is a `window` property, and removing it could break a page that
   * already captured it); what ends is the privilege behind it, so a late call from the page is refused as
   * `execution_stale` instead of being served.
   */
  async dispose(reason = 'execution_ended') {
    if (this.disposed === true) return { ok: true, released: 0 };
    this.disposed = true;
    const released = this.execution.release();
    this.subscriptions.clear();

    /**
     * CDP IS RELEASED HERE, AND ONLY CDP. Every consumer this runtime took (one per command, one per live
     * subscription) is given back, so a target left attached by this execution detaches now. The execution
     * record itself is ended by the INJECTOR, which owns the document lifetime — a debugger detach never
     * ends an execution, and an execution ending never ends another one.
     */
    const consumers = [...this.consumers];
    this.consumers.clear();
    for (const token of consumers) await this.releaseCdP(token);

    this.engine.releaseOwner(this.execution.id);
    const domains = await this.domains.releaseOwner(this.execution.id);
    this.dispatcher.reject?.(this.execution.id, reason);
    this.log('ify-disposed', `${this.execution.id} subscriptions=${released} consumers=${consumers.length}`);
    return { ok: true, released, domains: domains.released?.length ?? 0 };
  }

  /** The options page's non-secret view. */
  state() {
    return {
      context: this.context(),
      subscriptions: [...this.subscriptions.entries()].map(([id, entry]) => ({ id, ...entry })),
      consumers: this.consumers.size,
      disposed: this.disposed === true
    };
  }
}
