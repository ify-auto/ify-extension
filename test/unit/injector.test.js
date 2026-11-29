/**
 * Unit test: THE INJECTOR — when and where a payload runs, and never twice, with NO DEBUGGER.
 *
 * This is the behaviour that moved OUT of the local server, so it is pinned here: a matching document runs
 * the manifest's scripts in order; a non-matching page runs nothing; a tab no session owns runs nothing; a
 * second signal for the same document runs nothing; a new document runs again; a failing script stops the
 * ones after it. And, first and last: `chrome.debugger` is never attached, never leased and never detached by
 * any of it — the stub below FAILS LOUDLY if the injector so much as asks.
 *
 * The page is a real Bridge + a simulated relay Port; the scripts are really handed to `executeScript`.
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

const state = {
  /** Every debugger call the injector made. It must stay empty for the whole suite. */
  debuggerCalls: [],
  relayInjections: [],
  facadeInjections: [],
  scripts: [],
  /** The document `chrome.scripting` will report on the relay's Port. */
  document: { id: 'DOC-1', url: 'https://morocco.blsinternational.com/visa' },
  urls: { 9: 'https://morocco.blsinternational.com/visa' },
  failScript: null,
  /** A script name whose `executeScript` call waits for the test to release it. */
  slowScript: null,
  /** Releases the slow script (set when it starts). */
  releaseSlow: null,
  /** Every message the worker posted back into the page. */
  posted: [],
  /** The dynamic content scripts registered right now — the `document_start` lane. */
  early: [],
  earlyRegistered: 0,
  earlyRemoved: 0,
  /** The page-world user scripts registered right now — the lane that runs the PAYLOAD at document_start. */
  world: [],
  worldRegistered: 0,
  worldRemoved: 0,
  /** What the page reports when the worker asks whether the payload already ran there. */
  earlyMarker: null
};

/** One fake relay Port, exactly the shape `chrome.runtime.Port` has for a content script. */
let portSeq = 0;
function fakePort({ tabId, frameId, documentId, url }) {
  portSeq += 1;
  const tag = `${documentId}:${portSeq}`;
  const messageListeners = [];
  const disconnectListeners = [];
  const port = {
    tag,
    name: 'ify-bridge',
    sender: { tab: { id: tabId }, frameId, documentId, url, origin: 'https://morocco.blsinternational.com' },
    onMessage: { addListener: (handler) => messageListeners.push(handler) },
    onDisconnect: { addListener: (handler) => disconnectListeners.push(handler) },
    postMessage: (message) => state.posted.push({ tag, tabId, message }),
    disconnect: () => disconnectListeners.forEach((handler) => handler()),
    /** What the page does: post a request into the Port. */
    fromPage: (message) => messageListeners.forEach((handler) => handler(message))
  };
  return port;
}

const Facade = await import('../../runtime/Facade.js');

globalThis.chrome = {
  debugger: {
    attach: async ({ tabId }) => {
      state.debuggerCalls.push({ method: 'attach', tabId });
      throw new Error('the debugger must not be attached during injection');
    },
    detach: async ({ tabId }) => {
      state.debuggerCalls.push({ method: 'detach', tabId });
    },
    onEvent: { addListener: () => {} },
    onDetach: { addListener: () => {} },
    sendCommand: async (target, method) => {
      state.debuggerCalls.push({ method: 'sendCommand', command: method, target });
      return {};
    }
  },
  tabs: {
    get: async (tabId) => ({ id: tabId, url: state.urls[tabId] ?? state.document.url, status: 'complete' }),
    query: async () => [],
    create: async ({ url }) => ({ id: 77, url, status: 'complete' }),
    update: async (tabId, changes) => ({ id: tabId, url: changes.url }),
    remove: async () => {},
    onUpdated: { addListener: () => {}, removeListener: () => {} },
    onRemoved: { addListener: () => {}, removeListener: () => {} },
    onReplaced: { addListener: () => {}, removeListener: () => {} }
  },
  runtime: { onConnect: { addListener: () => {} } },
  webNavigation: {
    onCommitted: { addListener: () => {} },
    onHistoryStateUpdated: { addListener: () => {} },
    onReferenceFragmentUpdated: { addListener: () => {} },
    onCreatedNavigationTarget: { addListener: () => {} }
  },
  scripting: {
    executeScript: async (injection) => {
      const tabId = injection.target.tabId;
      const frameId = Array.isArray(injection.target.frameIds) ? injection.target.frameIds[0] : 0;
      // THE PAGE-WORLD PROBE: the worker asks the page whether the payload already ran there.
      if (typeof injection.func === 'function' && String(injection.func).includes('__ifyEarly')) {
        state.probes = (state.probes ?? 0) + 1;
        return [{ result: state.earlyMarker ?? null }];
      }
      if (Array.isArray(injection.files)) {
        state.relayInjections.push({ tabId, frameId, files: injection.files });
        // THE RELAY CONNECTED: the Port Chrome opens for an injected content script.
        const port = fakePort({
          tabId,
          frameId,
          documentId: state.document.id,
          url: state.urls[tabId] ?? state.document.url
        });
        bridge.bind(port);
        return [{ result: null }];
      }
      if (injection.func === Facade.bootstrap) {
        state.facadeInjections.push({ tabId, frameId, config: injection.args[0] });
        return [{ result: { ok: true, installed: 'new' } }];
      }
      if (injection.func === Facade.run) {
        const job = injection.args[0];
        state.scripts.push({ tabId, frameId, name: job.name, token: job.state.token });
        if (state.failScript && job.name === state.failScript) {
          return [{ result: { ok: false, code: 'script_failed', message: 'the script threw on purpose' } }];
        }
        if (state.slowScript && job.name === state.slowScript) {
          // A PAYLOAD THAT IS STILL WORKING: the call does not resolve until the test releases it, exactly
          // like a run that watches a calendar.
          return new Promise((resolve) => {
            state.releaseSlow = () => resolve([{ result: { ok: true, name: job.name, value: { ok: true, slow: true } } }]);
          });
        }
        return [{ result: { ok: true, name: job.name, value: null } }];
      }
      return [{ result: null }];
    },
    /**
     * THE `document_start` LANE — the real registration API, with Chrome's two rules kept: an id cannot be
     * registered twice, and unregistering an id that is not registered rejects.
     */
    getRegisteredContentScripts: async ({ ids } = {}) =>
      state.early.filter((entry) => !Array.isArray(ids) || ids.includes(entry.id)),
    registerContentScripts: async (scripts) => {
      for (const entry of scripts) {
        if (state.early.some((existing) => existing.id === entry.id)) {
          throw new Error(`duplicate content script id: ${entry.id}`);
        }
        state.early.push(JSON.parse(JSON.stringify(entry)));
        state.earlyRegistered += 1;
      }
    },
    unregisterContentScripts: async ({ ids } = {}) => {
      for (const id of Array.isArray(ids) ? ids : state.early.map((entry) => entry.id)) {
        const index = state.early.findIndex((entry) => entry.id === id);
        if (index === -1) throw new Error(`no content script with id: ${id}`);
        state.early.splice(index, 1);
        state.earlyRemoved += 1;
      }
    }
  },
  /**
   * THE PAGE-WORLD LANE — `chrome.userScripts`, with Chrome's rules kept: an id cannot be registered twice,
   * and unregister takes a filter.
   */
  userScripts: {
    getScripts: async () => state.world.map((entry) => JSON.parse(JSON.stringify(entry))),
    register: async (scripts) => {
      for (const entry of scripts) {
        if (state.world.some((existing) => existing.id === entry.id)) {
          throw new Error(`duplicate user script id: ${entry.id}`);
        }
        state.world.push(JSON.parse(JSON.stringify(entry)));
        state.worldRegistered += 1;
      }
    },
    unregister: async ({ ids } = {}) => {
      const drop = Array.isArray(ids) ? ids : state.world.map((entry) => entry.id);
      const keep = state.world.filter((entry) => !drop.includes(entry.id));
      state.world.length = 0;
      state.world.push(...keep);
      state.worldRemoved += 1;
    }
  }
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
const { Page } = await import('../../browser/Page.js');
const { Bridge } = await import('../../bridge/Bridge.js');
const { Frame } = await import('../../bridge/Frame.js');
const { Injector } = await import('../../inject/Injector.js');
const { Config } = await import('../../core/Config.js');
const { Store } = await import('../../payload/Store.js');
const { Sync, sha256 } = await import('../../payload/Sync.js');

const config = new Config({ chrome: globalThis.chrome });
const store = new Store({ config });
const sync = new Sync({ store });

const sources = {
  diagnose:
    '/*SCRIPT:diagnose*/ await IFY.variables.get("account.email"); await IFY.variables.get("account.password"); void 0;',
  submit: '/*SCRIPT:submit*/ void 0;'
};

const manifest = {
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: {
    variables: { account: { email: { type: 'string' }, password: { type: 'string' } } },
    events: [{ type: 'health' }]
  },
  pages: [{ id: 'BLS-MAR', match: ['blsinternational.com'], script: ['diagnose', 'submit'] }]
};

const hashes = {};
for (const [name, source] of Object.entries(sources)) hashes[name] = await sha256(source);
const applied = await sync.apply({ payloadId: 'blsify', version: '1.5.1', manifest, scripts: sources, hashes });
if (applied.ok !== true) throw new Error(`the test package could not be stored: ${applied.message}`);

const engine = new Engine({ chrome: globalThis.chrome });
const targets = new Targets({ engine });
const domains = new Domains({ engine });
const bridge = new Bridge({ chrome: globalThis.chrome });
const tabs = new Tabs({ chrome: globalThis.chrome });
const page = new Page({ engine, targets, tabs });
const frame = new Frame({ bridge, page, engine });
const registry = new Registry();
const statuses = [];
const dispatcher = {
  status: (name, details) => statuses.push({ name, details }),
  notify: () => ({ ok: true }),
  async request(use, input) {
    // The local server's resolver, for the two paths a payload reads.
    if (use === 'variables.get') {
      return { ok: true, value: input.path.endsWith('password') ? 'secret-password' : 'user@example.com' };
    }
    if (use === 'mailbox.get') return { ok: true, emails: [{ id: 'm1' }] };
    return { ok: true };
  },
  reject: () => 0
};

const injector = new Injector({
  sync,
  registry,
  engine,
  targets,
  domains,
  tabs,
  page,
  frame,
  bridge,
  proxy: { apply: async () => ({ ok: true }), clear: async () => ({ ok: true }) },
  dispatcher
});

bridge.handle({
  onMessage: (session, message) =>
    injector.handle({
      id: message.id,
      use: message.use,
      payload: message.payload,
      executionId: message.executionId ?? null,
      token: message.token ?? null,
      sessionId: message.sessionId ?? null,
      documentId: session.documentId ?? null,
      tabId: session.tabId,
      frameId: session.frameId,
      session
    }),
  onDisconnect: () => {}
});

registry.bind({ sessionId: 'SESSION-1', executionId: 'EXEC-AAAA-BBBB-CCCC', agreement: ['health'] });
registry.claim(9, 'SESSION-1');

/** A page request, exactly as the facade posts one. */
const pageRequest = (port, { id, use, payload, token, executionId = 'EXEC-AAAA-BBBB-CCCC' }) =>
  port.fromPage({
    kind: 'request',
    id,
    use,
    payload,
    executionId,
    token: token ?? null,
    sessionId: 'SESSION-1'
  });

/** The answer the worker posted for one request id. */
const answerFor = (id) =>
  state.posted.filter((entry) => entry.message.id === id).map((entry) => entry.message)[0] ?? null;

/** The posted entry (with the port it was written to) for one request id. */
const postedFor = (id) => state.posted.filter((entry) => entry.message.id === id)[0] ?? null;


section(1, 'a tab no session owns runs nothing');
const unclaimed = await injector.run({ tabId: 55, frameId: 0, url: state.document.url });
check(unclaimed.ok === false && unclaimed.error === 'unauthorized' && unclaimed.ignored === true, 'the tab is refused as unowned');
check(state.relayInjections.length === 0, 'no relay was injected');
check(state.debuggerCalls.length === 0, 'and the debugger was never touched');

section(2, 'a page the manifest does not declare runs nothing');
const idle = await injector.run({ tabId: 9, frameId: 0, url: 'https://example.com/other' });
check(idle.ok === false && idle.error === 'page_not_found' && idle.ignored === true, 'the navigation is ignored');
check(state.relayInjections.length === 0, 'again without injecting anything');
check(state.debuggerCalls.length === 0, 'and without touching the debugger');
check(state.scripts.length === 0, 'and without running a script');

section(3, 'a matching document runs the manifest scripts, in order, with no debugger');
statuses.length = 0;
const injected = await injector.run({ tabId: 9, frameId: 0, url: state.document.url, transition: 'committed' });
check(injected.ok === true, 'the injection succeeded', JSON.stringify(injected).slice(0, 200));
check(injected.pageId === 'BLS-MAR', 'for the matched page');
check(injected.mode === 'bridge', 'through the page bridge');
check(injected.scripts.join(',') === 'diagnose,submit', 'both scripts ran, in the declared order');
check(state.relayInjections.length === 1, 'the relay was injected once');
check(state.relayInjections[0].files[0] === 'bridge/Relay.js', 'and it is the relay file');
check(state.facadeInjections.length === 1, 'the facade was installed once');
check(
  state.facadeInjections[0].config.bridge === true && state.facadeInjections[0].config.resolve === '__ifyResolve',
  'with the bridge transport configured'
);
check(state.scripts[0].name === 'diagnose' && state.scripts[1].name === 'submit', 'and each script ran once');
check(state.scripts.every((script) => typeof script.token === 'string'), 'each with its own execution token');
check(state.debuggerCalls.length === 0, 'NO debugger call was made: injection needs none');
check(engine.attached(9) === false, 'and the tab is not attached');
check(statuses.some((entry) => entry.name === 'injection.completed'), 'the outcome is reported as a status');

section(4, 'the same document is never injected twice');
const again = await injector.run({ tabId: 9, frameId: 0, url: state.document.url, transition: 'complete' });
check(again.ok === true && again.duplicate === true, 'the second signal is a duplicate');
check(state.scripts.length === 2, 'and no script ran again');
check(state.debuggerCalls.length === 0, 'and still no debugger call');

section(5, 'a new document runs again, and the old document’s executions end');
state.document = { id: 'DOC-2', url: 'https://morocco.blsinternational.com/account/step2' };
state.urls[9] = state.document.url;
const second = await injector.run({ tabId: 9, frameId: 0, url: state.document.url, transition: 'committed' });
check(second.ok === true && second.documentId === 'DOC-2', 'the new document is injected');
check(state.scripts.length === 4, 'and the payload ran again');
check(injector.state().executions.length === 2, 'only the NEW document’s executions remain registered');
check(
  [...injector.runtimes.values()].every((entry) => entry.execution.documentId === 'DOC-2'),
  'every live execution belongs to the new document'
);

section(6, 'a failing script stops the ones after it');
state.document = { id: 'DOC-3', url: 'https://morocco.blsinternational.com/visa/step3' };
state.urls[9] = state.document.url;
state.failScript = 'diagnose';
const before = state.scripts.length;
const failed = await injector.run({ tabId: 9, frameId: 0, url: state.document.url, transition: 'committed' });
check(failed.ok === false && failed.error === 'script_failed', 'the injection reports the failure');
check(failed.executed[0]?.name === 'diagnose' && failed.executed[0]?.ok === false, 'and names the failing script');
check(state.scripts.length === before + 1, 'the script after it did not run');
check(statuses.some((entry) => entry.name === 'injection.failed'), 'a failed injection is a status, not silence');
state.failScript = null;

/** The Port of the last relay that connected (one per injected document). */
const lastPort = () => {
  const sessions = [...bridge.sessions.values()];
  return sessions.length === 0 ? null : sessions[sessions.length - 1].port;
};

section(7, 'sequential requests from ONE execution are all served (the execution_stale regression)');
state.document = { id: 'DOC-4', url: 'https://morocco.blsinternational.com/visa/step4' };
state.urls[9] = state.document.url;
const fourth = await injector.run({ tabId: 9, frameId: 0, url: state.document.url, transition: 'committed' });
check(fourth.ok === true, 'the document was injected');
const port = lastPort();
const token = state.scripts[state.scripts.length - 2].token;
check(typeof token === 'string', 'the script has an execution token', String(token));
pageRequest(port, { id: 'REQ-A', use: 'variables.get', payload: { path: 'account.email' }, token });
pageRequest(port, { id: 'REQ-B', use: 'variables.get', payload: { path: 'account.password' }, token });
pageRequest(port, { id: 'REQ-C', use: 'mailbox.get', payload: { folder: 'inbox' }, token });
await new Promise((resolve) => setTimeout(resolve, 30));
const first = answerFor('REQ-A');
const secondAnswer = answerFor('REQ-B');
const third = answerFor('REQ-C');
check(first?.result?.ok === true && first.result.data === 'user@example.com', 'the email was resolved');
check(
  secondAnswer?.result?.ok === true && secondAnswer.result.data === 'secret-password',
  'and the NEXT request was resolved too — no false execution_stale',
  JSON.stringify(secondAnswer?.result ?? null).slice(0, 160)
);
check(third?.result?.ok === true, 'and the mailbox request after it');
check(state.debuggerCalls.length === 0, 'without one debugger call for any of them');

section(8, 'a request from a DIFFERENT document is refused, and the page is told');
const foreign = fakePort({
  tabId: 9,
  frameId: 0,
  documentId: 'DOC-STALE',
  url: 'https://morocco.blsinternational.com/visa/step3'
});
bridge.bind(foreign);
pageRequest(foreign, { id: 'REQ-STALE', use: 'variables.get', payload: { path: 'account.email' }, token });
await new Promise((resolve) => setTimeout(resolve, 20));
const stale = answerFor('REQ-STALE');
check(stale?.result?.ok === false && stale.result.code === 'execution_stale', 'the refusal is execution_stale');
check(postedFor('REQ-STALE')?.tag === foreign.tag, 'and it was delivered over the bridge it arrived on');
check(postedFor('REQ-A')?.tag === port.tag, 'while the live document’s answer went to ITS own bridge');
check(injector.find({ documentId: 'DOC-STALE' }) === null, 'a foreign document resolves to no runtime');
check(injector.find({ documentId: 'DOC-4', token }) !== null, 'while the live document still resolves');

section(9, 'ending a session ends only its own runtimes');
const otherEntry = {
  execution: {
    id: 'RUN-OTHER',
    sessionId: 'SESSION-2',
    tabId: 21,
    frameId: '0',
    documentId: 'DOC-OTHER',
    ended: false,
    dispose: () => {},
    release: () => 0,
    subscriptions: new Map(),
    domains: new Map()
  },
  runtime: { dispose: async () => ({ ok: true }) }
};
injector.runtimes.set('RUN-OTHER', otherEntry);
const revoked = await injector.revoke('SESSION-1');
check(revoked.ok === true && revoked.ended >= 2, 'the revoke reported what it ended', String(revoked.ended));
check(injector.runtimes.has('RUN-OTHER') === true, 'the other session’s runtime is untouched');
check(registry.session('SESSION-1')?.started === true, 'and the session record is the unbind step’s business, not revoke’s');

section(10, 'forgetting a tab ends everything it held, and closes the bridge');
await injector.forget(9);
check(registry.owner(9) === null, 'the session claim is dropped');
check(injector.state().executions.length === 1, 'only the untouched other-tab runtime remains');
check(injector.state().executions[0] === 'RUN-OTHER', 'and it is the other session’s');
check(bridge.sessionsOf(9).length === 0, 'and no page bridge is left for the tab');
check(state.debuggerCalls.filter((call) => call.method === 'attach').length === 0, 'NO attach ever happened');
check(state.debuggerCalls.filter((call) => call.method === 'detach').length === 0, 'and no detach was needed');

section(11, 'a payload that is still running does not hold the start answer');
// A FRESH document on its own tab, and a script that only settles when this test says so.
state.document = { id: 'DOC-SLOW', url: 'https://morocco.blsinternational.com/visa' };
state.urls[12] = state.document.url;
registry.claim(12, 'SESSION-1');
state.slowScript = 'diagnose';

const startedAt = Date.now();
const longRun = await injector.run({ tabId: 12, frameId: 0, url: state.document.url });
const elapsed = Date.now() - startedAt;

check(longRun.ok === true, 'the injection answers while the script is still working', JSON.stringify(longRun).slice(0, 200));
check(elapsed < 3000, 'and it answers inside the grace, not after the run', `${elapsed} ms`);
check(longRun.scripts.join(',') === 'diagnose,submit', 'every declared script was STARTED, in order');
check(
  longRun.executed?.find((entry) => entry.name === 'diagnose')?.started === true,
  'the running one is reported as started, not as a value',
  JSON.stringify(longRun.executed)
);
check(
  longRun.executed?.find((entry) => entry.name === 'submit')?.ok === true,
  'and the script after it still ran and settled'
);
check(injector.state().executions.length >= 1, 'the running execution stays registered');
check(state.debuggerCalls.length === 0, 'still without a debugger call');

// THE RUN SETTLES LATER, AND ITS OUTCOME IS STILL REPORTED.
state.releaseSlow?.();
await new Promise((resolve) => setTimeout(resolve, 20));
check(
  statuses.some((entry) => entry.name === 'script.completed'),
  'the finished run is reported as a status when it settles'
);
state.slowScript = null;
await injector.forget(12);

section(12, 'the document_start lane is registered for the payload’s origins, and only as an optimisation');
const { matchPatterns, EARLY_ID } = await import('../../inject/Early.js');
check(
  matchPatterns(['blsinternational.com']).join(',') === '*://blsinternational.com/*,*://*.blsinternational.com/*',
  'a bare host becomes a host pattern and its wildcard',
  matchPatterns(['blsinternational.com']).join(',')
);
check(
  matchPatterns(['morocco.blsinternational.com/visa'])[0] === '*://morocco.blsinternational.com/visa*',
  'a host with a path keeps the path'
);
check(
  matchPatterns(['https://example.com/app?x=1'])[0] === 'https://example.com/app*',
  'a full url keeps its scheme and drops the query'
);
check(matchPatterns(['visa/apply']).length === 0, 'a bare path is left to the observer lane');
check(matchPatterns(['not a host']).length === 0, 'and so is a match string that is not a host at all');

const armed = await injector.arm();
check(armed.ok === true, 'the lane was armed', JSON.stringify(armed).slice(0, 200));
check(state.early.length === 1 && state.early[0].id === EARLY_ID, 'exactly one content script is registered');
check(state.early[0]?.runAt === 'document_start', 'at document_start');
check(state.early[0]?.world === 'ISOLATED', 'in the ISOLATED world (the relay, never the page world)');
check(state.early[0]?.js?.[0] === 'bridge/Relay.js', 'the file is the relay');
check(state.early[0]?.allFrames === true, 'in every frame');
check(state.early[0]?.matches?.includes('*://blsinternational.com/*'), 'for the payload’s host');
check(state.early[0]?.matches?.includes('*://*.blsinternational.com/*'), 'and its subdomains');
check(state.debuggerCalls.length === 0, 'and no debugger call was made to register it');

const rearmed = await injector.arm();
check(rearmed.ok === true && rearmed.reused === true, 'arming again reuses the registration');
check(state.earlyRegistered === 1, 'so Chrome was asked once, not twice');

check(armed.world?.ok === true, 'the PAGE-WORLD lane was armed too', JSON.stringify(armed.world));
check(state.world.length === 1, 'one user script per manifest page', JSON.stringify(state.world.map((entry) => entry.id)));
const worldLane = state.world[0] ?? null;
check(worldLane?.runAt === 'document_start', 'at document_start', String(worldLane?.runAt));
check(worldLane?.world === 'MAIN', 'in the MAIN world — the payload’s own code, not a relay', String(worldLane?.world));
check(worldLane?.allFrames === true, 'in every frame');
check(
  Array.isArray(worldLane?.matches) && worldLane.matches.join(',') === (state.early[0]?.matches ?? []).join(','),
  'for the same origins as the relay',
  JSON.stringify(worldLane?.matches)
);
check(
  String(worldLane?.js?.[0]?.code ?? '').includes('BLS-MAR'),
  'and its code names THIS manifest page',
  String(worldLane?.js?.[0]?.code ?? '').slice(0, 120)
);
check(
  String(worldLane?.js?.[0]?.code ?? '').includes('/*SCRIPT:diagnose*/'),
  'carrying the DELIVERED script source',
  String(worldLane?.js?.[0]?.code ?? '').slice(-160)
);
check(
  String(worldLane?.js?.[0]?.code ?? '').includes('window.__ifyEarly'),
  'and the marker the worker adopts the document from'
);

section(13, 'a relay that arrives at document_start injects the document without a second relay');
state.document = { id: 'DOC-EARLY', url: 'https://morocco.blsinternational.com/visa/early' };
state.urls[15] = state.document.url;
registry.claim(15, 'SESSION-1');
const earlyPort = fakePort({ tabId: 15, frameId: 0, documentId: state.document.id, url: state.document.url });
const earlySession = bridge.bind(earlyPort);
const relaysBefore = state.relayInjections.length;
const scriptsBefore = state.scripts.length;
statuses.length = 0;

const arrival = await injector.arrived({
  session: earlySession,
  url: state.document.url,
  readyState: 'loading'
});
check(arrival.ok === true, 'the arrival injected the document', JSON.stringify(arrival).slice(0, 200));
check(arrival.documentId === 'DOC-EARLY', 'in the document the relay reported');
check(arrival.readyState === 'loading', 'and reports that the document was still parsing');
check(state.relayInjections.length === relaysBefore, 'NO second relay was injected: the Port was already there');
check(state.scripts.length === scriptsBefore + 2, 'and both scripts ran');
check(
  state.facadeInjections.at(-1)?.config?.context?.documentId === 'DOC-EARLY',
  'the facade was bound to that document'
);
const completed = statuses.find((entry) => entry.name === 'injection.completed');
check(completed?.details?.transition === 'document_start', 'the status names the lane that triggered it');
check(completed?.details?.readyState === 'loading', 'and carries the evidence it ran during parsing');
check(state.debuggerCalls.length === 0, 'and still no debugger call');

const reconnected = await injector.arrived({
  session: earlySession,
  url: state.document.url,
  readyState: 'complete'
});
check(reconnected.ok === true && reconnected.duplicate === true, 'a RECONNECTED relay does not re-inject the document');
check(state.scripts.length === scriptsBefore + 2, 'and nothing ran again');

section(14, 'a document the page-world lane already ran is ADOPTED, never run twice');
state.document = { id: 'DOC-WORLD', url: 'https://morocco.blsinternational.com/visa/world' };
state.urls[16] = state.document.url;
registry.claim(16, 'SESSION-1');
const worldPort = fakePort({ tabId: 16, frameId: 0, documentId: state.document.id, url: state.document.url });
const worldSession = bridge.bind(worldPort);
state.earlyMarker = {
  pageId: 'BLS-MAR',
  at: 4.2,
  readyState: 'loading',
  done: true,
  error: null,
  scripts: [
    { name: 'diagnose', ok: true, code: null, at: 5 },
    { name: 'submit', ok: true, code: null, at: 6 }
  ]
};
const scriptsBeforeWorld = state.scripts.length;
const facadeBeforeWorld = state.facadeInjections.length;
statuses.length = 0;

const adopted = await injector.arrived({ session: worldSession, url: state.document.url, readyState: 'loading' });
state.earlyMarker = null;

check(adopted.ok === true, 'the document is reported as served', JSON.stringify(adopted).slice(0, 240));
check(adopted.early?.lane === 'userScripts', 'and the lane that served it is named', JSON.stringify(adopted.early));
check(state.scripts.length === scriptsBeforeWorld, 'NO script was run a second time');
check(
  state.facadeInjections.length === facadeBeforeWorld + 1,
  'while the facade IS bound to this document (which releases the queued calls)'
);
check(
  state.facadeInjections.at(-1)?.config?.token === adopted.executions?.[0],
  'with the document’s first execution as its token',
  JSON.stringify({ token: state.facadeInjections.at(-1)?.config?.token, executions: adopted.executions })
);
check(adopted.executions?.length === 2, 'one execution per declared script', JSON.stringify(adopted.executions));
const completedWorld = statuses.find((entry) => entry.name === 'injection.completed');
check(
  completedWorld?.details?.early?.lane === 'userScripts',
  'and the status names the lane, with the page’s own clock',
  JSON.stringify(completedWorld?.details?.early ?? null)
);
check(state.debuggerCalls.length === 0, 'still without one debugger call');

section(15, 'the lane goes away with the payload');
await injector.forget(15);
await injector.forget(16);
const disarmed = await injector.disarm();
check(disarmed.ok === true && disarmed.removed === true, 'the registrations were removed');
check(state.early.length === 0, 'and no relay content script is left registered');
check(state.world.length === 0, 'and no page-world user script either');
check(injector.state().early.state === 'idle', 'the relay lane says it is idle');
check(injector.state().early.world.state === 'idle', 'and so does the page-world lane');
check(state.debuggerCalls.length === 0, 'with no debugger call in the whole suite');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;

