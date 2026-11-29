/**
 * THE INJECTOR — where the extension decides when and where payload scripts run.
 *
 * THE DECISION BELONGS HERE. The local server sends no injection command for a navigation: this class
 * observes a document, matches its url against the delivered manifest, resolves the scripts the manifest
 * assigns, and runs them in order. The local server keeps everything else (variables, mailbox, events,
 * sessions) and never learns a page was injected until the extension reports it.
 *
 * THE LIFECYCLE, ONCE PER DOCUMENT — AND WITH NO DEBUGGER ANYWHERE:
 *
 *   0. the payload's origins get a `document_start` relay   (`inject/Early.js`, one registered script)
 *   1. the tab must be CLAIMED by a started session        (no session's tab, no payload code)
 *   2. the url must match a manifest page                  (a non-matching page runs nothing)
 *   3. the RELAY is there, or is injected with `chrome.scripting` (ISOLATED, one Port per document)
 *   4. the relay's Port names the document                 (tab, frame and document id come from Chrome)
 *   5. ownership claims `tab:frame:document:url:page`      (one injection per document, never two)
 *   6. executions of a document that was replaced end      (a navigation ends ITS document, not the tab)
 *   7. the FACADE is installed in the page's MAIN world    (`chrome.scripting`, no `Runtime.evaluate`)
 *   8. each script runs in the manifest's order            (the first failure stops the rest)
 *
 * TWO WAYS A DOCUMENT IS ANNOUNCED, ONE DECISION. The `document_start` relay reports itself the moment it
 * exists — before the page's own `<head>` scripts — and the observer reports the navigation Chrome
 * committed. Both end in the same `run`/`execute`, so the ownership claim above is what makes the second
 * report a duplicate. The relay being first means the payload starts while the document is still parsing;
 * the observer stays the lane for SPA route changes, for an already-open tab, and for a match string no
 * content-script pattern can express.
 *
 * NO DEBUGGER IS ATTACHED, LEASED OR DETACHED BY ANY STEP ABOVE. The only thing that can attach one is
 * `IFY.cdp` (through `runtime/IFY.js` and `cdp/Engine.js`), one operation at a time.
 *
 * THE EXECUTION OUTLIVES ITS SCRIPT. A payload's run stays registered while its DOCUMENT is alive, so a
 * second request from the same document is not `execution_stale` — that refusal is reserved for a document
 * that really is gone (a navigation, a closed tab, an ended session).
 */

import { isPlain, isText } from '../core/Errors.js';
import { ERRORS, KINDS, RESOLVE } from '../core/Protocol.js';
import { Execution } from '../runtime/Execution.js';
import { IFY } from '../runtime/IFY.js';
import * as Facade from '../runtime/Facade.js';
import { Early, WORLD_PREFIX, matchPatterns } from './Early.js';
import { Ownership } from './Ownership.js';

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** How long one payload script may take before its run is reported as failed. */
const SCRIPT_TIMEOUT_MS = 120000;

/**
 * HOW LONG AN INJECTION WAITS FOR A SCRIPT TO SETTLE BEFORE IT ANSWERS `started`.
 *
 * A payload's run is its own work: it may log in, wait for a consent mail and watch a calendar for
 * minutes. CONTROL `start` must answer when the document is INJECTED and the scripts have BEGUN, not when
 * the run ends — otherwise the local server gives up at its own 30 s budget and reports
 * `command_uncertain` ("the extension did not answer in time") while the payload is working normally.
 *
 * A script that throws at once still refuses the injection, because it settles inside this grace.
 */
const SCRIPT_START_GRACE_MS = 2000;

/**
 * Resolves with the promise's value, or `null` when it is still running after `ms`.
 *
 * The timer is always cleared, so a settled script leaves no wake-up behind.
 */
function within(promise, ms) {
  let timer = null;
  const late = new Promise((resolve) => {
    // NOT unref'd: this deadline is what PRODUCES the answer, so the process must stay alive for it. It is
    // short and always cleared, so it never becomes a stray wake-up.
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * THE PAGE CODE REGISTERED AT `document_start` — one page of one payload.
 *
 * It is a CLASSIC script (`chrome.userScripts` runs `js: [{ code }]` as one), so everything it needs is
 * inlined: the page's match strings as a synchronous guard, the facade bootstrap, the runner, and each
 * script's source in manifest order. It records what it did on `window.__ifyEarly`, which is what the worker
 * reads to adopt the document instead of running the scripts a second time.
 *
 * NOTHING HERE NAMES A PAYLOAD: every value is the delivered manifest's or the session's.
 */
function pageCode({ pageId, match, config, jobs }) {
  const AT = '(function () { try { return Math.round(performance.now() * 1000) / 1000; } catch (error) { return null; } })()';
  return [
    '(async function () {',
    `  var MATCH = ${JSON.stringify(match)};`,
    "  var here = String(location.href || '');",
    '  var hit = false;',
    '  for (var index = 0; index < MATCH.length; index += 1) {',
    '    if (MATCH[index] && here.indexOf(MATCH[index]) >= 0) { hit = true; break; }',
    '  }',
    '  if (!hit) return;',
    '  if (window.__ifyEarly && window.__ifyEarly.pageId) return;',
    `  window.__ifyEarly = { marker: 'ifyPageScript', pageId: ${JSON.stringify(pageId)}, at: ${AT},` +
      ' readyState: document.readyState, scripts: [], done: false, error: null };',
    '  try {',
    `    (${Facade.bootstrap.toString()})(${JSON.stringify(config)});`,
    '  } catch (error) {',
    '    window.__ifyEarly.error = String((error && error.message) || error);',
    '    window.__ifyEarly.done = true;',
    '    return;',
    '  }',
    `  var run = (${Facade.run.toString()});`,
    `  var jobs = ${JSON.stringify(jobs)};`,
    '  for (var job = 0; job < jobs.length; job += 1) {',
    '    var verdict = await run(jobs[job]);',
    '    window.__ifyEarly.scripts.push({ name: jobs[job].name, ok: !!(verdict && verdict.ok === true),' +
      ` code: (verdict && verdict.code) || null, at: ${AT} });`,
    '    if (!verdict || verdict.ok !== true) break;',
    '  }',
    '  window.__ifyEarly.done = true;',
    '})();',
    ''
  ].join('\n');
}

export class Injector {
  /**
   * @param {object} options
   * @param {object} options.sync - the payload Sync
   * @param {object} options.registry - the Registry
   * @param {object} options.engine - the CDP Engine (navigation consumers only)
   * @param {object} options.targets - the Targets tracker
   * @param {object} options.domains - the Domains registry
   * @param {object} options.tabs - the Tabs helper
   * @param {object} options.page - the CDP navigation adapter (`browser/Page.js`)
   * @param {object} options.frame - the page adapter (`bridge/Frame.js`)
   * @param {object} options.bridge - the Bridge registry
   * @param {object} options.proxy - the proxy adapter
   * @param {object} options.dispatcher - the EVENT Dispatcher
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({
    sync,
    registry,
    engine,
    targets,
    domains,
    tabs,
    page,
    frame = null,
    bridge = null,
    proxy,
    dispatcher,
    log = () => {}
  }) {
    this.sync = sync;
    this.registry = registry;
    this.engine = engine;
    this.targets = targets;
    this.domains = domains;
    this.tabs = tabs;
    this.page = page;
    this.frame = frame;
    this.bridge = bridge;
    this.proxy = proxy;
    this.dispatcher = dispatcher;
    this.log = log;
    this.ownership = new Ownership({ log });
    /**
     * THE `document_start` LANE. It registers the relay as a dynamic content script for the payload's
     * origins, and the payload's own code as a page-world user script — the lane that runs the PAYLOAD at
     * document_start. It holds no payload, no session and no decision. Disarmed when the payload goes away.
     */
    this.early = new Early({
      scripting: () => this.bridge?.scripting ?? null,
      userScripts: () => this.bridge?.chrome?.userScripts ?? null,
      log
    });
    /** internal execution id -> { execution, runtime } — the live IFY runtimes, one per script per document. */
    this.runtimes = new Map();
    /** tabId -> Promise — one injection at a time per tab. */
    this.queue = new Map();
    this.seq = 0;
    /** The last outcome per tab, for status and diagnostics. */
    this.last = null;
  }

  /** One structured status report (the ONLY extension state channel). */
  note(state, details = {}) {
    this.last = { state, at: new Date().toISOString(), ...details };
    this.dispatcher.status(state, details);
    return this.last;
  }

  /**
   * The entry point the Observer calls for one reported navigation.
   *
   * ONE INJECTION AT A TIME PER TAB. Two signals for the same document (an `open` and the observer's own
   * commit, a redirect chain, a replayed event) must not race: the second would find the document already
   * claimed and could end executions the first is still using. They are serialised here.
   */
  async run(input = {}) {
    const id = Number(input?.tabId);
    if (!Number.isInteger(id)) return this.runOnce(input);
    const previous = this.queue.get(id) ?? Promise.resolve();
    const next = previous.then(
      () => this.runOnce(input),
      () => this.runOnce(input)
    );
    const settled = next.catch(() => {});
    this.queue.set(id, settled);
    try {
      return await next;
    } finally {
      if (this.queue.get(id) === settled) this.queue.delete(id);
    }
  }

  /**
   * One injection attempt, for one reported document.
   *
   * `documentId` is Chrome's own document identity when the caller already has it (the relay reports the
   * document it lives in), and `readyState` is what the document was doing when it was announced — the
   * evidence that a `document_start` relay really arrived during parsing.
   */
  async runOnce({ tabId, frameId = 0, url = null, transition = null, documentId = null, readyState = null } = {}) {
    const id = Number(tabId);
    if (!Number.isInteger(id) || id < 0) return refusal(ERRORS.invalid_request, 'an injection needs a tab id');
    if (!isText(url)) return refusal(ERRORS.invalid_request, 'an injection needs a document url');

    const sessionId = this.registry.owner(id);
    if (!sessionId) {
      return { ok: false, error: ERRORS.unauthorized, message: 'no session owns this tab', ignored: true };
    }
    const session = this.registry.session(sessionId);
    if (!session || session.started !== true) {
      return { ok: false, error: ERRORS.session_unknown, message: 'that session is not running', ignored: true };
    }

    const matched = await this.sync.match(url);
    if (matched.ok !== true) {
      // A page the manifest does not declare is a NORMAL navigation, not an error to report loudly.
      if (matched.error === 'page_not_found') return { ...matched, ignored: true };
      this.note('payload.unavailable', { tabId: id, url, error: matched.error ?? null });
      return matched;
    }

    return this.execute({
      tabId: id,
      frameId: Number.isInteger(frameId) ? frameId : 0,
      url,
      transition,
      session,
      matched,
      documentId,
      readyState
    });
  }

  /**
   * A RELAY THAT IS ALREADY IN THE DOCUMENT — the `document_start` entry point.
   *
   * The relay connects its Port the moment the content script runs, so this is the earliest a document can
   * be offered to the runtime. The relay decides NOTHING: the session's claim and the manifest still decide
   * whether anything runs, and the ownership claim still makes a second offer of the same document a
   * duplicate — which is what a reconnect (bfcache, a suspended worker) is.
   *
   * @param {object} input - `{ session, url?, readyState? }` — `session` is the Bridge's Port record
   */
  async arrived({ session = null, url = null, readyState = null } = {}) {
    const tabId = Number(session?.tabId);
    if (!Number.isInteger(tabId) || tabId < 0) {
      return refusal(ERRORS.invalid_request, 'a page arrival needs a tab id');
    }
    const frameId = Number.isInteger(session?.frameId) ? session.frameId : 0;
    const documentId = isText(session?.documentId) ? session.documentId : null;
    const target = isText(url) ? url : isText(session?.url) ? session.url : null;
    if (!isText(target)) return refusal(ERRORS.invalid_request, 'a page arrival needs a document url');

    /**
     * A DOCUMENT THAT IS ALREADY RUNNING IS NOT OFFERED AGAIN. A relay reconnects after a bfcache restore
     * and after the worker itself was suspended, and neither is a new document: the question "was this
     * document served?" is answered from the live registry before any payload is read.
     */
    for (const entry of this.runtimes.values()) {
      const execution = entry.execution;
      if (!execution || execution.ended === true) continue;
      if (execution.tabId !== tabId) continue;
      if (String(execution.frameId) !== String(frameId)) continue;
      if (documentId && execution.documentId) {
        if (execution.documentId === documentId) return { ok: true, duplicate: true, documentId };
        continue;
      }
      if (execution.url === target) return { ok: true, duplicate: true, documentId: execution.documentId ?? null };
    }

    return this.run({
      tabId,
      frameId,
      url: target,
      documentId,
      readyState,
      transition: 'document_start'
    });
  }

  /** Injects the relay, waits for its Port, claims the document, installs the facade and runs the scripts. */
  async execute({ tabId, frameId, url, transition, session, matched, documentId: announced = null, readyState = null }) {
    if (!this.bridge || !this.frame) {
      return refusal(ERRORS.bridge_unavailable, 'this runtime has no page bridge');
    }

    /**
     * THE RELAY. No debugger, no binding: an ISOLATED content script with a Port to this worker.
     *
     * A DOCUMENT THAT ALREADY HAS ITS RELAY IS NOT INJECTED AGAIN. The `document_start` lane leaves the
     * Port connected before this injection is even decided, so asking Chrome to inject the same file again
     * would be a round trip into a document that is already listening — and the relay's own guard would
     * make it a no-op anyway.
     */
    const hint = isText(announced) ? announced : null;
    const bound = hint ? this.bridge.exact({ tabId, frameId, documentId: hint }) : null;
    if (!bound) {
      const installed = await this.bridge.install({ tabId, frameId });
      if (installed.ok !== true) {
        this.note('injection.failed', { tabId, url, error: installed.error, message: installed.message });
        return refusal(installed.error, installed.message);
      }
    }

    const live = bound
      ? { ok: true, session: bound }
      : await this.bridge.wait({ tabId, frameId, url, documentId: hint });
    if (live.ok !== true) {
      this.note('injection.failed', { tabId, url, error: live.error, message: live.message });
      return refusal(live.error, live.message);
    }
    const target = live.session;
    // CHROME'S DOCUMENT ID IS THE AUTHORITY; the announced one only fills a gap (a browser that reports no
    // `documentId` on the Port).
    const documentId = isText(target.documentId) ? target.documentId : hint;
    /**
     * WHAT THE DOCUMENT WAS DOING WHEN THIS INJECTION REACHED IT.
     *
     * A `document_start` relay reports it on `ready` (the bridge keeps it on the session), so the status
     * carries `readyState: "loading"` even when Chrome's `onCommitted` signal is the one that arrived
     * first — which is the normal case, because commit precedes the content script. Nothing is guessed: a
     * session that never reported is `null`.
     */
    const reached = isText(readyState) ? readyState : isText(target.readyState) ? target.readyState : null;
    const readyAt = Number.isFinite(target.readyAt) ? target.readyAt : null;
    /**
     * THE DOCUMENT URL IS THE ONE THE NAVIGATION REPORTED, not the one the relay was created in: a page that
     * changes its own url with `pushState` keeps its Port (and its sender url) while its DOCUMENT URL moves,
     * and routing must follow the url the page is on now.
     */
    const documentUrl = isText(url) ? url : isText(target.url) ? target.url : url;
    const pageId = matched.pageId;

    // ONE INJECTION PER DOCUMENT. The key carries Chrome's document id, so a reload or a redirect is a NEW
    // document and runs again, while a second signal for the same one does not.
    const key = Ownership.key({ tabId, frameId, documentId, url: documentUrl, pageId });
    const claim = this.ownership.begin(key);
    if (claim.ok !== true) {
      this.note('injection.skipped', {
        tabId,
        url: documentUrl,
        pageId,
        error: claim.error ?? ERRORS.duplicate_ignored
      });
      return { ok: true, duplicate: true, pageId, url: documentUrl, documentId };
    }

    const started = [];
    let failure = null;
    let executed = [];
    /** Set when the payload's own `document_start` code already ran this document. */
    let earlyUsed = null;

    try {
      // A DOCUMENT THAT REPLACED ANOTHER ENDS THE OTHER. The tab is not involved: only executions of a
      // DIFFERENT document in this frame are ended, so a live document keeps its own runs.
      await this.supersede({ tabId, frameId, documentId, url: documentUrl });

      /**
       * DID THE PAYLOAD'S OWN `document_start` CODE RUN THIS DOCUMENT?
       *
       * Only asked when that lane is registered. If it did, the scripts are NOT run again: this injection
       * registers what ran, binds the facade (releasing the calls the payload queued), and reports the
       * document as served at `document_start`.
       */
      if (this.early.world?.state === 'registered') {
        const seen = await this.detectEarly({ tabId, frameId });
        if (seen && seen.pageId === pageId) earlyUsed = seen;
      }

      if (earlyUsed) {
        const adopted = await this.adoptEarly({ tabId, frameId, session, matched, early: earlyUsed, documentId, documentUrl });
        for (const id of adopted.started) started.push(id);
        executed = adopted.executed;
        if (adopted.failure) failure = adopted.failure;
      } else {
        const facade = await this.installFacade({ tabId, frameId, session, matched, documentId, documentUrl });
        if (facade.ok !== true) {
          failure = { error: facade.error ?? ERRORS.bridge_unavailable, message: facade.message ?? null };
        } else {
          for (const entry of matched.scripts) {
          const execution = new Execution({
            id: this.nextId(session, pageId, entry.name),
            runId: session.executionId,
            sessionId: session.sessionId,
            payloadId: matched.payloadId,
            payloadVersion: matched.version,
            pageId,
            script: entry.name,
            tabId,
            frameId: String(frameId),
            documentId,
            url: documentUrl
          });

          const added = this.registry.add(execution);
          if (added.ok !== true) {
            failure = { error: added.error, message: added.message };
            break;
          }

          const runtime = new IFY({
            execution,
            session,
            manifest: matched.manifest,
            dispatcher: this.dispatcher,
            engine: this.engine,
            domains: this.domains,
            page: this.frame,
            tabs: this.tabs,
            proxy: this.proxy,
            targets: this.targets,
            deliver: (tag, method, params) => this.deliver(execution, tag, method, params),
            log: this.log
          });
          this.runtimes.set(execution.id, { execution, runtime });

          // STARTED, NOT AWAITED. See SCRIPT_START_GRACE_MS: the injection answers once the run has BEGUN,
          // and `watch()` reports the outcome the run eventually produces. A script that settles inside the
          // grace is still answered exactly as before, so an immediately broken payload refuses the start.
          const running = this.runScript({ tabId, frameId, session, matched, execution });
          const verdict = await within(running, SCRIPT_START_GRACE_MS);

          started.push(execution.id);

          if (verdict === null) {
            this.watch(execution, running);
            executed = [...executed, { name: entry.name, ok: true, started: true }];
            continue;
          }

          if (!verdict || verdict.ok !== true) {
            failure = {
              error: verdict?.code ?? ERRORS.script_failed,
              message: verdict?.message ?? 'the script did not report a result',
              script: entry.name
            };
            executed = [...executed, { name: entry.name, ok: false, message: failure.message }];
            await this.end(execution.id, 'script_failed');
            break;
          }

          executed = [...executed, { name: entry.name, ok: true, value: verdict.value ?? null }];
          // THE EXECUTION STAYS REGISTERED. Its document is alive, so a request that arrives after the
          // script returned (a timer, a promise chain, a second call) is served, not refused. It ends when
          // its DOCUMENT ends — never because a debugger session ended.
        }
      }
      }
    } finally {
      this.ownership.finish(key, { executionIds: started, ok: failure === null });
    }

    const injected = executed.filter((entry) => entry.ok === true).map((entry) => entry.name);
    session.injections += 1;
    this.registry.notePage({ sessionId: session.sessionId, tabId, pageId, url: documentUrl });

    if (failure !== null) {
      this.note('injection.failed', {
        tabId,
        url: documentUrl,
        pageId,
        documentId,
        script: failure.script ?? null,
        error: failure.error,
        message: failure.message,
        executed: injected,
        mode: 'bridge',
        readyState: reached
      });
      return {
        ok: false,
        error: failure.error,
        message: failure.message,
        pageId,
        tabId,
        url: documentUrl,
        documentId,
        executed
      };
    }

    this.note('injection.completed', {
      tabId,
      url: documentUrl,
      pageId,
      documentId,
      scripts: injected,
      payload: `${matched.payloadId}@${matched.version}`,
      executions: started.length,
      mode: 'bridge',
      ify: true,
      transition: transition ?? null,
      // WHAT THE DOCUMENT WAS DOING WHEN IT WAS REACHED. `loading` is the proof that the relay was in the
      // document at `document_start`; `readyAt` is the page's own clock for that arrival.
      readyState: reached,
      readyAt,
      // WHO RAN THE PAYLOAD: the page-world lane (its own clock and the state it saw) or `null`.
      early: earlyUsed ? { lane: 'userScripts', at: earlyUsed.at ?? null, readyState: earlyUsed.readyState ?? null } : null
    });
    return {
      ok: true,
      pageId,
      tabId,
      url: documentUrl,
      documentId,
      scripts: injected,
      // WHICH SCRIPT STARTED, and whether it settled: `{ name, ok, value }` for one that answered inside the
      // grace, `{ name, ok, started: true }` for one that is still working. The run's own outcome is
      // reported by the payload's progress and by `watch()`.
      executed,
      executions: started,
      mode: 'bridge',
      readyState: reached,
      readyAt,
      early: earlyUsed ? { lane: 'userScripts', at: earlyUsed.at ?? null, readyState: earlyUsed.readyState ?? null } : null
    };
  }

  /**
   * WHAT THE PAYLOAD'S OWN `document_start` CODE RECORDED IN THIS DOCUMENT, or null.
   *
   * ONE `executeScript` in the MAIN world, and only while that lane is registered. It reads the marker the
   * registered code writes (`pageId`, the document's `readyState` when it started, and each script's verdict).
   */
  async detectEarly({ tabId, frameId }) {
    const scripting = this.bridge?.scripting;
    if (!scripting?.executeScript) return null;
    try {
      const rows = await scripting.executeScript({
        target: { tabId: Number(tabId), frameIds: [Number(frameId)] },
        world: 'MAIN',
        injectImmediately: true,
        func: () => {
          const marker = window.__ifyEarly;
          if (!marker || typeof marker !== 'object' || !marker.pageId) return null;
          return {
            pageId: String(marker.pageId),
            at: typeof marker.at === 'number' ? marker.at : null,
            readyState: typeof marker.readyState === 'string' ? marker.readyState : null,
            done: marker.done === true,
            error: typeof marker.error === 'string' ? marker.error : null,
            scripts: Array.isArray(marker.scripts)
              ? marker.scripts.map((entry) => ({
                  name: entry && typeof entry.name === 'string' ? entry.name : null,
                  ok: entry && entry.ok === true,
                  code: entry && typeof entry.code === 'string' ? entry.code : null,
                  at: entry && typeof entry.at === 'number' ? entry.at : null
                }))
              : []
          };
        }
      });
      return Array.isArray(rows) ? rows[0]?.result ?? null : null;
    } catch (error) {
      this.log('early.probe-failed', String(error?.message ?? error));
      return null;
    }
  }

  /**
   * THE DOCUMENT WAS ALREADY RUN AT `document_start` — adopt it instead of running the scripts again.
   *
   * One execution per declared script is registered (they are this document's run), the facade is bound to
   * this document — which is what releases the IFY calls the payload queued while it had no identity — and
   * the verdicts the page recorded are reported as the injection's outcome.
   */
  async adoptEarly({ tabId, frameId, session, matched, early, documentId, documentUrl }) {
    const started = [];
    const executed = [];
    let failure = null;
    const verdicts = new Map();
    for (const entry of Array.isArray(early?.scripts) ? early.scripts : []) {
      if (isText(entry?.name)) verdicts.set(entry.name, entry);
    }

    for (const entry of matched.scripts) {
      const execution = new Execution({
        id: this.nextId(session, matched.pageId, entry.name),
        runId: session.executionId,
        sessionId: session.sessionId,
        payloadId: matched.payloadId,
        payloadVersion: matched.version,
        pageId: matched.pageId,
        script: entry.name,
        tabId,
        frameId: String(frameId),
        documentId,
        url: documentUrl
      });

      const added = this.registry.add(execution);
      if (added.ok !== true) {
        failure = { error: added.error, message: added.message };
        break;
      }

      const runtime = new IFY({
        execution,
        session,
        manifest: matched.manifest,
        dispatcher: this.dispatcher,
        engine: this.engine,
        domains: this.domains,
        page: this.frame,
        tabs: this.tabs,
        proxy: this.proxy,
        targets: this.targets,
        deliver: (tag, method, params) => this.deliver(execution, tag, method, params),
        log: this.log
      });
      this.runtimes.set(execution.id, { execution, runtime });
      started.push(execution.id);

      const verdict = verdicts.get(entry.name) ?? null;
      if (verdict && verdict.ok !== true) {
        executed.push({ name: entry.name, ok: false, message: verdict.code ?? ERRORS.script_failed, early: true });
        failure = {
          error: verdict.code ?? ERRORS.script_failed,
          message: 'the script failed at document_start',
          script: entry.name
        };
        break;
      }
      executed.push(
        verdict
          ? { name: entry.name, ok: true, value: null, early: true, at: verdict.at ?? null }
          : { name: entry.name, ok: true, started: true, early: true, pending: true }
      );
    }

    /**
     * BINDING THE FACADE RELEASES THE QUEUE. The first execution's token is this document's handle; a call the
     * payload made before the worker knew the document goes out now, with that token.
     */
    const facade = await this.installFacade({
      tabId,
      frameId,
      session,
      matched,
      documentId,
      documentUrl,
      token: started[0] ?? null
    });
    if (facade.ok !== true && failure === null) {
      failure = { error: facade.error ?? ERRORS.bridge_unavailable, message: facade.message ?? null };
    }
    return { started, executed, failure };
  }

  /**
   * Installs the page facade in the frame's MAIN world.
   *
   * `chrome.scripting.executeScript({ func })` serialises this function into the page and calls it, which is
   * how the IIFE the facade used to be gets there without `Runtime.evaluate` and without a debugger.
   */
  async installFacade({ tabId, frameId, session, matched, documentId, documentUrl, token = null }) {
    const scripting = this.bridge.scripting;
    if (!scripting?.executeScript) {
      return { ok: false, error: ERRORS.bridge_unavailable, message: 'this browser exposes no scripting API' };
    }

    const config = {
      // The PUBLIC execution id is the local server's run id; `token` is this runtime's own handle on ONE
      // script of ONE document, and it is what attributes a request precisely.
      executionId: session.executionId ?? null,
      runId: session.executionId ?? null,
      // THE DOCUMENT'S HANDLE. `null` in the ordinary lane (each script re-binds before it runs); the early
      // lane binds the document here, which is what releases the calls the payload had queued.
      token: isText(token) ? token : null,
      sessionId: session.sessionId,
      pageId: matched.pageId,
      bridge: true,
      resolve: RESOLVE,
      deliver: '__ifyDeliver',
      pageMark: '__ifyPage',
      workerMark: '__ifyWorker',
      events: matched.manifest.events(),
      variables: matched.manifest.variables().map((entry) => entry.path),
      timeoutMs: 60000,
      context: {
        extensionId: this.registry.extensionId ?? null,
        sessionId: session.sessionId,
        payloadId: matched.payloadId ?? null,
        payloadVersion: matched.version ?? null,
        tabId: Number(tabId),
        frameId: String(frameId),
        documentId,
        url: documentUrl,
        pageId: matched.pageId ?? null
      }
    };

    let results = null;
    try {
      results = await scripting.executeScript({
        target: { tabId: Number(tabId), frameIds: [Number(frameId)] },
        world: 'MAIN',
        // THE WHOLE POINT OF THE `document_start` LANE: without this, Chrome DEFERS the injection into a
        // document that is still loading until it is interactive, so the payload would start after
        // `DOMContentLoaded` no matter how early the relay arrived. Measured in a real browser: without it
        // the facade landed 430 ms into a page whose DOMContentLoaded was at 429.7 ms.
        injectImmediately: true,
        func: Facade.bootstrap,
        args: [config]
      });
    } catch (error) {
      this.log('facade-failed', `tab=${tabId} ${error?.message ?? error}`);
      return {
        ok: false,
        error: ERRORS.bridge_unavailable,
        message: `the page refused the IFY facade: ${error?.message ?? error}`
      };
    }

    const value = Array.isArray(results) ? results[0]?.result ?? null : null;
    if (!value || value.ok !== true) {
      return {
        ok: false,
        error: ERRORS.bridge_unavailable,
        message: String(value?.message ?? 'the page refused the IFY facade').slice(0, 400)
      };
    }
    this.log('facade-installed', `tab=${tabId} frame=${frameId} page=${matched.pageId} url=${documentUrl}`);
    return { ok: true, installed: value.installed ?? 'new' };
  }

  /**
   * Runs ONE payload script in the frame's MAIN world and returns its verdict.
   *
   * Chrome AWAITS the promise an injected function returns (measured in this project's own probe), so the
   * verdict here is the script's real outcome: its return value, or the code of the error it threw.
   */
  async runScript({ tabId, frameId, session, matched, execution }) {
    const scripting = this.bridge.scripting;
    if (!scripting?.executeScript) {
      return { ok: false, code: ERRORS.bridge_unavailable, message: 'this browser exposes no scripting API' };
    }
    if (!isText(execution.script)) {
      return { ok: false, code: ERRORS.script_missing, message: 'the script has no source' };
    }

    const entry = matched.scripts.find((candidate) => candidate.name === execution.script) ?? null;
    if (!entry || !isText(entry.source)) {
      return { ok: false, code: ERRORS.script_missing, message: `the payload carries no source for "${execution.script}"` };
    }

    const state = {
      executionId: session.executionId ?? null,
      runId: session.executionId ?? null,
      token: execution.id,
      sessionId: session.sessionId,
      pageId: matched.pageId,
      bridge: true,
      context: {
        extensionId: this.registry.extensionId ?? null,
        sessionId: session.sessionId,
        payloadId: matched.payloadId ?? null,
        payloadVersion: matched.version ?? null,
        tabId: Number(tabId),
        frameId: String(frameId),
        documentId: execution.documentId,
        url: execution.url,
        pageId: matched.pageId ?? null
      }
    };

    let timer = null;
    const timeout = new Promise((resolveSlow) => {
      timer = setTimeout(() => {
        resolveSlow({
          ok: false,
          code: ERRORS.script_failed,
          message: `the script did not finish in ${SCRIPT_TIMEOUT_MS} ms`
        });
      }, SCRIPT_TIMEOUT_MS);
      timer?.unref?.();
    });

    try {
      const results = await Promise.race([
        scripting.executeScript({
          target: { tabId: Number(tabId), frameIds: [Number(frameId)] },
          world: 'MAIN',
          // THE SCRIPT RUNS NOW, not when the document finishes loading (see `installFacade`).
          injectImmediately: true,
          func: Facade.run,
          args: [{ source: entry.source, name: entry.name, state }]
        }),
        timeout
      ]);
      const verdict = Array.isArray(results) ? results[0]?.result ?? null : null;
      if (!verdict || typeof verdict !== 'object') {
        return { ok: false, code: ERRORS.script_failed, message: 'the script reported no verdict' };
      }
      if (!verdict.ok) {
        return { ok: false, code: verdict.code ?? ERRORS.script_failed, message: verdict.message ?? null };
      }
      /**
       * THE SCRIPT IS DONE, SO ITS CDP SESSION IS GIVEN BACK unless the payload asked for events that are
       * still live. The debugger therefore follows the WORK, not the document: a payload that used CDP for a
       * moment leaves no session behind, and one that subscribed keeps exactly what it is still listening to.
       */
      await this.releaseCdp(execution);
      return { ok: true, value: verdict.value ?? null };
    } catch (error) {
      const message = String(error?.message ?? error);
      return {
        ok: false,
        code: /no frame|frame with id/i.test(message) ? ERRORS.frame_unavailable : ERRORS.script_failed,
        message
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Follows a script that was still running when the injection answered.
   *
   * Its outcome is NOT lost: it is logged with the execution it belongs to, and a failure ends that
   * execution. The run itself is reported to the operator by the payload's own progress, so nothing here
   * waits for it or repeats it.
   */
  watch(execution, running) {
    const settle = (verdict) => {
      if (verdict?.ok === true) {
        this.note('script.completed', { execution: execution.id, script: execution.script });
        return null;
      }
      this.note('script.failed', {
        execution: execution.id,
        script: execution.script,
        error: verdict?.code ?? null,
        message: verdict?.message ?? null
      });
      return this.end(execution.id, 'script_failed');
    };

    running.then(settle, (error) => settle({ ok: false, message: String(error?.message ?? error) }));
  }

  /** The next internal execution id. It is NOT the server's run id; `runId` carries that. */
  nextId(session, pageId, script) {
    this.seq += 1;
    return `RUN-${session.sessionId}-${pageId ?? 'page'}-${script}-${this.seq}`;
  }

  /** Gives one execution's CDP session back when it is not using it (its script returned). */
  async releaseCdp(execution) {
    const entry = this.runtimes.get(execution?.id ?? '');
    if (!entry || entry.execution.ended === true) return { ok: true, detached: false };
    try {
      return await entry.runtime.releaseCdpIfIdle();
    } catch (error) {
      this.log('cdp-release-failed', `${execution.id}: ${error?.message ?? error}`);
      return { ok: false, error: ERRORS.cdp_detached };
    }
  }

  // ---- page requests ------------------------------------------------------------

  /**
   * Finds the live runtime a page request belongs to.
   *
   * BOTH facts must match: the DOCUMENT the Port belongs to (Chrome reported it on the Port) and the token
   * the facade claims for the script that is asking. A request from a replaced document, or one naming
   * another script's token, resolves to nothing — that is the stale-document protection, and it is not
   * weakened here: a request can only ever reach an execution of ITS OWN document.
   */
  find({ executionId = null, token = null, sessionId = null, documentId = null } = {}) {
    for (const entry of this.runtimes.values()) {
      const execution = entry.execution;
      if (!execution || execution.ended === true) continue;
      if (documentId && execution.documentId && execution.documentId !== documentId) continue;
      if (executionId && (execution.runId ?? execution.id) !== executionId) continue;
      if (sessionId && execution.sessionId !== sessionId) continue;
      // The token is the precise handle; a facade that has not yet re-bound sends none, and the document
      // match above is then the attribution.
      if (token && execution.id !== token) continue;
      return entry;
    }
    return null;
  }

  /**
   * Serves one page request: validate the context, run the IFY interface, answer the page.
   *
   * @param {object} input - `{ id, executionId, token, sessionId, documentId, use, payload, session }`
   */
  async handle(input = {}) {
    const entry = this.find(input);
    if (!entry) {
      /**
       * THE PAGE IS STILL ANSWERED. A request that cannot be attributed to a live execution belongs to a
       * document that is gone (a navigation, an ended session), and its promise is settled with
       * `execution_stale` over the SAME bridge it arrived on — no timeout, no silence.
       */
      const outcome = {
        ok: false,
        code: ERRORS.execution_stale,
        message: 'this request does not belong to a live execution'
      };
      await this.answer(input, outcome);
      return outcome;
    }

    let outcome = null;
    try {
      const data = await entry.runtime.handle(input.use, isPlain(input.payload) ? input.payload : {});
      outcome = { ok: true, data: data === undefined ? null : data };
    } catch (error) {
      outcome = {
        ok: false,
        code: error?.code ?? ERRORS.request_failed,
        message: error?.message ?? 'the request was refused'
      };
    }

    await this.answer(input, outcome);
    return outcome;
  }

  /** Settles one page-side promise over the bridge the request arrived on. */
  async answer(input, outcome) {
    const session = input?.session ?? this.bridge?.session({ tabId: Number(input?.tabId), frameId: 0 });
    if (!session) return { ok: false, error: ERRORS.execution_stale };
    return this.bridge.send(session, { kind: KINDS.answer, id: input?.id ?? null, result: outcome ?? {} });
  }

  /** Delivers one CDP event to the page handler that subscribed to it. No CDP call is made here. */
  async deliver(execution, tag, method, params) {
    if (!execution || execution.ended === true) return { ok: false, error: ERRORS.execution_stale };
    const session = this.bridge?.session({
      tabId: execution.tabId,
      frameId: Number(execution.frameId) || 0,
      documentId: execution.documentId
    });
    if (!session) {
      this.log('deliver-failed', `${tag} ${method}: no live page bridge`);
      return { ok: false, error: ERRORS.execution_stale };
    }
    return this.bridge.send(session, {
      kind: KINDS.event,
      tag: String(tag),
      method: String(method),
      params: isPlain(params) ? params : {}
    });
  }

  /** Settles one page-side DOM operation (a `domResult` message). */
  result(message) {
    return this.frame?.settle?.(message?.id ?? null, message?.result ?? null) === true;
  }

  // ---- lifecycle ----------------------------------------------------------------

  /** Ends ONE execution and everything it owned. */
  async end(id, reason = 'execution_ended') {
    const key = String(id);
    const entry = this.runtimes.get(key);
    if (!entry) return false;
    this.runtimes.delete(key);
    this.registry.drop(entry.execution.id);
    this.frame?.release?.(entry.execution.id);
    try {
      await entry.runtime.dispose(reason);
    } catch (error) {
      this.log('dispose-failed', `${key}: ${error?.message ?? error}`);
    }
    entry.execution.dispose(reason);
    return true;
  }

  /**
   * Ends the executions of a DOCUMENT that a new document replaced.
   *
   * A frame that navigated is a new document: the old document's runs cannot be served any more (their Port
   * is gone), and leaving them registered would let a stale id resolve against the new page. Executions of
   * the SAME document are untouched, which is what keeps a live payload alive across a repeated signal.
   */
  async supersede({ tabId, frameId, documentId, url = null }) {
    const ended = [];
    for (const [id, entry] of [...this.runtimes.entries()]) {
      const execution = entry.execution;
      if (execution.tabId !== Number(tabId)) continue;
      if (String(execution.frameId) !== String(frameId)) continue;
      if (documentId && execution.documentId) {
        if (execution.documentId === documentId) continue;
      } else if (url && execution.url && execution.url === url) {
        continue;
      }
      ended.push(id);
    }
    for (const id of ended) await this.end(id, 'document_replaced');
    return ended;
  }

  /** Ends everything this injector holds for one tab (the tab closed, or was replaced). */
  async forget(tabId) {
    const id = Number(tabId);
    // A CLOSED TAB'S QUEUE SLOT IS DROPPED. Chrome reuses tab ids, so a promise left for a tab that is gone
    // would make the next tab with that id wait on a run nobody will ever finish.
    this.queue.delete(id);
    for (const entry of [...this.runtimes.values()]) {
      if (entry.execution.tabId !== id) continue;
      await this.end(entry.execution.id, 'target_closed');
    }
    this.ownership.purge(id);
    this.domains.purge(id);
    this.targets.forget(id);
    this.registry.unclaim(id);
    this.bridge?.forget?.(id);
    this.frame?.release?.();
    await this.engine.targetClosed(id);
    return { ok: true };
  }

  /**
   * Ends every runtime of one session (CONTROL `stop` for that session).
   *
   * The DOCUMENT outlives the session, so the tab's claim and the bridge's Port are not touched by the
   * payload's execution ending; but a session that ends takes its claim on a document with it, so the
   * document may be injected again by the next session that owns that tab. Without that, a stop followed by
   * a start on the same page would report `duplicate` and run nothing.
   */
  async revoke(sessionId) {
    const ended = [];
    const tabs = new Set();
    for (const entry of [...this.runtimes.values()]) {
      if (entry.execution.sessionId !== String(sessionId ?? '')) continue;
      tabs.add(entry.execution.tabId);
      await this.end(entry.execution.id, 'session_ended');
      ended.push(entry.execution.id);
    }
    for (const tabId of tabs) {
      const shared = [...this.runtimes.values()].some((entry) => entry.execution.tabId === tabId);
      if (shared) continue;
      this.ownership.purge(tabId);
      // A relay with no execution to serve has no purpose, and a live Port keeps this worker awake.
      this.bridge?.forget?.(tabId);
    }
    return { ok: true, ended: ended.length, tabs: [...tabs] };
  }

  /**
   * Registers the `document_start` lane for the payload this instance holds.
   *
   * Called when a session starts (and when a new package arrives), because the lane only has a purpose
   * while a session may be served. `Injector` decides WHEN; the origins and the file are `Early`'s.
   */
  async arm() {
    try {
      const current = await this.sync.current();
      if (!current) {
        await this.disarm();
        return { ok: false, error: ERRORS.payload_missing, message: 'no payload is stored, so there is nothing to arm' };
      }
      const relay = await this.early.arm(current.manifest);
      const world = await this.armWorld(current);
      return { ...relay, world };
    } catch (error) {
      // AN OPTIMISATION MUST NEVER FAIL A START: the observer lane is still there.
      const message = String(error?.message ?? error);
      this.log('early.failed', message);
      return { ok: false, error: 'early_unavailable', message };
    }
  }

  /**
   * Arms the PAGE-WORLD lane: the payload's own scripts, registered at `document_start` in the MAIN world.
   *
   * ONE IDENTITY ONLY. A user-script registration is global to the profile, so the code it carries names one
   * session's run id. It is therefore armed only while exactly ONE session runs; with several, the relay lane
   * serves each tab (and each tab's own claim decides what runs there).
   */
  async armWorld(current) {
    const sessions = this.registry.started();
    if (sessions.length !== 1) {
      await this.early.disarmWorld();
      return {
        ok: false,
        error: 'world_ambiguous',
        message: 'the document_start code carries one identity, and more than one session is running'
      };
    }
    return this.early.armWorld(this.pageScripts(current, sessions[0]));
  }

  /**
   * THE CODE THAT RUNS AT `document_start` — one entry per manifest page.
   *
   * It is built from the DELIVERED package only: the page's own match strings (a synchronous guard), the
   * facade bootstrap with this session's identity, and each script's source in manifest order. Nothing about
   * a particular payload is written here.
   */
  pageScripts(current, session) {
    const manifest = current.manifest;
    const pages = [];
    for (const page of manifest.pages) {
      if (!isText(page?.id)) continue;
      const match = (Array.isArray(page.match) ? page.match : []).filter(isText).map((entry) => entry.trim()).filter(Boolean);
      const patterns = matchPatterns(match);
      if (patterns.length === 0 || match.length === 0) continue;
      const resolved = manifest.scripts(page, current.scripts);
      if (resolved.ok !== true) continue;

      const pageId = page.id.trim();
      const context = {
        extensionId: this.registry.extensionId ?? null,
        sessionId: session.sessionId,
        payloadId: current.payloadId ?? null,
        payloadVersion: current.version ?? null,
        // The document is not known yet: these are filled by `__ifyBind` when the worker claims it.
        tabId: null,
        frameId: '0',
        documentId: null,
        url: null,
        pageId
      };
      const identity = {
        executionId: session.executionId ?? null,
        runId: session.executionId ?? null,
        token: null,
        sessionId: session.sessionId,
        pageId,
        bridge: true,
        context
      };
      const config = {
        ...identity,
        resolve: RESOLVE,
        deliver: '__ifyDeliver',
        pageMark: '__ifyPage',
        workerMark: '__ifyWorker',
        events: manifest.events(),
        variables: manifest.variables().map((entry) => entry.path),
        timeoutMs: 60000,
        bindTimeoutMs: 5000,
        context
      };
      const jobs = resolved.scripts.map((entry) => ({
        source: entry.source,
        name: entry.name,
        // The worker binds the facade when it claims the document; the script must not bind a provisional self.
        bind: false,
        state: identity
      }));

      pages.push({
        id: `${WORLD_PREFIX}${pageId.replace(/[^A-Za-z0-9]/g, '_')}`,
        matches: patterns,
        code: pageCode({ pageId, match, config, jobs })
      });
    }
    return pages;
  }

  /** Removes the `document_start` lanes (a stop, a revoke, a payload that went away). */
  async disarm() {
    const relay = await this.early.disarm();
    const world = await this.early.disarmWorld();
    return { ok: relay.ok === true && world.ok === true, removed: relay.removed === true || world.removed === true };
  }

  /** Ends every runtime (a stop). */
  async reset(reason = 'runtime_stopped') {
    for (const id of [...this.runtimes.keys()]) await this.end(id, reason);
    this.ownership.reset();
    this.queue.clear();
    // THE LANES GO WITH THE PAYLOAD. A registration left behind would inject a relay — and the payload's own
    // code — into a page no session is serving, on every navigation, for the life of the profile.
    await this.early.disarmWorld();
    await this.early.disarm();
    this.bridge?.reset?.();
    this.frame?.release?.();
    await this.engine.detachAll(reason);
    return { ok: true };
  }

  /** The options page's non-secret view. */
  state() {
    return {
      last: this.last,
      executions: [...this.runtimes.keys()],
      ownership: this.ownership.state(),
      early: this.early.state(),
      bridge: this.bridge?.state?.() ?? null,
      frame: this.frame?.state?.() ?? null
    };
  }
}
