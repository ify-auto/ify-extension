/**
 * Contract test: THE WEBSOCKET LANE — the local server's side, over a real listener and a real socket.
 *
 * This is the one suite that exercises the transport itself: the HTTP upgrade, the CONTROL handshake that
 * issues an identity through the EXISTING registry, the PAYLOAD delivery that follows it, a correlated EVENT
 * request resolved by the gateway, status storage, one CONTROL command round-trip, replacement of a
 * duplicate connection, and two instances that never see each other's traffic.
 *
 * Run with: node test/contract/socket.test.js
 */

import { createRequire } from 'node:module';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const require = createRequire(new URL('../../../local/package.json', import.meta.url));
const { WebSocket } = require('ws');

const { createExtensionSocket, SOCKET_PATH } = await import('../../../local/src/extension/socket.js');
const { createLocalServer } = await import('../../../local/src/server.js');

// ------------------------------------------------------------------ the collaborators
const issued = new Map();
let sequence = 0;

/** The EXISTING registration path, stubbed: it issues an id, or recognises the one presented. */
function register({ extensionId = null, label = null, chromeProfile = null, version = null } = {}) {
  const known = extensionId && issued.has(extensionId) ? extensionId : null;
  const id = known ?? `EXT-TEST-${String((sequence += 1)).padStart(4, '0')}`;
  if (!issued.has(id)) issued.set(id, { extensionId: id, label, chromeProfile, version });
  return {
    ok: true,
    extensionId: id,
    created: known === null,
    sessions: [],
    heartbeatMs: 15000
  };
}

const calls = [];
const gateway = {
  async dataRead(input) {
    calls.push({ use: 'dataRead', input });
    return { ok: true, path: input.path, value: 'user@example.com', source: 'test' };
  },
  async mailGet(input) {
    calls.push({ use: 'mailGet', input });
    return { ok: true, emails: [{ id: 'm1' }] };
  },
  async rotateProxy(input) {
    calls.push({ use: 'rotateProxy', input });
    return { ok: false, error: 'no_alternative_proxy', message: 'none left' };
  },
  async pageNavigation(input) {
    calls.push({ use: 'pageNavigation', input });
    return { ok: true, accepted: true };
  },
  async event(input) {
    calls.push({ use: 'event', input });
    return { ok: true, event: { name: input.name, type: input.type } };
  },
  sessionsOf({ extensionId }) {
    return { ok: true, extensionId, sessions: [] };
  }
};

const manifest = {
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: { events: [{ type: 'health' }] },
  pages: [{ id: 'BLS-MAR', match: ['blsinternational.com'], script: ['diagnose'] }]
};

const payloads = {
  active: () => ({
    ok: true,
    id: 'blsify',
    version: '1.5.1',
    keyId: 'test-key',
    record: {
      manifest,
      scripts: { diagnose: 'void 0;' },
      hashes: { diagnose: 'a'.repeat(64) },
      meta: { signature: { token: 'source', delivery: 'delivery' } }
    }
  })
};

const sessions = {
  bound: [],
  get(sessionId) {
    return sessionId === 'SESSION-00000001' ? { id: sessionId, url: 'https://morocco.blsinternational.com/' } : null;
  },
  bind(sessionId, extensionId) {
    this.bound.push({ sessionId, extensionId });
  }
};

const sockets = createExtensionSocket({
  register,
  gateway,
  payloads,
  sessions,
  variablesFor: () => ({ ok: true, variables: { account: { email: 'user@example.com' } } })
});

const app = { sockets, gateway, payloads, sessions };
const listener = createLocalServer({ app, port: 0, log: { info() {}, warn() {}, problem() {}, error() {}, debug() {} } }).listen(0, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));
const port = listener.address().port;
const base = `http://127.0.0.1:${port}`;
console.log(`  listening on ${base}${SOCKET_PATH}`);

// ------------------------------------------------------------------ a client that behaves like the extension
class Client {
  constructor() {
    this.messages = [];
    this.waiters = [];
    this.socket = new WebSocket(`ws://127.0.0.1:${port}${SOCKET_PATH}`);
    this.closed = null;
    this.socket.on('message', (data) => {
      let message = null;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      this.messages.push(message);
      // The package is answered the way the extension's router does: ack, then result.
      if (message.endpoint === 'payload' && message.action === 'package' && message.id) {
        this.send({ endpoint: 'payload', action: 'ack', replyTo: message.id, ok: null, data: {} });
        this.send({
          endpoint: 'payload',
          action: 'result',
          replyTo: message.id,
          ok: true,
          data: { synchronized: true }
        });
      }
      if (message.endpoint === 'control' && ['start', 'stop', 'sync', 'open'].includes(message.action) && message.id) {
        this.send({ endpoint: 'control', action: 'ack', replyTo: message.id, ok: null, data: {} });
        this.send({
          endpoint: 'control',
          action: 'result',
          replyTo: message.id,
          ok: true,
          data: { action: message.action }
        });
      }
      for (const waiter of [...this.waiters]) {
        if (!waiter.predicate(message)) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    });
    this.socket.on('close', (code) => {
      this.closed = code ?? 1000;
      for (const waiter of this.waiters.splice(0)) waiter.resolve(null);
    });
  }

  ready() {
    return new Promise((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
    });
  }

  send(message) {
    this.socket.send(JSON.stringify({ v: 1, ok: null, data: {}, ...message }));
  }

  next(predicate, timeoutMs = 4000) {
    const found = this.messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => {
      const waiter = { predicate, resolve };
      this.waiters.push(waiter);
      setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(null);
      }, timeoutMs).unref?.();
    });
  }

  hello(extensionId = null) {
    const id = `HELLO-${Math.random().toString(36).slice(2).toUpperCase()}`;
    this.send({
      endpoint: 'control',
      action: 'hello',
      id,
      data: { extensionId, profile: 'Profile 1', label: 'Profile 1', version: '1.0.0', executing: null }
    });
    return this.next((message) => message.replyTo === id);
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

section(1, 'the handshake issues an identity through the existing registry');
const first = new Client();
await first.ready();
const ready = await first.hello();
check(ready?.endpoint === 'control' && ready.action === 'ready', 'a hello is answered with ready');
check(/^EXT-/.test(ready.data?.extensionId ?? ''), 'the identity is an EXT- id');
check(typeof ready.data?.connectionId === 'string' && ready.data.connectionId.startsWith('CONN-'), 'and a connection id');
check(ready.data?.created === true, 'a first contact is reported as created');

section(2, 'the payload package follows the identity');
const packageMessage = await first.next((message) => message.endpoint === 'payload' && message.action === 'package');
check(packageMessage !== null, 'a package was delivered');
check(packageMessage.data.payloadId === 'blsify' && packageMessage.data.version === '1.5.1', 'carrying the active payload identity');
check(packageMessage.data.manifest?.pages?.length === 1, 'the manifest');
check(packageMessage.data.scripts?.diagnose === 'void 0;', 'the scripts');
check(packageMessage.data.hashes?.diagnose === 'a'.repeat(64), 'the hashes');
check(packageMessage.data.signature?.delivery === 'delivery', 'and the server signature metadata');



section(3, 'an EVENT request is resolved by the gateway and answered on the same endpoint');
first.send({
  endpoint: 'event',
  action: 'request',
  id: 'REQ-VARS-1',
  data: {
    use: 'variables.get',
    input: { path: 'schema.variables.account.email' },
    context: { sessionId: 'SESSION-00000001', executionId: 'EXEC-AAAA-BBBB-CCCC', pageId: 'BLS-MAR' }
  }
});
const variables = await first.next((message) => message.replyTo === 'REQ-VARS-1');
check(variables?.ok === true, 'the request was answered');
check(variables.data.value === 'user@example.com', 'with the server-resolved VALUE');
check(
  calls.find((entry) => entry.use === 'dataRead')?.input.extensionId === ready.data.extensionId,
  'and the extension identity travelled with it'
);

first.send({
  endpoint: 'event',
  action: 'request',
  id: 'REQ-MAIL-1',
  data: { use: 'mailbox.get', input: { filter: 'in:inbox' }, context: { sessionId: 'SESSION-00000001' } }
});
const mail = await first.next((message) => message.replyTo === 'REQ-MAIL-1');
check(mail?.ok === true && mail.data.emails[0].id === 'm1', 'a mailbox request is answered by the mailbox service');

first.send({
  endpoint: 'event',
  action: 'request',
  id: 'REQ-UNKNOWN-1',
  data: { use: 'does.not.exist', input: {}, context: { sessionId: 'SESSION-00000001' } }
});
const unknown = await first.next((message) => message.replyTo === 'REQ-UNKNOWN-1');
check(unknown?.ok === false && unknown.error === 'unknown_request', 'an unknown use is refused, not ignored');

section(4, 'status travels on EVENT and is stored');
first.send({
  endpoint: 'event',
  action: 'status',
  id: 'STA-1',
  data: { state: 'runtime.started', details: { version: '1.0.0' } }
});
await sleep(80);
const stored = sockets.status(ready.data.extensionId);
check(stored.ok === true, 'the instance has a live socket');
check(stored.history.some((entry) => entry.state === 'runtime.started'), 'and the status was recorded');
check(stored.socket.payload?.version === '1.5.1', 'with the payload it synchronized');

section(5, 'a CONTROL command round-trips and is settled by the extension');
const synced = await fetch(`${base}/api/extension/control`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ extensionId: ready.data.extensionId, action: 'sync' })
}).then((response) => response.json());
check(synced.ok === true, 'the sync command was answered by the extension');
check(synced.data.synchronized === true, 'with the extension’s own result');

const started = await fetch(`${base}/api/extension/control`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ extensionId: ready.data.extensionId, action: 'start', sessionId: 'SESSION-00000001' })
}).then((response) => response.json());
check(started.ok === true, 'a start was accepted');
check(started.executionId?.startsWith('EXEC-'), 'the server minted the run id');
const startMessage = await first.next(
  (message) =>
    message.endpoint === 'control' && message.action === 'start' && message.data?.sessionId === 'SESSION-00000001'
);
check(startMessage !== null, 'the extension was told to start the session');
check(startMessage.data.executionId === started.executionId, 'with the same run id the server reported');
check(
  Array.isArray(startMessage.data.agreement) && startMessage.data.agreement[0] === 'health',
  'and the manifest event agreement'
);
check(Array.isArray(startMessage.data.targets), 'and the manifest targets');
check(sessions.bound.some((entry) => entry.sessionId === 'SESSION-00000001'), 'the session was bound to this instance');



section(6, 'a duplicate connection replaces the first, and says so');
const second = new Client();
await second.ready();
const replacement = await second.hello(ready.data.extensionId);
check(replacement?.ok === true, 'the recognised id reconnects');
check(replacement.data.extensionId === ready.data.extensionId, 'as the SAME instance');
check(replacement.data.created === false, 'which is not a new identity');
check(replacement.data.replaced === ready.data.connectionId, 'and the replaced connection is named');
await sleep(120);
check(first.closed !== null, 'the previous socket was closed');

section(7, 'two instances are isolated');
const other = new Client();
await other.ready();
const otherReady = await other.hello();
check(otherReady.data.extensionId !== ready.data.extensionId, 'a second profile earns its own identity');
check(sockets.list().sockets.length === 2, 'both instances are live');
check(
  sockets.isOnline(ready.data.extensionId) === true &&
    sockets.isOnline(otherReady.data.extensionId) === true,
  'and both are addressable'
);

const otherPackages = other.messages.filter((message) => message.action === 'package').length;
const secondPackages = second.messages.filter((message) => message.action === 'package').length;
check(otherPackages === 1 && secondPackages >= 1, 'each instance received its own package exactly once');

const before = other.messages.length;
const targeted = await sockets.control(otherReady.data.extensionId, 'sync', {});
check(targeted.ok === true, 'a CONTROL message can address one instance');
await sleep(80);
check(other.messages.length > before, 'the addressed instance received it');
check(
  second.messages.filter((message) => message.action === 'sync').length === 0,
  'and the other instance did not'
);

section(8, 'an unknown action and an unissued id are refused');
const bad = await fetch(`${base}/api/extension/control`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ extensionId: otherReady.data.extensionId, action: 'inject' })
});
check(bad.status === 400, 'a page-injection action does not exist on CONTROL');
const badBody = await bad.json();
check(badBody.error === 'unknown_action', 'and it is named');

const wrongId = await fetch(`${base}/api/extension/control`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ extensionId: 'EXT-NOT-ISSUED', action: 'sync' })
}).then((response) => response.json());
check(wrongId.ok === false && wrongId.error === 'extension_offline', 'an instance with no socket is offline, not guessed at');

section(9, 'a keep-alive is answered once and starts no conversation');
const beforePing = other.messages.length;
other.send({ endpoint: 'control', action: 'ping', id: 'PING-TEST-1', data: {} });
await sleep(150);
const pong = other.messages.find((message) => message.replyTo === 'PING-TEST-1');
check(pong?.ok === true, 'the ping is answered');
check(
  other.messages.slice(beforePing).filter((message) => message.replyTo === null && message.ok === false).length === 0,
  'and no unaddressable error is sent back'
);
check(
  other.messages.slice(beforePing).length === 1,
  'exactly one message came back'
);

section(10, 'shutting down closes every socket');
sockets.closeAll('test');
await sleep(120);
check(sockets.list().sockets.length === 0, 'no socket is left live');
first.close();
second.close();
other.close();
listener.close();
await sleep(60);

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;


