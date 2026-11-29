# Controlling `/extension/` over the socket, and driving pages with `IFY`

This is the practical guide. The wire contract is in [`protocol.md`](protocol.md); the measured real-Chrome
result is in [`live-verification.md`](live-verification.md); the architecture decisions are in
[`audit.md`](audit.md).

Two audiences, one document:

* **operators and the cPanel** — start, stop, open a page, rotate a proxy, and read what an instance is doing
  (sections 1–6);
* **payload authors** — what `IFY` gives a page script, and exactly what each call sends (sections 7–12).

## Who may say what

| Question | Answered by | Never by |
|---|---|---|
| which Chrome instances exist | local server (`extensions` table, `EXT-…`) | the extension |
| is this instance connected *right now* | local server (the one registry) | a status field on a page |
| which sessions run | local server (`/api/sessions`) | the extension |
| which payload is active | local server, fed by the main server | the extension |
| what a variable is worth | local server (profile resolver) | the extension, a page |
| what a mailbox holds | local server (Gmail account) | the extension, a page |
| **when and where a payload runs** | **the extension** (manifest matching) | the local server |

```
 main server ──payload──▶ local server ──PAYLOAD──▶ extension
                                  ◀──EVENT─────┘   │  observes tabs / frames / navigation
                                  ──CONTROL────▶   │  matches the manifest
                                                   ▼
                                     inject (chrome.scripting + page bridge) ──▶ IFY ──▶ page DOM
                                                        │
                                                        └── IFY.cdp ──▶ chrome.debugger (on demand)
```

---

## 1. Before an instance can be controlled

1. `chrome://extensions` → **Developer mode** → **Load unpacked** → the `extension/` folder.
2. Open the extension's **Options** page. Three keys live in `chrome.storage.local` for *this Chrome profile*:
   `serverUrl` and `extensionLabel` (set here by the operator), and `extensionId` (written by the runtime from
   the server's own answer — see below).
   * `serverUrl` defaults to `http://127.0.0.1:4319`; it must be `http`/`https`, with no credentials, query
     or fragment.
   * `extensionLabel` is the operator's name for the profile. It travels as `label` **and** `profile` in the
     handshake — a label, never an identity.
   * `extensionId` is stored **from the server's answer**, never minted by the extension.
3. The socket address is derived, not configured separately:

```js
// core/Config.js — socketUrl()
`${serverUrl.replace(/^http/i, 'ws')}/api/extension/socket`
// http://127.0.0.1:4319  →  ws://127.0.0.1:4319/api/extension/socket
```

4. The runtime connects when the worker starts (`onInstalled`, `onStartup`, the 30 s revival alarm and the
   options page). It reconnects with bounded backoff (1 s → 30 s) and never replays a message that may already
   have been received.

Because identity and payload live in the **profile's** storage, two Chrome profiles carrying the same
`extension/` directory are two instances: two `EXT-…`, two sockets, two payload caches, two execution
registries.

## 2. The one connection

```
GET /api/extension/socket        (HTTP upgrade, on the local server's own listener)
```

The upgrade is refused before it is accepted when the `Host` is not loopback (421) or when `Origin` is a web
page (403 — only `chrome-extension://…` or no Origin at all is allowed). There is no token in the URL: the
connection is authenticated by the `hello` that follows and by the identity the server itself issued.

| close code | meaning |
|---|---|
| `4401` | `hello` was not sent within 10 s |
| `4403` | the server refused the registration (`refused`) |
| `4409` | a newer socket for the same instance replaced this one |
| `1001` | the server is shutting down |

Liveness has two layers: the extension sends a CONTROL `ping` every 20 s (and answers the server's `ping`
with a `result`), and the server sends a WebSocket-level `ping` frame every 15 s. A `ping` is a normal
envelope with its own id, so its answer is a reply and never an unaddressable frame.

### The handshake

```jsonc
// extension → local server   (the FIRST message on the socket)
{ "v": 1, "endpoint": "control", "action": "hello", "id": "HELLO-…", "replyTo": null, "ok": null,
  "data": { "extensionId": "EXT-…" /* null on first contact */,
            "profile": "Default", "label": "office", "version": "1.0.0",
            "executing": null /* or { commandId, type } from the last suspension */ } }

// local server → extension
{ "v": 1, "endpoint": "control", "action": "ready", "id": "CMD-…", "replyTo": "HELLO-…", "ok": true,
  "data": { "extensionId": "EXT-H9Q3-VB5P-9DCT", "connectionId": "CONN-…", "created": true,
            "replaced": null, "heartbeatMs": 15000, "profileRequired": false,
            "sessions": [ /* sessions already bound to this instance */ ] } }
```

* `created: true` means the server issued a **new** id (first contact, or an id it never issued). An id the
  server did not issue is *never adopted*; it is replaced and `replaced` names the previous connection id.
* `sessions` is how a session that was `running` when the socket dropped is **resumed**: the server sends
  CONTROL `start` for it right after the payload package. A reconnection resumes, it does not restart.
* A refusal arrives as `action: "refused"`, `ok: false`, and the socket closes with `4403`.

Immediately after `ready` the server delivers the payload package (section 4) and reports presence
(section 6). No further message is needed to make the instance "online": the authenticated socket *is* online.

## 3. Endpoint 1 — CONTROL (local server → extension)

Every message is one envelope: `v`, `endpoint`, `action`, `id`, `replyTo`, `ok`, `data`, `error`, `message`,
`at`.

| action | `data` | the extension's answer |
|---|---|---|
| `hello` | `{ extensionId, profile, label, version, executing }` | `ready` or `refused` |
| `start` | `{ sessionId, executionId, variables, agreement, targets, url, pageId, tabId?, tabs? }` | `{ sessionId, executionId, observing, tabs, opened, injected }` |
| `stop` | `{ sessionId? }` | `{ sessionId, ended, closed, observing }` |
| `config` | `{ sessionId?, executionId?, variables?, agreement?, tabs? }` | `{ sessionId, executionId }` |
| `open` | `{ sessionId, url, pageId? }` | `{ tabId, url, pageId, requested, injected }` |
| `navigate` | same as `open` | same as `open` |
| `proxy` | `{ proxy \| null }` | `{ applied }` |
| `sync` | `{}` | `{ payload: { payloadId, version, state }, extensionId, connectionId, observing }` |
| `ping` | `{}` | `{ at }` |

`start`, `stop`, `config`, `open`, `navigate`, `proxy` and `sync` are **acknowledged and then settled**:

```
local ──control:start (id CMD-1)────────────▶ extension
local ◀──control:ack    (replyTo CMD-1, ok:null)   "received"   ← not success
local ◀──control:result (replyTo CMD-1, ok:true)   "done"       ← only this settles it
```

An `id` is executed **at most once**: a redelivered `CMD-1` is acknowledged and answered from the result ring
(256 entries) — a command is never executed twice. An unknown action is answered with `unknown_action`;
nothing is silently dropped, and an unknown endpoint is refused as `unknown_endpoint`.

**`start` answers when the payload has STARTED, not when its run ends.** A payload is a program: it may log
in, wait for a consent mail and watch a calendar for minutes, so the injection gives a script a 2 s grace to
settle. A script that throws inside the grace refuses the injection (`script_failed`, with the script named);
one that is still working is reported as `started` in the answer, and its outcome is logged
(`script.completed` / `script.failed`) when it settles. Waiting for the run would exhaust the local server's
30 s CONTROL budget and report `command_uncertain` — "the extension did not answer in time" — while the
payload was working exactly as designed.

**`stop` closes the tabs the session OPENED.** A stop is the operator closing the work, so the window the
session opened for it closes with it — otherwise a page nothing is driving stays behind, and the next start
opens a second one. Only tabs this runtime created are closed (`closed: [{ tabId, closed }]` in the answer);
a tab the operator already had open is *claimed* by the start, never removed. `ended` names the executions
that were cancelled.

**CONTROL never carries a page-injection command.** The closest it comes is `open`: *a URL to open, for a
session*. Which scripts run, in which frame and when, is the extension's decision against the manifest — the
local server does not know the tab id before the extension reports it.

### Driving it from the cPanel or a shell

The supported operator path is HTTP, because the server composes the session context (run id, variables,
event agreement, targets) that the shared authorization rule expects:

```bash
# start a session on one instance
curl -s -X POST http://127.0.0.1:4319/api/extension/control \
  -H 'content-type: application/json' \
  -d '{"extensionId":"EXT-H9Q3-VB5P-9DCT","action":"start","sessionId":"SES-…"}'

# open one url for that session (the manifest still decides whether anything runs)
curl -s -X POST http://127.0.0.1:4319/api/extension/control \
  -H 'content-type: application/json' \
  -d '{"extensionId":"EXT-H9Q3-VB5P-9DCT","action":"open",
       "data":{"sessionId":"SES-…","url":"https://example.com/app"}}'

# stop one session, or every session on that instance
curl -s -X POST http://127.0.0.1:4319/api/extension/control \
  -H 'content-type: application/json' -d '{"extensionId":"EXT-H9Q3-VB5P-9DCT","action":"stop"}'
```

| route | body / query | purpose |
|---|---|---|
| `POST /api/extension/control` | `{ extensionId, action, sessionId?, data? }` | send one CONTROL message, return its result |
| `GET /api/extension/runtime` | `?extension=EXT-…` | every live socket, or one instance's socket + status history |
| `GET /api/extensions` | — | the registry's records **with presence** (what the panel shows) |
| `GET /api/sessions/stream` | — | SSE: `extension.changed`, `extension.runtime`, session events |

`action` may be `start`, `stop`, `sync`, or any of `config`, `open`, `navigate`, `proxy`, `ping` (the last
group takes its payload in `data`).

The cPanel does not need this route for the session lifecycle: `POST /api/sessions/:id/start` and `…/stop`
drive a socket-bound session through CONTROL `start`/`stop` themselves (`local/src/session/socket-lane.js`),
because a session whose instance is live on the socket must not be sent a legacy SSE command. The route below
stays the surface for an explicit action on an instance — re-deliver the payload (`sync`), open one url
(`open`), clear the profile proxy (`proxy { proxy: null }`), ask for liveness (`ping`).

### A raw WebSocket client (diagnostics, contract tests)

A socket client is a *separate instance*: it presents no stored id, so the server issues it one, and it then
receives the same payload package and can be controlled exactly like the browser extension. That is useful for
protocol work — it is not a way to drive the real extension, whose own socket belongs to the extension.

```js
// node client.mjs     (npm i ws)
import WebSocket from 'ws';

const socket = new WebSocket('ws://127.0.0.1:4319/api/extension/socket');
const waiting = new Map();
let counter = 0;

socket.on('message', (raw) => {
  const message = JSON.parse(String(raw));
  if (message.replyTo && waiting.has(message.replyTo)) {
    if (message.ok === null) return;            // acknowledgement: not a settlement
    const settle = waiting.get(message.replyTo);
    waiting.delete(message.replyTo);
    settle(message);                            // result
    return;
  }
  if (message.endpoint === 'payload') console.log('payload', message.action, message.data.version ?? '');
  if (message.endpoint === 'event') console.log('event', message.action, message.data?.state ?? '');
});

function call(endpoint, action, data = {}) {
  const id = `MG-${(counter += 1).toString(36).toUpperCase()}`;
  const message = { v: 1, endpoint, action, id, replyTo: null, ok: null, data,
                    error: null, message: null, at: new Date().toISOString() };
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    socket.send(JSON.stringify(message));
  });
}

socket.on('open', async () => {
  const ready = await call('control', 'hello', { extensionId: null, label: 'probe', version: '0.0.1' });
  console.log('issued', ready.data.extensionId, 'connection', ready.data.connectionId);
  console.log('holds', (await call('control', 'sync')).data);   // payload state of this instance
  console.log('ping', (await call('control', 'ping')).data);    // { at }
});
```

Three notes that save an afternoon:

* send `hello` **first** — anything else is not an identity, and the socket closes at 10 s (`4401`);
* a `payload:package` arrives on its own; use `control:sync` only to re-state what this instance holds;
* a raw `control:start` needs a session id **and** the context the server would compose. Reads made under a
  context the server never issued are refused by the existing authorization rule — that refusal is the
  contract working, not a bug.

## 4. Endpoint 2 — PAYLOAD (local server → extension)

| action | `data` |
|---|---|
| `package` | `{ payloadId, version, manifest, scripts, hashes, signature }` |
| `update` | the same shape — an update is simply a new package |
| `revoke` | `{ payloadId?, version? }` — withdraw only the version named |

The extension re-verifies everything before it stores anything:

1. the `manifest` is validated against the delivered contract — top-level keys `id`, `version`, `engine`,
   `schema`, `pages` and nothing else; `version` is **any non-empty label the local server delivered**
   (`3.0.0`, `1.0.0-rc.1`, …) and is never ordered or refused for being older; each page has `id`, `match[]`,
   `script[]`; scripts are **logical names** (`login`, never `scripts/login.js`);
2. every script's SHA-256 must equal `hashes[name]` — a mismatch is `payload_mismatch` and nothing is stored;
3. the accepted package is persisted (`chrome.storage.local`) **as delivered**. The local server decides which
   version is active, so a newer version, the same version, or an **older one after a rollback** all replace
   the stored package; the previous version is reported as `previous` and nothing is refused for ordering;
4. the persisted package survives a reconnect or a worker restart without a re-delivery.

`signature` is the local server's Ed25519 attestation over the delivered hashes. The extension cannot verify
it without the trusted keys, so it reports `hashed: true` and `signature: true` — integrity, not a claim of
authorship.

The answer names what was stored, and the same facts are reported as an EVENT status:

```json
{ "ok": true, "endpoint": "payload", "action": "result", "replyTo": "CMD-…",
  "data": { "synchronized": true, "payloadId": "blsify", "version": "1.5.0",
            "previous": "1.4.2",
            "scripts": ["diagnose"], "hashed": true, "signature": true, "pages": 1 } }
```

From then on the **manifest is the authority** for page matching, script assignment, script order, event
declarations and proxy access. The extension never runs a script that does not belong to the accepted
manifest, and a script name the package does not carry is `script_missing` — reported, not skipped silently.

## 5. Endpoint 3 — EVENT (extension → local server)

Three behaviours, one endpoint:

| action | `data` | answer |
|---|---|---|
| `notify` | `{ type, …data }` | an acknowledgement (`replyTo` = the notify id) |
| `status` | `{ state, details }` | an acknowledgement; the server keeps the last 40 per instance |
| `request` | `{ use, input, context }` | a correlated `result` on EVENT, `replyTo` = the request id |
| `reply` / `result` | — | the local server's answer to one `request` |
| `query` (server → extension) | `{}` | the extension's full non-secret snapshot |

`context` is composed by the extension from its own execution record — never from anything the page wrote
except the correlation id:

```json
{ "extensionId": "EXT-…", "sessionId": "SES-…", "executionId": "RUN-…",
  "payloadId": "blsify", "payloadVersion": "1.5.0", "pageId": "BLS-MAR", "tabId": 1234,
  "frameId": 0, "browserTabId": 1234, "documentFrameId": 0, "url": "https://…", "script": "login" }
```

`tabId` here is the server's own page key for the session (`pageTabId`), not Chrome's tab id; the browser's
ids travel beside it for diagnostics. That is what lets the **existing** session authorization rule resolve
the run, unchanged.

### The uses a request may name

| use | resolved by the local server | answer |
|---|---|---|
| `variables.get` | `gateway.dataRead` | `{ ok: true, path, value, source }` |
| `mailbox.get` | `gateway.mailGet` | `{ ok: true, emails, … }` |
| `event.send` | `gateway.event` → main server | `{ ok: true, event, payload }` |
| `proxy.rotate` | `gateway.rotateProxy` | the rotation outcome |
| `navigation.report` | `gateway.pageNavigation` | an acceptance, not a run result |
| `sessions.get` | `gateway.sessionsOf` | the sessions bound to this instance |
| `extension.status` | the socket registry | the last status this instance reported |

Four of them are reachable from a page: `variables.get`, `mailbox.get`, `event.send`, `proxy.rotate`.
`IFY.dom` and `IFY.browser.url` never travel at all — they are performed in the page. `IFY.browser.navigate`
/ `reload` and `IFY.cdp` never leave the extension: the worker answers them with CDP, acquiring the debugger
for that execution and releasing it when the payload is done with it.

### Correlation is the isolation property

```
page A ──REQ-1──▶ extension ──event:request (REQ-1)──▶ local server
page B ──REQ-2──▶ extension ──event:request (REQ-2)──▶ local server
                    ◀──event:result replyTo=REQ-1─────── settles A's promise only
                    ◀──event:result replyTo=REQ-2─────── settles B's promise only
```

A pending request remembers the execution that asked. When that execution ends (navigation, `stop`, tab
closed), its requests are rejected with `execution_ended` instead of resolving into a dead page. A request that
is never answered is rejected with `request_timeout` (60 s by default, 90 s for CDP and proxy rotation).
Nothing is broadcast, and no answer is ever delivered to "whichever execution is current".

## 6. Presence, status, and what the panel shows

Presence and payload state are **different facts**. A registration that merely exists is never online.

| situation | `online` | `transport` | `runtime` |
|---|---|---|---|
| registered, never connected | `false` | `null` | `null` |
| socket accepted (`hello` answered) | `true` | `socket` | `{ state: "connected", transport: "socket" }` |
| payload synchronized | `true` | `socket` | `{ state: "synchronized", payloadId, version, ready: true, transport: "socket" }` |
| socket closed / replaced / server shutdown | `false` | `null` | `null` |
| legacy SSE stream attached | `true` | `stream` | `null` |

`GET /api/extensions` returns one record per instance:

```json
{ "ok": true, "extensions": [ {
    "id": "EXT-H9Q3-VB5P-9DCT", "label": "office", "chromeProfile": "Default", "version": "1.0.0",
    "firstSeenAt": "…", "lastSeenAt": "…", "connectedAt": "…", "disconnectedAt": null,
    "connectionId": "CONN-…",
    "online": true, "connection": "CONN-…", "transport": "socket",
    "runtime": { "state": "synchronized", "payloadId": "blsify", "version": "1.5.0",
                 "ready": true, "transport": "socket", "at": "…" } } ],
  "online": 1 }
```

Every change is published through the existing observer, so the Extensions tab repaints one card without a
reload and without a poll:

```json
{ "type": "extension.changed", "extensionId": "EXT-…", "online": true,
  "extension": { /* the record above */ }, "at": "…" }
{ "type": "extension.runtime", "extensionId": "EXT-…", "state": "injection.completed",
  "details": { … }, "at": "…" }
```

A **stale socket cannot lie**: a close is honoured only when it names the *current* connection id, so a
replaced socket closing late changes nothing. The same rule applies to a registration whose connection is gone.

### Status states a payload author and an operator will see

```
runtime.connecting   runtime.authenticating   runtime.connected   runtime.refused
runtime.disconnected runtime.started          runtime.stopped     runtime.configured
payload.state        payload.synchronized     payload.refused     payload.revoked
injection.completed  injection.failed         injection.skipped   proxy.state
```

A status is a fact about the **instance**. Application events (`booking.started`, `payload.error`, …) are the
payload's own and travel as EVENT `notify` through `IFY.event.send`. A status never contains a variable value,
a mailbox body or a credential.

## 7. IFY — how the runtime reaches a page

```
Injector (worker)                              page
  ├─ (document_start lane) registerContentScripts → ISOLATED world: bridge/Relay.js, before any page script
  │                                              └─ chrome.runtime.connect → one Port per document
  ├─ chrome.scripting.executeScript( facade ) ─▶ MAIN world: window.IFY = Proxy{…}
  ├─ chrome.scripting.executeScript( script ) ─▶ MAIN world: a script awaiting IFY.…
  └─ Port message ◀─────────────────────────────  { kind: 'request', id, use, payload, executionId, token }

  NO chrome.debugger, NO Runtime.addBinding, NO Runtime.evaluate.
```

* **The relay is already there at `document_start` when the payload's origins are known.** When a session
  starts, the injector registers `bridge/Relay.js` as a dynamic content script
  (`chrome.scripting.registerContentScripts`, `runAt: 'document_start'`, `allFrames: true`,
  `world: 'ISOLATED'`) for the origins the accepted manifest's `pages[].match` strings name. Every document
  on those origins therefore has a relay before its own `<head>` scripts run, and the worker injects the
  facade and the scripts while the document is still parsing. The registration is removed on a stop, on a
  revoke, and before a new package's origins replace it. If the API is unavailable (or a match string cannot
  be expressed as a pattern), the observer lane below does the same job one signal later.

* `window.IFY` is a **forwarding shell** installed by `chrome.scripting`. It holds no session, no variable, no
  mailbox and no debugger privilege — it can only post a message and settle one promise per request id.
* Every decision (correlation, the attach lifecycle, subscription ownership, cleanup) happens in the worker
  in `runtime/IFY.js`.
* The request's identity comes from **Chrome**, not from the page: `port.sender` carries the tab, the frame
  and the DOCUMENT id, and the facade's `token` names the exact script. A page cannot borrow another
  document's runtime by guessing ids, and a document that navigated away cannot speak at all — its Port is
  gone.
* **A back/forward-cache restore is not a navigation.** Chrome freezes the document and closes its Port,
  setting `runtime.lastError` on the page that owned it. The relay CONSUMES that error, treats `pagehide`
  with `persisted: true` as a suspension, and reopens the Port on the matching `pageshow`; the worker
  re-binds the same document id. Without that, the restored page would raise an unchecked `lastError` and
  never speak again.
* Chrome **awaits the promise** an injected function returns (measured in this project's probe), so the
  script's own `await`s complete before the injector reports, and its return value is kept as the result. A
  script that throws returns a verdict (`{ ok: false, code, message }`), never a silent `undefined`.
* Another debugger on the tab cannot affect this path: injection does not use the debugger at all. Only
  `IFY.cdp` can fail, with `cdp_attach_failed`.

## 8. The IFY API a payload script writes against

Everything below is what a script sees. All calls are `await`-able, and every refusal is an `Error` with a
stable `.code` and `.ok === false`.

### 8.1 Context

```js
const context = IFY.context();
// { extensionId, sessionId, executionId, payloadId, payloadVersion,
//   pageId, tabId, frameId, script, url }
```

`script` is the logical name the manifest assigned (also exposed as `window.__ifyScript`), `url` is the page's
own `location.href`, and the rest is the execution the worker registered for this document. The page cannot
change any of it — the values were fixed before the script ran.

### 8.2 Variables — resolved by the local server

```js
const email    = await IFY.variables.get('email');          // → schema.variables.account.email
const password = await IFY['schema.variables.account.password'].get();
const nested   = await IFY.account.email.get();             // the same declaration, as a path
const many     = await IFY.get('visa.location');            // short form of variables.get

IFY.variables.has('email');       // is it declared by the active manifest?
IFY.variables.list();             // every declared path (diagnostics)
```

* a short name is resolved against the manifest's own `schema.variables` tree; when the suffix is ambiguous the
  full path is sent and the server decides;
* the extension forwards `{ use: 'variables.get', input: { path } }` and returns `value` from the answer. It
  holds no variable data of its own, and it never caches a value;
* an undeclared or unavailable variable is refused by the **server's** code (`undeclared_variable`,
  `data_missing`, `profile_required`, …), carried through unchanged.

#### File variables

A manifest declaration `{ "type": "file" }` (optionally with `fileType`/`mediaType`, default `image`, and
`accept`) resolves to the same reference shape the local server returns, including the absolute `path` of
the bytes it stored under `data/media/files/<profile-id>/`. A file is not text, so it cannot be typed into
an input. Give the reference to the upload operation instead:

```js
const photo = await IFY.variables.get('documents.photo'); // { kind, name, mime, fileType, size, path, … }
await IFY.dom.upload('input[type=file]', photo);

// Equivalent, so an existing form helper can be reused:
await IFY.dom.fill('input[type=file]', photo);
```

`IFY.dom.upload` is performed by the worker through CDP `DOM.setFileInputFiles`, after finding the input
with `Runtime.evaluate`; the page never receives debugger privilege and never fabricates a `File`. A
missing input, a non-file reference, or a browser refusal rejects with the normal `IFY` error code. The
local server reports a deleted file as `data_missing` before the payload ever sees a path.

### 8.3 Mailbox — the session profile's account

```js
const inbox = await IFY.mailbox.get({ folder: 'inbox' });
const page  = await IFY.mailbox.get({ folder: 'inbox', limit: 25, pageToken: null });
const some  = await IFY.mailbox.get('from:appointments@example.com subject:consent');

const same  = await IFY.mail.get('in:inbox is:unread');     // alias
```

`{ folder }` becomes the Gmail scope `in:<folder>`; `filter`/string forms are passed through. The answer's
`emails` array is what the promise resolves to — never the raw envelope. Read-only: there is no `send`.

### 8.4 Application events — the payload's own facts

```js
await IFY.event.send('booking.started', { page: location.href, slot: '09:00' });

await IFY.event.send({ type: 'booking.completed', name: IFY.event.name('booking.completed'), data: { ok: true } });
```

Two gates must both pass, and both are enforced before anything is sent:

1. the active manifest must **declare** the type — `schema.events[]` in the payload, whose `name` pattern also
   seeds the generated event name (`EVNT-…` when the declaration states no pattern);
2. the **session** must have agreed to that type — the agreement is composed by the local server from the
   manifest and travels in CONTROL `start`. A type the session did not agree to is `unauthorized`.

The event then goes `event.send` → local server → main server. The promise resolves to the main server's
record for the event (`event`, `payload`), so a payload can log or branch on it. Two calls send two events; a
*redelivery* of the same message id never executes twice.

#### Progress — the one event that stays local

```js
await IFY.event.send('progress', {
  status: 'Processing',
  audio: 'notification',
  message: 'Checking applicant information',
  current: 3,
  total: 7
});
```

`progress` is the ONE event type that travels as an EVENT **notification** instead of a correlated request.
The local server owns it: it associates the event with the session the execution belongs to, records each
step outcome on that session (and persists the record with the session row), and publishes
`session.progress` to the Sessions page, which renders the status, the steps and a progress bar the moment
the event arrives, and **plays the sound that event attached** — every report is a new event, so a payload
that reports three `success` steps is heard three times; only the frames the server republishes to announce
a stored change (a stop reopening a finished display, an explicit clear) are marked `silent` and stay quiet.
Starting or stopping a session never clears that display. The event never reaches the main server, so no
main-server event record exists for it.

**A step that has not finished is still worth reporting.** `status: "running"` (any word that is not one of
the three outcomes) is a *banner*: it updates the status and the message without recording a step or
attaching a sound, so a payload that announces a step when it STARTS keeps the card naming the work in
flight instead of showing nothing until the step ends. The shipped `STEPS` script does exactly that.

The payload's object is carried **unchanged** (the extension interprets neither a status nor a sound):

| field | type | meaning |
|---|---|---|
| `status` | string | the payload's own step outcome/status. `success`, `fail` and `skip` are the three STEP OUTCOMES; `stop`/`stopped` ends the run; any other words are shown as a banner |
| `message` | string | the step name (the payload's own), or a longer description |
| `audio` | string | optional logical sound: `notification`, `notice`, `error`, `warning`, `success` |
| `current` | number | optional completed units / the 1-based position of the reported step |
| `total` | number | optional total units / total steps |
| `steps` | array | optional explicit step list (`{ name, status }` with the three outcomes) |

Every field is optional; unknown extra properties are ignored, and a malformed number is dropped rather than
failing the event. A `stop`/`stopped` status marks every remaining uncompleted step `skip` and finishes the
display. The declaration and agreement gates still apply, so `progress` must be declared in
`schema.events[]` like any other type. The promise resolves to `{ ok: true, notified: true }` once the
notification is written to the socket; the server's `event/result` acknowledgement is correlated with the
notification id and needs no one to wait for it.

### 8.5 DOM — performed by the worker through CDP

```js
const rows   = await IFY.dom.query('.result');        // [{ index, tag, id, class, name, type, text, visible }]
const title  = await IFY.dom.text('#title');          // the first match's text, or null
await IFY.dom.fill('#email', email);                  // sets value + fires input/change
await IFY.dom.click('#submit');                       // element.click() in the document
await IFY.dom.wait('#confirmation', 5000);            // { ok, selector, appeared } or a rejection
```

Each call is one DOM operation **in this document**, performed by the page itself with `document`. It never
travels to the worker, needs no debugger, and cannot touch another document: after a navigation the object it
belongs to is gone with the document, and a late call on an ended execution is refused `execution_stale`
instead of acting on the next document with the previous page's identifiers.

They need no manifest capability — a payload already runs in that document, so a DOM query is not a privilege
escalation. A *trusted* input event goes through `IFY.cdp` instead (which needs none either): see below.

### 8.6 Browser — Chrome-level operations

```js
await IFY.browser.url();                            // location.href of this document
await IFY.browser.navigate('https://example.com/x'); // CDP Page.navigate on this execution's tab
await IFY.browser.reload();                         // CDP Page.reload ({ ignoreCache: true } to bypass the cache)
const opened = await IFY.browser.open('https://example.com/new');  // → { ok, tabId, url, opened: true }
```

`open` creates a **background** tab through `chrome.tabs` — CDP cannot create a target — and returns Chrome's
own tab id. A new tab runs the payload only if the manifest matches its url *and* the session owns it; the
extension decides that, not the caller.

Only absolute `http(s)` urls are accepted (`invalid_request` otherwise). Navigation destroys the execution that
asked for it, so treat `navigate`/`reload` as the last call of a script.

### 8.7 CDP — the raw `chrome.debugger` interface

`IFY.cdp` is a thin, correlated wrapper around `chrome.debugger`. **There is no method allowlist and no
manifest capability**: any method Chrome accepts is sent, and any event the attached target emits can be
subscribed to.

```js
const cookies = await IFY.cdp.command('Network.getAllCookies');
const body    = await IFY.cdp.command('Network.getResponseBody', { requestId: '1234.5' });

await IFY.cdp.command('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
const paused = await IFY.cdp.on('Fetch.requestPaused', async (params) => {
  await IFY.cdp.command('Fetch.continueRequest', { requestId: params.requestId });
});

await IFY.cdp.command('Debugger.enable');
await IFY.cdp.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 120, button: 'left', clickCount: 1 });
await IFY.cdp.enabled('Network');                     // { ok, domain, enabled } for this target
await paused.off();                                    // ends exactly this subscription
```

* **`IFY.cdp` only.** The earlier `IFY.CDP` spelling has been removed; `IFY.CDP` is `undefined`. The interface
  is `IFY.cdp.command` / `IFY.cdp.on` / `IFY.cdp.enabled`.
* **Passthrough.** `IFY.cdp.command(method, params)` is `chrome.debugger.sendCommand` with correlation and a
  timeout. Chrome is the authority: an unknown or unsupported method is answered by Chrome
  (`cdp_command_failed` with its message), not filtered here. Only the NAME SHAPE (`Domain.method`) is checked,
  so a typo is `invalid_request` before anything is sent.
* **Subscriptions are `Domain.event` names**, any domain. The handler receives `(params, method)`. A name that
  is not `Domain.event` is `invalid_request`.
* **Enabled on first use — where this runtime can own the domain.** The domains it knows how to acquire and
  disable with reference counts are `Runtime`, `Page`, `DOM`, `Network`, `Log`. Any other domain (`Fetch`,
  `Debugger`, `Storage`, `Network` bodies, …) is **yours to enable**: call `<Domain>.enable` before you depend
  on its events. Subscribing does not pretend to own it, and ending the subscription does not disable it.
* **Attached on first use.** The first command or subscription of an execution attaches `chrome.debugger` to
  its tab and keeps the session for that execution, so node ids / object ids / execution contexts stay valid.
  A payload that never touches `IFY.cdp` ends its injection fully detached. The extension detaches when the
  script is done with CDP or the execution ends.
* **Reference-counted per target.** Two executions may hold the same domain; `off()` removes only the
  caller's listener, and an owned domain is disabled only when the last owner releases it. Two executions
  may also share one attach. Detaching a tab clears every listener and every pending command of that target.
* **Bounded.** Every command settles within 90 s (`cdp_command_failed`); an external detach is `cdp_detached`
  and the next call re-attaches once.

### 8.8 Proxy — a profile operation

```js
// manifest:  "schema": { "capabilities": ["proxy"] }
const applied = await IFY.proxy.set({ mode: 'fixed_servers', rules: { singleProxy: {
  scheme: 'http', host: '10.0.0.5', port: 8080 } } });
await IFY.proxy.clear();
const rotated = await IFY.proxy.rotate({ reason: 'blocked' });   // asks the LOCAL SERVER which proxy is next
```

`rotate()` is an EVENT request (`proxy.rotate`): the local server decides the next proxy, the extension applies
what it answers. When this instance has no command lane for the legacy proxy pool, the server's own refusal
(`extension_offline`) is returned as it is — never reworded into a success.

### 8.9 Lifecycle, concurrency and what a late call gets

The manifest's `script[]` runs **in order**, one execution per script, all sharing the session's run id:

```
document matched  ─▶ execution #1 (script "diagnose") ─▶ returns
                  ─▶ execution #2 (script "submit")   ─▶ returns
                     first failure stops the rest, and the status names the script
```

* An execution lives as long as **its document**. When the script returns it stays registered, so a request
  that arrives afterwards (a timer, a promise chain, a second call) is served — that is what makes sequential
  `await IFY.…` calls safe.
* An execution ends when: the document is replaced by a navigation, `stop` for its session, the tab closes, or
  its script throws. Nothing about the DEBUGGER ends an execution, and ending an execution only releases the
  CDP ownership that execution held.
* After that, every IFY call on that execution rejects with `execution_stale` — delivered over the same page
  bridge, so the payload sees the code instead of waiting out a timeout — and its unanswered requests reject
  with `execution_ended`. `window.IFY` stays defined (removing a `window` property could break a page that
  captured it) but the privilege behind it is gone.
* `IFY.context().executionId` is the **session's** run id (the value the local server minted). Subscriptions
  and CDP ownership are keyed to a per-script execution id inside the worker, which is why two scripts in one
  document cannot release each other's subscriptions even though they see the same run id.
* Two documents never see each other's data: the request is attributed to the DOCUMENT its Port belongs to
  (`port.sender`), and an answer is delivered to the request id that asked.

## 9. What each `IFY` call actually sends

| page call | what the worker does | what crosses the socket |
|---|---|---|
| `IFY.context()` | reads the execution record | nothing |
| `IFY.variables.get(path)` | normalises the path, then asks | `event:request` `use: variables.get` |
| `IFY.mailbox.get({folder})` | builds the Gmail filter | `event:request` `use: mailbox.get` |
| `IFY.event.send(type, data)` | declaration + agreement gate, then asks | `event:request` `use: event.send` |
| `IFY.event.send('progress', data)` | declaration + agreement gate, then **notifies** (the local server owns it) | `event:notify` `type=progress` (+ correlated ack) |
| `IFY.proxy.rotate()` | asks which proxy is next, then applies it | `event:request` `use: proxy.rotate` |
| `IFY.proxy.set/clear` | applies it locally | nothing |
| `IFY.dom.*` | a DOM operation in this document, performed in the page; `dom.upload`/`dom.fill` with a file reference finds the input and sets its files through CDP | nothing for ordinary DOM; `dom.upload` stays worker-local |
| `IFY.browser.url` | read from the page | nothing |
| `IFY.browser.navigate/reload` | one CDP consumer, `Page.navigate` / `Page.reload`, released | nothing |
| `IFY.browser.open` | `chrome.tabs.create` | nothing |
| `IFY.cdp.command` | pass-through to `chrome.debugger.sendCommand` (+ domain acquire where the runtime owns the domain; attaches on first use) | nothing |
| `IFY.cdp.on` | pass-through subscription, listener owned by this execution | nothing |
| `IFY.cdp.enabled` | asks the Domains registry | nothing |

Only four uses ever leave the browser. Everything else is decided and performed inside the extension or in the
page — that is what keeps debugger privilege out of a page.

## 10. What the manifest must declare

The manifest is the whole authority for matching, scripts, variables and events. A complete, valid one:

```json
{
  "id": "blsify",
  "version": "1.5.0",
  "engine": "1.0.0",
  "schema": {
    "variables": {
      "account": {
        "email":    { "type": "string", "required": true },
        "password": { "type": "string", "required": true }
      }
    },
    "events": [ { "type": "health", "data": {} } ]
  },
  "pages": [
    {
      "id": "BLS-MAR",
      "target": "https://morocco.blsinternational.com",
      "match": ["blsinternational.com"],
      "script": ["diagnose", "submit"]
    }
  ]
}
```

| field | rule |
|---|---|
| top-level keys | `id`, `version`, `engine`, `schema`, `pages` — **only** these; an unknown key is `payload_invalid` |
| `version` | any non-empty version label the local server delivered (`3.0.0`, `1.0.0-rc.1`, …); never ordered or compared — the local server decides which version is active |
| `pages[].id` | unique, non-empty |
| `pages[].match[]` | **any** entry is a non-empty **substring** of the url. No wildcard, no regular expression, no fallback. The **first** matching page in manifest order wins |
| `pages[].script[]` | ordered logical names, each present in the delivered `scripts` object |
| `pages[].target` | the url a run opens first (used by the server's `open`, never a matching rule) |
| `schema.variables` | the tree `IFY.variables.get` may read, and the source of short-name normalisation |
| `schema.events[].type` | an event type `IFY.event.send` may emit. An optional `name` supplies the generated-name pattern |
| `schema.capabilities` | `"proxy"` is the only ENFORCED entry (`IFY.proxy`). `"cdp"` / `"cdp.commands"` / `"cdp.events"` are accepted and reported for older manifests, but CDP needs **no** declaration. Absent means no proxy access. |

Matching is only the first gate. A document is injected when **all** of these hold:

1. the tab is **claimed** by a session (CONTROL `start`, or a tab the extension opened for one);
2. the document's url matches a page of the **accepted** manifest;
3. that document (`tab:frame:loaderId:url:page`) has not already been injected.

So an unclaimed tab, a non-matching url, and a second observer signal for the same document all produce
**nothing** — no script, no IFY, no event. A redirect is injected on the document it lands on; a SPA
`pushState` is matched again on the new url; a new tab or frame is matched on its own document; a reload is a
new document and is matched again.

> **Known limitation (measured, still open).** A *page-initiated* `location.reload()` of the same url can be
> claimed and never reported — two observer signals for one document, no `injection.*` status. The evidence and
> the proposed fix are in [`live-verification.md`](live-verification.md) §4. `IFY.browser.reload()` (CDP
> `Page.reload`) produces the same navigation and is verified green.

### When the document is reached — `document_start`

Two signals announce a document, and both end in the SAME decision (the three gates above):

| lane | what announces it | when |
|---|---|---|
| `document_start` | the registered relay connects its Port (`{ kind: 'ready', readyState, at }`) | before the page's own `<head>` scripts run |
| observer | `webNavigation.onCommitted`, history/fragment route changes, a tab already open at `start` | after the navigation committed |

The lane is registered from the ACCEPTED manifest when a session starts. Each `match` entry that is a host
becomes a host pattern and its wildcard (`blsinternational.com` →
`*://blsinternational.com/*`, `*://*.blsinternational.com/*`); an entry carrying a path keeps it
(`…/visa*`); an entry that cannot be expressed as a pattern (a bare path, or a host carrying a port) is left
to the observer. `runtime.started` (status and answer) says what the lane covers:

```json
{ "early": { "id": "ifyPageRelay", "matches": ["*://blsinternational.com/*", "*://*.blsinternational.com/*"], "reused": false } }
```

**How to verify it on a real page.** `injection.completed` carries the evidence:

```json
{ "state": "injection.completed",
  "details": { "transition": "committed", "readyState": "loading", "readyAt": 16,
               "early": { "lane": "userScripts", "at": 17.5, "readyState": "loading" },
               "scripts": ["BLSIFY", "STEPS"] } }
```

`early` is present only when the payload's own `document_start` code ran this document, and `early.at` is that
moment on the page's own clock. `readyAt` is the relay's arrival, kept on the bridge session. Nothing is
guessed: a lane that did not run reports nothing.

> **What `document_start` guarantees now.** MEASURED in Chrome 158 (`test/live/document-start.test.js`, 52
> checks, with a payload the extension had never seen): the payload's code runs **before the page's own first
> inline script** — the fixture's first script sets `window.__pageScriptStarted`, and the payload records that
> it was still `false` — at 8–18 ms, with `document.body === null` and `readyState: "loading"`. The relay
> arrives at the same moment and carries IFY; the worker's claim still decides whether requests are served.
>
> **What it needs.** The `userScripts` permission (declared in `manifest.json`) AND the operator's **Allow User
> Scripts** switch: `chrome://extensions` → the extension's **Details** → *Allow User Scripts*. Chrome 138+
> does not expose `chrome.userScripts` without it. Without the switch the extension reports
> `early.world.unavailable` in `runtime.started` and the RELAY lane serves the payload a few milliseconds
> later (measured 18–118 ms, still before `DOMContentLoaded`).
>
> **What it costs, stated.** A user-script registration is global to the profile, so while ONE session runs the
> payload's code is present in every tab on those origins, guarded synchronously by the page's own `match`
> strings. A tab no session owns never binds, so the payload's first `IFY` call there fails fast
> (`request_timeout` after 5 s) — but that tab's script does run its non-IFY code. With more than one session
> running the page-world lane is not armed at all (it carries exactly one session's identity) and the relay
> lane serves them.

## 11. One complete example

**Manifest** (`payloadId: demo`, `version: 1.0.0`) — matching `example.com/app`, two scripts, one variable,
one event, CDP events allowed:

```json
{
  "id": "demo", "version": "1.0.0", "engine": "1.0.0",
  "schema": {
    "variables": { "account": { "email": { "type": "string", "required": true } } },
    "events": [ { "type": "booking.started", "data": {} } ]
  },
  "pages": [ { "id": "APP", "target": "https://example.com/app",
               "match": ["example.com/app"], "script": ["open", "watch"] } ]
}
```

**Scripts** — delivered in the package as `{ "open": "…", "watch": "…" }`:

```js
// open
const context = IFY.context();                          // { executionId: 'RUN-…', pageId: 'APP', … }
const email   = await IFY.variables.get('email');        // ← the LOCAL SERVER's value
await IFY.dom.fill('#email', email);
await IFY.dom.click('#start');
await IFY.dom.wait('#form', 10000);
await IFY.event.send('booking.started', { page: location.pathname });
return { email };                                        // kept as this execution's value
```

```js
// watch — a CDP subscription owned by THIS script only
const sub = await IFY.cdp.on('Network.responseReceived', (params) => {
  if (params.response.status >= 500) console.log('upstream error', params.response.url);
});
```

**Driving it** (operator side):

```bash
curl -s -X POST http://127.0.0.1:4319/api/sessions \
  -H 'content-type: application/json' \
  -d '{"label":"demo","payloadId":"demo","extensionId":"EXT-H9Q3-VB5P-9DCT"}'

curl -s -X POST http://127.0.0.1:4319/api/extension/control \
  -H 'content-type: application/json' \
  -d '{"extensionId":"EXT-H9Q3-VB5P-9DCT","action":"start","sessionId":"SES-…"}'
```

**What happens, in order** — and what each step looks like on the wire:

| # | fact | evidence |
|---|---|---|
| 1 | socket accepted | EVENT `status: runtime.connected`; `GET /api/extensions` → `online: true, transport: "socket"` |
| 2 | payload stored | EVENT `status: payload.state` → `details.payload.state: "synchronized"`, `version: "1.0.0"` |
| 3 | session bound | EVENT `status: runtime.started` → `{ sessionId, executionId, observing: true, opened, injected }` |
| 4 | page opened by the extension | the `opened` array names the tab and url — the local server sent **no inject command** |
| 5 | manifest matched, scripts run | EVENT `status: injection.completed` → `{ pageId: "APP", scripts: ["open","watch"], mode: "cdp" }` |
| 6 | variable resolved | `event:request use=variables.get` → `event:result { value: "…" }` |
| 7 | application event forwarded | `event:request use=event.send` → `event:result { event, payload }`; the main server records it |
| 8 | CDP event delivered | `Network.responseReceived` reaches `watch` only, from this tab only |
| 9 | session stopped | EVENT `status: runtime.stopped`; executions ended, domains, listeners and the CDP session released |
| 10 | socket closed | EVENT `status: runtime.disconnected`; `GET /api/extensions` → `online: false` |

## 12. Errors, timeouts, and a short troubleshooting table

Every refusal is an `Error` with a stable `.code` (`.ok === false`). The extension's own codes are joined by the
local server's, unchanged.

| code | raised when |
|---|---|
| `unsupported_capability` | `IFY.proxy` used without the manifest's `proxy` declaration |
| `invalid_request` | a missing selector, a non-`http(s)` url, a bad mailbox filter |
| `undeclared_event_type` | `IFY.event.send` for a type the manifest does not declare |
| `unauthorized` | the **session** did not agree to that event type |
| `execution_stale` / `execution_ended` | the document navigated, the session stopped, the tab closed |
| `request_timeout` | the local server did not answer in time |
| `bridge_unavailable` | the page has no live IFY bridge (its relay never connected, or the session stopped) |
| `cdp_permission_denied` | Chrome refused the debugger for this target (a `chrome://` page, or the permission) |
| `cdp_attach_failed` | the debugger could not attach (another debugger owns the tab, or the target is not attachable) |
| `cdp_detached` | the session ended under a command (an external detach); the next `IFY.cdp` call re-attaches |
| `cdp_target_closed` | the tab or target is gone |
| `cdp_command_failed` | the command itself failed, or did not answer in time |
| `frame_unavailable` | the frame is not part of the tab, or Chrome would not inject into it |
| `script_failed` | the script threw; the status names which one and stops the rest |
| `duplicate_ignored` | the same message id, or the same document, was already handled |
| `profile_required`, `data_missing`, `undeclared_variable`, `extension_offline`, `command_uncertain`, … | the **local server's** own codes, passed through |

| wait | limit |
|---|---|
| handshake (`hello` → `ready`) | 15 s in the extension, 10 s on the server (`4401`) |
| a CONTROL result | 30 s (`command_uncertain` after that) |
| a payload synchronization result | 15 s |
| an IFY request from the page | 60 s |
| `IFY.cdp.command`, `IFY.proxy.rotate` | 90 s |
| `IFY.browser.open` / `navigate` | 60 s |
| `IFY.dom.wait` | the timeout you pass (default 15 s) + 5 s |

| symptom | likely cause | check |
|---|---|---|
| the panel says OFFLINE while Chrome runs the extension | the socket never authenticated (wrong `serverUrl`, refused id) | `GET /api/extension/runtime`; the options page log |
| the payload runs but `IFY` is `undefined` | the facade could not be installed in that frame | `injection.completed`/`injection.failed` carries the reason; the page may refuse a global |
| nothing is injected on a matching page | the tab is not claimed by a session | `runtime.started` → `tabs`; `GET /api/sessions` |
| `profile_required` on a variable read | the session has no local profile bound | bind the profile on the session, then CONTROL `config` |
| `unauthorized` on an event | the type is missing from the session agreement | the active manifest's `schema.events` |
| `execution_stale` mid-flow | the page navigated under the script | treat navigation as terminal; re-run on the new document |
| `unsupported_command` never appears | CDP has no allowlist any more | a real method is passed through; Chrome's own refusal is `cdp_command_failed` |
| `cdp_attach_failed` on a real page | another debugger owns the tab | close DevTools; the payload itself keeps working |
| an iframe never runs the payload | the frame is cross-origin, or Chrome would not inject into it | `frame_unavailable` is reported, never guessed |

### Do / don't, in one screen

* **Do** read secrets with `IFY.variables.get` — never embed them in a payload.
* **Do** return a small serialisable value; it becomes the execution's recorded result.
* **Do** `off()` a CDP subscription you no longer need; the domain follows the last owner.
* **Do** treat `navigate`/`reload` as the last call of a script.
* **Do** treat DOM work (`IFY.dom.*`) as ordinary page work: it needs no debugger, no capability and no
  round trip.
* **Don't** ask for a variable the manifest does not declare, or an event type the session did not agree to.
* **Don't** assume `dom.click()` is a trusted gesture — use `IFY.cdp.command('Input.dispatchMouseEvent', …)`.
* **Don't** subscribe to CDP events "just in case": a live subscription is what keeps the debugger attached to
  the tab, and a payload that asks for nothing detaches when its script is done.
* **Don't** expect a non-matching page to run anything, and don't expect the local server to send an inject
  command — it never will.

## Where to look in the code

| you want | file |
|---|---|
| the wire contract | `extension/core/Protocol.js`, `extension/docs/protocol.md` |
| acknowledgement, results, idempotency | `extension/transport/Router.js` |
| the lifecycle and the three endpoints | `extension/core/Runtime.js` |
| the IFY runtime (all decisions) | `extension/runtime/IFY.js` |
| the page-world facade (native DOM + bridge transport) | `extension/runtime/Facade.js` |
| the page ↔ worker lane (relay, Ports, documents) | `extension/bridge/Relay.js`, `extension/bridge/Bridge.js`, `extension/bridge/Frame.js` |
| EVENT notify / status / request | `extension/events/Dispatcher.js` |
| matching and injection ownership | `extension/payload/Manifest.js`, `extension/inject/Injector.js` |
| the CDP lifecycle: consumers, attach/detach, commands, subscriptions | `extension/cdp/Engine.js`, `extension/cdp/Targets.js`, `extension/cdp/Domains.js` |
| the local side of the socket | `local/src/extension/socket.js` |
| presence and the panel's data | `local/src/extension/registry.js`, `local/src/app.js` |
