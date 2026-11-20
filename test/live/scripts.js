/**
 * THE PAYLOAD SCRIPTS — the real source the local server delivers and the extension evaluates in a page.
 *
 * They are ordinary page scripts written against `IFY`. Each one records what it saw into a page global, so
 * the suite can read the RESULT over CDP instead of trusting a status line.
 */

/** Every step is recorded, and a refusal records its own code: an error is evidence too. */
const RECORD = `
  window.__ifyLive = window.__ifyLive || { runs: 0, steps: [], order: [] };
  window.__ifyLive.runs += 1;
  window.__ifyLive.order.push('main');
  const step = (name, value) => { window.__ifyLive.steps.push({ name: name, value: value }); };
  const guard = async (name, fn) => {
    try { step(name, await fn()); }
    catch (error) { step(name + '.error', (error && error.code) || String((error && error.message) || error)); }
  };
`;

/** The main script: context, DOM, browser, variables, mailbox, an application event. */
export const MAIN = `${RECORD}
  await guard('context', () => IFY.context());
  await guard('dom.text', () => IFY.dom.text('#title'));
  await guard('dom.query', async () => (await IFY.dom.query('#email')).length);
  await guard('dom.fill', async () => {
    await IFY.dom.fill('#email', 'filled@example.com');
    return document.querySelector('#email').value;
  });
  await guard('dom.wait', () => IFY.dom.wait('#go', 5000));
  await guard('dom.click', async () => {
    await IFY.dom.click('#go');
    return (document.getElementById('out') || {}).textContent || null;
  });
  await guard('browser.url', () => IFY.browser.url());
  await guard('variables', () => IFY.variables.get('email'));
  await guard('mailbox', async () => {
    const list = await IFY.mailbox.get({ folder: 'inbox', limit: 3 });
    return { count: list.length, hasSubject: Boolean(list[0] && list[0].subject) };
  });
  await guard('event.send', () => IFY.event.send('live', { runs: window.__ifyLive.runs, page: location.pathname }));
  window.__ifyLive.ready = true;
`;

/** Runs after `main`: the manifest's order is observable. */
export const SECOND = `
  window.__ifyLive = window.__ifyLive || { runs: 0, steps: [], order: [] };
  window.__ifyLive.order.push('second');
  window.__ifyLive.second = true;
`;

/** Throws on purpose: the script after it must not run. */
export const FAILING = `
  window.__failRan = true;
  throw new Error('the failing script threw on purpose');
`;

/** No IFY at all: what the scripting fallback can still do when another debugger owns the tab. */
export const PLAIN = `
  window.__plain = { at: Date.now(), ify: typeof window.IFY, path: location.pathname };
`;

/**
 * Exercises the real CDP command set through IFY, and records each RESULT.
 *
 * Coordinates come from the page's own layout, so the mouse event is a real trusted click at a real point.
 */
export const TOOLS = `
  window.__tools = { results: {} };
  const r = window.__tools.results;
  const run = async (method, params) => {
    try { return await IFY.cdp.command(method, params); }
    catch (error) { return { error: (error && error.code) || String((error && error.message) || error) }; }
  };
  r['Page.enable'] = await run('Page.enable');
  r['Runtime.enable'] = await run('Runtime.enable');
  r['DOM.enable'] = await run('DOM.enable');
  const doc = await run('DOM.getDocument', { depth: 1 });
  r['DOM.getDocument'] = doc && doc.root ? { nodeId: doc.root.nodeId, childNodeCount: doc.root.childNodeCount ?? null } : doc;
  if (doc && doc.root) {
    r['DOM.querySelector'] = await run('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#title' });
  }
  const evaluated = await run('Runtime.evaluate', { expression: 'document.getElementById("title").textContent', returnByValue: true });
  r['Runtime.evaluate'] = evaluated && evaluated.result ? evaluated.result.value : evaluated;
  const shot = await run('Page.captureScreenshot', { format: 'png' });
  r['Page.captureScreenshot'] = shot && shot.data ? { base64Length: shot.data.length, prefix: shot.data.slice(0, 8) } : shot;
  // INPUT GOES TO A FOCUSED TAB. The extension opens tabs in the background, and Chrome does not deliver a
  // synthetic click to a background tab - Page.bringToFront is the real CDP fix, not a test hack.
  r['Page.bringToFront'] = await run('Page.bringToFront');
  await new Promise((resolve) => setTimeout(resolve, 400));
  const box = document.getElementById('go').getBoundingClientRect();
  const point = { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
  r['input.moved'] = await run('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none', pointerType: 'mouse' });
  r['input.pressed'] = await run('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
  r['input.released'] = await run('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  r['Input.dispatchMouseEvent'] = (document.getElementById('out') || {}).textContent || null;
  document.getElementById('email').focus();
  await run('Input.dispatchKeyEvent', { type: 'keyDown', key: 'x', code: 'KeyX', text: 'x', windowsVirtualKeyCode: 88 });
  await run('Input.dispatchKeyEvent', { type: 'keyUp', key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88 });
  r['Input.dispatchKeyEvent'] = document.querySelector('#email').value;
  r['Network.enable'] = await run('Network.enable');
  r['diagnostics'] = {
    hasFocus: document.hasFocus(),
    visibility: document.visibilityState,
    point: point,
    active: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null
  };
  await new Promise((resolve) => setTimeout(resolve, 300));
  r['done'] = true;
`;

/** A real Network subscription, a real request, and the events the payload actually received. */
export const NETWORK = `
  window.__net = { events: [], domain: null };
  const sub = await IFY.cdp.on('Network.requestWillBeSent', (params) => {
    window.__net.events.push((params && params.request && params.request.url) || null);
  });
  window.__net.subscription = sub && sub.id ? sub.id : null;
  window.__net.domain = await IFY.cdp.enabled('Network').then((v) => v && v.enabled).catch((e) => 'error:' + ((e && e.code) || e));
  await fetch('/asset?nonce=' + Date.now(), { cache: 'no-store' }).then((response) => response.text()).catch(() => null);
  await new Promise((resolve) => setTimeout(resolve, 800));
  window.__net.count = window.__net.events.length;
  window.__net.off = await sub.off().then(() => true).catch(() => false);
  window.__net.domainAfter = await IFY.cdp.enabled('Network').then((v) => v && v.enabled).catch(() => null);
  window.__net.done = true;
`;

/** `IFY.browser.navigate` — the engine's real `Page.navigate`. */
export const GOTO = `
  window.__goto = { before: location.pathname, target: location.origin + '/site/live?from=goto' };
  await IFY.browser.navigate(window.__goto.target);
`;

/** `IFY.browser.reload` — the engine's real `Page.reload`. */
export const RELOAD = `
  window.__reload = { at: Date.now() };
  await IFY.browser.reload(false);
`;

/** CDP needs no capability anymore; this script proves the page still cannot reach chrome.debugger itself. */
export const DENIED = `
  window.__denied = { attempts: {} };
  const attempt = async (name, fn) => {
    try { window.__denied.attempts[name] = { ok: true, value: await fn() }; }
    catch (error) { window.__denied.attempts[name] = { ok: false, code: (error && error.code) || String(error) }; }
  };
  await attempt('cdp.command', () => IFY.cdp.command('Network.enable'));
  await attempt('cdp.subscribe', () => IFY.cdp.on('Network.requestWillBeSent', () => {}));
  await attempt('allowlisted', () => IFY.cdp.command('Runtime.compileScript'));
  await attempt('debugger', () => window.chrome && window.chrome.debugger);
  window.__denied.done = true;
`;


