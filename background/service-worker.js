/**
 * THE SERVICE WORKER — one Runtime per Chrome profile.
 *
 * Chrome suspends an MV3 worker after ~30 seconds without an event. The WebSocket keeps it awake while
 * messages arrive (the socket's own heartbeat provides them), and the alarm below is the safety net for the
 * case where it is suspended anyway: a worker that wakes up and finds itself disconnected reconnects, so a
 * CONTROL message waits at most one alarm period instead of until the operator opens the options page.
 *
 * NOTHING IS EXECUTED HERE. This file constructs the runtime, wires the two Chrome lifecycle hooks, and
 * answers the options page. Every decision lives in the modules the runtime composes.
 */

import { Runtime } from '../core/Runtime.js';

/** The one runtime of this worker life. */
let runtime = null;

/** A bounded ring of the worker's own log, readable from the options page. */
const LOG_LIMIT = 80;

async function note(step, detail) {
  try {
    const line = {
      step,
      detail: detail === undefined ? null : typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300),
      at: new Date().toISOString()
    };
    const stored = await chrome.storage.session.get('workerLog');
    const ring = Array.isArray(stored?.workerLog) ? stored.workerLog : [];
    ring.push(line);
    while (ring.length > LOG_LIMIT) ring.shift();
    await chrome.storage.session.set({ workerLog: ring });
  } catch {
    // A log that cannot be written must never break the runtime.
  }
}

/** Returns the runtime, constructing it only once per worker life. */
function current() {
  if (runtime === null) runtime = new Runtime({ chrome, log: (step, detail) => note(step, detail) });
  return runtime;
}

/** Starts the runtime and keeps the socket alive. Idempotent. */
async function boot() {
  const active = current();
  try {
    await active.start();
  } catch (error) {
    await note('boot-failed', error?.message ?? String(error));
  }
  return active;
}

const REVIVAL_ALARM = 'ify-runtime-revival';

function scheduleRevival() {
  try {
    chrome.alarms.create(REVIVAL_ALARM, { periodInMinutes: 0.5, delayInMinutes: 0.5 });
  } catch {
    // An unavailable alarms API leaves the socket heartbeat as the only revival path.
  }
}

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm?.name !== REVIVAL_ALARM) return;
    const active = await boot();
    if (active.socket.connected !== true) {
      await note('revival', 'asking the socket to reconnect');
      await active.connect();
    }
  });
}

if (chrome.runtime?.onStartup) chrome.runtime.onStartup.addListener(() => boot());
if (chrome.runtime?.onInstalled) chrome.runtime.onInstalled.addListener(() => boot());

/**
 * THE OPTIONS PAGE — the only message surface.
 *
 * `use: 'status'`  the non-secret snapshot
 * `use: 'connect'` reconnect now
 * `use: 'sync'`    ask the local server for the current payload package (a CONTROL sync)
 * `use: 'stop'`    close the socket deliberately
 * `use: 'forget'`  forget the issued identity (the server will issue a new one on the next hello)
 * `use: 'url'`     store the local server address
 * `use: 'label'`   store this profile's label
 */
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || message.__ify !== true) return undefined;

  (async () => {
    const active = await boot();
    switch (message.use) {
      case 'status':
        return { ok: true, status: active.status(), config: await active.configSnapshot?.() };
      case 'connect':
        return active.connect();
      case 'sync': {
        const sent = await active.requestPackage?.();
        return sent ?? { ok: false, error: 'unsupported' };
      }
      case 'stop':
        return active.stop('operator');
      case 'forget': {
        await active.config.forget();
        await active.connect();
        return { ok: true };
      }
      case 'url': {
        const saved = await active.config.saveUrl(message.url);
        await active.connect();
        return { ok: true, url: saved };
      }
      case 'label': {
        const saved = await active.config.saveLabel(message.label);
        await active.connect();
        return { ok: true, label: saved };
      }
      default:
        return { ok: false, error: 'unknown_request' };
    }
  })().then(
    (answer) => respond(answer ?? { ok: false }),
    (error) => respond({ ok: false, error: error?.message ?? 'failed' })
  );

  // The response is asynchronous.
  return true;
});

boot();
scheduleRevival();
