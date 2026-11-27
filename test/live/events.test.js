/**
 * REAL CHROME — THE EVENT CONTRACT AND THE 3.1.0 DIAGNOSTIC PAYLOAD.
 *
 * WHAT IS REAL, and is the point of this suite:
 *   - a real Google Chrome (its own throwaway profile and DevTools port), located by the project's own
 *     executable resolution and REPORTED by path/brand/version;
 *   - the unpacked `/extension/` (MV3) installed over CDP, its real service worker, its real WebSocket;
 *   - the production local server (`createApplication` + `createLocalServer`), which fetches, verifies
 *     (SHA-256 + Ed25519) and commits the payload below;
 *   - the SHIPPED diagnostic payload `blsify@3.1.0`: its real `manifest.json`, its real script bytes, and
 *     the real `schema.events` declarations. The ONLY test-fixture change is `pages` (the shipped target is
 *     the live BLS site; a deterministic offline run points it at the fixture site; the shipped MATCH rule
 *     is kept, and a second probe page is added so arbitrary event types can be sent).
 *
 * WHAT IS A FIXTURE, and is named as one: the main server (a stub that serves the signed package and records
 * every event it receives), the target site, and the one-line probe script whose only job is to have the IFY
 * facade installed on a page.
 *
 * WHICH DELIVERY IS ASSERTED WHERE (the payload declaration is the source of truth):
 *   server  diagnostic (has NO local handler: a stored event proves it was only forwarded)
 *   local   progress   (session progress changes, nothing reaches the main server)
 *   both    progress, with a payload update that declares it `both`
 *   off     auth/book/otp (acknowledged, no handler, nothing forwarded, nothing local)
 *   type    `otp` declared `local` WITHOUT a handler is refused `handler_missing` — resolution is by the
 *           event's own `type`, never by a progress special case
 *
 * Run with: node test/live/events.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  attachPage,
  closeChrome,
  configureExtension,
  devtoolsVersion,
  findPage,
  launchChrome,
  listTargets,
  loadExtension,
  wake,
  workerLog,
  workerTarget
} from './cdp.js';
import { buildPayload, createFixtureSite, createStubMain } from './fixture.js';
import {
  chromeBrand,
  chromeVersion,
  createArtifacts,
  extensionRoot,
  findChrome,
  freePort,
  redact,
  skipWithoutLocal,
  sleep,
  testKeypair,
  until
} from './harness.js';
import { startLocal } from './local.js';

// This suite drives the REAL local server, so it needs that checkout beside this one.
skipWithoutLocal('live/events');

let pass = 0;
let fail = 0;
let blockedCount = 0;
const results = [];
const check = (condition, label, detail = '') => {
  const status = condition ? 'PASS' : 'FAIL';
  if (condition) pass += 1;
  else fail += 1;
  results.push({ name: label, status, detail: String(detail ?? '').slice(0, 400) });
  console.log(`  ${status}  ${label}${detail ? ` — ${detail}` : ''}`);
};
const blocked = (label, reason) => {
  blockedCount += 1;
  results.push({ name: label, status: 'BLOCKED', detail: String(reason ?? '').slice(0, 400) });
  console.log(`  BLOCKED  ${label} — ${reason}`);
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

// ------------------------------------------------------------------ environment
const chromePath = findChrome();
if (!chromePath) {
  console.log('  BLOCKED  real Chrome is not installed: set CHROME_EXECUTABLE_PATH to its executable');
  console.log('\n=== summary ===================================================');
  console.log('  PASS 0   FAIL 0   BLOCKED 1   (0 checks)');
  console.log('  the real-Chrome suite did NOT run; nothing here counts as verification');
  process.exit(2);
}

const brand = chromeBrand(chromePath);
const chromeBuild = chromeVersion(chromePath);
const startedAt = new Date().toISOString();
const scratch = mkdtempSync(join(tmpdir(), 'ify-live-events-scratch-'));
const artifacts = createArtifacts('events');

console.log(`  chrome:    ${chromePath}`);
console.log(`  brand:     ${brand} (${chromeBuild})`);
console.log(`  extension: ${extensionRoot}`);
console.log(`  platform:  ${process.platform} ${process.arch}, node ${process.version}`);
console.log(`  scratch:   ${scratch}`);
console.log(`  artifacts: ${artifacts.root}`);

const transcript = [];
const trace = (step, detail) => {
  transcript.push(`${new Date().toISOString()} ${step} ${detail === undefined ? '' : redact(detail)}`);
};

// ------------------------------------------------------------------ the shipped payload
const PAYLOAD_ID = 'blsify';
const SHIPPED_VERSION = '3.1.0';
const BOTH_VERSION = '3.1.1';
const SERVER_VERSION = '3.1.2';
const payloadDir = resolve(extensionRoot, '..', 'server', 'payloads', PAYLOAD_ID, SHIPPED_VERSION);

/** The initial declaration, exactly as the shipped manifest states it. */
const SHIPPED_EVENTS = [
  { type: 'diagnostic', delivery: 'server' },
  { type: 'progress', delivery: 'local' },
  { type: 'auth', delivery: 'off' },
  { type: 'applicant', delivery: 'off' },
  { type: 'slots', delivery: 'off' },
  { type: 'book', delivery: 'off' },
  { type: 'upload', delivery: 'off' },
  { type: 'otp', delivery: 'off' },
  { type: 'liveness', delivery: 'off' }
];

/** The shipped manifest and script bytes, read from the stored payload directory. */
function readShippedPayload() {
  const manifest = JSON.parse(readFileSync(join(payloadDir, 'manifest.json'), 'utf8'));
  const names = new Set(
    manifest.pages
      .flatMap((page) => (Array.isArray(page.script) ? page.script : []))
      .filter((name) => typeof name === 'string')
  );
  const scripts = {};
  for (const name of names) scripts[name] = readFileSync(join(payloadDir, 'scripts', `${name}.js`), 'utf8');
  return { manifest, scripts };
}

/** The same declarations with named deliveries replaced (the only thing a phase changes). */
const eventsWith = (overrides) =>
  SHIPPED_EVENTS.map((entry) => ({ ...entry, delivery: overrides[entry.type] ?? entry.delivery }));

/**
 * A signed package built from the SHIPPED files.
 *
 * `pages` is the one fixture change: the shipped page keeps its id, match rule and script name, and only its
 * initial-navigation `target` is pointed at this run's site. A second probe page (and its one-line script) is
 * added so the suite can send arbitrary declared event types from a page with no debugger attached.
 */
function packageFor({ version, events, pages, scripts = {} }) {
  const shipped = readShippedPayload();
  const manifest = {
    ...shipped.manifest,
    version,
    schema: { ...shipped.manifest.schema, events },
    pages
  };
  return buildPayload({
    id: PAYLOAD_ID,
    version,
    manifest,
    scripts: { ...shipped.scripts, ...scripts },
    privateKey
  });
}

const PROBE_SCRIPT = 'window.__ifyEventProbe = { ready: true, at: new Date().toISOString() };';

/** The shipped diagnostic page, with its navigation target pointed at this run's fixture site. */
const diagnosticPage = (target) => {
  const shipped = readShippedPayload().manifest.pages[0];
  return {
    id: shipped.id,
    match: [...shipped.match],
    script: [...shipped.script],
    ...(target ? { target } : {})
  };
};

/** A page whose only purpose is to have the IFY facade installed for event sends. */
const probePage = (target) => ({
  id: 'IFY-EVENT-PROBE',
  match: ['/ify-event-probe'],
  script: ['probe'],
  ...(target ? { target } : {})
});


// ------------------------------------------------------------------ suite state
const fixture = createFixtureSite();
const { privateKey, trustedKeys } = testKeypair();
const stubState = { payload: null };
const stub = createStubMain(stubState);
let local = null;
let launcher = null;
let chromePort = null;
let extensionId = null;
let configured = null;
let site = null;

/** Every `session.progress` the LOCAL server published — exactly what an open panel receives. */
const progressEvents = [];
/** Every session this suite created, so cleanup can stop them all. */
const sessions = [];
const instances = new Set();

/** The main server's recorded events, by type. */
const recorded = (type) => stub.events.filter((entry) => entry.body?.type === type);
const progressFor = (sessionId) => local.app.sessions.get(sessionId)?.status()?.progress ?? null;
const announcementsFor = (sessionId) => progressEvents.filter((event) => event.sessionId === sessionId).length;

/** Connects to one page for one read, then lets go (the extension must be able to attach). */
async function withPage(port, includes, fn, { tries = 15 } = {}) {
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

/** Reads one JSON value from the probe page (no debugger is attached there by the payload). */
async function probeJSON(port, expression) {
  const read = await withPage(port, '/ify-event-probe', (cdp) => cdp.evaluate(expression));
  if (read?.ok !== true || typeof read.value !== 'string' || read.value === 'null') return null;
  try {
    return JSON.parse(read.value);
  } catch {
    return null;
  }
}

/** Waits until the probe page exists AND the IFY facade is installed in it. */
async function probeReady(port) {
  return until(
    async () => {
      const value = await probeJSON(port, 'JSON.stringify({ ify: typeof window.IFY, ready: window.__ifyEventProbe?.ready === true })');
      return value?.ify === 'object' ? value : null;
    },
    { timeoutMs: 45000, stepMs: 500, label: 'the IFY facade on the probe page' }
  );
}

/**
 * Sends ONE event through the page's own IFY facade and answers with a STRUCTURED outcome.
 *
 * The facade resolves for an accepted event and throws for a local/server refusal, so the code is what a
 * payload would branch on — never a guess from a log line.
 */
async function sendFromProbe(port, type, data = {}) {
  const expression =
    `(async () => { try {` +
    ` const result = await window.IFY.event.send(${JSON.stringify(type)}, ${JSON.stringify(data)});` +
    ` return JSON.stringify({ ok: true, result: result ?? null });` +
    ` } catch (error) {` +
    ` return JSON.stringify({ ok: false, code: (error && (error.code || error.name)) || 'error', message: String((error && error.message) || error) });` +
    ` } })()`;
  const read = await probeJSON(port, expression);
  trace('probe.send', `${type} -> ${JSON.stringify(read ?? null).slice(0, 220)}`);
  return read ?? { ok: false, code: 'no_answer', message: 'the probe page did not answer' };
}

/** Creates and STARTS one session through the production start route (the manager opens it). */
async function startSession(label) {
  const created = await local.createSession({ label, payloadId: PAYLOAD_ID, extensionId });
  if (created.ok !== true) return { ok: false, created };
  sessions.push(created.sessionId);
  // THE SESSION MANAGER OWNS `open`: its start route performs CONTROL start AND records the state the
  // progress handler requires. A bare CONTROL message would leave the local session IDLE.
  const started = await local.call('POST', `/api/sessions/${created.sessionId}/start`, {});
  return {
    ok: true,
    sessionId: created.sessionId,
    executionId: started.body?.result?.executionId ?? null,
    started
  };
}

/** Stops one session through the same production route an operator uses. */
async function stopSession(sessionId) {
  if (!sessionId) return null;
  return local.call('POST', `/api/sessions/${sessionId}/stop`, {}).catch(() => null);
}

/** Serves a new signed version, lets the local pipeline verify it, and delivers it to the extension. */
async function activate(version, pkg) {
  stubState.payload = pkg;
  await local.app.payloads.refresh();
  const status = local.app.payloads.status();
  const synced = await local.call('POST', '/api/extension/control', { extensionId, action: 'sync' });
  const socket = await until(
    async () => {
      const entry = local.sockets().find((row) => row.extensionId === extensionId) ?? null;
      return entry?.payload?.version === version ? entry : null;
    },
    { timeoutMs: 45000, stepMs: 400, label: `the extension holding payload ${version}` }
  ).catch(() => null);
  return { status, synced, socket };
}

try {
  // ------------------------------------------------------------ [1] shipped payload
  section(1, 'the shipped 3.1.0 diagnostic payload is fetched, validated and committed');

  check(
    brand === 'google-chrome',
    'the launch target is Google Chrome, identified by its executable path',
    `${brand}: ${chromePath}`
  );

  const shipped = readShippedPayload();
  check(
    JSON.stringify(shipped.manifest.schema.events) === JSON.stringify(SHIPPED_EVENTS),
    'the shipped manifest declares the initial event contract',
    JSON.stringify(shipped.manifest.schema.events ?? null).slice(0, 240)
  );
  check(
    shipped.manifest.pages[0]?.id === 'IFY-DIAGNOSTIC' && shipped.manifest.pages[0]?.script?.includes('diagnostic'),
    'the shipped page still names the diagnostic script',
    JSON.stringify(shipped.manifest.pages[0] ?? null).slice(0, 200)
  );
  check(
    typeof shipped.scripts.diagnostic === 'string' && shipped.scripts.diagnostic.includes('IFY.event.send'),
    'the shipped diagnostic script reports through IFY.event.send',
    `${String(shipped.scripts.diagnostic ?? '').length} bytes`
  );

  const fixturePort = await freePort();
  await fixture.listen(fixturePort);
  site = (path) => fixture.url(path);
  check(true, `the fixture site listens (${site('/blsinternational.com/diagnostic')})`);

  const mainPort = await freePort();
  await stub.listen(mainPort);
  trace('stub-main', `listening on ${mainPort}`);

  stubState.payload = packageFor({
    version: SHIPPED_VERSION,
    events: SHIPPED_EVENTS,
    pages: [diagnosticPage(site('/blsinternational.com/diagnostic')), probePage(null)],
    scripts: { probe: PROBE_SCRIPT }
  });
  // The fixture adjustment is NARROW and is asserted, not assumed: the served package carries the SHIPPED
  // schema byte-for-byte, and the shipped page keeps its id, match rule and script name.
  check(
    JSON.stringify(stubState.payload.manifest.schema) === JSON.stringify(shipped.manifest.schema),
    'the served package carries the SHIPPED schema unchanged (events and variables)'
  );
  check(
    stubState.payload.manifest.pages[0]?.id === shipped.manifest.pages[0]?.id &&
      JSON.stringify(stubState.payload.manifest.pages[0]?.match) === JSON.stringify(shipped.manifest.pages[0]?.match) &&
      JSON.stringify(stubState.payload.manifest.pages[0]?.script) === JSON.stringify(shipped.manifest.pages[0]?.script),
    'and the shipped page keeps its id, match rule and script (only its initial target is the fixture site)',
    JSON.stringify(stubState.payload.manifest.pages[0] ?? null).slice(0, 220)
  );

  const localPort = await freePort();
  local = await startLocal({ scratch, port: localPort, trustedKeys, mainPort });
  local.app.sessions.subscribe((event) => {
    if (event?.type === 'session.progress') progressEvents.push(event);
  });
  check(localPort !== 4319, 'the suite never shares a port with an operator server', String(localPort));

  // THE GATE IS OPENED THE OPERATOR'S WAY: sign in against the stub main server FIRST (the same production
  // register path the login screen uses), then let the payload pipeline fetch and commit.
  const signedIn = await local.app.auth.register({ key: 'BLS-LIVE-TEST-KEY', clientId: 'events-test-client' });
  local.app.updates.stop();
  check(signedIn?.state === 'signed_in', 'the local client is signed in against the stub main server', JSON.stringify(signedIn).slice(0, 200));

  const seeded = await local.seed({
    payloadId: PAYLOAD_ID,
    variablePath: 'schema.variables.account.email',
    value: 'diag@example.com'
  });
  check(
    seeded.ok === true,
    'the signed package was verified (SHA-256 + Ed25519) and committed by the production pipeline',
    JSON.stringify(seeded).slice(0, 240)
  );
  check(
    seeded?.payload?.version === SHIPPED_VERSION,
    'and the active version is the shipped diagnostic version',
    String(seeded?.payload?.version)
  );
  const committed = local.app.payloads.active()?.record?.manifest ?? null;
  check(
    JSON.stringify(committed?.schema?.events) === JSON.stringify(SHIPPED_EVENTS),
    'the committed manifest is the event contract the local dispatcher reads',
    JSON.stringify(committed?.schema?.events ?? null).slice(0, 240)
  );

  // ------------------------------------------------------------ [2] real Chrome
  section(2, 'a real Google Chrome loads the extension and synchronizes the 3.1.0 package');

  chromePort = await freePort();
  launcher = launchChrome(chromePath, {
    profileDir: join(scratch, 'profile-events'),
    port: chromePort,
    log: (step, detail) => trace(step, detail)
  });

  const devtools = await devtoolsVersion(chromePort);
  check(/^Chrome\//.test(String(devtools?.Browser)), 'Chrome answered the DevTools endpoint', String(devtools?.Browser));
  check(String(devtools?.Browser).includes(chromeBuild), 'and its build matches the executable', `${devtools?.Browser} / ${chromeBuild}`);

  const chromeExtensionId = await loadExtension(chromePort, extensionRoot);
  check(
    typeof chromeExtensionId === 'string' && chromeExtensionId.length === 32,
    'Chrome installed the unpacked extension',
    String(chromeExtensionId)
  );
  const worker = await workerTarget(chromePort, chromeExtensionId);
  check(worker !== null, 'the MV3 service worker started', worker?.url ?? 'none');

  configured = await configureExtension(chromePort, chromeExtensionId, local.base);
  check(true, `the extension is pointed at this suite's local server (${local.base})`);

  const socket = await until(
    async () => {
      const found = local.sockets().find((entry) => entry.payload?.state === 'synchronized') ?? null;
      if (found) return found;
      await wake(configured.options).catch(() => null);
      return null;
    },
    { timeoutMs: 90000, stepMs: 2500, label: 'the extension socket and payload synchronization' }
  );
  extensionId = socket.extensionId;
  instances.add(extensionId);
  check(/^EXT(-[0-9A-Z]{4}){3}$/.test(extensionId), 'the local server issued an EXT-* identity', extensionId);
  check(
    socket.payload?.version === SHIPPED_VERSION,
    'the real extension holds the 3.1.0 package',
    JSON.stringify(socket.payload ?? null)
  );


  // ------------------------------------------------------------ [3] diagnostic run
  section(3, 'the diagnostic script runs in the page: progress is LOCAL, the report is SERVER');

  const first = await startSession('events-shipped');
  check(first.ok === true, 'a session exists for this Chrome instance', JSON.stringify(first.created ?? null).slice(0, 200));
  check(
    first.started?.body?.ok === true,
    'CONTROL start settled on the real extension',
    JSON.stringify(first.started?.body ?? null).slice(0, 240)
  );
  const opened = first.started?.body?.result?.opened ?? [];
  check(
    opened.some((entry) => String(entry?.url ?? entry).includes('/blsinternational.com/diagnostic')),
    'the extension OPENED the manifest target itself (the diagnostic page)',
    JSON.stringify(opened).slice(0, 240)
  );

  const identity = `${PAYLOAD_ID}@${SHIPPED_VERSION}`;
  const diagnostic = await until(
    async () => recorded('diagnostic').find((entry) => entry.body?.payload === identity) ?? null,
    { timeoutMs: 120000, stepMs: 500, label: 'the diagnostic event at the main server' }
  ).catch(() => null);
  check(
    diagnostic !== null,
    'the LOCAL server forwarded the diagnostic event over the existing main-server path',
    JSON.stringify(diagnostic?.body ?? null).slice(0, 240)
  );

  const body = diagnostic?.body ?? null;
  check(/^EVNT-/.test(String(body?.name)), 'the event carries the client-generated EVNT-* name', String(body?.name));
  check(body?.type === 'diagnostic', 'with type "diagnostic" (declared server)', String(body?.type));
  check(
    /^SESS(-[0-9A-Z]{4}){4}$/.test(String(body?.session)),
    'and the contract session reference of the run',
    String(body?.session)
  );
  check(body?.payload === identity, 'and the payload identity of this version', String(body?.payload));
  check(
    body?.data?.test === 'diagnostic' && body?.data?.source === PAYLOAD_ID && body?.data?.version === SHIPPED_VERSION,
    'the diagnostic report fields survive to the main server',
    JSON.stringify(body?.data ?? null).slice(0, 240)
  );
  check(
    Number.isFinite(body?.data?.summary?.total) && body.data.summary.total >= 1,
    'including the structured summary the script built in the page',
    JSON.stringify(body?.data?.summary ?? null)
  );
  check(
    typeof body?.data?.executionId === 'string' && /^EXEC-/.test(body.data.executionId),
    'with the real run id from the page context',
    String(body?.data?.executionId)
  );

  const stored = await until(
    async () => {
      const progress = progressFor(first.sessionId);
      return progress && typeof progress.status === 'string' ? progress : null;
    },
    { timeoutMs: 60000, stepMs: 400, label: 'the stored session progress' }
  ).catch(() => null);
  check(
    stored !== null,
    'progress was delivered to the LOCAL progress behaviour (the session holds it)',
    JSON.stringify(stored ?? null).slice(0, 240)
  );
  check(announcementsFor(first.sessionId) > 0, 'and published as session.progress for the panel', String(announcementsFor(first.sessionId)));
  check(
    recorded('progress').length === 0,
    'the main server received NO progress event (its declaration is local)',
    String(recorded('progress').length)
  );

  if (stored === null) {
    // DIAGNOSTIC (printed only when the local progress did not arrive): what the manager knows, what a
    // DIRECT call answers, and what the extension itself logged for the notification.
    console.log(
      '  [diag] sessions:',
      JSON.stringify(local.app.sessions.list().map((row) => ({ id: row.id, tabId: row.tabId, state: row.state })))
    );
    console.log('  [diag] start:', JSON.stringify(first.started?.body ?? null).slice(0, 700));
    console.log(
      '  [diag] direct progress:',
      JSON.stringify(
        local.app.sessions.progress({
          extensionId,
          sessionId: first.sessionId,
          executionId: first.executionId,
          data: { status: 'diag direct' }
        })
      )
    );
    for (const line of await workerLog(configured.options).catch(() => [])) {
      console.log(`  [diag] worker ${line.at} ${line.step} ${String(line.detail ?? '').slice(0, 200)}`);
    }
  }


  // ------------------------------------------------------------ [4] per-type sends
  section(4, 'events sent from the page follow their declared delivery (server, off, local)');

  const openedProbe = await local.call('POST', '/api/extension/control', {
    extensionId,
    action: 'open',
    data: { sessionId: first.sessionId, url: site('/ify-event-probe') }
  });
  check(
    openedProbe.body?.ok === true,
    'the probe page was opened through the real CONTROL open action',
    JSON.stringify(openedProbe.body ?? null).slice(0, 200)
  );
  const ready = await probeReady(chromePort).catch(() => null);
  check(ready?.ify === 'object', 'the IFY facade is installed on the probe page', JSON.stringify(ready));

  // SERVER — a type with NO local handler. A stored event proves it was forwarded, not dispatched.
  const beforeServer = recorded('diagnostic').length;
  const probeDiagnostic = await sendFromProbe(chromePort, 'diagnostic', {
    phase: 'probe',
    test: 'diagnostic',
    source: PAYLOAD_ID,
    version: SHIPPED_VERSION,
    at: new Date().toISOString()
  });
  check(probeDiagnostic.ok === true, 'a `server` event resolves in the page', JSON.stringify(probeDiagnostic).slice(0, 220));
  const forwardedProbe = await until(
    async () => (recorded('diagnostic').length > beforeServer ? recorded('diagnostic').at(-1) : null),
    { timeoutMs: 30000, stepMs: 250, label: 'the probe event at the main server' }
  ).catch(() => null);
  check(
    forwardedProbe?.body?.data?.phase === 'probe',
    'and the main server stored it — no local handler was needed or called',
    JSON.stringify(forwardedProbe?.body ?? null).slice(0, 220)
  );

  // OFF — declared off, and NO handler exists for these types.
  for (const type of ['auth', 'book', 'otp']) {
    const before = recorded(type).length;
    const result = await sendFromProbe(chromePort, type, { phase: 'probe', type });
    check(result.ok === true, `an off event (${type}) is acknowledged, without a handler`, JSON.stringify(result).slice(0, 220));
    check(recorded(type).length === before, `and ${type} is not forwarded`, String(recorded(type).length));
  }

  // LOCAL — progress reaches the existing behaviour and never the main server.
  const beforeLocal = recorded('progress').length;
  const localProbe = await sendFromProbe(chromePort, 'progress', {
    status: 'Probe local progress',
    message: 'delivered by the progress handler',
    current: 1,
    total: 4
  });
  check(localProbe.ok === true, 'a progress event is accepted from the page', JSON.stringify(localProbe).slice(0, 220));
  const probeStored = await until(
    async () => {
      const progress = progressFor(first.sessionId);
      return progress?.status === 'Probe local progress' ? progress : null;
    },
    { timeoutMs: 30000, stepMs: 250, label: 'the probe progress on the session' }
  ).catch(() => null);
  check(
    probeStored !== null,
    'and resolved by the handler registered for the type "progress"',
    JSON.stringify(probeStored ?? null).slice(0, 240)
  );
  check(
    recorded('progress').length === beforeLocal,
    'while the main server received nothing for it',
    String(recorded('progress').length)
  );


  // ------------------------------------------------------------ [5] both
  section(5, 'a payload update declaring progress "both" dispatches locally AND forwards');

  await stopSession(first.sessionId);
  const bothPackage = packageFor({
    version: BOTH_VERSION,
    events: eventsWith({ progress: 'both' }),
    pages: [probePage(site('/ify-event-probe')), diagnosticPage(null)],
    scripts: { probe: PROBE_SCRIPT }
  });
  const bothActive = await activate(BOTH_VERSION, bothPackage);
  check(
    bothActive.status?.version === BOTH_VERSION,
    'the local server verified and stored the both-declaration version',
    String(bothActive.status?.version)
  );
  check(
    bothActive.synced?.body?.ok === true,
    'the real extension accepted the PAYLOAD update',
    JSON.stringify(bothActive.synced?.body ?? null).slice(0, 200)
  );
  check(
    bothActive.socket?.payload?.version === BOTH_VERSION,
    'and now holds the updated package',
    String(bothActive.socket?.payload?.version)
  );

  const second = await startSession('events-both');
  check(
    second.ok === true && second.started?.body?.ok === true,
    'a new session started on the updated package',
    JSON.stringify(second.started?.body ?? null).slice(0, 240)
  );
  await probeReady(chromePort).catch(() => null);
  const adopt = await sendFromProbe(chromePort, 'diagnostic', {
    phase: 'both',
    test: 'diagnostic',
    source: PAYLOAD_ID,
    at: new Date().toISOString()
  });
  check(adopt.ok === true, 'a server event from the probe page resolves on the new session', JSON.stringify(adopt).slice(0, 220));

  const beforeBothProgress = recorded('progress').length;
  const beforeBothAnnouncements = announcementsFor(second.sessionId);
  const bothSend = await sendFromProbe(chromePort, 'progress', {
    status: 'Both progress',
    message: 'local and forwarded',
    current: 2,
    total: 3
  });
  check(bothSend.ok === true, 'a `both` progress event is accepted', JSON.stringify(bothSend).slice(0, 220));
  const bothStored = await until(
    async () => {
      const progress = progressFor(second.sessionId);
      return progress?.status === 'Both progress' ? progress : null;
    },
    { timeoutMs: 30000, stepMs: 250, label: 'the both progress on the session' }
  ).catch(() => null);
  check(bothStored !== null, 'it was DISPATCHED LOCALLY (the session holds it)', JSON.stringify(bothStored ?? null).slice(0, 240));
  check(
    announcementsFor(second.sessionId) > beforeBothAnnouncements,
    'and published to the panel as session.progress',
    String(announcementsFor(second.sessionId))
  );
  const bothForwarded = await until(
    async () => {
      const rows = recorded('progress');
      return rows.length > beforeBothProgress ? rows.at(-1) : null;
    },
    { timeoutMs: 30000, stepMs: 250, label: 'the both progress at the main server' }
  ).catch(() => null);
  check(
    bothForwarded?.body?.data?.status === 'Both progress',
    'it was ALSO FORWARDED to the main server',
    JSON.stringify(bothForwarded?.body ?? null).slice(0, 220)
  );
  check(
    bothForwarded?.body?.payload === `${PAYLOAD_ID}@${BOTH_VERSION}`,
    'with the updated payload identity',
    String(bothForwarded?.body?.payload)
  );


  // ------------------------------------------------------------ [6] server + type resolution
  section(6, 'progress declared "server" forwards only; a local type with no handler is refused by its type');

  await stopSession(second.sessionId);
  const serverPackage = packageFor({
    version: SERVER_VERSION,
    events: eventsWith({ progress: 'server', otp: 'local' }),
    pages: [probePage(site('/ify-event-probe')), diagnosticPage(null)],
    scripts: { probe: PROBE_SCRIPT }
  });
  const serverActive = await activate(SERVER_VERSION, serverPackage);
  check(
    serverActive.status?.version === SERVER_VERSION,
    'the local server stored the server-declaration version',
    String(serverActive.status?.version)
  );
  check(
    serverActive.socket?.payload?.version === SERVER_VERSION,
    'and the extension holds it',
    String(serverActive.socket?.payload?.version)
  );

  const third = await startSession('events-server');
  check(
    third.ok === true && third.started?.body?.ok === true,
    'a session started on the server-declaration package',
    JSON.stringify(third.started?.body ?? null).slice(0, 240)
  );
  await probeReady(chromePort).catch(() => null);
  const adoptThird = await sendFromProbe(chromePort, 'diagnostic', {
    phase: 'server',
    test: 'diagnostic',
    source: PAYLOAD_ID,
    at: new Date().toISOString()
  });
  check(adoptThird.ok === true, 'the run is adopted for the probe page', JSON.stringify(adoptThird).slice(0, 220));

  const beforeServerProgress = recorded('progress').length;
  const announcementsBeforeServer = announcementsFor(third.sessionId);
  const progressBeforeServer = progressFor(third.sessionId);
  const forwardedOnly = await sendFromProbe(chromePort, 'progress', {
    status: 'Forward only',
    current: 3,
    total: 3
  });
  check(forwardedOnly.ok === true, 'a `server` progress event is accepted', JSON.stringify(forwardedOnly).slice(0, 220));
  const serverProgress = await until(
    async () => {
      const rows = recorded('progress');
      return rows.length > beforeServerProgress ? rows.at(-1) : null;
    },
    { timeoutMs: 30000, stepMs: 250, label: 'the forwarded progress at the main server' }
  ).catch(() => null);
  check(
    serverProgress?.body?.data?.status === 'Forward only',
    'the main server received the progress event',
    JSON.stringify(serverProgress?.body ?? null).slice(0, 220)
  );
  check(
    serverProgress?.body?.payload === `${PAYLOAD_ID}@${SERVER_VERSION}`,
    'with the server-declaration payload identity',
    String(serverProgress?.body?.payload)
  );
  await sleep(1500);
  check(
    progressFor(third.sessionId) === progressBeforeServer,
    'and the local progress behaviour was NOT invoked (no local dispatch)',
    JSON.stringify(progressFor(third.sessionId))
  );
  check(
    announcementsFor(third.sessionId) === announcementsBeforeServer,
    'no session.progress was published for it',
    String(announcementsFor(third.sessionId))
  );

  // HANDLER RESOLUTION IS BY TYPE: `otp` is declared local here and has NO handler.
  const otpResult = await sendFromProbe(chromePort, 'otp', { phase: 'server', code: '123456' });
  check(
    otpResult.ok === false && otpResult.code === 'handler_missing',
    'a type declared local with no handler is refused by its TYPE (handler_missing)',
    JSON.stringify(otpResult).slice(0, 240)
  );
  check(recorded('otp').length === 0, 'and nothing was forwarded for it', String(recorded('otp').length));

} catch (error) {
  fail += 1;
  results.push({ name: 'the suite itself', status: 'FAIL', detail: String(error?.message ?? error).slice(0, 400) });
  console.log(`  FAIL  the suite threw: ${error?.message ?? error}`);
  console.log(error?.stack ?? '');
  artifacts.write('suite-error.txt', String(error?.stack ?? error));
  try {
    console.log('\n  --- page targets ---');
    for (const target of (await listTargets(chromePort ?? 0)).filter((entry) => entry.type === 'page')) {
      console.log(`  ${target.url}`);
    }
    console.log('  --- local server log (last 20) ---');
    for (const line of (local?.lines ?? []).slice(-20)) console.log(`  ${String(line).slice(0, 240)}`);
  } catch {
    // Diagnostics must never mask the failure.
  }
} finally {
  // ------------------------------------------------------------------ cleanup
  // Only what this suite started: its sessions, its Chrome, its local server, its fixtures. This runs
  // even when a check above threw, so no browser, profile, server or temporary file is left behind.
  for (const sessionId of sessions) await stopSession(sessionId).catch(() => {});
  for (const launcherEntry of [launcher].filter(Boolean)) {
    await closeChrome(launcherEntry.child).catch(() => {});
  }
  await local?.close().catch(() => {});
  await fixture.close().catch(() => {});
  await stub.close().catch(() => {});

  const report = {
    environment: {
      at: startedAt,
      endedAt: new Date().toISOString(),
      chrome: {
        path: chromePath,
        brand,
        version: chromeBuild,
        build: (await devtoolsVersion(chromePort ?? 0).catch(() => null))?.Browser ?? null
      },
      platform: `${process.platform} ${process.arch}`,
      node: process.version,
      extension: { root: extensionRoot, manifestVersion: 3 },
      extensionInstanceIds: [...instances],
      localServer: local?.base ?? null,
      payload: {
        id: PAYLOAD_ID,
        shippedVersion: SHIPPED_VERSION,
        bothVersion: BOTH_VERSION,
        serverVersion: SERVER_VERSION,
        directory: payloadDir
      }
    },
    totals: { passed: pass, failed: fail, blocked: blockedCount, checks: results.length },
    results
  };

  artifacts.write('report.json', report);
  artifacts.write('transcript.log', transcript.join('\n'));
  artifacts.write('local-server.log', (local?.lines ?? []).join('\n'));
  if (launcher) artifacts.write('chrome-0.log', (launcher.output ?? []).join(''));

  console.log('\n=== summary ===================================================');
  console.log(`  chrome: ${brand} ${chromeBuild} (${chromePath})`);
  console.log(`  PASS ${pass}   FAIL ${fail}   BLOCKED ${blockedCount}   (${results.length} checks)`);
  for (const entry of results.filter((item) => item.status !== 'PASS')) {
    console.log(`  ${entry.status}  ${entry.name}${entry.detail ? ` — ${entry.detail}` : ''}`);
  }
  console.log(`\n  artifacts: ${artifacts.root}`);
  console.log(`  report:    ${join(artifacts.root, 'report.json')}`);

  rmSync(scratch, { recursive: true, force: true });

  // 0 only when every check passed. A blocked check is NOT a pass, and a run that never reached the
  // browser exits 2 so a runner can never mistake it for verified real-Chrome behaviour.
  process.exitCode = fail > 0 ? 1 : blockedCount > 0 ? 2 : 0;
}

