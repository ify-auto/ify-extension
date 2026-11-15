/**
 * THE SOCKET — exactly ONE authenticated WebSocket per extension instance.
 *
 * One stream is the instance's, not a session's: a session is something the local server owns, while a
 * Chrome profile is something the operator owns. One socket also means the server can address an idle
 * instance, and a run that ends never tears the transport down.
 *
 * RECONNECTION IS NOT REPLAY. When the socket drops, this class reconnects with bounded backoff and
 * lets the Runtime re-handshake. It never re-sends a message that may already have been received: a
 * command that was in flight is settled by the local server's reconciliation, exactly as the existing
 * SSE contract does.
 *
 * The factory is injectable so a Node test can drive the whole transport without a browser.
 */

const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 30000;

export class Socket {
  /**
   * @param {object} options
   * @param {() => Promise<string>} options.url - the ws:// address (re-read on every attempt)
   * @param {(text: string) => any} options.onMessage
   * @param {() => any} options.onOpen
   * @param {(info: object) => any} [options.onClose]
   * @param {Function} [options.factory] - `(url) => WebSocket`, for a test
   * @param {number} [options.heartbeatMs]
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ url, onMessage, onOpen, onClose = () => {}, factory = null, heartbeatMs = 20000, log = () => {} }) {
    this.url = url;
    this.onMessage = onMessage;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.factory = factory ?? ((address) => new WebSocket(address));
    this.heartbeatMs = heartbeatMs;
    this.log = log;

    /** The live socket, or null. */
    this.socket = null;
    /** A connection attempt in flight (single flight — two attempts would be two sockets). */
    this.connecting = null;
    /** Bounded backoff state. */
    this.retryMs = MIN_RETRY_MS;
    this.retryTimer = null;
    /** Whether the operator (or the Runtime) wants a connection. */
    this.wanted = false;
    /** Liveness. */
    this.openedAt = null;
    this.lastMessageAt = null;
    this.sent = 0;
    this.received = 0;
    this.heartbeat = null;
    this.error = null;
  }

  /** Whether the socket can carry a message right now. */
  get connected() {
    return this.socket !== null && this.socket.readyState === 1;
  }

  /** Asks for a connection. Idempotent, single-flight. */
  async connect() {
    this.wanted = true;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.connected) return { ok: true, connected: true };
    if (this.connecting !== null) return this.connecting;

    this.connecting = (async () => {
      try {
        return await this.run();
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  /** One connection attempt and the read loop that owns it. */
  async run() {
    const address = await this.url();
    let socket = null;
    try {
      socket = this.factory(address);
    } catch (error) {
      this.error = `the socket could not be created (${error?.message ?? 'constructor'})`;
      this.log('socket-failed', this.error);
      this.schedule();
      return { ok: false, error: 'not_connected', message: this.error };
    }

    this.socket = socket;
    socket.onmessage = (event) => {
      this.received += 1;
      this.lastMessageAt = Date.now();
      try {
        this.onMessage(typeof event?.data === 'string' ? event.data : String(event?.data ?? ''));
      } catch (error) {
        this.log('message-failed', error?.message ?? String(error));
      }
    };
    socket.onerror = (event) => {
      this.error = event?.message ?? 'the socket reported an error';
      this.log('socket-error', this.error);
    };
    socket.onclose = (event) => {
      if (this.socket === socket) this.socket = null;
      this.stopHeartbeat();
      const info = { code: event?.code ?? null, reason: event?.reason ?? null, openedAt: this.openedAt };
      this.openedAt = null;
      this.log('socket-closed', info);
      try {
        this.onClose(info);
      } catch (error) {
        this.log('close-handler-failed', error?.message ?? String(error));
      }
      if (this.wanted) this.schedule();
    };

    const opened = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 10000);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve(true);
      };
      // A constructor that already failed (or a test double) may never fire `onopen`.
      if (socket.readyState === 1) {
        clearTimeout(timer);
        resolve(true);
      }
      socket.onerror = () => {
        clearTimeout(timer);
        if (!this.error) this.error = 'the socket could not be opened';
        resolve(false);
      };
    });

    if (!opened) {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      if (this.wanted) this.schedule();
      return { ok: false, error: 'not_connected', message: this.error ?? 'the socket did not open' };
    }

    this.error = null;
    this.openedAt = Date.now();
    this.retryMs = MIN_RETRY_MS;
    this.startHeartbeat();
    try {
      await this.onOpen();
    } catch (error) {
      this.error = error?.message ?? 'the open handler failed';
      this.log('open-handler-failed', this.error);
    }
    return { ok: true, connected: true };
  }

  /**
   * The heartbeat. A WebSocket is not an event that keeps an MV3 worker alive, so a periodic frame does
   * two jobs: it proves the connection is healthy, and it resets the worker's idle timer so a command
   * is never written into a socket whose owner has been suspended.
   */
  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (!this.connected) return;
      this.pings = (this.pings ?? 0) + 1;
      this.send({
        v: 1,
        endpoint: 'control',
        action: 'ping',
        // A ping carries an id so its answer is a normal reply, never an unaddressable result.
        id: `PING-${Date.now().toString(36).toUpperCase()}-${this.pings.toString(36).toUpperCase()}`,
        replyTo: null,
        ok: null,
        data: {},
        at: new Date().toISOString()
      });
    }, this.heartbeatMs);
    this.heartbeat?.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeat !== null) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  /** One bounded reconnection. */
  schedule() {
    if (this.retryTimer !== null || this.wanted !== true) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(MAX_RETRY_MS, this.retryMs * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted !== true) return;
      this.connect().catch((error) => this.log('reconnect-failed', error?.message ?? String(error)));
    }, delay);
    this.retryTimer?.unref?.();
  }

  /** Closes deliberately: no reconnection follows. */
  close(reason = 'closed') {
    this.wanted = false;
    this.stopHeartbeat();
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close(1000, reason.slice(0, 100));
      } catch {
        // Already closed.
      }
    }
    this.openedAt = null;
    return { ok: true };
  }

  /** Sends one envelope. A send into a closed socket is reported, never buffered into a replay. */
  send(message) {
    if (!this.connected) return { ok: false, error: 'not_connected', message: 'the socket is not connected' };
    let text = '';
    try {
      text = JSON.stringify(message);
    } catch {
      return { ok: false, error: 'invalid_message', message: 'the message could not be serialised' };
    }
    try {
      this.socket.send(text);
      this.sent += 1;
      return { ok: true };
    } catch (error) {
      this.error = error?.message ?? 'the socket refused the message';
      this.log('send-failed', this.error);
      return { ok: false, error: 'not_connected', message: this.error };
    }
  }

  /** What the options page and a status message may show. */
  state() {
    return {
      connected: this.connected,
      wanted: this.wanted === true,
      openedAt: this.openedAt,
      lastMessageAt: this.lastMessageAt,
      sent: this.sent,
      received: this.received,
      error: this.error
    };
  }
}
