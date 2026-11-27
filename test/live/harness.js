/**
 * THE LIVE HARNESS — everything a real-Chrome test needs, and nothing that pretends to be Chrome.
 *
 * WHAT IS REAL HERE:
 *   - the local server (`createApplication` + `createLocalServer`, the production composition root);
 *   - its payload pipeline: a payload is delivered over HTTP, verified (SHA-256 + Ed25519) and committed;
 *   - a real WebSocket, a real extension identity, a real session, a real `chrome.debugger`.
 *
 * WHAT IS A FIXTURE (and is named as one):
 *   - the main server: a stub listener that serves the signed payload and records the events it receives;
 *   - the target site: a local HTTP server with deterministic pages.
 *
 * Nothing in this file fakes a Chrome API. The only Chrome in these tests is the one that gets launched.
 */

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer as createNetServer } from 'node:net';

export const here = dirname(fileURLToPath(import.meta.url));
export const extensionRoot = resolve(here, '..', '..');

/**
 * THE LOCAL-SERVER CHECKOUT these live tests drive.
 *
 * The platform is published as three repositories split from one working tree, and the live tests need the
 * local server as the REAL thing (its composition root, its pipeline, its socket gateway). In the monorepo
 * it is `local/` next door; in a split checkout it is a separate clone named by `BLS_LOCAL_ROOT`. A live
 * suite that finds nothing there calls `skipWithoutLocal()` instead of failing with a module-not-found.
 */
export const localRoot = (() => {
  const named = typeof process.env.BLS_LOCAL_ROOT === 'string' ? process.env.BLS_LOCAL_ROOT.trim() : '';
  return named ? resolve(named) : resolve(extensionRoot, '..', 'local');
})();

/** Whether the local-server checkout is here (its composition root is the marker). */
export const hasLocal = () => existsSync(resolve(localRoot, 'src', 'app.js'));

/** Ends a live suite as SKIPPED when the local-server checkout is not here. Exit code 78 = skipped. */
export function skipWithoutLocal(suite) {
  if (hasLocal()) return;
  console.log(`\nSKIP  ${suite} needs the local-server checkout (${localRoot}); set BLS_LOCAL_ROOT to it`);
  process.exit(78);
}

export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** Polls a predicate until it returns something truthy, or throws with the label. */
export async function until(predicate, { timeoutMs = 30000, stepMs = 200, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`${label} was not met in ${timeoutMs} ms`);
    await sleep(stepMs);
  }
}

/** A free TCP port, asked of the operating system (never a guess, never a fixed port). */
export function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

/** Finds a Chrome to launch. A missing Chrome is a FAILED suite, never a silent skip. */
export function findChrome() {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path)) ?? null;
}

/** The Chrome build's version, read from the executable's own folder (a file, not a guess). */
export function chromeVersion(executable) {
  try {
    const directory = dirname(executable);
    const versionDir = readdirSync(directory).find((entry) => /^\d+\.\d+\.\d+\.\d+$/.test(entry));
    return versionDir ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * WHICH BROWSER an executable is: `google-chrome`, `chromium` or `unknown`.
 *
 * Chrome and Chromium answer the DevTools endpoint with the SAME `Chrome/<version>` product string, so the
 * executable PATH is the only honest evidence. A suite that must verify GOOGLE CHROME reports this value and
 * never counts a Chromium-only environment as real-Chrome verification.
 */
export function chromeBrand(executable) {
  const path = String(executable ?? '').trim().toLowerCase().replace(/\\/g, '/');
  if (!path) return 'unknown';
  if (path.includes('/google/chrome/') || path.includes('/google chrome.app/')) return 'google-chrome';
  if (path.includes('/google-chrome')) return 'google-chrome';
  if (path.includes('chromium')) return 'chromium';
  if (path.endsWith('/chrome') || path.endsWith('/chrome.exe')) return 'chrome';
  return 'unknown';
}

/** An artifacts directory for this run: traces, logs, screenshots. */
export function createArtifacts(label = 'live') {
  const root = mkdtempSync(join(tmpdir(), `ify-live-${label}-`));
  const artifacts = {
    root,
    write: (name, text) => {
      const file = join(root, name);
      writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text, null, 2), 'utf8');
      return file;
    },
    remove: () => rmSync(root, { recursive: true, force: true })
  };
  return artifacts;
}

/** Redacts anything that looks like a credential before it reaches a file or a console line. */
export function redact(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return String(text)
    .replace(/BLS-[A-Z0-9-]{6,}/g, 'BLS-REDACTED')
    .replace(/(password|accessKey|key|token)"?\s*[:=]\s*"[^"]+"/gi, '$1:"REDACTED"');
}

/** SHA-256 hex of a string (the same digest the local verifier and the extension compute). */
export const sha256 = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

/**
 * THE CANONICAL FORM THE SERVER SIGNS: sorted `key:value` lines joined by `\n`, hashed, then signed as
 * RAW DIGEST BYTES. Byte-for-byte with `local/src/payload/verify.js` and `server/src/services/signing.js`.
 */
export function signHashes(hashes, privateKey) {
  const canonical = Object.keys(hashes)
    .sort()
    .map((key) => `${key}:${hashes[key]}`)
    .join('\n');
  const digest = createHash('sha256').update(canonical, 'utf8').digest();
  return sign(null, digest, privateKey).toString('base64');
}

/** A fresh Ed25519 keypair, with the trusted-key entry the local server accepts. */
export function testKeypair(id = 'live-test') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, trustedKeys: [{ id, jwk: { crv: jwk.crv, kty: jwk.kty, x: jwk.x } }] };
}
