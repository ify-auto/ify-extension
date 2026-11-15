# Live verification — `/extension/` in real Chrome

This document records what was **executed**, not what was intended. Every number below comes from a run in
this workspace; the suite that produced it is [`../test/live/`](../test/live/) and its machine-readable report
is `report.json` in the run's artifact directory.

## 1. Environment

| | |
|---|---|
| Chrome | 157.0.8103.51 (`C:\Program Files\Google\Chrome\Application\chrome.exe`) |
| Platform | win32 x64, Node v24.15.0 |
| Extension | `/extension/`, Manifest V3, unpacked, `chrome.debugger` declared |
| Chrome profiles | 2 (profile A restarted once to test identity persistence, plus profile B for isolation) |
| Extension instances | 2 (`EXT-H9Q3-VB5P-9DCT`, `EXT-87H1-Y4A7-RFRT`) |
| Package id | `kfpclfpbehpbjcjnnkcfehlamaeeahdo` (the same unpacked directory in both profiles) |
| Local server | the production `createLocalServer` on an isolated ephemeral port (`http://127.0.0.1:56584` in the recorded run) |
| Payload | `live@1.0.0`, then `live@1.0.1` — delivered over HTTP, Ed25519-signed, verified and committed by the production pipeline |
| Run | 2026-11-14T19:31:51Z → 19:33:14Z |

`port 4319` was **occupied by an operator-started `ify-local` server** (node.exe pid 13732, service
`ify-local` 2.0.0). The suite identified it and left it strictly alone: it ran on its own port and recorded
"port 4319 is OCCUPIED by another local server: left untouched, suite uses an isolated port".

## 2. Result

```
node test/live/chrome.test.js
  PASS 108   FAIL 1   BLOCKED 2   (111 checks)
```

| | |
|---|---|
| **PASS** | 108 checks: identity, socket, payload, CONTROL, injection, IFY, CDP, events, stop, restart, two profiles |
| **FAIL** | 1: a page-initiated **reload of the same url** never ran the payload (see §4) |
| **BLOCKED** | 2: mailbox **data** (no Gmail authorization) and the **scripting fallback** (Chrome 157 did not refuse `chrome.debugger.attach` while a DevTools session was held) |

What the PASS lines actually prove, in order:

1. Chrome installed `/extension/` and started its MV3 service worker
   (`chrome-extension://kfpcl…/background/service-worker.js`), manifest V3, `debugger` permission present.
2. The extension authenticated over a real WebSocket and was issued `EXT-…` by the existing registry; the
   PAYLOAD package (8 scripts, SHA-256 per script, Ed25519 delivery signature) was verified and stored.
3. CONTROL `start` was acknowledged and settled with a server-minted `EXEC-…`; the extension **opened the
   one manifest target itself** (`opened[0].tabId`), which is the proof that the local server sent no
   injection command for it.
4. The payload ran in that page: `IFY.context()` reported the extension, session, run, payload, page, script,
   tab and frame; `dom.text/query/fill/wait/click` and `browser.url` returned real DOM values.
5. `IFY.variables.get('email')` resolved to `live@example.com` **through the local server** (EVENT request →
   `gateway.dataRead` → the installation-root data).
6. `IFY.event.send('live')` reached the stub main server with `payload: "live@1.0.0"` and its run id.
7. The CDP command set returned real results: `Page.enable`, `Runtime.enable`, `DOM.enable`,
   `DOM.getDocument` (root node 1), `DOM.querySelector` (node 6), `Runtime.evaluate` (the page's heading),
   `Page.captureScreenshot` (9 644 base64 chars, `iVBOR…`), `Page.bringToFront`,
   `Input.dispatchMouseEvent` (a **trusted click**: the page's handler wrote `clicked`),
   `Input.dispatchKeyEvent` (the input received `x`), `Network.enable`.
8. A payload subscription received **real Network events** (`/asset?nonce=…`); the domain was enabled on
   first use, `off()` released it, and the domain was disabled when the last owner left.
9. Navigation: SPA `pushState` (2 runs in one document), a redirect that lands on a matched page, a
   same-process iframe, a failing first script (the next one did not run; `injection.failed` names it), a
   non-matching page runs nothing, and a repeated signal does not inject twice.
10. A payload update to `1.0.1` without any capability was verified, delivered and stored; `IFY.cdp.command`
    and `IFY.cdp.on` were refused with `unsupported_capability`, and a page cannot reach `chrome.debugger`.
11. CONTROL `stop` was settled; the page's next call no longer resolved with data.
12. Chrome A restarted on the same profile and came back as the **same** `EXT-…` with a new `CONN-…` and a
    restored payload.
13. Profile B registered as a second, independent instance; its own session resolved its own context, and
    stopping B left A connected.

## 3. Product defects FOUND and FIXED during this verification

Each row was found by a real-Chrome check that failed, then fixed, then re-run green.

| # | Symptom (measured) | Root cause | Fix |
|---|---|---|---|
| 1 | every document: `injection.failed … context_unavailable` | `Targets` looked contexts up by Chrome's frame marker `"0"`; CDP main-frame ids are protocol ids | `Targets.main/frameById` map the marker to the CDP frame; `Injector` resolves the frame from `Page.getFrameTree` and refuses an unknown subframe (`frame_unavailable`) |
| 2 | a fresh profile that had once run `blsify@1.5.1` refused `live@1.0.0` as `payload_superseded` | version monotonicity compared across payload **ids** | the comparison only applies when the stored package has the same id (unit test added) |
| 3 | `IFY.cdp.command('Input.dispatchMouseEvent')` → `unsupported_command` | the payload-facing domain gate and the acquisition step excluded `Input`/`Emulation` | `COMMAND_DOMAINS` (command) vs `EVENT_DOMAINS` (subscription) vs `DOMAINS` (enable-able); only enable-able domains are acquired |
| 4 | an injected script hung 15 s on a redirect landing document | `chrome.debugger.sendCommand` can never answer while the target replaces its document | every CDP call is bounded (15 s) and reports `target_gone` |
| 5 | two signals for one document raced: the second took a lease and released the first's | no per-tab serialisation | `Injector.run` serialises per tab; a command-acquired domain no longer keeps a finished execution alive |
| 6 | scripts evaluated into a document that was still parsing | injection ran at `onCommitted` | `Injector.ready()` polls `document.readyState` until `interactive`/`complete` before the first script |
| 7 | a reload of the same url within 1.5 s was deduped away | `Observer` deduped on `tab:frame:url` for 1.5 s | dedupe uses `webNavigation`'s `documentId` when present (one report per document; a reload is a new document) |
| 8 | a closed tab's `Injector.queue` entry could block a reused tab id | the queue was not cleared on close | `forget()`/`reset()` clear the queue |
| 9 | `/local/`'s data/event authorization refused every socket-lane read (`no tab context`, then `no_session`) | the WS gateway dropped `tabId`/`frameId`, and no run record existed for a socket-driven session | the gateway forwards the page key and frame, and `sessions.adoptRun()`/`releaseRun()` record the run the server minted at START (the shared authorization rule is unchanged) |
| 10 | the extension could not be pointed at the suite's server | a fresh profile uses the shipped default `:4319` | the suite drives the extension's own options page (address + reconnect) — an operator action, not a bypass |

## 4. Open defect (reported, not fixed)

**A page-initiated reload of the same url does not run the payload.** On `/site/reloadself` the page calls
`location.reload()` 5 s after load. The extension's own `open` result reported
`{ ok: true, injected: { ok: true, duplicate: true, pageId: 'RELOADED', documentId: '7643…' } }`, and the
reloaded document ended with `window.__ifyLive === null`, `performance.navigation.type === 'reload'`,
`sessionStorage.ify-reload === '2'`. **An injection was CLAIMED and never reported**: no
`injection.completed`, `injection.failed` or `injection.skipped` status exists for that url, and the reloaded
document never received the facade.

* Responsible components: `inject/Ownership.js` + `inject/Injector.js` (the claim is taken, then the run never
  reaches a report), driven by two signals for one document.
* Evidence: `report.json` → `a reload is a NEW document and is injected again`; the run's `transcript.log`
  and `chrome-0.log`.
* Proposed smallest next step: give `Ownership.begin` a claim owned by one run id and make `finish` idempotent
  per claim, so a run that dies between claim and report cannot leave a document permanently "taken". Then
  re-run this check.

The same behaviour **is** verified green elsewhere: `IFY.browser.reload()` (CDP `Page.reload`) replaces the
document and the new document is injected (`Page.reload replaced the document the payload chose — reload`).

## 5. Regressions (the rest of the repository)

| Command | Result |
|---|---|
| `extension/ node test/run-all.js` (unit + contract) | **10/10 suites passed** |
| `extension/ node test/check.js` | **24/24 modules imported** |
| `local/ node test/run-all.js unit` | **27/27 suites passed** |
| `local/ node test/run-all.js contract` | **3/3 suites passed** |
| `local/ node test/run-all.js integration` | 7/8 passed; `integration/chrome` **BLOCKED** by `EADDRINUSE 127.0.0.1:4319` (the operator's server, left running) |

`integration/chrome` (the legacy `/browser/` suite) passed **54/54** earlier in this session, before that
operator server was started; it hard-codes port 4319 and therefore cannot bind while the operator's instance
owns it. That is an environment conflict, not a regression: `/browser/` was not modified.

## 6. Artifacts produced by the recorded run

```
%TEMP%\ify-live-chrome-<id>\
  report.json         every check with PASS/FAIL/BLOCKED and its evidence
  transcript.log      the suite's own steps (identities, statuses, payload steps, tools results)
  local-server.log    the local server's log lines for the run
  chrome-0.log        Chrome A's stdout/stderr (and -1, -2 for the restart and profile B)
```

No credential, variable value or mailbox body is written to any of them: the transcript is redacted and the
status payloads never carry values (a unit test asserts that).




## 7. Socket presence in the cPanel (hotfix, verified in the same run)

The `/extension/` runtime connects over a WebSocket; the Extensions tab reads `GET /api/extensions` →
`registry.list()`. Before the hotfix the registry answered `online` from its **SSE** map only, so a
socket-connected instance was listed as `OFFLINE` while it was demonstrably running.

| Check (real Chrome, 123 PASS) | Measured |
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

The server half has its own suite (`local/test/contract/extension-presence.test.js`, **27/27**): online on an
authenticated socket, offline on close, a duplicate socket replacing the connection, a **stale socket closure
leaving the replacement online**, two identities independent, reconnection with a new id, and "merely
registered is never online".

