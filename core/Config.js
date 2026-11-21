/**
 * CONFIG — what one Chrome profile persisted about this instance.
 *
 * THE IDENTITY RULE IS THE EXISTING ONE: the local server issues `EXT-…` on the handshake and this
 * extension only ever STORES what it was issued. A locally invented id is one the server refuses to
 * attach a session to, so nothing here mints one.
 *
 * Storage keys are the same keys the legacy bridge used (`extensionId`, `extensionLabel`, `serverUrl`) so an
 * operator moving between the two builds finds the same identity, and a fresh profile starts empty.
 */

/** The default local server address (the port `local/src/main.js` listens on). */
export const DEFAULT_URL = 'http://127.0.0.1:4319';

const ID = 'extensionId';
const LABEL = 'extensionLabel';
const URL = 'serverUrl';
const PAYLOAD = 'payloadPackage';
const EXECUTING = 'executing';

/** The Chrome storage areas, or a memory fallback when a context has none (a test, an offscreen doc). */
function areas(chrome) {
  const local = chrome?.storage?.local;
  const session = chrome?.storage?.session;
  const memory = new Map();
  const fallback = {
    get: async (key) => ({ [key]: memory.get(key) }),
    set: async (values) => Object.entries(values).forEach(([key, value]) => memory.set(key, value)),
    remove: async (key) => memory.delete(key)
  };
  return {
    local: local ?? fallback,
    session: session ?? fallback
  };
}

export class Config {
  /** @param {object} options @param {object} [options.chrome] */
  constructor({ chrome = globalThis.chrome } = {}) {
    this.chrome = chrome;
    this.store = areas(chrome);
  }

  /** Reads one key, or null. */
  async read(key, area = 'local') {
    try {
      const stored = await this.store[area].get(key);
      return stored?.[key] ?? null;
    } catch {
      return null;
    }
  }

  /** Writes one key. A refusal is reported, never swallowed into a false success. */
  async write(key, value, area = 'local') {
    await this.store[area].set({ [key]: value });
    return value;
  }

  async clear(key, area = 'local') {
    try {
      await this.store[area].remove(key);
    } catch {
      // A missing key is already cleared.
    }
  }

  /** The id the local server issued, or null before the first handshake. */
  async id() {
    const value = await this.read(ID);
    return typeof value === 'string' && value ? value : null;
  }

  async saveId(extensionId) {
    if (typeof extensionId !== 'string' || !extensionId) throw new Error('the local server did not issue an id');
    return this.write(ID, extensionId);
  }

  /** The operator's label for this Chrome profile (sent as both label and profile). */
  async label() {
    const value = await this.read(LABEL);
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  async saveLabel(label) {
    const value = typeof label === 'string' && label.trim() ? label.trim().slice(0, 120) : null;
    if (value) await this.write(LABEL, value);
    else await this.clear(LABEL);
    return value;
  }

  /** The local server's base address, normalised (no trailing slash). */
  async url() {
    const value = await this.read(URL);
    if (typeof value !== 'string' || !value.trim()) return DEFAULT_URL;
    return value.trim().replace(/\/+$/, '');
  }

  async saveUrl(url) {
    const value = typeof url === 'string' && url.trim() ? url.trim().replace(/\/+$/, '') : DEFAULT_URL;
    let parsed = null;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error('that is not a usable address');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('the address must be http or https');
    if (parsed.username || parsed.password) throw new Error('the address must not carry credentials');
    if (parsed.search || parsed.hash) throw new Error('the address must not carry a query or a fragment');
    await this.write(URL, value);
    return value;
  }

  /** The socket URL for this address. One connection per instance, at one fixed path. */
  async socketUrl() {
    const base = await this.url();
    return `${base.replace(/^http/i, 'ws')}/api/extension/socket`;
  }

  /** What this instance was executing when it was last suspended (a reconciliation fact). */
  async executing() {
    const value = await this.read(EXECUTING, 'session');
    if (!value || typeof value !== 'object' || typeof value.commandId !== 'string') return null;
    return { commandId: value.commandId, type: typeof value.type === 'string' ? value.type : null };
  }

  async saveExecuting(executing) {
    if (!executing) await this.clear(EXECUTING, 'session');
    else await this.write(EXECUTING, executing, 'session');
  }

  /** The stored payload package, or null. */
  async payload() {
    const value = await this.read(PAYLOAD);
    return value && typeof value === 'object' ? value : null;
  }

  async savePayload(packageData) {
    return this.write(PAYLOAD, packageData);
  }

  async clearPayload() {
    return this.clear(PAYLOAD);
  }

  /** Forgets the identity (the options page's "forget this browser"). Never clears the address. */
  async forget() {
    await this.clear(ID);
    return null;
  }
}
