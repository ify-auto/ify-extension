/**
 * Runs every suite in its own process and reports the result.
 *
 *   node test/run-all.js            every suite that does NOT need Chrome
 *   node test/run-all.js unit       the unit suites (no browser, no socket)
 *   node test/run-all.js contract   the WebSocket contract suite (a real listener, a real socket)
 *   node test/run-all.js live       REAL Chrome: the server-side preflight and the live suite
 *
 * A suite is listed here only if it really runs. Nothing is "assumed" to pass, and a suite that fails is
 * reported with its exit code instead of being skipped.
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

export const SUITES = Object.freeze([
  { name: 'unit/protocol', file: 'unit/protocol.test.js', group: 'unit' },
  { name: 'unit/manifest', file: 'unit/manifest.test.js', group: 'unit' },
  { name: 'unit/payload', file: 'unit/payload.test.js', group: 'unit' },
  { name: 'unit/router', file: 'unit/router.test.js', group: 'unit' },
  { name: 'unit/engine', file: 'unit/engine.test.js', group: 'unit' },
  { name: 'unit/bridge', file: 'unit/bridge.test.js', group: 'unit' },
  { name: 'unit/ify', file: 'unit/ify.test.js', group: 'unit' },
  { name: 'unit/facade', file: 'unit/facade.test.js', group: 'unit' },
  { name: 'unit/injector', file: 'unit/injector.test.js', group: 'unit' },
  { name: 'unit/runtime', file: 'unit/runtime.test.js', group: 'unit' },
  { name: 'contract/socket', file: 'contract/socket.test.js', group: 'contract' },
  // REAL CHROME. These launch browsers, so they are their own group and never part of the default run.
  { name: 'live/preflight', file: 'live/preflight.js', group: 'live' },
  { name: 'live/document-start', file: 'live/document-start.test.js', group: 'live' },
  { name: 'live/bfcache', file: 'live/bfcache.test.js', group: 'live' },
  { name: 'live/events', file: 'live/events.test.js', group: 'live' },
  { name: 'live/chrome', file: 'live/chrome.test.js', group: 'live' }
]);

const wanted = process.argv[2] ?? null;
const selected = wanted
  ? SUITES.filter((suite) => suite.group === wanted)
  : SUITES.filter((suite) => suite.group !== 'live');

if (selected.length === 0) {
  console.error(`[ify-extension] no suite matches "${wanted}" (unit, contract, live)`);
  process.exit(2);
}

const results = [];

// Exit code 78 is "skipped": a live suite that needs the local-server checkout says so instead of failing
// with a module-not-found, and a skip is never counted as a pass.
const SKIPPED_EXIT = 78;

for (const suite of selected) {
  console.log(`\n=== ${suite.name} ===============================================`);
  const started = Date.now();
  const run = spawnSync(process.execPath, [resolve(here, suite.file)], { stdio: 'inherit', cwd: resolve(here, '..') });
  const duration = Date.now() - started;
  const status = run.status === 0 ? 'PASS' : run.status === SKIPPED_EXIT ? 'SKIP' : 'FAIL';
  results.push({ name: suite.name, status, duration, code: run.status });
  if (run.error) console.error(`[ify-extension] ${suite.name} could not run: ${run.error.message}`);
}

console.log('\n=== summary ===================================================');
for (const result of results) {
  console.log(`  ${result.status}  ${result.name.padEnd(24)} ${String(result.duration).padStart(6)} ms`);
}

const failed = results.filter((result) => result.status === 'FAIL');
const passed = results.filter((result) => result.status === 'PASS');
const skipped = results.filter((result) => result.status === 'SKIP');
console.log(
  `\n${passed.length}/${results.length} suites passed${skipped.length ? `, ${skipped.length} skipped (local-server checkout not present)` : ''}`
);
process.exitCode = failed.length === 0 ? 0 : 1;
