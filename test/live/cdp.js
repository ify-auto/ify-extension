/**
 * A SMALL DEVTOOLS-PROTOCOL CLIENT, and the Chrome launcher.
 *
 * This is the test harness's own connection to Chrome — the same mechanism the existing
 * `local/test/integration/chrome.test.js` uses to install an unpacked extension and read a page. It is
 * NOT the extension's `chrome.debugger`: the extension attaches to a tab itself, and the two are separate
 * debugger clients by design.
 */

import { spawn } from 'node:child_process';

import { until, sleep } from './harness.js';

export class Cdp {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.next = 0;
    this.pending = new Map();
    this.events = [];
    this.listeners = new Set();
  }

  async open() {
    this.socket = new WebSocket(this.url);
    await new Promise((resolveOpen, rejectOpen) => {
      this.socket.addEventListener('open', resolveOpen, { once: true });
      this.socket.addEventListener('error', () => rejectOpen(new Error(`the DevTools socket refused ${this.url}`)), {
        once: true
      });
    });
    this.socket.addEventListener('message', (event) => {
      let message = null;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
        else entry.resolve(message.result);
        return;
      }
      this.events.push(message);
      for (const listener of this.listeners) {
        try {
          listener(message);
        } catch {
          // A listener that throws must not break the client.
        }
      }
    });
    return this;
  }

  /** One command. A timeout is a failure, never a silent `undefined`. */
  send(method, params = {}, timeoutMs = 20000) {
    const id = (this.next += 1);
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectSend(new Error(`${method} did not answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend, timer, method });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  onEvent(handler) {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  /** `Runtime.evaluate` with `awaitPromise`, returning the value itself. */
  async evaluate(expression, { awaitPromise = true } = {}) {
    const answer = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (answer?.exceptionDetails) {
      return { ok: false, error: answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text };
    }
    return { ok: true, value: answer?.result?.value ?? null };
  }

  close() {
    try {
      this.socket?.close();
    } catch {
      // Already closed.
    }
  }
}

/** Launches a real Chrome on its own throwaway profile and its own DevTools port. */
export function launchChrome(executable, { profileDir, port, log, backForwardCache = false }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    // The main suites keep bfcache off for deterministic navigation. A dedicated test opts back in: the
    // page must be eligible for the back/forward cache, which is the case this harness needs to reproduce.
    `--disable-features=Translate${backForwardCache ? '' : ',BackForwardCache'}`,
    ...(backForwardCache ? ['--enable-features=BackForwardCache'] : []),
    '--disable-component-update',
    '--disable-sync',
    // Chrome 137+ retired `--load-extension`; the extension is installed over CDP instead, which needs
    // this gate. The old switch is deliberately NOT passed too: loading one directory twice makes Chrome
    // refuse to start the service worker.
    '--enable-unsafe-extension-debugging',
    '--window-size=1200,900',
    'about:blank'
  ];
  const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', (chunk) => {
    const text = String(chunk);
    output.push(text);
    log?.('chrome.stdout', text.trim().slice(0, 400));
  });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    output.push(text);
    log?.('chrome.stderr', text.trim().slice(0, 400));
  });
  return { child, output, profileDir, port, close: () => closeChrome(child) };
}

/** Ends one Chrome process this harness started — and only that one. */
export async function closeChrome(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill();
  } catch {
    // Already gone.
  }
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    sleep(5000).then(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    })
  ]);
}

/** Waits for the DevTools endpoint of one browser. */
export async function devtoolsVersion(port, timeoutMs = 30000) {
  return until(
    async () => {
      try {
        return await fetch(`http://127.0.0.1:${port}/json/version`).then((response) => response.json());
      } catch {
        return null;
      }
    },
    { timeoutMs, stepMs: 250, label: `the DevTools endpoint on ${port}` }
  );
}

/** The browser-level targets, as Chrome reports them. */
export async function listTargets(port) {
  try {
    return await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
  } catch {
    return [];
  }
}

/**
 * Installs the unpacked extension over CDP and returns the id Chrome gave it.
 *
 * `Extensions.loadUnpacked` is the supported automation path in a modern Chrome.
 */
export async function loadExtension(port, path) {
  const version = await devtoolsVersion(port);
  const cdp = await new Cdp(version.webSocketDebuggerUrl).open();
  try {
    const answer = await cdp.send('Extensions.loadUnpacked', { path }, 30000);
    return answer?.id ?? null;
  } finally {
    cdp.close();
  }
}

/** The extension's service worker target, once Chrome has started it. */
export async function workerTarget(port, chromeExtensionId, timeoutMs = 40000) {
  return until(
    async () => {
      const targets = await listTargets(port);
      return (
        targets.find(
          (target) =>
            target.type === 'service_worker' &&
            String(target.url).startsWith(`chrome-extension://${chromeExtensionId}/`) &&
            String(target.url).includes('background')
        ) ?? null
      );
    },
    { timeoutMs, stepMs: 250, label: 'the extension service worker' }
  );
}

/**
 * POINTS THE INSTALLED EXTENSION AT THIS SUITE'S LOCAL SERVER — through the extension's own options surface.
 *
 * A fresh Chrome profile has an empty `chrome.storage.local`, so the extension uses its shipped default
 * (`http://127.0.0.1:4319`). The suite runs the local server on an isolated port, so the address is written
 * exactly as the options page writes it, and the runtime is asked to reconnect through the channel the
 * options page uses (`chrome.runtime.sendMessage`). That is the operator's documented action
 * ("Options → Save and reconnect"), performed over CDP instead of by hand.
 *
 * The options page is left OPEN: it keeps the MV3 worker alive for the length of a multi-minute suite, which
 * is what an operator watching the run would also be doing.
 */
export async function configureExtension(port, chromeExtensionId, serverUrl) {
  const options = await openPage(port, `chrome-extension://${chromeExtensionId}/options/options.html`);

  await until(
    async () => {
      const ready = await options.cdp.evaluate('typeof chrome !== "undefined" && !!chrome.runtime && !!chrome.storage');
      return ready.ok === true && ready.value === true;
    },
    { timeoutMs: 20000, stepMs: 200, label: 'the options page extension APIs' }
  );

  const stored = await options.cdp.evaluate(
    `chrome.storage.local.set({ serverUrl: ${JSON.stringify(serverUrl)} }).then(() => true)`
  );
  if (stored.ok !== true || stored.value !== true) throw new Error('the address was not stored by the options page');

  // The runtime may already be connected to the DEFAULT address (the shipped `http://127.0.0.1:4319`). A
  // connect on a live socket is a no-op, so the options page's own "Disconnect" is used first — after which
  // "Reconnect" reads the NEW address.
  const stop = await options.cdp
    .evaluate(`chrome.runtime.sendMessage({ __ify: true, use: 'stop' }).then((r) => JSON.stringify(r ?? null))`)
    .catch(() => null);
  await options.cdp.evaluate('new Promise((resolve) => setTimeout(resolve, 250))').catch(() => null);

  // The same message the options page sends when the operator clicks "Reconnect".
  const connect = await options.cdp.evaluate(
    `chrome.runtime.sendMessage({ __ify: true, use: 'connect' }).then((r) => JSON.stringify(r ?? null))`
  );
  const answered = connect.ok === true && typeof connect.value === 'string' ? JSON.parse(connect.value) : null;
  const stopped = stop?.ok === true && typeof stop.value === 'string' ? JSON.parse(stop.value) : null;

  await workerTarget(port, chromeExtensionId).catch(() => null);
  return { ok: true, serverUrl, options, answered, stopped };
}

/**
 * Asks the extension to connect — the two messages the options page sends ("Reconnect" and its own status
 * poll). Repeated by the suite while it waits: an operator would click again, and a worker that was suspended
 * needs an event to wake it.
 */
export async function wake(options) {
  if (!options?.cdp) return null;
  const connect = await options.cdp
    .evaluate(`chrome.runtime.sendMessage({ __ify: true, use: 'connect' }).then((r) => JSON.stringify(r ?? null))`)
    .catch(() => null);
  const status = await options.cdp
    .evaluate(`chrome.runtime.sendMessage({ __ify: true, use: 'status' }).then((r) => JSON.stringify(r?.status?.state ?? null))`)
    .catch(() => null);
  return { connect: connect ?? null, status: status ?? null };
}

/** The extension's own worker log (its `workerLog` ring), read through the options page. */
export async function workerLog(options) {
  if (!options?.cdp) return [];
  const read = await options.cdp
    .evaluate(`chrome.storage.session.get('workerLog').then((v) => JSON.stringify((v.workerLog || []).slice(-25)))`)
    .catch(() => null);
  if (!read?.ok || typeof read.value !== 'string') return [];
  try {
    return JSON.parse(read.value);
  } catch {
    return [];
  }
}

/** Opens a page target for a url and returns its CDP client. */
export async function openPage(port, url) {
  const version = await devtoolsVersion(port);
  const browser = await new Cdp(version.webSocketDebuggerUrl).open();
  let targetId = null;
  try {
    const created = await browser.send('Target.createTarget', { url });
    targetId = created.targetId;
  } finally {
    browser.close();
  }
  const target = await until(
    async () => {
      const targets = await listTargets(port);
      return targets.find((entry) => entry.id === targetId) ?? null;
    },
    { timeoutMs: 20000, stepMs: 150, label: `the page target for ${url}` }
  );
  const cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  await cdp.send('Page.enable').catch(() => {});
  await cdp.send('Runtime.enable').catch(() => {});
  return { cdp, target, targetId };
}

/** The page target currently showing a url fragment, or null. */
export async function findPage(port, includes) {
  const targets = await listTargets(port);
  return targets.find((target) => target.type === 'page' && String(target.url).includes(includes)) ?? null;
}

/** Connects to one page target (a page the EXTENSION opened, for example). */
export async function attachPage(target) {
  const cdp = await new Cdp(target.webSocketDebuggerUrl).open();
  await cdp.send('Page.enable').catch(() => {});
  await cdp.send('Runtime.enable').catch(() => {});
  return cdp;
}

/** Closes one page target the suite no longer needs (an operator closes tabs too). */
export async function closePage(port, includes) {
  const target = await findPage(port, includes);
  if (!target) return { ok: true, closed: false };
  const version = await devtoolsVersion(port);
  const browser = await new Cdp(version.webSocketDebuggerUrl).open();
  try {
    await browser.send('Target.closeTarget', { targetId: target.id }).catch(() => null);
    return { ok: true, closed: true };
  } finally {
    browser.close();
  }
}

/** A page's own record of what a payload did, read over CDP. */
export async function readSummary(cdp) {
  const answer = await cdp.evaluate('JSON.stringify(window.__ifyLive ?? null)');
  if (answer.ok !== true || typeof answer.value !== 'string' || answer.value === 'null') return null;
  try {
    return JSON.parse(answer.value);
  } catch {
    return null;
  }
}

/** Waits for a page summary that satisfies a predicate. */
export async function untilSummary(cdp, predicate, { timeoutMs = 20000, label = 'the payload summary' } = {}) {
  return until(
    async () => {
      const summary = await readSummary(cdp);
      return summary && predicate(summary) ? summary : null;
    },
    { timeoutMs, stepMs: 200, label }
  );
}


