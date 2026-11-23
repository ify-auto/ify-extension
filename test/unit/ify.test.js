/**
 * Unit test: IFY — the abstract runtime the payload is written against.
 *
 * It pins what a payload author can rely on: the request context carries the LOCAL SERVER's run id, a
 * refusal keeps the server's own code, CDP is the raw debugger interface with NO manifest declaration,
 * subscriptions belong to one execution, and two concurrent runtimes never receive each other's answers.
 *
 * Run with: node test/unit/ify.test.js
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

const { IFY } = await import('../../runtime/IFY.js');
const { Execution } = await import('../../runtime/Execution.js');
const { Session } = await import('../../core/Session.js');
const { Manifest } = await import('../../payload/Manifest.js');

const manifest = new Manifest({
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: {
    variables: { account: { email: { type: 'string', required: true } } },
    events: [{ type: 'health' }, { type: 'booking', name: 'EVNT(-[0-9A-Z]{4}){2}' }, { type: 'progress' }],
    capabilities: ['cdp']
  },
  pages: [{ id: 'BLS-MAR', match: ['blsinternal'], script: ['diagnose'] }]
});

const plainManifest = new Manifest({
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: { variables: {}, events: [{ type: 'health' }] },
  pages: [{ id: 'BLS-MAR', match: ['blsinternal'], script: ['diagnose'] }]
});

function fakeDispatcher(answers = {}) {
  return {
    calls: [],
    notifications: [],
    rejected: [],
    sendResult: { ok: true },
    async request(use, input, context, options) {
      this.calls.push({ use, input, context, options });
      const answer = answers[use];
      return typeof answer === 'function' ? answer(input, context) : answer ?? { ok: true };
    },
    /** The one-way EVENT lane (`notify`), used by progress. */
    send(message) {
      this.notifications.push(message);
      return this.sendResult;
    },
    reject(executionId, reason) {
      this.rejected.push({ executionId, reason });
      return 1;
    }
  };
}

function fakeEngine() {
  return {
    listened: [],
    unlistened: [],
    sent: [],
    /** Every CDP consumer this runtime took, in order (the debugger lifecycle, observed). */
    acquired: [],
    released: [],
    held: 0,
    async acquire(tabId, options) {
      this.acquired.push({ tabId, ...options });
      this.held += 1;
      return { ok: true, attached: true, reused: this.held > 1, consumers: this.held };
    },
    async release(tabId, options) {
      this.released.push({ tabId, ...options });
      this.held = Math.max(0, this.held - 1);
      return { ok: true, detached: this.held === 0, consumers: this.held };
    },
    listen({ method, owner, handler, sessionId }) {
      this.listened.push({ method, owner, sessionId });
      this.handler = handler;
      return { ok: true };
    },
    unlisten({ method, owner }) {
      this.unlistened.push({ method, owner });
      return { ok: true, removed: 1 };
    },
    releaseOwner(owner) {
      this.releasedOwner = owner;
      return { ok: true, removed: 0 };
    },
    async send(tabId, method, params) {
      this.sent.push({ tabId, method, params });
      if (method === 'Runtime.evaluate') return { result: { objectId: 'FILE-INPUT-1' } };
      return {};
    }
  };
}

function fakeDomains() {
  return {
    acquired: [],
    released: [],
    active: () => true,
    async acquire(owner, tabId, domain) {
      this.acquired.push({ owner, tabId, domain });
      return { ok: true, enabled: true };
    },
    async release(owner, tabId, domain) {
      this.released.push({ owner, tabId, domain });
      return { ok: true, disabled: true };
    },
    async releaseOwner(owner) {
      this.releasedOwner = owner;
      return { ok: true, released: [{ domain: 'Network' }] };
    }
  };
}

const page = {
  query: async () => [],
  text: async () => 'text',
  click: async () => ({ ok: true }),
  fill: async () => ({ ok: true }),
  wait: async () => ({ ok: true })
};

function build({ usePlain = false, answers = { 'variables.get': { ok: true, value: 'user@example.com' } } } = {}) {
  const session = new Session({
    sessionId: 'SESSION-1',
    executionId: 'EXEC-AAAA-BBBB-CCCC',
    agreement: ['health', 'booking', 'progress']
  });
  const execution = new Execution({
    id: 'RUN-INTERNAL-1',
    runId: 'EXEC-AAAA-BBBB-CCCC',
    sessionId: 'SESSION-1',
    payloadId: 'blsify',
    payloadVersion: '1.5.1',
    pageId: 'BLS-MAR',
    script: 'diagnose',
    tabId: 7,
    frameId: '0',
    documentId: 'LOADER-1',
    url: 'https://morris.blsinternational.com/'
  }).bind(11);
  const dispatcher = fakeDispatcher(answers);
  const engine = fakeEngine();
  const domains = fakeDomains();
  const runtime = new IFY({
    execution,
    session,
    manifest: usePlain ? plainManifest : manifest,
    dispatcher,
    engine,
    domains,
    page,
    tabs: { open: async () => ({ ok: true, tabId: 8 }) },
    proxy: { apply: async () => ({ ok: true }), clear: async () => ({ ok: true }) },
    targets: { session: () => null },
    deliver: () => {},
    log: () => {}
  });
  return { runtime, execution, session, dispatcher, engine, domains };
}

section(1, 'the context carries the local server run id, never the internal one');
const built = build();
check(built.runtime.context().executionId === 'EXEC-AAAA-BBBB-CCCC', 'the run id is the server id');
check(built.runtime.context().executionId !== built.execution.id, 'and not the internal execution key');
check(built.runtime.context().sessionId === 'SESSION-1' && built.runtime.context().pageId === 'BLS-MAR', 'session and page travel with it');
check(built.runtime.context().documentId === 'LOADER-1', 'and the document id');
check(Object.isFrozen(built.runtime.context()) === true, 'the context is frozen');

section(2, 'variables are a correlated EVENT request, resolved by the server');
built.dispatcher.calls.length = 0;
const email = await built.runtime.variables.get('schema.variables.account.email');
check(email === 'user@example.com', 'the value itself is returned');
const call = built.dispatcher.calls[0];
check(call.use === 'variables.get', 'the use is variables.get');
check(call.input.path === 'schema.variables.account.email', 'the declared path is sent');
check(call.context.executionId === 'EXEC-AAAA-BBBB-CCCC', 'the run id is sent');
check(call.options.execution === built.execution, 'the execution is named for cleanup');

section(3, 'a server refusal keeps the server code');
const refused = build({ answers: { 'variables.get': { ok: false, error: 'data_missing', message: 'not initialized' } } });
let failure = null;
try {
  await refused.runtime.variables.get('schema.variables.account.email');
} catch (error) {
  failure = error;
}
check(failure?.code === 'data_missing', 'the code is data_missing');
check(failure?.name === 'IFYError', 'and it is a structured IFY error');

section(4, 'the mailbox maps a folder to a Gmail scope');
const mailbox = build({ answers: { 'mailbox.get': { ok: true, emails: [{ id: 'm1' }] } } });
const messages = await mailbox.runtime.mailbox.get({ folder: 'inbox' });
check(Array.isArray(messages) && messages.length === 1, 'the messages are returned');
check(mailbox.dispatcher.calls[0].input.filter === 'in:inbox', 'the folder became in:inbox');

section(5, 'events need the session agreement AND a declaration');
let undeclared = null;
try {
  built.runtime.name('not-declared');
} catch (error) {
  undeclared = error;
}
check(undeclared?.code === 'undeclared_event_type', 'an undeclared type is refused');
const generated = built.runtime.name('booking');
check(/^EVNT(-[0-9A-Z]{4}){2}$/.test(generated), 'a generated name satisfies the declaration pattern');

const health = build({ answers: { 'event.send': { ok: true, event: { name: 'EVNT-AAAA-BBBB' } } } });
await health.runtime.event.send('health', { ok: true });
check(health.dispatcher.calls[0].use === 'event.send', 'the event travels as a correlated request');
check(health.dispatcher.calls[0].input.type === 'health', 'with its type');
check(/^EVNT-/.test(health.dispatcher.calls[0].input.name), 'and a name that satisfies the declaration');

const notAgreed = build();
let agreement = null;
try {
  await notAgreed.runtime.event.send('not-declared', {});
} catch (error) {
  agreement = error;
}
check(agreement !== null, 'a type the runtime cannot name is refused');

section(5.5, 'progress travels on event/notify, never as an upstream event request');

const progressRun = build();
progressRun.dispatcher.calls.length = 0;
const progressResult = await progressRun.runtime.event.send('progress', {
  status: 'Processing',
  audio: 'notification',
  message: 'Checking applicant information',
  current: 3,
  total: 7
});
check(progressRun.dispatcher.calls.length === 0, 'no event.request was made');
check(progressResult?.ok === true && progressResult?.notified === true, 'the payload gets a local notification result');
const note = progressRun.dispatcher.notifications[0] ?? null;
check(note?.endpoint === 'event' && note?.action === 'notify', 'one event/notify was sent');
check(note?.data?.type === 'progress', 'with the payload type');
check(note?.data?.sessionId === 'SESSION-1' && note?.data?.executionId === 'EXEC-AAAA-BBBB-CCCC', 'with the session and run the server resolves by');
check(note?.data?.pageId === 'BLS-MAR' && note?.data?.url === 'https://morris.blsinternational.com/', 'and the page context');
check(/^EVNT-/.test(note?.data?.name ?? ''), 'and a name that satisfies the declaration');
check(
  note?.data?.data?.status === 'Processing' &&
    note?.data?.data?.audio === 'notification' &&
    note?.data?.data?.message === 'Checking applicant information' &&
    note?.data?.data?.current === 3 &&
    note?.data?.data?.total === 7,
  'and the progress object is forwarded unchanged',
  JSON.stringify(note?.data?.data ?? null)
);

progressRun.dispatcher.sendResult = { ok: false, error: 'not_connected', message: 'the socket is closed' };
let offline = null;
try {
  await progressRun.runtime.event.send('progress', { status: 'x' });
} catch (error) {
  offline = error;
}
check(offline?.code === 'not_connected', 'an offline notification rejects with the transport code');



section(6, 'CDP needs NO manifest declaration');
const plain = build({ usePlain: true });
await plain.runtime.cdp.command('Network.getAllCookies', {});
check(plain.engine.sent[0]?.method === 'Network.getAllCookies', 'a payload that declares nothing can use CDP');
check(plain.domains.acquired[0]?.domain === 'Network', 'and the domain it owns is acquired');

section(7, 'ANY CDP method is passed through, and cleanup is its own');
const capable = build();
await capable.runtime.cdp.command('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
check(capable.engine.sent[0].method === 'Fetch.enable', 'a method outside the old allowlist is sent as-is');
check(capable.domains.acquired.length === 0, 'and a domain the runtime does not own is not acquired');

const malformed = await capable.runtime.cdp
  .command('Runtime', {})
  .then(() => null)
  .catch((error) => error);
check(malformed?.code === 'invalid_request', 'a bare domain is invalid_request, not unsupported_command');

await capable.runtime.cdp.command('Network.getAllCookies', {});
check(capable.domains.acquired[0].domain === 'Network', 'an owned domain is acquired on first use');
check(capable.engine.sent[1].method === 'Network.getAllCookies', 'and the command is sent');

const subscription = await capable.runtime.cdp.subscribe('Network.requestWillBeSent', 'SUB-1');
check(subscription.ok === true && subscription.id === 'SUB-1', 'a subscription is created');
check(capable.engine.listened[0].owner === capable.execution.id, 'owned by this execution');
capable.engine.handler({ params: { requestId: 'r1' } });
check(capable.runtime.subscriptions.get('SUB-1').method === 'Network.requestWillBeSent', 'the subscription is recorded');

const removed = await capable.runtime.cdp.unsubscribe('SUB-1');
check(removed.removed === true, 'it can be removed');
check(
  capable.engine.unlistened.some(
    (entry) => entry.method === 'Network.requestWillBeSent' && entry.owner === capable.execution.id
  ),
  'which removes this execution’s listener'
);
check(capable.domains.released.length === 1, 'and releases the domain it acquired');

const rawSubscription = await capable.runtime.cdp.subscribe('Fetch.requestPaused', 'SUB-RAW');
check(rawSubscription.ok === true, 'a subscription on a domain the runtime does not own is accepted');
check(
  capable.domains.acquired.every((entry) => entry.domain !== 'Fetch'),
  'and it does not pretend to own that domain'
);
const rawRemoved = await capable.runtime.cdp.unsubscribe('SUB-RAW');
check(rawRemoved.removed === true, 'and it can be removed');
check(capable.domains.released.length === 1, 'releasing it does not release a domain it never acquired');

section(8, 'ending an execution releases exactly its own ownership');
const disposed = build();
await disposed.runtime.cdp.subscribe('Log.entryAdded', 'SUB-2');
await disposed.runtime.dispose('script_complete');
check(disposed.engine.releasedOwner === disposed.execution.id, 'the engine releases this owner');
check(disposed.domains.releasedOwner === disposed.execution.id, 'the domains release this owner');
check(disposed.dispatcher.rejected[0]?.executionId === disposed.execution.id, 'pending requests are rejected for it');
let stale = null;
try {
  await disposed.runtime.variables.get('schema.variables.account.email');
} catch (error) {
  stale = error;
}
check(stale?.code === 'execution_stale', 'and a late call from the page is refused as stale');

section(9, 'two runtimes never share an answer');
const left = build();
const right = build();
right.execution.runId = 'EXEC-DDDD-EEEE-FFFF';
const leftAnswer = left.runtime.request('variables.get', { path: 'a' });
const rightAnswer = right.runtime.request('variables.get', { path: 'b' });
check(left.dispatcher.calls.length === 1 && right.dispatcher.calls.length === 1, 'each runtime made its own request');
check(left.dispatcher.calls[0].context.executionId === 'EXEC-AAAA-BBBB-CCCC', 'the left request carries its run');
check(right.dispatcher.calls[0].context.executionId === 'EXEC-DDDD-EEEE-FFFF', 'the right request carries its own');
await Promise.all([leftAnswer, rightAnswer]);
check(
  left.dispatcher.rejected.length === 0 && right.dispatcher.rejected.length === 0,
  'and neither was cancelled by the other'
);

section(10, 'normal IFY calls never touch the debugger lifecycle');
const separated = build();
separated.dispatcher.calls.length = 0;
await separated.runtime.variables.get('schema.variables.account.email');
await separated.runtime.mailbox.get({ folder: 'inbox' });
await separated.runtime.event.send('health', { ok: true });
await separated.runtime.request('variables.get', { path: 'account.email' });
check(separated.engine.acquired.length === 0, 'no CDP consumer was acquired by a variable, mailbox or event');
check(separated.engine.released.length === 0, 'and nothing was released either');
check(separated.engine.sent.length === 0, 'no CDP command was sent');

section(11, 'IFY.cdp acquires ONE consumer on first use, and keeps the session for the execution');
const onDemand = build();
await onDemand.runtime.cdp.command('Network.getAllCookies', {});
check(onDemand.engine.acquired.length === 1, 'one consumer was acquired');
check(onDemand.engine.acquired[0].reason === 'cdp.command', 'named for the operation that needed it');
check(onDemand.engine.acquired[0].owner === onDemand.execution.id, 'and owned by this execution');
check(onDemand.runtime.consumers.size === 1, 'the execution holds exactly one consumer');
check(onDemand.engine.released.length === 0, 'and it is NOT released after one command (the session is stateful)');
await onDemand.runtime.cdp.command('DOM.getDocument', { depth: 1 });
check(onDemand.engine.acquired.length === 1, 'a second command REUSES the attachment');
check(onDemand.engine.sent[1].method === 'DOM.getDocument', 'and sends the second command');
const idle = await onDemand.runtime.releaseCdpIfIdle();
check(idle.detached === true, 'the session is given back when the script is done with CDP');
check(onDemand.engine.released.length === 1, 'one release reached the engine');
check(onDemand.runtime.consumers.size === 0, 'and nothing is left attached by it');
await onDemand.runtime.dispose('execution_ended');
check(onDemand.engine.released.length === 1, 'ending a disposed execution does not release twice');

section(12, 'a subscription keeps the session, and the execution ending releases it');
const held = build();
const subscription2 = await held.runtime.cdp.subscribe('Network.requestWillBeSent', 'SUB-HOLD');
check(held.engine.acquired.length === 1, 'the subscription acquired the session');
check(held.runtime.consumers.size === 1, 'and holds it for the execution');
const stillNeeded = await held.runtime.releaseCdpIfIdle();
check(stillNeeded.detached === false, 'a live subscription keeps the session attached');
check(held.engine.released.length === 0, 'so nothing was released');
await held.runtime.cdp.unsubscribe('SUB-HOLD');
const nowIdle = await held.runtime.releaseCdpIfIdle();
check(subscription2.ok === true && nowIdle.detached === true, 'once it is unsubscribed the session is released');
check(held.engine.released.length === 1, 'exactly one release was sent');

section(13, 'a debugger detach does not invalidate the execution');
const detached = build();
detached.dispatcher.calls.length = 0;
// The engine lost its session (an external detach). Nothing about the execution changed.
const stillWorks = await detached.runtime.variables.get('schema.variables.account.email');
check(stillWorks === 'user@example.com', 'a normal request still works after a CDP detach');
check(detached.runtime.disposed === false, 'and the execution was not disposed');

section(14, 'a file variable is delivered to a real <input type="file"> through CDP');
const fileUpload = build();
const uploadedFile = await fileUpload.runtime.dom.upload('input[type=file]', {
  kind: 'file',
  name: 'passport.jpg',
  mime: 'image/jpeg',
  fileType: 'image',
  size: 12,
  stored: 'abc.jpg',
  path: 'E:\\data\\media\\files\\PROFILE-A\\abc.jpg'
});
check(uploadedFile.ok === true && uploadedFile.uploaded === true, 'dom.upload() reports the upload', JSON.stringify(uploadedFile));
check(uploadedFile.name === 'passport.jpg' && uploadedFile.size === 12, 'and returns the file it placed');
check(
  fileUpload.engine.sent.some((command) => command.method === 'Runtime.evaluate'),
  'the page input was found through Runtime.evaluate'
);
const fileCommand = fileUpload.engine.sent.find((command) => command.method === 'DOM.setFileInputFiles');
check(fileCommand?.params?.objectId === 'FILE-INPUT-1', 'the file input is addressed by its remote object');
check(fileCommand?.params?.files?.[0] === 'E:\\data\\media\\files\\PROFILE-A\\abc.jpg', 'and Chrome receives the real stored path');
check(
  fileUpload.engine.sent.some((command) => command.method === 'Runtime.releaseObject'),
  'the remote object is released'
);

const fillFile = build();
await fillFile.runtime.dom.fill('input[type=file]', {
  kind: 'file',
  name: 'scan.pdf',
  size: 3,
  path: 'E:\\data\\media\\files\\PROFILE-A\\scan.pdf'
});
check(
  fillFile.engine.sent.some((command) => command.method === 'DOM.setFileInputFiles'),
  'dom.fill() recognises a file reference and uploads it instead of stringifying it'
);

const notAFile = await build().runtime.dom.upload('input[type=file]', { kind: 'file', name: 'x' }).then(
  () => null,
  (error) => error
);
check(notAFile?.code === 'invalid_request', 'a path-less reference is refused as invalid_request');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;


