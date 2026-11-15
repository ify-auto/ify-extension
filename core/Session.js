/**
 * ONE SESSION, as the local server described it.
 *
 * A session is not an execution: it is the workflow context `start` bound to this instance. It owns the
 * variables and the event agreement the server sent, and every execution it produces inherits them.
 * Nothing here is invented: a session id and an execution id come from CONTROL `start`, which the local
 * server composed.
 */

import { isPlain, isText } from './Errors.js';

export class Session {
  constructor({ sessionId, executionId = null, variables = {}, agreement = [], pageId = null, url = null, pageTabId = null } = {}) {
    this.sessionId = String(sessionId ?? '');
    this.executionId = isText(executionId) ? executionId : null;
    this.variables = isPlain(variables) ? variables : {};
    this.agreement = Array.isArray(agreement) ? agreement.filter(isText) : [];
    this.pageId = isText(pageId) ? pageId.trim() : null;
    this.url = isText(url) ? url.trim() : null;
    /** The LOCAL SERVER's page key for this session — the value its authorization rule resolves a run by. */
    this.pageTabId = Number.isInteger(pageTabId) ? pageTabId : null;
    this.started = true;
    this.startedAt = new Date().toISOString();
    this.injections = 0;
  }

  /** Applies a CONTROL `config` update without losing what it did not mention. */
  update({ executionId, variables, agreement, pageId, url, pageTabId } = {}) {
    if (isText(executionId)) this.executionId = executionId;
    if (isPlain(variables)) this.variables = variables;
    if (Array.isArray(agreement)) this.agreement = agreement.filter(isText);
    if (isText(pageId)) this.pageId = pageId.trim();
    if (isText(url)) this.url = url.trim();
    if (Number.isInteger(pageTabId)) this.pageTabId = pageTabId;
    return this;
  }

  /** Whether the server's agreement allows one event type (the extension's own prefilter). */
  allows(type) {
    return isText(type) && this.agreement.includes(type.trim());
  }

  /** Ends the session. Every execution that belonged to it is cancelled by the Registry. */
  stop() {
    this.started = false;
    this.stoppedAt = new Date().toISOString();
    return this;
  }

  /** The non-secret snapshot a status message carries. */
  state() {
    return {
      sessionId: this.sessionId,
      executionId: this.executionId,
      pageId: this.pageId,
      url: this.url,
      pageTabId: this.pageTabId,
      started: this.started === true,
      agreement: [...this.agreement],
      injections: this.injections
    };
  }
}
