/**
 * Unit test: THE MANIFEST — the delivered payload's contract, mirrored from the local server.
 *
 * The routing rule is the one that must not drift: ANY `match` entry is a non-empty SUBSTRING of the url,
 * the FIRST matching page in manifest order wins, and a url that matches no page runs nothing. Everything
 * else here (shape, script names, capabilities, variables) is validation, not new semantics.
 *
 * Run with: node test/unit/manifest.test.js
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

const M = await import('../../payload/Manifest.js');

const manifest = {
  id: 'blsify',
  version: '1.5.1',
  engine: '1.0.0',
  schema: {
    variables: {
      account: {
        email: { type: 'string', required: true },
        password: { type: 'string', required: true }
      },
      visa: { location: { type: 'string', required: true, enum: ['TETOUAN'] } }
    },
    events: [{ type: 'health', data: {} }],
    capabilities: ['cdp', 'proxy']
  },
  pages: [
    {
      id: 'BLS-MAR',
      target: 'https://morocco.blsinternational.com',
      match: ['blsinternational.com'],
      script: ['diagnose', 'submit']
    },
    { id: 'BLS-ACC', match: ['/account/'], script: ['account'] },
    { id: 'BLS-IDLE', match: [], script: ['diagnose'] }
  ]
};

const scripts = { diagnose: 'void 0;', submit: 'void 0;', account: 'void 0;' };
const hashes = { diagnose: 'a'.repeat(64), submit: 'b'.repeat(64), account: 'c'.repeat(64) };

section(1, 'the top-level contract is the server contract');
check(M.validate(manifest, { delivered: new Set(Object.keys(scripts)), hashes }).ok === true, 'a delivered manifest passes');
check(M.validate({ ...manifest, extra: 1 }).error === 'payload_invalid', 'an unknown top-level key is refused');
check(
  ['1.5', 'v3', '1.0.0-rc.1', '2026.11.18'].every((version) => M.validate({ ...manifest, version }).ok === true),
  'any version label the local server delivered is accepted (no format, no ordering)'
);
check(M.validate({ ...manifest, version: '' }).error === 'payload_invalid', 'an empty version is refused');
check(M.validate({ ...manifest, pages: {} }).error === 'payload_invalid', 'pages must be an array');
const { engine, ...withoutEngine } = manifest;
check(M.validate(withoutEngine).error === 'payload_invalid', 'a missing required key is refused');

section(2, 'a page is { id, target?, match, script }');
check(M.validate({ ...manifest, pages: [{ id: 'A', match: ['a'] }] }).error === 'payload_invalid', 'a page without script is refused');
check(
  M.validate({ ...manifest, pages: [{ id: 'A', match: ['a'], script: [] }] }).error === 'payload_invalid',
  'a page with no script entry is refused'
);
check(
  M.validate({
    ...manifest,
    pages: [
      { id: 'A', match: ['a'], script: ['x'] },
      { id: 'A', match: ['b'], script: ['x'] }
    ]
  }).error === 'payload_invalid',
  'two pages with one id are refused'
);
check(
  M.validate({ ...manifest, pages: [{ id: 'A', match: ['a'], script: ['scripts/x.js'] }] }).error === 'payload_invalid',
  'a path is not a script NAME'
);
check(
  M.validate(
    { ...manifest, pages: [{ id: 'A', match: ['a'], script: ['missing'] }] },
    { delivered: new Set(Object.keys(scripts)), hashes }
  ).error === 'payload_invalid',
  'an undelivered script is refused'
);

section(3, 'the matching rule is the server rule');
check(M.page('https://morocco.blsinternational.com/visa', manifest.pages)?.id === 'BLS-MAR', 'a substring anywhere in the url matches');
check(M.page('https://example.com/account/login', manifest.pages)?.id === 'BLS-ACC', 'a path substring matches');
check(M.page('https://example.com/other', manifest.pages) === null, 'a url matching no page has NO page');
check(M.page('', manifest.pages) === null, 'an empty url matches nothing');
check(M.page('https://example.com', []) === null, 'no pages means no page');
check(M.matching('https://morocco.blsinternational.com/account/x', manifest.pages).length === 2, 'two pages may be eligible');
check(M.page('https://morocco.blsinternational.com/account/x', manifest.pages)?.id === 'BLS-MAR', 'the FIRST page in manifest order wins');
check(M.page('https://x.test/a', [{ id: 'R', match: [/^a/], script: ['diagnose'] }]) === null, 'a regular expression is not a match entry');

section(4, 'scripts resolve in the manifest order');
const instance = new M.Manifest(manifest);
const resolved = instance.scripts(manifest.pages[0], scripts);
check(resolved.ok === true, 'a declared page resolves');
check(resolved.scripts.map((entry) => entry.name).join(',') === 'diagnose,submit', 'and in the DECLARED order');
check(resolved.scripts[0].source === 'void 0;', 'with the delivered source');
check(instance.scripts(manifest.pages[0], { diagnose: 'x' }).error === 'script_missing', 'a missing source is script_missing');

section(5, 'capabilities are additive and optional');
check(instance.allows('cdp') === true, 'a declared cdp capability is still REPORTED');
check(instance.allows('cdp.events') === true && instance.allows('cdp.commands') === true, 'cdp implies both halves');
const plain = new M.Manifest({ ...manifest, schema: { ...manifest.schema, capabilities: undefined } });
check(plain.allows('cdp') === false, 'and nothing is declared for CDP (which no longer needs a declaration)');
check(plain.capabilities().length === 0, 'and no capabilities are reported');

section(6, 'events and variables are read from schema');
check(instance.events().length === 1 && instance.events()[0].type === 'health', 'the declared event is readable');
check(instance.declaration('health') !== null && instance.declaration('nope') === null, 'a declaration is looked up by type');
const paths = instance.variables().map((entry) => entry.path);
check(paths.includes('schema.variables.account.email'), 'a nested variable path is flattened');
check(paths.includes('schema.variables.visa.location'), 'a second branch is flattened too');
check(instance.declares('schema.variables.account.email') === true, 'declares() answers for a declared path');
check(instance.declares('schema.variables.account.password2') === false, 'and refuses an undeclared one');
check(
  instance.variables().find((entry) => entry.path.endsWith('visa.location'))?.enum[0] === 'TETOUAN',
  'the leaf declaration is kept'
);

section(7, 'targets and match strings');
check(instance.targets().length === 1 && instance.targets()[0].pageId === 'BLS-MAR', 'only pages with an http(s) target are opened');
check(instance.matchStrings().length === 2, 'match strings are de-duplicated across pages');
check(instance.describe().pages.length === 3, 'the non-secret description lists every page');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;

