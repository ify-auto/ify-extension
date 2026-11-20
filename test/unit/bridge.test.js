/**
 * Unit test: THE PAGE BRIDGE — the lane that lets a payload talk to the runtime with NO debugger.
 *
 * What is pinned here is the identity model and the lifecycle:
 *
 *   - a Port is bound to the DOCUMENT Chrome reports on it (`port.sender`), not to anything the page wrote;
 *   - a second Port for the same document REBINDS instead of creating a second lane;
 *   - a closed document refuses a late reconnect, so a stopped session cannot be re-opened by a relay that
 *     raced its own close;
 *   - a new injection re-opens the lane;
 *   - nothing in this file ever reaches `chrome.debugger`.
 *
 * Run with: node test/unit/bridge.test.js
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

const state = { debuggerCalls: [], injected: [], posted: [], lastErrorReads: 0 };

globalThis.chrome = {
  runtime: {
    get lastError() {
      state.lastErrorReads += 1;
      return { message: 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.' };
    }
  },
  debugger: {
    attach: async ({ tabId }) => {
      state.debuggerCalls.push({ method: 'attach', tabId });
      throw new Error('the bridge must never attach the debugger');
    },
    detach: async ({ tabId }) => state.debuggerCalls.push({ method: 'detach', tabId }),
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
    sendCommand: async (target, method) => {
      state.debuggerCalls.push({ method: 'sendCommand', command: method, target });
      return {};
    }
  },
  scripting: {
    executeScript: async (injection) => {
      state.injected.push(injection);
      return [{ result: null }];
    }
  }
};

/** One Port, in the shape a content script hands the worker. */
function port({ tabId = 9, frameId = 0, documentId = 'DOC-1', url = 'https://example.test/page' } = {}) {
  const messages = [];
  const disconnects = [];
  return {
    name: 'ify-bridge',
    sender: { tab: { id: tabId }, frameId, documentId, url, origin: 'https://example.test' },
    onMessage: { addListener: (handler) => messages.push(handler) },
    onDisconnect: { addListener: (handler) => disconnects.push(handler) },
    postMessage: (message) => state.posted.push({ documentId, message }),
    disconnect: () => disconnects.forEach((handler) => handler()),
    fromPage: (message) => messages.forEach((handler) => handler(message))
  };
}

const { Bridge } = await import('../../bridge/Bridge.js');
const { KINDS } = await import('../../core/Protocol.js');

const bridge = new Bridge({ chrome: globalThis.chrome });
const seen = [];
bridge.handle({
  onMessage: (session, message) => seen.push({ session, message }),
  onDisconnect: () => {}
});

section(1, 'a relay is installed with chrome.scripting, and nothing else');
const installed = await bridge.install({ tabId: 9, frameId: 0 });
check(installed.ok === true, 'the relay was injected');
check(state.injected[0].files[0] === 'bridge/Relay.js', 'from the relay file');
check(state.injected[0].target.tabId === 9, 'into the tab');
check(state.injected[0].target.frameIds[0] === 0, 'and the frame');
check(state.debuggerCalls.length === 0, 'with NO debugger call at all');

section(2, 'the Port identity comes from Chrome, never from the page');
const first = port();
const session = bridge.bind(first);
check(session !== null, 'the Port was bound');
check(session.tabId === 9 && session.frameId === 0, 'to the tab and frame Chrome reported');
check(session.documentId === 'DOC-1', 'and to the document it belongs to');
check(bridge.session({ tabId: 9, frameId: 0, documentId: 'DOC-1' }) === session, 'addressable by that document');
first.fromPage({ kind: KINDS.request, id: 'REQ-1', use: 'variables.get', payload: { path: 'a' } });
check(seen.length === 1 && seen[0].message.id === 'REQ-1', 'a page message reaches the worker with the session');
check(seen[0].session === session, 'and the session is the document it came from');

section(3, 'the worker answers over the SAME document');
bridge.send(session, { kind: KINDS.answer, id: 'REQ-1', result: { ok: true, data: 1 } });
check(state.posted.length === 1 && state.posted[0].documentId === 'DOC-1', 'the answer went to that document');
check(state.posted[0].message.result.ok === true, 'with the result');

section(4, 'a reconnect rebinds the document instead of opening a second lane');
const second = port();
const rebound = bridge.bind(second);
check(rebound === session, 'the SAME session is reused');
check(bridge.state().sessions.length === 1, 'so there is still exactly one lane for the document');
second.fromPage({ kind: KINDS.request, id: 'REQ-2', use: 'mailbox.get', payload: {} });
check(seen.length === 2 && seen[1].message.id === 'REQ-2', 'and the new Port is the live one');

section(5, 'a closed document refuses a late reconnect');
const closing = bridge.bind(port());
bridge.close(closing);
check(
  state.lastErrorReads > 0,
  'the disconnect handler CONSUMED runtime.lastError (the bfcache case is not unchecked)'
);
check(bridge.session({ tabId: 9, frameId: 0, documentId: 'DOC-1' }) === null, 'the lane is gone');
check(
  state.posted.some((entry) => entry.message.kind === KINDS.close),
  'the relay was told to stop (it must not reconnect)'
);
const refused = bridge.bind(port());
check(refused === null, 'a Port for the closed document is refused');
check(
  state.posted.filter((entry) => entry.message.kind === KINDS.close).length >= 2,
  'and that Port is told to stop too'
);
check(bridge.state().sessions.length === 0, 'no lane was created');

section(6, 'a new injection re-opens the lane');
await bridge.install({ tabId: 9, frameId: 0 });
const reopened = bridge.bind(port());
check(reopened !== null, 'the document is served again');
check(bridge.state().sessions.length === 1, 'with exactly one lane');

section(7, 'a different document is a different lane');
const other = bridge.bind(port({ documentId: 'DOC-2' }));
check(other !== null && other.documentId === 'DOC-2', 'the second document is bound on its own');
check(bridge.state().sessions.length === 2, 'two lanes, one per document');
bridge.forget(9);
check(bridge.state().sessions.length === 0, 'forgetting the tab closes both');
check(state.debuggerCalls.length === 0, 'and the debugger was never touched by any of it');

section(8, 'a wait is settled by the FIRST matching Port, and refused when none arrives');
const pending = bridge.wait({ tabId: 12, frameId: 0, url: 'https://example.test/late', timeoutMs: 40 });
bridge.bind(port({ tabId: 12, documentId: 'DOC-LATE', url: 'https://example.test/late' }));
const settled = await pending;
check(settled.ok === true && settled.session.documentId === 'DOC-LATE', 'the waiter received the session');
// The bridge's own wait timer is unref'd (a worker must be allowed to sleep), so the test keeps the process
// alive while it waits for the refusal.
const keepAlive = setInterval(() => {}, 100);
const missing = await bridge.wait({ tabId: 13, frameId: 0, timeoutMs: 20 });
clearInterval(keepAlive);
check(missing.ok === false && missing.error === 'bridge_unavailable', 'a wait that never settles is bridge_unavailable');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;

