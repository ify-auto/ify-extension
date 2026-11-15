/**
 * THE PAYLOAD STORE — one package, persisted for this Chrome profile.
 *
 * The package is the manifest plus the scripts plus the hashes the local server delivered. It is stored
 * in `chrome.storage.local`, so a suspended service worker, a browser restart or an extension reload
 * finds the SAME payload it was running, and a reconnection does not need a second download.
 *
 * Nothing here interprets the package: Sync validates it before it is written, and Manifest reads it.
 */

import { Manifest } from './Manifest.js';
import { isPlain } from '../core/Errors.js';

export class Store {
  /** @param {object} options @param {object} options.config - the Config instance */
  constructor({ config }) {
    this.config = config;
    /** The in-memory view, hydrated once per worker life. */
    this.package = null;
    this.hydrated = false;
  }

  /** Loads what a previous worker life persisted. Idempotent. */
  async hydrate() {
    if (this.hydrated === true) return this.package;
    this.hydrated = true;
    const stored = await this.config.payload();
    this.package = isPlain(stored) ? stored : null;
    return this.package;
  }

  /**
   * The live package as `{ manifest, scripts, hashes, signature, payloadId, version, receivedAt }`, or null.
   *
   * `manifest` is a Manifest instance, rebuilt on each read so nothing caches a stale parse.
   */
  async read() {
    const stored = await this.hydrate();
    if (!stored || !isPlain(stored.manifest) || !isPlain(stored.scripts)) return null;
    return {
      payloadId: typeof stored.payloadId === 'string' ? stored.payloadId : null,
      version: typeof stored.version === 'string' ? stored.version : null,
      manifest: new Manifest(stored.manifest),
      data: stored.manifest,
      scripts: stored.scripts,
      hashes: isPlain(stored.hashes) ? stored.hashes : {},
      signature: isPlain(stored.signature) ? stored.signature : null,
      receivedAt: typeof stored.receivedAt === 'string' ? stored.receivedAt : null
    };
  }

  /** Writes one validated package. The caller has already verified every hash. */
  async write(packageData) {
    const record = {
      payloadId: packageData.payloadId,
      version: packageData.version,
      manifest: packageData.manifest,
      scripts: packageData.scripts,
      hashes: packageData.hashes ?? {},
      signature: packageData.signature ?? null,
      receivedAt: packageData.receivedAt ?? new Date().toISOString()
    };
    await this.config.savePayload(record);
    this.package = record;
    this.hydrated = true;
    return record;
  }

  /** Forgets the package (a stop that also clears, or an operator's reset). */
  async clear() {
    await this.config.clearPayload();
    this.package = null;
    this.hydrated = true;
    return { ok: true };
  }

  /** The stored version, if any — read from storage without building a Manifest. */
  async version() {
    const stored = await this.hydrate();
    return typeof stored?.version === 'string' ? stored.version : null;
  }
}
