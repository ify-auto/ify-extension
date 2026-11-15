/**
 * Unit test: THE PROTOCOL — three endpoints, one envelope, one idempotency rule.
 *
 * What is pinned here is what a reader of the contract would check first: there are exactly three logical
 * endpoints, a malformed message is refused instead of guessed at, an acknowledgement is not a result, and
 * an unknown action is answerable (it is never silence).
 *
 * Run with: node test/unit/protocol.test.js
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

const P = await import('../../core/Protocol.js');

section(1, 'there are exactly three logical endpoints');
check(P.ENDPOINTS.control === 'control' && P.ENDPOINTS.payload === 'payload' && P.ENDPOINTS.event === 'event', 'control, payload and event');
check(Object.keys(P.ENDPOINTS).length === 3, 'and nothing else');
check(!('status' in P.ENDPOINTS) && !('variable' in P.ENDPOINTS) && !('mailbox' in P.ENDPOINTS), 'status, variable and mailbox are NOT endpoints');

section(2, 'CONTROL never carries an injection action');
check(!Object.values(P.CONTROL).includes('inject'), 'no inject action exists');
check(!Object.values(P.CONTROL).includes('payload'), 'no payload action exists on CONTROL');
check(P.CONTROL.start === 'start' && P.CONTROL.stop === 'stop', 'start and stop exist');
check(P.CONTROL.sync === 'sync' && P.CONTROL.open === 'open', 'sync and open exist');

section(3, 'an envelope always carries every field');
const built = P.envelope({ endpoint: 'event', action: 'status', data: { a: 1 } });
check(built.v === 1, 'the version is present');
check(typeof built.id === 'string' && built.id.length > 3, 'an id was minted');
check(built.replyTo === null && built.ok === null, 'replyTo and ok default to null, never undefined');
check(typeof built.at === 'string' && built.at.includes('T'), 'a timestamp is present');

section(4, 'validation refuses instead of repairing');
check(P.check({ ...built, v: 2 }).error === P.ERRORS.invalid_version, 'a future version is refused');
check(P.check({ ...built, endpoint: 'status' }).error === P.ERRORS.unknown_endpoint, 'a fourth endpoint name is refused');
check(P.check({ ...built, action: '' }).error === P.ERRORS.invalid_message, 'a missing action is refused');
check(P.check({ ...built, data: [] }).error === P.ERRORS.invalid_message, 'an array body is refused');
check(P.check(built).ok === true, 'a valid envelope passes');

section(5, 'JSON parsing is the transport boundary');
check(P.parse('not json').error === P.ERRORS.invalid_message, 'text is refused');
check(P.parse(JSON.stringify(built)).ok === true, 'JSON text is accepted');

section(6, 'a reply is either an acknowledgement or a result');
const ack = P.reply(built, { ok: null });
check(ack.action === 'ack' && ack.ok === null, 'ok:null is an acknowledgement');
check(ack.replyTo === built.id, 'it names the message it answers');
const result = P.reply(built, { ok: true, data: { done: true } });
check(result.action === 'result' && result.ok === true, 'ok:true is a result');
const failure = P.reply(built, { ok: false, error: 'nope', message: 'no' });
check(failure.ok === false && failure.error === 'nope', 'a refusal keeps a stable code');

section(7, 'request and notification builders');
const request = P.request(P.USES.variables, { path: 'schema.variables.account.email' }, { sessionId: 'SESSION-XXXXXXXX' });
check(request.endpoint === 'event' && request.action === 'request', 'a request travels on EVENT');
check(request.data.use === 'variables.get', 'the use is the request kind');
check(request.data.context.sessionId === 'SESSION-XXXXXXXX', 'the context travels with it');
const notification = P.notify('booking.started', { page: 'x' });
check(notification.action === 'notify' && notification.data.type === 'booking.started', 'a notification is one-way');
check(notification.ok === null, 'a notification asks for no answer');

section(8, 'execution ids are validated, never invented');
check(P.EXECUTION_PATTERN.test('EXEC-ABCD-1234-WXYZ'), 'the documented shape passes');
check(!P.EXECUTION_PATTERN.test('EXEC-local-1'), 'an invented shape does not');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;
