/**
 * Unit test: PAYLOAD SYNCHRONIZATION — validate, verify, store, replace, revoke.
 *
 * The point of these checks is that the extension refuses what the server would have refused: a package
 * whose hash does not match is not stored, a stale version never rolls a newer one back, and a revocation
 * only withdraws the version it names. No network and no browser are involved.
 *
 * Run with: node test/unit/payload.test.js
 */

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
const section = (n, title) => console.log(`\n[${n}] ${title}`);

// ------------------------------------------------------------------ the chrome stub
const store = new Map();
globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => ({ [key]: store.get(key) }),
      set: async (values) => Object.entries(values).forEach(([key, value]) => store.set(key, value)),
      remove: async (key) => store.delete(key)
    },
    session: {
      get: async (key) => ({ [key]: store.get(key) }),
      set: async (values) => Object.entries(values).forEach(([key, value]) => store.set(key, value)),
      remove: async (key) => store.delete(key)
    }
  }
};

const { Config } = await import('../../core/Config.js');
const { Store } = await import('../../payload/Store.js');
const { Sync, sha256, compare } = await import('../../payload/Sync.js');
const { Manifest } = await import('../../payload/Manifest.js');

const config = new Config({ chrome: globalThis.chrome });
const payloadStore = new Store({ config });
const sync = new Sync({ store: payloadStore });

const sources = { diagnose: 'IFY.event.send("health", { ok: true });', submit: 'void 0;' };
const manifest = {
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: { events: [{ type: 'health' }] },
  pages: [{ id: 'BLS-MAR', match: ['blsinternational.com'], script: ['diagnose', 'submit'] }]
};

async function packageFor(overrides = {}) {
  const scripts = { ...sources };
  const hashes = {
    'manifest.json': 'f'.repeat(64),
    diagnose: await sha256(scripts.diagnose),
    submit: await sha256(scripts.submit)
  };
  return {
    payloadId: 'blsify',
    version: '1.5.1',
    manifest: { ...manifest },
    scripts,
    hashes,
    signature: { token: 'source', delivery: 'delivery' },
    ...overrides
  };
}

section(1, 'a valid package is verified and stored');
const first = await sync.apply(await packageFor());
check(first.ok === true, 'the package is accepted');
check(first.data.synchronized === true && first.data.version === '1.5.1', 'and reported as synchronized');
check(first.data.hashed === true, 'integrity was checked');
check(first.data.signature === true, 'the server signature metadata is kept');
const stored = await payloadStore.read();
check(stored?.payloadId === 'blsify' && stored?.version === '1.5.1', 'the package is readable afterwards');
check(Object.keys(stored.scripts).length === 2, 'both scripts are stored');
check(stored.manifest instanceof Manifest, 'and read through a Manifest');

section(2, 'integrity is checked per script');
const tampered = await packageFor({ scripts: { ...sources, diagnose: 'eval("x")' } });
const refused = await sync.apply(tampered);
check(refused.ok === false && refused.error === 'payload_invalid', 'a script that does not match its hash is refused');
check(String(refused.message).includes('diagnose'), 'and the refusal names the script');
check((await payloadStore.read()).version === '1.5.1', 'the stored package is untouched');

const missing = await packageFor();
delete missing.hashes.submit;
check((await sync.apply(missing)).error === 'payload_invalid', 'a missing hash is refused');
const malformed = await packageFor();
malformed.hashes.submit = 'nothex';
check((await sync.apply(malformed)).error === 'payload_invalid', 'a malformed hash is refused');

section(3, 'identity must agree with the manifest');
const wrongId = await packageFor();
wrongId.manifest = { ...manifest, id: 'other' };
check((await sync.apply(wrongId)).error === 'payload_mismatch', 'a manifest for another payload id is refused');
const wrongVersion = await packageFor({ version: '1.5.2' });
check((await sync.apply(wrongVersion)).error === 'payload_mismatch', 'a package whose version disagrees with its manifest is refused');

section(4, 'versions only move forward');
const older = await packageFor();
older.version = '1.5.0';
older.manifest = { ...manifest, version: '1.5.0' };
check((await sync.apply(older)).error === 'payload_superseded', 'a stale delivery never rolls a newer package back');
check(
  compare('1.5.1', '1.5.0') === 1 && compare('1.5.0', '1.5.1') === -1 && compare('1.5.1', '1.5.1') === 0,
  'the comparison is numeric, not lexical'
);

const newer = await packageFor({ version: '1.6.0' });
newer.manifest = { ...manifest, version: '1.6.0' };
const updated = await sync.apply(newer);
check(updated.ok === true && updated.data.version === '1.6.0', 'a newer version replaces the stored one');
check((await payloadStore.read()).version === '1.6.0', 'and is what the store holds');

section(5, 'routing is the manifest rule');
const matched = await sync.match('https://morocco.blsinternational.com/visa');
check(matched.ok === true && matched.pageId === 'BLS-MAR', 'a matching url resolves its page');
check(matched.scripts.map((entry) => entry.name).join(',') === 'diagnose,submit', 'and the scripts in order');
check(matched.manifest.id === 'blsify', 'the manifest travels with the decision');
check((await sync.match('https://example.com/')).error === 'page_not_found', 'a non-matching url has no page');
check((await sync.interesting('https://morocco.blsinternational.com/x')) === true, 'the prefilter recognises a match string');
check((await sync.interesting('https://example.com/x')) === false, 'and rejects an idle url');

section(6, 'revocation is version-specific');
const notStored = await sync.revoke({ payloadId: 'blsify', version: '1.0.0' });
check(notStored.ok === true && notStored.data.revoked === false, 'another version is not withdrawn');
const revoked = await sync.revoke({ payloadId: 'blsify', version: '1.6.0' });
check(revoked.ok === true && revoked.data.revoked === true, 'the named version is withdrawn');
check((await payloadStore.read()) === null, 'and nothing is stored afterwards');
check(
  (await sync.match('https://morocco.blsinternational.com/')).error === 'payload_missing',
  'with no package there is no routing'
);

section(7, 'an invalid package is never partially stored');
const broken = await packageFor({ manifest: { ...manifest, pages: 'nope' } });
check((await sync.apply(broken)).error === 'payload_invalid', 'a malformed manifest is refused');
check((await payloadStore.read()) === null, 'and the store stays empty');

section(8, 'a different payload id is a different package, not an older version');
const other = await packageFor({ version: '1.0.0' });
other.payloadId = 'another-payload';
other.manifest = { ...manifest, id: 'another-payload', version: '1.0.0' };
const switched = await sync.apply(other);
check(switched.ok === true, 'a lower version of a DIFFERENT payload is accepted', JSON.stringify(switched).slice(0, 200));
check((await payloadStore.read()).payloadId === 'another-payload', 'and replaces the stored package');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;


