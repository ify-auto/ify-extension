/**
 * DOMAIN OWNERSHIP — reference-counted `enable`/`disable`, per debugger target.
 *
 * The rule this class exists for: a CDP domain is enabled ONCE per target and belongs to EVERY owner that
 * asked for it. Two payload executions may both want `Network`; the second must not re-enable it, and the
 * first must not disable it while the second is still using it.
 *
 *   acquire(owner, tab, 'Network')   owners = { A }              → Network.enable
 *   acquire(B, tab, 'Network')       owners = { A, B }           → no command
 *   release(A, tab, 'Network')       owners = { B }              → no command
 *   release(B, tab, 'Network')       owners = { }                → Network.disable
 *
 * A detach removes the whole target's bookkeeping: Chrome has already dropped the domain with the
 * session, and sending `disable` into it would be a command to a target that no longer exists.
 */

import { IFYError } from '../core/Errors.js';
import { DOMAINS as ALLOWED, domainOf } from './Engine.js';
import { ERRORS } from '../core/Protocol.js';

const keyOf = (tabId, sessionId) => `${Number(tabId)}:${sessionId ?? ''}`;

export class Domains {
  /**
   * @param {object} options
   * @param {object} options.engine - the CDP Engine
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ engine, log = () => {} }) {
    this.engine = engine;
    this.log = log;
    /** targetKey -> Map<domain, Map<owner, count>> */
    this.owners = new Map();
    /** targetKey -> Set<domain> — what is actually enabled right now. */
    this.enabled = new Map();
    /** targetKey -> Promise — enable/disable commands for one target run in order. */
    this.locks = new Map();
  }

  /** Serialises the domain commands of one target, so two acquisitions cannot race into two enables. */
  async locked(targetKey, task) {
    const previous = this.locks.get(targetKey) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.locks.set(
      targetKey,
      next.catch(() => {})
    );
    return next;
  }

  /** Whether a domain is currently enabled for a target. */
  active(tabId, domain, sessionId = null) {
    return this.enabled.get(keyOf(tabId, sessionId))?.has(domain) === true;
  }

  /** The owners of one domain on one target. */
  ownersOf(tabId, domain, sessionId = null) {
    const map = this.owners.get(keyOf(tabId, sessionId));
    return [...(map?.get(domain)?.keys() ?? [])];
  }

  /**
   * Acquires one domain for one owner, enabling it only when this is the first owner.
   *
   * @returns {Promise<{ok: true, enabled: boolean}|{ok: false, error: string, message: string}>}
   */
  async acquire(owner, tabId, domain, { sessionId = null } = {}) {
    if (!ALLOWED.includes(domain)) {
      return { ok: false, error: ERRORS.unsupported_command, message: `the ${domain} domain is not available here` };
    }
    const targetKey = keyOf(tabId, sessionId);
    const wanted = String(owner ?? 'unknown');

    return this.locked(targetKey, async () => {
      const map = this.owners.get(targetKey) ?? new Map();
      this.owners.set(targetKey, map);
      const holders = map.get(domain) ?? new Map();

      const before = [...holders.values()].reduce((total, count) => total + count, 0);
      holders.set(wanted, (holders.get(wanted) ?? 0) + 1);
      map.set(domain, holders);

      const alreadyEnabled = this.enabled.get(targetKey)?.has(domain) === true;
      if (before > 0 && alreadyEnabled) return { ok: true, enabled: true, reused: true };

      try {
        await this.engine.send(tabId, `${domain}.enable`, {}, sessionId);
      } catch (error) {
        // A failed enable must not leave ownership behind.
        holders.set(wanted, holders.get(wanted) - 1);
        if (holders.get(wanted) <= 0) holders.delete(wanted);
        if (holders.size === 0) map.delete(domain);
        const code = error instanceof IFYError ? error.code : ERRORS.unsupported_command;
        this.log('domain-enable-failed', `${domain} tab=${tabId} ${code}: ${error?.message ?? error}`);
        return { ok: false, error: code, message: error?.message ?? String(error) };
      }

      const set = this.enabled.get(targetKey) ?? new Set();
      set.add(domain);
      this.enabled.set(targetKey, set);
      this.log('domain-enabled', `${domain} tab=${tabId} owner=${wanted}`);
      return { ok: true, enabled: true, reused: false };
    });
  }

  /**
   * Releases one acquisition. The domain is disabled only when NO owner remains.
   *
   * Disabling is best-effort: a target that vanished has nothing to disable, and that is not a failure
   * of the release itself.
   */
  async release(owner, tabId, domain, { sessionId = null } = {}) {
    const targetKey = keyOf(tabId, sessionId);
    const wanted = String(owner ?? 'unknown');

    return this.locked(targetKey, async () => {
      const map = this.owners.get(targetKey);
      const holders = map?.get(domain);
      if (!holders || !holders.has(wanted)) return { ok: true, disabled: false, reason: 'not_owned' };

      const count = holders.get(wanted) - 1;
      if (count > 0) holders.set(wanted, count);
      else holders.delete(wanted);
      if (holders.size === 0) map.delete(domain);

      const remaining = [...holders.values()].reduce((total, value) => total + value, 0);
      if (remaining > 0) return { ok: true, disabled: false, remaining };

      this.enabled.get(targetKey)?.delete(domain);
      try {
        await this.engine.send(tabId, `${domain}.disable`, {}, sessionId);
        this.log('domain-disabled', `${domain} tab=${tabId}`);
        return { ok: true, disabled: true };
      } catch (error) {
        // The session may already be gone; ownership is released either way.
        this.log('domain-disable-failed', `${domain} tab=${tabId} ${error?.message ?? error}`);
        return { ok: true, disabled: false, message: String(error?.message ?? error) };
      }
    });
  }

  /** Releases every domain one owner holds (an execution ended). */
  async releaseOwner(owner) {
    const wanted = String(owner ?? 'unknown');
    const released = [];
    for (const [targetKey, map] of [...this.owners.entries()]) {
      const [tab, session] = targetKey.split(':');
      for (const [domain, holders] of [...map.entries()]) {
        if (!holders.has(wanted)) continue;
        const result = await this.release(wanted, Number(tab), domain, { sessionId: session || null });
        released.push({ tabId: Number(tab), domain, ...result });
      }
    }
    return { ok: true, released };
  }

  /** Forgets one target (a detach): Chrome dropped the domains with the session. */
  purge(tabId, sessionId = null) {
    const targetKey = keyOf(tabId, sessionId);
    this.owners.delete(targetKey);
    this.enabled.delete(targetKey);
    return { ok: true };
  }

  /** Forgets every target (a stop). */
  reset() {
    this.owners.clear();
    this.enabled.clear();
    return { ok: true };
  }

  /** The options page's non-secret view. */
  state() {
    return [...this.enabled.entries()].map(([target, set]) => ({
      target,
      domains: [...set].map((domain) => ({
        domain,
        owners: [...(this.owners.get(target)?.get(domain)?.keys() ?? [])]
      }))
    }));
  }
}

export { domainOf };

