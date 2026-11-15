/**
 * THE LOCAL SERVER, FOR REAL — plus the two things a live test must set up.
 *
 * It starts the production composition root (`createApplication`) and the production HTTP listener
 * (`createLocalServer`) on an isolated port, in an isolated data directory, pointed at the stub main server.
 * The payload is fetched, VERIFIED (SHA-256 per script, Ed25519 over the delivered hashes) and committed by
 * the production pipeline — the extension is then handed exactly what the local server stored.
 *
 * The one write this file performs that an operator could not perform from the cPanel is the stored access
 * key: a live suite has to authenticate the local server against the stub main server, and signing in needs a
 * key. It is written through the production credential store and never leaves this process.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { localRoot } from './harness.js';

/** One refusal shape, so a caller branches on one field. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * Starts the local server.
 *
 * @param {object} input
 * @param {string} input.scratch - a temporary directory this run owns
 * @param {number} input.port - the isolated port to listen on
 * @param {Array} input.trustedKeys - the public key(s) the suite generated
 * @param {number} input.mainPort - where the stub main server listens
 */
export async function startLocal({ scratch, port, trustedKeys, mainPort }) {
  const dataDir = join(scratch, 'local');
  mkdirSync(dataDir, { recursive: true });

  // MUST be set before the first local module is imported: `paths.js` resolves these once, at import.
  process.env.LOCAL_DATA_DIR = dataDir;
  process.env.MAIN_URL = `http://127.0.0.1:${mainPort}`;
  process.env.LOCAL_PORT = String(port);

  const databaseFile = join(dataDir, 'ify-local.db');
  const load = (relative) => import(pathToFileURL(join(localRoot, 'src', relative)).href);

  const db = await load('sqlite/index.js');
  db.open(databaseFile);

  const { createApplication } = await load('app.js');
  const { createLocalServer } = await load('server.js');

  /** The server's own account of what happened — the evidence a failing live test needs. */
  const lines = [];
  const sink = {
    info: (scope, detail) => lines.push(`info ${scope} ${detail ? JSON.stringify(detail) : ''}`),
    warn: (scope, detail) => lines.push(`warn ${scope} ${detail ? JSON.stringify(detail) : ''}`),
    problem: (scope, detail) => lines.push(`problem ${scope} ${detail ? JSON.stringify(detail) : ''}`),
    error: (scope, detail) => lines.push(`error ${scope} ${detail ? JSON.stringify(detail) : ''}`),
    debug: () => {}
  };

  const app = createApplication({ databaseFile, trustedKeys, log: sink });
  const listener = createLocalServer({ app, port, log: sink }).listen(port, '127.0.0.1');
  await new Promise((resolveListen) => listener.once('listening', resolveListen));

  const base = `http://127.0.0.1:${port}`;

  /** One JSON call to the local server, exactly as the cPanel makes it. */
  async function call(method, path, body = null) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === null ? {} : { 'content-type': 'application/json' },
      body: body === null ? undefined : JSON.stringify(body)
    });
    let parsed = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    return { status: response.status, body: parsed };
  }

  const accountStore = await load('auth/account-store.js');
  const settings = await load('config/settings.js');
  const { clientDataStore } = await load('data/index.js');

  /**
   * Authenticates this local server against the stub main server, selects the payload, and lets the REAL
   * pipeline fetch, verify and commit it. Then seeds the installation-root variable value.
   */
  async function seed({ payloadId, variablePath = null, value = null } = {}) {
    accountStore.writeAccessKey('BLS-LIVE-TEST-KEY');
    accountStore.writeAccount({
      state: 'signed_in',
      connection: 'connected',
      profileId: 'PROF-LIVE-TEST-01',
      registered: true,
      profileStatus: 'active',
      keyStatus: 'active',
      ownerStatus: 'active'
    });

    settings.selectPayload(payloadId);
    const refreshed = await app.payloads.refresh();
    const gate = app.payloads.gate();
    if (gate.ready !== true) {
      return refusal(gate.blocked ?? 'payload_unavailable', gate.reason ?? 'the payload gate did not open', {
        refreshed
      });
    }

    if (variablePath) {
      // The PRODUCTION write: it validates the value against the manifest declaration and stores it in the
      // single `data` root, exactly as the profile form does.
      const written = await app.data.set({ path: variablePath, value });
      if (written.ok !== true) {
        return refusal(written.error ?? 'data_invalid', written.message ?? 'the variable was not stored', written);
      }
    }

    return { ok: true, payload: app.payloads.status(), active: app.payloads.active(), gate };
  }

  /** Creates one session through the supported HTTP route (no local profile: the installation root). */
  async function createSession({ label = 'live', payloadId = null, extensionId = null } = {}) {
    const created = await call('POST', '/api/sessions', {
      label,
      mode: 'headful',
      payloadId,
      ...(extensionId ? { extensionId } : {})
    });
    if (created.body?.ok !== true) return refusal('session_create_failed', 'the session was not created', created);
    const sessionId = created.body.session?.id ?? created.body.id ?? null;
    if (!sessionId) return refusal('session_create_failed', 'the session has no id', created.body);
    return { ok: true, sessionId, session: created.body.session ?? null };
  }

  /** The live sockets, as the extension itself reports them. */
  function sockets() {
    return app.sockets.list().sockets;
  }

  /** One socket's status history (the extension's own EVENT status reports). */
  function runtimeStatus(extensionId) {
    return app.sockets.status(extensionId);
  }

  async function close() {
    try {
      app.sockets.closeAll('suite-ended');
    } catch {
      // No socket was open.
    }
    await new Promise((resolveClose) => listener.close(resolveClose));
    try {
      await app.shutdown();
    } catch {
      // Already closed.
    }
  }

  return { app, base, port, call, lines, seed, createSession, sockets, runtimeStatus, close };
}


