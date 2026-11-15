# /extension/ — the IFY CDP runtime

This is an **independent browser runtime**. It receives payload manifests and scripts from the IFY local
server, keeps its own payload state, observes pages, decides when and where the manifest applies, injects
the payload's scripts through `chrome.debugger`, and exposes the standard `IFY` runtime to them.

The local server still manages the system — sessions, variables, mailbox, payload verification, accounts —
but it no longer commands individual page injections. `CONTROL`, `PAYLOAD` and `EVENT` are the only three
logical endpoints, and they share **one** authenticated WebSocket per instance.

`/browser/` is untouched and keeps working exactly as it did. This directory is a second implementation
with different responsibilities, not a rename of the first.

## Load it

1. `chrome://extensions` → **Developer mode** → **Load unpacked** → this `extension/` folder.
2. Open its **Options** page and confirm the local server address (default `http://127.0.0.1:4319`).
3. Start the local server (`cd ../local && npm start`). The extension connects, presents its stored
   `EXT-…` identity (or is issued one on first contact), and appears in `GET /api/extension/runtime`.
4. Start a session on it: `POST /api/extension/control { extensionId, action: "start", sessionId }`.

Every Chrome **profile** is its own instance: the identity lives in that profile's `chrome.storage.local`,
never in the package. Two profiles carrying this one directory hold two ids, two sockets, two payload
caches and two execution registries.

## What it does

```
connect ─▶ hello (identity) ─▶ ready ─▶ PAYLOAD package ─▶ CONTROL start
                                                              │
                     navigation / SPA / frame / new target ◀───┘
                                    │
                 manifest match ──▶ inject (CDP) ──▶ IFY ──▶ EVENT
```

| Responsibility | Where |
|---|---|
| Identity, address, label, stored payload | `core/Config.js` |
| Sessions, executions, tab claims | `core/Registry.js` |
| Lifecycle and the three endpoints | `core/Runtime.js` |
| One WebSocket, heartbeat, reconnection | `transport/Socket.js` |
| Acknowledgement, results, idempotency | `transport/Router.js` |
| Debugger attach/detach, commands, events | `cdp/Engine.js` |
| Targets, frames, loader ids, contexts | `cdp/Targets.js` |
| Reference-counted domain ownership | `cdp/Domains.js` |
| Manifest mirror, page matching | `payload/Manifest.js` |
| Package validation and hashing | `payload/Sync.js` |
| Autonomous injection and its ownership | `inject/Injector.js`, `inject/Ownership.js` |
| The IFY runtime class | `runtime/IFY.js` |
| The page-world shell | `runtime/Facade.js` |
| EVENT notifications, requests, status | `events/Dispatcher.js` |
| Tabs, navigation observation, DOM, proxy | `browser/` |

## What it deliberately does not do

* **No per-page command.** The local server cannot say "inject this script into this page". It says
  "start this session" or "open this url", and the manifest decides what runs.
* **No unconditional CDP.** Domains are enabled for a live injection lease or an explicit payload
  subscription, reference-counted per target, and released when the last owner leaves.
* **No raw debugger in a page.** A payload reaches CDP only through `IFY.cdp`, which checks the
  allowlist AND a manifest capability. The page itself only has a forwarding shell.
* **No payload-owned session.** The page cannot name a session or a run; both come from CONTROL `start`,
  and a binding call is matched to the CDP execution context it arrived from.
* **No duplicate execution.** One document (`tab:frame:loaderId:url:page`) is injected once.
* **No silent success.** A refusal keeps the local server's own code; an unsupported CDP method is
  refused by name; the scripting fallback says `mode: "scripting"` and `ify: false` out loud.

## The page API

```js
const email = await IFY.variables.get('email');            // → schema.variables.account.email
const same  = await IFY.account.email.get();               // the same declaration, as a path
const mail  = await IFY.mailbox.get({ folder: 'inbox' });
const old   = await IFY.mail.get('from:appointments@example.com');

await IFY.event.send('booking.started', { page: location.href });

// Optional, and only when the manifest declares "cdp":
const sub = await IFY.cdp.on('Network.requestWillBeSent', (params) => { … });
await IFY.cdp.command('Network.getAllCookies');
sub.off();

await IFY.dom.fill('#email', await IFY.variables.get('email'));
await IFY.dom.click('#submit');
await IFY.browser.navigate('https://example.com/next');
```

Variables, mailbox and events are **correlated EVENT requests**: the answer is the local server's, and it
resolves the exact promise that asked. The extension never holds variable or mailbox data.

The full guide — installing and addressing an instance, driving it with CONTROL over the socket, and every IFY
call with the exact message it sends — is [`docs/control-and-ify.md`](docs/control-and-ify.md).


## Tests

```bash
node test/run-all.js            # every suite that does NOT need Chrome (unit + contract)
node test/run-all.js unit       # protocol, manifest, payload, router, engine, IFY, facade, injector, runtime
node test/run-all.js contract   # a real listener, a real socket, the real gateway
node test/run-all.js live       # REAL Chrome: the server-side preflight, then the live suite
node test/check.js              # every module imports (catches a broken import path)
```

`test/live/` launches real browsers and is documented in
[`test/live/README.md`](test/live/README.md); its measured result is
[`docs/live-verification.md`](docs/live-verification.md).

## Platform notes (measured while building this)

* **A service worker and a WebSocket.** Messages reset the worker's idle timer, so the socket's heartbeat
  keeps the worker alive while it is connected; a `chrome.alarms` revival covers a suspension anyway.
* **`Runtime.addBinding` is the page → worker channel.** It is installed by CDP, arrives with the
  `executionContextId` it came from, and needs no content script and no `chrome.runtime` in the page.
* **`Runtime.evaluate` is not subject to the page's CSP.** A payload runs as the page would run it, and
  `awaitPromise` means a script's own `await`s complete before the injector reports.
* **`chrome.debugger` is exclusive.** When DevTools (or another extension) owns a tab, `attach` fails and
  the injector falls back to `chrome.scripting`, which runs the same scripts but cannot carry IFY calls.
  That difference is reported, never hidden.
* **The debugger banner follows a lease.** A payload that requests no CDP event ends detached: attach,
  inject, release.

## Boundaries this build keeps on purpose

1. **One identity path.** The id is issued by `local/src/extension/registry.js` through
   `app.extensionRegister`; nothing here mints or repairs one.
2. **One session authority.** `variables.get`, `mailbox.get`, `event.send` and `proxy.rotate` are resolved
   by the local gateway, with the existing session, account and manifest rules.
3. **One manifest authority.** Matching, script assignment, event declarations and the payload version all
   come from the delivered manifest — the mirrors in `payload/Manifest.js` add no rule of their own.
4. **One transport per instance.** CONTROL, PAYLOAD and EVENT share the socket; status is an EVENT; there
   is no fourth endpoint and no second connection.

## Documentation

* [`docs/audit.md`](docs/audit.md) — the Phase-1 audit: what was inspected, which contracts are preserved,
  which `/local/` changes were necessary and why.
* [`docs/protocol.md`](docs/protocol.md) — every envelope, action and error code the socket carries.

