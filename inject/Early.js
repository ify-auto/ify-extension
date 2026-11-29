/**
 * THE DOCUMENT_START LANE — the relay is in the document before the page's own scripts.
 *
 * WHY THIS FILE EXISTS. `chrome.scripting.executeScript` can only reach a document that ALREADY EXISTS, so
 * the relay used to arrive after the browser had committed the navigation and started parsing — late
 * enough that a page's own `<head>` scripts could already have run. A content script declared with
 * `run_at: document_start` is the one mechanism guaranteed to run first, and MV3 lets the extension
 * DECLARE one at runtime with `chrome.scripting.registerContentScripts`. The DELIVERED payload manifest
 * therefore stays the authority on which origins are covered; nothing is hard-coded in `manifest.json`,
 * which carries no `content_scripts` entry at all.
 *
 * WHAT IT REGISTERS — exactly one script: the relay (`bridge/Relay.js`) in the ISOLATED world, for the
 * origins the payload's `pages[].match` strings can name. It is an OPTIMISATION, NEVER A DECISION: the
 * relay reports the document it arrived in, and `Injector` still matches the manifest, checks the session's
 * claim and claims the document exactly as before. A pattern that OVER-matches (the wildcard subdomain
 * added for a bare host) costs one Port that the worker refuses; a match string that no pattern can
 * express (a bare path fragment) is left to the observer lane. Neither can make a payload run where it
 * should not, and neither can make a matching page run twice.
 *
 * WHY THE MAIN WORLD IS NOT REGISTERED. A registered content script can only name FILES from the package,
 * and the payload's script sources are delivered DATA. The MAIN-world half (the facade and the scripts) is
 * therefore still injected by the worker — now within milliseconds of `document_start`, while the document
 * is still parsing, rather than after `webNavigation.onCommitted`.
 */

import { BRIDGE } from '../core/Protocol.js';
import { isText } from '../core/Errors.js';

/** The id of the one dynamic content script this extension registers. Alphanumeric on purpose. */
export const EARLY_ID = 'ifyPageRelay';

/** The prefix of every page-world user script this extension registers. */
export const WORLD_PREFIX = 'ifyEarly_';

/** The most patterns one payload may contribute. More than this is a mistake, not a routing table. */
const LIMIT = 64;

/** A host a match pattern can name: at least one dot and no embedded wildcard (except a leading `*.`). */
const HOST = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** The local hosts a pattern may name without a dot. */
const LOCAL = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;

/** A scheme at the start of a match string (`https://…`, `*://…`). */
const SCHEME = /^(\*|https?):\/\//i;

/**
 * The match patterns that cover a payload's `pages[].match` strings.
 *
 * A match string is a SUBSTRING of a url (`Manifest.page`), while a content-script pattern is
 * scheme + host + path. The translation is deliberately conservative:
 *
 *   `shop.example.com`                 → `*://shop.example.com/*`, `*://*.shop.example.com/*`
 *   `shop.example.com/checkout`        → `*://shop.example.com/checkout*` (+ `*.` host)
 *   `https://example.com/app`          → `https://example.com/app*` (+ `*.` host)
 *
 * Anything that cannot be a host (a bare path, a fragment, an empty string) yields NOTHING and is left to
 * the observer lane, because a pattern that cannot be expressed must never be approximated with a
 * broader one. The host is lowercased (as Chrome stores it); the PATH keeps its case, because a url path
 * is case-sensitive.
 *
 * @param {string[]} strings - the manifest's `match` entries
 * @returns {string[]} de-duplicated MV3 match patterns
 */
export function matchPatterns(strings = []) {
  const out = new Set();
  for (const entry of Array.isArray(strings) ? strings : []) {
    if (!isText(entry)) continue;
    let rest = entry.trim();
    if (!rest) continue;

    let scheme = '*';
    const found = SCHEME.exec(rest);
    if (found) {
      scheme = found[1].toLowerCase();
      rest = rest.slice(found[0].length);
    } else if (rest.startsWith('//')) {
      rest = rest.slice(2);
    }

    // A match pattern has no query and no fragment, and neither can be expressed in one.
    rest = rest.split(/[?#]/)[0];

    const slash = rest.indexOf('/');
    const host = (slash === -1 ? rest : rest.slice(0, slash)).replace(/\.+$/, '').toLowerCase();
    const rawPath = slash === -1 ? '/' : rest.slice(slash);
    if (!host) continue;
    // A MATCH PATTERN CANNOT NAME A PORT (its host is a host, and the port is always `*`), so a match string
    // carrying one (`example.com:8443`) is left to the observer lane. It is not approximated by dropping the
    // port: for `localhost`/`127.0.0.1` that would put a relay on every local application.
    if (!(HOST.test(host) || LOCAL.test(host))) continue;

    const path = rawPath.endsWith('*') ? rawPath : `${rawPath}*`;
    const hosts = host.startsWith('*.') || LOCAL.test(host) ? [host] : [host, `*.${host}`];
    for (const name of hosts) {
      out.add(`${scheme}://${name}${path}`);
      if (out.size >= LIMIT) return [...out];
    }
  }
  return [...out];
}

export class Early {
  /**
   * @param {object} options
   * @param {(() => object|null)|object|null} [options.scripting] - the scripting API, or a thunk for it
   *   (the Bridge owns the API, so it is resolved per call rather than captured)
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ scripting = null, userScripts = null, log = () => {} } = {}) {
    this.scripting = typeof scripting === 'function' ? scripting : () => scripting;
    this.userScripts = typeof userScripts === 'function' ? userScripts : () => userScripts;
    this.log = log;
    /** The last outcome of the RELAY lane, for status and diagnostics. Never a decision. */
    this.last = { state: 'idle', at: null, id: EARLY_ID, matches: [], error: null, message: null, removed: false };
    /**
     * The last outcome of the PAGE-WORLD lane (`chrome.userScripts`), which is the one that runs the payload
     * scripts at `document_start`.
     */
    this.world = { state: 'idle', at: null, ids: [], error: null, message: null };
  }

  /** The scripting API, or null. A thunk that throws means no API. */
  get api() {
    try {
      return this.scripting?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * THE PAGE-WORLD API, or null.
   *
   * `chrome.userScripts` is exposed only when the extension declares the `userScripts` permission AND the
   * operator has switched "Allow User Scripts" on for it (Chrome 138+). Without it there is no way to run
   * delivered code at `document_start`, and the relay lane carries on.
   */
  get userScriptsApi() {
    try {
      return this.userScripts?.() ?? null;
    } catch {
      return null;
    }
  }

  /** Whether this browser can register a `document_start` content script at all. */
  get available() {
    return typeof this.api?.registerContentScripts === 'function';
  }

  /** Whether this browser can run DELIVERED code in the page world at `document_start`. */
  get worldAvailable() {
    return typeof this.userScriptsApi?.register === 'function';
  }

  /** Records one outcome. */
  note(state, details = {}) {
    this.last = {
      state,
      at: new Date().toISOString(),
      id: EARLY_ID,
      matches: [],
      error: null,
      message: null,
      removed: false,
      ...details
    };
    return this.last;
  }

  /**
   * Registers the relay at `document_start` for the payload's match strings.
   *
   * IDEMPOTENT for an unchanged payload: a second `start` on the same manifest reuses the registration
   * instead of unregistering and registering again, so a session start never leaves a window in which the
   * lane does not exist.
   *
   * @param {object} manifest - a `Manifest` (anything with `matchStrings()`)
   * @returns {Promise<{ok: true, id: string, matches: string[], reused?: true}|{ok: false, error: string, message: string}>}
   */
  async arm(manifest) {
    const strings = typeof manifest?.matchStrings === 'function' ? manifest.matchStrings() : [];
    const patterns = matchPatterns(strings);
    const api = this.api;

    if (typeof api?.registerContentScripts !== 'function') {
      this.log('early.unavailable', 'chrome.scripting.registerContentScripts is not available');
      this.note('unavailable', {
        error: 'early_unavailable',
        message: 'this browser cannot register a document_start content script'
      });
      return { ok: false, error: 'early_unavailable', message: this.last.message };
    }
    if (patterns.length === 0) {
      this.log('early.unavailable', 'no manifest match string maps to a content-script pattern');
      this.note('unavailable', {
        error: 'early_unavailable',
        message: 'no manifest match string maps to a content-script pattern'
      });
      return { ok: false, error: 'early_unavailable', message: this.last.message };
    }
    if (this.last.state === 'registered' && this.last.matches.join('|') === patterns.join('|')) {
      return { ok: true, id: EARLY_ID, matches: [...patterns], reused: true };
    }

    try {
      // A registered id cannot be registered twice, and the payload's origins may have changed.
      await this.remove();
      await api.registerContentScripts([
        {
          id: EARLY_ID,
          matches: patterns,
          js: [BRIDGE.file],
          // THE WHOLE POINT OF THIS FILE.
          runAt: 'document_start',
          // The relay must exist in every frame the manifest can match, not only the top one.
          allFrames: true,
          // The relay is a content script; the page's own world is the facade's business.
          world: 'ISOLATED',
          // A browser restart re-arms from the stored payload; a stale registration from a previous
          // profile life must not outlive it.
          persistAcrossSessions: false,
          // An `about:blank`/`srcdoc` frame has no url to match; injecting the relay into it would be
          // injecting into a document the manifest never named.
          matchOriginAsFallback: false
        }
      ]);
    } catch (error) {
      const message = String(error?.message ?? error);
      this.log('early.failed', message);
      this.note('failed', { matches: [...patterns], error: 'early_unavailable', message });
      return { ok: false, error: 'early_unavailable', message };
    }

    this.note('registered', { matches: [...patterns] });
    this.log('early.registered', `${EARLY_ID} document_start patterns=${patterns.length}`);
    return { ok: true, id: EARLY_ID, matches: [...patterns] };
  }

  /**
   * REGISTERS THE PAYLOAD'S OWN CODE IN THE PAGE WORLD AT `document_start`.
   *
   * This is the lane that makes the PAYLOAD SCRIPTS themselves run at `document_start`: `chrome.userScripts`
   * accepts CODE (not only package files) and honours `runAt: 'document_start'` in `world: 'MAIN'`. Each entry
   * is one manifest page: its `matches`, and the code that installs the facade and runs that page's scripts.
   *
   * The registration is GLOBAL TO THE PROFILE — Chrome has no per-tab user scripts — so the code carries the
   * page's match strings as a synchronous guard, and the worker still decides every request: a tab no session
   * owns is never claimed, never binds, and the facade's first call fails after `bindTimeoutMs`. The caller
   * arms this only while exactly ONE session runs, so the code carries exactly one identity.
   *
   * @param {Array<{id: string, matches: string[], code: string}>} pages
   */
  async armWorld(pages = []) {
    const api = this.userScriptsApi;
    const records = (Array.isArray(pages) ? pages : []).filter(
      (entry) => entry && isText(entry.id) && isText(entry.code) && Array.isArray(entry.matches) && entry.matches.length > 0
    );

    if (typeof api?.register !== 'function') {
      const message = 'chrome.userScripts is unavailable (declare the permission and switch "Allow User Scripts" on)';
      this.log('early.world.unavailable', message);
      this.world = { state: 'unavailable', at: new Date().toISOString(), ids: [], error: 'world_unavailable', message };
      return { ok: false, error: 'world_unavailable', message };
    }
    if (records.length === 0) {
      await this.disarmWorld();
      const message = 'no manifest page could be expressed as a content-script pattern';
      this.world = { state: 'unavailable', at: new Date().toISOString(), ids: [], error: 'world_unavailable', message };
      return { ok: false, error: 'world_unavailable', message };
    }

    try {
      await this.disarmWorld();
      await api.register(
        records.map((entry) => ({
          id: entry.id,
          matches: entry.matches,
          js: [{ code: entry.code }],
          // THE WHOLE POINT OF THIS LANE: the payload's own code, before any page script.
          runAt: 'document_start',
          world: 'MAIN',
          allFrames: true
        }))
      );
    } catch (error) {
      const message = String(error?.message ?? error);
      this.log('early.world.failed', message);
      this.world = { state: 'failed', at: new Date().toISOString(), ids: [], error: 'world_unavailable', message };
      return { ok: false, error: 'world_unavailable', message };
    }

    const ids = records.map((entry) => entry.id);
    this.world = { state: 'registered', at: new Date().toISOString(), ids, error: null, message: null };
    this.log('early.world.registered', `${ids.join(',')} document_start MAIN`);
    return { ok: true, ids };
  }

  /** Removes every page-world user script this extension registered. */
  async disarmWorld() {
    const api = this.userScriptsApi;
    if (typeof api?.unregister !== 'function') {
      this.world = { state: 'idle', at: new Date().toISOString(), ids: [], error: null, message: null };
      return { ok: true, removed: false };
    }
    const ids = [...(this.world.ids ?? [])];
    try {
      const listed = typeof api.getScripts === 'function' ? await api.getScripts() : null;
      if (Array.isArray(listed)) {
        for (const entry of listed) {
          if (isText(entry?.id) && entry.id.startsWith(WORLD_PREFIX) && !ids.includes(entry.id)) ids.push(entry.id);
        }
      }
    } catch (error) {
      this.log('early.world.inspect-failed', String(error?.message ?? error));
    }
    if (ids.length === 0) {
      this.world = { state: 'idle', at: new Date().toISOString(), ids: [], error: null, message: null };
      return { ok: true, removed: false };
    }
    try {
      await api.unregister({ ids });
    } catch (error) {
      this.log('early.world.unregister-failed', String(error?.message ?? error));
    }
    this.world = { state: 'idle', at: new Date().toISOString(), ids: [], error: null, message: null };
    return { ok: true, removed: true };
  }

  /** Removes the relay registration (a stop, a revoke, or a payload that changed). */
  async disarm() {
    const removed = await this.remove();
    this.note('idle', { removed: removed.removed === true });
    if (removed.removed === true) this.log('early.removed', EARLY_ID);
    return { ok: true, removed: removed.removed === true };
  }

  /** Unregisters the lane if it is there. Never throws: an absent registration is the desired state. */
  async remove() {
    const api = this.api;
    if (typeof api?.unregisterContentScripts !== 'function') return { ok: true, removed: false };
    try {
      const found =
        typeof api.getRegisteredContentScripts === 'function'
          ? await api.getRegisteredContentScripts({ ids: [EARLY_ID] })
          : null;
      if (Array.isArray(found) && found.length === 0) return { ok: true, removed: false };
    } catch (error) {
      // An inspection that fails is followed by the unregister attempt, which is the operation that matters.
      this.log('early.inspect-failed', String(error?.message ?? error));
    }
    try {
      await api.unregisterContentScripts({ ids: [EARLY_ID] });
      return { ok: true, removed: true };
    } catch (error) {
      // Unregistering an id that is not registered rejects; that is already the state we wanted.
      this.log('early.unregister-failed', String(error?.message ?? error));
      return { ok: true, removed: false };
    }
  }

  /** What the options page and a status snapshot may see. */
  state() {
    return {
      ...this.last,
      available: this.available,
      world: { ...this.world, available: this.worldAvailable }
    };
  }
}


