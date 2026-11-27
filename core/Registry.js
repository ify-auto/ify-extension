/**
 * THE REGISTRY — every live thing this instance owns, in one place.
 *
 * It owns THREE maps and nothing else:
 *
 *   sessions    sessionId  -> Session      the workflow context CONTROL `start` bound
 *   executions  executionId -> Execution    one script running in one document
 *   pages       "tab:page"  -> { tabId, pageId, url }   the manifest page each tab is showing
 *
 * WHY IT IS CENTRAL: isolation is a property of this map. A facade request names its execution id and
 * arrives from a CDP execution context; both must resolve HERE, to the same session, before a single
 * byte leaves for the local server. A request from an execution that has ended resolves to nothing and
 * is refused (`execution_unknown` / `execution_stale`) instead of being served from whatever is nearest.
 */

import { Session } from './Session.js';
import { isText } from './Errors.js';

export class Registry {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    /** The identity the local server issued, and the live connection id it announced. */
    this.extensionId = null;
    this.connectionId = null;
    /** sessionId -> Session */
    this.sessions = new Map();
    /** executionId -> Execution */
    this.executions = new Map();
    /** `${tabId}:${pageId}` -> { tabId, pageId, url } */
    this.pages = new Map();
    /** tabId -> sessionId — the tabs a session owns, so payload code never runs in a stranger's tab. */
    this.claims = new Map();
    /**
     * sessionId -> Set(tabId) — the tabs THIS RUNTIME OPENED for that session.
     *
     * A CLAIM AND AN OPEN ARE NOT THE SAME THING. A session claims the operator's own tab (`start` names
     * it), and closing that on a stop would close a window the operator opened for themselves. Only a tab
     * the runtime created is the session's to close, so `openTarget` records it here and CONTROL `stop`
     * closes exactly these.
     */
    this.opened = new Map();
    /** Whether the observation lifecycle is running (CONTROL start/stop). */
    this.observing = false;
  }

  /** Binds (or replaces) one session from CONTROL `start`. */
  bind(input = {}) {
    const session = new Session(input);
    if (!session.sessionId) return { ok: false, error: 'invalid_request', message: 'a session needs an id' };
    this.sessions.set(session.sessionId, session);
    this.log('session-bound', session.sessionId);
    return { ok: true, session };
  }

  /** The session for one id, or null. */
  session(sessionId) {
    return this.sessions.get(String(sessionId ?? '')) ?? null;
  }

  /** Every started session, in insertion order. */
  started() {
    return [...this.sessions.values()].filter((session) => session.started === true);
  }

  /**
   * Ends one session and every execution it owns.
   *
   * @returns {{removed: boolean, ended: string[]}} the executions that were cancelled
   */
  unbind(sessionId) {
    const key = String(sessionId ?? '');
    const session = this.sessions.get(key) ?? null;
    const ended = [];
    for (const [executionId, execution] of this.executions.entries()) {
      if (execution.sessionId !== key) continue;
      execution.dispose('session_ended');
      this.executions.delete(executionId);
      ended.push(executionId);
    }
    this.sessions.delete(key);
    for (const [pageKey, page] of this.pages.entries()) {
      if (page.sessionId === key) this.pages.delete(pageKey);
    }
    for (const [tabId, owner] of this.claims.entries()) {
      if (owner === key) this.claims.delete(tabId);
    }
    this.opened.delete(key);
    if (session) this.log('session-ended', key);
    return { removed: session !== null, ended };
  }

  /** Registers one execution. A duplicate id is refused rather than overwritten. */
  add(execution) {
    if (!execution || !isText(execution.id)) {
      return { ok: false, error: 'invalid_request', message: 'an execution needs an id' };
    }
    if (this.executions.has(execution.id)) {
      return { ok: false, error: 'duplicate_ignored', message: 'that execution id is already live' };
    }
    this.executions.set(execution.id, execution);
    return { ok: true, execution };
  }

  /** The execution for one id, or null. */
  execution(executionId) {
    return this.executions.get(String(executionId ?? '')) ?? null;
  }

  /** Drops one execution (its own dispose already ran). */
  drop(executionId) {
    return this.executions.delete(String(executionId ?? ''));
  }

  /** Every live execution for one tab, optionally one frame. */
  executionsIn(tabId, frameId = null) {
    return [...this.executions.values()].filter(
      (execution) =>
        execution.tabId === Number(tabId) && (frameId === null || execution.frameId === Number(frameId))
    );
  }

  /** Records which manifest page a tab is showing (diagnostics and the status snapshot). */
  notePage({ sessionId = null, tabId, pageId, url = null }) {
    if (!Number.isInteger(tabId) || !isText(pageId)) return null;
    const record = { sessionId, tabId, pageId: pageId.trim(), url: url ?? null };
    this.pages.set(`${tabId}:${pageId.trim()}`, record);
    return record;
  }

  /** The page record for one tab and page id, or null. */
  page(tabId, pageId) {
    return this.pages.get(`${Number(tabId)}:${String(pageId ?? '')}`) ?? null;
  }

  /** Claims one tab for one session (an `open`, a `start`, or a tab the extension created). */
  claim(tabId, sessionId) {
    if (!Number.isInteger(Number(tabId)) || !isText(sessionId)) return null;
    this.claims.set(Number(tabId), String(sessionId));
    return this.claims.get(Number(tabId));
  }

  /** The session that owns a tab, or null when no session claimed it. */
  owner(tabId) {
    return this.claims.get(Number(tabId)) ?? null;
  }

  /** Drops one tab's claim (the tab closed). */
  unclaim(tabId) {
    return this.claims.delete(Number(tabId));
  }

  /**
   * Records one tab that THIS RUNTIME opened for one session — the tab a `stop` closes.
   *
   * Only an integer id and a real session are recorded: an open the runtime cannot name is not a tab it may
   * later close.
   */
  markOpened(tabId, sessionId) {
    if (!Number.isInteger(Number(tabId)) || !isText(sessionId)) return null;
    const key = String(sessionId);
    if (!this.opened.has(key)) this.opened.set(key, new Set());
    this.opened.get(key).add(Number(tabId));
    return Number(tabId);
  }

  /** Every tab this runtime opened for one session, in open order. */
  openedBy(sessionId) {
    return [...(this.opened.get(String(sessionId ?? '')) ?? [])];
  }

  /** Every tab this runtime opened, whoever the session is: `{ tabId, sessionId }`. */
  openedTabs() {
    return [...this.opened.entries()].flatMap(([sessionId, tabs]) =>
      [...tabs].map((tabId) => ({ tabId, sessionId }))
    );
  }

  /** Forgets one tab an open recorded (it was closed, or it disappeared on its own). */
  forgetOpened(tabId) {
    const id = Number(tabId);
    for (const tabs of this.opened.values()) tabs.delete(id);
    return id;
  }

  /** Ends every execution and forgets every session (a stop, a disconnect, a payload replacement). */
  reset(reason = 'runtime_stopped') {
    const ended = [];
    for (const [executionId, execution] of this.executions.entries()) {
      execution.dispose(reason);
      ended.push(executionId);
    }
    this.executions.clear();
    this.sessions.clear();
    this.pages.clear();
    this.claims.clear();
    this.opened.clear();
    return { ok: true, ended };
  }

  /** The non-secret snapshot a status message and the options page carry. */
  state() {
    return {
      extensionId: this.extensionId,
      connectionId: this.connectionId,
      observing: this.observing === true,
      sessions: [...this.sessions.values()].map((session) => session.state()),
      executions: [...this.executions.values()].map((execution) => execution.state()),
      pages: [...this.pages.values()].map((page) => ({ ...page })),
      claims: [...this.claims.entries()].map(([tabId, sessionId]) => ({ tabId, sessionId })),
      opened: this.openedTabs()
    };
  }
}

export { Session };
