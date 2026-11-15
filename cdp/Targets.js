/**
 * TARGET AND FRAME TRACKING — what CDP says the browser currently looks like.
 *
 * A "document" is `tabId + frameId + loaderId`. That triple is what makes injection idempotent: the same
 * document is injected once, and a navigation (a new `loaderId`) is a NEW document that may be injected
 * again — which is exactly what a redirect, a reload or a repeated navigation is.
 *
 * The tracker only records what CDP reports. It never enables a domain: the events arrive because the
 * Injector acquired `Runtime`/`Page` for its own lease, and they stop when that lease is released.
 */

const DEFAULT_FRAME_ID = '0';

export class Targets {
  /**
   * @param {object} options
   * @param {object} options.engine - the CDP Engine
   * @param {(step: string, detail?: any) => any} [options.log]
   */
  constructor({ engine, log = () => {} }) {
    this.engine = engine;
    this.log = log;
    /** tabId -> { url, frames: Map, contexts: Map, sessions: Map } */
    this.targets = new Map();
    this.unsubscribe = null;
  }

  /** Starts tracking; idempotent. */
  install() {
    if (this.unsubscribe !== null) return this;
    this.unsubscribe = this.engine.onEvent((event) => this.handle(event));
    this.engine.onDetach(({ tabId }) => this.forget(tabId));
    return this;
  }

  /** Stops tracking (a runtime stop). */
  dispose() {
    if (typeof this.unsubscribe === 'function') this.unsubscribe();
    this.unsubscribe = null;
    this.targets.clear();
  }

  /** The record for one tab, created on demand. */
  record(tabId) {
    const id = Number(tabId);
    let record = this.targets.get(id);
    if (!record) {
      record = { tabId: id, url: null, frames: new Map(), contexts: new Map(), sessions: new Map() };
      this.targets.set(id, record);
    }
    return record;
  }

  /** Applies one CDP event. Unknown events are ignored (they belong to a listener, not to the tracker). */
  handle({ tabId, method, params, sessionId = null }) {
    const id = Number(tabId);
    if (!Number.isInteger(id)) return;
    const record = this.record(id);

    if (method === 'Page.frameNavigated' && params?.frame) {
      const frame = params.frame;
      if (typeof frame.id !== 'string') return;
      record.frames.set(frame.id, {
        id: frame.id,
        url: frame.url ?? frame.urlFragment ?? null,
        loaderId: frame.loaderId ?? null,
        parentId: frame.parentId ?? null,
        sessionId: sessionId ?? null
      });
      if (frame.id === DEFAULT_FRAME_ID || frame.parentId === undefined || frame.parentId === null) {
        record.url = frame.url ?? record.url;
      }
      return;
    }

    if (method === 'Page.frameAttached' && params?.frameId) {
      record.frames.set(params.frameId, {
        id: params.frameId,
        url: null,
        loaderId: null,
        parentId: params.parentFrameId ?? null,
        sessionId: sessionId ?? null
      });
      return;
    }

    if (method === 'Page.frameDetached' && params?.frameId) {
      record.frames.delete(params.frameId);
      for (const [contextId, context] of record.contexts.entries()) {
        if (context.frameId === params.frameId) record.contexts.delete(contextId);
      }
      return;
    }

    if (method === 'Runtime.executionContextCreated' && params?.context) {
      const context = params.context;
      if (context.id === undefined || context.id === null) return;
      record.contexts.set(context.id, {
        id: context.id,
        frameId: context.auxData?.frameId ?? null,
        isDefault: context.auxData?.isDefault === true,
        origin: context.origin ?? null,
        name: context.name ?? null,
        sessionId: sessionId ?? null
      });
      return;
    }

    if (method === 'Runtime.executionContextDestroyed') {
      const contextId = params?.executionContextId;
      if (contextId !== undefined) record.contexts.delete(contextId);
      return;
    }

    if (method === 'Runtime.executionContextsCleared') {
      record.contexts.clear();
      return;
    }

    if (method === 'Target.attachedToTarget' && params?.sessionId) {
      record.sessions.set(params.sessionId, {
        sessionId: params.sessionId,
        targetId: params.targetInfo?.targetId ?? null,
        type: params.targetInfo?.type ?? null,
        url: params.targetInfo?.url ?? null,
        frameId: params.targetInfo?.targetId ?? null
      });
      return;
    }

    if (method === 'Target.detachedFromTarget' && params?.sessionId) {
      record.sessions.delete(params.sessionId);
    }
  }

  /** The frame record, or null. */
  frame(tabId, frameId = DEFAULT_FRAME_ID) {
    return this.record(tabId).frames.get(String(frameId)) ?? null;
  }

  /**
   * THE MAIN FRAME of a tab, as CDP names it.
   *
   * CDP frame ids are protocol identifiers (a long hex string), NOT the small numeric frame id
   * `chrome.webNavigation` reports — where `0` means "the main frame". This is the mapping between the two
   * worlds, and it is why an execution context could never be found by asking for frame `"0"`.
   */
  main(tabId) {
    const record = this.targets.get(Number(tabId));
    if (!record) return null;
    for (const frame of record.frames.values()) {
      if (frame.parentId === undefined || frame.parentId === null) return frame;
    }
    return record.frames.get(DEFAULT_FRAME_ID) ?? null;
  }

  /** The CDP frame a runtime frame marker names: `0` (or null) is the main frame. */
  frameById(tabId, frameId) {
    const wanted = frameId === null || frameId === undefined || frameId === '' ? DEFAULT_FRAME_ID : String(frameId);
    if (wanted === DEFAULT_FRAME_ID) return this.main(tabId);
    return this.targets.get(Number(tabId))?.frames.get(wanted) ?? null;
  }

  /** The loader id of one frame (the document identity), or null when it is not known yet. */
  loader(tabId, frameId = DEFAULT_FRAME_ID) {
    const frame = this.frameById(tabId, frameId) ?? this.frame(tabId, frameId);
    return frame?.loaderId ?? null;
  }

  /** The default execution context of one frame, or null. */
  context(tabId, frameId = DEFAULT_FRAME_ID) {
    const record = this.record(tabId);
    const resolved = this.frameById(tabId, frameId)?.id ?? String(frameId ?? DEFAULT_FRAME_ID);
    const wanted = String(resolved);
    for (const context of record.contexts.values()) {
      if (context.frameId === wanted && context.isDefault === true) return context;
    }
    for (const context of record.contexts.values()) {
      if (context.frameId === wanted) return context;
    }
    return null;
  }

  /** One execution context by id, or null. */
  contextOf(tabId, contextId) {
    if (contextId === undefined || contextId === null) return null;
    return this.record(tabId).contexts.get(contextId) ?? null;
  }

  /** A flattened child session for a frame (an out-of-process iframe), or null. */
  session(tabId, frameId) {
    const record = this.record(tabId);
    const wanted = String(frameId);
    for (const session of record.sessions.values()) {
      if (session.frameId === wanted) return session;
    }
    return null;
  }

  /** The page url of a tab, as CDP reported it. */
  url(tabId) {
    return this.targets.get(Number(tabId))?.url ?? null;
  }

  /** Records the frame tree `Page.getFrameTree` returned, so a document id exists before events arrive. */
  note(tabId, tree) {
    const record = this.record(tabId);
    const walk = (frameTree) => {
      const frame = frameTree?.frame;
      if (!frame || typeof frame.id !== 'string') return;
      record.frames.set(frame.id, {
        id: frame.id,
        url: frame.url ?? null,
        loaderId: frame.loaderId ?? null,
        parentId: frame.parentId ?? null,
        sessionId: null
      });
      if (frame.parentId === undefined || frame.parentId === null) record.url = frame.url ?? record.url;
      for (const child of Array.isArray(frameTree.childFrames) ? frameTree.childFrames : []) walk(child);
    };
    walk(tree);
    return record.frames;
  }

  /** Forgets one tab entirely (a detach, a closed tab, a stopped runtime). */
  forget(tabId) {
    return this.targets.delete(Number(tabId));
  }

  /** The options page's non-secret view. */
  state() {
    return [...this.targets.values()].map((record) => ({
      tabId: record.tabId,
      url: record.url,
      frames: [...record.frames.values()].map((frame) => ({
        id: frame.id,
        url: frame.url,
        loaderId: frame.loaderId,
        parentId: frame.parentId
      })),
      contexts: record.contexts.size,
      sessions: record.sessions.size
    }));
  }
}

