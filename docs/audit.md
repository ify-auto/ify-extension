# Phase 1 — Architecture audit and contracts

> **Historical note:** `/browser/` has since been removed from the repository. The comparisons below
> describe the state when `/extension/` was introduced; every `/browser/` reference in this document is
> historical, not a current path.

This document records what was inspected, which contracts must be preserved, and what the new
`/extension/` runtime implements. Nothing here changes `/server/`.

## 1. What exists today (measured, not assumed)

```
browser/  (UNTOUCHED)                       local/                                     server/ (UNTOUCHED)
├── background/service-worker.js            ├── src/server.js    HTTP + SSE bridge      ├── source of truth for payloads
├── lib/identity.js    EXT-* in storage      ├── src/extension/registry.js   EXT/CONN  ├── GET /api/payload/:id
├── lib/server.js      HTTP + ONE SSE        ├── src/extension/commands.js   CMD lanes └── signing + releases
├── lib/commands.js    serial/immediate      ├── src/extension/gateway.js    session-scoped requests
├── lib/payload.js     open tab + inject     ├── src/extension/runtime.js    one session's browser
├── content/facade.js  page-world IFY        ├── src/payload/{manifest,verify,pages}.js
└── content/bridge.js  ISOLATED relay        └── src/events.js + src/data/index.js + src/mail/service.js
```

Contracts that must NOT change:

| Contract | Where it is defined | What the new extension preserves |
|---|---|---|
| Extension identity `EXT-XXXX-XXXX-XXXX` issued by the local server, persisted per Chrome profile, never minted by the client | `local/src/extension/identity.js`, `local/src/extension/registry.js` | Same issuance path (`app.extensionRegister` → `registry.register`). The extension persists the issued id in `chrome.storage.local`. |
| Session id `SESSION-*` / run id `SESS-*` / execution id `EXEC-*` are minted by the local server | `local/src/extension/runtime.js`, `local/src/events.js` | The extension never invents a session or execution id. CONTROL `start` carries them. |
| Manifest top level: `id`, `version`, `engine`, `schema`, `pages`; `version` is any non-empty label the local server delivered — never a format and never an ordering | `local/src/payload/manifest.js`, `local/src/payload/verify.js` | Mirrored byte-for-byte in `extension/payload/Manifest.js`. |
| Page routing: a page applies when ANY `match` entry is a non-empty SUBSTRING of the url; the FIRST matching page in manifest order wins; no wildcard, no regex, no fallback | `local/src/payload/pages.js` | `Manifest.page()` implements exactly that. |
| Page fields: `{ id, target?, match: [string], script: [logicalName] }`; scripts are logical names, never paths | `local/src/payload/verify.js` | Validated in `Manifest.validate()`. |
| Event declarations: `schema.events[].type` + optional `name` pattern | `local/src/events.js`, `browser/content/facade.js` | `IFY.event.name(type)` builds a name that satisfies the declaration. |
| Declared variables: `schema.variables` tree, leaf `{ type, required, enum? }` | `local/src/payload/manifest.js`, `local/src/data/*` | `IFY.variables.get(path)` reads through the local server; the server remains the resolver. |
| Event / variable / mailbox requests are resolved by the local server from the session registration | `local/src/extension/gateway.js` | Forwarded as correlated EVENT requests; the local server applies the same rules. |
| `/api/extension/data` success body is the bare VALUE | `local/src/server.js` | Preserved on the WS EVENT lane: `ok:true, data:{ value }`. |

## 2. Why a new WebSocket lane (and what stays)

The existing bridge has exactly one WebSocket-shaped role: the HTTP+SSE stream. It carries five
command types, two of which (`PAYLOAD`, `URL`) are per-page instructions. The new architecture removes
per-page instruction from the manager, so a new transport is required:

* **CONTROL** — `start`, `stop`, `config`, `open`, `proxy`, `sync`, `ping`, `hello` (connection handshake)
  with acknowledgements and a final result, mirroring the existing `ack` → `result` semantics;
* **PAYLOAD** — the whole package (manifest + scripts + hashes + signature metadata) once per version,
  with a validation/synchronization result;
* **EVENT** — application events, IFY requests (`variables.get`, `mailbox.get`, `proxy.rotate`),
  and operational status, all with correlated replies.

There is no fourth endpoint. Status travels on EVENT; variables and mailbox travel on EVENT as
request/response messages.

The HTTP+SSE path is **not removed**: `/browser/` keeps working exactly as it does, and every existing
local-server route, test and behaviour is untouched. The WS lane is additive.

## 3. New `/extension/` structure

```
extension/
├── manifest.json                  MV3; debugger + tabs + webNavigation + storage + proxy + alarms
├── background/service-worker.js   composition root; one Runtime per profile
├── core/
│   ├── Protocol.js                 endpoints, actions, ids, envelopes, stable error codes
│   ├── Errors.js                   IFYError (code + message, never a bare string)
│   ├── Config.js                   persisted identity / address / label / executing / payload cache
│   ├── Registry.js                 sessions, executions, ownership of live state
│   └── Runtime.js                  lifecycle: connect → hello → payload → observe → inject → report
├── transport/
│   ├── Socket.js                   ONE authenticated WebSocket, heartbeat, bounded reconnect
│   └── Router.js                   endpoint routing, acknowledgement, seen-ring, correlatable replies
├── cdp/
│   ├── Engine.js                   chrome.debugger attach/detach/send/events (no allowlist)
│   ├── Targets.js                  targets, frames, loader ids, execution contexts
│   └── Domains.js                  reference-counted domain ownership per target
├── payload/
│   ├── Manifest.js                 manifest mirror + page matching + script resolution
│   ├── Store.js                    the one stored package (manifest + scripts + hashes)
│   └── Sync.js                     validation (SHA-256), storage, synchronization status
├── inject/
│   ├── Ownership.js                document-level dedupe and in-flight claims
│   ├── Early.js                    the document_start lane (dynamic relay registration)
│   └── Injector.js                 page match → scripts → chrome.scripting execution → result
├── runtime/
│   ├── Execution.js                one script execution in one document
│   ├── Facade.js                   page-world IFY bootstrap (thin, execution-bound)
│   └── IFY.js                      the abstract runtime class (context, requests, subscriptions)
├── events/
│   └── Dispatcher.js               EVENT notifications, correlated requests, status, cleanup
├── browser/
│   ├── Tabs.js                     tab helpers and readiness
│   ├── Observer.js                 navigation / target / frame observation lifecycle
│   ├── Page.js                     DOM + page operations through CDP
│   └── Proxy.js                    chrome.proxy apply / read-back / clear
└── options/                        address, label, identity, live state, recent log
```

## 4. `/local/` changes (minimal, additive)

| File | Change | Why it is necessary |
|---|---|---|
| `src/extension/socket.js` | **NEW** — WS gateway: connection registry, CONTROL send, PAYLOAD delivery, EVENT handling, correlated requests, status store | The new transport has no implementation otherwise |
| `src/app.js` | create the gateway and expose it (`sockets`, `socketContext`) | composition root already owns registry/payloads/gateway/sessions |
| `src/server.js` | attach the upgrade handler for `GET /api/extension/socket`; add `POST /api/extension/control` and `GET /api/extension/runtime` | the WS listener and the operator/cPanel surface |
| `local/src/extension/*` (existing) | **UNCHANGED** | identity, registry, commands, gateway, runtime all keep serving `/browser/` |
| existing routes and tests | **UNCHANGED** | regression safety |

## 5. Non-negotiables encoded in the implementation

1. No page-injection command ever arrives on CONTROL. The Injector is driven by manifest matching.
2. CDP domains are enabled only for a live injection lease or an explicit payload subscription, and are
   reference-counted per target so one execution cannot disable another's domain.
3. `IFY.cdp` is the raw `chrome.debugger` interface: no method allowlist and no capability declaration.
   The page never receives debugger access — only the worker does — and attach/detach ownership stays
   per-execution and reference-counted.
4. The local server remains the source of truth for variables, mailbox and session identity. The
   page cannot name a session: the facade's session comes from the CONTROL `start` context.
5. Duplicate execution is prevented per document (`tabId:frameId:loaderId:url:pageId`), and stale
   execution contexts are rejected by `executionContextId` + loader id.


## 6. Verification (executed, not assumed)

Every number below comes from a run in this workspace. Nothing in this section is projected.

### `/extension/` — 10 suites, 346 checks

```
node test/run-all.js
  PASS  unit/protocol          29 checks
  PASS  unit/manifest          36 checks
  PASS  unit/payload           32 checks
  PASS  unit/router            19 checks
  PASS  unit/engine            35 checks
  PASS  unit/ify               39 checks
  PASS  unit/facade            32 checks
  PASS  unit/injector          38 checks
  PASS  unit/runtime           40 checks
  PASS  contract/socket        46 checks
  10/10 suites passed

node test/check.js
  24/24 modules imported
```

What those suites cover, mapped to the acceptance criteria:

| Criterion | Where it is pinned |
|---|---|
| Multiple instances connect independently; each gets its own package; contexts stay isolated | `contract/socket` §7, `unit/runtime` §7 |
| Manifest + script synchronization, updates, URL matching, multi-script pages, non-matching pages | `unit/payload`, `unit/manifest`, `unit/injector` §2–3 |
| Navigation, SPA/document replacement, duplicate prevention, frames, stale contexts, start/stop cleanup | `unit/injector` §1–11 |
| Attach/detach, command routing, unsupported commands, demand-driven domains, shared domains, owner isolation, cleanup | `unit/engine` §2–8 |
| IFY as an abstract runtime, browser operations, variables/mailbox over EVENT, notifications and requests, concurrency isolation | `unit/ify`, `unit/facade` |
| Handshake, CONTROL ack/result, PAYLOAD sync, EVENT forwarding, status on EVENT, reconnection identity | `unit/runtime` §1–9, `contract/socket` §1–10 |
| Page scripts run normally without CDP | `unit/injector` §5 (after an ordinary script: no domain left enabled, debugger detached) |
| Optional CDP only when requested | `unit/ify` §6–8 |

### `/local/` — existing suites, unchanged behaviour

```
node test/run-all.js unit          27/27 suites passed
node test/run-all.js contract        4/4 suites passed
node test/integration/chrome.test.js         54 passed, 0 failed   (real Chrome + /browser/)
node test/integration/session-traffic.test.js 40 passed, 0 failed
node test/integration/cpanel-sessions.test.js 109 passed, 0 failed
node test/integration/cpanel-shell.test.js    22 passed, 0 failed
node test/integration/profiles-page.test.js   69 passed, 0 failed
node test/integration/proxies-page.test.js    55 passed, 0 failed
node test/integration/payload-page.test.js    18 passed, 0 failed
node test/integration/upstream-socket.test.js 23 passed, 0 failed
```

The real-Chrome suite loads `/browser/` over CDP and drives the HTTP+SSE contract end to end, including a
reconnection. It passes, which is the evidence that the new `/extension/` lane did not disturb it.

### Real Chrome for `/extension/`

The new runtime has its own live suite (`node test/run-all.js live`): it launches real Chrome, installs
`/extension/`, and drives the socket, the injection and CDP end to end. Its measured result — including one
open defect it found — is in [`live-verification.md`](live-verification.md).

### Files changed

| Path | Change |
|---|---|
| `extension/**` | **NEW** — the runtime, its tests, its documentation |
| `local/src/extension/socket.js` | **NEW** — the WS gateway (CONTROL / PAYLOAD / EVENT) |
| `local/src/extension/registry.js` | socket **presence**: `markOnline` / `markOffline` / `noteRuntime`, and `list()`/`get()`/`isOnline()` now answer for either transport |
| `local/src/app.js` | creates the gateway, wires presence into the one registry, publishes the existing `extension.changed` event, exposes `app.sockets`, closes it on shutdown |
| `local/src/server.js` | installs the upgrade hook on its own listener; adds `/api/extension/control` and `/api/extension/runtime` |
| `browser/**`, `server/**` | **UNTOUCHED** (`git diff --stat -- browser server` is empty) |

## 7. Known limits, stated rather than hidden

1. **Session start on the socket lane is the session manager's own path.** `POST /api/sessions/:id/start|stop`
   used to reach only the legacy SSE command lane, so a socket-only instance answered `extension_offline`.
   `src/session/socket-lane.js` now routes a session whose instance is live on the socket to CONTROL
   `start`/`stop`/`open`/`proxy` (composed by the gateway), and every other session keeps the legacy
   controller — `/browser/` is untouched. `POST /api/extension/control` still exists for an explicit action.
2. **`IFY.proxy.rotate()` needs a rotation the server can apply.** The gateway forwards the request to
   `gateway.rotateProxy`, which applies a rotation through the existing PROXY command lane. A socket-only
   instance has no such lane, so the call returns the server's own refusal (`extension_offline`) instead of
   pretending. `IFY.proxy.set()` / `clear()` apply a configuration locally under the `proxy` capability.
3. **The CDP session belongs to the execution.** A payload's first `IFY.cdp` operation attaches the debugger
   and the session is kept while that execution runs (a CDP session is stateful: a `DOM` node id only means
   something inside it); it is released as soon as the payload's script is done with CDP, or when the
   execution ends. A payload that never calls `IFY.cdp` never attaches anything — measured: `attached: []`
   while a payload used context, DOM, variables, mailbox and events.
4. **Out-of-process frames.** A cross-origin frame that Chrome does not expose to `chrome.scripting` is
   reported (`frame_unavailable`), never injected by guesswork.
5. **A page-initiated navigation ends its own execution.** A payload that navigates the document it is
   running in (or that gets redirected) is a new document: the old execution ends and the new document is
   injected again. A call that arrives after the document is gone is refused `execution_stale` — and the
   refusal is delivered over the same page bridge, so the payload sees the code instead of a timeout.
6. **Authenticity stays the local server's.** The extension verifies every SHA-256 hash; the Ed25519
   delivery signature is verified by the local server before it stores a payload, and the extension never
   holds the private key.


## 8. Phase 2 — the runtime/CDP separation

The Phase-1 runtime injected with `chrome.debugger` and carried IFY over `Runtime.addBinding`. That made the
debugger a **mandatory dependency of payload execution**, and it produced a real defect: a debugger detach
(the injector's own settle, or DevTools opening) invalidated every execution of the tab, so a payload's
second `IFY` call in the same script could be refused `execution_stale`.

### Coupling points that were removed

| Coupling | Where it was | What replaced it |
|---|---|---|
| Injection needed a debugger lease + `Runtime.evaluate` | `inject/Injector.js` (`lease`, `prepare`, `facade`, `execute`) | `chrome.scripting.executeScript` (relay → facade → script), no debugger |
| The page → worker channel WAS the CDP binding | `core/Runtime.js` (`Runtime.bindingCalled`), `runtime/Facade.js` | `bridge/Relay.js` (ISOLATED world) + one `chrome.runtime` Port (`bridge/Bridge.js`) |
| Answering a page request needed `Runtime.evaluate` | `Injector.resolve/deliver/answerPage` | `bridge.send(session, { kind: 'answer' })` |
| `IFY.dom` and `IFY.browser.url` were CDP evaluations | `browser/Page.js` | native DOM in `runtime/Facade.js`; `bridge/Frame.js` for the worker-side adapter |
| Execution lifetime was tied to the debugger (dispose on script return, dispose on detach) | `Injector.execute`, `Runtime`'s `onDetach` | an execution belongs to its DOCUMENT; `cdp/Engine.js` owns the debugger only |
| A subscription/lease kept the target attached for the document | `Injector.settle`, `IFY.cdp` | a CDP consumer per execution, released when the script is done with CDP or the execution ends |
| The scripting fallback existed because a debugger might be missing | `Injector.fallback` | removed: injection never needs the debugger, so there is nothing to fall back from |

### Before / after — the debugger lifecycle

```
BEFORE (every matching navigation)
  observe → lease (chrome.debugger.attach) → Page.getFrameTree → Runtime.enable
          → Runtime.addBinding → Runtime.evaluate(facade) → Runtime.evaluate(script)
          → settle (detach, unless a subscription holds it) → onDetach disposes the tab's executions

AFTER (every matching navigation)
  observe → scripting.executeScript(relay) → Port connects (tab/frame/document from Chrome)
          → scripting.executeScript(facade, MAIN world) → scripting.executeScript(script, MAIN world)
          → execution stays alive with its document; NO debugger call anywhere

AFTER (a payload actually asks for CDP)
  IFY.cdp.* → engine.acquire(tab, { owner: execution }) → attach (once; concurrent callers share it)
            → command / subscription → cdp.consumer.release → detach when the last consumer is gone
            → an unexpected detach settles pending commands with cdp_detached and the NEXT call re-attaches
```

### The `document_start` lane (`inject/Early.js`)

`chrome.scripting.executeScript` can only reach a document that already exists, so the relay used to arrive
*after* Chrome committed the navigation — late enough that a page's own `<head>` scripts could already have
run. `run_at: document_start` is the one guarantee that code runs first, and MV3 allows it to be DECLARED at
runtime, so the delivered manifest stays the authority:

```
when a session starts (and when a new package arrives)
  Injector.arm() → Sync.current().manifest.matchStrings()
                 → matchPatterns(): `blsinternational.com`
                      → `*://blsinternational.com/*`, `*://*.blsinternational.com/*`
                 → chrome.scripting.registerContentScripts([{ id: 'ifyPageRelay', runAt: 'document_start',
                      allFrames: true, world: 'ISOLATED', js: ['bridge/Relay.js'], matches }])

every matching document
  content script (document_start) → Port opens → { kind: 'ready', readyState: 'loading', at: 7 }
  → Runtime.pageMessage → Injector.arrived(session) → the SAME run/execute as a navigation
  → facade + scripts in the MAIN world (chrome.scripting), while the document is still parsing
```

* **It decides nothing.** The relay is not given a manifest, a session or a script. `arrived()` repeats the
  three gates (`registry.owner`, `sync.match`, `Ownership.begin`) and a reconnect of a document that is
  already running is refused as a duplicate before any payload is read.
* **The lane is an optimisation, not the route.** The observer stays for SPA route changes
  (`onHistoryStateUpdated`, `onReferenceFragmentUpdated`), for a tab that was already open when the session
  started, and for a match string no content-script pattern can express (a bare path fragment). When
  `registerContentScripts` is unavailable the refusal is reported and the observer lane carries on unchanged.
* **A document with a relay is not injected with a second one.** `Bridge.exact()` proves the Port for that
  document id is already connected, so the first `executeScript` of the injection is skipped entirely.
* **`injectImmediately: true` is what makes it `document_start` at all.** `chrome.scripting.executeScript`
  into a document that is still loading is otherwise DEFERRED until it becomes interactive. Measured in real
  Chrome 158 on a page whose DOMContentLoaded was at 429.7 ms: without the flag the facade landed at 430 ms,
  with it at 19 ms. The relay's own injection always had the flag; the facade and the payload scripts did
  not, and that was the difference between "arrives early" and "starts early".
* **THE PAYLOAD'S OWN CODE RUNS AT `document_start` — `chrome.userScripts`.** That API accepts CODE (not only
  package files) and honours `runAt: 'document_start'` in `world: 'MAIN'`, so `Injector.pageScripts()` builds
  one registered script per manifest page: the page's match strings as a synchronous guard, the facade
  bootstrap with this session's identity, and each delivered script's source in manifest order. It records
  `window.__ifyEarly` (`pageId`, `at`, `readyState`, each verdict), which is what `Injector.detectEarly()` reads
  so the document is ADOPTED — executions registered, facade bound, scripts never run twice.
  `chrome.userScripts` is exposed only with the `userScripts` permission AND the operator's "Allow User
  Scripts" switch (Chrome 138+); without it `Early.armWorld()` reports `world_unavailable` and the relay lane
  serves the payload instead. The facade's first call waits (bounded by `bindTimeoutMs`) for `__ifyBind`, so a
  `document_start` script never posts a request without its document's identity.
* **Still no debugger.** Registration and the relay are `chrome.scripting`/`chrome.userScripts` + a Port;
  `IFY.cdp` remains the only thing that can attach, and it still does so per operation.

Measured end to end by `test/live/document-start.test.js` (real Chrome 158, 52 checks, a payload the extension
has never seen): the payload's script runs BEFORE the page's own first inline script (`__pageScriptStarted` is
still undefined), at 8–18 ms, with `document.body === null` and `readyState: "loading"`; the relay reports
`readyState: "loading"` at the same moment; `injection.completed.details.early` names the lane
(`{ lane: "userScripts", at: 17.5 }`).

### Before / after — the IFY request

```
BEFORE  page → Runtime.addBinding → CDP event → bindingCalled(executionContextId)
             → IFY.js → EVENT request on the socket → answer → Runtime.evaluate(window.__ifyResolve)

AFTER   page → postMessage → relay (ISOLATED) → Port → pageMessage(session)
             → IFY.js → EVENT request on the socket → answer → Port → relay → postMessage → the promise
        (the document is `port.sender`'s tab/frame/documentId; the script is identified by its own token)
```

### Tests that prove it

| Suite | What it pins |
|---|---|
| `test/unit/bridge.test.js` | document identity from `port.sender`, reconnect rebinds, a closed document refuses a late reconnect, a new injection re-opens it, no debugger call |
| `test/unit/injector.test.js` | injection via `chrome.scripting` only — a `chrome.debugger` stub that THROWS on `attach` stays untouched — plus sequential requests, stale documents, document replacement, and the `document_start` lane (§12–14: the registration, the match-pattern translation, an arrival that injects no second relay, a reconnect that is a duplicate, the disarm) |
| `test/unit/ify.test.js` | normal IFY calls acquire NO consumer; `IFY.cdp` acquires one per execution, reuses it, releases it when idle, and a detach does not invalidate the execution |
| `test/unit/engine.test.js` | concurrent acquisitions share one attach, one release does not detach while another consumer holds, an unexpected detach settles the command and allows a re-attach, a closed target is `cdp_target_closed` |
| `test/unit/facade.test.js` | requests travel over `postMessage`, the answer settles the right promise, DOM and `browser.url` send NOTHING |
| `test/live/chrome.test.js` | the whole lifecycle in real Chrome, including `attached: []` after a normal payload and `attached` only after `IFY.cdp` |

