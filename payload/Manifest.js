/**
 * THE MANIFEST — the delivered payload's own contract, mirrored exactly.
 *
 * `local/src/payload/manifest.js`, `local/src/payload/verify.js` and `local/src/payload/pages.js` are the
 * authority. This file restates them because an extension cannot import Node modules, and it restates
 * them WITHOUT adding a rule:
 *
 *   top-level keys  id, version, engine, schema, pages — nothing else, each with its declared type;
 *   version         any non-empty label the LOCAL server delivered (3.0.0, 1.0.0-rc.1, …); it is never
 *                   ordered or rejected for being older — the local server decides which version is
 *                   active, and this extension follows that decision;
 *   page            { id, target?, match: [string], script: [logicalName] };
 *   matching        ANY `match` entry is a non-empty SUBSTRING of the url; the FIRST matching page in
 *                   manifest order wins; no wildcard, no regular expression, no fallback;
 *   scripts         logical names only (`login`, never `scripts/login.js`), resolved through the package.
 *
 * `schema.capabilities` — a payload that wants PROXY access declares it there (`['proxy']`). **CDP needs no
 * declaration**: `IFY.cdp` is the raw `chrome.debugger` interface (no allowlist, no capability). The list is
 * reported in status for diagnostics; a payload that declares nothing runs as an ordinary page script and
 * still has `IFY.cdp`.
 */

import { isPlain, isText } from '../core/Errors.js';

/** The accepted top-level keys and their direct types (the server's contract). */
export const KEYS = Object.freeze({
  id: 'string',
  version: 'string',
  engine: 'string',
  schema: 'object',
  pages: 'array'
});

/** Keys every manifest must carry. */
export const REQUIRED = Object.freeze(['id', 'version', 'engine', 'schema', 'pages']);

/** A logical script name, mirroring `server/src/services/payload.js isScriptName`. */
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The capability names a manifest may declare.
 *
 * Only `proxy` is ENFORCED (`IFY.proxy`). The `cdp*` names are accepted and reported for older manifests,
 * but CDP no longer consults them: `IFY.cdp` is the raw `chrome.debugger` interface.
 */
export const CAPABILITIES = Object.freeze(['cdp', 'cdp.commands', 'cdp.events', 'proxy', 'browser']);

const DESCRIBE = { string: 'a non-empty string', object: 'an object', array: 'an array' };

const matches = (value, type) => {
  if (type === 'string') return isText(value);
  if (type === 'object') return isPlain(value);
  if (type === 'array') return Array.isArray(value);
  return false;
};

/** Whether a value may be a payload script name. Paths, traversals and `.js` are refused. */
export function isScriptName(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value.includes('/') || value.includes('\\')) return false;
  if (value.includes('..') || value.toLowerCase().includes('.js')) return false;
  return SCRIPT_NAME.test(value);
}

/**
 * Validates a manifest's shape and its relationship to the delivered scripts.
 *
 * @param {object} manifest
 * @param {object} [options]
 * @param {Set<string>|null} [options.delivered] - the script names the package carries
 * @param {object|null} [options.hashes] - the recorded hashes
 * @returns {{ok: true, id: string, version: string}|{ok: false, error: string, message: string}}
 */
export function validate(manifest, { delivered = null, hashes = null } = {}) {
  if (!isPlain(manifest)) return { ok: false, error: 'payload_invalid', message: 'the manifest must be an object' };

  for (const key of Object.keys(manifest)) {
    if (!Object.prototype.hasOwnProperty.call(KEYS, key)) {
      return {
        ok: false,
        error: 'payload_invalid',
        message: `the manifest has an unsupported top-level key: ${key} (supported: ${Object.keys(KEYS).join(', ')})`
      };
    }
  }
  for (const [key, type] of Object.entries(KEYS)) {
    if (!Object.prototype.hasOwnProperty.call(manifest, key)) continue;
    if (!matches(manifest[key], type)) {
      return { ok: false, error: 'payload_invalid', message: `manifest.${key} must be ${DESCRIBE[type]}` };
    }
  }
  for (const key of REQUIRED) {
    if (!Object.prototype.hasOwnProperty.call(manifest, key)) {
      return { ok: false, error: 'payload_invalid', message: `the manifest is missing ${key}` };
    }
  }
  // The version is NOT a format to police here: the local server is the authority on which version is
  // active, and the extension accepts whatever label it delivered. `KEYS.version` above still requires a
  // non-empty string, so a package can always be named; nothing below compares versions.

  const seen = new Set();
  for (const page of manifest.pages) {
    if (!isPlain(page)) return { ok: false, error: 'payload_invalid', message: 'a page entry must be an object' };
    if (!isText(page.id)) return { ok: false, error: 'payload_invalid', message: 'a page entry has no id' };
    if (seen.has(page.id)) {
      return { ok: false, error: 'payload_invalid', message: `two pages share the id "${page.id}"` };
    }
    seen.add(page.id);

    if (page.target !== undefined && !isText(page.target)) {
      return { ok: false, error: 'payload_invalid', message: `page ${page.id} has an unusable target` };
    }
    if (!Array.isArray(page.match)) {
      return { ok: false, error: 'payload_invalid', message: `page ${page.id} has no match array` };
    }
    for (const pattern of page.match) {
      if (!isText(pattern)) {
        return { ok: false, error: 'payload_invalid', message: `page ${page.id} has an empty match entry` };
      }
    }
    if (!Array.isArray(page.script)) {
      return { ok: false, error: 'payload_invalid', message: `page ${page.id} has no script array` };
    }
    if (page.script.length === 0) {
      return { ok: false, error: 'payload_invalid', message: `page ${page.id} declares no script` };
    }
    for (const name of page.script) {
      if (!isScriptName(name)) {
        return {
          ok: false,
          error: 'payload_invalid',
          message: `page ${page.id} references an invalid script name: ${name}`
        };
      }
      if (delivered && !delivered.has(name)) {
        return {
          ok: false,
          error: 'payload_invalid',
          message: `page ${page.id} references a script that was not delivered: ${name}`
        };
      }
      if (hashes && !isText(hashes?.[name])) {
        return { ok: false, error: 'payload_invalid', message: `script ${name} has no recorded hash` };
      }
    }
  }

  return { ok: true, id: manifest.id, version: manifest.version };
}

/** The page that applies to `url`, or null. The FIRST page whose ANY match entry is a substring. */
export function page(url, pages) {
  if (!isText(url) || !Array.isArray(pages)) return null;
  for (const entry of pages) {
    if (!isPlain(entry)) continue;
    const patterns = Array.isArray(entry.match) ? entry.match : [];
    for (const pattern of patterns) {
      if (isText(pattern) && url.includes(pattern)) return entry;
    }
  }
  return null;
}

/** EVERY declared page a url is eligible for, in manifest order (diagnostics; injection uses the first). */
export function matching(url, pages) {
  if (!isText(url) || !Array.isArray(pages)) return [];
  return pages.filter(
    (entry) =>
      isPlain(entry) &&
      Array.isArray(entry.match) &&
      entry.match.some((pattern) => isText(pattern) && url.includes(pattern))
  );
}

/** Every match entry the manifest declares, de-duplicated, in manifest order. */
export function matchStrings(pages) {
  if (!Array.isArray(pages)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of pages) {
    if (!isPlain(entry) || !Array.isArray(entry.match)) continue;
    for (const pattern of entry.match) {
      if (!isText(pattern)) continue;
      const value = pattern.trim();
      if (seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/**
 * One delivered manifest, read through one object.
 *
 * The class owns NO state beyond the manifest it was built from; every answer is derived, so a new
 * package is a new instance and nothing can drift from the stored bytes.
 */
export class Manifest {
  /** @param {object} data - a validated manifest */
  constructor(data) {
    this.data = data ?? {};
  }

  get id() {
    return this.data.id ?? null;
  }

  get version() {
    return this.data.version ?? null;
  }

  get engine() {
    return this.data.engine ?? null;
  }

  get schema() {
    return isPlain(this.data.schema) ? this.data.schema : {};
  }

  get pages() {
    return Array.isArray(this.data.pages) ? this.data.pages : [];
  }

  /**
   * `schema.capabilities` as a string array. Absent means "declares nothing" — which no longer withholds
   * CDP; it only withholds `IFY.proxy`.
   */
  capabilities() {
    const declared = this.schema.capabilities;
    if (!Array.isArray(declared)) return [];
    return declared.filter(isText).map((entry) => entry.trim().toLowerCase());
  }

  /**
   * Whether a payload declared a capability.
   *
   * ENFORCED for `proxy` only. `IFY.cdp` does not consult this: CDP is the raw debugger interface now.
   * `cdp` still implies both CDP halves for REPORTING, so an older manifest describes itself correctly.
   */
  allows(capability) {
    const declared = this.capabilities();
    if (declared.includes(capability)) return true;
    if (capability === 'cdp.events' || capability === 'cdp.commands') return declared.includes('cdp');
    if (capability === 'cdp') return declared.includes('cdp.events') && declared.includes('cdp.commands');
    return false;
  }

  /** The declared events, in declaration order (`{ type, name? }` plus whatever the payload declared). */
  events() {
    const declared = this.schema.events;
    if (!Array.isArray(declared)) return [];
    return declared.filter((entry) => isPlain(entry) && isText(entry.type));
  }

  /** The declaration for one event type, or null. */
  declaration(type) {
    const wanted = isText(type) ? type.trim() : '';
    return this.events().find((entry) => entry.type.trim() === wanted) ?? null;
  }

  /** The URLs a run opens first (`pages[].target`), in manifest order. */
  targets() {
    return this.pages
      .filter((entry) => isPlain(entry) && isText(entry.id) && isText(entry.target) && /^https?:\/\//i.test(entry.target))
      .map((entry) => ({ pageId: entry.id.trim(), target: entry.target.trim() }));
  }

  /** The page that applies to a url, or null (the FIRST match, exactly as the server decides). */
  page(url) {
    return page(url, this.pages);
  }

  /** Every page a url is eligible for (diagnostics). */
  matching(url) {
    return matching(url, this.pages);
  }

  /** Every declared match string (used only to decide whether a navigation is interesting). */
  matchStrings() {
    return matchStrings(this.pages);
  }

  /** The ordered script NAMES a page declares, or a refusal. */
  names(entry) {
    if (!isPlain(entry) || !isText(entry.id)) {
      return { ok: false, error: 'payload_invalid', message: 'the matched page has no id' };
    }
    const names = Array.isArray(entry.script) ? entry.script : null;
    if (!names || names.length === 0) {
      return { ok: false, error: 'payload_invalid', message: `page ${entry.id} declares no script` };
    }
    return { ok: true, names: [...names] };
  }

  /** The ordered `{ name, source }` list one page runs, from the delivered scripts. */
  scripts(entry, delivered) {
    const names = this.names(entry);
    if (names.ok !== true) return names;
    const sources = isPlain(delivered) ? delivered : {};
    const scripts = [];
    for (const name of names.names) {
      if (!isText(name)) {
        return { ok: false, error: 'payload_invalid', message: `page ${entry.id} names an empty script reference` };
      }
      if (typeof sources[name] !== 'string') {
        return { ok: false, error: 'script_missing', message: `the payload does not supply the script "${name}"` };
      }
      scripts.push({ name, source: sources[name] });
    }
    return { ok: true, page: entry, scripts };
  }

  /**
   * Every declared variable path (`schema.variables.…`), with its leaf declaration.
   *
   * A leaf is a node carrying a `type`, which is the shape `local/src/data/*` validates against.
   */
  variables() {
    const root = this.schema.variables;
    const out = [];
    if (!isPlain(root)) return out;

    const walk = (node, path) => {
      if (!isPlain(node)) return;
      if (isText(node.type)) {
        out.push({ path, type: node.type, required: node.required === true, enum: Array.isArray(node.enum) ? node.enum : null });
        return;
      }
      for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`);
    };

    for (const [key, value] of Object.entries(root)) walk(value, `schema.variables.${key}`);
    return out;
  }

  /** Whether a path is a declared variable (a payload may only read what the manifest declares). */
  declares(path) {
    const wanted = isText(path) ? path.trim() : '';
    if (!wanted) return false;
    return this.variables().some((entry) => entry.path === wanted);
  }

  /** The non-secret description a status message may carry: ids, match strings, script NAMES. */
  describe() {
    return {
      id: this.id,
      version: this.version,
      engine: this.engine,
      capabilities: this.capabilities(),
      pages: this.pages.map((entry) => ({
        id: isText(entry?.id) ? entry.id : null,
        match: (Array.isArray(entry?.match) ? entry.match : []).filter(isText),
        script: (Array.isArray(entry?.script) ? entry.script : []).filter(isText),
        target: isText(entry?.target) ? entry.target : null
      })),
      events: this.events().map((entry) => entry.type).filter(isText)
    };
  }
}
