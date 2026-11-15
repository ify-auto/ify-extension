/**
 * Unit test: THE ROUTER — acknowledgement, result, idempotency and correlation.
 *
 * The rules pinned here are the ones a duplicated frame can break: an id executes at most once, a duplicate
 * is ACKNOWLEDGED and answered from the recorded result (a report is retried, a command is not), and an
 * unknown action is answered rather than ignored.
 *
 * Run with: node test/unit/router.test.js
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
const { Router } = await import('../../transport/Router.js');

/** A socket that records what would have been written. */
const sent = [];
const socket = {
  send: (message) => {
    sent.push(message);
    return { ok: true };
  }
};

const router = new Router({ socket });
let runs = 0;

router.on(P.ENDPOINTS.control, P.CONTROL.start, async (message) => {
  runs += 1;
  return { ok: true, data: { sessionId: message.data.sessionId, runs } };
});

section(1, 'a CONTROL command is acknowledged, then settled');
sent.length = 0;
const start = P.envelope({ endpoint: 'control', action: 'start', id: 'CMD-AAAA-AAAA-AAAA', data: { sessionId: 'SESSION-1' } });
const outcome = await router.handle(start);
check(outcome.ok === true && runs === 1, 'the handler ran once');
check(sent.length === 2, 'two frames were written');
check(sent[0].action === 'ack' && sent[0].ok === null, 'the first is an acknowledgement, not a result');
check(sent[0].replyTo === start.id, 'which names the command');
check(sent[1].action === 'result' && sent[1].ok === true, 'the second is the result');
check(sent[1].data.sessionId === 'SESSION-1', 'carrying the handler answer');

section(2, 'an id executes at most once');
sent.length = 0;
const duplicate = await router.handle(start);
check(duplicate.duplicate === true && runs === 1, 'a duplicate does not run the handler again');
check(sent.length === 2 && sent[0].action === 'ack' && sent[1].action === 'result', 'it is acknowledged and answered');
check(sent[1].data.runs === 1, 'with the RECORDED result, not a new one');

section(3, 'an unknown action is answered, never ignored');
sent.length = 0;
const unknown = P.envelope({ endpoint: 'control', action: 'inject', id: 'CMD-BBBB-BBBB-BBBB', data: {} });
const refused = await router.handle(unknown);
check(refused.ok === false && refused.error === P.ERRORS.unknown_action, 'the refusal names the problem');
check(sent.length === 2 && sent[1].ok === false, 'and the caller is answered');

section(4, 'a malformed envelope is refused');
const malformed = await router.handle({ v: 99, endpoint: 'control', action: 'start', id: 'CMD-CCCC-CCCC-CCCC' });
check(malformed.ok === false && malformed.error === P.ERRORS.invalid_version, 'an unreadable version is refused');

section(5, 'PAYLOAD messages use the same acknowledgement pair');
sent.length = 0;
let packages = 0;
router.on(P.ENDPOINTS.payload, P.PAYLOAD.package, async () => {
  packages += 1;
  return { ok: true, data: { synchronized: true } };
});
await router.handle(
  P.envelope({ endpoint: 'payload', action: 'package', id: 'CMD-DDDD-DDDD-DDDD', data: { payloadId: 'blsify', version: '1.5.1' } })
);
check(packages === 1, 'the package handler ran');
check(sent[0].action === 'ack' && sent[1].action === 'result', 'acknowledged and settled');
check(sent[1].data.synchronized === true, 'with the synchronization result');

section(6, 'a reply settles a waiting caller');
const message = P.envelope({ endpoint: 'control', action: 'sync', id: 'CMD-EEEE-EEEE-EEEE', data: {} });
const waiting = router.wait(message.id, 1000);
router.handle(P.envelope({ endpoint: 'control', action: 'result', replyTo: message.id, ok: true, data: { synced: true } }));
const settled = await waiting;
check(settled?.ok === true && settled.data.synced === true, 'the answer resolved the promise');
check(router.state().waiting === 0, 'and nothing is left waiting');

section(7, 'a disconnect fails every outstanding wait');
const orphan = router.wait('CMD-FFFF-FFFF-FFFF', 5000);
router.release(P.ERRORS.not_connected);
const failed = await orphan;
check(failed?.ok === false && failed.error === P.ERRORS.not_connected, 'the caller is told, not left hanging');
check(router.state().seen >= 2, 'the idempotency ring remembers what ran');

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exitCode = fail === 0 ? 0 : 1;
