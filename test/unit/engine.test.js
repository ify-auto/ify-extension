/**
 * Unit test: THE CDP ENGINE AND DOMAIN OWNERSHIP — with a stub `chrome.debugger`.
 *
 * What is pinned: a lease attaches once and detaches on the last release; ANY CDP method name is forwarded
 * (no allowlist — a malformed name is `invalid_request`); a domain is enabled once for many owners and
 * disabled only when the last owner is gone; one owner's release never removes another owner's listener.
 *
 * Run with: node test/unit/engine.test.js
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

// ------------------------------------------------------------------ the chrome.debugger stub
const debuggerState = {
  attached: new Set(),
  commands: [],
  failAttach: null,
  eventListeners: [],
  detachListeners: []
};

globalThis.chrome = {
  debugger: {
    attach: async ({ tabId }) => {
      if (debuggerState.failAttach) throw new Error(debuggerState.failAttach);
      debuggerState.attached.add(tabId);
    },
    detach: async ({ tabId }) => {
      debuggerState.attached.delete(tabId);
    },
    sendCommand: async (target, method, params) => {
      debuggerState.commands.push({ target, method, params });
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: '0', url: 'https://example.test/', loaderId: 'LOADER-1', parentId: undefined },
            childFrames: []
          }
        };
      }
      return {};
    },
    onEvent: { addListener: (handler) => debuggerState.eventListeners.push(handler) },
    onDetach: { addListener: (handler) => debuggerState.detachListeners.push(handler) }
  }
};

const { Engine, isMethodName, domainOf } = await import('../../cdp/Engine.js');
const { Domains } = await import('../../cdp/Domains.js');
const { IFYError } = await import('../../core/Errors.js');

const engine = new Engine({ chrome: globalThis.chrome });
const domains = new Domains({ engine });

section(1, 'there is no command allowlist — only the name shape is checked');
check(isMethodName('Runtime.evaluate') === true, 'a normal method name is accepted');
check(isMethodName('Runtime.compileScript') === true, 'a method outside the old list is accepted');
check(isMethodName('Fetch.enable') === true, 'and a domain the runtime never auto-enables');
check(isMethodName('Network.getResponseBody') === true, 'and a method the old list withheld');
check(isMethodName('Nonsense.doThing') === true, "an invented domain is Chrome's to refuse, not ours");
check(isMethodName('Runtime') === false, 'a bare domain is not a method');
check(isMethodName('Runtime.') === false, 'a trailing dot is not a method');
check(isMethodName('') === false && isMethodName(null) === false, 'and neither is an empty value');
check(domainOf('Network.enable') === 'Network', 'the domain is derived from the method');

section(2, 'a lease attaches once and detaches on the last release');
const first = await engine.lease(41, { reason: 'inject' });
check(first.ok === true && first.reused === false, 'the first lease attaches');
check(debuggerState.attached.has(41), 'Chrome is attached');
const second = await engine.lease(41, { reason: 'subscription' });
check(second.ok === true && second.reused === true, 'a second lease reuses the session');
const releases = await engine.release(41, { reason: 'inject' });
check(releases.detached === false && releases.leases === 1, 'releasing one lease keeps the session');
const last = await engine.release(41, { reason: 'subscription' });
check(last.detached === true, 'releasing the last lease detaches');

section(3, 'a refusal from Chrome is mapped, never swallowed');
debuggerState.failAttach = 'Another debugger is already attached to the tab with id: 42';
const busy = await engine.lease(42);
check(busy.ok === false && busy.error === 'cdp_attach_failed', 'an occupied tab is cdp_attach_failed');
debuggerState.failAttach = 'No tab with given id 43.';
const gone = await engine.lease(43);
check(gone.ok === false && gone.error === 'cdp_target_closed', 'a vanished tab is cdp_target_closed');
debuggerState.failAttach = null;

section(4, 'a command goes to the right target, or is refused');
await engine.lease(44, { reason: 'inject' });
const answer = await engine.send(44, 'Page.getFrameTree', {});
check(answer.frameTree?.frame?.loaderId === 'LOADER-1', 'the command answer is returned');
const recorded = debuggerState.commands[debuggerState.commands.length - 1];
check(recorded.target.tabId === 44, 'and the target is the tab it was sent for');
await engine.send(44, 'Runtime.evaluate', { expression: '1' }, 'CDP-SESSION-1');
check(
  debuggerState.commands[debuggerState.commands.length - 1].target.sessionId === 'CDP-SESSION-1',
  'a child session is addressed when given'
);

let unsupported = null;
try {
  await engine.send(44, 'Runtime.compileScript', {});
} catch (error) {
  unsupported = error;
}
check(unsupported === null, 'a method outside the old allowlist is forwarded, not refused');
check(
  debuggerState.commands[debuggerState.commands.length - 1].method === 'Runtime.compileScript',
  'and it reaches Chrome under its own name'
);

let malformed = null;
try {
  await engine.send(44, 'Runtime', {});
} catch (error) {
  malformed = error;
}
check(malformed instanceof IFYError && malformed.code === 'invalid_request', 'a bare domain is invalid_request');

let detachedSend = null;
try {
  await engine.send(999, 'Page.getFrameTree', {});
} catch (error) {
  detachedSend = error;
}
check(detachedSend?.code === 'cdp_detached', 'a tab with no session is refused');

section(5, 'listeners belong to an owner');
const seenA = [];
const seenB = [];
engine.listen({ tabId: 44, method: 'Network.requestWillBeSent', owner: 'RUN-A', handler: (event) => seenA.push(event) });
engine.listen({ tabId: 44, method: 'Network.requestWillBeSent', owner: 'RUN-B', handler: (event) => seenB.push(event) });
engine.dispatch({ tabId: 44 }, 'Network.requestWillBeSent', { requestId: '1' });
check(seenA.length === 1 && seenB.length === 1, 'both owners receive the event');
engine.unlisten({ tabId: 44, method: 'Network.requestWillBeSent', owner: 'RUN-A' });
engine.dispatch({ tabId: 44 }, 'Network.requestWillBeSent', { requestId: '2' });
check(seenA.length === 1 && seenB.length === 2, 'releasing one owner leaves the other subscribed');
engine.releaseOwner('RUN-B');
engine.dispatch({ tabId: 44 }, 'Network.requestWillBeSent', { requestId: '3' });
check(seenB.length === 2, 'releasing the last owner removes the listener');

section(6, 'a domain is enabled once and disabled when the last owner leaves');
const a1 = await domains.acquire('RUN-A', 44, 'Network');
check(a1.ok === true && a1.enabled === true, 'the first owner enables the domain');
const enables = debuggerState.commands.filter((entry) => entry.method === 'Network.enable').length;
const a2 = await domains.acquire('RUN-B', 44, 'Network');
check(a2.ok === true && a2.reused === true, 'a second owner reuses the enabled domain');
check(
  debuggerState.commands.filter((entry) => entry.method === 'Network.enable').length === enables,
  'and does not enable it twice'
);
check(domains.ownersOf(44, 'Network').sort().join(',') === 'RUN-A,RUN-B', 'both owners are recorded');

const r1 = await domains.release('RUN-A', 44, 'Network');
check(r1.disabled === false && r1.remaining === 1, 'releasing one owner does not disable the domain');
check(debuggerState.commands.filter((entry) => entry.method === 'Network.disable').length === 0, 'no disable was sent');
const r2 = await domains.release('RUN-B', 44, 'Network');
check(r2.disabled === true, 'the last release disables it');
check(debuggerState.commands.filter((entry) => entry.method === 'Network.disable').length === 1, 'exactly one disable was sent');
check(domains.active(44, 'Network') === false, 'and it is no longer active');

section(7, 'an unsupported domain is refused, not forwarded');
const refused = await domains.acquire('RUN-A', 44, 'Database');
check(refused.ok === false && refused.error === 'unsupported_command', 'Database is not available to a payload');

section(8, 'a detach drops the target bookkeeping');
await domains.acquire('RUN-A', 44, 'Runtime');
await domains.acquire('RUN-B', 44, 'Log');
check(domains.active(44, 'Runtime') === true && domains.active(44, 'Log') === true, 'two domains are enabled');
domains.purge(44);
engine.purge(44);
check(domains.active(44, 'Runtime') === false && domains.active(44, 'Log') === false, 'purge forgets both');
check(engine.state().listeners.length === 0, 'and no listener is left behind');
check(
  debuggerState.commands.filter((entry) => entry.method === 'Runtime.disable').length === 0,
  'no disable is sent into a dead target'
);

section(9, 'concurrent acquisitions share ONE attach');
const attachCalls = [];
const sharedEngine = new Engine({ chrome: globalThis.chrome });
const realAttach = globalThis.chrome.debugger.attach;
globalThis.chrome.debugger.attach = async ({ tabId }) => {
  attachCalls.push(tabId);
  // A real attach is asynchronous: two concurrent callers must not both start one.
  await new Promise((resolve) => setTimeout(resolve, 25));
  debuggerState.attached.add(tabId);
};
const [left, right] = await Promise.all([
  sharedEngine.acquire(51, { owner: 'RUN-A', reason: 'cdp.command' }),
  sharedEngine.acquire(51, { owner: 'RUN-B', reason: 'cdp.command' })
]);
check(left.ok === true && right.ok === true, 'both acquisitions succeeded');
check(attachCalls.length === 1, 'Chrome was asked to attach exactly once', String(attachCalls.length));
check(sharedEngine.consumers(51).length === 2, 'and both consumers are recorded');
const oneGone = await sharedEngine.release(51, { owner: 'RUN-A', reason: 'cdp.command' });
check(oneGone.detached === false && oneGone.consumers === 1, 'releasing one consumer keeps the session');
check(debuggerState.attached.has(51) === true, 'so the debugger is still attached for the other one');
const allGone = await sharedEngine.release(51, { owner: 'RUN-B', reason: 'cdp.command' });
check(allGone.detached === true, 'the last release detaches');
check(debuggerState.attached.has(51) === false, 'and Chrome is detached');
const reattached = await sharedEngine.acquire(51, { owner: 'RUN-A', reason: 'cdp.command' });
check(reattached.ok === true && attachCalls.length === 2, 'a later request attaches AGAIN');
await sharedEngine.release(51, { owner: 'RUN-A', reason: 'cdp.command' });
globalThis.chrome.debugger.attach = realAttach;

section(10, 'an unexpected detach invalidates the session and settles pending commands');
const detaching = new Engine({ chrome: globalThis.chrome });
await detaching.acquire(61, { owner: 'RUN-A', reason: 'cdp.command' });
let pendingError = null;
const realSend = globalThis.chrome.debugger.sendCommand;
// A command that never answers: the DETACH is what has to settle it.
globalThis.chrome.debugger.sendCommand = () => new Promise(() => {});
const pendingCommand = detaching.send(61, 'Runtime.evaluate', { expression: '1' }, null, 60000).catch((error) => {
  pendingError = error;
  return null;
});
await new Promise((resolve) => setTimeout(resolve, 10));
check(detaching.state().commands === 1, 'the command is tracked while it is in flight');
detaching.unexpected({ tabId: 61 }, 'devtools');
globalThis.chrome.debugger.sendCommand = realSend;
await pendingCommand;
check(pendingError?.code === 'cdp_detached', 'the pending command settled with cdp_detached', String(pendingError?.code));
check(detaching.attached(61) === false, 'the session is no longer attached');
check(detaching.state().attached.length === 0, 'and it is not in the state snapshot');
const afterDetach = await detaching.acquire(61, { owner: 'RUN-A', reason: 'cdp.command' });
check(afterDetach.ok === true, 'a later request attaches again after the detach');
await detaching.detachAll();

section(11, 'a closed target is reported as cdp_target_closed');
const closing = new Engine({ chrome: globalThis.chrome });
await closing.acquire(71, { owner: 'RUN-A', reason: 'cdp.command' });
const closed = await closing.targetClosed(71);
check(closed.ok === true, 'the target close is handled');
check(closing.attached(71) === false, 'the session is dropped');
check(debuggerState.attached.has(71) === false, 'and Chrome holds no session for it');

await engine.detachAll();
console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;

