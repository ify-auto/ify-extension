/**
 * THE PAGE-WORLD FACADE — a thin, execution-bound bootstrap that gives a payload its `IFY` global.
 *
 * WHY IT IS A FUNCTION SOURCE: the page runs in Chrome's MAIN world; the runtime lives in the service
 * worker. The two are joined by a CDP binding (`Runtime.addBinding`) the ENGINE installs — not by a
 * content script and not by `chrome.runtime` from the page. The page can therefore only ever call the
 * one binding; every decision, capability check, correlation and cleanup happens in `runtime/IFY.js`.
 *
 * WHAT THIS FILE IS NOT: it is not the IFY runtime. It holds no session, no variable, no mailbox, no CDP
 * permission. It forwards `{ use, payload }`, keeps one promise per request id, and resolves it when the
 * worker answers. A payload cannot reach `chrome.debugger` from here, because nothing here has it.
 */

/**
 * The bootstrap. Self-contained on purpose: its SOURCE is evaluated in the page, so it may reference
 * nothing outside itself. Everything it needs arrives in `config`.
 */
function bootstrap(config) {
  const KEY = 'IFY';
  const INSTALLED = '__ifyFacadeInstalled';
  const RESOLVE = config.resolve;
  const DELIVER = config.deliver;
  const BINDING = config.binding;
  const declaredEvents = Array.isArray(config.events) ? config.events : [];
  const declaredVariables = Array.isArray(config.variables) ? config.variables : [];
  const timeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 60000;

  const state = {
    executionId: config.executionId,
    sessionId: config.sessionId,
    pageId: config.pageId,
    context: config.context && typeof config.context === 'object' ? config.context : {}
  };

  if (window[INSTALLED] === true && window[KEY]) {
    // A second execution in the same document re-binds the facade; the worker still validates the context.
    if (typeof window.__ifyBind === 'function') window.__ifyBind(state);
    return { ok: true, installed: 'existing', executionId: state.executionId };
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

  /** One round trip to the worker. The id is the correlation key; responses never cross executions. */
  function call(use, payload, limit) {
    const binding = window[BINDING];
    if (typeof binding !== 'function') {
      return Promise.reject(
        failure('bridge_unavailable', 'the IFY runtime is not attached to this page (no CDP binding)')
      );
    }
    const wait = Number.isFinite(limit) ? limit : timeoutMs;
    counter += 1;
    const id = 'REQ-' + Date.now().toString(36).toUpperCase() + '-' + segment() + counter.toString(36).toUpperCase();
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        pending.delete(id);
        reject(failure('request_timeout', 'the IFY runtime did not answer within ' + wait + ' ms'));
      }, wait);
      pending.set(id, { resolve: resolve, reject: reject, timer: timer });
      try {
        binding(
          JSON.stringify({
            id: id,
            use: use,
            payload: payload || {},
            executionId: state.executionId,
            sessionId: state.sessionId,
            pageId: state.pageId
          })
        );
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(failure('bridge_unavailable', String(error && error.message ? error.message : error)));
      }
    });
  }

  window[RESOLVE] = function (id, result) {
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
  };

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
    state.executionId = next.executionId;
    state.sessionId = next.sessionId;
    state.pageId = next.pageId;
    return true;
  };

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
        pageId: state.pageId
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
    /** One allowlisted CDP command, validated again in the worker and gated by the manifest capability. */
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
      // The handler is registered BEFORE the worker subscribes, so an event that arrives immediately is
      // not dropped by a page that has not yet recorded its own handler.
      subscriptions.set(id, { handler: function (params, method) { handler(params, method); }, method: method });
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

  const domHandle = Object.freeze({
    query: function (selector) {
      return call('dom.query', { selector: selector });
    },
    text: function (selector) {
      return call('dom.text', { selector: selector });
    },
    click: function (selector) {
      return call('dom.click', { selector: selector });
    },
    fill: function (selector, value) {
      return call('dom.fill', { selector: selector, value: value === undefined ? '' : value });
    },
    wait: function (selector, timeoutMs) {
      const limit = Number.isFinite(timeoutMs) ? Math.max(1000, timeoutMs) : 15000;
      return call('dom.wait', { selector: selector, timeoutMs: limit }, limit + 5000);
    }
  });

  const browserHandle = Object.freeze({
    url: function () {
      return call('browser.url', {});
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
      executionId: state.executionId,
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
   * The declared-variable path proxy: `IFY.account.email.get()` reads `schema.variables.account.email`,
   * and `IFY['schema.variables.account.email'].get()` reads the same declaration. Both end at the worker.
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

  return { ok: true, installed: 'new', executionId: state.executionId, pageId: state.pageId };
}

/** The expression the engine evaluates to install (or re-bind) the facade in one document. */
export function source(config) {
  return '(' + bootstrap.toString() + ')(' + JSON.stringify(config) + ')';
}

/**
 * The expression one payload script runs in.
 *
 * `IFY` is read from the page (never passed in), the script's own return value is kept, and every failure
 * becomes a serialisable verdict instead of a CDP exception — so the Injector can report the exact script
 * that failed without guessing.
 */
export function wrap(source, { name = null, executionId = null } = {}) {
  return (
    '(async () => {\n' +
    '  try {\n' +
    '    const IFY = window.IFY;\n' +
    '    window.__ifyScript = ' +
    JSON.stringify(name) +
    ';\n' +
    '    if (!IFY) return { ok: false, code: "bridge_unavailable", message: "the IFY runtime is not installed in this document" };\n' +
    '    const value = await (async function () {\n' +
    String(source ?? '') +
    '\n    }).call(window);\n' +
    '    return { ok: true, name: ' +
    JSON.stringify(name) +
    ', executionId: ' +
    JSON.stringify(executionId) +
    ', value: value === undefined ? null : value };\n' +
    '  } catch (error) {\n' +
    '    return { ok: false, name: ' +
    JSON.stringify(name) +
    ', code: (error && error.code) || "script_failed", message: String((error && error.message) || error).slice(0, 400) };\n' +
    '  }\n' +
    '})()'
  );
}

/** The page-world name a payload script sees. */
export const KEY = 'IFY';

export { bootstrap };
