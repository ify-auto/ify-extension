/**
 * THE INJECTOR — where the extension decides when and where payload scripts run.
 *
 * THE DECISION BELONGS HERE. The local server no longer sends an injection command for a navigation: this
 * class observes a document, matches its url against the delivered manifest, resolves the scripts the
 * manifest assigns, and runs them in order. The local server keeps everything else (variables, mailbox,
 * events, sessions) and never learns a page was injected until the extension reports it.
 *
 * THE LIFECYCLE, ONCE PER DOCUMENT:
 *
 *   1. the tab must be CLAIMED by a started session      (no session's tab, no payload code)
 *   2. the url must match a manifest page                (a non-matching page runs nothing)
 *   3. a debugger lease is taken                         (attach on demand, release when done)
 *   4. the document id (loader id) and its context are resolved
 *   5. ownership claims `tab:frame:loader:url:page`      (one injection per document, never two)
 *   6. the page facade and the CDP binding are installed
 *   7. each script runs in the manifest's order          (the first failure stops the rest)
 *   8. the lease is released unless a CDP subscription keeps the target alive
 *
 * A SCRIPTING FALLBACK exists for the one case CDP cannot cover — another debugger is already attached to
 * the tab (DevTools). It runs the SAME scripts through `chrome.scripting`, reports `mode: 'scripting'`, and
 * says plainly that the IFY bridge is unavailable in that mode. It is never silent about the difference.
 */

import { IFYError } from '../core/Errors.js';
import { ERRORS, BINDING, RESOLVE } from '../core/Protocol.js';
import { Execution } from '../runtime/Execution.js';
import { IFY } from '../runtime/IFY.js';
import * as Facade from '../runtime/Facade.js';
import { Ownership } from './Ownership.js';
import { isPlain, isText } from '../core/Errors.js';

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** How long a document's execution context may take to appear after `Runtime.enable`. */
const CONTEXT_TIMEOUT_MS = 2500;

export class Injector {
  /**
   * @param {object} options
   * @param {object} options.sync - the payload Sync
   * @param {object} options.registry - the Registry
   * @param {object} options.engine - the CDP Engine
   * @param {object} options.targets - the Targets tracker
   * @param {object} options.domains - the Domains registry
   * @param {object} options.tabs - the Tabs helper
   * @param {object} options.page - the page operations adapter
   * @param {object} options.proxy - the proxy adapter
   * @param {object} options.dispatcher - the EVENT Dispatcher
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ sync, registry, engine, targets, domains, tabs, page, proxy, dispatcher, log = () => {} }) {
    this.sync = sync;
    this.registry = registry;
    this.engine = engine;
    this.targets = targets;
    this.domains = domains;
    this.tabs = tabs;
    this.page = page;
    this.proxy = proxy;
    this.dispatcher = dispatcher;
    this.log = log;
    this.ownership = new Ownership({ log });
    /** The leases this injector holds, so a tab with live subscriptions stays attached. */
    this.leases = new Set();
    /** internal execution id -> { execution, runtime } — the live IFY runtimes. */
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
   * commit, a redirect chain, a replayed event) must not race: the second would take its own debugger lease,
   * see the document as already claimed, and release a lease the first is still using. They are serialised
   * here, and the second one then answers `duplicate` against a finished document.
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

  /** One injection attempt, for one reported navigation. */
  async runOnce({ tabId, frameId = 0, url = null, transition = null } = {}) {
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

    const prepared = await this.prepare({ tabId: id, frameId, url, session });
    if (prepared.ok !== true) return prepared;

    return this.execute(prepared);
  }

  /** Takes (or reuses) the injector's debugger lease on one tab. */
  async lease(tabId) {
    const id = Number(tabId);
    if (this.leases.has(id)) return { ok: true, reused: true };
    const leased = await this.engine.lease(id, { reason: 'inject' });
    if (leased.ok !== true) return refusal(leased.error ?? ERRORS.debugger_unavailable, leased.message ?? null);
    this.leases.add(id);
    return { ok: true, reused: leased.reused === true };
  }

  /** Waits for a document's execution context to be reported by CDP. */
  async context(tabId, frameId, timeoutMs = CONTEXT_TIMEOUT_MS) {
    const started = Date.now();
    for (;;) {
      const context = this.targets.context(tabId, frameId);
      if (context) return context;
      if (Date.now() - started > timeoutMs) return null;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * WAITS FOR THE DOCUMENT TO BE READY BEFORE ANY SCRIPT RUNS.
   *
   * `webNavigation.onCommitted` fires while the document is still being parsed, and evaluating a script into a
   * document that is still settling was measured HANGING `Runtime.evaluate` until the injector's own timeout
   * (a redirect landing page did exactly that, twice, in this suite). The document is polled through CDP until
   * it reports `interactive` or `complete`, which is when a payload can actually see its DOM.
   */
  async ready(tabId, contextId, cdpSession, timeoutMs = 8000) {
    const started = Date.now();
    for (;;) {
      let state = null;
      try {
        const answer = await this.engine.send(
          tabId,
          'Runtime.evaluate',
          { expression: 'document.readyState', contextId, returnByValue: true },
          cdpSession
        );
        state = answer?.result?.value ?? null;
      } catch (error) {
        // A context that vanished is the caller's answer; anything else is retried until the deadline.
        if (String(error?.code ?? '') === 'target_gone') return { ok: false, state: 'gone', message: error.message };
      }
      if (state === 'interactive' || state === 'complete') return { ok: true, state };
      if (Date.now() - started > timeoutMs) return { ok: false, state, message: `the document stayed "${state}"` };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /**
   * Attaches, resolves the document, and validates that the document's OWN url still matches the manifest.
   *
   * The re-match matters for redirects: the reported url may be replaced by the committed one, and routing
   * must follow the document that actually exists.
   */
  async prepare({ tabId, frameId, url, session }) {
    const leased = await this.lease(tabId);
    if (leased.ok !== true) {
      // Another debugger owns this tab. The scripting fallback still runs page-only payload scripts.
      return this.fallback({ tabId, frameId, url, session, reason: leased.error });
    }

    let tree = null;
    try {
      tree = await this.engine.send(tabId, 'Page.getFrameTree', {}, this.targets.session(tabId, frameId)?.sessionId ?? null);
      this.targets.note(tabId, tree?.frameTree);
    } catch (error) {
      this.log('frame-tree-failed', error?.message ?? String(error));
    }

    // THE FRAME MARKER THE RUNTIME USES IS NOT A CDP FRAME ID. `webNavigation` says `0` for the main frame;
    // CDP names frames with protocol ids. The frame is resolved here, and an unknown subframe is REFUSED
    // rather than injected by guessing.
    const root = tree?.frameTree?.frame ?? null;
    const marker = frameId === null || frameId === undefined ? 0 : frameId;
    const isMain = String(marker) === '0';
    const cdpFrame = isMain ? root : this.findFrame(tree?.frameTree ?? null, url);
    if (!isMain && !cdpFrame) {
      await this.settle(tabId);
      this.note('injection.failed', { tabId, url, error: ERRORS.frame_unavailable, frameId: marker });
      return refusal(ERRORS.frame_unavailable, 'this frame is not part of the tab frame tree');
    }

    const documentUrl = isText(cdpFrame?.url) ? cdpFrame.url : url;
    const documentId = isText(cdpFrame?.loaderId) ? cdpFrame.loaderId : null;
    const documentFrameId = isText(cdpFrame?.id) ? cdpFrame.id : String(marker);

    const matched = await this.sync.match(documentUrl);
    if (matched.ok !== true) {
      await this.settle(tabId);
      return { ...matched, ignored: matched.error === 'page_not_found' };
    }

    // `Runtime` is enabled ONLY for this lease: it is what reports the execution contexts, and it is
    // released as soon as the lease is settled. No unconditional CDP monitoring.
    const runtimeReady = await this.domains.acquire(`inject:${Number(tabId)}`, tabId, 'Runtime');
    if (runtimeReady.ok !== true) {
      await this.settle(tabId);
      return refusal(runtimeReady.error, runtimeReady.message);
    }

    const context = await this.context(tabId, documentFrameId);
    if (!context) {
      await this.settle(tabId);
      this.note('injection.failed', { tabId, url: documentUrl, error: ERRORS.context_unavailable });
      return refusal(ERRORS.context_unavailable, 'the document reported no execution context');
    }

    // THE DOCUMENT MUST BE READY. A commit is not a document: polling until `interactive`/`complete` is what
    // keeps an evaluate out of a still-settling page (and a later `complete` signal is free to retry, because
    // nothing has been claimed yet).
    const cdpSession = this.targets.session(tabId, documentFrameId)?.sessionId ?? null;
    const readiness = await this.ready(tabId, context.id, cdpSession);
    if (readiness.ok !== true) {
      await this.settle(tabId);
      this.note('injection.skipped', {
        tabId,
        url: documentUrl,
        pageId: matched.pageId,
        error: ERRORS.context_unavailable,
        state: readiness.state
      });
      return refusal(ERRORS.context_unavailable, readiness.message ?? 'the document was not ready');
    }

    return {
      ok: true,
      tabId: Number(tabId),
      frameId: documentFrameId,
      marker,
      session,
      matched,
      url: documentUrl,
      documentId,
      contextId: context.id,
      cdpSession,
      mode: 'cdp'
    };
  }

  /** The CDP frame in a frame tree whose url is this one (a subframe the runtime reported). */
  findFrame(tree, url) {
    if (!tree || !isText(url)) return null;
    let found = null;
    const walk = (node) => {
      if (found) return;
      const frame = node?.frame;
      if (frame && typeof frame.url === 'string' && frame.url === url && frame.parentId !== undefined) found = frame;
      for (const child of Array.isArray(node?.childFrames) ? node.childFrames : []) walk(child);
    };
    // The ROOT is the main frame; a subframe is anything below it.
    for (const child of Array.isArray(tree.childFrames) ? tree.childFrames : []) walk(child);
    return found;
  }

  /**
   * Runs the manifest's scripts for one matched document, exactly once.
   *
   * @param {object} prepared - the result of `prepare()`
   */
  async execute(prepared) {
    const { tabId, frameId, session, matched, url, documentId, contextId, cdpSession } = prepared;
    const pageId = matched.pageId;
    const key = Ownership.key({ tabId, frameId, documentId, url, pageId });

    const claim = this.ownership.begin(key);
    if (claim.ok !== true) {
      this.note('injection.skipped', { tabId, url, pageId, error: claim.error ?? ERRORS.duplicate_ignored });
      // This call took its own lease in `prepare`; it gives it back now, unless a run is genuinely in
      // flight on the same tab (then that run's own settle releases it).
      await this.settle(tabId);
      return { ok: true, duplicate: true, pageId, url, documentId };
    }

    const installed = [];
    let failure = null;
    let executed = [];

    try {
      const facade = await this.facade({ tabId, frameId, session, matched, url, contextId, cdpSession });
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
            frameId,
            documentId,
            url
          }).bind(contextId);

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
            page: this.page,
            tabs: this.tabs,
            proxy: this.proxy,
            targets: this.targets,
            deliver: (tag, method, params) => this.deliver(execution, tag, method, params),
            log: this.log
          });
          this.runtimes.set(execution.id, { execution, runtime });

          let verdict = null;
          try {
            const answer = await this.engine.send(
              tabId,
              'Runtime.evaluate',
              {
                expression: Facade.wrap(entry.source, { name: entry.name, executionId: session.executionId }),
                contextId,
                returnByValue: true,
                awaitPromise: true,
                userGesture: true
              },
              cdpSession
            );
            verdict = answer?.result?.value ?? null;
            if (answer?.exceptionDetails) {
              verdict = {
                ok: false,
                code: ERRORS.script_failed,
                message: String(
                  answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? 'the script failed'
                ).slice(0, 400)
              };
            }
          } catch (error) {
            verdict = { ok: false, code: error?.code ?? ERRORS.script_failed, message: error?.message ?? String(error) };
          }

          if (!verdict || verdict.ok !== true) {
            failure = {
              error: verdict?.code ?? ERRORS.script_failed,
              message: verdict?.message ?? 'the script did not report a result',
              script: entry.name
            };
            executed = [...executed, { name: entry.name, ok: false, message: failure.message }];
            await runtime.dispose('script_failed');
            this.runtimes.delete(execution.id);
            this.registry.drop(execution.id);
            break;
          }

          executed = [...executed, { name: entry.name, ok: true, value: verdict.value ?? null }];
          // A script that asked for nothing lives no longer than its own return. A CDP SUBSCRIPTION is the
          // only thing that keeps the execution (and the debugger lease) alive after it; a domain acquired by
          // a one-off command is released here with the execution, so no tab is left attached.
          if (execution.subscriptions.size === 0) {
            await runtime.dispose('script_complete');
            this.runtimes.delete(execution.id);
            this.registry.drop(execution.id);
          } else {
            installed.push(execution.id);
          }
        }
      }
    } finally {
      this.ownership.finish(key, { executionIds: installed, ok: failure === null });
    }

    const injected = executed.filter((entry) => entry.ok === true).map((entry) => entry.name);
    session.injections += 1;
    this.registry.notePage({ sessionId: session.sessionId, tabId, pageId, url });

    if (failure !== null) {
      this.note('injection.failed', {
        tabId,
        url,
        pageId,
        documentId,
        script: failure.script ?? null,
        error: failure.error,
        message: failure.message,
        executed: injected
      });
      await this.settle(tabId);
      return {
        ok: false,
        error: failure.error,
        message: failure.message,
        pageId,
        tabId,
        url,
        documentId,
        executed
      };
    }

    this.note('injection.completed', {
      tabId,
      url,
      pageId,
      documentId,
      scripts: injected,
      payload: `${matched.payloadId}@${matched.version}`,
      subscriptions: installed.length
    });
    await this.settle(tabId);
    return {
      ok: true,
      pageId,
      tabId,
      url,
      documentId,
      scripts: injected,
      executions: installed,
      mode: 'cdp'
    };
  }

  /** The next internal execution id. It is NOT the server's run id; `runId` carries that. */
  nextId(session, pageId, script) {
    this.seq += 1;
    return `RUN-${session.sessionId}-${pageId ?? 'page'}-${script}-${this.seq}`;
  }

  /**
   * Installs the page facade and the CDP binding.
   *
   * The binding is Chrome's (`Runtime.addBinding`), so the page can call the worker and the worker can call
   * the page — without a content script, without `chrome.runtime` in the page, and without a second
   * transport that would need its own correlation rules.
   */
  async facade({ tabId, frameId, session, matched, url, contextId, cdpSession }) {
    try {
      await this.engine.binding(tabId, BINDING, cdpSession);
    } catch (error) {
      return {
        ok: false,
        error: error?.code ?? ERRORS.bridge_unavailable,
        message: `the CDP binding could not be installed: ${error?.message ?? error}`
      };
    }

    const config = {
      executionId: session.executionId ?? null,
      sessionId: session.sessionId,
      pageId: matched.pageId,
      binding: BINDING,
      resolve: RESOLVE,
      deliver: '__ifyDeliver',
      events: matched.manifest.events(),
      variables: matched.manifest.variables().map((entry) => entry.path),
      timeoutMs: 60000,
      // THE WHOLE CONTEXT the payload sees: the worker knows it, the page must not have to guess it.
      context: {
        extensionId: this.registry.extensionId ?? null,
        payloadId: matched.payloadId ?? null,
        payloadVersion: matched.version ?? null,
        tabId: Number(tabId),
        frameId: isText(frameId) ? frameId : String(frameId),
        pageId: matched.pageId ?? null
      }
    };

    const answer = await this.engine.send(
      tabId,
      'Runtime.evaluate',
      {
        expression: Facade.source(config),
        contextId,
        returnByValue: true,
        awaitPromise: false,
        userGesture: false
      },
      cdpSession
    );

    const value = answer?.result?.value ?? null;
    if (answer?.exceptionDetails || value?.ok !== true) {
      const message =
        answer?.exceptionDetails?.exception?.description ?? value?.message ?? 'the IFY facade was refused';
      return { ok: false, error: ERRORS.bridge_unavailable, message: String(message).slice(0, 400) };
    }
    this.log('facade-installed', `tab=${tabId} frame=${frameId} page=${matched.pageId} url=${url}`);
    return { ok: true, installed: value.installed ?? 'new' };
  }

  /**
   * The fallback for a tab another debugger already owns (DevTools open).
   *
   * It runs the SAME manifest scripts in the page's MAIN world through `chrome.scripting`, and it reports
   * that the IFY bridge is unavailable in this mode — a payload that only touches the DOM still works, and
   * one that calls IFY gets a clear `bridge_unavailable` instead of a silent no-op.
   */
  async fallback({ tabId, frameId, url, session, reason }) {
    const matched = await this.sync.match(url);
    if (matched.ok !== true) return { ...matched, ignored: matched.error === 'page_not_found' };
    if (!this.tabs?.chrome?.scripting && !globalThis.chrome?.scripting) {
      return refusal(reason ?? ERRORS.debugger_unavailable, 'no browser control is available for this tab');
    }

    const scripting = this.tabs?.chrome?.scripting ?? globalThis.chrome?.scripting;
    const key = Ownership.key({ tabId, frameId, documentId: `scripting:${url}`, url, pageId: matched.pageId });
    const claim = this.ownership.begin(key);
    if (claim.ok !== true) return { ok: true, duplicate: true, pageId: matched.pageId, url };

    const executed = [];
    let failure = null;
    try {
      for (const entry of matched.scripts) {
        let results = null;
        try {
          results = await scripting.executeScript({
            target: { tabId: Number(tabId), frameIds: [Number(frameId)] },
            world: 'MAIN',
            func: executeSource,
            args: [{ source: entry.source, name: entry.name }]
          });
        } catch (error) {
          failure = { error: ERRORS.script_failed, message: String(error?.message ?? error), script: entry.name };
          executed.push({ name: entry.name, ok: false, message: failure.message });
          break;
        }
        const verdict = Array.isArray(results) ? results[0]?.result : null;
        if (!verdict || verdict.ok !== true) {
          failure = {
            error: ERRORS.script_failed,
            message: verdict?.message ?? 'the script did not report a result',
            script: entry.name
          };
          executed.push({ name: entry.name, ok: false, message: failure.message });
          break;
        }
        executed.push({ name: entry.name, ok: true });
      }
    } finally {
      this.ownership.finish(key, { executionIds: [], ok: failure === null });
    }

    const scripts = executed.filter((entry) => entry.ok === true).map((entry) => entry.name);
    if (failure !== null) {
      this.note('injection.failed', {
        tabId: Number(tabId),
        url,
        pageId: matched.pageId,
        error: failure.error,
        message: failure.message,
        mode: 'scripting',
        reason: reason ?? null
      });
      return { ok: false, ...failure, pageId: matched.pageId, tabId: Number(tabId), url, executed, mode: 'scripting' };
    }

    session.injections += 1;
    this.registry.notePage({ sessionId: session.sessionId, tabId: Number(tabId), pageId: matched.pageId, url });
    this.note('injection.completed', {
      tabId: Number(tabId),
      url,
      pageId: matched.pageId,
      scripts,
      mode: 'scripting',
      ify: false,
      reason: reason ?? null
    });
    return { ok: true, pageId: matched.pageId, tabId: Number(tabId), url, scripts, mode: 'scripting', ify: false };
  }

  /** Delivers one CDP event to the page handler that subscribed to it. */
  async deliver(execution, tag, method, params) {
    if (!execution || execution.ended === true) return { ok: false, error: ERRORS.execution_stale };
    const expression =
      'window.__ifyDeliver' +
      '(' +
      JSON.stringify(String(tag)) +
      ', ' +
      JSON.stringify(String(method)) +
      ', ' +
      JSON.stringify(isPlain(params) ? params : {}) +
      ')';
    try {
      return await this.engine.send(
        execution.tabId,
        'Runtime.evaluate',
        { expression, contextId: execution.contextId, returnByValue: true },
        this.targets.session(execution.tabId, execution.frameId)?.sessionId ?? null
      );
    } catch (error) {
      this.log('deliver-failed', `${tag} ${method}: ${error?.message ?? error}`);
      return { ok: false, error: error?.code ?? ERRORS.execution_stale };
    }
  }

  /** Resolves one page-side promise (`window.__ifyResolve(id, result)`). */
  async resolve(entry, id, result) {
    const execution = entry?.execution;
    if (!execution || execution.ended === true) return { ok: false, error: ERRORS.execution_stale };
    const expression =
      'window.' + RESOLVE + '(' + JSON.stringify(String(id)) + ', ' + JSON.stringify(result ?? {}) + ')';
    try {
      return await this.engine.send(
        execution.tabId,
        'Runtime.evaluate',
        { expression, contextId: execution.contextId, returnByValue: true },
        this.targets.session(execution.tabId, execution.frameId)?.sessionId ?? null
      );
    } catch (error) {
      this.log('resolve-failed', `${id}: ${error?.message ?? error}`);
      return { ok: false, error: error?.code ?? ERRORS.execution_stale };
    }
  }

  /**
   * Finds the live runtime a page request belongs to.
   *
   * BOTH facts must match: the CDP execution context the binding arrived from, and the run id the page
   * claims. A request from a destroyed context, or one naming another run, resolves to nothing.
   */
  find({ executionId = null, contextId = null, sessionId = null } = {}) {
    for (const entry of this.runtimes.values()) {
      const execution = entry.execution;
      if (!execution || execution.ended === true) continue;
      if (contextId !== null && contextId !== undefined && execution.contextId !== contextId) continue;
      if (sessionId !== null && sessionId !== undefined && sessionId !== '' && execution.sessionId !== sessionId) continue;
      if (executionId !== null && executionId !== undefined && executionId !== '') {
        const run = execution.runId ?? execution.id;
        if (run !== executionId) continue;
      }
      return entry;
    }
    return null;
  }

  /**
   * Serves one page request: validate the context, run the IFY interface, answer the page.
   *
   * @param {object} input - `{ id, executionId, sessionId, contextId, use, payload }`
   */
  async handle(input = {}) {
    const entry = this.find(input);
    if (!entry) {
      return { ok: false, code: ERRORS.execution_stale, message: 'this request does not belong to a live execution' };
    }

    let outcome = null;
    try {
      const data = await entry.runtime.handle(input.use, isPlain(input.payload) ? input.payload : {});
      outcome = { ok: true, data: data === undefined ? null : data };
    } catch (error) {
      outcome = {
        ok: false,
        code: error?.code ?? 'request_refused',
        message: error?.message ?? 'the request was refused'
      };
    }

    // The page's promise is settled in its OWN context, so two documents never share an answer.
    await this.resolve(entry, input.id, outcome);
    return outcome;
  }

  /**
   * Gives a lease back when nothing on the tab still needs it.
   *
   * A CDP subscription keeps the target attached; when the last one ends, the injector's `Runtime`
   * acquisition is released and the debugger detaches. That is what stops CDP monitoring from becoming
   * unconditional background activity.
   */
  async settle(tabId) {
    const id = Number(tabId);
    const held = [...this.runtimes.values()].some(
      (entry) =>
        entry.execution.tabId === id && entry.execution.ended !== true && entry.execution.subscriptions.size > 0
    );
    if (held) return { ok: true, held: true };
    // Another injection on this tab is still running: its settle owns the release, so this one must not
    // detach the debugger underneath it.
    if (this.ownership.busy(id)) return { ok: true, held: true, busy: true };

    await this.domains.release(`inject:${id}`, id, 'Runtime');
    if (this.leases.has(id)) {
      this.leases.delete(id);
      await this.engine.release(id, { reason: 'inject' });
    }
    return { ok: true, held: false };
  }

  /** Ends everything this injector holds for one tab (the tab closed, or was replaced). */
  async forget(tabId) {
    const id = Number(tabId);
    // A CLOSED TAB'S QUEUE SLOT IS DROPPED. Chrome reuses tab ids, so a promise left for a tab that is gone
    // would make the next tab with that id wait on a run nobody will ever finish.
    this.queue.delete(id);
    for (const [key, entry] of [...this.runtimes.entries()]) {
      if (entry.execution.tabId !== id) continue;
      await entry.runtime.dispose('target_closed');
      this.runtimes.delete(key);
      this.registry.drop(key);
    }
    this.ownership.purge(id);
    this.leases.delete(id);
    this.domains.purge(id);
    this.targets.forget(id);
    this.registry.unclaim(id);
    await this.engine.detach(id);
    return { ok: true };
  }

  /** Ends every runtime of one session (CONTROL `stop` for that session) and releases its leases. */
  async revoke(sessionId) {
    const tabs = new Set();
    for (const [key, entry] of [...this.runtimes.entries()]) {
      if (entry.execution.sessionId !== String(sessionId ?? '')) continue;
      tabs.add(entry.execution.tabId);
      await entry.runtime.dispose('session_ended');
      this.runtimes.delete(key);
      this.registry.drop(key);
    }
    for (const tabId of tabs) await this.settle(tabId);
    return { ok: true, ended: tabs.size };
  }

  /** Ends every runtime (a stop). */
  async reset(reason = 'runtime_stopped') {
    for (const [key, entry] of [...this.runtimes.entries()]) {
      await entry.runtime.dispose(reason);
      this.runtimes.delete(key);
      this.registry.drop(key);
    }
    this.ownership.reset();
    this.leases.clear();
    this.queue.clear();
    await this.engine.detachAll();
    return { ok: true };
  }

  /** The options page's non-secret view. */
  state() {
    return {
      last: this.last,
      leases: [...this.leases],
      executions: [...this.runtimes.keys()],
      ownership: this.ownership.state()
    };
  }
}

/**
 * THE IN-PAGE EXECUTOR for the scripting fallback. Self-contained on purpose: `chrome.scripting` serialises
 * this function's source into the page, so it may reference nothing outside itself.
 */
async function executeSource({ source, name }) {
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    // eslint-disable-next-line no-new-func
    const run = new AsyncFunction(source);
    await run();
    return { ok: true, name };
  } catch (error) {
    return {
      ok: false,
      name,
      message: String(error?.message ?? error).slice(0, 400),
      code: typeof error?.code === 'string' ? error.code : 'script_failed'
    };
  }
}
