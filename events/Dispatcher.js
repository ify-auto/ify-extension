/**
 * THE EVENT DISPATCHER — the single EVENT endpoint, used for three different things.
 *
 *   notify    one-way: `booking.started`, `payload.error`, an execution outcome
 *   status    one-way: connection, runtime, payload, debugger, injection, lifecycle state
 *   request   correlated: `variables.get`, `mailbox.get`, `proxy.rotate` — and the answer resolves the
 *             exact promise that asked
 *
 * CORRELATION IS THE SECURITY PROPERTY. A pending request remembers its execution id; a response settles
 * the request by id and nothing else. Two concurrent scripts therefore cannot receive each other's answer,
 * and when an execution ends its pending requests are rejected (`execution_ended`) instead of being left to
 * resolve into a dead page.
 *
 * There is no separate VARIABLE, MAILBOX or STATUS endpoint: all three travel here, on EVENT.
 */

import { IFYError } from '../core/Errors.js';
import { ERRORS, envelope, ENDPOINTS, EVENT } from '../core/Protocol.js';
import { isPlain, isText } from '../core/Errors.js';

export class Dispatcher {
  /**
   * @param {object} options
   * @param {object} options.socket - the transport
   * @param {(step: string, detail?: any) => any} [options.log]
   * @param {() => Date} [options.now]
   */
  constructor({ socket, log = () => {}, now = () => new Date() }) {
    this.socket = socket;
    this.log = log;
    this.now = now;
    /** request id -> { executionId, resolve, reject, timer, use } */
    this.pending = new Map();
    /** Counters and the last status, for the options page. */
    this.counters = { notify: 0, status: 0, request: 0, answered: 0, failed: 0 };
    this.lastStatus = null;
  }

  /** Sends one envelope, counting a failure rather than throwing into a payload. */
  send(message) {
    const sent = this.socket.send(message);
    if (sent.ok !== true) this.log('event-send-failed', sent.message ?? 'the socket is not connected');
    return sent;
  }

  /**
   * One-way application event.
   *
   * THE ID MUST BE UNIQUE PER SEND, because the local server dedupes a repeated id per connection: a
   * notification that reuses an id is acknowledged and DROPPED. Two events can easily share a millisecond —
   * a payload that reports the remaining steps of a stopped run does — so the timestamp is only the sortable
   * part of the id, never the whole of it. The counter makes every send distinct.
   */
  notify(type, data = {}, extra = {}) {
    this.counters.notify += 1;
    return this.send(
      envelope({
        endpoint: ENDPOINTS.event,
        action: EVENT.notify,
        id: `NTF-${this.now().getTime().toString(36).toUpperCase()}-${this.counters.notify.toString(36).toUpperCase()}`,
        data: { type, ...(isPlain(data) ? data : {}), ...(isPlain(extra) ? extra : {}) }
      })
    );
  }

  /** One-way operational status. This is the ONLY status channel; there is no STATUS endpoint. */
  status(state, details = {}) {
    this.counters.status += 1;
    this.lastStatus = { state, details, at: this.now().toISOString() };
    return this.send(
      envelope({
        endpoint: ENDPOINTS.event,
        action: EVENT.status,
        id: `STA-${this.now().getTime().toString(36).toUpperCase()}-${this.counters.status.toString(36).toUpperCase()}`,
        data: { state, details: isPlain(details) ? details : {} }
      })
    );
  }

  /**
   * One correlated request.
   *
   * @param {string} use - the IFY use (`variables.get`, `mailbox.get`, …)
   * @param {object} input
   * @param {object} context - the execution context the request belongs to
   * @param {object} [options]
   * @param {object|null} [options.execution] - the Execution, so a late answer can be refused
   * @param {number} [options.timeoutMs]
   * @returns {Promise<object>} the local server's answer object
   */
  request(use, input = {}, context = {}, { execution = null, timeoutMs = 60000 } = {}) {
    this.counters.request += 1;
    const message = envelope({
      endpoint: ENDPOINTS.event,
      action: EVENT.request,
      id: `REQ-${this.now().getTime().toString(36).toUpperCase()}-${this.counters.request.toString(36).toUpperCase()}`,
      data: { use, input: isPlain(input) ? input : {}, context: isPlain(context) ? context : {} }
    });
    const id = message.id;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.counters.failed += 1;
        reject(new IFYError(ERRORS.request_timeout, `the local server did not answer "${use}" within ${timeoutMs} ms`));
      }, timeoutMs);
      timer?.unref?.();

      this.pending.set(id, {
        executionId: execution?.id ?? context.executionId ?? null,
        use,
        resolve,
        reject,
        timer
      });

      const sent = this.send(message);
      if (sent.ok !== true) {
        this.pending.delete(id);
        clearTimeout(timer);
        this.counters.failed += 1;
        reject(new IFYError(sent.error ?? ERRORS.not_connected, sent.message ?? 'the local server is not connected'));
      }
    });
  }

  /** Settles the request a reply names. Returns whether anything was waiting for it. */
  settle(message) {
    const id = isText(message?.replyTo) ? message.replyTo : null;
    if (!id) return false;
    const entry = this.pending.get(id);
    if (!entry) return false;

    this.pending.delete(id);
    clearTimeout(entry.timer);

    const data = isPlain(message.data) ? message.data : {};
    const answer =
      message.ok === false && data.ok !== false
        ? {
            ok: false,
            error: message.error ?? 'request_refused',
            message: message.message ?? 'the request was refused'
          }
        : data;

    this.counters.answered += 1;
    entry.resolve(answer);
    return true;
  }

  /** Rejects every pending request of one execution (it ended, its page is gone). */
  reject(executionId, reason = ERRORS.execution_ended) {
    const wanted = String(executionId ?? '');
    let rejected = 0;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.executionId !== wanted) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      this.counters.failed += 1;
      rejected += 1;
      entry.reject(new IFYError(reason, `the execution ended before "${entry.use}" was answered`));
    }
    return rejected;
  }

  /** Rejects every pending request (a disconnect). Nothing is left awaiting an impossible answer. */
  release(reason = ERRORS.not_connected) {
    let rejected = 0;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      this.counters.failed += 1;
      rejected += 1;
      entry.reject(new IFYError(reason, 'the connection to the local server ended'));
    }
    return rejected;
  }

  /** The options page's non-secret view. */
  state() {
    return {
      counters: { ...this.counters },
      pending: [...this.pending.entries()].map(([id, entry]) => ({
        id,
        use: entry.use,
        executionId: entry.executionId
      })),
      lastStatus: this.lastStatus
    };
  }
}

