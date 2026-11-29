/**
 * LIVE REAL-CHROME TEST: THE `document_start` LANE, with a GENERIC payload.
 *
 * WHAT IS REAL: Chrome, the unpacked `/extension/` build, its service worker, the extension's OWN `Runtime`
 * (imported from the packaged module graph and driven through `chrome.*` directly), `chrome.scripting`
 * registration of the content script, the relay's real `chrome.runtime.Port`, and the real MAIN-world
 * injection of the facade and the payload scripts. WHAT IS A FIXTURE: an HTTP page whose `<head>` blocks for
 * 500 ms, so "the payload ran before the body existed" is observable.
 *
 * WHY THIS SUITE EXISTS: the lane must be proven in a browser, and it must be proven with a payload the
 * extension has never seen. NOTHING here is the BLS payload: the id, the version, the host, the script names
 * and the script bodies are invented by the suite, written into `chrome.storage.local.payloadPackage` (the
 * one key the payload store reads), and the extension derives the content-script patterns from THEM. The
 * second payload replaces the first to prove the registration follows the delivered manifest rather than a
 * list baked into the code.
 *
 * The local server and its socket are deliberately NOT part of this suite: the lane is exercised where it
 * lives (document_start → relay Port → injector), and the socket lane is covered by `live/chrome.test.js`.
 *
 * Run with: node test/live/document-start.test.js
 */

import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { closeChrome, devtoolsVersion, launchChrome, loadExtension, openPage } from './cdp.js';
import { extensionRoot, findChrome, freePort, sleep, until } from './harness.js';

let pass = 0;
let fail = 0;
let blockedCount = 0;
const check = (condition, label, detail = '') => {
  if (condition) pass += 1;
  else fail += 1;
  console.log(`  ${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${String(detail).slice(0, 400)}` : ''}`);
};
const blocked = (label, reason) => {
  blockedCount += 1;
  console.log(`  BLOCKED  ${label} — ${reason}`);
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const chromePath = findChrome();
if (!chromePath) {
  console.log('  FAIL  Chrome was not found: set CHROME_EXECUTABLE_PATH to its executable');
  process.exit(1);
}

/**
 * THE TARGET SITE.
 *
 *   /slow   a page whose HEAD blocks on a 500 ms script: at payload time `document.body` is still null
 *   /plain  an ordinary page, reached on the OTHER host name so it cannot match the first payload
 *   /block  the 500 ms script itself
 */
const site = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
  if (path === '/block.js' || path === '/defer.js') {
    // A slow script: SYNCHRONOUS on /slow (it blocks the parser) and DEFERRED on /plain (it only delays
    // DOMContentLoaded, so the document stays `loading` with its body already parsed).
    const wait = path === '/defer.js' ? 400 : 500;
    return setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' });
      res.end('/* a slow script */');
    }, wait);
  }
  if (path === '/slow' || path === '/plain') {
    const name = path.slice(1);
    /**
     * THE PAGE'S OWN FIRST SCRIPT, and it is deliberately slow: it marks that it started and then BUSY-LOOPS,
     * so a payload that ran before it can prove it (`window.__pageScriptStarted` is still undefined) without
     * depending on sub-millisecond timing.
     */
    const first =
      '<script>window.__pageScriptStarted = true;' +
      ' var __from = performance.now(); var __spin = 0;' +
      ' while (performance.now() - __from < 150) { __spin += 1; }' +
      ' window.__spin = __spin > 0;</script>';
    const marker =
      `<h1 id="title">${name}</h1>` +
      '<script>window.__page = { at: Math.round(performance.now() * 1000) / 1000, readyState: document.readyState };' +
      ' addEventListener("DOMContentLoaded", function () {' +
      ' window.__page.dcl = Math.round(performance.now() * 1000) / 1000; });</script>';
    const body =
      '<!doctype html><html><head><meta charset="utf-8"><title>' +
      name +
      '</title>' +
      first +
      (path === '/slow' ? '<script src="/block.js"></script>' : '<script defer src="/defer.js"></script>') +
      '</head><body>' +
      marker +
      '</body></html>';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(body);
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  return res.end('not found');
});

const sitePort = await freePort();
await new Promise((resolveListen) => site.listen(sitePort, '127.0.0.1', resolveListen));
const slowUrl = `http://127.0.0.1:${sitePort}/slow`;
const plainHostUrl = `http://127.0.0.1:${sitePort}/plain`;
const plainUrl = `http://localhost:${sitePort}/plain`;

/** Payload A's script: it records what the DOCUMENT looked like at the moment it ran. */
const ALPHA = `
  window.__probe = window.__probe || { runs: 0 };
  window.__probe.runs += 1;
  window.__probe.payload = 'probe-alpha';
  window.__probe.ify = typeof window.IFY;
  window.__probe.readyState = document.readyState;
  window.__probe.at = Math.round(performance.now() * 1000) / 1000;
  window.__probe.hasBody = Boolean(document.body);
  window.__probe.hasTitle = Boolean(document.getElementById('title'));
  window.__probe.pageScriptStarted = window.__pageScriptStarted === true;
  window.__probe.href = location.href;
`;

/** Payload B's script: a different payload id, a different host, different work. */
const ZETA = `
  window.__zeta = window.__zeta || { runs: 0 };
  window.__zeta.runs += 1;
  window.__zeta.payload = 'probe-zeta';
  window.__zeta.ify = typeof window.IFY;
  window.__zeta.readyState = document.readyState;
  window.__zeta.at = Math.round(performance.now() * 1000) / 1000;
  window.__zeta.pageScriptStarted = window.__pageScriptStarted === true;
  window.__zeta.href = location.href;
`;

/** The record shape `payload/Store.js` reads — nothing about the extension is involved in building it. */
const record = ({ id, version, match, script, source }) => ({
  payloadId: id,
  version,
  manifest: {
    id,
    version,
    engine: '1.0.0',
    schema: { events: [] },
    pages: [{ id: `${id}-page`, match: [match], script: [script] }]
  },
  scripts: { [script]: source },
  hashes: {},
  signature: null,
  receivedAt: new Date().toISOString()
});

const payloadA = record({ id: 'probe-alpha', version: '1.2.3', match: '127.0.0.1', script: 'alpha', source: ALPHA });
const payloadB = record({ id: 'probe-zeta', version: '9.9.9', match: 'localhost', script: 'zeta', source: ZETA });


const scratch = mkdtempSync(join(tmpdir(), 'ify-document-start-'));
const port = await freePort();
const launcher = launchChrome(chromePath, {
  profileDir: join(scratch, 'profile'),
  port,
  log: (step, detail) => console.log(`  [chrome] ${step} ${String(detail ?? '').slice(0, 200)}`)
});

let hostCdp = null;
let tabId = null;

/** Evaluates one expression in the extension context this suite drives (the options page). */
const inHost = (expression) => hostCdp.evaluate(expression);

/** JSON out of the worker, or null. */
const workerJson = async (expression) => {
  const answer = await inHost(expression);
  if (answer.ok !== true) {
    console.log(`  [worker] evaluation failed: ${String(answer.error ?? 'unknown').slice(0, 600)}`);
    return null;
  }
  if (typeof answer.value !== 'string') {
    console.log(`  [worker] not a JSON string: ${JSON.stringify(answer.value).slice(0, 600)}`);
    return null;
  }
  try {
    return JSON.parse(answer.value);
  } catch (error) {
    console.log(`  [worker] unparsable: ${String(error?.message ?? error)} ${answer.value.slice(0, 400)}`);
    return null;
  }
};

/**
 * BOOTS A SECOND `Runtime` INSIDE THE EXTENSION'S OWN WORKER.
 *
 * It is the packaged class (`core/Runtime.js`), constructed with the real `chrome`, so the lane, the bridge,
 * the injector, the facade and the scripts are the shipping implementation. Its status sink is recorded into
 * `globalThis.__ds.seen` instead of being sent over the socket, because this suite has no local server.
 */
const boot = (payloadRecord) => `(async () => {
  const base = 'chrome-extension://' + chrome.runtime.id + '/';
  const { Runtime } = await import(base + 'core/Runtime.js');
  await chrome.storage.local.set({ payloadPackage: ${JSON.stringify(payloadRecord)} });
  const runtime = new Runtime({ chrome });
  runtime.install();
  runtime.store.package = null;
  runtime.store.hydrated = false;
  await runtime.store.hydrate();
  const seen = [];
  runtime.dispatcher.status = (state, details) => { seen.push({ state: state, details: details || {} }); return { ok: true }; };
  runtime.registry.bind({ sessionId: 'SESSION-DS-PROBE', executionId: 'EXEC-DS-PROBE-0001', agreement: [] });
  runtime.registry.observing = true;
  runtime.observer.start();
  const armed = await runtime.injector.arm();
  globalThis.__ds = { runtime: runtime, seen: seen };
  return JSON.stringify({ armed: armed, stored: (await runtime.sync.status()).payloadId });
})()`;

/** Swaps the stored package for a different one and re-arms the lane from ITS manifest. */
const swap = (payloadRecord) => `(async () => {
  await chrome.storage.local.set({ payloadPackage: ${JSON.stringify(payloadRecord)} });
  const runtime = globalThis.__ds.runtime;
  runtime.store.package = null;
  runtime.store.hydrated = false;
  await runtime.store.hydrate();
  return JSON.stringify(await runtime.injector.arm());
})()`;

/** The dynamic content script Chrome actually holds right now. */
const registration = () =>
  workerJson(`chrome.scripting.getRegisteredContentScripts({ ids: ['ifyPageRelay'] }).then((rows) => JSON.stringify(rows))`);

/** What the page itself recorded (read through the real worker, in the page's MAIN world). */
const readPage = (id) =>
  workerJson(
    `chrome.scripting.executeScript({ target: { tabId: ${Number(id)} }, world: 'MAIN', func: function () {` +
      ` return JSON.stringify({ probe: window.__probe || null, zeta: window.__zeta || null, page: window.__page || null });` +
      ` } }).then((rows) => (rows && rows[0] ? rows[0].result : null)).catch(() => null)`
  );

/** The statuses this runtime recorded for one url fragment. */
const statusesFor = (fragment) =>
  workerJson(
    `(function () { var seen = (globalThis.__ds && globalThis.__ds.seen) || [];` +
      ` return JSON.stringify(seen.filter(function (entry) {` +
      ` return String((entry.details && entry.details.url) || '').indexOf(${JSON.stringify(fragment)}) >= 0; })); })()`
  );

/**
 * OPENS CHROME'S "Allow User Scripts" GATE FOR THIS EXTENSION — the operator's own switch, driven the way the
 * operator drives it (`chrome://extensions` → Details → Allow User Scripts). Chrome 138+ exposes
 * `chrome.userScripts` only after this is on, and the extension's page-world lane cannot exist without it.
 */
async function allowUserScripts(port, extensionId) {
  const admin = await openPage(port, `chrome://extensions/?id=${extensionId}`);
  await sleep(1200);
  const clicked = await admin.cdp.evaluate(`(() => {
    const seen = new Set();
    const find = (root, depth) => {
      if (!root || depth > 12) return null;
      for (const node of root.querySelectorAll('*')) {
        if (seen.has(node)) continue;
        seen.add(node);
        if (node.id === 'allow-user-scripts') return node;
        if (node.shadowRoot) {
          const found = find(node.shadowRoot, depth + 1);
          if (found) return found;
        }
      }
      return null;
    };
    const row = find(document, 0);
    if (!row) return JSON.stringify({ found: false });
    const toggle = row.shadowRoot ? row.shadowRoot.querySelector('cr-toggle') : null;
    if (!toggle) return JSON.stringify({ found: true, clicked: false });
    if (toggle.checked !== true) toggle.click();
    return JSON.stringify({ found: true, clicked: toggle.checked === true });
  })()`);
  admin.cdp.close();
  await sleep(900);
  try {
    return JSON.parse(clicked.value ?? 'null');
  } catch {
    return null;
  }
}


try {
  section(1, 'a real Chrome installs the unpacked extension and starts its worker');
  await devtoolsVersion(port);
  const extensionId = await loadExtension(port, extensionRoot);
  check(typeof extensionId === 'string' && extensionId.length === 32, 'the extension is installed', String(extensionId));

  /**
   * THE EXTENSION CONTEXT THIS SUITE DRIVES: the extension's OWN options page.
   *
   * It exposes the same `chrome.*` surface as the worker (`scripting`, `tabs`, `storage`, `runtime`) and it is
   * the one extension context where a dynamic `import()` of the packaged modules is allowed — `import()` is
   * disallowed in a `ServiceWorkerGlobalScope` by the HTML specification. Keeping the page open also keeps
   * the MV3 worker alive, exactly as an operator watching a run would.
   */
  const gate = await allowUserScripts(port, extensionId);
  check(gate?.found === true, 'the "Allow User Scripts" gate exists for this extension', JSON.stringify(gate));

  const options = await openPage(port, `chrome-extension://${extensionId}/options/options.html`);
  hostCdp = options.cdp;
  await hostCdp.send('Runtime.enable');
  const ready = await until(
    async () => {
      const answer = await hostCdp.evaluate(
        'typeof chrome !== "undefined" && !!chrome.scripting && !!chrome.tabs && !!chrome.storage'
      );
      return answer.ok === true && answer.value === true ? true : null;
    },
    { timeoutMs: 20000, stepMs: 200, label: 'the extension options page APIs' }
  ).catch(() => null);
  check(ready === true, 'the options page is a live extension context');

  const api = await workerJson(
    `JSON.stringify({ userScripts: typeof chrome.userScripts, register: typeof chrome.userScripts?.register })`
  );
  const worldReady = api?.register === 'function';
  if (worldReady) check(true, 'chrome.userScripts is available, so the payload can run at document_start', JSON.stringify(api));
  else blocked('chrome.userScripts is available', JSON.stringify(api));

  section(2, 'the lane is registered FROM THE DELIVERED MANIFEST (no payload is hard-coded)');
  const booted = await workerJson(boot(payloadA));
  check(booted?.armed?.ok === true, 'a generic payload was stored and the lane armed', JSON.stringify(booted));
  check(booted?.stored === 'probe-alpha', 'the stored package is the one this suite delivered', String(booted?.stored));

  const armed = await registration();
  const lane = Array.isArray(armed) ? armed[0] : null;
  check(lane?.id === 'ifyPageRelay', 'exactly one dynamic content script is registered', JSON.stringify(armed));
  check(lane?.runAt === 'document_start', 'at document_start', String(lane?.runAt));
  check(lane?.world === 'ISOLATED' && lane?.allFrames === true, 'ISOLATED world, every frame');
  check(lane?.js?.[0] === 'bridge/Relay.js', 'the file is the relay', JSON.stringify(lane?.js));
  check(
    Array.isArray(lane?.matches) && lane.matches.join(',') === '*://127.0.0.1/*',
    'and the pattern came from THIS payload host, not from a baked-in list',
    JSON.stringify(lane?.matches)
  );

  const world = booted?.armed?.world ?? null;
  const registeredWorld = worldReady
    ? await workerJson(
        `chrome.userScripts.getScripts().then((rows) => JSON.stringify(rows.map((row) => ({` +
          ` id: row.id, matches: row.matches, runAt: row.runAt, world: row.world,` +
          ` code: row.js && row.js[0] && typeof row.js[0].code === 'string' ? row.js[0].code.length : 0 }))))`
      )
    : null;
  const worldLane = (Array.isArray(registeredWorld) ? registeredWorld : []).find((row) => String(row.id).startsWith('ifyEarly_')) ?? null;
  if (worldReady) {
    check(world?.ok === true, 'the PAGE-WORLD lane was armed from the same manifest', JSON.stringify(world));
    check(worldLane !== null, 'and Chrome holds the registered code', JSON.stringify(registeredWorld));
    check(worldLane?.runAt === 'document_start', 'at document_start', String(worldLane?.runAt));
    check(worldLane?.world === 'MAIN', 'in the MAIN world (the payload’s own code, not a relay)', String(worldLane?.world));
    check(
      Array.isArray(worldLane?.matches) && worldLane.matches.join(',') === '*://127.0.0.1/*',
      'for THIS payload host',
      JSON.stringify(worldLane?.matches)
    );
    check(Number(worldLane?.code) > 200, 'carrying the payload’s source and the facade', String(worldLane?.code));
  } else {
    blocked('the page-world lane is registered', `chrome.userScripts: ${JSON.stringify(api)}`);
  }

  section(3, 'the RELAY reaches the document at document_start — measured by the page itself');
  const blank = await workerJson(`chrome.tabs.create({ url: 'about:blank', active: true }).then((tab) => JSON.stringify({ id: tab.id }))`);
  tabId = blank?.id ?? null;
  check(Number.isInteger(tabId), 'a tab was opened on about:blank (no lane, nothing to match)', JSON.stringify(blank));
  const claimed = await workerJson(
    `Promise.resolve(globalThis.__ds.runtime.registry.claim(${Number(tabId)}, 'SESSION-DS-PROBE')).then((entry) => JSON.stringify(entry || null))`
  );
  check(claimed !== null, 'the session claimed the tab BEFORE the navigation', JSON.stringify(claimed));

  const navigated = await inHost(
    `chrome.tabs.update(${Number(tabId)}, { url: ${JSON.stringify(slowUrl)} }).then((tab) => tab.id).catch((error) => String(error?.message ?? error))`
  );
  check(navigated.ok === true, 'the tab navigated to the slow fixture page', JSON.stringify(navigated));

  const completed = await until(
    async () => {
      const entries = await statusesFor('/slow');
      return (entries ?? []).find((entry) => entry.state === 'injection.completed') ?? null;
    },
    { timeoutMs: 20000, stepMs: 150, label: 'the document_start injection' }
  ).catch(() => null);

  check(completed !== null, 'the payload was injected', JSON.stringify(completed));
  check(completed?.details?.mode === 'bridge' && completed?.details?.ify === true, 'through the page bridge, with IFY');
  check(completed?.details?.scripts?.includes('alpha'), 'the manifest script ran', JSON.stringify(completed?.details?.scripts));

  /** The relay's own arrival report, kept on the bridge session. */
  const session = await workerJson(
    `(function () { var sessions = globalThis.__ds.runtime.bridge.state().sessions;` +
      ` var mine = sessions.filter(function (entry) { return entry.tabId === ${Number(tabId)}; });` +
      ` return JSON.stringify(mine[0] || null); })()`
  );
  check(session?.documentId?.length > 8, 'the relay bound the document Chrome named', JSON.stringify(session));
  check(session?.readyState === 'loading', 'the relay reported a document that was still LOADING', String(session?.readyState));
  check(
    Number.isFinite(session?.readyAt) && session.readyAt < 500,
    'and it arrived BEFORE the 500 ms parser block ended — this is document_start',
    JSON.stringify({ readyAt: session?.readyAt })
  );

  section(4, 'the PAYLOAD starts at document_start too — inside <head>, before the page own scripts');
  await sleep(800); // the 500 ms block ends and the page's own script runs
  const pageSlow = await readPage(tabId);
  check(pageSlow?.probe?.payload === 'probe-alpha', 'the delivered script ran', JSON.stringify(pageSlow?.probe ?? null));
  check(pageSlow?.probe?.readyState === 'loading', 'while the document was still LOADING', String(pageSlow?.probe?.readyState));
  check(pageSlow?.probe?.hasBody === false, 'with NO body yet: it ran inside <head>', JSON.stringify(pageSlow?.probe ?? null));
  check(
    Number.isFinite(pageSlow?.probe?.at) && pageSlow.probe.at < 500,
    'before the 500 ms parser block ended',
    JSON.stringify({ probeAt: pageSlow?.probe?.at })
  );
  check(
    Number.isFinite(pageSlow?.page?.at) && pageSlow.probe.at < pageSlow.page.at,
    'and BEFORE the page own script',
    JSON.stringify({ probeAt: pageSlow?.probe?.at, pageAt: pageSlow?.page?.at })
  );
  if (worldReady) {
    check(
      pageSlow?.probe?.pageScriptStarted === false,
      'and BEFORE THE PAGE’S OWN FIRST SCRIPT — this is literal document_start',
      JSON.stringify({ pageScriptStarted: pageSlow?.probe?.pageScriptStarted, probeAt: pageSlow?.probe?.at })
    );
    check(
      Number.isFinite(pageSlow?.probe?.at) && pageSlow.probe.at < 150,
      'inside the page’s own 150 ms first script',
      String(pageSlow?.probe?.at)
    );
    const laneUsed = completed?.details?.early ?? null;
    check(laneUsed?.lane === 'userScripts', 'and the injection reports the lane that ran it', JSON.stringify(laneUsed));
  } else {
    blocked('the payload ran before the page’s own first script', 'chrome.userScripts was not available');
  }

  section(5, 'and before DOMContentLoaded on a page that is not parser-blocked');
  await inHost(`chrome.tabs.update(${Number(tabId)}, { url: ${JSON.stringify(plainHostUrl)} }).then(() => true)`);
  const plainDone = await until(
    async () => {
      const entries = (await statusesFor('/plain')) ?? [];
      return entries.find((entry) => entry.state === 'injection.completed') ?? null;
    },
    { timeoutMs: 20000, stepMs: 100, label: 'the plain page injection' }
  ).catch(() => null);
  check(plainDone !== null, 'the payload was injected on the second page', JSON.stringify(plainDone));

  const pageP = await readPage(tabId);
  check(pageP?.probe?.payload === 'probe-alpha', 'the delivered script ran', JSON.stringify(pageP?.probe ?? null));
  check(pageP?.probe?.readyState !== 'complete', 'before the document finished loading', String(pageP?.probe?.readyState));
  check(
    Number.isFinite(pageP?.page?.dcl) && pageP?.probe?.at < pageP.page.dcl,
    'and BEFORE DOMContentLoaded — the 400 ms deferred script had not run yet',
    JSON.stringify({ probeAt: pageP?.probe?.at, dcl: pageP?.page?.dcl, pageAt: pageP?.page?.at })
  );
  check(pageP?.probe?.runs === 1, 'exactly once', String(pageP?.probe?.runs));

  section(6, 'the observer signal for the same document is a duplicate, never a second run');
  const slowStatuses = (await statusesFor('/slow')) ?? [];
  check(
    slowStatuses.some((entry) => entry.state === 'injection.skipped'),
    'the later onCommitted signal was refused as a duplicate',
    JSON.stringify(slowStatuses.map((entry) => entry.state))
  );
  check(
    slowStatuses.filter((entry) => entry.state === 'injection.completed').length === 1,
    'and that document was injected once, not twice',
    JSON.stringify(slowStatuses.filter((entry) => entry.state === 'injection.completed').length)
  );

  section(7, 'a page outside the payload host is not touched at all');
  await inHost(`chrome.tabs.update(${Number(tabId)}, { url: ${JSON.stringify(plainUrl)} }).then(() => true)`);
  await sleep(1200);
  const pageOther = await readPage(tabId);
  check(pageOther?.probe === null && pageOther?.zeta === null, 'nothing ran on the other host', JSON.stringify(pageOther));
  const plainCompleted = ((await statusesFor('localhost')) ?? []).filter((entry) => entry.state === 'injection.completed');
  check(plainCompleted.length === 0, 'and no injection was reported for it', JSON.stringify(plainCompleted.length));

  section(8, 'a DIFFERENT delivered payload replaces the lane — nothing is hard-coded');
  const swapped = await workerJson(swap(payloadB));
  check(swapped?.ok === true, 'the second payload armed the lane', JSON.stringify(swapped));
  const laneB = ((await registration()) ?? [])[0] ?? null;
  check(
    laneB?.matches?.join(',') === '*://localhost/*',
    'the pattern FOLLOWED the new manifest host',
    JSON.stringify({ before: lane?.matches ?? null, after: laneB?.matches ?? null })
  );

  await inHost(`chrome.tabs.update(${Number(tabId)}, { url: ${JSON.stringify(plainUrl)} }).then(() => true)`);
  const doneB = await until(
    async () => {
      const entries = (await statusesFor('localhost')) ?? [];
      return entries.find((entry) => entry.state === 'injection.completed' && entry.details?.scripts?.includes('zeta')) ?? null;
    },
    { timeoutMs: 20000, stepMs: 150, label: 'the second payload injection' }
  ).catch(() => null);
  check(doneB !== null, 'the second payload ran on its own host', JSON.stringify(doneB));
  check(doneB?.details?.readyState === 'loading', 'while that document was still loading', String(doneB?.details?.readyState));
  const pageB = await readPage(tabId);
  check(pageB?.zeta?.payload === 'probe-zeta', 'the page names the payload that actually ran', JSON.stringify(pageB?.zeta ?? null));
  check(pageB?.zeta?.ify === 'object' && pageB?.zeta?.runs === 1, 'with IFY installed, exactly once', JSON.stringify(pageB?.zeta ?? null));
  check(pageB?.probe === null, 'and the replaced payload did not run there');

  section(9, 'the lane goes away with the payload');
  const reset = await workerJson(`Promise.resolve(globalThis.__ds.runtime.injector.reset('suite-ended')).then((r) => JSON.stringify(r))`);
  check(reset?.ok === true, 'the runtime reset', JSON.stringify(reset));
  const afterReset = await registration();
  check(Array.isArray(afterReset) && afterReset.length === 0, 'and Chrome holds no dynamic content script any more', JSON.stringify(afterReset));
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite threw: ${error?.message ?? error}`);
  console.log(error?.stack ?? '');
} finally {
  try {
    if (hostCdp && Number.isInteger(tabId)) await inHost(`chrome.tabs.remove(${Number(tabId)}).catch(() => null)`);
  } catch {
    // The tab may be gone.
  }
  try {
    if (hostCdp) await inHost(`chrome.scripting.unregisterContentScripts({ ids: ['ifyPageRelay'] }).catch(() => null)`);
  } catch {
    // The lane may already be gone.
  }
  try {
    if (hostCdp) await inHost(`chrome.userScripts.unregister().catch(() => null)`);
  } catch {
    // The page-world lane may already be gone (or the API was never available).
  }
  hostCdp?.close();
  await closeChrome(launcher.child).catch(() => {});
  await new Promise((resolveClose) => site.close(resolveClose));
  rmSync(scratch, { recursive: true, force: true });

  console.log('\n=== summary ===================================================');
  console.log(`  PASS ${pass}   FAIL ${fail}   BLOCKED ${blockedCount}`);
  process.exitCode = fail === 0 ? 0 : 1;
}

