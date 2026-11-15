# Phase 1 — Architecture audit and contracts

This document records what was inspected, which contracts must be preserved, and what the new
`/extension/` runtime implements. Nothing here changes `/browser/` or `/server/`.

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
| Manifest top level: `id`, `version`, `engine`, `schema`, `pages`; version is `major.minor.patch` | `local/src/payload/manifest.js`, `local/src/payload/verify.js` | Mirrored byte-for-byte in `extension/payload/Manifest.js`. |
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
│   ├── Engine.js                   chrome.debugger attach/detach/send/events + command allowlist
│   ├── Targets.js                  targets, frames, loader ids, execution contexts
│   └── Domains.js                  reference-counted domain ownership per target
├── payload/
│   ├── Manifest.js                 manifest mirror + page matching + script resolution
│   ├── Store.js                    the one stored package (manifest + scripts + hashes)
│   └── Sync.js                     validation (SHA-256), storage, synchronization status
├── inject/
│   ├── Ownership.js                document-level dedupe and in-flight claims
│   └── Injector.js                 page match → scripts → CDP execution → result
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
3. No raw CDP access reaches a payload. `IFY.cdp.command` validates against an allowlist, and both CDP
   commands and CDP events require a declared `cdp` capability.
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
3. **A CDP subscription holds the debugger lease.** While a payload is subscribed, the target stays
   attached; when the last subscription ends, the injector releases the lease and detaches. A payload that
   calls IFY after its script has returned and after its last subscription ended is refused as
   `execution_stale` — by design.
4. **Out-of-process frames.** Injection uses the flattened CDP child session when Chrome exposes one. A
   cross-origin frame that is not auto-attached is reported (`context_unavailable`), never injected by
   guesswork.
5. **The scripting fallback cannot carry IFY.** When another debugger owns the tab, the same scripts run
   through `chrome.scripting` and the result says `mode: "scripting"`, `ify: false`.
6. **Authenticity stays the local server's.** The extension verifies every SHA-256 hash; the Ed25519
   delivery signature is verified by the local server before it stores a payload, and the extension never
   holds the private key.

