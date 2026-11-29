# Live verification — `/extension/` in real Chrome

> **Historical note:** the legacy `/browser/` suite referenced below was deleted with `/browser/`.
> The current `/extension/` suites are under [`../test/`](../test/).

This document records what was **executed**, not what was intended. Every number below comes from a run in
this workspace; the suite that produced it is [`../test/live/`](../test/live/), and its machine-readable
report is `report.json` in the run's artifact directory.

## 1. Environment

| | |
|---|---|
| Chrome | 157.0.8103.51 (`C:\Program Files\Google\Chrome\Application\chrome.exe`) |
| Platform | win32 x64, Node v24.15.0 |
| Extension | `/extension/`, Manifest V3, unpacked, `chrome.debugger` declared (and NOT attached unless a payload asks) |
| Chrome profiles | 2 (profile A restarted once to test identity persistence, plus profile B for isolation) |
| Local server | the production `createLocalServer` on an isolated ephemeral port |
| Payload | `live@1.0.0`, then `live@1.0.1` — delivered over HTTP, Ed25519-signed, verified and committed by the production pipeline |
| Run | 2026-11-20, ~2 minutes, three Chrome launches |

`port 4319` was **occupied by an operator-started `ify-local` server**. The suite identified it and left it
strictly alone: it ran on its own port and recorded *"port 4319 is OCCUPIED by another local server: left
untouched, suite uses an isolated port"*.

## 2. Result — runtime/CDP separation

```
node test/live/chrome.test.js
  PASS 155   FAIL 0   BLOCKED 1   (156 checks)
```

| | |
|---|---|
| **PASS** | 155 checks: identity, socket, payload, CONTROL, injection, IFY, real mailbox data, the debugger lifecycle, CDP, events, contention, navigation, stop, restart, two profiles |
| **FAIL** | 0 |
| **BLOCKED** | 1: the **CDP-contention** check (Chrome 157 allowed a second debugger client, so no attach failure could be produced — the payload ran regardless, which is the property under test) |

### 2.1 A payload runs with the debugger DETACHED

Section `[7b]` reads the instance's own status snapshot **after** the payload has used `IFY.context`,
`IFY.dom.*`, `IFY.variables.get`, `IFY.mailbox.get` and `IFY.event.send`:

```json
{ "state": "observing",
  "attached": [],
  "bridges": [{ "tabId": 1909426528, "documentId": "6BC9A2BFD49E8813F0CF991D76E027AA",
                "url": "http://127.0.0.1:51248/site/live" }],
  "executions": 2,
  "consumers": [] }
```

`attached: []` — no target was ever attached for that payload — while `bridges` shows the lane it really
used and `executions: 2` shows its runs are alive. The evidence is the instance's own report, not an
inference.

### 2.1.1 Mailbox delivery from the existing LP Diag profile

The mailbox check is not synthetic. `test/live/local.js` imports the operator's existing **LP Diag** local
profile into the run's isolated database — from `local/data`, opened **read-only** — including its address,
declared values, sealed Gmail authorization, the agency OAuth client, and `config/gmail.key`. Once Chrome
registers, the run's extension is assigned through the production `PATCH /api/profiles/:id` route and the
`live-A` session is created with `localProfileId`, so the gateway reads that profile's own mailbox.

| Check | Measured |
|---|---|
| the profile's Gmail route in the isolated server | `200`, **3 messages** |
| the payload's `IFY.mailbox.get({ folder: 'inbox', limit: 3 })` | `{ count: 3, hasSubject: true }` |
| the page adapter | accepts the worker's **array** answer; an `{ emails }`-only adapter silently turned every real read into `[]` (fixed in `runtime/Facade.js`, pinned by `unit/facade`) |
| `[7b]` after the mailbox read | `attached: []` — no debugger was held for it |

A missing profile, key or authorization is now a **FAIL**, never a `BLOCKED` mailbox check.

### 2.2 The debugger follows the work, not the document

| Check | Measured |
|---|---|
| the tools payload commands real CDP (`Page.enable`, `DOM.getDocument`, `DOM.querySelector` → node 6, `Runtime.evaluate`, `Page.captureScreenshot` → 10 072 bytes, `Page.bringToFront`, `Input.dispatchMouseEvent` → a **trusted click**, `Input.dispatchKeyEvent` → the input received `x`, `Network.enable`) | all resolved with real results, one attach for the whole script |
| a second command reuses the same session | `DOM.querySelector` returned node 6 for the node id `DOM.getDocument` produced — impossible across two sessions |
| a payload subscription receives **real** Chrome Network events | `http://127.0.0.1:…/asset?nonce=…` |
| the payload releases the subscription | `off()` resolved, the domain was disabled when the last owner left (`enabled: false`) |
| CONTROL `stop` | `attached: []`, `executions: 0`, `bridges: []` |

### 2.3 Another debugger on the tab cannot stop the payload

A real DevTools session was held on a tab (the harness's own client), and the navigation was driven through
that session so the extension really saw a commit while another debugger owned the target:

| Check | Measured |
|---|---|
| the payload ran under contention | `typeof window.IFY === 'object'` |
| the injection's own report | `mode: "bridge"`, `ify: true` |
| the CDP payload still ran | `window.__tools.results.done === true` |
| `IFY.cdp` under contention | either `cdp_attach_failed` (structured) or, on this Chrome build, a successful attach because Chrome allowed a second client — reported as **BLOCKED**, never silently passed |
| after the other debugger left | `IFY.cdp` attached again on demand and returned a real node id |

### 2.4 Sequential requests, and stale documents

| Check | Measured |
|---|---|
| the payload's DOM, variables, mailbox and event calls | all resolved, in order, with the debugger detached |
| a second observer signal for one document | `duplicate: true`, the payload ran once (`runs: 1`) |
| a page-initiated reload (a NEW document) | injected again (`runs: 1` in the reloaded document, `performance.type === "reload"`) |
| a `pushState` route change | observed and injected (`runs: 2`) |
| a redirect that lands on a matched page | injected (`main,second`) |
| a same-process iframe | matched and injected on its own url |
| a failing first script | the script after it did not run; `injection.failed` names `failing` and reports `mode: "bridge"` |
| a page the manifest does not declare | nothing ran (`typeof window.__IFY === "undefined"`) |
| a request from a document that no longer exists | refused `execution_stale`, **delivered over the bridge it arrived on** |

### 2.5 The rest of the contract, unchanged

Identity (`EXT-…` issued, `CONN-…`, restart persistence), PAYLOAD verification and update, CONTROL
acknowledge→result, `IFY.context`/`variables`/`mailbox`/`event`, `IFY.browser.navigate`/`reload` (real
`Page.navigate`/`Page.reload`), CDP with no capability declaration and no allowlist, a page that cannot
reach `chrome.debugger`, CONTROL `stop`, a session started from the cPanel route, and two profiles isolated
from each other — all still pass.

## 3. Defects found and fixed by this verification (historical record)

Each row was found by a real-Chrome check that failed, then fixed, then re-run green.

| # | Symptom (measured) | Root cause | Fix |
|---|---|---|---|
| 1 | every document: `injection.failed … context_unavailable` | `Targets` looked contexts up by Chrome's frame marker `"0"`; CDP main-frame ids are protocol ids | `Targets.main/frameById` map the marker to the CDP frame |
| 2 | a fresh profile that had once run `blsify@1.5.1` refused `live@1.0.0` as `payload_superseded` | version monotonicity compared across payload **ids** | the comparison only applies when the stored package has the same id |
| 3 | `IFY.cdp.command('Input.dispatchMouseEvent')` → `unsupported_command` | the domain gate and the acquisition step excluded `Input`/`Emulation` | `COMMAND_DOMAINS` vs `EVENT_DOMAINS` vs `DOMAINS`; only enable-able domains are acquired |
| 4 | an injected script hung 15 s on a redirect landing document | `chrome.debugger.sendCommand` can never answer while the target replaces its document | every CDP call is bounded and reports `cdp_command_failed` |
| 5 | two signals for one document raced | no per-tab serialisation | `Injector.run` serialises per tab |
| 6 | scripts evaluated into a document that was still parsing | injection ran at `onCommitted` | injection is now `chrome.scripting`, which does not need the wait |
| 7 | a reload of the same url within 1.5 s was deduped away | dedupe keyed on `tab:frame:url` | dedupe uses `webNavigation`'s `documentId` |
| 8 | a closed tab's `Injector.queue` entry could block a reused tab id | the queue was not cleared on close | `forget()`/`reset()` clear the queue |
| 9 | `/local/`'s data/event authorization refused every socket-lane read | the WS gateway dropped `tabId`/`frameId`, and no run record existed for a socket-driven session | the gateway forwards the page key and frame; `sessions.adoptRun()`/`releaseRun()` record the run |
| 10 | the extension could not be pointed at the suite's server | a fresh profile uses the shipped default `:4319` | the suite drives the extension's own options page |
| 11 | `execution.state is not a function` — the whole status snapshot failed | `Execution` held a `state` **property** that shadowed its `state()` **method**; it surfaced once executions outlived their script | the field is `phase`; `state()` is the report |
| 12 | the debugger stayed attached to a document long after the payload was done with CDP | the CDP consumer was the document's | the consumer is released when the script's run completes unless a subscription still needs it |
| 13 | after `stop`, six page bridges stayed open (and one reconnected) | the relay reconnects on disconnect, so a deliberate close raced it | the worker closes the relay with a `close` message, remembers the document as closed, and refuses a late reconnect |

**Status note — row 6 is now the FLOOR, not the ceiling.** Injection no longer waits for `onCommitted`, and the
payload does not wait for Chrome either: when a session starts, the extension registers

* the relay (`bridge/Relay.js`) as a dynamic `document_start` content script for the accepted manifest's
  origins — it is what claims the document and carries the IFY traffic; and
* **the payload's own code** with `chrome.userScripts` (`runAt: 'document_start'`, `world: 'MAIN'`) — this is
  the lane that runs the PAYLOAD SCRIPTS at document_start.

A user-script registration is global to the profile, so the code carries the page's match strings as a
synchronous guard, the lane is armed only while exactly ONE session runs, and the worker still decides every
request: an unclaimed document never binds, and the payload's first `IFY` call fails fast
(`request_timeout` after `bindTimeoutMs`, 5 s) instead of hanging. **It needs the `userScripts` permission AND
the operator's "Allow User Scripts" switch** (`chrome://extensions` → Details); without it the extension reports
`early.world.unavailable` and the relay lane serves the payload a few milliseconds later.

**Measured (CHROME 158, `test/live/document-start.test.js`, 52 checks).** The payload in that suite is invented
by the test (`probe-alpha`, host `127.0.0.1`, then `probe-zeta`, host `localhost`); nothing about it is baked
into the extension. Fixture pages: one whose `<head>` blocks 500 ms on a synchronous script, one whose
DOMContentLoaded a 400 ms deferred script holds back — and both start with their OWN inline script, so
"did the payload precede it?" is a fact, not a timestamp comparison.

**Measured (CHROME 158, `test/live/document-start.test.js`).** The payload in that suite is invented by the
test (`probe-alpha`, host `127.0.0.1`, then `probe-zeta`, host `localhost`); nothing about it is baked into the
extension. Fixture pages: one whose `<head>` blocks 500 ms on a synchronous script, one whose DOMContentLoaded a
400 ms deferred script holds back.

| What | Measured |
|---|---|
| the relay's arrival | `readyState: "loading"`, `readyAt` 8–110 ms (page clock; machine load) |
| the payload script, parser-blocked page | 8–118 ms, `readyState: "loading"`, `document.body === null`, `window.__pageScriptStarted === false` (i.e. BEFORE the page's own first inline script) |
| the payload script, deferred-script page | 8 ms, before DOMContentLoaded at 429 ms |
| the same document signalled twice | `injection.completed` once, `injection.skipped` for the later `onCommitted` |
| a second, different payload | the registration's patterns follow ITS manifest (`*://127.0.0.1/*` → `*://localhost/*`), the page-world id follows its page id, and only its own host is injected |
| `stop` / reset | no dynamic content script AND no user script remains |
| the facade WITHOUT `injectImmediately` | 430.0 ms — i.e. Chrome deferred it until `interactive` (this is why the flag is now passed) |

The last row of the lane: `injection.completed.details.early` names it —
`{ "lane": "userScripts", "at": 17.5, "readyState": "loading" }` — and `window.__ifyEarly` in the page holds
the same clock. That is document_start for the PAYLOAD, proven from inside the page rather than asserted.



## 4. Regressions (the rest of the repository)

| Command | Result |
|---|---|
| `extension/ node test/run-all.js` (10 unit + 1 contract suite) | **11/11 suites passed** — 51/51 engine, 29/29 bridge, 61/61 IFY, 42/42 facade, 51/51 injector, 40/40 runtime, 46/46 socket |
| `extension/ node test/check.js` | every module imports |
| `local/ node test/run-all.js` | 43/44 suites passed; `integration/chrome` blocked by `EADDRINUSE 127.0.0.1:4319` (the operator's own server, left running) |
| `local/ node test/run-all.js contract` | **5/5 suites passed** |

`integration/chrome` is the legacy `/browser/` suite. It hard-codes port 4319 and therefore cannot bind while
the operator's instance owns it — an environment conflict, not a regression: `/browser/` and `/server/` were
not modified (`git status` shows no change in either).

## 5. Artifacts produced by the recorded run

```
%TEMP%\ify-live-chrome-<id>\
  report.json         every check with PASS/FAIL/BLOCKED and its evidence
  transcript.log      the suite's own steps (identities, statuses, payload steps, tools results)
  local-server.log    the local server's log lines for the run
  chrome-0.log        Chrome A's stdout/stderr (and -1, -2 for the restart and profile B)
```

No credential, variable value or mailbox body is written to any of them: the transcript is redacted and the

## 6. Socket presence in the cPanel (hotfix, verified in an earlier run)

The `/extension/` runtime connects over a WebSocket; the Extensions tab reads `GET /api/extensions` →
`registry.list()`. Before the hotfix the registry answered `online` from its **SSE** map only, so a
socket-connected instance was listed as `OFFLINE` while it was demonstrably running.

| Check (real Chrome) | Measured |
|---|---|
| the cPanel API reports the instance ONLINE | `online: true` while the socket is up |
| through the socket transport | `transport: "socket"` |
| naming the socket's connection id | `connection: "CONN-…"` = the id in the CONTROL `ready` |
| the payload state is reported beside presence | `runtime.state: "synchronized"`, `runtime.ready: true` |
| the panel was told through `extension.changed` | events `[true, true, …]` on the same event the SSE path uses |
| Chrome exits | `online: false`, `connection: null`, `disconnectedAt` set |
| Chrome restarts on the same profile | the SAME `EXT-…` ONLINE with a **new** connection id |
| two profiles | both ONLINE at once, with different connection ids |
| profile B closes | B OFFLINE, A still ONLINE, events `[true, true, false]` |

The server half has its own suite (`local/test/contract/extension-presence.test.js`): online on an
authenticated socket, offline on close, a duplicate socket replacing the connection, a **stale socket closure
leaving the replacement online**, two identities independent, reconnection with a new id, and "merely
registered is never online".

status payloads never carry values (a unit test asserts that).

## 7. Back/forward-cache Port (hotfix, verified 2026-11-20)

`node test/live/bfcache.test.js` — **PASS 12, FAIL 0, BLOCKED 0**.

A real page holds a real `chrome.runtime.Port`; it is navigated away and returned with the page's own
`history.back()` (no page debugger is attached, so bfcache stays eligible). Chrome restores it from the
back/forward cache (`marker: "kept"`, `pageshow` `persisted: true`) and the worker bridge records a NEW Port
for the SAME document id (`BRG-…-2`), with exactly one bridge for the tab.

Before the fix the same run failed at the last step: the bridge was gone after the restore because
`pagehide` was treated as final and the disconnect's `runtime.lastError` was never consumed. The relay now
consumes that error, waits while suspended, and reconnects on the matching `pageshow`.
