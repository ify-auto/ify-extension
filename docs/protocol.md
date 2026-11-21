# The socket protocol — CONTROL, PAYLOAD, EVENT

One authenticated WebSocket per extension instance:

```
GET /api/extension/socket        (HTTP upgrade on the local server's own listener)
```

Exactly three logical endpoints travel on it. There is no STATUS, VARIABLE, MAILBOX, CDP or INJECT
endpoint: status is an EVENT, variables and mailbox are EVENT requests, and injection is not a message at
all — it is the extension's own decision.

```
local server ──CONTROL────▶ extension        ack + result
local server ──PAYLOAD────▶ extension        ack + result
local server ◀──EVENT────── extension        notify / status / request (+ correlated reply)
```

## The envelope

```json
{
  "v": 1,
  "endpoint": "control | payload | event",
  "action": "start | package | request | …",
  "id": "CMD-… | REQ-… | STA-… | NTF-…",
  "replyTo": "the id this message answers, or null",
  "ok": "null = acknowledgement · true/false = result",
  "data": {},
  "error": "stable lowercase code, or null",
  "message": "human sentence, or null",
  "at": "ISO-8601"
}
```

Rules:

* an **acknowledgement** (`ok: null`) says a message was received. It settles nothing;
* only a **result** (`ok: true|false`) settles a message;
* an id is executed **at most once**; a repeat is acknowledged and answered from the recorded result;
* a malformed or unknown message is answered (when it names an id) and never ignored;
* identifiers this server mints keep their existing shapes: `CMD-…` for a CONTROL command, `CONN-…` for a
  connection. The extension's EVENT requests use `REQ-…`, its statuses `STA-…`, its notifications `NTF-…`.

## CONTROL — local server → extension

| action | data | meaning |
|---|---|---|
| `hello` | `{ extensionId, profile, label, version, executing }` | the FIRST message on a socket. Answered with `ready` or `refused`. |
| `ready` | `{ extensionId, connectionId, created, replaced, heartbeatMs, profileRequired, sessions }` | the server's answer to `hello`. |
| `refused` | — | this server will not serve that instance; the socket closes. |
| `start` | `{ sessionId, executionId, variables, agreement, targets, url, pageId, tabId?, tabs? }` | bind a session and begin observing. The extension adopts the context; it never invents one. |
| `stop` | `{ sessionId? }` | end one session, or every session. |
| `config` | `{ sessionId?, executionId?, variables?, agreement?, tabs? }` | a session changed while it runs. |
| `open` | `{ sessionId, url, pageId? }` | open one url this server named, then let the manifest decide. |
| `navigate` | same as `open` | an alias kept for a caller that speaks `navigate`. |
| `proxy` | `{ proxy \| null }` | apply or clear this Chrome profile's proxy. |
| `sync` | `{}` | "what do you hold?" — the extension answers, and the server re-delivers if it is behind. |
| `ping` | `{}` | liveness; answered immediately. |

`start`, `stop`, `config`, `open`, `navigate`, `proxy` and `sync` are acknowledged, then settled.

**CONTROL never carries a page-injection command.** The closest it comes is `open`: a url to open, for a
session. Which scripts run, in which frame, and when, are the extension's decision against the manifest.

## PAYLOAD — local server → extension

| action | data |
|---|---|
| `package` | `{ payloadId, version, manifest, scripts, hashes, signature }` |
| `update` | the same shape (an update is a new package) |
| `revoke` | `{ payloadId?, version? }` — withdraw only the version named |

The extension verifies every script hash (SHA-256 of the delivered text) and the manifest's relationship to
the scripts before it stores anything. The VERSION is not a refusal: whatever the local server delivers —
newer, the same, or an older one after a rollback — replaces the stored package, and the answer names the
version it replaced as `previous`. A refusal leaves the previous package intact, and the result carries the
code (`payload_invalid`, `payload_mismatch`).

`signature` is the server's provenance metadata. The extension cannot verify Ed25519 without the trusted
keys, so it reports `hashed: true` and `signature: true` — integrity, not a claim of authorship.

## EVENT — extension → local server

| action | data | answer |
|---|---|---|
| `notify` | `{ type, … }` | an acknowledgement (one-way) |
| `status` | `{ state, details }` | an acknowledgement; the server stores it |
| `request` | `{ use, input, context }` | a correlated `result` on the same endpoint |
| `query` (server → extension) | `{}` | the extension's full non-secret status snapshot |

A `notify` is one-way, but it is still acknowledged: the server answers `event/result` with `replyTo` set to
the notification id. Most types are relayed to the main server. **`progress` is the exception**:
`IFY.event.send('progress', { … })` sends a notification whose `type` is `progress` (an `EVNT-…` name, the
session/execution/url/pageId context, and the payload's object under `data`), and the LOCAL server terminates
it — association, storage and the Sessions-page update all happen there. It is never forwarded, and no
main-server event record is created.

`context` is `{ extensionId, sessionId, executionId, payloadId, payloadVersion, pageId, tabId, frameId,
documentId, url, script }`, composed by the extension from its OWN execution record — never from anything
the page wrote except the correlation id.


### The uses a request may name

| use | resolved by | answer |
|---|---|---|
| `variables.get` | `gateway.dataRead` | `{ ok: true, path, value, source }` — **the value is the answer** |
| `mailbox.get` | `gateway.mailGet` | `{ ok: true, emails, … }` |
| `event.send` | `gateway.event` → the main server | `{ ok: true, event, payload }` |
| `proxy.rotate` | `gateway.rotateProxy` | the rotation outcome (`extension_offline` when this instance has no command lane, reported as it is) |
| `navigation.report` | `gateway.pageNavigation` | an ACCEPTANCE, not a run result |
| `sessions.get` | `gateway.sessionsOf` | the sessions bound to this instance |
| `extension.status` | the socket registry | the last status this instance reported |

## Status states

`runtime.connecting`, `runtime.authenticating`, `runtime.connected`, `runtime.refused`,
`runtime.disconnected`, `runtime.started`, `runtime.stopped`, `runtime.configured`,
`payload.state`, `payload.synchronized`, `payload.refused`, `payload.revoked`, `payload.unavailable`,
`injection.completed`, `injection.failed`, `injection.skipped`, `proxy.state`.

A state is a fact about the instance, not an application event. Application events (`booking.started`,
`payload.error`, …) are the payload's own, sent through `IFY.event.send`.

## The HTTP surface that drives CONTROL

| route | body | purpose |
|---|---|---|
| `GET /api/extension/socket` | — | the upgrade (loopback Host, `chrome-extension://` or no Origin) |
| `POST /api/extension/control` | `{ extensionId, action, sessionId?, data? }` | send a CONTROL message and return its result |
| `GET /api/extension/runtime` | `?extension=EXT-…` | the live sockets, or one instance's status history |

The existing HTTP+SSE routes (`/api/extension/stream`, `/ack`, `/result`, `/event`, `/data`, `/mail`,
`/proxy/rotate`, `/navigation`, `/sessions`) are retained for compatibility; the `/extension/` runtime
does not use them.

## Error codes (stable, lowercase)

`invalid_message`, `invalid_version`, `unknown_endpoint`, `unknown_action`, `not_connected`,
`not_authenticated`, `registration_refused`, `payload_missing`, `payload_invalid`, `payload_mismatch`,
`payload_superseded`, `script_missing`, `page_not_found`, `session_unknown`, `execution_unknown`,
`execution_stale`, `execution_ended`, `unauthorized`, `unsupported_command`, `unsupported_capability`,
`undeclared_variable`, `undeclared_event_type`, `invalid_event_data`, `invalid_request`, `request_timeout`,
`debugger_unavailable`, `debugger_busy`, `target_gone`, `frame_unavailable`, `context_unavailable`,
`injection_failed`, `script_failed`, `bridge_unavailable`, `runtime_stopped`, `duplicate_ignored`.

Plus every code the local server already returns (`profile_required`, `data_missing`, `command_in_flight`,
`extension_offline`, `command_uncertain`, …) — carried through unchanged.

