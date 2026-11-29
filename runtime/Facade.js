/**
 * THE PAGE-WORLD FACADE — the `IFY` global a payload script is written against.
 *
 * WHAT IT IS
 *   A self-contained bootstrap the worker installs into the page's MAIN world with `chrome.scripting`. It
 *   gives the payload `window.IFY`, keeps one promise per request id, and settles each promise when the
 *   worker answers. It also implements DOM and BOM access ITSELF, in the page, because that is where the DOM
 *   and the BOM live.
 *
 * HOW IT TALKS TO THE WORKER
 *   `window.postMessage` to the ISOLATED-world relay (`bridge/Relay.js`), which forwards over a
 *   `chrome.runtime` Port. NOT a CDP binding: `Runtime.addBinding` only exists while `chrome.debugger` is
 *   attached, and a payload must run with the debugger detached.
 *
 * WHAT THIS FILE IS NOT
 *   It is not the IFY runtime. It holds no session, no variable, no mailbox and no CDP permission. It
 *   forwards `{ use, payload }`, answers with what the worker decided, and nothing here can reach the
 *   debugger — only `IFY.cdp` asks the worker for it, one operation at a time.
 */

/**
 * The bootstrap. Self-contained on purpose: its SOURCE is what runs in the page, so it may reference nothing
 * outside itself. Everything it needs arrives in `config`.
 */
function bootstrap(config) {
  const KEY = 'IFY';
  const INSTALLED = '__ifyFacadeInstalled';
  const RESOLVE = config.resolve;
  const DELIVER = config.deliver;
  const PAGE_MARK = config.pageMark || '__ifyPage';
  const WORKER_MARK = config.workerMark || '__ifyWorker';
  const declaredEvents = Array.isArray(config.events) ? config.events : [];
  const declaredVariables = Array.isArray(config.variables) ? config.variables : [];
  const timeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 60000;
  /**
   * HOW LONG A `document_start` CALL MAY WAIT FOR THE WORKER TO CLAIM THE DOCUMENT.
   *
   * Shorter than a request timeout on purpose: a tab that no session owns never gets claimed, and a payload
   * there must fail its first IFY call quickly instead of hanging for a minute.
   */
  const bindTimeoutMs = Number.isFinite(config.bindTimeoutMs) ? config.bindTimeoutMs : 5000;

  const state = {
    executionId: config.executionId,
    runId: config.runId || config.executionId,
    token: config.token || null,
    sessionId: config.sessionId,
    pageId: config.pageId,
    bridge: config.bridge === true,
    context: config.context && typeof config.context === 'object' ? config.context : {},
    /**
     * WHETHER THE WORKER HAS CLAIMED THIS DOCUMENT.
     *
     * A `document_start` script runs BEFORE the relay connects, so at that moment the worker does not know
     * this document or its execution token. `call()` therefore waits (bounded) for the binding instead of
     * sending an unidentified request. In the ordinary lane `__ifyBind` runs before the script's first line,
     * so nothing waits.
     */
    bound: config.token ? true : false
  };
  let releaseBound = null;
  const bound = new Promise(function (resolve) {
    releaseBound = resolve;
  });

  if (window[INSTALLED] === true && window[KEY]) {
    // A second execution in the same document re-binds the facade; the worker still validates the context.
    if (typeof window.__ifyBind === 'function') window.__ifyBind(state);
    return { ok: true, installed: 'existing', executionId: state.runId };
  }

  const pending = new Map();
  const subscriptions = new Map();
  let counter = 0;
  const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function segment() {
    let out = '';
    for (let index = 0; index < 4; index += 1) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    return out;
  }

  function failure(code, message) {
    const error = new Error(message);
    error.code = code;
    error.ok = false;
    return error;
  }

  /** The origin this document may safely be addressed at (an opaque origin cannot be named). */
  function origin() {
    try {
      return location.origin && location.origin !== 'null' ? location.origin : '*';
    } catch (error) {
      return '*';
    }
  }

  function post(message) {
    try {
      window.postMessage(Object.assign({ [PAGE_MARK]: true }, message), origin());
      return true;
    } catch (error) {
      return false;
    }
  }

  /** One round trip to the worker. The id is the correlation key; answers never cross executions. */
  function call(use, payload, limit) {
    if (state.bridge !== true) {
      return Promise.reject(
        failure('bridge_unavailable', 'the IFY runtime is not attached to this document (no page bridge)')
      );
    }
    const wait = Number.isFinite(limit) ? limit : timeoutMs;
    /**
     * A `document_start` CALL WAITS FOR THIS DOCUMENT'S IDENTITY.
     *
     * The script started before the worker had seen the relay, so the request must not be posted with no
     * execution token: it waits (bounded by the same limit) until `__ifyBind` names the execution. Everything
     * else — the correlation id, the timer, the answer — is unchanged.
     */
    if (state.bound !== true) {
      return new Promise(function (resolve, reject) {
        const timer = setTimeout(function () {
          reject(
            failure('request_timeout', 'the IFY runtime did not claim this document within ' + bindTimeoutMs + ' ms')
          );
        }, bindTimeoutMs);
        bound.then(function () {
          clearTimeout(timer);
          resolve(send(use, payload, wait));
        });
      });
    }
    return send(use, payload, wait);
  }

  /** The request itself, once this document has an identity. */
  function send(use, payload, wait) {
    counter += 1;
    const id = 'REQ-' + Date.now().toString(36).toUpperCase() + '-' + segment() + counter.toString(36).toUpperCase();
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        pending.delete(id);
        reject(failure('request_timeout', 'the IFY runtime did not answer within ' + wait + ' ms'));
      }, wait);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      const sent = post({
        kind: 'request',
        id: id,
        use: use,
        payload: payload || {},
        executionId: state.runId,
        token: state.token,
        sessionId: state.sessionId,
        pageId: state.pageId
      });
      if (sent !== true) {
        clearTimeout(timer);
        pending.delete(id);
        reject(failure('bridge_unavailable', 'this document could not reach the IFY runtime'));
      }
    });
  }

  /** Settles one page-side promise with the worker's answer. */
  function settle(id, result) {
    const entry = pending.get(id);
    if (!entry) return false;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (result && result.ok === true) entry.resolve(result.data === undefined ? null : result.data);
    else {
      entry.reject(
        failure(
          (result && (result.code || result.error)) || 'request_refused',
          (result && result.message) || 'the request was refused'
        )
      );
    }
    return true;
  }

  window[RESOLVE] = settle;

  window[DELIVER] = function (id, method, params) {
    const entry = subscriptions.get(id);
    if (!entry) return false;
    try {
      entry.handler(params || {}, method);
    } catch (error) {
      /* a payload handler that throws must not break the delivery loop */
    }
    return true;
  };

  window.__ifyBind = function (next) {
    if (!next || typeof next !== 'object') return false;
    state.executionId = next.executionId;
    state.runId = next.runId || next.executionId;
    state.token = next.token || null;
    state.sessionId = next.sessionId;
    state.pageId = next.pageId;
    if (next.context && typeof next.context === 'object') state.context = next.context;
    if (next.bridge === true) state.bridge = true;
    // THE DOCUMENT NOW HAS AN IDENTITY: a call that was waiting for one may go out.
    state.bound = true;
    if (releaseBound) {
      releaseBound();
      releaseBound = null;
    }
    return true;
  };

  /**
   * THE WORKER'S MESSAGES.
   *
   *   answer    the result of one request (`settle`)
   *   event     one CDP event the payload subscribed to (`__ifyDeliver`)
   *   dom       one DOM operation the worker was asked to perform (see `domRun`)
   *
   * `event.source === window` keeps this lane inside this document: a nested frame's message carries a
   * different source and is ignored here.
   */
  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data[WORKER_MARK] !== true) return;
    if (data.kind === 'answer') {
      settle(data.id, data.result);
      return;
    }
    if (data.kind === 'event') {
      if (typeof window[DELIVER] === 'function') window[DELIVER](data.tag, data.method, data.params);
      return;
    }
    if (data.kind === 'dom') {
      Promise.resolve()
        .then(function () {
          return domRun(data.op, data.args || {});
        })
        .then(
          function (result) {
            post({ kind: 'domResult', id: data.id, result: { ok: true, data: result } });
          },
          function (error) {
            post({
              kind: 'domResult',
              id: data.id,
              result: {
                ok: false,
                code: (error && error.code) || 'request_failed',
                message: String((error && error.message) || error)
              }
            });
          }
        );
      return;
    }
    if (data.kind === 'bind' && data.state) {
      window.__ifyBind(data.state);
    }
    if (data.kind === 'close') {
      /**
       * THE WORKER IS DONE WITH THIS DOCUMENT. The facade stays on `window` (a payload may hold it) but it
       * stops pretending to be connected: every later request fails fast with `bridge_unavailable` instead
       * of waiting out its own timeout.
       */
      state.bridge = false;
      return;
    }
    if (data.kind === 'error') {
      settle(data.id, { ok: false, code: data.error || 'request_failed', message: data.message || null });
    }
  });

  /** The declared path for a short name (`email` → `schema.variables.account.email` when unique). */
  function normalizePath(path) {
    const wanted = typeof path === 'string' ? path.trim() : '';
    if (!wanted) return null;
    if (wanted.indexOf('schema.') === 0) return wanted;
    const full = 'schema.variables.' + wanted;
    if (declaredVariables.indexOf(full) >= 0) return full;
    const suffix = '.' + wanted.replace(/^variables\./, '');
    const found = declaredVariables.filter(function (entry) {
      return entry.slice(-suffix.length) === suffix;
    });
    return found.length === 1 ? found[0] : full;
  }

  /** The pattern one event declaration states, or the approved generic shape. */
  function patternFor(type) {
    const wanted = typeof type === 'string' ? type.trim() : '';
    const declaration = declaredEvents.filter(function (entry) {
      return entry && typeof entry.type === 'string' && entry.type.trim() === wanted;
    })[0];
    if (!declaration) throw failure('undeclared_event_type', 'the active payload declares no event "' + wanted + '"');
    let pattern = /^EVNT(-[0-9A-Z]{2,8}){2,6}$/;
    if (typeof declaration.name === 'string' && declaration.name.trim()) {
      try {
        pattern = new RegExp('^(?:' + declaration.name.trim() + ')$');
      } catch (error) {
        /* a declaration the page cannot compile falls back to the approved generic shape */
      }
    }
    return pattern;
  }

  function nameFor(type) {
    const pattern = patternFor(type);
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = 'EVNT-' + segment() + '-' + segment();
      if (pattern.test(candidate)) return candidate;
    }
    throw failure('undeclared_event_type', 'no usable event name could be generated');
  }

  // ---- DOM and BOM, IN THE PAGE --------------------------------------------------
  //
  // These are not requests. A payload already runs in the document, so reading a heading, filling an input
  // or clicking a button is ordinary page work: it is done here, with `document`, and it costs no debugger.
  // The shapes are the ones the runtime has always returned, so a payload that reads `index`/`tag`/`text`/
  // `visible` keeps working.

  function describe(element, index) {
    const text = String((element.innerText || element.textContent || '')).trim().replace(/\s+/g, ' ');
    const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      index: index,
      tag: element.tagName ? String(element.tagName).toLowerCase() : null,
      id: element.id || null,
      class: element.className && typeof element.className === 'string' ? element.className : null,
      name: typeof element.getAttribute === 'function' ? element.getAttribute('name') : null,
      type: typeof element.getAttribute === 'function' ? element.getAttribute('type') : null,
      text: text.slice(0, 200),
      visible: rect.width > 0 && rect.height > 0
    };
  }

  function selectorOf(args) {
    const wanted = args && typeof args.selector === 'string' ? args.selector.trim() : '';
    if (!wanted) throw failure('invalid_request', 'a DOM operation needs a selector');
    return wanted;
  }

  /** A file value is the local server's reference, resolved with an absolute stored path. */
  function isFileReference(value) {
    return Boolean(
      value &&
        typeof value === 'object' &&
        value.kind === 'file' &&
        typeof value.path === 'string' &&
        value.path.trim()
    );
  }

  function waitFor(selector, timeoutMs) {
    const limit = Number.isFinite(timeoutMs) ? Math.max(1000, timeoutMs) : 15000;
    return new Promise(function (resolve) {
      const immediate = document.querySelector(selector);
      if (immediate) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = function (found) {
        if (settled) return;
        settled = true;
        try {
          if (typeof observer.disconnect === 'function') observer.disconnect();
        } catch (error) {
          /* an observer that cannot be disconnected is already gone */
        }
        clearTimeout(timer);
        resolve(found);
      };
      const observer = new MutationObserver(function () {
        if (document.querySelector(selector)) done(true);
      });
      try {
        observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true });
      } catch (error) {
        /* a document that cannot be observed falls back to the deadline below */
      }
      const timer = setTimeout(function () {
        done(document.querySelector(selector) !== null);
      }, limit);
    });
  }

  /** ONE DOM operation, executed here. Used by `IFY.dom` and by the worker when it is asked for one. */
  function domRun(op, args) {
    const selector = selectorOf(args);
    if (op === 'query') {
      const found = document.querySelectorAll(selector);
      return Promise.resolve(Array.prototype.slice.call(found, 0, 50).map(describe));
    }
    if (op === 'text') {
      const element = document.querySelector(selector);
      if (!element) return Promise.reject(failure('invalid_request', 'no element matches "' + selector + '"'));
      return Promise.resolve(String((element.innerText || element.textContent || '')).trim());
    }
    if (op === 'click') {
      const element = document.querySelector(selector);
      if (!element) return Promise.reject(failure('invalid_request', 'no element matches "' + selector + '"'));
      if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center' });
      element.click();
      return Promise.resolve({ ok: true, selector: selector, clicked: true });
    }
    if (op === 'fill') {
      const element = document.querySelector(selector);
      if (!element) return Promise.reject(failure('invalid_request', 'no element matches "' + selector + '"'));
      const next = args && args.value !== undefined && args.value !== null ? String(args.value) : '';
      if ('value' in element) {
        const prototype = Object.getPrototypeOf(element);
        const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, 'value') : null;
        if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(element, next);
        else element.value = next;
      } else {
        element.textContent = next;
      }
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return Promise.resolve({ ok: true, selector: selector, filled: true });
    }
    if (op === 'wait') {
      return waitFor(selector, args && args.timeoutMs).then(function (found) {
        if (found !== true) {
          throw failure('request_timeout', '"' + selector + '" did not appear in time');
        }
        return { ok: true, selector: selector, appeared: true };
      });
    }
    return Promise.reject(failure('unknown_action', 'domRun does not serve "' + op + '"'));
  }

  // ---- the IFY interfaces ------------------------------------------------------

  const eventHandle = Object.freeze({
    name: nameFor,

    /** `IFY.event.send('booking.started', { … })` and `IFY.event.send({ type, name?, data })`. */
    send: function (first, second) {
      const input = typeof first === 'string' ? { type: first, data: second } : first || {};
      const type = typeof input.type === 'string' ? input.type.trim() : '';
      if (!type) return Promise.reject(failure('type_required', 'an event needs a type'));
      let name = null;
      try {
        name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : nameFor(type);
      } catch (error) {
        return Promise.reject(error);
      }
      return call('event.send', {
        name: name,
        type: type,
        data: input.data === undefined ? {} : input.data,
        pageId: state.pageId,
        url: location.href
      }).then(function (answer) {
        return answer && answer.event !== undefined ? answer.event : answer;
      });
    }
  });

  const variablesHandle = Object.freeze({
    get: function (path) {
      const wanted = normalizePath(path);
      if (!wanted) return Promise.reject(failure('invalid_request', 'variables.get() takes a declared path'));
      return call('variables.get', { path: wanted, pageId: state.pageId });
    },
    has: function (path) {
      return declaredVariables.indexOf(normalizePath(path)) >= 0;
    },
    list: function () {
      return declaredVariables.slice();
    }
  });

  const mailboxHandle = Object.freeze({
    /** `IFY.mailbox.get({ folder: 'inbox' })` or `IFY.mailbox.get({ filter: 'from:…' })`. */
    get: function (options) {
      const input = typeof options === 'string' ? { filter: options } : options || {};
      let filter = typeof input.filter === 'string' && input.filter.trim() ? input.filter.trim() : null;
      if (typeof input.folder === 'string' && input.folder.trim()) {
        const scope = 'in:' + input.folder.trim();
        filter = filter ? filter + ' ' + scope : scope;
      }
      if (!filter) {
        return Promise.reject(failure('invalid_filter', 'mailbox.get() takes a folder or a Gmail filter'));
      }
      return call('mailbox.get', {
        filter: filter,
        limit: Number.isInteger(input.limit) ? input.limit : null,
        pageToken: typeof input.pageToken === 'string' ? input.pageToken : null
      }).then(function (answer) {
        /*
         * THE TWO SHAPES THAT MEET HERE.
         *
         * The worker's IFY.mailbox.get() resolves the message ARRAY, and the page bridge delivers it as
         * `data: [...]` — so the array is the canonical answer this adapter must return. An `{ emails }`
         * object is still accepted for a direct/legacy answer; looking ONLY for `emails` silently turned
         * every real mailbox read into `[]`, which is what the real-Chrome suite caught.
         */
        if (Array.isArray(answer)) return answer;
        return Array.isArray(answer && answer.emails) ? answer.emails : [];
      });
    }
  });

  const mailHandle = Object.freeze({
    get: function (filter, options) {
      return mailboxHandle.get(Object.assign({ filter: filter }, options || {}));
    }
  });

  const cdpHandle = Object.freeze({
    /** One allowlisted CDP command. The worker acquires the debugger for exactly this command. */
    command: function (method, params) {
      return call('cdp.command', { method: method, params: params || {} }, Math.max(timeoutMs, 90000));
    },
    /** One CDP event subscription, owned by THIS execution. Returns a handle with `off()`. */
    on: function (method, handler) {
      if (typeof method !== 'string' || !method) {
        return Promise.reject(failure('invalid_request', 'cdp.on(method, handler) takes an event name'));
      }
      if (typeof handler !== 'function') {
        return Promise.reject(failure('invalid_request', 'cdp.on(method, handler) takes a handler'));
      }
      const id = 'SUB-' + segment() + '-' + segment();
      // The handler is recorded BEFORE the worker subscribes, so an event that arrives immediately is not
      // dropped by a page that has not yet stored its own handler.
      subscriptions.set(id, { handler: function (params, name) { handler(params, name); }, method: method });
      return call('cdp.subscribe', { method: method, id: id, pageId: state.pageId }).then(
        function () {
          return {
            id: id,
            method: method,
            off: function () {
              subscriptions.delete(id);
              return call('cdp.unsubscribe', { id: id }).catch(function () {
                return null;
              });
            }
          };
        },
        function (error) {
          subscriptions.delete(id);
          throw error;
        }
      );
    },
    enabled: function (domain) {
      return call('cdp.enabled', { domain: domain });
    }
  });

  /** DOM: performed in this document, never through the debugger. */
  const domHandle = Object.freeze({
    query: function (selector) {
      return domRun('query', { selector: selector });
    },
    text: function (selector) {
      return domRun('text', { selector: selector });
    },
    click: function (selector) {
      return domRun('click', { selector: selector });
    },
    fill: function (selector, value) {
      const wanted = selectorOf({ selector: selector });
      // A file variable cannot be typed into an input. It travels to the worker, which performs the
      // browser's real file-selection operation; every other value stays a local page operation.
      if (isFileReference(value)) return call('dom.upload', { selector: wanted, file: value });
      return domRun('fill', { selector: wanted, value: value === undefined ? '' : value });
    },
    upload: function (selector, file) {
      return call('dom.upload', { selector: selectorOf({ selector: selector }), file: file });
    },
    wait: function (selector, timeoutMs) {
      return domRun('wait', { selector: selector, timeoutMs: timeoutMs });
    }
  });

  const browserHandle = Object.freeze({
    /** The document's own url, read here. */
    url: function () {
      return Promise.resolve(location.href);
    },
    open: function (url) {
      return call('browser.open', { url: url }, Math.max(timeoutMs, 60000));
    },
    navigate: function (url) {
      return call('browser.navigate', { url: url }, Math.max(timeoutMs, 60000));
    },
    reload: function (options) {
      return call('browser.reload', { ignoreCache: options === true || (options && options.ignoreCache === true) });
    }
  });

  const proxyHandle = Object.freeze({
    rotate: function (options) {
      return call(
        'proxy.rotate',
        { reason: options && options.reason ? options.reason : null },
        Math.max(timeoutMs, 90000)
      );
    },
    set: function (proxy) {
      return call('proxy.set', { proxy: proxy || null }, Math.max(timeoutMs, 45000));
    },
    clear: function () {
      return call('proxy.clear', {}, Math.max(timeoutMs, 45000));
    }
  });

  const contextHandle = function () {
    const fixed = state.context || {};
    return Object.freeze({
      extensionId: fixed.extensionId ?? null,
      sessionId: state.sessionId,
      executionId: state.runId,
      payloadId: fixed.payloadId ?? null,
      payloadVersion: fixed.payloadVersion ?? null,
      pageId: state.pageId,
      tabId: fixed.tabId ?? null,
      frameId: fixed.frameId ?? null,
      script: typeof window.__ifyScript === 'string' ? window.__ifyScript : null,
      url: location.href
    });
  };

  /**
   * The declared-variable path proxy: `IFY.account.email.get()` reads `schema.variables.account.email`, and
   * `IFY['schema.variables.account.email'].get()` reads the same declaration. Both end at the worker.
   */
  function nested(prefix) {
    return new Proxy(
      {},
      {
        get: function (target, next) {
          if (typeof next !== 'string') return undefined;
          if (next === 'then' || next === 'catch' || next === 'finally') return undefined;
          if (next === 'get') {
            return function () {
              return variablesHandle.get(prefix);
            };
          }
          if (next === 'has') return function () { return variablesHandle.has(prefix); };
          if (next === 'list') return function () { return variablesHandle.list(); };
          return nested(prefix + '.' + next);
        }
      }
    );
  }

  const reserved = new Set([
    'then',
    'catch',
    'finally',
    'get',
    'set',
    'event',
    'variables',
    'mailbox',
    'mail',
    'cdp',
    // The removed CDP alias: `IFY.CDP` must be ABSENT, not a variable path named "CDP".
    'CDP',
    'dom',
    'browser',
    'proxy',
    'context',
    'length',
    'name',
    'constructor',
    'prototype',
    '__proto__',
    'toString',
    'valueOf',
    'toJSON'
  ]);

  const facade = new Proxy(Object.create(null), {
    get: function (target, property) {
      if (typeof property !== 'string') return undefined;
      if (property === 'event') return eventHandle;
      if (property === 'variables') return variablesHandle;
      if (property === 'mailbox') return mailboxHandle;
      if (property === 'mail') return mailHandle;
      if (property === 'cdp') return cdpHandle;
      if (property === 'dom') return domHandle;
      if (property === 'browser') return browserHandle;
      if (property === 'proxy') return proxyHandle;
      if (property === 'context') return contextHandle;
      if (property === 'get') {
        return function (path) {
          return variablesHandle.get(path);
        };
      }
      if (reserved.has(property)) return undefined;
      return nested(property);
    }
  });

  try {
    Object.defineProperty(window, KEY, { value: facade, configurable: true, enumerable: false, writable: false });
    Object.defineProperty(window, INSTALLED, {
      value: true,
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch (error) {
    return {
      ok: false,
      error: 'facade_refused',
      message: 'the page does not allow a global to be defined'
    };
  }

  return { ok: true, installed: 'new', executionId: state.runId, pageId: state.pageId };
}

/**
 * RUNS ONE PAYLOAD SCRIPT in the page it was installed into.
 *
 * This is the function `chrome.scripting.executeScript` is asked to call, and Chrome AWAITS the promise it
 * returns (measured), so the verdict the Injector reads is the script's real outcome. A script that throws is
 * reported as a verdict, not as a silent `null`.
 *
 * `bind: false` runs a script WITHOUT re-binding the facade. That is the `document_start` lane: the script
 * starts before the worker knows the document, so the binding arrives from the worker afterwards.
 */
async function run(input) {
  const job = input && typeof input === 'object' ? input : {};
  try {
    const IFY = window.IFY;
    if (!IFY) {
      return {
        ok: false,
        name: job.name ?? null,
        code: 'bridge_unavailable',
        message: 'the IFY runtime is not installed in this document'
      };
    }
    if (job.bind !== false && job.state && typeof window.__ifyBind === 'function') window.__ifyBind(job.state);
    window.__ifyScript = typeof job.name === 'string' ? job.name : null;
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    // eslint-disable-next-line no-new-func
    const script = new AsyncFunction(String(job.source ?? ''));
    const value = await script.call(window);
    return { ok: true, name: job.name ?? null, value: value === undefined ? null : value };
  } catch (error) {
    return {
      ok: false,
      name: job.name ?? null,
      code: typeof error?.code === 'string' ? error.code : 'script_failed',
      message: String(error?.message ?? error).slice(0, 400)
    };
  }
}

/** The expression the worker evaluates to install (or re-bind) the facade in one document. */
export function source(config) {
  return '(' + bootstrap.toString() + ')(' + JSON.stringify(config) + ')';
}

/**
 * The expression one payload script runs in.
 *
 * `IFY` is read from the page (never passed in), the script's own return value is kept, and every failure
 * becomes a serialisable verdict instead of a page exception — so the Injector can report the exact script
 * that failed without guessing.
 */
export function wrap(text, { name = null, executionId = null } = {}) {
  return '(' + run.toString() + ')(' + JSON.stringify({ source: String(text ?? ''), name, executionId }) + ')';
}

/** The page-world name a payload script sees. */
export const KEY = 'IFY';

export { bootstrap, run };
