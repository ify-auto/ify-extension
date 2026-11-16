/**
 * PAGE — the BROWSER-LEVEL page commands, and nothing else.
 *
 * This class used to perform DOM reads and writes through `Runtime.evaluate`, which tied every `IFY.dom`
 * call to an attached debugger. The DOM now lives where the DOM is: the payload's own document, through
 * `runtime/Facade.js`. What stays here are the two commands that genuinely are browser-level, `Page.navigate`
 * and `Page.reload`, and the caller (`bridge/Frame.js`) is what acquires one CDP consumer around them.
 */

export class Page {
  /**
   * @param {object} options
   * @param {object} options.engine - the CDP Engine
   * @param {object} options.targets - the Targets tracker (`Targets`), for a flattened child session
   * @param {object} options.tabs - the Tabs helper
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ engine, targets, tabs, log = () => {} }) {
    this.engine = engine;
    this.targets = targets;
    this.tabs = tabs;
    this.log = log;
  }

  /** The CDP child session for an execution's frame, or null when it is the page target itself. */
  attach(execution) {
    return this.targets?.session?.(execution.tabId, execution.frameId)?.sessionId ?? null;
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

  /** Reloads the execution's own tab (CDP `Page.reload`). */
  async reload(execution, ignoreCache = false) {
    await this.engine.send(execution.tabId, 'Page.reload', { ignoreCache: ignoreCache === true });
    return { ok: true, tabId: execution.tabId, reloaded: true };
  }
}
