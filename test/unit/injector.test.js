/**
 * Unit test: THE INJECTOR — when and where a payload runs, and never twice.
 *
 * This is the behaviour that moved OUT of the local server, so it is pinned here: a matching document runs
 * the manifest's scripts in order; a non-matching page runs nothing; a tab no session owns runs nothing; a
 * second observer signal for the same document runs nothing; a new document runs again; a failing script
 * stops the ones after it; and a finished execution leaves no debugger session behind.
 *
 * Run with: node test/unit/injector.test.js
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
const state = {
  attached: new Set(),
  commands: [],
  contexts: 0,
  loaderId: 'LOADER-1',
  url: 'https://morocco.blsinternational.com/visa',
  failScript: null
};

globalThis.chrome = {
  debugger: {
    attach: async ({ tabId }) => state.attached.add(tabId),
    detach: async ({ tabId }) => state.attached.delete(tabId),
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
    sendCommand: async () => ({})
  },
  tabs: {
    get: async (tabId) => ({ id: tabId, url: state.url, status: 'complete' }),
    query: async () => [],
    create: async ({ url }) => ({ id: 77, url, status: 'complete' }),
    update: async (tabId, changes) => ({ id: tabId, url: changes.url }),
    remove: async () => {},
    onUpdated: { addListener: () => {}, removeListener: () => {} }
  },
  scripting: { executeScript: async () => [{ result: { ok: true } }] }
};

// A storage area for the payload package.
const memory = new Map();
globalThis.chrome.storage = {
  local: {
    get: async (key) => ({ [key]: memory.get(key) }),
    set: async (values) => Object.entries(values).forEach(([key, value]) => memory.set(key, value)),
    remove: async (key) => memory.delete(key)
  },
  session: { get: async () => ({}), set: async () => {}, remove: async () => {} }
};

const { Engine } = await import('../../cdp/Engine.js');
const { Targets } = await import('../../cdp/Targets.js');
const { Domains } = await import('../../cdp/Domains.js');
const { Registry } = await import('../../core/Registry.js');
const { Tabs } = await import('../../browser/Tabs.js');
const { Injector } = await import('../../inject/Injector.js');
const { Config } = await import('../../core/Config.js');
const { Store } = await import('../../payload/Store.js');
const { Sync, sha256 } = await import('../../payload/Sync.js');

const config = new Config({ chrome: globalThis.chrome });
const store = new Store({ config });
const sync = new Sync({ store });

const sources = {
  diagnose: '/*SCRIPT:diagnose*/ IFY.event.send("health", { ok: true });',
  submit: '/*SCRIPT:submit*/ void 0;'
};

const manifest = {
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: { events: [{ type: 'health' }] },
  pages: [{ id: 'BLS-MAR', match: ['blsinternational.com'], script: ['diagnose', 'submit'] }]
};

const hashes = {};
for (const [name, source] of Object.entries(sources)) hashes[name] = await sha256(source);
const applied = await sync.apply({ payloadId: 'blsify', version: '1.5.1', manifest, scripts: sources, hashes });
if (applied.ok !== true) throw new Error(`the test package could not be stored: ${applied.message}`);

const engine = new Engine({ chrome: globalThis.chrome });
const targets = new Targets({ engine });
const domains = new Domains({ engine });

engine.send = async (tabId, method, params, sessionId) => {
  state.commands.push({ tabId, method, params, sessionId });
  if (method === 'Runtime.evaluate' && params?.expression === 'document.readyState') {
    return { result: { value: 'complete' } };
  }
  if (method === 'Page.getFrameTree') {
    return {
      frameTree: { frame: { id: '0', url: state.url, loaderId: state.loaderId, parentId: undefined }, childFrames: [] }
    };
  }
  if (method === 'Runtime.enable') {
    state.contexts += 1;
    // Chrome reports the existing contexts when a domain is enabled.
    targets.handle({
      tabId,
      method: 'Runtime.executionContextCreated',
      params: {
        context: { id: 100 + state.contexts, origin: 'https://morocco.blsinternational.com', auxData: { frameId: '0', isDefault: true } }
      }
    });
    return {};
  }
  if (method === 'Runtime.addBinding') return {};
  if (method === 'Runtime.evaluate') {
    const expression = String(params?.expression ?? '');
    if (expression.includes('__ifyFacadeInstalled')) return { result: { value: { ok: true, installed: 'new' } } };
    if (state.failScript && expression.includes(`SCRIPT:${state.failScript}`)) {
      return { result: { value: { ok: false, code: 'script_failed', message: 'the script threw' } } };
    }
    return { result: { value: { ok: true, value: null } } };
  }
  return {};
};

const registry = new Registry();
const tabs = new Tabs({ chrome: globalThis.chrome });
const statuses = [];
const dispatcher = { status: (name, details) => statuses.push({ name, details }), notify: () => ({ ok: true }) };

const injector = new Injector({
  sync,
  registry,
  engine,
  targets,
  domains,
  tabs,
  page: {
    query: async () => [],
    text: async () => null,
    click: async () => ({}),
    fill: async () => ({}),
    wait: async () => ({})
  },
  proxy: { apply: async () => ({ ok: true }), clear: async () => ({ ok: true }) },
  dispatcher
});

registry.bind({ sessionId: 'SESSION-1', executionId: 'EXEC-AAAA-BBBB-CCCC', agreement: ['health'] });
registry.claim(9, 'SESSION-1');

const runs = (source) =>
  state.commands.filter(
    (entry) => entry.method === 'Runtime.evaluate' && String(entry.params?.expression).includes(`SCRIPT:${source}`)
  );

section(1, 'a tab no session owns runs nothing');
const unclaimed = await injector.run({ tabId: 55, frameId: 0, url: state.url });
check(unclaimed.ok === false && unclaimed.error === 'unauthorized' && unclaimed.ignored === true, 'the tab is refused as unowned');
check(state.attached.size === 0, 'and no debugger session was taken');

section(2, 'a page the manifest does not declare runs nothing');
const idle = await injector.run({ tabId: 9, frameId: 0, url: 'https://example.com/other' });
check(idle.ok === false && idle.error === 'page_not_found' && idle.ignored === true, 'the navigation is ignored');
check(state.attached.size === 0, 'again without touching the debugger');
check(runs('diagnose').length === 0, 'and without evaluating a script');

section(3, 'a matching document runs the manifest scripts, in order');
statuses.length = 0;
const injected = await injector.run({ tabId: 9, frameId: 0, url: state.url, transition: 'committed' });
check(injected.ok === true, 'the injection succeeded');
check(injected.pageId === 'BLS-MAR', 'for the matched page');
check(injected.scripts.join(',') === 'diagnose,submit', 'both scripts ran, in the declared order');
check(runs('diagnose').length === 1 && runs('submit').length === 1, 'each exactly once');
const order = state.commands
  .filter((entry) => entry.method === 'Runtime.evaluate' && entry.params?.expression !== 'document.readyState')
  .map((entry) => (String(entry.params.expression).includes('__ifyFacadeInstalled') ? 'facade' : 'script'));
check(order[0] === 'facade', 'the facade is installed before any script');
check(order.filter((entry) => entry === 'facade').length === 1, 'and installed once');
check(
  state.commands.some((entry) => entry.method === 'Runtime.addBinding' && entry.params?.name === '__ifyCall'),
  'the CDP binding is installed'
);
check(
  state.commands.some((entry) => entry.method === 'Runtime.enable'),
  'Runtime was enabled for the lease'
);
check(statuses.some((entry) => entry.name === 'injection.completed'), 'the outcome is reported as a status');
const completion = statuses.find((entry) => entry.name === 'injection.completed');
check(completion.details.payload === 'blsify@1.5.1', 'the status names the payload version');
check(completion.details.scripts.join(',') === 'diagnose,submit', 'and the scripts that ran');

section(4, 'the same document is never injected twice');
const again = await injector.run({ tabId: 9, frameId: 0, url: state.url, transition: 'complete' });
check(again.ok === true && again.duplicate === true, 'the second signal is a duplicate');
check(runs('diagnose').length === 1, 'and no script ran again');

section(5, 'a finished execution leaves no debugger session behind');
check(state.attached.has(9) === false, 'the tab is detached after the last lease');
check(domains.active(9, 'Runtime') === false, 'and the Runtime domain is disabled');
check(injector.state().executions.length === 0, 'no execution is still live');



section(6, 'a new document runs again');
state.loaderId = 'LOADER-2';
state.url = 'https://morocco.blsinternational.com/account/step2';
targets.handle({
  tabId: 9,
  method: 'Page.frameNavigated',
  params: { frame: { id: '0', url: state.url, loaderId: state.loaderId } }
});
const second = await injector.run({ tabId: 9, frameId: 0, url: state.url, transition: 'committed' });
check(second.ok === true && second.documentId === 'LOADER-2', 'the new loader id is a new document');
check(runs('diagnose').length === 2, 'and the payload ran again');

section(7, 'a failing script stops the ones after it');
state.loaderId = 'LOADER-3';
state.url = 'https://morocco.blsinternational.com/visa/step3';
state.failScript = 'diagnose';
const before = runs('submit').length;
const failed = await injector.run({ tabId: 9, frameId: 0, url: state.url, transition: 'committed' });
check(failed.ok === false && failed.error === 'script_failed', 'the injection reports the failure');
check(failed.executed[0]?.name === 'diagnose' && failed.executed[0]?.ok === false, 'and names the failing script');
check(runs('submit').length === before, 'the script after it did not run');
check(statuses.some((entry) => entry.name === 'injection.failed'), 'a failed injection is a status, not silence');
state.failScript = null;

section(8, 'a stale context answers nothing');
state.loaderId = 'LOADER-4';
state.url = 'https://morocco.blsinternational.com/visa/step4';
await injector.run({ tabId: 9, frameId: 0, url: state.url, transition: 'committed' });
const staleOutcome = await injector.handle({
  id: 'REQ-1',
  executionId: 'EXEC-AAAA-BBBB-CCCC',
  contextId: 999,
  sessionId: 'SESSION-1',
  use: 'variables.get',
  payload: { path: 'x' }
});
check(staleOutcome.ok === false && staleOutcome.code === 'execution_stale', 'a context that does not match is refused');
check(injector.find({ contextId: 999 }) === null, 'and resolves to no runtime at all');

section(9, 'a subscription keeps the target attached, and the last one releases it');
state.loaderId = 'LOADER-5';
state.url = 'https://morocco.blsinternational.com/visa/step5';
await injector.run({ tabId: 9, frameId: 0, url: state.url, transition: 'committed' });
const keeper = {
  execution: {
    id: 'RUN-KEEP',
    tabId: 9,
    ended: false,
    subscriptions: new Map([['Network.requestWillBeSent', () => {}]])
  },
  runtime: { dispose: async () => ({ ok: true }) }
};
injector.runtimes.set('RUN-KEEP', keeper);
// A live subscription implies a lease of its own; take it the way a subscription would.
await engine.lease(9, { reason: 'subscription' });
const held = await injector.settle(9);
check(held.held === true, 'a live subscription holds the lease');
check(state.attached.has(9) === true, 'so the debugger stays attached');
keeper.execution.subscriptions.clear();
await engine.release(9, { reason: 'subscription' });
const released = await injector.settle(9);
check(released.held === false && state.attached.has(9) === false, 'and releasing the last one detaches');
injector.runtimes.delete('RUN-KEEP');

section(10, 'forgetting a tab ends everything it held');
state.loaderId = 'LOADER-6';
state.url = 'https://morocco.blsinternational.com/visa/step6';
await injector.run({ tabId: 9, frameId: 0, url: state.url, transition: 'committed' });
await injector.forget(9);
check(registry.owner(9) === null, 'the session claim is dropped');
check(injector.state().executions.length === 0, 'no execution remains');
check(state.attached.has(9) === false, 'and the debugger is detached');

section(11, 'stopping one session ends only its own runtimes');
const otherRuntime = {
  execution: {
    id: 'RUN-OTHER',
    sessionId: 'SESSION-2',
    tabId: 21,
    ended: false,
    subscriptions: new Map([['Log.entryAdded', () => {}]])
  },
  runtime: { dispose: async () => ({ ok: true }) }
};
injector.runtimes.set('RUN-OTHER', otherRuntime);
const revoked = await injector.revoke('SESSION-1');
check(revoked.ok === true, 'the revoke reported');
check(injector.runtimes.has('RUN-OTHER') === true, 'the other session’s runtime is untouched');
check(registry.session('SESSION-1')?.started === true, 'and the session record is the unbind step’s business, not revoke’s');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;


