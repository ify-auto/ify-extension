/**
 * TABS — the Chrome-level tab helpers this runtime needs, and nothing else.
 *
 * CDP can drive a document it is attached to; it cannot create a tab, wait for a tab to finish loading or
 * list what is open. Those are Chrome extension operations, so they live here, behind `chrome.tabs`, and
 * they never decide anything about payloads.
 */

/** How long a freshly opened tab may take before it is reported as not ready. */
export const READY_TIMEOUT_MS = 45000;

export class Tabs {
  /** @param {object} options @param {object} [options.chrome] @param {(step: string, detail?: any) => any} [options.log] */
  constructor({ chrome = globalThis.chrome, log = () => {} } = {}) {
    this.chrome = chrome;
    this.log = log;
  }

  /** One tab, or null when it is gone. */
  async get(tabId) {
    try {
      return await this.chrome.tabs.get(Number(tabId));
    } catch {
      return null;
    }
  }

  /** Every tab Chrome will let this extension see. */
  async query(filter = {}) {
    try {
      return (await this.chrome.tabs.query(filter)) ?? [];
    } catch {
      return [];
    }
  }

  /** Opens one tab in the background. Chrome's id is reported, never assumed. */
  async open(url, { active = false } = {}) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return { ok: false, error: 'invalid_target', message: 'a tab is opened at an http(s) url' };
    }
    try {
      const created = await this.chrome.tabs.create({ url, active: active === true });
      if (!Number.isInteger(created?.id)) {
        return { ok: false, error: 'target_gone', message: 'Chrome did not open a tab' };
      }
      this.log('tab-opened', `tab=${created.id} url=${url}`);
      return { ok: true, tabId: created.id, url: created.url ?? url, opened: true };
    } catch (error) {
      return { ok: false, error: 'target_gone', message: String(error?.message ?? error) };
    }
  }

  /** Closes one tab (only a tab this runtime opened is ever closed by it). */
  async close(tabId) {
    try {
      await this.chrome.tabs.remove(Number(tabId));
      return { ok: true, closed: true };
    } catch {
      return { ok: true, closed: false };
    }
  }

  /**
   * Waits for a tab to reach `status: 'complete'`, or the timeout.
   *
   * A tab that is already complete resolves at once: waiting for an event that will never fire is how a
   * navigation looks like a timeout.
   */
  wait(tabId, timeoutMs = READY_TIMEOUT_MS) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          this.chrome.tabs.onUpdated.removeListener(onUpdated);
        } catch {
          // No listener was installed.
        }
        resolve(value);
      };

      const onUpdated = (updatedTabId, info) => {
        if (updatedTabId !== Number(tabId) || info?.status !== 'complete') return;
        this.get(tabId).then((tab) =>
          finish(
            tab
              ? { ok: true, tabId: Number(tabId), url: tab.url ?? null }
              : { ok: false, error: 'target_gone', message: 'the tab disappeared while loading' }
          )
        );
      };

      const timer = setTimeout(() => {
        this.get(tabId).then((tab) =>
          finish(
            tab?.status === 'complete'
              ? { ok: true, tabId: Number(tabId), url: tab.url ?? null }
              : { ok: false, error: 'target_gone', message: `the page did not become ready in ${timeoutMs} ms` }
          )
        );
      }, timeoutMs);
      timer?.unref?.();

      try {
        this.chrome.tabs.onUpdated.addListener(onUpdated);
      } catch {
        // A Chrome build without the listener leaves the immediate check below.
      }

      this.get(tabId).then((tab) => {
        if (tab?.status === 'complete') finish({ ok: true, tabId: Number(tabId), url: tab.url ?? null });
      });
    });
  }

  /** Updates one tab's url (the fallback when CDP cannot navigate an unattached target). */
  async update(tabId, url, { active = false } = {}) {
    try {
      const tab = await this.chrome.tabs.update(Number(tabId), { url, active: active === true });
      return { ok: true, tabId: Number(tabId), url: tab?.url ?? url };
    } catch (error) {
      return { ok: false, error: 'target_gone', message: String(error?.message ?? error) };
    }
  }
}
