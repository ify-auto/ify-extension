/**
 * PAYLOAD SYNCHRONIZATION — the one path a delivered package takes into this instance.
 *
 *   receive → validate shape → verify every script hash → store → report
 *
 * WHICH VERSION RUNS IS THE LOCAL SERVER'S DECISION, AND THIS EXTENSION FOLLOWS IT. A delivered package is
 * stored exactly as delivered — a newer version, the same version, or an older one after a rollback — and
 * nothing here compares versions or refuses one for being older. The package and its manifest must still
 * name the same id and the same version, but that agreement is identity, not ordering.
 *
 * INTEGRITY IS CHECKED HERE, AUTHENTICITY IS NOT CLAIMED. A matching hash proves the bytes survived the
 * wire unchanged; it does not prove who released them. The local server already verified the delivery
 * signature against the trusted keys before it stored the payload, and this extension never sees a
 * private key. So the record keeps the server's signature metadata, and the status says `hashed: true`,
 * never `signed by this extension`.
 *
 * A package is never partially stored: a refusal leaves the previous version exactly as it was.
 */

import { validate } from './Manifest.js';
import { isPlain, isText } from '../core/Errors.js';

/** SHA-256 of a string, as lowercase hex (WebCrypto; present in an MV3 worker and in Node 19+). */
export async function sha256(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('SHA-256 is unavailable in this context');
  const bytes = new TextEncoder().encode(String(text));
  const digest = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Orders two version labels numerically (1.9.0 < 1.10.0).
 *
 * DIAGNOSTIC ONLY: no gate in this module uses it. The local server decides which version is active, and
 * this extension stores whatever it delivers — including an older version after a rollback.
 */
export function compare(left, right) {
  const parts = (value) =>
    String(value ?? '')
      .split('.')
      .map((entry) => Number.parseInt(entry, 10))
      .map((entry) => (Number.isFinite(entry) ? entry : 0));
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) > (b[index] ?? 0)) return 1;
    if ((a[index] ?? 0) < (b[index] ?? 0)) return -1;
  }
  return 0;
}

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

export class Sync {
  /**
   * @param {object} options
   * @param {object} options.store - the payload Store
   * @param {(step: string, detail?: any) => any} [options.log]
   * @param {() => Date} [options.now]
   */
  constructor({ store, log = () => {}, now = () => new Date() }) {
    this.store = store;
    this.log = log;
    this.now = now;
    /** The last outcome, for a status message and the options page. */
    this.last = { state: 'idle', at: null, payloadId: null, version: null };
  }

  /** Records one outcome, so status never has to guess. */
  note(state, detail = {}) {
    this.last = { state, at: this.now().toISOString(), ...detail };
    return this.last;
  }

  /** One refusal, recorded so a surface can see why the last attempt failed. */
  fail(error, message, extra = {}) {
    const outcome = refusal(error, message, extra);
    this.note('refused', { error, message });
    this.log('payload-refused', `${error}: ${message}`);
    return outcome;
  }

  /** Verifies every delivered script against its recorded hash. All of them, or a refusal. */
  async verify(scripts, hashes) {
    for (const [name, source] of Object.entries(scripts)) {
      const recorded = hashes?.[name];
      if (!isText(recorded)) {
        return { ok: false, error: 'payload_invalid', message: `script ${name} has no recorded hash` };
      }
      if (!/^[0-9a-f]{64}$/.test(recorded)) {
        return { ok: false, error: 'payload_invalid', message: `script ${name} has a malformed hash` };
      }
      let actual = null;
      try {
        actual = await sha256(source);
      } catch (error) {
        return { ok: false, error: 'payload_invalid', message: error?.message ?? 'the hash could not be computed' };
      }
      if (actual !== recorded) {
        return { ok: false, error: 'payload_invalid', message: `script ${name} does not match its recorded hash` };
      }
    }
    return { ok: true };
  }

  /**
   * Validates and stores one delivered package.
   *
   * @param {object} input - `{ payloadId, version, manifest, scripts, hashes, signature? }`
   */
  async apply(input) {
    if (!isPlain(input)) return this.fail('payload_invalid', 'the payload package must be an object');
    if (!isText(input.payloadId)) return this.fail('payload_invalid', 'the payload package names no payload id');
    if (!isText(input.version)) return this.fail('payload_invalid', 'the payload package names no version');
    if (!isPlain(input.manifest)) return this.fail('payload_invalid', 'the payload package carries no manifest');
    if (!isPlain(input.scripts)) return this.fail('payload_invalid', 'the payload package carries no scripts');

    const payloadId = input.payloadId.trim();
    const version = input.version.trim();

    if (input.manifest.id !== payloadId) {
      return this.fail('payload_mismatch', `the manifest names "${input.manifest.id}", not "${payloadId}"`);
    }
    if (input.manifest.version !== version) {
      return this.fail('payload_mismatch', `the manifest is ${input.manifest.version}, not ${version}`);
    }

    // THE LOCAL SERVER DECIDES WHICH VERSION IS ACTIVE. Whatever version it delivers is stored — a newer
    // one, the same one, or an older one after a rollback — so nothing is compared and nothing is refused
    // for being older. The stored package is read only to REPORT what this delivery replaced.
    const previous = await this.store.read();

    const scripts = {};
    for (const [name, source] of Object.entries(input.scripts)) {
      if (typeof source !== 'string') return this.fail('payload_invalid', `script ${name} is not source text`);
      scripts[name] = source;
    }
    if (Object.keys(scripts).length === 0) {
      return this.fail('payload_invalid', 'the payload package carries no script');
    }

    const hashes = isPlain(input.hashes) ? input.hashes : {};
    const verified = await this.verify(scripts, hashes);
    if (verified.ok !== true) return this.fail(verified.error, verified.message);

    const shape = validate(input.manifest, { delivered: new Set(Object.keys(scripts)), hashes });
    if (shape.ok !== true) return this.fail(shape.error, shape.message);

    const record = await this.store.write({
      payloadId,
      version,
      manifest: input.manifest,
      scripts,
      hashes,
      signature: isPlain(input.signature) ? input.signature : null,
      receivedAt: this.now().toISOString()
    });

    this.note('synchronized', { payloadId, version, scripts: Object.keys(scripts).length });
    this.log('payload-synchronized', `${payloadId}@${version}`);
    return {
      ok: true,
      data: {
        synchronized: true,
        payloadId,
        version,
        previous: previous?.version ?? null,
        scripts: Object.keys(record.scripts),
        hashed: true,
        signature: record.signature !== null,
        pages: record.manifest.pages.length
      }
    };
  }

  /** Withdraws a package the local server no longer serves. Only the named version is withdrawn. */
  async revoke({ payloadId = null, version = null } = {}) {
    const current = await this.store.read();
    if (!current) return { ok: true, data: { revoked: false, reason: 'nothing_stored' } };
    if (isText(payloadId) && current.payloadId !== payloadId.trim()) {
      return { ok: true, data: { revoked: false, reason: 'not_stored' } };
    }
    if (isText(version) && current.version !== version.trim()) {
      return { ok: true, data: { revoked: false, reason: 'not_stored' } };
    }
    await this.store.clear();
    this.note('revoked', { payloadId: current.payloadId, version: current.version });
    return { ok: true, data: { revoked: true, payloadId: current.payloadId, version: current.version } };
  }

  /** The current package, or null. */
  async current() {
    return this.store.read();
  }

  /**
   * The page and scripts that apply to a url, against the CURRENT package.
   *
   * This is the extension's whole routing decision — the same substring rule the local server applies.
   */
  async match(url) {
    const current = await this.store.read();
    if (!current) return refusal('payload_missing', 'no payload has been synchronized into this instance');
    if (!isText(url)) return refusal('payload_invalid', 'a navigation needs a document url');

    const page = current.manifest.page(url);
    if (!page) return refusal('page_not_found', 'no page in the payload manifest matches this url', { url });

    const resolved = current.manifest.scripts(page, current.scripts);
    if (resolved.ok !== true) {
      return refusal(resolved.error ?? 'script_missing', resolved.message ?? null, { url, pageId: page.id ?? null });
    }
    return {
      ok: true,
      url,
      page: resolved.page,
      pageId: isText(resolved.page?.id) ? resolved.page.id : null,
      scripts: resolved.scripts,
      manifest: current.manifest,
      payloadId: current.payloadId,
      version: current.version
    };
  }

  /** Whether a url is worth observing at all (a prefilter, never an injection decision). */
  async interesting(url) {
    const current = await this.store.read();
    if (!current || !isText(url)) return false;
    return current.manifest.matchStrings().some((pattern) => pattern && url.includes(pattern));
  }

  /** The non-secret status a status message carries. */
  async status() {
    const current = await this.store.read();
    return {
      state: this.last.state,
      at: this.last.at,
      payloadId: current?.payloadId ?? null,
      version: current?.version ?? null,
      scripts: current ? Object.keys(current.scripts) : [],
      pages: current ? current.manifest.describe().pages : [],
      capabilities: current ? current.manifest.capabilities() : [],
      hashed: current !== null,
      signature: current?.signature !== null && current?.signature !== undefined,
      receivedAt: current?.receivedAt ?? null
    };
  }
}

