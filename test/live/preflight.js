/**
 * SERVER-SIDE PREFLIGHT — the live suite's own foundation, checked before a browser is launched.
 *
 * It proves the part of the live environment that does not involve Chrome: the fixture site answers, the
 * signed payload is VERIFIED and committed by the production pipeline, the installation-root variable is
 * readable through the scope resolver, a session can be created through the supported route, and the socket
 * gateway can compose the CONTROL `start` context for it. If this fails, a browser launch would only obscure
 * the reason.
 *
 * Run with: node test/live/preflight.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildPayload, createFixtureSite, createStubMain } from './fixture.js';
import { createArtifacts, freePort, skipWithoutLocal, testKeypair } from './harness.js';
import { startLocal } from './local.js';

// This suite drives the REAL local server, so it needs that checkout beside this one.
skipWithoutLocal('live/preflight');

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const scratch = mkdtempSync(join(tmpdir(), 'ify-live-preflight-'));
const artifacts = createArtifacts('preflight');
const fixture = createFixtureSite();
const { privateKey, trustedKeys } = testKeypair();

let local = null;
let stub = null;
try {
  const fixturePort = await freePort();
  await fixture.listen(fixturePort);
  const fixtureUrl = fixture.url('/live');
  console.log(`  fixture: ${fixtureUrl}`);

  const payloadId = 'live';
  const scripts = {
    main: 'void 0; /* the live suite replaces this */'
  };
  const manifest = {
    id: payloadId,
    version: '1.0.0',
    engine: '1.0.0',
    schema: {
      variables: { account: { email: { type: 'string', required: true } } },
      events: [{ type: 'live', delivery: 'server' }]
    },
    pages: [{ id: 'LIVE', target: fixtureUrl, match: [`127.0.0.1:${fixturePort}`], script: ['main'] }]
  };
  const payload = buildPayload({ id: payloadId, version: '1.0.0', manifest, scripts, privateKey });

  const mainPort = await freePort();
  stub = createStubMain({ payload });
  await stub.listen(mainPort);

  const localPort = await freePort();
  local = await startLocal({ scratch, port: localPort, trustedKeys, mainPort });

  console.log('\n[1] the signed payload is verified and committed by the production pipeline');
  const seeded = await local.seed({ payloadId, variablePath: 'schema.variables.account.email', value: 'live@example.com' });
  check(seeded.ok === true, 'the payload gate opened', JSON.stringify(seeded).slice(0, 300));
  check(seeded.payload?.payloadId === payloadId, 'the active payload is the delivered one', String(seeded.payload?.payloadId));
  check(seeded.payload?.version === '1.0.0', 'and its version', String(seeded.payload?.version));
  check(seeded.active?.ok === true, 'the package is readable by a consumer');
  check(Object.keys(seeded.active?.record?.scripts ?? {}).length === 1, 'with the delivered script');
  check(typeof seeded.active?.record?.hashes?.manifest === 'undefined', 'hashes are per script and the manifest file');

  console.log('\n[2] the session route creates a session for the socket lane');
  const created = await local.createSession({ label: 'preflight', payloadId });
  check(created.ok === true, 'the session was created', JSON.stringify(created).slice(0, 300));
  check(String(created.sessionId).startsWith('SESSION-'), 'with a server-minted id', String(created.sessionId));

  console.log('\n[3] the CONTROL start context composes what the extension needs');
  const context = local.app.sockets.context(created.sessionId);
  check(context.ok === true, 'the context composes', JSON.stringify(context).slice(0, 300));
  check(/^EXEC(-[0-9A-Z]{4}){3}$/.test(context.data?.executionId ?? ''), 'with a server-minted run id', String(context.data?.executionId));
  check(context.data?.variables?.account?.email === 'live@example.com', 'the root variable is resolved', JSON.stringify(context.data?.variables));
  check(
    Array.isArray(context.data?.agreement) && context.data.agreement.includes('live'),
    'the manifest event agreement travels with it',
    JSON.stringify(context.data?.agreement)
  );
  check(
    Array.isArray(context.data?.targets) && context.data.targets[0]?.target === fixtureUrl,
    'and the manifest target',
    JSON.stringify(context.data?.targets)
  );

  console.log('\n[4] without a socket the server refuses rather than pretending');
  const start = await local.call('POST', '/api/extension/control', {
    extensionId: 'EXT-AAAA-BBBB-CCCC',
    action: 'start',
    sessionId: created.sessionId
  });
  check(start.body?.ok === false && start.body?.error === 'extension_offline', 'an offline instance is reported', JSON.stringify(start.body));
  check(local.sockets().length === 0, 'and no socket is invented');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the preflight threw: ${error?.message ?? error}`);
  console.log(error?.stack ?? '');
} finally {
  try {
    await local?.close();
  } catch {
    // Nothing to close.
  }
  await fixture.close().catch(() => {});
  await stub.close().catch(() => {});
  artifacts.write('preflight.log', local?.lines?.join('\n') ?? '');
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;
