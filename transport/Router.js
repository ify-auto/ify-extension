/**
 * THE ROUTER — acknowledgement, dispatch, idempotency and correlation for ONE socket.
 *
 * It enforces the message semantics the contract states:
 *
 *   - a CONTROL or PAYLOAD message that expects an execution is ACKNOWLEDGED on receipt (`ok:null`),
 *     then answered with a RESULT (`ok:true|false`). An acknowledgement is not success;
 *   - an id is executed at most once. A repeat is acknowledged and answered from the result cache —
 *     a REPORT is retried, a command never is (the rule the existing bridge already follows);
 *   - an unknown action or a malformed endpoint is answered with an explicit result, never silence;
 *   - a message that answers another (`replyTo`) settles the waiting promise for that id.
 */

import { CONTROL, PAYLOAD, ENDPOINTS, ERRORS, check, reply } from '../core/Protocol.js';

/** CONTROL actions that must be acknowledged and settled (a handshake answers directly). */
const ACKED_CONTROL = new Set([
  CONTROL.start,
  CONTROL.stop,
  CONTROL.config,
  CONTROL.open,
  CONTROL.proxy,
  CONTROL.sync,
  CONTROL.navigate
]);

/** PAYLOAD actions that must be acknowledged and settled. */
const ACKED_PAYLOAD = new Set([PAYLOAD.package, PAYLOAD.update, PAYLOAD.revoke]);

const SEEN_LIMIT = 256;

export class Router {
  /**
   * @param {object} options
   * @param {object} options.socket - the transport (`send`)
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ socket, log = () => {} }) {
    this.socket = socket;
    this.log = log;
    /** `${endpoint}:${action}` -> handler(message) -> { ok, data, error, message, action } */
    this.handlers = new Map();
    /** id -> { at, result } — the idempotency ring. */
    this.seen = new Map();
    /** id -> { resolve, timer } — messages this side is waiting for. */
    this.waiting = new Map();
  }

  /** Registers one handler. A later registration for the same pair replaces it. */
  on(endpoint, action, handler) {
    this.handlers.set(`${endpoint}:${action}`, handler);
    return this;
  }

  /** Sends one envelope. */
  send(message) {
    return this.socket.send(message);
  }

  /** Waits for the reply that names `id`. Used by the handshake and by payload synchronization. */
  wait(id, timeoutMs = 15000) {
    if (!id) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(null);
      }, timeoutMs);
      timer?.unref?.();
      this.waiting.set(id, { resolve, timer });
    });
  }

  /** Answers a waiting caller (a reply arrived, or the socket closed). */
  settle(message) {
    const id = typeof message?.replyTo === 'string' ? message.replyTo : null;
    if (!id) return false;
    const entry = this.waiting.get(id);
    if (!entry) return false;
    this.waiting.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(message);
    return true;
  }

  /** Answers one envelope with a result, on the same endpoint. */
  answer(message, result, action = null) {
    const out = reply(message, {
      ok: result?.ok === true,
      data: result?.data ?? {},
      error: result?.error ?? null,
      message: result?.message ?? null,
      action: action ?? undefined
    });
    this.send(out);
    return out;
  }

  /** Acknowledges receipt. Never a result. */
  ack(message) {
    const out = reply(message, { ok: null });
    this.send(out);
    return out;
  }

  /** Fails every outstanding wait (a disconnect): nobody awaits an answer that cannot come. */
  release(reason = 'not_connected') {
    let released = 0;
    for (const [id, entry] of this.waiting.entries()) {
      this.waiting.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: reason, message: 'the connection ended', replyTo: id });
      released += 1;
    }
    return released;
  }

  /** Remembers a result, bounded, so a redelivered id is answered without executing twice. */
  remember(id, result) {
    if (!id) return;
    if (this.seen.has(id)) this.seen.delete(id);
    this.seen.set(id, { at: Date.now(), result });
    while (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.keys().next().value);
  }

  /**
   * Dispatches one decoded message.
   *
   * @returns {Promise<object>} the outcome of this dispatch (never a fabricated success)
   */
  async handle(raw) {
    const parsed = check(raw);
    if (parsed.ok !== true) {
      // A malformed message that still names an id can be answered; one that cannot is dropped loudly.
      if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.endpoint === ENDPOINTS.control) {
        this.answer(raw, { ok: false, error: parsed.error, message: parsed.message });
      }
      this.log('message-refused', parsed.message);
      return parsed;
    }

    const message = parsed.message;

    // A reply settles a waiting caller and is not dispatched again.
    if (typeof message.replyTo === 'string' && message.ok !== null) {
      const settled = this.settle(message);
      this.log('reply', `${message.endpoint}:${message.action} ${message.replyTo} settled=${settled}`);
      return { ok: true, settled };
    }

    const key = `${message.endpoint}:${message.action}`;
    const handler = this.handlers.get(key);
    if (typeof handler !== 'function') {
      this.log('unknown-action', key);
      if (message.endpoint === ENDPOINTS.control || message.endpoint === ENDPOINTS.payload) {
        this.ack(message);
        const result = {
          ok: false,
          error: ERRORS.unknown_action,
          message: `"${message.action}" is not an action this runtime handles`
        };
        this.answer(message, result);
        return result;
      }
      return { ok: false, error: ERRORS.unknown_action, message: `no handler for ${key}` };
    }

    const acknowledged = ACKED_CONTROL.has(message.action) || ACKED_PAYLOAD.has(message.action);
    if (acknowledged && message.id) {
      if (this.seen.has(message.id)) {
        const cached = this.seen.get(message.id).result;
        this.ack(message);
        this.answer(
          message,
          cached ?? { ok: true, error: ERRORS.duplicate_ignored, message: 'that message was already executed' }
        );
        this.log('duplicate', `${message.endpoint}:${message.action} ${message.id}`);
        return { ok: true, duplicate: true, result: cached ?? null };
      }
      this.ack(message);
    }

    let result = null;
    try {
      result = await handler(message);
    } catch (error) {
      result = { ok: false, error: error?.code ?? ERRORS.invalid_request, message: error?.message ?? String(error) };
    }
    if (!result || typeof result !== 'object') {
      result = { ok: false, error: ERRORS.invalid_request, message: 'the handler answered nothing' };
    }

    if (acknowledged && message.id) {
      this.remember(message.id, {
        ok: result.ok === true,
        data: result.data ?? {},
        error: result.error ?? null,
        message: result.message ?? null
      });
    }
    if (acknowledged || message.endpoint === ENDPOINTS.payload || result.action) {
      this.answer(message, result, result.action ?? null);
    }
    return result;
  }

  /** What the options page may show. */
  state() {
    return {
      handlers: [...this.handlers.keys()],
      seen: this.seen.size,
      waiting: this.waiting.size
    };
  }
}
