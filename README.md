# ify-extension

The IFY runtime for Chrome. It works inside the browser you already use: the pages a session opens are
driven by the payload your IFY account delivers, in that browser, with that Chrome profile.

It does not start a browser and it does nothing on its own — it needs the
[IFY local server](https://github.com/ify-auto/ify-local) running on the same machine.

| | |
|---|---|
| **Requirements** | Chrome 116+ · the IFY local server running |
| **Install** | `chrome://extensions` → **Developer mode** → **Load unpacked** → this folder |
| **Configure** | **Options** → **Address** `http://127.0.0.1:4319` |

## Requirements

- **Chrome 116 or newer** (or a Chromium build of that version).
- The [IFY local server](https://github.com/ify-auto/ify-local) installed, running, and signed in.
- Nothing else: there is no build step and no `npm install` — the folder you download *is* the extension.

## Install

1. Download this repository (**Code → Download ZIP**) and unzip it to a permanent folder. Chrome loads the
   extension from that folder, so do not delete or move it afterwards.
2. Open `chrome://extensions`, switch on **Developer mode**, click **Load unpacked**, and choose the folder
   (the one containing `manifest.json`).
3. Open its **Options** — `chrome://extensions` → **Details** → **Extension options** — and fill in:

   | field | what it is |
   |---|---|
   | **Address** | your local server, `http://127.0.0.1:4319` unless you changed `LOCAL_PORT` |
   | **Label for this Chrome profile** | any name you recognise, e.g. `Profile 1` |

   Then **Save and reconnect**.

4. **Allow user scripts — once per Chrome profile.** `chrome://extensions` → the extension's **Details** →
   switch on **Allow User Scripts**. This is what lets the extension run the payload's own code at
   `document_start`, before any page script. Without it the payload still runs, a few milliseconds later (as
   the page starts parsing), and **Options → State** shows `early.world.unavailable` for this lane.

4. Start the local server. The extension connects to it; **State** shows the identity it was given
   (`EXT-…`) and the connection, and the local panel lists the instance on **Sessions → Extensions**.

Every Chrome **profile** is its own instance: load the extension once per profile you want to use, and each
one gets its own identity and its own list card. Profiles never share one.

## Use it

1. Open the local panel (<http://127.0.0.1:4319>) and sign in with your BLS access key.
2. **Sessions** → **New session** → choose the profile and **this** instance → **Start**.
3. The session opens its pages in this browser and the payload does the work. Leave Chrome open; you can
   keep using other tabs.
4. **Stop** on the session card when the run is over — the tabs the session opened are closed, and your
   own tabs are never touched.

The **Options** page is also the health check: **State** is the identity and the connection, and **Recent
log** is the last messages. From there you can **Request payload** again, **Reconnect**, **Disconnect**, or
**Forget identity** (which makes this profile a new instance on the next connect).

From the panel's **Sessions → Extensions** tab you can **Sync** (re-send the payload), **Open…** (open a URL
in this browser) and **Clear proxy**.

## What it keeps

Only what it needs, in this Chrome profile's own storage: the identity, the local server address, the label,
and the payload it was given. Your account, your variables and your mailbox stay in the local server — this
extension never holds them, and it does not talk to the IFY main server at all.

## Update

Download the new ZIP, copy its contents over the same folder, then click **Reload** on the extension's card
in `chrome://extensions`. The identity and the settings survive (they live in the browser profile, not in
the folder). If Chrome disables the extension because the folder moved, **Load unpacked** again from the new
path.

## Remove

`chrome://extensions` → **Remove**. That deletes this profile's stored identity too.

## Troubleshooting

| what you see | what to do |
|---|---|
| it is not listed on **Sessions → Extensions** | is the local server running? does **Options → Address** match it exactly (same port)? click **Save and reconnect** |
| **State** says it is disconnected | the local server stopped or moved to another port: fix the address, or start the server — it reconnects by itself |
| a session starts but nothing happens | the session's profile needs its payload downloaded in the panel (**Payload**), and its variables filled in (**Profiles**); the session card names the reason |
| Chrome shows *“started debugging this browser”* | a payload is using the browser's debugging interface (a real file upload, a page the payload navigates). It is released as soon as the payload is done with it |
| it stopped working after you moved the folder | Chrome loads the extension from a path: **Load unpacked** again from the new location |
