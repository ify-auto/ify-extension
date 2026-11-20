/**
 * THE LOCAL SERVER, FOR REAL — plus the setup a live test must do: seed the access key and payload, and
 * optionally import one of the operator's local profiles (with its Gmail authorization) into the isolated
 * database. The payload is fetched, VERIFIED (SHA-256 per script, Ed25519 over the delivered hashes) and
 * committed by the production pipeline — the extension is then handed exactly what the local server stored.
 *
 * The one write this file performs that an operator could not perform from the cPanel is the stored access
 * key: a live suite has to authenticate the local server against the stub main server, and signing in needs a
 * key. It is written through the production credential store and never leaves this process.
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
 * @param {string|null} [input.cloneProfile] - a local profile label to import from the operator's real data
 * @param {string} [input.sourceDataDir] - where that real data lives (read-only source)
 */
export async function startLocal({
  scratch,
  port,
  trustedKeys,
  mainPort,
  cloneProfile = null,
  sourceDataDir = join(localRoot, 'data')
}) {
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

  // THE OPERATOR'S PROFILE IS IMPORTED BEFORE THE APP EXISTS, so the Gmail registry (built at composition)
  // already sees its authorization. The import reads the real data directory READ-ONLY and writes only to
  // this run's scratch database; the real profile, token and key are never modified.
  const profileSeed = cloneProfile
    ? importProfile({ db, label: cloneProfile, dataDir, sourceDataDir })
    : null;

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
  async function createSession({ label = 'live', payloadId = null, extensionId = null, localProfileId = null } = {}) {
    const created = await call('POST', '/api/sessions', {
      label,
      mode: 'headful',
      payloadId,
      ...(extensionId ? { extensionId } : {}),
      ...(localProfileId ? { localProfileId } : {})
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

  return {
    app,
    base,
    port,
    call,
    lines,
    seed,
    createSession,
    sockets,
    runtimeStatus,
    close,
    profile: profileSeed?.ok === true ? profileSeed.profile : null,
    profileSeed
  };
}



/**
 * IMPORTS ONE LOCAL PROFILE (AND ITS GMAIL AUTHORIZATION) FROM THE OPERATOR'S REAL DATA.
 *
 * Read-only source, scratch-destination: the source database is opened with `readOnly: true`, only the
 * profile's own rows are copied, and the Gmail key file is copied so the sealed token/agency secret remain
 * readable. Nothing in the real data directory is written. The profile is imported WITHOUT extension
 * assignments; the live test assigns its own extension to the profile after Chrome registers it.
 *
 * @param {{db: object, label: string, dataDir: string, sourceDataDir: string}} input
 */
function importProfile({ db, label, dataDir, sourceDataDir }) {
  const sourceFile = join(sourceDataDir, 'ify-local.db');
  const sourceKey = join(sourceDataDir, 'config', 'gmail.key');
  if (!existsSync(sourceFile)) {
    return refusal('profile_seed_missing', `the source database ${sourceFile} does not exist`);
  }
  if (!existsSync(sourceKey)) {
    return refusal('profile_seed_key_missing', `the Gmail key ${sourceKey} does not exist`);
  }

  let source = null;
  try {
    source = new DatabaseSync(sourceFile, { readOnly: true });
    const profile = source
      .prepare(
        'SELECT id, label, gmail, created_at, updated_at FROM profiles WHERE label = ? ORDER BY created_at, rowid LIMIT 1'
      )
      .get(String(label ?? '').trim());
    if (!profile) {
      return refusal('profile_seed_missing', `no local profile is labelled "${label}" in ${sourceDataDir}`);
    }

    const gmail = source.prepare('SELECT * FROM profile_gmail WHERE profile_id = ?').get(profile.id) ?? null;
    const data = source.prepare('SELECT * FROM profile_data WHERE profile_id = ?').get(profile.id) ?? null;
    const agency =
      source.prepare("SELECT * FROM settings WHERE key = 'agencyOAuth'").get() ?? null;

    // The key is read by the Gmail store when it opens a token; it must exist before the app is built.
    mkdirSync(join(dataDir, 'config'), { recursive: true });
    copyFileSync(sourceKey, join(dataDir, 'config', 'gmail.key'));

    const target = db.get();
    target.exec('BEGIN');
    try {
      target
        .prepare('INSERT OR REPLACE INTO profiles (id, label, gmail, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(profile.id, profile.label, profile.gmail, profile.created_at, profile.updated_at);

      if (gmail) {
        target
          .prepare(
            `INSERT OR REPLACE INTO profile_gmail
               (profile_id, email, scope, token_cipher, expires_at, connected_at, updated_at, last_error, client_fingerprint)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            gmail.profile_id,
            gmail.email,
            gmail.scope,
            gmail.token_cipher,
            gmail.expires_at,
            gmail.connected_at,
            gmail.updated_at,
            gmail.last_error,
            gmail.client_fingerprint
          );
      }
      if (data) {
        target
          .prepare('INSERT OR REPLACE INTO profile_data (profile_id, value, updated_at) VALUES (?, ?, ?)')
          .run(data.profile_id, data.value, data.updated_at);
      }
      if (agency) {
        target
          .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
          .run(agency.key, agency.value, agency.updated_at);
      }
      target.exec('COMMIT');
    } catch (error) {
      target.exec('ROLLBACK');
      return refusal('profile_seed_failed', 'the profile could not be written to the isolated database', {
        message: error?.message ?? String(error)
      });
    }

    return {
      ok: true,
      profile: { id: profile.id, label: profile.label, gmail: profile.gmail },
      gmail: Boolean(gmail),
      agency: Boolean(agency)
    };
  } catch (error) {
    return refusal('profile_seed_failed', 'the source profile could not be read', {
      message: error?.message ?? String(error)
    });
  } finally {
    try {
      source?.close();
    } catch {
      // Already closed.
    }
  }
}

