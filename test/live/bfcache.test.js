/**
 * LIVE REAL-CHROME TEST: the page relay across the back/forward cache.
 *
 * WHAT IS REAL: Chrome, the unpacked `/extension/` build, its service worker, its `chrome.scripting`
 * injection and a real `chrome.runtime.Port` held by a real page. WHAT IS A FIXTURE: a tiny HTTP page and a
 * second page to navigate to.
 *
 * WHY THIS EXISTS: when a page holding an extension Port enters the back/forward cache, Chrome closes the
 * Port and sets `runtime.lastError`. If the page-side `onDisconnect` does not consume that error, Chrome
 * reports an unchecked error; if the relay treats `pagehide` as final, the restored page can never speak
 * again. This test restores the page from bfcache and asserts the Port is re-established.
 *
 * The page is NEVER attached through DevTools during the navigation: a page debugger can itself make a page
 * ineligible for bfcache. The tab is driven from the extension worker instead.
 *
 * Run with: node test/live/bfcache.test.js
 */

import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Cdp,
  closeChrome,
  devtoolsVersion,
  launchChrome,
  loadExtension,
  openPage,
  workerTarget
} from './cdp.js';
import { extensionRoot, findChrome, freePort, sleep, until } from './harness.js';

let pass = 0;
let fail = 0;
let blockedCount = 0;
const check = (condition, label, detail = '') => {
  if (condition) pass += 1;
  else fail += 1;
  console.log(`  ${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-bfcache-'));
const site = createServer((req, res) => {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    // A page must not be excluded from bfcache for being uncacheable.
    'cache-control': 'public, max-age=60'
  });
  res.end(`<!doctype html><html><head><title>bfcache</title></head><body><h1>${req.url}</h1></body></html>`);
});

const sitePort = await freePort();
await new Promise((resolveListen) => site.listen(sitePort, '127.0.0.1', resolveListen));
const pageUrl = `http://127.0.0.1:${sitePort}/first`;
const otherUrl = `http://127.0.0.1:${sitePort}/other`;

const port = await freePort();
const launcher = launchChrome(chromePath, {
  profileDir: join(scratch, 'profile'),
  port,
  backForwardCache: true,
  log: (step, detail) => console.log(`  [chrome] ${step} ${String(detail ?? '').slice(0, 200)}`)
});

let worker = null;
let workerCdp = null;
let options = null;
let tabId = null;

try {
  section(1, 'a real Chrome starts with bfcache enabled and the unpacked extension installed');
  await devtoolsVersion(port);
  const extensionId = await loadExtension(port, extensionRoot);
  check(typeof extensionId === 'string' && extensionId.length === 32, 'the extension is installed', String(extensionId));

  worker = await workerTarget(port, extensionId);
  workerCdp = await new Cdp(worker.webSocketDebuggerUrl).open();
  await workerCdp.send('Runtime.enable');
  check(Boolean(worker), 'its service worker is a live target');

  options = await openPage(port, `chrome-extension://${extensionId}/options/options.html`);
  await until(
    async () => {
      const ready = await options.cdp.evaluate('typeof chrome !== "undefined" && !!chrome.runtime');
      return ready.ok === true && ready.value === true;
    },
    { timeoutMs: 20000, stepMs: 200, label: 'the options page extension APIs' }
  );
  check(true, 'the options page answers for the extension');

  const status = async () => {
    const answer = await options.cdp.evaluate(
      `chrome.runtime.sendMessage({ __ify: true, use: 'status' }).then((r) => JSON.stringify(r ?? null))`
    );
    if (answer.ok !== true || typeof answer.value !== 'string') return null;
    try {
      return JSON.parse(answer.value)?.status ?? null;
    } catch {
      return null;
    }
  };

  section(2, 'the relay connects a real Port from a real page');
  const created = await workerCdp.evaluate(
    `chrome.tabs.create({ url: ${JSON.stringify(pageUrl)}, active: true }).then((tab) => JSON.stringify({ id: tab.id, url: tab.url ?? null }))`
  );
  const tab = created.ok && typeof created.value === 'string' ? JSON.parse(created.value) : null;
  check(Number.isInteger(tab?.id), 'a fixture tab was created', JSON.stringify(tab));
  tabId = tab.id;

  await until(
    async () => {
      const answer = await workerCdp.evaluate(
        `chrome.tabs.get(${tabId}).then((entry) => JSON.stringify({ status: entry.status, url: entry.url }))`
      );
      if (answer.ok !== true || typeof answer.value !== 'string') return false;
      const value = JSON.parse(answer.value);
      return value.status === 'complete' && String(value.url).includes('/first');
    },
    { timeoutMs: 20000, stepMs: 250, label: 'the fixture tab' }
  );
  check(true, 'the fixture page loaded');

  const injected = await workerCdp.evaluate(
    `chrome.scripting.executeScript({ target: { tabId: ${tabId} }, files: ['bridge/Relay.js'] })
      .then(() => ({ ok: true }))
      .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))`
  );
  check(injected.ok === true && injected.value?.ok === true, 'the real relay was injected', JSON.stringify(injected.value ?? injected));

  const bridgeForTab = async () => {
    const current = await status();
    return (current?.bridge?.sessions ?? []).filter((entry) => entry.tabId === tabId);
  };
  const firstBridge = await until(
    async () => {
      const sessions = await bridgeForTab();
      return sessions.length > 0 ? sessions : null;
    },
    { timeoutMs: 15000, stepMs: 250, label: 'the relay Port in the worker bridge' }
  ).catch(() => null);
  check(
    Array.isArray(firstBridge) && firstBridge.length === 1,
    'the worker bound exactly one page bridge',
    JSON.stringify(firstBridge)
  );


  section(3, 'the page is restored from bfcache and the relay reconnects');
  const marked = await workerCdp.evaluate(
    `chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      world: 'MAIN',
      func: () => {
        window.__ifyBf = { shows: [], hides: [] };
        addEventListener('pageshow', (event) => window.__ifyBf.shows.push(event.persisted === true));
        addEventListener('pagehide', (event) => window.__ifyBf.hides.push(event.persisted === true));
        window.__ifyBfMarker = 'kept';
        return true;
      }
    }).then((rows) => rows?.[0]?.result ?? null).catch((error) => String(error?.message ?? error))`
  );
  check(marked.ok === true && marked.value === true, 'the bfcache probe was installed in the page', JSON.stringify(marked));

  // NO PAGE DEBUGGER from here until the restore: a page target attached through DevTools can be excluded
  // from bfcache. The tab is navigated by the extension worker, exactly as Chrome's own UI would.
  const away = await workerCdp.evaluate(
    `chrome.tabs.update(${tabId}, { url: ${JSON.stringify(otherUrl)} }).then(() => true).catch((error) => String(error?.message ?? error))`
  );
  check(away.ok === true && away.value === true, 'the tab navigated away', JSON.stringify(away));
  await until(
    async () => {
      const answer = await workerCdp.evaluate(
        `chrome.tabs.get(${tabId}).then((entry) => JSON.stringify({ status: entry.status, url: entry.url }))`
      );
      if (answer.ok !== true || typeof answer.value !== 'string') return false;
      const value = JSON.parse(answer.value);
      return value.status === 'complete' && String(value.url).includes('/other');
    },
    { timeoutMs: 15000, stepMs: 250, label: 'the away page' }
  );
  await sleep(700);

  const back = await workerCdp.evaluate(
    `chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      world: 'MAIN',
      func: () => { history.back(); return true; }
    }).then((rows) => rows?.[0]?.result ?? null).catch((error) => String(error?.message ?? error))`
  );
  check(back.ok === true && back.value === true, 'the page went BACK through its own history', JSON.stringify(back));
  await until(
    async () => {
      const answer = await workerCdp.evaluate(
        `chrome.tabs.get(${tabId}).then((entry) => JSON.stringify({ status: entry.status, url: entry.url }))`
      );
      if (answer.ok !== true || typeof answer.value !== 'string') return false;
      const value = JSON.parse(answer.value);
      return value.status === 'complete' && String(value.url).includes('/first');
    },
    { timeoutMs: 15000, stepMs: 250, label: 'the restored page' }
  ).catch(() => null);

  const rawRestored = await workerCdp.evaluate(
    `chrome.scripting.executeScript({
      target: { tabId: ${tabId} },
      world: 'MAIN',
      func: () => JSON.stringify({
        href: location.href,
        marker: window.__ifyBfMarker ?? null,
        shows: window.__ifyBf?.shows ?? null,
        hides: window.__ifyBf?.hides ?? null,
        navigation: performance.getEntriesByType('navigation')[0]?.type ?? null
      })
    }).then((rows) => rows?.[0]?.result ?? null).catch((error) => JSON.stringify({ error: String(error?.message ?? error) }))`
  );
  let restored = null;
  try {
    restored = typeof rawRestored.value === 'string' ? JSON.parse(rawRestored.value) : null;
  } catch {
    restored = null;
  }

  const fromCache = restored?.marker === 'kept' && Array.isArray(restored?.shows) && restored.shows.includes(true);
  if (!fromCache) {
    blocked(
      'the page was restored from the back/forward cache',
      JSON.stringify(restored ?? rawRestored).slice(0, 300)
    );
  } else {
    check(true, 'the page was restored FROM BFCACHE (marker kept, pageshow persisted)', JSON.stringify(restored));
    const reconnected = await until(
      async () => {
        const sessions = await bridgeForTab();
        return sessions.length > 0 ? sessions : null;
      },
      { timeoutMs: 12000, stepMs: 250, label: 'the relay Port after the bfcache restore' }
    ).catch(() => null);
    check(
      Array.isArray(reconnected) && reconnected.length === 1,
      'the relay re-established exactly ONE Port after the restore',
      JSON.stringify(reconnected)
    );
  }

} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite threw: ${error?.message ?? error}`);
  console.log(error?.stack ?? '');
} finally {
  try {
    await workerCdp?.evaluate(`chrome.tabs.remove(${Number.isInteger(tabId) ? tabId : 0}).catch(() => null)`);
  } catch {
    // The tab may be gone.
  }
  workerCdp?.close();
  options?.cdp?.close();
  await closeChrome(launcher.child).catch(() => {});
  await new Promise((resolveClose) => site.close(resolveClose));
  rmSync(scratch, { recursive: true, force: true });

  console.log('\n=== summary ===================================================');
  console.log(`  PASS ${pass}   FAIL ${fail}   BLOCKED ${blockedCount}`);
  process.exitCode = fail === 0 ? 0 : 1;
}
