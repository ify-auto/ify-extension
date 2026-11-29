/**
 * Unit test: THE PAGE FACADE — the source that runs in the page, executed in a `vm` sandbox.
 *
 * The facade is generated as SOURCE and installed by `chrome.scripting`, so a typo would only appear in a
 * real browser. This test evaluates the exact string against a stub page and pins the page-side contract:
 *
 *   - `IFY` exists and a request travels over `postMessage` (the page bridge), NOT over a CDP binding;
 *   - the answer settles exactly the promise that asked;
 *   - DOM and the document url are performed IN THE PAGE and send no message at all;
 *   - a page with no bridge refuses as `bridge_unavailable` instead of pretending.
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

const Facade = await import('../../runtime/Facade.js');

/** One element good enough for the DOM operations the facade performs. */
function element(tag, { id = null, text = '', value = '', attributes = {} } = {}) {
  const node = {
    tagName: tag.toUpperCase(),
    id,
    className: '',
    innerText: text,
    textContent: text,
    value,
    clicked: 0,
    events: [],
    getAttribute: (name) => attributes[name] ?? null,
    getBoundingClientRect: () => ({ width: 100, height: 20 }),
    scrollIntoView: () => {},
    click: () => {
      node.clicked += 1;
      node.events.push('click');
    },
    dispatchEvent: (event) => {
      node.events.push(event.type);
      return true;
    }
  };
  return node;
}

/** A page with a working postMessage lane and a tiny DOM. */
function page({ bridge = true } = {}) {
  const elements = {
    '#title': element('h1', { text: 'live' }),
    '#email': element('input', { value: '' }),
    '#go': element('button', { text: 'go' })
  };
  const posted = [];
  const listeners = [];
  const document = {
    documentElement: { tagName: 'HTML' },
    querySelector: (selector) => elements[selector] ?? null,
    querySelectorAll: (selector) => (elements[selector] ? [elements[selector]] : [])
  };
  const window = {
    addEventListener: (type, handler) => {
      if (type === 'message') listeners.push(handler);
    },
    postMessage: (message) => posted.push(message)
  };
  const sandbox = {
    window,
    document,
    location: { href: 'https://morocco.blsinternational.com/visa', origin: 'https://morocco.blsinternational.com' },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    Event: class {
      constructor(type) {
        this.type = type;
      }
    },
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
  /** Delivers one worker message into the page (what the relay does). */
  const deliver = (message) => {
    for (const listener of listeners) listener({ source: window, data: { __ifyWorker: true, ...message } });
  };
  return { sandbox, window, document, elements, posted, deliver, bridge };
}

const config = {
  executionId: 'EXEC-AAAA-BBBB-CCCC',
  runId: 'EXEC-AAAA-BBBB-CCCC',
  token: 'RUN-INTERNAL-1',
  sessionId: 'SESSION-1',
  pageId: 'BLS-MAR',
  bridge: true,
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

section(2, 'a request travels over the page bridge, not over a CDP binding');
const promise = first.window.IFY.variables.get('schema.variables.account.email');
check(first.posted.length === 1, 'one message was posted to the relay');
const request = first.posted[0];
check(request.__ifyPage === true, 'carrying the page marker');
check(request.kind === 'request', 'as a request');
check(request.use === 'variables.get', 'with the variables use');
check(request.payload.path === 'schema.variables.account.email', 'and the declared path');
check(request.executionId === 'EXEC-AAAA-BBBB-CCCC', 'carrying the run id');
check(request.token === 'RUN-INTERNAL-1', 'and this script’s own token');
check(request.sessionId === 'SESSION-1', 'and the session id');
check(typeof request.id === 'string' && request.id.startsWith('REQ-'), 'with a correlation id');
first.deliver({ kind: 'answer', id: request.id, result: { ok: true, data: 'user@example.com' } });
check((await promise) === 'user@example.com', 'the answer settles the promise that asked');

section(3, 'a short variable name is normalized to its declaration');
const second = page();
vm.runInContext(Facade.source(config), second.sandbox);
const short = second.window.IFY.variables.get('email');
check(second.posted[0].payload.path === 'schema.variables.account.email', 'email → schema.variables.account.email');
check(second.window.IFY.variables.has('email') === true, 'has() answers for a short name');
check(second.window.IFY.variables.list().length === 2, 'list() lists the declarations');
second.deliver({ kind: 'answer', id: second.posted[0].id, result: { ok: true, data: null } });
await short;

section(4, 'the event and mailbox interfaces');
const third = page();
vm.runInContext(Facade.source(config), third.sandbox);
const name = third.window.IFY.event.name('health');
check(/^EVNT(-[0-9A-Z]{2,8}){2,6}$/.test(name), 'an event name satisfies the generic declaration');
third.window.IFY.event.send('health', { ok: true }).catch(() => {});
check(third.posted[0].use === 'event.send', 'send() travels as an event request');
check(
  third.posted[0].payload.type === 'health' && third.posted[0].payload.name?.startsWith('EVNT-'),
  'with a type and a name'
);
const mailbox = third.window.IFY.mailbox.get({ folder: 'inbox' });
check(third.posted[1].use === 'mailbox.get', 'mailbox.get() travels as a mailbox request');
check(third.posted[1].payload.filter === 'in:inbox', 'and the folder became a Gmail scope');
third.deliver({ kind: 'answer', id: third.posted[1].id, result: { ok: true, data: [{ id: 'm1' }] } });
check((await mailbox)[0].id === 'm1', 'the messages resolve from the array the worker returns');

// The worker's own IFY.mailbox.get() returns an array; an { emails } answer is the legacy/direct shape.
const legacyMailbox = third.window.IFY.mailbox.get({ folder: 'inbox' });
check(third.posted[2].use === 'mailbox.get', 'a second mailbox.get() travels as a mailbox request');
third.deliver({ kind: 'answer', id: third.posted[2].id, result: { ok: true, data: { emails: [{ id: 'm2' }] } } });
check((await legacyMailbox)[0].id === 'm2', 'and an { emails } answer still resolves');

section(5, 'CDP calls are requests, and an event is delivered back');
const fourth = page();
vm.runInContext(Facade.source(config), fourth.sandbox);
let seen = null;
const subscribing = fourth.window.IFY.cdp.on('Network.requestWillBeSent', (params) => {
  seen = params;
});
check(fourth.posted[0].use === 'cdp.subscribe', 'cdp.on() is a subscribe request');
fourth.deliver({ kind: 'answer', id: fourth.posted[0].id, result: { ok: true, data: { ok: true } } });
const subscription = await subscribing;
check(
  fourth.window.__ifyDeliver(subscription.id, 'Network.requestWillBeSent', { requestId: 'r1' }) === true,
  'a delivered event reaches the page handler'
);
check(seen?.requestId === 'r1', 'with its parameters');
check(fourth.window.__ifyDeliver('SUB-UNKNOWN', 'X.y', {}) === false, 'an unknown tag is refused');
fourth.window.IFY.cdp.command('Network.getAllCookies').catch(() => {});
check(
  fourth.posted.some((message) => message.use === 'cdp.command'),
  'cdp.command() is a request, never a direct call'
);

// `IFY.CDP` is GONE: the debugger interface is `IFY.cdp.*` only.
check(
  fourth.window.IFY.CDP === undefined,
  'IFY.CDP does not exist (the interface is IFY.cdp.command / on / enabled)'
);
const unsubscribing = subscription.off();
check(
  fourth.posted.some((message) => message.use === 'cdp.unsubscribe'),
  'off() is an unsubscribe request'
);
// Everything this section left pending is answered NOW, so no timer survives the section.
for (const message of fourth.posted) {
  fourth.deliver({ kind: 'answer', id: message.id, result: { ok: true, data: { ok: true } } });
}
await unsubscribing.catch(() => null);
await new Promise((resolve) => setTimeout(resolve, 10));

section(6, 'DOM and the document url are served IN THE PAGE, with no message at all');
const fifth = page();
vm.runInContext(Facade.source(config), fifth.sandbox);
check((await fifth.window.IFY.dom.text('#title')) === 'live', 'dom.text() read the real heading');
check((await fifth.window.IFY.dom.query('#email')).length === 1, 'dom.query() found the real input');
await fifth.window.IFY.dom.fill('#email', 'filled@example.com');
check(fifth.elements['#email'].value === 'filled@example.com', 'dom.fill() changed the real value');
check(fifth.elements['#email'].events.includes('input') === true, 'and announced the change');
await fifth.window.IFY.dom.click('#go');
check(fifth.elements['#go'].clicked === 1, 'dom.click() clicked the real element');
check((await fifth.window.IFY.dom.wait('#title', 2000)).appeared === true, 'dom.wait() saw an element that is there');
check((await fifth.window.IFY.browser.url()).includes('/visa'), 'browser.url() read the document url');
check(fifth.posted.length === 0, 'NOT ONE message was posted: the DOM is not routed through the runtime');

section(6.5, 'a file value is a worker request; only ordinary values stay in the page');
const filePage = page();
vm.runInContext(Facade.source(config), filePage.sandbox);
const fileRef = {
  kind: 'file',
  name: 'passport.jpg',
  size: 10,
  path: 'E:\\data\\media\\files\\PROFILE-A\\passport.jpg'
};
const uploaded = filePage.window.IFY.dom.upload('input[type=file]', fileRef);
check(filePage.posted[0]?.use === 'dom.upload', 'dom.upload() is a worker request');
check(filePage.posted[0]?.payload?.file?.path === fileRef.path, 'carrying the resolved stored path');
filePage.deliver({ kind: 'answer', id: filePage.posted[0].id, result: { ok: true, data: { ok: true, uploaded: true } } });
check((await uploaded).uploaded === true, 'and its answer resolves the upload');
const filledFile = filePage.window.IFY.dom.fill('input[type=file]', fileRef);
check(filePage.posted[1]?.use === 'dom.upload', 'dom.fill() with a file reference is an upload, not a text fill');
filePage.deliver({ kind: 'answer', id: filePage.posted[1].id, result: { ok: true, data: { ok: true, uploaded: true } } });
await filledFile;

section(7, 'without a bridge the facade refuses instead of pretending');
const sixth = page({ bridge: false });
vm.runInContext(Facade.source({ ...config, bridge: false }), sixth.sandbox);
let unavailable = null;
try {
  await sixth.window.IFY.variables.get('schema.variables.account.email');
} catch (error) {
  unavailable = error;
}
check(unavailable?.code === 'bridge_unavailable', 'a page with no bridge is bridge_unavailable');
check(sixth.posted.length === 0, 'and nothing was posted');

section(8, 'a second install re-binds the token instead of replacing the facade');
const seventh = page();
vm.runInContext(Facade.source(config), seventh.sandbox);
const again = vm.runInContext(Facade.source({ ...config, token: 'RUN-INTERNAL-2' }), seventh.sandbox);
check(again.installed === 'existing', 'the second bootstrap reuses the facade');
const rebound = seventh.window.IFY.variables.get('email');
check(seventh.posted[0].token === 'RUN-INTERNAL-2', 'and the new token is bound');
seventh.deliver({ kind: 'answer', id: seventh.posted[0].id, result: { ok: true, data: null } });
await rebound;

section(9, 'a document_start call waits for the document identity instead of posting without one');
const early = page();
vm.runInContext(Facade.source({ ...config, token: null, bindTimeoutMs: 2000 }), early.sandbox);
const waiting = early.window.IFY.variables.get('email');
await new Promise((resolve) => setTimeout(resolve, 40));
check(early.posted.length === 0, 'nothing was posted before the worker claimed the document');
early.window.__ifyBind({
  executionId: 'EXEC-AAAA-BBBB-CCCC',
  runId: 'EXEC-AAAA-BBBB-CCCC',
  token: 'RUN-EARLY-9',
  sessionId: 'SESSION-1',
  pageId: 'BLS-MAR',
  bridge: true
});
await new Promise((resolve) => setTimeout(resolve, 10));
check(early.posted.length === 1, 'and the queued call went out the moment it was bound');
check(early.posted[0]?.token === 'RUN-EARLY-9', 'carrying the document’s token', String(early.posted[0]?.token ?? null));
early.deliver({ kind: 'answer', id: early.posted[0].id, result: { ok: true, data: 'user@example.com' } });
check((await waiting) === 'user@example.com', 'and it settles with the answer');

section(9.5, 'a document no worker claims fails fast instead of hanging');
const orphan = page();
vm.runInContext(Facade.source({ ...config, token: null, bindTimeoutMs: 120 }), orphan.sandbox);
const refused = await orphan.window.IFY.variables.get('email').catch((error) => error);
check(refused?.code === 'request_timeout', 'the call is refused when the document is never claimed', refused?.code ?? String(refused));
check(/claim this document/.test(String(refused?.message ?? '')), 'naming the reason', String(refused?.message ?? ''));
check(orphan.posted.length === 0, 'and nothing was posted');

// Every request this test left unanswered is settled here, so no timeout timer keeps the process alive.
for (const pageRef of [second, third, fourth, seventh, early, orphan]) {
  for (const message of pageRef.posted) {
    pageRef.deliver({ kind: 'answer', id: message.id, result: { ok: false, code: 'test_ended', message: 'the test ended' } });
  }
}
await new Promise((resolve) => setTimeout(resolve, 20));

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;
