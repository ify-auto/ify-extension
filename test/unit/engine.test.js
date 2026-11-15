/**
 * Unit test: THE CDP ENGINE AND DOMAIN OWNERSHIP — with a stub `chrome.debugger`.
 *
 * What is pinned: a lease attaches once and detaches on the last release; a command outside the allowlist is
 * refused BY NAME; an unsupported domain is refused; a domain is enabled once for many owners and disabled
 * only when the last owner is gone; one owner's release never removes another owner's listener.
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

const { Engine, supported, domainOf } = await import('../../cdp/Engine.js');
const { Domains } = await import('../../cdp/Domains.js');
const { IFYError } = await import('../../core/Errors.js');

const engine = new Engine({ chrome: globalThis.chrome });
const domains = new Domains({ engine });

section(1, 'the command allowlist is explicit');
check(supported('Runtime.evaluate') === true, 'Runtime.evaluate is supported');
check(supported('Page.navigate') === true, 'Page.navigate is supported');
check(supported('Runtime.compileScript') === false, 'a real CDP command outside the list is refused');
check(supported('Nonsense.doThing') === false, 'an invented domain is refused');
check(supported('Runtime') === false, 'a bare domain is not a command');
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
check(busy.ok === false && busy.error === 'debugger_busy', 'an occupied tab is debugger_busy');
debuggerState.failAttach = 'No tab with given id 43.';
const gone = await engine.lease(43);
check(gone.ok === false && gone.error === 'target_gone', 'a vanished tab is target_gone');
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
check(unsupported instanceof IFYError && unsupported.code === 'unsupported_command', 'an unsupported command throws unsupported_command');

let detachedSend = null;
try {
  await engine.send(999, 'Page.getFrameTree', {});
} catch (error) {
  detachedSend = error;
}
check(detachedSend?.code === 'debugger_unavailable', 'a tab with no session is refused');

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

await engine.detachAll();
console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;

