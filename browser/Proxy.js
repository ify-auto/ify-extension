/**
 * PROXY — apply, read back, clear. APPLICATION ONLY, with the same semantics as the legacy bridge.
 *
 * A proxy in Chrome is a PROFILE setting, not a tab setting: applying one changes every tab in this Chrome
 * profile. That is why the capability is declared by the manifest and why this class never tests a proxy —
 * reachability is the local server's job, over its own socket, with no extension involved.
 *
 * WHAT IT DOES PROVE: Chrome stored the configuration. `apply()` reads the value back before it reports
 * success, because "I called the API" and "the proxy is in force" are different facts.
 */

const SCHEMES = ['http', 'https', 'socks4', 'socks5'];

const refusal = (error, message) => ({ ok: false, error, message });

export class Proxy {
  /**
   * @param {object} options
   * @param {object} [options.chrome]
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ chrome = globalThis.chrome, log = () => {} } = {}) {
    this.chrome = chrome;
    this.log = log;
    /** The configuration this instance applied, without credentials in the public view. */
    this.applied = null;
    this.credentials = null;
  }

  /** The proxy currently applied by THIS instance, or null. */
  current() {
    if (!this.applied) return null;
    const { username, password, ...rest } = this.applied;
    return { ...rest, authenticated: Boolean(username || password) };
  }

  /** Applies one proxy configuration (or clears when `proxy` is null). */
  async apply(proxy) {
    if (!this.chrome?.proxy?.settings) return refusal('unsupported_command', 'this Chrome build has no proxy API');
    if (proxy === null || proxy === undefined) return this.clear();

    const scheme = typeof proxy.scheme === 'string' ? proxy.scheme.toLowerCase() : '';
    if (!SCHEMES.includes(scheme)) {
      return refusal('invalid_request', `"${proxy.scheme}" is not a proxy scheme Chrome accepts`);
    }
    const host = typeof proxy.host === 'string' ? proxy.host.trim() : '';
    const port = Number(proxy.port);
    if (!host) return refusal('invalid_request', 'the proxy has no host');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return refusal('invalid_request', 'the proxy port is not a usable port');
    }

    const bypass =
      typeof proxy.bypass === 'string' && proxy.bypass.trim()
        ? proxy.bypass
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean)
        : ['127.0.0.1', 'localhost', '::1'];

    const config = {
      mode: 'fixed_servers',
      rules: { singleProxy: { scheme, host, port }, bypassList: bypass }
    };

    try {
      await this.chrome.proxy.settings.set({ value: config, scope: 'regular' });
    } catch (error) {
      return refusal('proxy_rejected', `Chrome rejected the proxy configuration: ${error?.message ?? error}`);
    }

    this.credentials =
      typeof proxy.username === 'string' && proxy.username
        ? { username: proxy.username, password: typeof proxy.password === 'string' ? proxy.password : '' }
        : null;
    this.applied = {
      label: typeof proxy.label === 'string' ? proxy.label : null,
      id: typeof proxy.id === 'string' ? proxy.id : null,
      scheme,
      host,
      port,
      bypass: bypass.join(','),
      username: this.credentials ? this.credentials.username : null,
      password: null
    };

    // READ BACK: only what Chrome stored may be reported as applied.
    try {
      const stored = await this.chrome.proxy.settings.get({ incognito: false });
      const rule = stored?.value?.rules?.singleProxy;
      if (stored?.value?.mode !== 'fixed_servers' || rule?.host !== host || Number(rule?.port) !== port) {
        return refusal('proxy_rejected', 'Chrome did not store the proxy configuration it accepted');
      }
    } catch (error) {
      return refusal('proxy_rejected', `the applied proxy could not be read back: ${error?.message ?? error}`);
    }

    this.log('proxy-applied', `${scheme}://${host}:${port}`);
    return { ok: true, applied: this.current() };
  }

  /** Clears what this instance applied. */
  async clear() {
    if (!this.chrome?.proxy?.settings) return refusal('unsupported_command', 'this Chrome build has no proxy API');
    try {
      await this.chrome.proxy.settings.clear({ scope: 'regular' });
    } catch (error) {
      return refusal('proxy_rejected', `Chrome refused to clear the proxy: ${error?.message ?? error}`);
    }
    this.applied = null;
    this.credentials = null;
    this.log('proxy-cleared', null);
    return { ok: true, applied: null };
  }

  /**
   * Answers a proxy authentication challenge with the applied proxy's credentials.
   *
   * The credentials live in memory for exactly as long as the proxy is applied — never in storage.
   */
  install() {
    const listener = this.chrome?.webRequest?.onAuthRequired;
    if (!listener) return { ok: false, error: 'unsupported_command', message: 'this Chrome build has no webRequest API' };
    try {
      listener.addListener(
        (details) => {
          if (details.isProxy !== true) return undefined;
          if (this.credentials === null) return undefined;
          if (details.challenger?.host && this.applied && details.challenger.host !== this.applied.host) return undefined;
          return { authCredentials: { ...this.credentials } };
        },
        { urls: ['<all_urls>'] },
        ['blocking']
      );
      return { ok: true };
    } catch {
      return { ok: false, error: 'unsupported_command', message: 'this Chrome build refuses a blocking auth handler' };
    }
  }

  /** The options page's non-secret view. */
  state() {
    return { applied: this.current() };
  }
}
