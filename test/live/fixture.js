/**
 * THE FIXTURES — a deterministic target site, and the main-server stand-in that serves one SIGNED payload.
 *
 * The main server is the ONLY stand-in in the live suite, exactly as it was in the old local Chrome
 * harness: the local server fetches, verifies and commits the payload for real (SHA-256 per script,
 * Ed25519 over the delivered hashes), and records the events it receives so the suite can prove an
 * application event actually left the browser.
 */

import { createServer as createHttpServer } from 'node:http';

import { sha256, signHashes } from './harness.js';

/** A small HTML page with elements the payload can find, click and fill. */
function pageHtml({ title = 'IFY live', heading = 'live', extra = '' } = {}) {
  return (
    '<!doctype html><html><head><meta charset="utf-8"><title>' +
    title +
    '</title></head><body>' +
    `<h1 id="title">${heading}</h1>` +
    '<p id="note">The payload runs here.</p>' +
    '<input id="email" type="text" value="">' +
    '<button id="go" type="button">go</button>' +
    '<div id="out"></div>' +
    extra +
    '<script>document.getElementById("go").addEventListener("click", function () {' +
    '  document.getElementById("out").textContent = "clicked";' +
    '});</script>' +
    '</body></html>'
  );
}

/**
 * THE TARGET SITE.
 *
 *   /live          the page the manifest matches and targets
 *   /other         a page the manifest does NOT match
 *   /redirect      a 302 to /live (a redirect must still end on the matched document)
 *   /spa           a page whose pushState changes the url without a commit
 *   /frame         a page with a same-process iframe loading /live
 */
export function createFixtureSite() {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status, body, type = 'text/html; charset=utf-8') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(body);
    };

    const p = url.pathname;
    if (p === '/site/live') return send(200, pageHtml({ heading: 'live' }));
    if (p === '/site/plain') return send(200, pageHtml({ title: 'plain', heading: 'plain' }));
    if (p === '/site/tools') return send(200, pageHtml({ title: 'tools', heading: 'tools' }));
    if (p === '/site/net') return send(200, pageHtml({ title: 'net', heading: 'net' }));
    if (p === '/site/denied') return send(200, pageHtml({ title: 'denied', heading: 'denied' }));
    if (p === '/site/goto') return send(200, pageHtml({ title: 'goto', heading: 'goto' }));
    if (p === '/site/reloadviaify') return send(200, pageHtml({ title: 'reload', heading: 'reload' }));
    if (p === '/site/reloadself') {
      return send(
        200,
        pageHtml({
          title: 'reloadself',
          heading: 'reloadself',
          extra:
            '<script>' +
            "  var n = Number(sessionStorage.getItem('ify-reload') || 0);" +
            "  sessionStorage.setItem('ify-reload', String(n + 1));" +
            '  if (n < 1) setTimeout(function () { location.reload(); }, 5000);' +
            '</script>'
        })
      );
    }
    if (p === '/site/live2') return send(200, pageHtml({ heading: 'live2' }));
    if (p === '/outside/page') return send(200, pageHtml({ title: 'outside', heading: 'outside' }));
    if (p === '/site/redirect') {
      res.writeHead(302, { location: '/site/live?case=redirect', 'cache-control': 'no-store' });
      return res.end();
    }
    if (p === '/site/spa') {
      return send(
        200,
        pageHtml({
          title: 'spa',
          heading: 'spa',
          extra:
            '<script>' +
            '  window.__spaGo = function (path) { history.pushState({}, "", path); };' +
            '  if (location.search.indexOf("auto=1") >= 0) {' +
            '    setTimeout(function () { history.pushState({}, "", "/site/spa/step2"); }, 900);' +
            '  }' +
            '</script>'
        })
      );
    }
    if (p === '/site/frame') {
      return send(
        200,
        pageHtml({ title: 'frame', heading: 'frame', extra: '<iframe id="inner" src="/site/live"></iframe>' })
      );
    }
    if (p === '/site/slow') {
      return setTimeout(() => send(200, pageHtml({ title: 'slow', heading: 'slow' })), 600);
    }
    // THE EVENT-CONTRACT PAGES. The diagnostic payload's own `match` is the BLS host; a deterministic
    // offline run serves a url that CONTAINS that host (the documented substring rule), plus the page an
    // event probe script runs on. Both are ordinary fixture documents.
    if (p.startsWith('/blsinternational.com')) {
      return send(200, pageHtml({ title: 'BLS diagnostic', heading: 'diagnostic' }));
    }
    if (p === '/ify-event-probe') {
      return send(200, pageHtml({ title: 'event probe', heading: 'event probe' }));
    }
    if (p === '/asset') return send(200, '{"ok":true}', 'application/json');
    return send(404, 'not found', 'text/plain; charset=utf-8');
  });
  return {
    server,
    listen: (port) => new Promise((resolveListen) => server.listen(port, '127.0.0.1', resolveListen)),
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
    url: (path = '/live') => `http://127.0.0.1:${server.address().port}${path}`
  };
}

/**
 * THE MAIN-SERVER STAND-IN.
 *
 * It serves exactly one payload and records every event the local server forwards. The payload's manifest,
 * scripts and hashes are the real wire shape; the signature is a REAL Ed25519 signature over the delivered
 * hashes, made with a keypair this suite generates and gives to the local server as `trustedKeys`.
 */
export function createStubMain(state = {}) {
  state.events = Array.isArray(state.events) ? state.events : [];
  const server = createHttpServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;

    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (req.method === 'POST' && req.url === '/api/client/register') {
      return json(200, { ok: true, registered: true, profile: 'PROF-LIVE-TEST-01' });
    }
    if (req.method === 'GET' && req.url === '/api/client') {
      return json(200, {
        ok: true,
        profile: { id: 'PROF-LIVE-TEST-01', fingerprint: 'live:test', status: 'active' },
        access: { key: 'BLS-LIVE-TEST-KEY', expires: '2030-01-01T00:00:00.000Z', status: 'active' },
        owner: { id: 'OWN-LIVE-TEST-01', status: 'active' }
      });
    }
    if (req.method === 'GET' && String(req.url).startsWith('/api/payload/')) {
      return json(200, { ok: true, payload: state.payload });
    }
    if (req.method === 'POST' && req.url === '/api/event') {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      state.events.push({ at: new Date().toISOString(), body: parsed });
      return json(201, { ok: true, event: { id: 'EVNT-LIVE-TEST-0001', ...(parsed ?? {}) } });
    }
    return json(404, { ok: false, error: 'not_found', message: 'the stub main server serves payloads and events' });
  });

  return {
    server,
    state,
    get events() {
      return state.events;
    },
    listen: (port) => new Promise((resolveListen) => server.listen(port, '127.0.0.1', resolveListen)),
    close: () => new Promise((resolveClose) => server.close(resolveClose))
  };
}

/**
 * Builds ONE signed payload package.
 *
 * @param {object} input
 * @param {string} input.id
 * @param {string} input.version
 * @param {object} input.manifest
 * @param {Record<string,string>} input.scripts
 * @param {import('node:crypto').KeyObject} input.privateKey
 */
export function buildPayload({ id, version, manifest, scripts, privateKey }) {
  const hashes = {};
  for (const [name, source] of Object.entries(scripts)) hashes[name] = sha256(source);
  // The server hashes the STORED manifest FILE, so this entry is authenticated but not recomputed by the
  // client — exactly the documented contract.
  hashes['manifest.json'] = sha256(JSON.stringify({ ...manifest, id, version }));
  const delivery = signHashes(hashes, privateKey);
  return {
    manifest: { ...manifest, id, version },
    scripts,
    hashes,
    meta: { signature: { token: 'live-source', delivery } }
  };
}


