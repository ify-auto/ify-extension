/**
 * PAGE OPERATIONS — DOM and navigation, performed through CDP in the execution's OWN context.
 *
 * Every expression here runs with `Runtime.evaluate` against the `executionContextId` recorded when the
 * script started. That is what makes a DOM read belong to one document: a navigation destroys the context,
 * the evaluation fails, and the runtime reports `execution_stale` instead of touching the next document
 * with the previous page's identifiers.
 *
 * Nothing here is exposed to the page as a privilege: a payload already runs in that document, so a DOM
 * query is not a privilege escalation — an unrestricted CDP command would be, which is why that lives
 * behind `IFY.cdp` and a manifest capability.
 */

import { IFYError } from '../core/Errors.js';
import { ERRORS } from '../core/Protocol.js';

/** The expression that describes elements (never their full markup: a status message stays small). */
const DESCRIBE =
  "function (element, index) {" +
  "  var text = (element.innerText || element.textContent || '').trim().replace(/\\s+/g, ' ');" +
  "  var rect = element.getBoundingClientRect ? element.getBoundingClientRect() : { width: 0, height: 0 };" +
  '  return {' +
  '    index: index,' +
  "    tag: element.tagName ? element.tagName.toLowerCase() : null," +
  '    id: element.id || null,' +
  "    class: element.className && typeof element.className === 'string' ? element.className : null," +
  "    name: element.getAttribute ? element.getAttribute('name') : null," +
  "    type: element.getAttribute ? element.getAttribute('type') : null," +
  '    text: text.slice(0, 200),' +
  '    visible: rect.width > 0 && rect.height > 0' +
  '  };' +
  '}';

export class Page {
  /**
   * @param {object} options
   * @param {object} options.engine - the CDP Engine
   * @param {object} options.targets - the Targets tracker
   * @param {object} options.tabs - the Tabs helper
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ engine, targets, tabs, log = () => {} }) {
    this.engine = engine;
    this.targets = targets;
    this.tabs = tabs;
    this.log = log;
  }

  /** The CDP child session for an execution's frame, or null. */
  attach(execution) {
    return this.targets?.session?.(execution.tabId, execution.frameId)?.sessionId ?? null;
  }

  /** One `Runtime.evaluate`, with exception details turned into a structured refusal. */
  async evaluate(execution, expression, extra = {}) {
    if (execution?.ended === true) throw new IFYError(ERRORS.execution_stale, 'this execution has ended');
    const contextId = execution?.contextId;
    if (contextId === null || contextId === undefined) {
      throw new IFYError(ERRORS.execution_stale, 'this execution has no live document context');
    }
    const answer = await this.engine.send(
      execution.tabId,
      'Runtime.evaluate',
      { expression, contextId, returnByValue: true, userGesture: true, awaitPromise: false, ...extra },
      this.attach(execution)
    );
    if (answer?.exceptionDetails) {
      const details = answer.exceptionDetails;
      const text = details.exception?.description ?? details.text ?? 'the expression failed';
      throw new IFYError(ERRORS.script_failed, String(text).slice(0, 400));
    }
    return answer?.result?.value ?? null;
  }

  /** The document url, as the page itself sees it. */
  async url(execution) {
    return this.evaluate(execution, 'location.href');
  }

  /** Descriptors for every element matching a selector. */
  async query(execution, selector) {
    const wanted = JSON.stringify(String(selector));
    const expression =
      '(() => {' +
      `  const describe = ${DESCRIBE};` +
      `  const found = Array.from(document.querySelectorAll(${wanted})).slice(0, 50);` +
      '  return found.map(describe);' +
      '})()';
    return (await this.evaluate(execution, expression)) ?? [];
  }

  /** The first matching element's text, or null. */
  async text(execution, selector) {
    const wanted = JSON.stringify(String(selector));
    return this.evaluate(
      execution,
      '(() => {' +
        `  const element = document.querySelector(${wanted});` +
        '  if (!element) return null;' +
        "  return ((element.innerText || element.textContent || '').trim().replace(/\\s+/g, ' ')).slice(0, 1000);" +
        '})()'
    );
  }

  /** Clicks the first matching element. */
  async click(execution, selector) {
    const wanted = JSON.stringify(String(selector));
    const clicked = await this.evaluate(
      execution,
      '(() => {' +
        `  const element = document.querySelector(${wanted});` +
        '  if (!element) return false;' +
        "  if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center' });" +
        '  element.click();' +
        '  return true;' +
        '})()'
    );
    if (clicked !== true) throw new IFYError(ERRORS.invalid_request, `no element matches "${selector}"`);
    return { ok: true, selector, clicked: true };
  }

  /** Sets a form control's value and announces the change the way a user action would. */
  async fill(execution, selector, value) {
    const wanted = JSON.stringify(String(selector));
    const text = JSON.stringify(String(value ?? ''));
    const filled = await this.evaluate(
      execution,
      '(() => {' +
        `  const element = document.querySelector(${wanted});` +
        '  if (!element) return false;' +
        `  const next = ${text};` +
        "  if ('value' in element) {" +
        '    const prototype = Object.getPrototypeOf(element);' +
        "    const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, 'value');" +
        '    if (descriptor && typeof descriptor.set === \'function\') descriptor.set.call(element, next);' +
        '    else element.value = next;' +
        '  } else {' +
        '    element.textContent = next;' +
        '  }' +
        "  element.dispatchEvent(new Event('input', { bubbles: true }));" +
        "  element.dispatchEvent(new Event('change', { bubbles: true }));" +
        '  return true;' +
        '})()'
    );
    if (filled !== true) throw new IFYError(ERRORS.invalid_request, `no element matches "${selector}"`);
    return { ok: true, selector, filled: true };
  }

  /** Waits until an element exists (the page polls; the worker stays free). */
  async wait(execution, selector, timeoutMs = 15000) {
    const wanted = JSON.stringify(String(selector));
    const limit = Math.max(1000, Number(timeoutMs) || 15000);
    const found = await this.evaluate(
      execution,
      '(async () => {' +
        `  const deadline = Date.now() + ${limit};` +
        '  while (Date.now() < deadline) {' +
        `    if (document.querySelector(${wanted})) return true;` +
        '    await new Promise((resolve) => setTimeout(resolve, 100));' +
        '  }' +
        '  return false;' +
        '})()',
      { awaitPromise: true }
    );
    if (found !== true) {
      throw new IFYError(ERRORS.invalid_request, `"${selector}" did not appear within ${limit} ms`);
    }
    return { ok: true, selector, appeared: true };
  }

  /** Navigates the execution's own tab (CDP `Page.navigate`). */
  async navigate(execution, url) {
    const answer = await this.engine.send(
      execution.tabId,
      'Page.navigate',
      { url },
      this.targets?.session?.(execution.tabId, execution.frameId)?.sessionId ?? null
    );
    return { ok: true, tabId: execution.tabId, url, frameId: answer?.frameId ?? null };
  }

  /** Reloads the execution's own tab. */
  async reload(execution, ignoreCache = false) {
    await this.engine.send(execution.tabId, 'Page.reload', { ignoreCache: ignoreCache === true });
    return { ok: true, tabId: execution.tabId, reloaded: true };
  }
}

