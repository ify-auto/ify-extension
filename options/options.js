/**
 * THE OPTIONS PAGE — a reader, and three deliberate actions.
 *
 * It talks to the runtime with `chrome.runtime.sendMessage` and never touches `chrome.debugger`, the socket
 * or storage itself. Everything it shows comes from `Runtime.status()`, which is the same snapshot a status
 * message on the EVENT endpoint carries.
 */

const $ = (id) => document.getElementById(id);

let latest = null;

/** One request to the worker. */
function ask(use, extra = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ __ify: true, use, ...extra }, (answer) => {
      resolve(answer ?? { ok: false, error: 'no answer' });
    });
  });
}

const value = (input) => (typeof input === 'string' && input ? input : '—');

function render(status, config) {
  latest = status;
  const rows = [
    ['Runtime state', value(status?.state)],
    ['Extension id', value(status?.extensionId)],
    ['Connection', value(status?.connectionId)],
    ['Socket', status?.socket?.connected ? `connected (${status.socket.sent} sent, ${status.socket.received} received)` : 'disconnected'],
    ['Last socket error', value(status?.socket?.error)],
    ['Payload', `${value(status?.payload?.payloadId)}@${value(status?.payload?.version)} (${value(status?.payload?.state)})`],
    ['Observing', status?.observer?.observing ? 'yes' : 'no'],
    ['Sessions', (status?.registry?.sessions ?? []).map((entry) => entry.sessionId).join(', ') || '—'],
    ['Executions', (status?.injector?.executions ?? []).join(', ') || '—'],
    ['Debugger tabs', (status?.debugger?.attached ?? []).map((entry) => `${entry.tabId} (${entry.leases})`).join(', ') || '—'],
    ['CDP domains', (status?.domains ?? []).map((entry) => `${entry.target}: ${entry.domains.map((d) => d.domain).join('/')}`).join('; ') || 'none'],
    ['Pending requests', String(status?.dispatcher?.pending?.length ?? 0)],
    ['Last status', value(status?.dispatcher?.lastStatus?.state)],
    ['Address', value(config?.url)],
    ['Label', value(config?.label)]
  ];
  const list = $('state');
  list.textContent = '';
  for (const [key, text] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    dd.textContent = text;
    list.append(dt, dd);
  }

  const log = Array.isArray(status?.log) ? status.log.slice(-20).reverse() : [];
  $('log').textContent = log.length
    ? log.map((line) => `${line.at}  ${line.step}${line.detail ? ` — ${line.detail}` : ''}`).join('\n')
    : '(nothing yet)';
}

async function refresh() {
  const answer = await ask('status');
  if (answer?.ok === true) {
    render(answer.status, answer.config);
    if (document.activeElement !== $('url')) $('url').value = answer.config?.url ?? '';
    if (document.activeElement !== $('label')) $('label').value = answer.config?.label ?? '';
  } else {
    $('log').textContent = `status unavailable: ${answer?.error ?? 'unknown'}`;
  }
  return answer;
}

$('save').addEventListener('click', async () => {
  await ask('url', { url: $('url').value });
  await ask('label', { label: $('label').value });
  await refresh();
});

$('connect').addEventListener('click', async () => {
  await ask('connect');
  await refresh();
});

$('sync').addEventListener('click', async () => {
  const answer = await ask('sync');
  $('log').textContent = JSON.stringify(answer, null, 2);
  await refresh();
});

$('stop').addEventListener('click', async () => {
  await ask('stop');
  await refresh();
});

$('forget').addEventListener('click', async () => {
  await ask('forget');
  await refresh();
});

refresh();
setInterval(refresh, 3000);

export { latest };
