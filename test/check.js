/**
 * Imports every module once, so a syntax error, a bad import path or a name collision fails loudly instead
 * of at runtime in a browser.
 *
 * Run with: node test/check.js
 */

import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

/** Every `.js` module the runtime loads (tests and the options page excluded: they are separate surfaces). */
const SKIP = new Set(['test', 'options']);
/** The worker itself needs `chrome`, so it is validated by loading the extension, not by this import. */
const SKIP_FILES = new Set(['service-worker.js']);
/**
 * `bridge/Relay.js` is a CLASSIC content script, not a module: it is injected into a page with
 * `chrome.scripting.executeScript({ files })`, runs immediately, and needs `window` and `chrome.runtime`.
 * Its behaviour is covered by `test/unit/bridge.test.js` (the worker side) and by the real-Chrome suite
 * (the page side), so importing it in Node would only prove that Node has no DOM.
 */
const SKIP_FILES_CLASSIC = new Set(['Relay.js']);
const files = [];

function walk(directory) {
  for (const entry of readdirSync(directory)) {
    if (SKIP.has(entry)) continue;
    if (SKIP_FILES.has(entry)) continue;
    if (SKIP_FILES_CLASSIC.has(entry)) continue;
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      walk(full);
      continue;
    }
    if (entry.endsWith('.js')) files.push(full);
  }
}

walk(root);

let failed = 0;
for (const file of files.sort()) {
  try {
    await import(pathToFileURL(file).href);
    console.log(`  OK    ${file.slice(root.length + 1)}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${file.slice(root.length + 1)} — ${error?.message ?? error}`);
  }
}

console.log(`\n${files.length - failed}/${files.length} modules imported`);
process.exitCode = failed === 0 ? 0 : 1;
