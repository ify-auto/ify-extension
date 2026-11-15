/**
 * Unit test: THE PAGE FACADE — the source that is evaluated in the page, run in a sandbox.
 *
 * The facade is generated as SOURCE (it is serialised into `Runtime.evaluate`), so a typo would only appear
 * in a real browser. This test evaluates the exact string in a `vm` context with a stub `window`, and pins
 * the page-side behaviour: `IFY` exists, a request goes through the CDP binding, the answer settles the
 * promise that asked, a variable path is normalized to its declaration, and a mailbox folder becomes a
 * Gmail scope.
 *
 * Run with: node test/unit/facade.test.js
 */

import vm from 'node:vm';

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

/** Keeps a promise from becoming an unhandled rejection when a test deliberately never answers it. */
const ignore = (promise) => {
  promise.catch(() => {});
  return promise;
};

const Facade = await import('../../runtime/Facade.js');

/** A page with the CDP binding installed, the way the engine installs it. */
function page({ binding = true } = {}) {
  const calls = [];
  const window = {};
  if (binding === true) {
    window.__ifyCall = (text) => {
      calls.push(JSON.parse(text));
    };
  }
  const sandbox = {
    window,
    location: { href: 'https://morocco.blsinternational.com/visa' },
    Proxy,
    Promise,
    Set,
    Map,
    Math,
    Date,
    JSON,
    Object,
    Array,
    String,
    Number,
    Error,
    RegExp,
    console,
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  return { sandbox, window, calls };
}

const config = {
  executionId: 'EXEC-AAAA-BBBB-CCCC',
  sessionId: 'SESSION-1',
  pageId: 'BLS-MAR',
  binding: '__ifyCall',
  resolve: '__ifyResolve',
  deliver: '__ifyDeliver',
  events: [{ type: 'health' }, { type: 'booking', name: 'EVNT(-[0-9A-Z]{4}){2}' }],
  variables: ['schema.variables.account.email', 'schema.variables.account.password'],
  timeoutMs: 5000
};

section(1, 'the generated source installs the IFY global');
const first = page();
const installed = vm.runInContext(Facade.source(config), first.sandbox);
check(installed.ok === true && installed.installed === 'new', 'the bootstrap reports a new install');
check(typeof first.window.IFY === 'object' && first.window.IFY !== null, 'window.IFY exists');
check(typeof first.window.__ifyResolve === 'function', 'the resolve hook exists');
check(typeof first.window.__ifyDeliver === 'function', 'the deliver hook exists');
check(first.window.__ifyFacadeInstalled === true, 'and the install marker is set');

section(2, 'a request goes through the CDP binding');
const promise = first.window.IFY.variables.get('schema.variables.account.email');
check(first.calls.length === 1, 'one binding call was made');
const request = first.calls[0];
check(request.use === 'variables.get', 'with the variables use');
check(request.payload.path === 'schema.variables.account.email', 'and the declared path');
check(request.executionId === 'EXEC-AAAA-BBBB-CCCC', 'carrying the run id');
check(request.sessionId === 'SESSION-1', 'and the session id');
check(typeof request.id === 'string' && request.id.startsWith('REQ-'), 'with a correlation id');

section(3, 'the answer settles the promise that asked');
const settled = first.window.__ifyResolve(request.id, { ok: true, data: 'user@example.com' });
check(settled === true, 'the resolve hook accepted the answer');
check((await promise) === 'user@example.com', 'and the promise received the VALUE itself');
check(first.window.__ifyResolve('REQ-NOT-PENDING', { ok: true, data: 1 }) === false, 'an unknown id is not resolved');

section(4, 'a refusal becomes a rejection with the server code');
const second = page();
vm.runInContext(Facade.source(config), second.sandbox);
const failing = second.window.IFY.variables.get('account.email');
const refusalId = second.calls[0].id;
second.window.__ifyResolve(refusalId, { ok: false, code: 'data_missing', message: 'not initialized' });
let failure = null;
try {
  await failing;
} catch (error) {
  failure = error;
}
check(failure?.code === 'data_missing', 'the code travels to the page');
check(failure?.message === 'not initialized', 'and the message');

section(5, 'a short path is normalized to its declaration');
const third = page();
vm.runInContext(Facade.source(config), third.sandbox);
ignore(third.window.IFY.account.email.get());
check(third.calls[0].payload.path === 'schema.variables.account.email', 'account.email became the declared path');
check(third.window.IFY.variables.has('email') === true, 'variables.has() answers for a short name');
check(third.window.IFY.variables.list().length === 2, 'variables.list() lists the declarations');

section(6, 'the event and mailbox interfaces');
const fourth = page();
vm.runInContext(Facade.source(config), fourth.sandbox);
const name = fourth.window.IFY.event.name('health');
check(/^EVNT(-[0-9A-Z]{2,8}){2,6}$/.test(name), 'an event name satisfies the generic declaration');
ignore(fourth.window.IFY.event.send('health', { ok: true }));
check(fourth.calls[0].use === 'event.send', 'send() travels as an event request');
check(
  fourth.calls[0].payload.type === 'health' && fourth.calls[0].payload.name?.startsWith('EVNT-'),
  'with a type and a name'
);
const mailbox = fourth.window.IFY.mailbox.get({ folder: 'inbox' });
check(fourth.calls[1].use === 'mailbox.get', 'mailbox.get() travels as a mailbox request');
check(fourth.calls[1].payload.filter === 'in:inbox', 'and the folder became a Gmail scope');
fourth.window.__ifyResolve(fourth.calls[1].id, { ok: true, data: { emails: [{ id: 'm1' }] } });
check((await mailbox)[0].id === 'm1', 'the messages resolve from the answer');

section(7, 'CDP and DOM calls are requests, not privileges');
const fifth = page();
vm.runInContext(Facade.source(config), fifth.sandbox);
ignore(fifth.window.IFY.cdp.on('Network.requestWillBeSent', () => {}));
check(fifth.calls[0].use === 'cdp.subscribe', 'cdp.on() is a subscribe request');
const subscriptionId = fifth.calls[0].payload.id;
fifth.window.__ifyResolve(fifth.calls[0].id, { ok: true, data: { ok: true } });
await Promise.resolve();
const delivered = fifth.window.__ifyDeliver(subscriptionId, 'Network.requestWillBeSent', { requestId: 'r1' });
check(delivered === true, 'a delivered CDP event reaches the page handler');
ignore(fifth.window.IFY.dom.click('#submit'));
check(
  fifth.calls.some((call) => call.use === 'dom.click' && call.payload.selector === '#submit'),
  'dom.click() is a request to the worker'
);
ignore(fifth.window.IFY.cdp.command('Network.getAllCookies'));
check(fifth.calls.some((call) => call.use === 'cdp.command'), 'cdp.command() is a request, never a direct call');

section(8, 'without a binding the facade refuses instead of pretending');
const sixth = page({ binding: false });
vm.runInContext(Facade.source(config), sixth.sandbox);
let unavailable = null;
try {
  await sixth.window.IFY.variables.get('schema.variables.account.email');
} catch (error) {
  unavailable = error;
}
check(unavailable?.code === 'bridge_unavailable', 'a missing CDP binding is bridge_unavailable');

section(9, 'a second install re-binds instead of replacing');
const seventh = page();
vm.runInContext(Facade.source(config), seventh.sandbox);
const again = vm.runInContext(Facade.source({ ...config, executionId: 'EXEC-DDDD-EEEE-FFFF' }), seventh.sandbox);
check(again.installed === 'existing', 'the second bootstrap reuses the facade');
ignore(seventh.window.IFY.variables.get('email'));
check(seventh.calls[0].executionId === 'EXEC-DDDD-EEEE-FFFF', 'and the new run id is bound');

// Every request this test deliberately left unanswered is settled here, so no timeout timer keeps the
// process alive: the checks are done, and nothing is left pending behind them.
for (const pageRef of [third, fourth, fifth, seventh]) {
  for (const call of pageRef.calls) {
    pageRef.window.__ifyResolve(call.id, { ok: false, code: 'test_ended', message: 'the test ended' });
  }
}
await new Promise((resolve) => setTimeout(resolve, 20));

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;


