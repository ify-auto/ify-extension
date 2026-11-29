/**
 * Unit test: THE RUNTIME — the composition, driven through a fake socket.
 *
 * It pins the lifecycle end to end without a browser: connect → hello → ready (identity persisted) → PAYLOAD
 * package (verified and stored) → CONTROL start (session bound, observation on) → CONTROL stop → a status
 * query. Every report it makes is an EVENT status on the one socket.
 *
 * Run with: node test/unit/runtime.test.js
 */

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

// ------------------------------------------------------------------ the chrome stub
const memory = new Map();
const navigationListeners = [];
/** The dynamic content scripts registered right now — the `document_start` lane. */
const early = { registered: [] };

globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => ({ [key]: memory.get(key) }),
      set: async (values) => Object.entries(values).forEach(([key, value]) => memory.set(key, value)),
      remove: async (key) => memory.delete(key)
    },
    session: {
      get: async (key) => ({ [key]: memory.get(key) }),
      set: async (values) => Object.entries(values).forEach(([key, value]) => memory.set(key, value)),
      remove: async (key) => memory.delete(key)
    }
  },
  debugger: {
    attach: async () => {},
    detach: async () => {},
    sendCommand: async () => ({}),
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} }
  },
  tabs: {
    get: async (tabId) => ({ id: tabId, url: 'https://example.test/start', status: 'complete' }),
    query: async () => [],
    create: async ({ url }) => ({ id: 90, url, status: 'complete' }),
    update: async (tabId, changes) => ({ id: tabId, url: changes.url }),
    remove: async () => {},
    onUpdated: { addListener: () => {}, removeListener: () => {} }
  },
  webNavigation: {
    onCommitted: { addListener: (handler) => navigationListeners.push(handler), removeListener: () => {} },
    onHistoryStateUpdated: { addListener: () => {}, removeListener: () => {} },
    onReferenceFragmentUpdated: { addListener: () => {}, removeListener: () => {} },
    onCreatedNavigationTarget: { addListener: () => {}, removeListener: () => {} }
  },
  webRequest: { onAuthRequired: { addListener: () => {} } },
  proxy: { settings: { set: async () => {}, get: async () => ({ value: { mode: 'system' } }), clear: async () => {} } },
  scripting: {
    executeScript: async () => [],
    /** The real registration API, with Chrome's two rules: no duplicate id, and reject an unknown id. */
    getRegisteredContentScripts: async ({ ids } = {}) =>
      early.registered.filter((entry) => !Array.isArray(ids) || ids.includes(entry.id)),
    registerContentScripts: async (scripts) => {
      for (const entry of scripts) {
        if (early.registered.some((existing) => existing.id === entry.id)) {
          throw new Error(`duplicate content script id: ${entry.id}`);
        }
        early.registered.push(entry);
      }
    },
    unregisterContentScripts: async ({ ids } = {}) => {
      const keep = early.registered.filter((entry) => !(Array.isArray(ids) ? ids : [entry.id]).includes(entry.id));
      early.registered.length = 0;
      early.registered.push(...keep);
    }
  }
};

const { Runtime } = await import('../../core/Runtime.js');
const { sha256 } = await import('../../payload/Sync.js');

/** A WebSocket stand-in: records what was written and lets the test answer. */
function fakeSocket() {
  const created = [];
  const factory = () => {
    const socket = {
      readyState: 0,
      sent: [],
      send(text) {
        this.sent.push(JSON.parse(text));
      },
      close() {
        this.readyState = 3;
        if (typeof this.onclose === 'function') this.onclose({ code: 1000, reason: 'closed' });
      },
      open() {
        this.readyState = 1;
        if (typeof this.onopen === 'function') this.onopen();
      },
      answer(message) {
        if (typeof this.onmessage === 'function') this.onmessage({ data: JSON.stringify(message) });
      }
    };
    created.push(socket);
    return socket;
  };
  return { factory, created };
}

const scripts = { diagnose: '/*SCRIPT:diagnose*/ void 0;' };
const manifest = {
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: { events: [{ type: 'health' }] },
  pages: [{ id: 'BLS-MAR', match: ['blsinternational.com'], script: ['diagnose'] }]
};
const hashes = { diagnose: await sha256(scripts.diagnose) };

const { factory, created } = fakeSocket();
const runtime = new Runtime({ chrome: globalThis.chrome, socketFactory: factory });

/**
 * TAB TRACKING. `create` names the tab this suite opened, `onUpdated` reports it as loaded at once (so a
 * real `wait` resolves instead of its 45 s timeout), and `remove` records what a stop closed.
 */
const closedTabs = [];
let nextTabId = 900;
let lastCreated = null;
globalThis.chrome.tabs.create = async ({ url }) => {
  lastCreated = (nextTabId += 1);
  return { id: lastCreated, url, status: 'complete' };
};
globalThis.chrome.tabs.onUpdated.addListener = (handler) => {
  setTimeout(() => handler(lastCreated, { status: 'complete' }), 0);
};
globalThis.chrome.tabs.remove = async (tabId) => {
  closedTabs.push(tabId);
};

const sentOf = (action) => (created[0]?.sent ?? []).filter((message) => message.action === action);
const statusOf = (state) =>
  (created[0]?.sent ?? []).filter((message) => message.endpoint === 'event' && message.action === 'status' && message.data?.state === state);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

section(1, 'connect opens ONE socket and sends the hello');
const connecting = runtime.start();
await sleep(20);
created[0].open();
await sleep(30);
check(created.length === 1, 'exactly one socket was created');
const hello = sentOf('hello')[0];
check(hello !== undefined, 'a hello was sent');
check(hello.endpoint === 'control', 'on the CONTROL endpoint');
check(hello.data.extensionId === null, 'a first contact presents no id');
check(hello.data.version === '1.0.0', 'and names this build');
check(statusOf('runtime.authenticating').length === 1, 'the handshake is reported as a status');
check(runtime.socket.state().connected === true, 'and the socket is connected');

section(2, 'ready persists the issued identity');
created[0].answer({
  v: 1,
  endpoint: 'control',
  action: 'ready',
  replyTo: hello.id,
  ok: true,
  data: {
    extensionId: 'EXT-AAAA-BBBB-CCCC',
    connectionId: 'CONN-AAAA-BBBB',
    created: true,
    replaced: null,
    heartbeatMs: 15000
  }
});
await sleep(30);
check(runtime.registry.extensionId === 'EXT-AAAA-BBBB-CCCC', 'the identity is adopted');
check(runtime.registry.connectionId === 'CONN-AAAA-BBBB', 'and the connection id');
check(runtime.state === 'authenticated', 'the runtime is authenticated');
check((await runtime.config.id()) === 'EXT-AAAA-BBBB-CCCC', 'and persisted for the next worker life');
check(statusOf('payload.state').length === 1, 'the payload state is reported');

section(3, 'the PAYLOAD package is verified, stored and acknowledged');
created[0].answer({
  v: 1,
  endpoint: 'payload',
  action: 'package',
  id: 'CMD-SYNC-0001',
  data: { payloadId: 'blsify', version: '1.5.1', manifest, scripts, hashes, signature: { delivery: 'd' } }
});
await sleep(120);
const acks = (created[0].sent ?? []).filter((message) => message.endpoint === 'payload' && message.action === 'ack');
const results = (created[0].sent ?? []).filter((message) => message.endpoint === 'payload' && message.action === 'result');
check(acks.length === 1 && acks[0].replyTo === 'CMD-SYNC-0001', 'the package was acknowledged');
check(results.length === 1 && results[0].ok === true, 'and settled as a result');
check(results[0].data.synchronized === true, 'which reports synchronization');
check(runtime.state === 'synchronized', 'the runtime is synchronized');
check(statusOf('payload.synchronized').length === 1, 'and says so as a status');
check((await runtime.sync.status()).version === '1.5.1', 'the package is what the store holds');

section(4, 'CONTROL start binds the session, claims its tab, and OPENS the manifest target');
created[0].answer({
  v: 1,
  endpoint: 'control',
  action: 'start',
  id: 'CMD-START-0001',
  data: {
    sessionId: 'SESSION-1',
    executionId: 'EXEC-AAAA-BBBB-CCCC',
    variables: { account: { email: 'hidden@example.com' } },
    agreement: ['health'],
    targets: ['https://example.test/apply'],
    tabId: 11
  }
});
await sleep(80);
const startAcks = (created[0].sent ?? []).filter((message) => message.endpoint === 'control' && message.action === 'ack');
const startResults = (created[0].sent ?? []).filter(
  (message) => message.endpoint === 'control' && message.action === 'result' && message.replyTo === 'CMD-START-0001'
);
check(startAcks.some((message) => message.replyTo === 'CMD-START-0001'), 'start was acknowledged');
check(startResults.length === 1 && startResults[0].ok === true, 'and settled');
check(
  runtime.registry.session('SESSION-1')?.executionId === 'EXEC-AAAA-BBBB-CCCC',
  'the session is bound with the server run id'
);
check(runtime.registry.owner(11) === 'SESSION-1', 'and its tab is claimed');
check(runtime.observer.state().observing === true, 'observation is running');
check(runtime.state === 'observing', 'the runtime is observing');
check(statusOf('runtime.started').length === 1, 'and reports the start');

/**
 * THE `document_start` LANE. It is registered from the DELIVERED manifest's match strings, before the
 * session observes anything — so the first navigation of the session finds a relay in it.
 */
check(early.registered.length === 1, 'the document_start lane is registered when a session starts', JSON.stringify(early.registered));
check(early.registered[0]?.runAt === 'document_start', 'at document_start');
check(early.registered[0]?.js?.[0] === 'bridge/Relay.js', 'with the relay file');
check(early.registered[0]?.allFrames === true && early.registered[0]?.world === 'ISOLATED', 'in every frame, in the ISOLATED world');
check(
  early.registered[0]?.matches?.includes('*://blsinternational.com/*'),
  'for the payload’s own origins',
  JSON.stringify(early.registered[0]?.matches ?? [])
);
check(
  statusOf('runtime.started')[0]?.data?.details?.early?.matches?.length >= 2,
  'and the start reports what the lane covers'
);
const openedTab = runtime.registry.openedBy('SESSION-1');
check(openedTab.length === 1, 'the manifest target was opened in ONE tab', JSON.stringify(openedTab));
check(
  runtime.registry.owner(openedTab[0]) === 'SESSION-1' && !openedTab.includes(11),
  'and only THAT tab is the session\'s own (the operator\'s tab 11 is merely claimed)'
);
const statuses = (created[0].sent ?? []).filter((message) => message.action === 'status');
check(
  statuses.every((message) => !JSON.stringify(message).includes('hidden@example.com')),
  'no status ever carries a variable value'
);



section(5, 'CONTROL stop ends the session, stops observing, and CLOSES the tab it opened');
created[0].answer({ v: 1, endpoint: 'control', action: 'stop', id: 'CMD-STOP-0001', data: { sessionId: 'SESSION-1' } });
await sleep(120);
check(runtime.registry.session('SESSION-1') === null, 'the session is gone');
check(runtime.observer.state().observing === false, 'observation stopped');
check(early.registered.length === 0, 'and the document_start lane is removed with the last session');
check(statusOf('runtime.stopped').length === 1, 'the stop is reported');
const stopAnswer = (created[0].sent ?? []).find(
  (message) => message.endpoint === 'control' && message.action === 'result' && message.replyTo === 'CMD-STOP-0001'
);
check(
  stopAnswer?.data?.closed?.some((entry) => entry.tabId === openedTab[0] && entry.closed === true),
  'the answer names the tab it closed',
  JSON.stringify(stopAnswer?.data ?? null)
);
check(closedTabs.includes(openedTab[0]), 'the tab the session OPENED was closed by Chrome', JSON.stringify(closedTabs));
check(!closedTabs.includes(11), 'and the operator\'s own tab was left alone', JSON.stringify(closedTabs));
check(runtime.registry.openedBy('SESSION-1').length === 0, 'nothing is remembered as open for that session');

section(6, 'a status query answers with the whole snapshot');
created[0].answer({ v: 1, endpoint: 'event', action: 'query', id: 'QUERY-1', data: {} });
await sleep(80);
const query = (created[0].sent ?? []).find((message) => message.replyTo === 'QUERY-1');
check(query?.endpoint === 'event' && query.action === 'result', 'the query is answered on EVENT');
check(query.data.state === 'authenticated', 'with the current state');
check(query.data.payload?.version === '1.5.1', 'and the payload it holds');
check(query.data.registry !== undefined && query.data.dispatcher !== undefined, 'and the module snapshots');

section(7, 'an unaddressable CONTROL result is ignored, not answered');
const beforeNoise = (created[0].sent ?? []).length;
created[0].answer({ v: 1, endpoint: 'control', action: 'result', replyTo: null, ok: true, data: {} });
await sleep(60);
check((created[0].sent ?? []).length === beforeNoise, 'nothing was sent back into the conversation');

section(8, 'a reconnect presents the SAME identity');
const reconnect = fakeSocket();
const second = new Runtime({ chrome: globalThis.chrome, socketFactory: reconnect.factory });
check((await second.config.id()) === 'EXT-AAAA-BBBB-CCCC', 'the stored identity is found again');
const restart = second.start();
await sleep(20);
reconnect.created[0].open();
await sleep(30);
const helloAgain = reconnect.created[0].sent.filter((message) => message.action === 'hello')[0];
check(helloAgain?.data.extensionId === 'EXT-AAAA-BBBB-CCCC', 'and presented on the next hello');
reconnect.created[0].answer({
  v: 1,
  endpoint: 'control',
  action: 'ready',
  replyTo: helloAgain.id,
  ok: true,
  data: {
    extensionId: 'EXT-AAAA-BBBB-CCCC',
    connectionId: 'CONN-CCCC-DDDD',
    created: false,
    replaced: 'CONN-AAAA-BBBB'
  }
});
await sleep(40);
check(second.registry.connectionId === 'CONN-CCCC-DDDD', 'the new connection is adopted');
check(second.state === 'authenticated', 'and the identity was not replaced');

section(9, 'a refused handshake is reported, not guessed around');
const refusedSocket = fakeSocket();
const third = new Runtime({ chrome: globalThis.chrome, socketFactory: refusedSocket.factory });
const refusing = third.start();
await sleep(20);
refusedSocket.created[0].open();
await sleep(30);
const refusedHello = refusedSocket.created[0].sent.filter((message) => message.action === 'hello')[0];
refusedSocket.created[0].answer({
  v: 1,
  endpoint: 'control',
  action: 'refused',
  replyTo: refusedHello.id,
  ok: false,
  error: 'registration_refused',
  message: 'no'
});
await sleep(50);
check(third.state === 'refused', 'the runtime reports refusal');
check(
  refusedSocket.created[0].sent.some(
    (message) => message.action === 'status' && message.data?.state === 'runtime.refused'
  ),
  'and says so as a status'
);

await runtime.stop('test');
await second.stop('test');
await third.stop('test');
await Promise.allSettled([connecting, restart, refusing]);
console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;


