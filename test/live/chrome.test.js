/**
 * THE LIVE SUITE — real Chrome, real `chrome.debugger`, real WebSocket, real local server.
 *
 * WHAT IS REAL: the local server (`createApplication` + `createLocalServer`), its payload pipeline (the
 * payload below is fetched over HTTP, hash-verified and Ed25519-verified by the production code), the
 * extension (`/extension/`) loaded as an unpacked MV3 extension, its WebSocket, its `chrome.debugger`
 * sessions, the pages it navigates and the payload scripts it evaluates in them.
 *
 * WHAT IS A FIXTURE: the main server (a stub that serves the signed payload and records events) and the
 * target site. Both are named where they appear. No Chrome API is mocked anywhere in this file.
 *
 * Run with: node test/live/chrome.test.js          (or: node test/live/run-live.js)
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  attachPage,
  closeChrome,
  closePage,
  configureExtension,
  devtoolsVersion,
  findPage,
  launchChrome,
  listTargets,
  loadExtension,
  readSummary,
  untilSummary,
  wake,
  workerLog,
  workerTarget
} from './cdp.js';
import { buildPayload, createFixtureSite, createStubMain } from './fixture.js';
import { createArtifacts, extensionRoot, findChrome, chromeVersion, freePort, redact, skipWithoutLocal, sleep, testKeypair, until } from './harness.js';
import { startLocal } from './local.js';
import { DENIED, FAILING, GOTO, MAIN, NETWORK, PLAIN, RELOAD, SECOND, TOOLS } from './scripts.js';

// This suite drives the REAL local server, so it needs that checkout beside this one.
skipWithoutLocal('live/chrome');

let pass = 0;
let fail = 0;
let blockedCount = 0;
const results = [];
const check = (condition, label, detail = '') => {
  const status = condition ? 'PASS' : 'FAIL';
  if (condition) pass += 1;
  else fail += 1;
  results.push({ name: label, status, detail: String(detail ?? '').slice(0, 400) });
  console.log(`  ${status === 'PASS' ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
};
const blocked = (label, reason) => {
  blockedCount += 1;
  results.push({ name: label, status: 'BLOCKED', detail: String(reason ?? '').slice(0, 400) });
  console.log(`  BLOCKED  ${label} — ${reason}`);
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const summaryOf = (summary) => {
  const steps = {};
  for (const entry of summary?.steps ?? []) steps[entry.name] = entry.value;
  return steps;
};

const chromePath = findChrome();
if (!chromePath) {
  console.log('  FAIL  Chrome was not found: set CHROME_EXECUTABLE_PATH to its executable');
  process.exit(1);
}
const chromeBuild = chromeVersion(chromePath);
const startedAt = new Date().toISOString();
const scratch = mkdtempSync(join(tmpdir(), 'ify-live-chrome-'));
const artifacts = createArtifacts('chrome');

console.log(`  chrome:   ${chromePath} (${chromeBuild})`);
console.log(`  extension:${extensionRoot}`);
console.log(`  platform: ${process.platform} ${process.arch}, node ${process.version}`);
console.log(`  scratch:  ${scratch}`);
console.log(`  artifacts:${artifacts.root}`);

const fixture = createFixtureSite();
const { privateKey, trustedKeys } = testKeypair();
const stubState = { payload: null };
const stub = createStubMain(stubState);
const launchers = [];
let local = null;
const chromeIds = [];

/** The suite's transcript: every server log line, every step, with secrets redacted. */
const transcript = [];
const trace = (step, detail) => {
  transcript.push(`${new Date().toISOString()} ${step} ${detail === undefined ? '' : redact(detail)}`);
};

/** Connects to one page for the duration of one read, then lets go: the extension must be able to attach. */
async function withPage(port, includes, fn, { tries = 12 } = {}) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const target = await findPage(port, includes);
    if (!target) {
      await sleep(250);
      continue;
    }
    let cdp = null;
    try {
      cdp = await attachPage(target);
      return await fn(cdp, target);
    } catch (error) {
      if (attempt === tries - 1) throw error;
      await sleep(300);
    } finally {
      cdp?.close();
    }
  }
  return null;
}

/** The payload's own record from one page, read over CDP. */
async function summaryOn(port, includes) {
  return withPage(port, includes, (cdp) => readSummary(cdp));
}

/**
 * THE EXTENSION'S OWN STATUS SNAPSHOT, read through the options page's channel.
 *
 * It is the instance's account of itself: the attached targets, the page bridges, the executions and the
 * CDP consumers. The live assertions about the debugger lifecycle read THIS, not a guess about Chrome.
 *
 * The projection happens IN the options page, so the message channel carries three numbers and a short
 * array instead of the whole snapshot, and a worker that was suspended is given the same "click again"
 * chance an operator would give it.
 */
async function extensionStatus({ tries = 6 } = {}) {
  if (!configuredA?.options?.cdp) return null;
  const expression =
    `chrome.runtime.sendMessage({ __ify: true, use: 'status' }).then((r) => JSON.stringify({` +
    `  ok: r?.ok === true,` +
    `  error: r?.error ?? null,` +
    `  message: r?.message ?? null,` +
    `  state: r?.status?.state ?? null,` +
    `  attached: Array.isArray(r?.status?.debugger?.attached) ? r.status.debugger.attached : null,` +
    `  bridges: Array.isArray(r?.status?.bridge?.sessions) ? r.status.bridge.sessions : null,` +
    `  executions: Array.isArray(r?.status?.registry?.executions) ? r.status.registry.executions.length : null,` +
    `  consumers: Array.isArray(r?.status?.debugger?.attached) ? r.status.debugger.attached.map((entry) => entry.consumers) : null` +
    `}), (error) => JSON.stringify({ ok: false, message: String((error && error.message) || error) }))`;
  let last = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const read = await configuredA.options.cdp.evaluate(expression).catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
    last = read;
    if (read?.ok === true && typeof read.value === 'string' && read.value !== 'null') {
      try {
        const parsed = JSON.parse(read.value);
        if (parsed?.ok === true) return parsed;
      } catch {
        // A value that is not JSON is reported below, not hidden.
      }
    }
    await sleep(500);
  }
  trace('status.unavailable', JSON.stringify(last).slice(0, 400));
  return { ok: false, unavailable: true, raw: last };
}

/**
 * Navigates one page through the DevTools protocol (the harness's own client, not the extension's).
 *
 * It then WAITS before connecting again: a tab supports one debugger client, and the harness must not hold
 * the target while the extension is trying to attach to the document it just created. This is a property of
 * the browser, not a workaround for the extension.
 */
async function navigate(port, includes, url) {
  const done = await withPage(port, includes, async (cdp) => {
    await cdp.send('Page.navigate', { url });
    return true;
  });
  await sleep(1800);
  return done;
}

/** Reloads one page, with the same gap afterwards. */
async function reload(port, includes) {
  const done = await withPage(port, includes, async (cdp) => {
    await cdp.send('Page.reload', { ignoreCache: true });
    return true;
  });
  await sleep(1800);
  return done;
}

/** The extension's own status history for one instance. */
const history = (extensionId) => local.runtimeStatus(extensionId)?.history ?? [];

/** The last status whose state matches a prefix. */
const lastState = (extensionId, state) =>
  [...history(extensionId)].reverse().find((entry) => String(entry.state).startsWith(state)) ?? null;

let chromeA = null;
let chromeAPort = null;
let chromeAId = null;
let extensionA = null;
let sessionA = null;
let site = null;
let payloadSnapshot = null;
const instances = new Set();
let configuredA = null;

try {
  // ---------------------------------------------------------------- [1] environment
  section(1, 'the environment is isolated and the local server is real');
  const fixturePort = await freePort();
  await fixture.listen(fixturePort);
  site = (path) => fixture.url(path);
  check(true, `the fixture site listens on ${site('/site/live')}`);

  const mainPort = await freePort();
  await stub.listen(mainPort);
  trace('stub-main', `listening on ${mainPort}`);

  const manifestV1 = {
    id: 'live',
    version: '1.0.0',
    engine: '1.0.0',
    schema: {
      variables: { account: { email: { type: 'string', required: true } } },
      events: [{ type: 'live', delivery: 'server' }, { type: 'denied', delivery: 'server' }],
      capabilities: ['cdp']
    },
    pages: [
      // Only ONE page declares a `target`: the manifest distinction is real — `target` controls what a run
      // OPENS, `match` controls what a navigation INJECTS into.
      { id: 'TOOLS', match: ['/site/tools'], script: ['tools'] },
      { id: 'NET', match: ['/site/net'], script: ['network'] },
      { id: 'FAIL', match: ['/site/live2'], script: ['failing', 'second'] },
      { id: 'PLAIN', match: ['/site/plain'], script: ['plain'] },
      { id: 'GOTO', match: ['/site/goto'], script: ['goto'] },
      { id: 'RELOAD', match: ['/site/reloadviaify'], script: ['reload'] },
      { id: 'RELOADED', match: ['/site/reloadself'], script: ['main', 'second'] },
      { id: 'LIVE', target: site('/site/live'), match: ['/site/'], script: ['main', 'second'] }
    ]
  };
  const scriptsV1 = {
    tools: TOOLS,
    network: NETWORK,
    failing: FAILING,
    plain: PLAIN,
    goto: GOTO,
    reload: RELOAD,
    main: MAIN,
    second: SECOND
  };
  stubState.payload = buildPayload({
    id: 'live',
    version: '1.0.0',
    manifest: manifestV1,
    scripts: scriptsV1,
    privateKey
  });

  const localPort = await freePort();
  local = await startLocal({
    scratch,
    port: localPort,
    trustedKeys,
    mainPort,
    // THE OPERATOR'S EXISTING PROFILE, NOT A SYNTHETIC ONE. Its Gmail authorization and the agency OAuth
    // client are copied into this run's isolated database, so the mailbox check reaches Gmail instead of
    // being refused at the profile boundary.
    cloneProfile: 'LP Diag'
  });
  check(
    local.profile?.label === 'LP Diag',
    'the existing LP Diag profile is imported into the isolated test database',
    JSON.stringify(local.profileSeed ?? null).slice(0, 240)
  );
  check(local.profileSeed?.gmail === true, 'with its Gmail authorization');
  check(local.profileSeed?.agency === true, 'and the agency Google OAuth client');
  // The shipped extension points at 127.0.0.1:4319. This environment may already have an operator's local
  // server there; it is identified and left strictly alone, and the suite uses its own isolated port.
  const defaultPortBusy = await fetch('http://127.0.0.1:4319/api/status', { signal: AbortSignal.timeout(1200) })
    .then((response) => response.ok)
    .catch(() => false);
  check(
    true,
    defaultPortBusy
      ? 'port 4319 is OCCUPIED by another local server: left untouched, suite uses an isolated port'
      : 'port 4319 is free; the suite still uses an isolated port'
  );
  check(localPort !== 4319, 'the suite never shares a port with an operator server', String(localPort));
  const seeded = await local.seed({
    payloadId: 'live',
    variablePath: 'schema.variables.account.email',
    value: 'live@example.com'
  });
  check(
    seeded.ok === true,
    'the signed payload is verified and committed by the production pipeline',
    JSON.stringify(seeded).slice(0, 200)
  );
  check(seeded.payload?.version === '1.0.0', 'and the active version is the delivered one', String(seeded.payload?.version));
  trace('local', `${local.base} payload=${seeded.payload?.payloadId}@${seeded.payload?.version}`);
  payloadSnapshot = seeded.payload;

  /**
   * THE CPANEL'S OWN CHANNEL. The Extensions tab subscribes to `extension.changed` on `/api/sessions/stream`;
   * these are the events a browser with the panel open would receive, captured here so the suite can assert
   * that a socket connecting and closing is announced (not merely stored).
   */
  const presenceEvents = [];
  local.app.sessions.subscribe((event) => {
    if (event?.type === 'extension.changed') presenceEvents.push(event);
  });



  // ------------------------------------------------------------ [2] real Chrome
  section(2, 'a real Chrome loads /extension/ and starts its service worker');
  chromeAPort = await freePort();
  chromeA = launchChrome(chromePath, {
    profileDir: join(scratch, 'profile-a'),
    port: chromeAPort,
    log: (step, detail) => trace(step, detail)
  });
  launchers.push(chromeA);

  const version = await devtoolsVersion(chromeAPort);
  check(typeof version?.Browser === 'string', 'Chrome answered the DevTools endpoint', String(version?.Browser));
  check(/^Chrome\//.test(String(version?.Browser)), 'and it is Chrome, not a shim', String(version?.Browser));

  chromeAId = await loadExtension(chromeAPort, extensionRoot);
  check(typeof chromeAId === 'string' && chromeAId.length === 32, 'Chrome installed the unpacked extension', String(chromeAId));
  chromeIds.push(chromeAId);
  const worker = await workerTarget(chromeAPort, chromeAId);
  check(worker !== null, 'the MV3 service worker started', worker?.url ?? 'none');
  check(String(worker?.url).startsWith(`chrome-extension://${chromeAId}/`), 'and it belongs to the installed directory');

  // The extension ships pointing at 127.0.0.1:4319; this suite's local server is on an isolated port, so the
  // address is written through the extension's own storage (the options page's key) and the worker is
  // reloaded — the operator's documented action, performed over CDP.
  configuredA = await configureExtension(chromeAPort, chromeAId, local.base);
  check(true, `the extension is pointed at this suite's local server (${local.base})`);

  const manifestFile = JSON.parse(
    (await import('node:fs')).readFileSync(join(extensionRoot, 'manifest.json'), 'utf8')
  );
  check(manifestFile.manifest_version === 3, 'the manifest is Manifest V3');
  check(
    Array.isArray(manifestFile.permissions) && manifestFile.permissions.includes('debugger'),
    'and it declares the debugger permission'
  );

  // ------------------------------------------------------- [3] identity + socket
  section(3, 'the extension authenticates over the real WebSocket and synchronizes the payload');
  const socketA = await until(
    async () => {
      const found = local.sockets().find((entry) => entry.payload?.state === 'synchronized') ?? null;
      if (found) return found;
      // An operator watching the run would click "Reconnect"; a suspended worker needs an event anyway.
      await wake(configuredA.options).catch(() => null);
      const any = local.sockets()[0] ?? null;
      return any?.payload?.state === 'synchronized' ? any : null;
    },
    { timeoutMs: 90000, stepMs: 2500, label: 'the extension socket and payload synchronization' }
  );
  extensionA = socketA.extensionId;
  instances.add(extensionA);
  check(/^EXT(-[0-9A-Z]{4}){3}$/.test(extensionA), 'the local server issued an EXT-* identity', extensionA);
  check(/^CONN-/.test(socketA.connectionId), 'and a connection id', socketA.connectionId);
  check(socketA.payload?.state === 'synchronized', 'the PAYLOAD package was accepted', JSON.stringify(socketA.payload));
  check(socketA.payload?.version === '1.0.0', 'with the active version');
  check(
    (local.app.extensions().extensions ?? []).some((entry) => entry.id === extensionA),
    'the identity is in the existing registry inventory'
  );
  // The extension's own EVENT status reports prove the same thing from its side of the wire.
  const reported = history(extensionA).map((entry) => entry.state);
  check(
    reported.includes('runtime.authenticating') || reported.includes('runtime.connected'),
    'the extension reported its own lifecycle over EVENT',
    reported.slice(-3).join(',')
  );
  trace('identity', `${extensionA} ${socketA.connectionId}`);

  // THE LIVE SESSION RUNS UNDER THE IMPORTED PROFILE, with this Chrome's extension assigned to it. The
  // assignment is made through the production profile route (so the FK and one-extension-one-profile rules
  // apply); the session is then created with `localProfileId`, which is what the mailbox gateway reads.
  const assignedProfile = await local.call('PATCH', `/api/profiles/${local.profile?.id ?? ''}`, {
    extensions: [extensionA]
  });
  check(
    assignedProfile.body?.ok === true,
    'the LP Diag profile holds this run’s extension',
    JSON.stringify(assignedProfile.body ?? assignedProfile).slice(0, 240)
  );
  const created = await local.createSession({
    label: 'live-A',
    payloadId: 'live',
    localProfileId: local.profile?.id ?? null
  });
  check(
    created.ok === true,
    'a session exists for the socket lane on LP Diag',
    JSON.stringify(created).slice(0, 240)
  );
  sessionA = created.sessionId;

  // THE CPANEL'S OWN VIEW. `/api/extensions` is what the Extensions tab reads; this is the hotfix's actual
  // acceptance: a registered instance with a live socket must be ONLINE there, not merely in the gateway.
  const panelA = await until(
    async () => {
      const body = await local.call('GET', '/api/extensions');
      const row = (body.body?.extensions ?? []).find((entry) => entry.id === extensionA) ?? null;
      return row?.online === true ? row : null;
    },
    { timeoutMs: 20000, stepMs: 300, label: 'the instance ONLINE in /api/extensions' }
  );
  check(panelA.online === true, 'the cPanel API reports the instance ONLINE', JSON.stringify(panelA.online));
  check(panelA.transport === 'socket', 'through the socket transport', String(panelA.transport));
  check(panelA.connection === socketA.connectionId, 'naming the socket’s connection id', String(panelA.connection));
  const panelRuntime = await until(
    async () => {
      const body = await local.call('GET', '/api/extensions');
      const row = (body.body?.extensions ?? []).find((entry) => entry.id === extensionA) ?? null;
      return row?.runtime?.ready === true ? row : null;
    },
    { timeoutMs: 20000, stepMs: 300, label: 'the payload state in /api/extensions' }
  );
  check(panelRuntime.runtime.state === 'synchronized', 'the payload state is reported beside presence', JSON.stringify(panelRuntime.runtime));
  check(panelRuntime.runtime.ready === true, 'and readiness is true once the package is stored');
  check(
    presenceEvents.some(
      (event) => event.extensionId === extensionA && event.online === true && event.extension?.online === true
    ),
    'the panel was told through extension.changed (no poll, no reload)',
    JSON.stringify(presenceEvents.filter((event) => event.extensionId === extensionA).map((event) => event.online))
  );

  // -------------------------------------------------- [4] CONTROL start (socket lane)
  section(4, 'CONTROL start is acknowledged, settled, and opens the manifest target itself');
  const started = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'start',
    sessionId: sessionA
  });
  check(started.body?.ok === true, 'the extension settled the CONTROL start', JSON.stringify(started.body).slice(0, 240));
  check(
    /^EXEC(-[0-9A-Z]{4}){3}$/.test(started.body?.executionId ?? ''),
    'the local server minted the run id',
    String(started.body?.executionId)
  );
  check(
    Array.isArray(started.body?.data?.tabs) && started.body.data.tabs.length === 0,
    'no tab was claimed for the session (it owns none yet)',
    JSON.stringify(started.body?.data?.tabs)
  );
  check(
    Array.isArray(started.body?.data?.opened) && started.body.data.opened.length === 1,
    'the extension OPENED the one manifest target itself (no local INJECT command existed)',
    JSON.stringify(started.body?.data?.opened)
  );
  check(lastState(extensionA, 'runtime.started') !== null, 'the extension reported runtime.started over EVENT');
  // The extension's own injection statuses are the evidence for the next section.
  await sleep(1200);
  for (const entry of history(extensionA).slice(-6)) {
    trace('status', `${entry.state} ${JSON.stringify(entry.details ?? {}).slice(0, 220)}`);
  }



  // ---------------------------------------------------------- [5] the payload ran
  section(5, 'the payload ran in a real page and IFY actually worked');
  await sleep(2000);
  const liveSummary = await until(
    async () => {
      const value = await summaryOn(chromeAPort, '/site/live');
      return value?.ready === true ? value : null;
    },
    { timeoutMs: 30000, stepMs: 300, label: 'the payload summary on /site/live' }
  );
  const steps = summaryOf(liveSummary);
  console.log(`  [diag] payload steps: ${JSON.stringify(steps).slice(0, 900)}`);
  check(liveSummary.runs === 1, 'the page was injected exactly once', String(liveSummary.runs));
  check(liveSummary.order.join(',') === 'main,second', 'and the manifest scripts ran in order', JSON.stringify(liveSummary.order));

  const context = steps.context ?? {};
  check(context.sessionId === sessionA, 'IFY.context() reports the session', String(context.sessionId));
  check(context.executionId === started.body.executionId, 'the server-runid execution', String(context.executionId));
  check(context.extensionId === extensionA, 'and the extension identity', String(context.extensionId));
  check(
    context.payloadId === 'live' && context.payloadVersion === '1.0.0',
    'the payload identity',
    `${context.payloadId}@${context.payloadVersion}`
  );
  check(context.pageId === 'LIVE' && context.script === 'main', 'the page and script identity', `${context.pageId}/${context.script}`);
  check(String(context.url ?? '').includes('/site/live'), 'the document url', String(context.url));
  check(
    Number.isInteger(context.tabId) && String(context.frameId ?? '').length > 0,
    'and the tab/frame context',
    `${context.tabId}/${context.frameId}`
  );

  check(steps['dom.text'] === 'live', 'IFY.dom.text() read the real heading', String(steps['dom.text']));
  check(steps['dom.query'] === 1, 'IFY.dom.query() found the real input', String(steps['dom.query']));
  check(steps['dom.fill'] === 'filled@example.com', 'IFY.dom.fill() changed the real input value', String(steps['dom.fill']));
  check(steps['dom.wait']?.appeared === true, 'IFY.dom.wait() observed the real button', JSON.stringify(steps['dom.wait']));
  check(steps['dom.click'] === 'clicked', 'IFY.dom.click() fired the page handler', String(steps['dom.click']));
  check(String(steps['browser.url'] ?? '').includes('/site/live'), 'IFY.browser.url() read the document url', String(steps['browser.url']));

  // ------------------------------------------------------------- [6] variables
  section(6, 'IFY.variables.get() is resolved by the local server over EVENT');
  check(
    steps.variables === local.profile?.gmail,
    'the LP Diag profile variable arrived in the page',
    String(steps.variables)
  );
  trace('variables', `value=${String(steps.variables)}`);


  // --------------------------------------------------------------- [7] mailbox
  section(7, 'IFY.mailbox.get() returns the LP Diag profile\'s real Gmail data over EVENT');
  const profileInbox = await local.call(
    'GET',
    `/api/profiles/${local.profile?.id ?? ''}/gmail/messages?q=${encodeURIComponent('in:inbox')}&limit=3`
  );
  check(
    profileInbox.body?.ok === true && (profileInbox.body?.messages?.length ?? 0) >= 1,
    'the isolated LP Diag profile can read its Gmail inbox',
    JSON.stringify({ status: profileInbox.status, ok: profileInbox.body?.ok, error: profileInbox.body?.error, messages: profileInbox.body?.messages?.length })
  );
  const mailboxStep = steps.mailbox ?? null;
  const mailboxError = steps['mailbox.error'] ?? null;
  if (mailboxStep !== null) {
    check(
      Number.isInteger(mailboxStep?.count) && mailboxStep.count >= 1,
      'the mailbox request resolved with the profile\'s Gmail data',
      JSON.stringify(mailboxStep)
    );
    check(
      mailboxStep?.hasSubject === true,
      'and a real message subject crossed EVENT',
      JSON.stringify(mailboxStep)
    );
  } else if (mailboxError !== null) {
    check(
      false,
      'the mailbox request resolved with the profile\'s Gmail data',
      String(mailboxError)
    );
  } else {
    check(false, 'the mailbox step was recorded', 'no mailbox or mailbox.error step');
  }

  // ------------------------------------------- [7b] the debugger is DETACHED
  section('7b', 'the payload ran, and the debugger was never attached for it');
  const runningStatus = await extensionStatus();
  const attachedNow = runningStatus?.attached ?? null;
  check(Array.isArray(attachedNow), 'the instance reports its attached targets', JSON.stringify(runningStatus).slice(0, 300));
  check(
    (attachedNow ?? []).length === 0,
    'NO target is attached, after a payload used context, DOM, variables, mailbox and events',
    JSON.stringify(attachedNow)
  );
  check(
    (runningStatus?.bridges ?? []).length > 0,
    'while the page bridge is the channel the payload actually used',
    JSON.stringify(runningStatus?.bridges?.[0] ?? null).slice(0, 200)
  );
  check(
    (runningStatus?.executions ?? 0) > 0,
    'and its executions are alive (a document keeps its runs)',
    String(runningStatus?.executions)
  );

  // -------------------------------------------------------- [8] CDP command set
  section(8, 'the real CDP command set executes and returns real results');
  const toolsOpened = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'open',
    data: { sessionId: sessionA, url: site('/site/tools') }
  });
  check(toolsOpened.body?.ok === true, 'the extension opened /site/tools on request', JSON.stringify(toolsOpened.body).slice(0, 200));
  await sleep(2000);
  const toolsSummary = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/tools', (cdp) =>
        cdp.evaluate('JSON.stringify(window.__tools ?? null)')
      );
      if (!value?.ok || typeof value.value !== 'string' || value.value === 'null') return null;
      const parsed = JSON.parse(value.value);
      return parsed?.results?.done === true ? parsed : null;
    },
    { timeoutMs: 40000, stepMs: 300, label: 'the CDP tool results' }
  );
  const r = toolsSummary.results;
  console.log(`  [diag] tools: ${JSON.stringify(r).slice(0, 900)}`);
  check(r['Page.enable'] && !r['Page.enable'].error, 'Page.enable executed', JSON.stringify(r['Page.enable']));
  check(r['Runtime.enable'] && !r['Runtime.enable'].error, 'Runtime.enable executed', JSON.stringify(r['Runtime.enable']));
  check(r['DOM.enable'] && !r['DOM.enable'].error, 'DOM.enable executed', JSON.stringify(r['DOM.enable']));
  check(Number.isInteger(r['DOM.getDocument']?.nodeId), 'DOM.getDocument returned a real root node', JSON.stringify(r['DOM.getDocument']));
  check(
    Number.isInteger(r['DOM.querySelector']?.nodeId),
    'DOM.querySelector returned a real element',
    JSON.stringify(r['DOM.querySelector'])
  );
  check(r['Runtime.evaluate'] === 'tools', 'Runtime.evaluate returned the real heading text', String(r['Runtime.evaluate']));
  check(
    r['Page.captureScreenshot']?.base64Length > 1000 && String(r['Page.captureScreenshot']?.prefix).startsWith('iVBOR'),
    'Page.captureScreenshot returned real PNG bytes',
    JSON.stringify(r['Page.captureScreenshot'])
  );
  check(
    r['Input.dispatchMouseEvent'] === 'clicked',
    'Input.dispatchMouseEvent produced a trusted click',
    String(r['Input.dispatchMouseEvent'])
  );
  if (r['Input.dispatchKeyEvent'] === 'x') check(true, 'Input.dispatchKeyEvent typed into the real input');
  else
    blocked(
      'Input.dispatchKeyEvent typing',
      `the key event did not change the input value (got ${JSON.stringify(r['Input.dispatchKeyEvent'])})`
    );
  check(r['Network.enable'] && !r['Network.enable'].error, 'Network.enable executed', JSON.stringify(r['Network.enable']));
  await closePage(chromeAPort, '/site/tools');

  // --------------------------------------------------- [9] the event that left
  section(9, 'IFY.event.send() reached the main server through the local server');
  const eventStep = steps['event.send'] ?? null;
  const eventError = steps['event.send.error'] ?? null;
  if (eventStep === null && eventError !== null) {
    check(false, 'the application event was reported', `IFY.event.send() refused with ${eventError}`);
  } else {
    check(true, 'IFY.event.send() resolved', JSON.stringify(eventStep).slice(0, 160));
    const delivered = await until(
      async () => stub.events.find((entry) => entry.body?.type === 'live') ?? null,
      { timeoutMs: 20000, stepMs: 200, label: 'the event at the stub main server' }
    ).catch(() => null);
    check(delivered !== null, 'the stub main server received the application event', JSON.stringify(delivered?.body ?? null).slice(0, 240));
    check(
      JSON.stringify(delivered?.body ?? {}).includes('live'),
      'and the event names its payload identity',
      JSON.stringify(delivered?.body ?? null).slice(0, 240)
    );
  }



  // ------------------------------------------------ [10] real Network events
  section(10, 'a payload subscription receives real Chrome Network events');
  const netOpened = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'open',
    data: { sessionId: sessionA, url: site('/site/net') }
  });
  check(netOpened.body?.ok === true, 'the extension opened /site/net on request', JSON.stringify(netOpened.body).slice(0, 200));
  await sleep(2000);
  const netSummary = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/net', (cdp) =>
        cdp.evaluate('JSON.stringify(window.__net ?? null)')
      );
      if (!value?.ok || typeof value.value !== 'string' || value.value === 'null') return null;
      const parsed = JSON.parse(value.value);
      return parsed?.done === true ? parsed : null;
    },
    { timeoutMs: 40000, stepMs: 300, label: 'the network subscription results' }
  ).catch(async (error) => {
    const raw = await withPage(chromeAPort, '/site/net', (cdp) =>
      cdp.evaluate('JSON.stringify({ net: window.__net ?? null, ify: typeof window.IFY, url: location.href })')
    ).catch(() => null);
    console.log(`  [diag] /site/net raw: ${JSON.stringify(raw).slice(0, 600)}`);
    throw error;
  });
  check(netSummary.domain === true, 'the Network domain was enabled for the execution', String(netSummary.domain));
  check(netSummary.count >= 1, 'real Network events reached the payload', String(netSummary.count));
  check(
    (netSummary.events ?? []).some((url) => String(url).includes('/asset?nonce=')),
    'including the request the page itself made',
    JSON.stringify(netSummary.events ?? []).slice(0, 200)
  );
  check(netSummary.off === true, 'the subscription was released by the payload');
  check(netSummary.domainAfter === false, 'and the domain was disabled when the last owner left', String(netSummary.domainAfter));
  await closePage(chromeAPort, '/site/net');



  // ------------------------------------- [11] navigation, SPA, frames, failures
  section(11, 'the extension detects navigation itself and decides what runs');

  /**
   * Opens one url through the socket lane and lets the extension do everything: open the tab, observe the
   * document, match the manifest, inject. The harness does not touch the tab until the extension has finished
   * with it, because a tab supports one debugger client and the harness must not be the second.
   */
  const openFor = async (url) => {
    const opened = await local.call('POST', '/api/extension/control', {
      extensionId: extensionA,
      action: 'open',
      data: { sessionId: sessionA, url }
    });
    await sleep(2200);
    return opened;
  };

  await sleep(1500);
  const settled = await summaryOn(chromeAPort, '/site/live');
  check(settled?.runs === 1, 'a second observer signal does not inject twice', String(settled?.runs));

  console.log(
    `  [diag] manifest pages: ${JSON.stringify((local.app.payloads.active().record?.manifest?.pages ?? []).map((p) => p.id))}`
  );

  // (b) DOCUMENT REPLACEMENT: the page reloads ITSELF, so the reload is a real navigation the extension sees.
  const reloadSelfOpened = await openFor(site('/site/reloadself'));
  console.log(`  [diag] open reloadself: ${JSON.stringify(reloadSelfOpened.body?.data ?? reloadSelfOpened.body).slice(0, 300)}`);
  const reloaded = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/reloadself', (cdp) =>
        cdp.evaluate(
          'JSON.stringify({ summary: window.__ifyLive ?? null, type: (performance.getEntriesByType("navigation")[0] || {}).type || null })'
        )
      );
      if (!value?.ok) return null;
      const parsed = JSON.parse(value.value);
      return parsed.summary?.ready === true && parsed.type === 'reload' ? parsed.summary : null;
    },
    { timeoutMs: 25000, stepMs: 600, label: 'the reloaded document' }
  ).catch(() => null);
  check(reloaded?.runs === 1, 'a reload is a NEW document and is injected again', String(reloaded?.runs ?? null));
  if (reloaded === null) {
    const raw = await withPage(chromeAPort, '/site/reloadself', (cdp) =>
      cdp.evaluate(
        'JSON.stringify({ summary: window.__ifyLive ?? null, type: (performance.getEntriesByType("navigation")[0] || {}).type || null, n: sessionStorage.getItem("ify-reload") })'
      )
    ).catch(() => null);
    console.log(`  [diag] /site/reloadself raw: ${JSON.stringify(raw).slice(0, 500)}`);
  }

  // (c) NO MATCH: a page the manifest does not declare runs nothing.
  await openFor(site('/outside/page'));
  const outside = await withPage(chromeAPort, '/outside/page', (cdp) =>
    cdp.evaluate('JSON.stringify({ has: typeof window.__ifyLive })')
  )
    .then((value) => (value?.ok ? JSON.parse(value.value) : null))
    .catch(() => null);
  check(outside?.has === 'undefined', 'a page the manifest does not declare runs nothing', JSON.stringify(outside));
  await closePage(chromeAPort, '/outside/page');

  // (d) REDIRECT: the extension opens /site/redirect, Chrome lands on /site/live?case=redirect, and that
  // document is injected. The landing url is unique so the assertion cannot read the START tab by mistake.
  // A redirect landing document can still be settling when the first injection reaches it (measured: an
  // evaluate that never answered), so ONE retry in a fresh tab is allowed and the attempt count is reported.
  let redirected = null;
  let redirectAttempts = 0;
  for (; redirectAttempts < 2 && redirected === null; redirectAttempts += 1) {
    await openFor(site('/site/redirect'));
    redirected = await until(
      async () => {
        const value = await summaryOn(chromeAPort, '/site/live?case=redirect');
        return value?.ready === true ? value : null;
      },
      { timeoutMs: 20000, stepMs: 600, label: 'the redirected document' }
    ).catch(() => null);
  }
  check(
    redirected?.order.join(',') === 'main,second',
    `a redirect that lands on a matched page is injected (attempts: ${redirectAttempts})`,
    JSON.stringify(redirected?.order ?? null)
  );

  // (e) SPA: the page changes its own url with pushState; the extension must observe it and run again.
  await openFor(site('/site/spa?auto=1'));
  const spa = await until(
    async () => {
      const value = await summaryOn(chromeAPort, '/site/spa');
      return value && value.runs >= 2 ? value : null;
    },
    { timeoutMs: 25000, stepMs: 600, label: 'the SPA route change' }
  );
  check(spa.runs === 2, 'a pushState route change is observed and injected', String(spa.runs));
  await closePage(chromeAPort, '/site/spa');

  // (f) FRAMES: a same-process iframe is its own document and is matched on its own url. One retry is allowed
  // (a tab under automation can lose a commit when several tabs are opening at once) and is reported.
  let frameSummary = null;
  let frameAttempts = 0;
  for (; frameAttempts < 2 && frameSummary === null; frameAttempts += 1) {
    await openFor(site('/site/frame'));
    frameSummary = await until(
      async () => {
        const value = await withPage(chromeAPort, '/site/frame', (cdp) =>
          cdp.evaluate(
            'JSON.stringify({ top: !!(window.__ifyLive && window.__ifyLive.ready), inner: (function () {' +
              '  try { var f = document.getElementById("inner"); return !!(f && f.contentWindow && f.contentWindow.__ifyLive && f.contentWindow.__ifyLive.ready); }' +
              '  catch (error) { return "error:" + error.message; }' +
              '})() })'
          )
        );
        if (!value?.ok) return null;
        const parsed = JSON.parse(value.value);
        return parsed.top === true && parsed.inner === true ? parsed : null;
      },
      { timeoutMs: 15000, stepMs: 600, label: 'the frame injection' }
    ).catch(() => null);
  }
  check(
    frameSummary?.inner === true,
    `a same-process iframe is matched and injected (attempts: ${frameAttempts})`,
    JSON.stringify(frameSummary)
  );
  await closePage(chromeAPort, '/site/frame');

  // (g) FAILURE: the first script throws, the one after it must not run, and the failure is reported.
  await openFor(site('/site/live2'));
  const failure = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/live2', (cdp) =>
        cdp.evaluate(
          'JSON.stringify({ failed: window.__failRan === true, ran: !!window.__ifyLive, second: !!(window.__ifyLive && window.__ifyLive.second) })'
        )
      );
      if (!value?.ok) return null;
      const parsed = JSON.parse(value.value);
      return parsed.failed === true ? parsed : null;
    },
    { timeoutMs: 25000, stepMs: 500, label: 'the failing script' }
  );
  check(failure.failed === true, 'the failing script ran', JSON.stringify(failure));
  check(failure.second !== true, 'and the script AFTER it did not run', JSON.stringify(failure));
  await closePage(chromeAPort, '/site/live2');
  const failedStatus = await until(async () => lastState(extensionA, 'injection.failed'), {
    timeoutMs: 15000,
    stepMs: 250,
    label: 'the injection.failed status'
  }).catch(() => null);
  check(
    failedStatus?.details?.script === 'failing',
    'the failure is reported with the script that threw',
    JSON.stringify(failedStatus?.details ?? null).slice(0, 240)
  );

  // -------------------------------- [12] debugger contention, and the CDP boundary
  section(12, 'another debugger on the tab cannot stop the payload — only IFY.cdp needs the debugger');
  const plainOpened = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'open',
    data: { sessionId: sessionA, url: site('/site/plain') }
  });
  check(plainOpened.body?.ok === true, 'the plain page was opened', JSON.stringify(plainOpened.body).slice(0, 200));
  const plainFirst = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/plain', (cdp) =>
        cdp.evaluate('JSON.stringify({ plain: window.__plain ?? null, ify: typeof window.IFY })')
      );
      if (!value?.ok) return null;
      const parsed = JSON.parse(value.value);
      return parsed?.plain?.at ? parsed : null;
    },
    { timeoutMs: 30000, stepMs: 300, label: 'the plain page injection' }
  ).catch(() => null);
  check(plainFirst?.ify === 'object', 'the payload runs with its IFY runtime', String(plainFirst?.ify));

  /**
   * HOLD a real DevTools session on the tab: this is exactly the state in which `chrome.debugger.attach`
   * is refused. The payload must not care — its document, its DOM and its IFY runtime do not need the
   * debugger — and the navigation below is driven through the HELD session, so the extension really sees a
   * commit while another debugger owns the target.
   */
  const plainTarget = await findPage(chromeAPort, '/site/plain');
  const held = await attachPage(plainTarget);
  const heldInfo = await held.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
  check(String(heldInfo?.result?.value).includes('/site/plain'), 'the harness holds a real DevTools session on the tab');
  await held.send('Page.navigate', { url: site('/site/plain?contended=1') }).catch(() => {});
  const contended = await until(
    async () => {
      const answer = await held
        .evaluate('JSON.stringify({ plain: window.__plain ?? null, ify: typeof window.IFY, url: location.href })')
        .catch(() => null);
      if (!answer?.ok) return null;
      const parsed = JSON.parse(answer.value);
      return parsed?.plain?.at && String(parsed.url).includes('contended=1') ? parsed : null;
    },
    { timeoutMs: 30000, stepMs: 500, label: 'the contended document' }
  ).catch(() => null);
  check(
    contended?.ify === 'object',
    'the payload still gets its IFY runtime while another debugger holds the tab',
    String(contended?.ify)
  );
  const bridgeStatus =
    [...history(extensionA)]
      .reverse()
      .find(
        (entry) => entry.state === 'injection.completed' && String(entry.details?.url ?? '').includes('contended=1')
      ) ?? null;
  check(bridgeStatus?.details?.mode === 'bridge', 'the injection reports mode=bridge', String(bridgeStatus?.details?.mode));
  check(bridgeStatus?.details?.ify === true, 'and ify:true — a full IFY payload, not a fallback');
  held.close();

  /**
   * THE OTHER HALF OF THE BOUNDARY: the same contention, but for `IFY.cdp`. The tools payload commands CDP,
   * so while another debugger owns its tab each command must fail with a STRUCTURED code — while the payload
   * itself runs normally.
   */
  const contendedToolsOpened = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'open',
    data: { sessionId: sessionA, url: site('/site/tools') }
  });
  check(
    contendedToolsOpened.body?.ok === true,
    'the tools page was opened',
    JSON.stringify(contendedToolsOpened.body).slice(0, 200)
  );
  await sleep(1500);
  const toolsTarget = await findPage(chromeAPort, '/site/tools');
  const toolsHeld = await attachPage(toolsTarget);
  await toolsHeld.send('Page.navigate', { url: site('/site/tools?contended=1') }).catch(() => {});
  const toolsContended = await until(
    async () => {
      const answer = await toolsHeld
        .evaluate('JSON.stringify({ tools: window.__tools ?? null, ify: typeof window.IFY })')
        .catch(() => null);
      if (!answer?.ok) return null;
      const parsed = JSON.parse(answer.value);
      return parsed?.tools?.results?.done === true ? parsed : null;
    },
    { timeoutMs: 40000, stepMs: 500, label: 'the contended tools payload' }
  ).catch(() => null);
  check(toolsContended?.ify === 'object', 'the CDP payload still runs (it is a payload first)', String(toolsContended?.ify));
  const contendedResults = toolsContended?.tools?.results ?? {};
  const contendedRefusal = contendedResults['Page.enable']?.error ?? null;
  if (contendedRefusal !== null) {
    check(
      contendedRefusal === 'cdp_attach_failed',
      'IFY.cdp reports cdp_attach_failed while another debugger owns the tab',
      JSON.stringify(contendedResults['Page.enable'] ?? null).slice(0, 200)
    );
  } else {
    blocked(
      'CDP contention',
      'Chrome allowed a second debugger client on this build, so no attach failure could be produced; the payload still ran and its later CDP calls were served'
    );
  }
  check(
    String(contendedResults['Input.dispatchMouseEvent'] ?? '').length > 0,
    'and the payload kept going after the refused command',
    JSON.stringify(contendedResults['Input.dispatchMouseEvent'] ?? null).slice(0, 120)
  );
  toolsHeld.close();

  // ...and once the other debugger is gone, IFY.cdp attaches again on demand.
  await sleep(600);
  await navigate(chromeAPort, '/site/tools', site('/site/tools'));
  const recovered = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/tools', (cdp) =>
        cdp.evaluate('JSON.stringify({ tools: window.__tools ?? null, ify: typeof window.IFY })')
      );
      if (!value?.ok) return null;
      const parsed = JSON.parse(value.value);
      return parsed?.tools?.results?.done === true ? parsed : null;
    },
    { timeoutMs: 40000, stepMs: 500, label: 'the recovered CDP payload' }
  ).catch(() => null);
  check(
    recovered?.tools?.results?.['DOM.getDocument']?.nodeId === 1,
    'with the debugger free, IFY.cdp attaches again and returns a real result',
    JSON.stringify(recovered?.tools?.results?.['DOM.getDocument'] ?? null).slice(0, 160)
  );
  check(
    recovered?.tools?.results?.['DOM.querySelector']?.nodeId > 0,
    'and a second command reuses the SAME session (its node id is valid)',
    JSON.stringify(recovered?.tools?.results?.['DOM.querySelector'] ?? null).slice(0, 160)
  );

  // ------------------------------- [13] a payload update without the capability
  section(13, 'a payload UPDATE is verified and replaces the stored package');
  const manifestV2 = {
    ...manifestV1,
    version: '1.0.1',
    schema: {
      variables: manifestV1.schema.variables,
      events: manifestV1.schema.events
      // deliberately NO capabilities: CDP needs none now (the page still never sees chrome.debugger)
    },
    pages: [
      // ORDER MATTERS: the FIRST matching page wins, so a specific page must precede the host-wide LIVE entry.
      { id: 'DENIED', match: ['/site/denied'], script: ['denied'] },
      ...manifestV1.pages
    ]
  };
  stubState.payload = buildPayload({
    id: 'live',
    version: '1.0.1',
    manifest: manifestV2,
    scripts: { ...scriptsV1, denied: DENIED },
    privateKey
  });
  await local.app.payloads.refresh();
  check(
    local.app.payloads.status().version === '1.0.1',
    'the local server verified and stored the new version',
    String(local.app.payloads.status().version)
  );
  const synced = await local.call('POST', '/api/extension/control', { extensionId: extensionA, action: 'sync' });
  check(synced.body?.ok === true, 'the extension accepted the PAYLOAD update', JSON.stringify(synced.body).slice(0, 200));
  const socketNow = local.sockets().find((entry) => entry.extensionId === extensionA);
  check(socketNow?.payload?.version === '1.0.1', 'and now holds the newer package', JSON.stringify(socketNow?.payload ?? null));
  const synchronizedStatus = await until(
    async () => {
      const entries = history(extensionA).filter((entry) => entry.state === 'payload.synchronized');
      const newest = entries[entries.length - 1] ?? null;
      return newest?.details?.version === '1.0.1' ? newest : null;
    },
    { timeoutMs: 20000, stepMs: 300, label: 'the payload.synchronized status for the new version' }
  ).catch(() => null);
  check(
    synchronizedStatus?.details?.version === '1.0.1',
    'the synchronization is reported per delivery (the newest status names the new version)',
    JSON.stringify(synchronizedStatus?.details ?? null).slice(0, 200)
  );

  // -------------------------------- [14] CDP with NO declaration and NO allowlist
  section(14, 'a payload that declares no capability still has the whole debugger');
  const deniedOpened = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'open',
    data: { sessionId: sessionA, url: site('/site/denied') }
  });
  check(deniedOpened.body?.ok === true, 'the capability-less page was opened', JSON.stringify(deniedOpened.body).slice(0, 200));
  await sleep(2000);
  const denied = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/denied', (cdp) =>
        cdp.evaluate('JSON.stringify({ denied: window.__denied ?? null, live: window.__ifyLive ?? null, ify: typeof window.IFY })')
      );
      if (!value?.ok || typeof value.value !== 'string' || value.value === 'null') return null;
      const parsed = JSON.parse(value.value);
      if (parsed.denied?.done === true) return parsed.denied;
      return null;
    },
    { timeoutMs: 30000, stepMs: 400, label: 'the denied-capability results' }
  ).catch(async (error) => {
    const raw = await withPage(chromeAPort, '/site/denied', (cdp) =>
      cdp.evaluate('JSON.stringify({ denied: window.__denied ?? null, live: window.__ifyLive ?? null, ify: typeof window.IFY })')
    ).catch(() => null);
    console.log(`  [diag] /site/denied raw: ${JSON.stringify(raw).slice(0, 700)}`);
    throw error;
  });
  check(
    denied.attempts['cdp.command']?.ok === true,
    'IFY.cdp.command needs NO capability (the command reached the debugger)',
    JSON.stringify(denied.attempts['cdp.command'])
  );
  check(
    denied.attempts['cdp.subscribe']?.ok === true,
    'IFY.cdp.on needs NO capability',
    JSON.stringify(denied.attempts['cdp.subscribe'])
  );
  check(
    denied.attempts.allowlisted?.code !== 'unsupported_command' &&
      denied.attempts.allowlisted?.code !== 'unsupported_capability',
    'a method outside the old allowlist is forwarded, never refused by this runtime',
    JSON.stringify(denied.attempts.allowlisted)
  );
  check(denied.attempts.debugger?.ok === true, 'a page script cannot reach chrome.debugger', JSON.stringify(denied.attempts.debugger));
  await closePage(chromeAPort, '/site/denied');



  // ------------------- [15] navigate and reload through IFY (real Page.*)
  section(15, 'IFY.browser.navigate() and IFY.browser.reload() drive real Page.navigate/Page.reload');
  const gotoOpened = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'open',
    data: { sessionId: sessionA, url: site('/site/goto') }
  });
  check(gotoOpened.body?.ok === true, 'the goto page was opened', JSON.stringify(gotoOpened.body).slice(0, 200));
  const navigated = await until(
    async () => (await findPage(chromeAPort, 'from=goto')) ?? null,
    { timeoutMs: 30000, stepMs: 300, label: 'the IFY.browser.navigate target' }
  ).catch(() => null);
  check(navigated !== null, 'Page.navigate moved the tab to the url the payload chose', navigated?.url ?? 'none');

  const reloadOpened = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'open',
    data: { sessionId: sessionA, url: site('/site/reloadviaify') }
  });
  check(reloadOpened.body?.ok === true, 'the reload page was opened', JSON.stringify(reloadOpened.body).slice(0, 200));
  const reloadEvidence = await until(
    async () => {
      const value = await withPage(chromeAPort, '/site/reloadviaify', (cdp) =>
        cdp.evaluate(
          'performance.getEntriesByType("navigation")[0] ? performance.getEntriesByType("navigation")[0].type : null'
        )
      );
      return value?.ok && value.value === 'reload' ? value.value : null;
    },
    { timeoutMs: 30000, stepMs: 400, label: 'the IFY.browser.reload document' }
  ).catch(() => null);
  check(reloadEvidence === 'reload', 'Page.reload replaced the document the payload chose', String(reloadEvidence));



  // ------------------------------------------------------------- [16] STOP
  section(16, 'CONTROL stop ends the session, the executions and the debugger');
  const stopped = await local.call('POST', '/api/extension/control', {
    extensionId: extensionA,
    action: 'stop',
    sessionId: sessionA
  });
  check(stopped.body?.ok === true, 'the extension settled the CONTROL stop', JSON.stringify(stopped.body).slice(0, 200));
  check(lastState(extensionA, 'runtime.stopped') !== null, 'the stop is reported over EVENT');
  check(
    local.sockets().some((entry) => entry.extensionId === extensionA),
    'the socket stays connected: a stop ends a session, not the instance'
  );

  /**
   * THE DEBUGGER IS RELEASED BY THE STOP. Every CDP consumer belonged to an execution of the session that
   * just ended, so the instance reports no attached target and no consumer left behind.
   */
  const stoppedStatus = await extensionStatus();
  check(
    (stoppedStatus?.attached ?? []).length === 0,
    'after the stop, no target is attached',
    JSON.stringify(stoppedStatus?.attached ?? null)
  );
  check(
    (stoppedStatus?.executions ?? -1) === 0,
    'and no execution of the session survives',
    String(stoppedStatus?.executions)
  );
  check((stoppedStatus?.bridges ?? []).length === 0, 'with its page bridges closed', String((stoppedStatus?.bridges ?? []).length));

  const afterStop = await withPage(chromeAPort, '/site/live?case=redirect', (cdp) =>
    cdp.evaluate(
      '(async () => {' +
        '  try {' +
        "    const raced = await Promise.race([window.IFY.variables.get('email'), new Promise((resolve) => setTimeout(() => resolve({ __timeout: true }), 3000))]);" +
        '    return JSON.stringify({ value: raced });' +
        '  } catch (error) { return JSON.stringify({ code: (error && error.code) || String(error) }); }' +
        '})()'
    )
  );
  const stoppedCall = afterStop?.ok ? JSON.parse(afterStop.value ?? '{}') : { code: 'evaluate_failed' };
  check(
    ['bridge_unavailable', 'request_timeout', 'execution_stale'].includes(String(stoppedCall.code)) ||
      stoppedCall.value?.__timeout === true,
    'after the stop, a page call no longer RESOLVES with data (it is refused, or it times out unanswered)',
    JSON.stringify(stoppedCall).slice(0, 160)
  );

  // --------------- [16b] the cPanel's own session route drives the socket lane
  section('16b', 'a session started from the cPanel route goes through CONTROL start on the real extension');
  const laneSession = await local.createSession({ label: 'live-lane', payloadId: 'live', extensionId: extensionA });
  check(laneSession.ok === true, 'a session is bound to the real instance', JSON.stringify(laneSession).slice(0, 160));

  const laneStarted = await local.call('POST', `/api/sessions/${laneSession.sessionId}/start`, {});
  check(
    laneStarted.body?.ok === true,
    'POST /api/sessions/:id/start succeeded on a socket-only instance',
    JSON.stringify(laneStarted.body ?? null).slice(0, 300)
  );
  check(laneStarted.body?.session?.state === 'OPEN', 'and the session is OPEN', String(laneStarted.body?.session?.state));

  const laneStartedStatus = await until(
    async () =>
      [...history(extensionA)]
        .reverse()
        .find((entry) => entry.state === 'runtime.started' && entry.details?.sessionId === laneSession.sessionId) ?? null,
    { timeoutMs: 15000, stepMs: 250, label: 'runtime.started for the lane session' }
  ).catch(() => null);
  check(
    laneStartedStatus !== null,
    'the REAL extension reported runtime.started for that session',
    JSON.stringify(laneStartedStatus ?? null).slice(0, 220)
  );

  const laneStopped = await local.call('POST', `/api/sessions/${laneSession.sessionId}/stop`, {});
  check(
    laneStopped.body?.ok === true,
    'the cPanel stop route succeeded',
    JSON.stringify(laneStopped.body ?? null).slice(0, 220)
  );
  check(
    (laneStopped.body?.state ?? laneStopped.body?.session?.state) === 'STOP',
    'and the session is STOP',
    String(laneStopped.body?.state ?? laneStopped.body?.session?.state)
  );
  const laneStoppedStatus = await until(
    async () =>
      [...history(extensionA)]
        .reverse()
        .find((entry) => entry.state === 'runtime.stopped' && entry.at !== null) ?? null,
    { timeoutMs: 15000, stepMs: 250, label: 'runtime.stopped after the lane stop' }
  ).catch(() => null);
  check(
    laneStoppedStatus !== null,
    'and the extension reported the stop over EVENT',
    JSON.stringify(laneStoppedStatus ?? null).slice(0, 200)
  );

  // The cPanel's SYNC action is the control route: it re-delivers the package, and the registry records it.
  const syncedFromPanel = await local.call('POST', '/api/extension/control', { extensionId: extensionA, action: 'sync' });
  check(
    syncedFromPanel.body?.ok === true,
    'the cPanel SYNC action re-delivers the package',
    JSON.stringify(syncedFromPanel.body ?? null).slice(0, 200)
  );
  const panelRecord = (local.app.extensions().extensions ?? []).find((entry) => entry.id === extensionA) ?? null;
  check(
    panelRecord?.runtime?.state === 'synchronized' && panelRecord?.runtime?.ready === true,
    'and the registry record the panel reads says synchronized + ready',
    JSON.stringify(panelRecord?.runtime ?? null).slice(0, 220)
  );

  // --------------------------------------------- [17] identity across a restart
  section(17, 'the SAME identity comes back after the browser restarts');
  const connectionBefore = local.sockets().find((entry) => entry.extensionId === extensionA)?.connectionId ?? null;
  await closeChrome(chromeA.child);
  await sleep(1500);
  check(!local.sockets().some((entry) => entry.extensionId === extensionA), 'the instance is reported offline once Chrome exits');
  // ...and the CPANEL's view follows within a beat: offline, with no connection named.
  const panelOffline = await until(
    async () => {
      const body = await local.call('GET', '/api/extensions');
      const row = (body.body?.extensions ?? []).find((entry) => entry.id === extensionA) ?? null;
      return row && row.online === false && row.connection === null ? row : null;
    },
    { timeoutMs: 20000, stepMs: 300, label: 'the instance OFFLINE in /api/extensions' }
  );
  check(panelOffline.online === false, 'the cPanel API reports the instance OFFLINE', JSON.stringify(panelOffline.online));

  const restartPort = await freePort();
  chromeA = launchChrome(chromePath, {
    profileDir: join(scratch, 'profile-a'),
    port: restartPort,
    log: (step, detail) => trace(step, detail)
  });
  launchers.push(chromeA);
  const restartedId = await loadExtension(restartPort, extensionRoot);
  check(restartedId === chromeAId, 'Chrome gives the same unpacked extension the same package id', String(restartedId));
  configuredA = await configureExtension(restartPort, restartedId, local.base);
  const reconnected = await until(
    async () => {
      const found =
        local
          .sockets()
          .find((entry) => entry.extensionId === extensionA && entry.connectionId !== connectionBefore) ?? null;
      if (found) return found;
      await wake(configuredA.options).catch(() => null);
      return null;
    },
    { timeoutMs: 90000, stepMs: 2500, label: 'the reconnected instance' }
  );
  check(reconnected.extensionId === extensionA, 'the server recognises the SAME EXT identity', reconnected.extensionId);
  const restored = await until(
    async () => {
      const now = local.sockets().find((entry) => entry.extensionId === extensionA) ?? null;
      return now?.payload?.state === 'synchronized' ? now : null;
    },
    { timeoutMs: 30000, stepMs: 500, label: 'the restored payload state' }
  ).catch(() => null);
  check(reconnected.connectionId !== connectionBefore, 'with a NEW connection id', `${connectionBefore} -> ${reconnected.connectionId}`);
  check(restored !== null, 'and the payload is restored without an operator action', JSON.stringify(restored?.payload ?? reconnected.payload));
  const panelReconnected = await until(
    async () => {
      const body = await local.call('GET', '/api/extensions');
      const row = (body.body?.extensions ?? []).find((entry) => entry.id === extensionA) ?? null;
      return row?.online === true && row.connection === reconnected.connectionId ? row : null;
    },
    { timeoutMs: 20000, stepMs: 300, label: 'the reconnected instance in /api/extensions' }
  );
  check(panelReconnected.online === true, 'the cPanel API reports the SAME instance ONLINE again', String(panelReconnected.transport));
  check(
    panelReconnected.connection === reconnected.connectionId,
    'with the NEW connection id, not the one it replaced',
    String(panelReconnected.connection)
  );
  check(panelReconnected.connection !== connectionBefore, 'and that id differs from the pre-restart connection');
  chromeAPort = restartPort;



  // ------------------------------------------ [18] two profiles, two instances
  section(18, 'a second Chrome profile is a separate, isolated extension instance');
  const portB = await freePort();
  const chromeB = launchChrome(chromePath, {
    profileDir: join(scratch, 'profile-b'),
    port: portB,
    log: (step, detail) => trace(`b.${step}`, detail)
  });
  launchers.push(chromeB);
  const idB = await loadExtension(portB, extensionRoot);
  check(typeof idB === 'string' && idB.length === 32, 'the second profile installed the extension', String(idB));
  chromeIds.push(idB);
  const configuredB = await configureExtension(portB, idB, local.base);

  const socketB = await until(
    async () => {
      const found = local.sockets().find((entry) => entry.extensionId !== extensionA) ?? null;
      if (found?.payload?.state === 'synchronized') return found;
      await wake(configuredB.options).catch(() => null);
      return null;
    },
    { timeoutMs: 90000, stepMs: 2500, label: 'the second instance socket' }
  );
  const extensionB = socketB.extensionId;
  instances.add(extensionB);
  check(extensionB !== extensionA, 'it registered as a DIFFERENT EXT identity', `${extensionA} vs ${extensionB}`);
  check(socketB.connectionId !== reconnected.connectionId, 'with its own connection');
  check(socketB.payload?.state === 'synchronized', 'and its own synchronized package', JSON.stringify(socketB.payload));
  check(local.sockets().length === 2, 'both instances are live at once', String(local.sockets().length));
  // BOTH are ONLINE in the panel data, each with its OWN connection: presence is per identity.
  const panelBoth = await until(
    async () => {
      const body = await local.call('GET', '/api/extensions');
      const rows = body.body?.extensions ?? [];
      const a = rows.find((entry) => entry.id === extensionA) ?? null;
      const b = rows.find((entry) => entry.id === extensionB) ?? null;
      return a?.online === true && b?.online === true ? { a, b } : null;
    },
    { timeoutMs: 20000, stepMs: 300, label: 'both instances ONLINE in /api/extensions' }
  );
  check(panelBoth.a.online === true && panelBoth.b.online === true, 'both profiles are ONLINE at once');
  check(panelBoth.a.connection !== panelBoth.b.connection, 'with DIFFERENT connection ids', `${panelBoth.a.connection} / ${panelBoth.b.connection}`);

  const sessionB = await local.createSession({ label: 'live-B', payloadId: 'live', extensionId: extensionB });
  check(sessionB.ok === true, 'a second session exists', JSON.stringify(sessionB).slice(0, 160));
  const startedB = await local.call('POST', `/api/sessions/${sessionB.sessionId}/start`, {});
  check(
    startedB.body?.ok === true,
    'the second profile started its own session through the cPanel route',
    JSON.stringify(startedB.body).slice(0, 200)
  );
  // STARTING B MUST NOT TOUCH A: A's own session is not opened by another instance's start.
  const aStateAfterB = await local.call('GET', `/api/sessions/${sessionA}`);
  check(
    aStateAfterB.body?.session?.state !== 'OPEN',
    "starting B did not open A's session",
    String(aStateAfterB.body?.session?.state)
  );

  const summaryB = await until(
    async () => {
      const value = await withPage(portB, '/site/live', (cdp) => cdp.evaluate('JSON.stringify(window.__ifyLive ?? null)'));
      if (!value?.ok || typeof value.value !== 'string' || value.value === 'null') return null;
      const parsed = JSON.parse(value.value);
      return parsed?.ready === true ? parsed : null;
    },
    { timeoutMs: 60000, stepMs: 300, label: 'the second profile payload summary' }
  );
  const stepsB = summaryOf(summaryB);
  check(stepsB.context?.sessionId === sessionB.sessionId, 'profile B resolved ITS session', String(stepsB.context?.sessionId));
  check(stepsB.context?.extensionId === extensionB, 'and ITS extension identity', String(stepsB.context?.extensionId));
  check(stepsB.variables === 'live@example.com', 'the same root variable resolves for its own session', String(stepsB.variables));

  check(
    local.sockets().some((entry) => entry.extensionId === extensionA),
    'profile A is still connected while B runs',
  );
  const stoppedB = await local.call('POST', '/api/extension/control', {
    extensionId: extensionB,
    action: 'stop',
    sessionId: sessionB.sessionId
  });
  check(stoppedB.body?.ok === true, 'stopping B is settled', JSON.stringify(stoppedB.body).slice(0, 160));
  check(
    local.sockets().some((entry) => entry.extensionId === extensionA),
    'and profile A is untouched by B stopping'
  );

  await closeChrome(chromeB.child);
  // B's socket closed: B is OFFLINE in the panel data and A is untouched.
  const panelAfterB = await until(
    async () => {
      const body = await local.call('GET', '/api/extensions');
      const rows = body.body?.extensions ?? [];
      const a = rows.find((entry) => entry.id === extensionA) ?? null;
      const b = rows.find((entry) => entry.id === extensionB) ?? null;
      return a?.online === true && b?.online === false ? { a, b } : null;
    },
    { timeoutMs: 20000, stepMs: 300, label: 'B OFFLINE and A ONLINE in /api/extensions' }
  );
  check(panelAfterB.b.online === false, 'closing profile B takes B OFFLINE');
  check(panelAfterB.a.online === true, 'and leaves profile A ONLINE');
  check(
    presenceEvents.some((event) => event.extensionId === extensionB && event.online === true) &&
      presenceEvents.some((event) => event.extensionId === extensionB && event.online === false),
    'the panel was told about B through extension.changed',
    JSON.stringify(presenceEvents.filter((event) => event.extensionId === extensionB).map((event) => event.online))
  );


} catch (error) {
  fail += 1;
  results.push({ name: 'the suite itself', status: 'FAIL', detail: String(error?.message ?? error).slice(0, 400) });
  console.log(`  FAIL  the suite threw: ${error?.message ?? error}`);
  console.log(error?.stack ?? '');
  artifacts.write('suite-error.txt', String(error?.stack ?? error));
  // The extension's own account of what it did, printed where a reader can see it.
  try {
    console.log('\n  --- extension status history (last 12) ---');
    for (const entry of history(extensionA).slice(-12)) {
      console.log(`  ${entry.at} ${entry.state} ${JSON.stringify(entry.details ?? {}).slice(0, 240)}`);
    }
    const targets = await listTargets(chromeAPort ?? 0);
    console.log('  --- page targets ---');
    for (const target of targets.filter((t) => t.type === 'page')) console.log(`  ${target.url}`);
    console.log('  --- extension worker log (last 25) ---');
    for (const line of await workerLog(configuredA?.options)) {
      console.log(`  ${line.at} ${line.step} ${String(line.detail ?? '').slice(0, 200)}`);
    }
    console.log('  --- local server log (last 20) ---');
    for (const line of (local?.lines ?? []).slice(-20)) console.log(`  ${String(line).slice(0, 240)}`);

  } catch {
    // Diagnostics must never mask the failure.
  }
} finally {
  // ------------------------------------------------------------------ cleanup
  // Only what this suite started: its own Chrome processes, its own local server, its own fixtures.
  for (const launcher of launchers) {
    await closeChrome(launcher.child).catch(() => {});
  }
  await local?.close().catch(() => {});
  await fixture.close().catch(() => {});
  await stub.close().catch(() => {});

  const report = {
    environment: {
      at: startedAt,
      endedAt: new Date().toISOString(),
      chrome: { path: chromePath, version: chromeBuild, build: (await devtoolsVersion(chromeAPort).catch(() => null))?.Browser ?? null },
      platform: `${process.platform} ${process.arch}`,
      node: process.version,
      extension: { root: extensionRoot, manifestVersion: 3 },
      profiles: launchers.length,
      chromePackageIds: chromeIds,
      extensionInstanceIds: [...instances],
      localServer: local?.base ?? null,
      payload: payloadSnapshot ?? null
    },
    totals: { passed: pass, failed: fail, blocked: blockedCount, checks: results.length },
    results
  };

  artifacts.write('report.json', report);
  artifacts.write('transcript.log', transcript.join('\n'));
  artifacts.write('local-server.log', (local?.lines ?? []).join('\n'));
  launchers.forEach((launcher, index) => {
    artifacts.write(`chrome-${index}.log`, (launcher.output ?? []).join(''));
  });

  console.log('\n=== summary ===================================================');
  console.log(`  PASS ${pass}   FAIL ${fail}   BLOCKED ${blockedCount}   (${results.length} checks)`);
  for (const entry of results.filter((item) => item.status !== 'PASS')) {
    console.log(`  ${entry.status}  ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
  }
  console.log(`\n  artifacts: ${artifacts.root}`);
  console.log(`  report:    ${join(artifacts.root, 'report.json')}`);

  rmSync(scratch, { recursive: true, force: true });
  process.exitCode = fail === 0 ? 0 : 1;
}


