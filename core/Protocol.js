/**
 * THE PROTOCOL — three logical endpoints on ONE authenticated WebSocket.
 *
 *   control  local → extension, acknowledged by the extension (start / stop / config / open / proxy / sync)
 *   payload  local → extension (the whole payload package, once per version)
 *   event    extension → local (application events, IFY requests, operational status) with correlated replies
 *
 * There is no fourth endpoint. A message is one envelope:
 *
 *   { v, endpoint, action, id, replyTo, ok, data, error, message, at }
 *
 * `id` identifies a message; `replyTo` names the message being answered. An acknowledgement (`ok:null`)
 * says a message was RECEIVED; only a `result` (`ok:true|false`) settles it — the same distinction the
 * existing HTTP `ack`/`result` pair makes, preserved here.
 */

import { isPlain, isText } from './Errors.js';

/** The envelope version. A receiver refuses a version it cannot read. */
export const VERSION = 1;

/** The three logical endpoints, and nothing else. */
export const ENDPOINTS = Object.freeze({
  control: 'control',
  payload: 'payload',
  event: 'event'
});

/** CONTROL actions. None of them is a page-injection command. */
export const CONTROL = Object.freeze({
  hello: 'hello',
  ready: 'ready',
  refused: 'refused',
  ack: 'ack',
  result: 'result',
  ping: 'ping',
  start: 'start',
  stop: 'stop',
  config: 'config',
  open: 'open',
  proxy: 'proxy',
  sync: 'sync',
  navigate: 'navigate'
});

/** PAYLOAD actions. */
export const PAYLOAD = Object.freeze({
  package: 'package',
  update: 'update',
  revoke: 'revoke',
  ack: 'ack',
  result: 'result'
});

/** EVENT actions. */
export const EVENT = Object.freeze({
  notify: 'notify',
  request: 'request',
  status: 'status',
  reply: 'reply',
  result: 'result',
  ack: 'ack',
  query: 'query'
});

/** The IFY request uses the EVENT endpoint carries. */
export const USES = Object.freeze({
  variables: 'variables.get',
  mailbox: 'mailbox.get',
  proxyRotate: 'proxy.rotate',
  navigation: 'navigation.report',
  sessions: 'sessions.get',
  status: 'extension.status'
});

/** The CDP binding name the page-world facade calls (installed with `Runtime.addBinding`). */
export const BINDING = '__ifyCall';

/** The page-world name the worker uses to resolve a pending facade request. */
export const RESOLVE = '__ifyResolve';

/** The page-world global a payload script sees. */
export const FACADE = 'IFY';

/**
 * THE PAGE BRIDGE — the normal page ↔ worker lane, and it does not involve the debugger.
 *
 * A payload runs in the page's MAIN world; the runtime lives in the service worker. They are joined by an
 * ISOLATED-world relay that the Injector installs with `chrome.scripting`:
 *
 *   page (window.postMessage)  ⇄  relay (chrome.runtime Port)  ⇄  worker
 *
 * Nothing here can reach `chrome.debugger`: the relay holds a Port, the facade holds a `postMessage` pipe,
 * and CDP is only ever reached through `IFY.cdp`.
 */
export const BRIDGE = Object.freeze({
  /** The Port name the relay connects with. */
  port: 'ify-bridge',
  /** The marker on a page → worker message. */
  page: '__ifyPage',
  /** The marker on a worker → page message. */
  worker: '__ifyWorker',
  /** The relay's own install guard (ISOLATED world). */
  relay: '__ifyRelayInstalled',
  /** The file the Injector injects into the ISOLATED world. */
  file: 'bridge/Relay.js'
});

/** The message kinds that travel over the bridge. */
export const KINDS = Object.freeze({
  ready: 'ready',
  request: 'request',
  answer: 'answer',
  event: 'event',
  dom: 'dom',
  domResult: 'domResult',
  /** The worker is done with this document (a stop, a tab released): the relay must NOT reconnect. */
  close: 'close'
});

/** Stable error codes this runtime produces itself. Everything else is the local server's. */
export const ERRORS = Object.freeze({
  invalid_message: 'invalid_message',
  invalid_version: 'invalid_version',
  unknown_endpoint: 'unknown_endpoint',
  unknown_action: 'unknown_action',
  not_connected: 'not_connected',
  not_authenticated: 'not_authenticated',
  registration_refused: 'registration_refused',
  payload_missing: 'payload_missing',
  payload_invalid: 'payload_invalid',
  payload_mismatch: 'payload_mismatch',
  payload_superseded: 'payload_superseded',
  script_missing: 'script_missing',
  page_not_found: 'page_not_found',
  session_unknown: 'session_unknown',
  execution_unknown: 'execution_unknown',
  execution_stale: 'execution_stale',
  execution_ended: 'execution_ended',
  unauthorized: 'unauthorized',
  unsupported_command: 'unsupported_command',
  unsupported_capability: 'unsupported_capability',
  undeclared_variable: 'undeclared_variable',
  undeclared_event_type: 'undeclared_event_type',
  invalid_event_data: 'invalid_event_data',
  invalid_request: 'invalid_request',
  request_timeout: 'request_timeout',
  request_failed: 'request_failed',
  // ---- CDP, as its own subsystem ------------------------------------------------
  cdp_permission_denied: 'cdp_permission_denied',
  cdp_attach_failed: 'cdp_attach_failed',
  cdp_detached: 'cdp_detached',
  cdp_target_closed: 'cdp_target_closed',
  cdp_command_failed: 'cdp_command_failed',
  // ---- legacy aliases, still produced by nothing new but still readable ----------
  debugger_unavailable: 'debugger_unavailable',
  debugger_busy: 'debugger_busy',
  target_gone: 'target_gone',
  frame_unavailable: 'frame_unavailable',
  context_unavailable: 'context_unavailable',
  injection_failed: 'injection_failed',
  script_failed: 'script_failed',
  bridge_unavailable: 'bridge_unavailable',
  runtime_stopped: 'runtime_stopped',
  duplicate_ignored: 'duplicate_ignored'
});

/** The documented execution id shape the local server mints (`EXEC-XXXX-XXXX-XXXX`). */
export const EXECUTION_PATTERN = /^EXEC-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

/** A server id shape (session / command / connection) — validated, never invented. */
const SERVER_ID = /^[A-Z][A-Z0-9-]{3,80}$/;

/** Whether a value is a server-minted identifier this runtime may echo back. */
export const isServerId = (value) => typeof value === 'string' && SERVER_ID.test(value);

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

let counter = 0;

/** A fresh correlation id. Not a secret: it only has to be unique inside one connection. */
export function uid(prefix = 'MSG') {
  counter = (counter + 1) % 46656;
  let body = '';
  for (let index = 0; index < 4; index += 1) body += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${body}${counter.toString(36).toUpperCase()}`;
}

/** One envelope, with every field present so a reader never has to guess. */
export function envelope({
  endpoint,
  action,
  id = null,
  replyTo = null,
  ok = null,
  data = {},
  error = null,
  message = null
}) {
  return {
    v: VERSION,
    endpoint,
    action,
    id: id ?? uid(endpoint === ENDPOINTS.event ? 'REQ' : 'MSG'),
    replyTo: replyTo ?? null,
    ok: ok === true ? true : ok === false ? false : null,
    data: isPlain(data) ? data : {},
    error: typeof error === 'string' && error ? error : null,
    message: typeof message === 'string' && message ? message : null,
    at: new Date().toISOString()
  };
}

/** A one-way EVENT notification (`booking.started`-style messages never need an answer). */
export function notify(type, data = {}, extra = {}) {
  return envelope({
    endpoint: ENDPOINTS.event,
    action: EVENT.notify,
    id: uid('NTF'),
    data: { type, ...(isPlain(data) ? data : {}), ...(isPlain(extra) ? extra : {}) }
  });
}

/** A correlated EVENT request. The promise settles when the matching reply arrives. */
export function request(use, input = {}, context = {}) {
  return envelope({
    endpoint: ENDPOINTS.event,
    action: EVENT.request,
    id: uid('REQ'),
    data: { use, input: isPlain(input) ? input : {}, context: isPlain(context) ? context : {} }
  });
}

/** An EVENT status report. */
export function status(state, details = {}) {
  return envelope({
    endpoint: ENDPOINTS.event,
    action: EVENT.status,
    id: uid('STA'),
    data: { state, details: isPlain(details) ? details : {} }
  });
}

/** A reply to a message: acknowledgement when `ok` is null, result when it is a boolean. */
export function reply(message, { ok = null, data = {}, error = null, message: text = null, action = null, id = null } = {}) {
  const target = isPlain(message) ? message : {};
  return envelope({
    endpoint: target.endpoint ?? ENDPOINTS.control,
    action: action ?? (ok === null ? CONTROL.ack : CONTROL.result),
    id: id ?? uid('MSG'),
    replyTo: typeof target.id === 'string' ? target.id : null,
    ok,
    data,
    error,
    message: text
  });
}

/** Validates one decoded envelope. Never repairs it. */
export function check(value) {
  if (!isPlain(value)) return { ok: false, error: ERRORS.invalid_message, message: 'a message must be an object' };
  if (value.v !== VERSION) {
    return { ok: false, error: ERRORS.invalid_version, message: `the message version ${value.v} is not supported` };
  }
  if (!Object.prototype.hasOwnProperty.call(ENDPOINTS, value.endpoint)) {
    return { ok: false, error: ERRORS.unknown_endpoint, message: `"${value.endpoint}" is not a logical endpoint` };
  }
  if (!isText(value.action)) return { ok: false, error: ERRORS.invalid_message, message: 'a message needs an action' };
  if (value.id !== null && value.id !== undefined && !isText(value.id)) {
    return { ok: false, error: ERRORS.invalid_message, message: 'a message id must be a string or null' };
  }
  if (value.data !== undefined && !isPlain(value.data)) {
    return { ok: false, error: ERRORS.invalid_message, message: 'a message data field must be an object' };
  }
  if (value.replyTo !== null && value.replyTo !== undefined && !isText(value.replyTo)) {
    return { ok: false, error: ERRORS.invalid_message, message: 'replyTo must be a string or null' };
  }
  return { ok: true, message: value };
}

/** Parses JSON text and validates the envelope. */
export function parse(raw) {
  if (typeof raw !== 'string' || !raw) {
    return { ok: false, error: ERRORS.invalid_message, message: 'a message must be JSON text' };
  }
  let value = null;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: ERRORS.invalid_message, message: 'a message must be JSON' };
  }
  return check(value);
}
