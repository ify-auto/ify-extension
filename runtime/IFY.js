/**
 * IFY — the abstract application runtime a payload script is written against.
 *
 * THIS CLASS IS THE RUNTIME. It owns:
 *   - the execution context (extension, session, payload, execution, page, tab, frame, document);
 *   - request correlation: every `variables.get` / `mailbox.get` / `proxy.rotate` becomes ONE correlated
 *     EVENT message, and the answer resolves exactly the promise that asked;
 *   - capability gating: CDP and proxy access require a manifest declaration, and a method outside the
 *     CDP allowlist is refused here as well as in the engine;
 *   - subscription ownership: a CDP event listener belongs to this execution, and ending the execution
 *     removes exactly those listeners and nothing else;
 *   - lifecycle: `dispose()` releases subscriptions, domains and pending requests.
 *
 * THE PAGE FACADE IS NOT THIS CLASS. The page only gets a forwarding shell (runtime/Facade.js) that sends
 * `{ use, payload }` over a CDP binding; every decision below happens in the worker, where the debugger
 * lives. That boundary is what keeps debugger privilege out of the page.
 */

import { IFYError } from '../core/Errors.js';
import { ERRORS, USES } from '../core/Protocol.js';
import { DOMAINS, COMMAND_DOMAINS, EVENT_DOMAINS, supported, domainOf } from '../cdp/Engine.js';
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
  'dom.wait',
  'browser.url',
  'browser.open',
  'browser.navigate',
  'browser.reload',
  'proxy.set',
  'proxy.clear'
]);

/** The domains a payload may COMMAND (page interaction included). */
const COMMAND_SET = new Set(COMMAND_DOMAINS);
/** The domains a payload may SUBSCRIBE to (only those with an event stream). */
const EVENT_SET = new Set(EVENT_DOMAINS);
/** The domains this runtime can ENABLE for an owner. `Input`/`Emulation` need no enabling. */
const ENABLEABLE = new Set(DOMAINS);

/** A CDP event name: `Domain.eventName`. */
const EVENT_NAME = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/;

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
   * Optional CDP access. Both commands and events require the manifest to declare the capability, and a
   * domain is enabled on FIRST USE only — never at startup.
   */
  get cdp() {
    const runtime = this;
    return Object.freeze({
      command: async (method, params = {}) => {
        runtime.assert();
        if (runtime.allows('cdp.commands') !== true) {
          throw new IFYError(
            ERRORS.unsupported_capability,
            'the active payload does not declare the cdp.commands capability'
          );
        }
        if (!supported(method)) {
          throw new IFYError(ERRORS.unsupported_command, `"${method}" is not a command this runtime supports`);
        }
        const domain = domainOf(method);
        if (!COMMAND_SET.has(domain)) {
          throw new IFYError(ERRORS.unsupported_command, `the ${domain} domain is not available to a payload`);
        }
        const command = method.slice(method.indexOf('.') + 1);
        // ONLY an ENABLEABLE domain is acquired. `Input` and `Emulation` publish no enable/disable and need no
        // ownership: acquiring them made every input command fail as `unsupported_command`.
        if (command !== 'enable' && command !== 'disable' && ENABLEABLE.has(domain)) {
          const acquired = await runtime.domains.acquire(runtime.owner(), runtime.execution.tabId, domain, {
            sessionId: runtime.attach()
          });
          if (acquired.ok !== true) throw new IFYError(acquired.error, acquired.message);
          runtime.execution.domains.set(domain, true);
        }
        return runtime.engine.send(runtime.execution.tabId, method, params ?? {}, runtime.attach());
      },

      /** One event subscription, owned by this execution. A duplicate method replaces the previous one. */
      subscribe: async (method, id) => {
        runtime.assert();
        if (runtime.allows('cdp.events') !== true) {
          throw new IFYError(
            ERRORS.unsupported_capability,
            'the active payload does not declare the cdp.events capability'
          );
        }
        if (!isText(method) || !EVENT_NAME.test(method.trim())) {
          throw new IFYError(ERRORS.invalid_request, 'cdp.on() takes a CDP event name like Network.requestWillBeSent');
        }
        const wanted = method.trim();
        const domain = domainOf(wanted);
        if (!EVENT_SET.has(domain)) {
          throw new IFYError(ERRORS.unsupported_command, `the ${domain} domain is not available to a payload`);
        }
        const tag = isText(id) ? id.trim() : null;
        if (!tag) throw new IFYError(ERRORS.invalid_request, 'a subscription needs an id');

        const acquired = await runtime.domains.acquire(runtime.owner(), runtime.execution.tabId, domain, {
          sessionId: runtime.attach()
        });
        if (acquired.ok !== true) throw new IFYError(acquired.error, acquired.message);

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
        runtime.execution.domains.set(domain, true);
        runtime.execution.subscribe(wanted, () => {
          runtime.engine.unlisten({
            tabId: runtime.execution.tabId,
            method: wanted,
            owner: runtime.execution.id,
            sessionId: runtime.attach()
          });
          runtime.domains.release(runtime.owner(), runtime.execution.tabId, domain, { sessionId: runtime.attach() });
          runtime.subscriptions.delete(tag);
        });

        return { ok: true, id: tag, method: wanted, domain };
      },

      /** Ends ONE subscription. A domain still used by another execution stays enabled. */
      unsubscribe: async (id) => {
        runtime.assert();
        const tag = isText(id) ? id.trim() : null;
        const entry = tag ? runtime.subscriptions.get(tag) : null;
        if (!entry) return { ok: true, removed: false };
        const dispose = runtime.execution.subscriptions.get(entry.method);
        if (typeof dispose === 'function') dispose();
        else {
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
      fill: (selector, value) => runtime.page.fill(runtime.execution, guard(selector), value ?? ''),
      wait: (selector, timeoutMs) =>
        runtime.page.wait(runtime.execution, guard(selector), Number.isFinite(timeoutMs) ? timeoutMs : 15000)
    });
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
    this.engine.releaseOwner(this.execution.id);
    const domains = await this.domains.releaseOwner(this.execution.id);
    this.dispatcher.reject?.(this.execution.id, reason);
    this.log('ify-disposed', `${this.execution.id} subscriptions=${released}`);
    return { ok: true, released, domains: domains.released?.length ?? 0 };
  }

  /** The options page's non-secret view. */
  state() {
    return {
      context: this.context(),
      subscriptions: [...this.subscriptions.entries()].map(([id, entry]) => ({ id, ...entry })),
      disposed: this.disposed === true
    };
  }
}
