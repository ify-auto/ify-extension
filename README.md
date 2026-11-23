# /extension/ — the IFY browser runtime

This is an **independent browser runtime**. It receives payload manifests and scripts from the IFY local
server, keeps its own payload state, observes pages, decides when and where the manifest applies, runs the
payload's scripts in the page's own world with `chrome.scripting`, and exposes the standard `IFY` runtime to
them.

**The debugger is optional.** A payload executes, reads the DOM, and calls `IFY.variables`, `IFY.mailbox`,
`IFY.event` and ordinary `IFY.dom` operations with `chrome.debugger` **detached**. `IFY.cdp` is the only
thing that attaches it, on the first CDP operation, and it lets go when the payload is done with CDP.
The ONE DOM exception is a file upload (`IFY.dom.upload`, or `IFY.dom.fill` given a file reference),
which uses CDP's file-input command because a page cannot put a real file into an input by itself.

The local server still manages the system — sessions, variables, mailbox, payload verification, accounts —
but it no longer commands individual page injections. `CONTROL`, `PAYLOAD` and `EVENT` are the only three
logical endpoints, and they share **one** authenticated WebSocket per instance.

This directory is the project's Chrome runtime. The old `/browser/` bridge was retired and is no longer
part of the repository.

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
        manifest match ──▶ inject (chrome.scripting + page bridge) ──▶ IFY ──▶ EVENT
                                    │
                                    └── IFY.cdp ──▶ chrome.debugger (attached on demand, released after)
```

| Responsibility | Where |
|---|---|
| Identity, address, label, stored payload | `core/Config.js` |
| Sessions, executions, tab claims | `core/Registry.js` |
| Lifecycle and the three endpoints | `core/Runtime.js` |
| One WebSocket, heartbeat, reconnection | `transport/Socket.js` |
| Acknowledgement, results, idempotency | `transport/Router.js` |
| The page ↔ worker lane (Ports, documents, identity) | `bridge/Bridge.js`, `bridge/Relay.js` |
| DOM and navigation served to one execution | `bridge/Frame.js` |
| CDP lifecycle: consumers, attach/detach, commands, events | `cdp/Engine.js` |
| Targets, frames, loader ids, contexts | `cdp/Targets.js` |
| Reference-counted domain ownership | `cdp/Domains.js` |
| Manifest mirror, page matching | `payload/Manifest.js` |
| Package validation and hashing | `payload/Sync.js` |
| Autonomous injection and its ownership | `inject/Injector.js`, `inject/Ownership.js` |
| The IFY runtime class | `runtime/IFY.js` |
| The page-world facade (native DOM, bridge transport) | `runtime/Facade.js` |
| EVENT notifications, requests, status | `events/Dispatcher.js` |
| Tabs, navigation observation, proxy, browser-level navigation | `browser/` |

## What it deliberately does not do

* **No per-page command.** The local server cannot say "inject this script into this page". It says
  "start this session" or "open this url", and the manifest decides what runs.
* **No debugger for normal work.** Startup, session start, payload sync, injection and every
  `IFY.context`/`variables`/`mailbox`/`event`/`dom` call run with the debugger detached.
* **No permanently attached debugger.** `IFY.cdp` acquires a consumer for the execution, releases it when
  the payload's script is done with CDP (immediately if it never subscribed), and detaches on the last one.
* **No raw debugger in a page.** A payload reaches CDP only through `IFY.cdp`, in the worker: the full
  `chrome.debugger` interface (no allowlist, no capability declaration). The page itself only has a
  forwarding shell.
* **No payload-owned session.** The page cannot name a session or a run; both come from CONTROL `start`,
  and a request is attributed to the DOCUMENT its Port belongs to.
* **No duplicate execution.** One document (`tab:frame:documentId:url:page`) is injected once.
* **No silent success.** A refusal keeps the local server's own code; an unsupported CDP method is
  refused by name; a CDP failure is `cdp_attach_failed` / `cdp_detached` / `cdp_target_closed` /
  `cdp_command_failed`, never a bare string.

## The page API

```js
const email = await IFY.variables.get('email');            // → schema.variables.account.email
const same  = await IFY.account.email.get();               // the same declaration, as a path
const mail  = await IFY.mailbox.get({ folder: 'inbox' });
const old   = await IFY.mail.get('from:appointments@example.com');

await IFY.event.send('booking.started', { page: location.href });

await IFY.dom.fill('#email', await IFY.variables.get('email'));   // in the page, no debugger
await IFY.dom.upload('input[type=file]', await IFY.variables.get('photo')); // CDP: real file input
await IFY.dom.click('#submit');
await IFY.browser.navigate('https://example.com/next');           // CDP, one consumer per call

// Optional, and only when the manifest declares "cdp":
const sub = await IFY.cdp.on('Network.requestWillBeSent', (params) => { … });
await IFY.cdp.command('Network.getAllCookies');
sub.off();
```

Variables, mailbox and events are **correlated EVENT requests**: the answer is the local server's, and it
resolves the exact promise that asked. The extension never holds variable or mailbox data. DOM and
`browser.url` never leave the page at all.

The full guide — installing and addressing an instance, driving it with CONTROL over the socket, and every IFY
call with the exact message it sends — is [`docs/control-and-ify.md`](docs/control-and-ify.md).


## Tests

```bash
node test/run-all.js            # every suite that does NOT need Chrome (unit + contract)
node test/run-all.js unit       # protocol, manifest, payload, router, engine, bridge, IFY, facade, injector, runtime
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
* **The page ↔ worker lane is a Port, not CDP.** The Injector injects `bridge/Relay.js` into the ISOLATED
  world with `chrome.scripting`; it holds a `chrome.runtime.connect` Port and forwards `postMessage` traffic.
  Chrome fills in `port.sender` with the **tab, frame and document id**, which is what attributes a request.
* **A bfcached page is not a dead page.** When Chrome puts a page holding the Port into the back/forward
  cache it closes the channel and sets `runtime.lastError`; the relay consumes that error, waits through
  `pagehide` (`persisted: true`), and reopens the Port on `pageshow` (`persisted: true`). The live suite
  proves the worker re-binds the same document (`test/live/bfcache.test.js`).
* **`chrome.scripting.executeScript` awaits a returned promise** (measured in this project's own probe), so
  the verdict the Injector reads is the script's real outcome. A rejected promise resolves to `undefined`,
  which is why the facade returns a verdict object instead of throwing.
* **A DOM operation is not a privilege.** `IFY.dom.*` and `IFY.browser.url()` run in the page, with
  `document`, and send no message at all. The ONE exception is a **file upload**: `IFY.dom.upload` (and
  `IFY.dom.fill` given a file reference) must set a real input's files, so the worker uses CDP
  `DOM.setFileInputFiles`; it stays inside the worker and never asks the local server for anything.
* **`chrome.debugger` is exclusive.** When DevTools (or another extension) owns a tab, `attach` can fail —
  and a payload no longer cares: it runs anyway, and only `IFY.cdp` reports `cdp_attach_failed`. On the
  Chrome 157 build measured here, a second client was accepted, which the live suite reports as BLOCKED
  rather than claiming a failure it did not observe.
* **A CDP session is stateful.** `DOM.getDocument` returns a node id that only means something in the
  session that produced it, so the execution's CDP consumer is held for the execution and released when the
  script is done with CDP. Detaching between two commands of one payload was measured breaking the second.
* **A relay must be told when to stop.** A Port that reconnects after a deliberate close would keep the
  worker awake for nothing, so the worker sends `{ kind: 'close' }`, remembers the document as closed, and
  refuses a late reconnect (a new injection re-opens it).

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

