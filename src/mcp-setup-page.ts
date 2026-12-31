const header = `<header class="topbar">
  <div class="brand">
    <svg aria-hidden="true" viewBox="0 0 160 160" width="28" height="28">
      <rect width="160" height="160" rx="26" fill="#245CAA"/>
      <circle cx="45" cy="52" r="7" fill="#8DBAFF"/>
      <g fill="#FFFFFF"><circle cx="45" cy="80" r="6"/><circle cx="45" cy="108" r="6"/></g>
      <path d="M66 52H117 M66 80H117 M66 108H101" fill="none" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round"/>
    </svg>
    <span>PlainDo</span><span class="product">MCP</span>
  </div>
</header>`;

function page(title: string, script: string, content: string) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PlainDo MCP · ${title}</title><link rel="stylesheet" href="/setup.css"><link rel="stylesheet" href="/settings.css">
<script src="/${script}.js" defer></script></head><body>
${header}
<main>${content}</main>
</body></html>`;
}

export const settingsPage = page('MCP settings', 'settings', `
  <h1>MCP settings</h1>
  <p class="intro">Manage the collection and calendars PlainDo MCP uses in chat.</p>
  <p id="status" role="status">Opening settings…</p>
  <nav id="settings-menu" class="settings-menu" aria-label="MCP settings" hidden>
    <a class="panel setting" id="collection-settings" href="/collection">
      <span><strong>Collection</strong><small>Use a local folder or connect to a WebDAV collection.</small></span>
      <span class="chevron" aria-hidden="true">›</span>
    </a>
    <a class="panel setting" id="calendar-settings" href="/calendar">
      <span><strong>Calendar</strong><small>Connect and manage your CalDAV accounts.</small></span>
      <span class="chevron" aria-hidden="true">›</span>
    </a>
  </nav>`);

export const settingsScript = String.raw`
'use strict';
const token = location.hash.slice(1);
const status = document.getElementById('status');
if (/^[a-f0-9]{64}$/u.test(token)) {
  document.getElementById('collection-settings').href = '/collection#' + token;
  document.getElementById('calendar-settings').href = '/calendar#' + token;
  document.getElementById('settings-menu').hidden = false;
  status.textContent = '';
} else {
  status.textContent = 'Open a new settings link from chat.';
}
`;

export const collectionPage = page('Collection settings', 'collection', `
  <a id="settings-back" class="back-link" href="/settings" hidden>‹ Back to MCP settings</a>
  <h1>Collection settings</h1>
  <p class="intro">Choose where PlainDo MCP reads your GTD.txt lists.</p>
  <p id="status" role="status">Opening settings…</p>
  <form id="collection-form" autocomplete="off" hidden>
    <fieldset id="collection-controls" class="collection-controls" disabled>
      <fieldset class="panel source">
        <legend>Storage</legend>
        <div class="sources">
          <label class="choice">
            <input id="mode-local" type="radio" name="storage" value="local" checked>
            <span><strong>Local folder</strong><small>Lists on this device</small></span>
          </label>
          <label class="choice">
            <input id="mode-webdav" type="radio" name="storage" value="webdav">
            <span><strong>WebDAV</strong><small>Lists on a server</small></span>
          </label>
        </div>
      </fieldset>
      <section id="webdav" class="panel" aria-labelledby="webdav-title" hidden>
        <h2 id="webdav-title">Connect to WebDAV</h2>
        <fieldset id="webdav-fields" class="collection-controls" disabled>
          <label class="field">WebDAV URL
            <input id="endpoint" type="url" required maxlength="2048" placeholder="https://cloud.example.com/webdav/" spellcheck="false">
          </label>
          <div class="credentials">
            <label class="field">Username <input id="username" required maxlength="512" spellcheck="false"></label>
            <label class="field">Password or app password
              <input id="password" type="password" required autocomplete="new-password" maxlength="4096" aria-describedby="remember-hint">
            </label>
          </div>
          <label class="remember">
            <input id="remember-password" type="checkbox" aria-describedby="remember-hint">
            <span>Remember password on this device</span>
          </label>
          <p id="remember-hint" class="hint">Saved passwords use your system password store. Otherwise, your password is available only for the current MCP session.</p>
          <div class="actions"><button type="submit" class="primary">Test connection</button></div>
        </fieldset>
        <p class="hint next">This checks read access. You can choose a collection once the connection is verified.</p>
        <section id="collection-picker" hidden aria-labelledby="collection-title">
          <h2 id="collection-title">Choose a collection</h2>
          <label class="field">Collection folder <select id="collection-choice"></select></label>
          <div class="actions collection-actions">
            <button type="button" class="primary" id="save">Use this collection</button>
            <button type="button" class="outlined" id="browse">Open folder</button>
            <button type="button" id="parent" hidden>Previous folder</button>
          </div>
          <p class="hint next">MCP can read this collection, add items to Inbox and edit individual records after approval.</p>
        </section>
      </section>
      <section id="local" class="panel" aria-labelledby="local-title">
        <h2 id="local-title">Use a local folder</h2>
        <p class="hint">Use the local folder already configured in your MCP client.</p>
        <button type="button" class="outlined" id="use-local">Use local folder</button>
      </section>
      <div class="actions footer"><button type="button" id="cancel">Cancel setup</button></div>
    </fieldset>
  </form>`);

export const collectionSetupScript = String.raw`
'use strict';
const byId = (id) => document.getElementById(id);
const form = byId('collection-form');
const controls = byId('collection-controls');
const back = byId('settings-back');
const status = byId('status');
const local = byId('mode-local');
const webdav = byId('mode-webdav');
const fields = byId('webdav-fields');
const endpoint = byId('endpoint');
const username = byId('username');
const password = byId('password');
const remember = byId('remember-password');
const picker = byId('collection-picker');
const choice = byId('collection-choice');
const save = byId('save');
const browse = byId('browse');
const parent = byId('parent');
let token = location.hash.slice(1);
let busy = false;
let folders = [];
history.replaceState(null, '', '/collection');

function say(message, error = false) {
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}

function showMode() {
  byId('local').hidden = !local.checked;
  byId('webdav').hidden = !webdav.checked;
  fields.disabled = !webdav.checked;
  if (!webdav.checked) password.value = '';
}

function setToken(next) {
  if (typeof next !== 'string' || !/^[a-f0-9]{64}$/u.test(next)) return;
  token = next;
  back.href = '/settings#' + token;
  back.hidden = false;
}

async function post(operation, values = {}) {
  const response = await fetch('/collection-session', {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
    body: JSON.stringify({ operation, ...values }),
  });
  const result = await response.json();
  setToken(result.token);
  if (!response.ok) throw new Error(result.message || 'This settings session is unavailable.');
  return result;
}

async function run(action) {
  if (busy) return;
  busy = true;
  controls.disabled = true;
  form.setAttribute('aria-busy', 'true');
  let focus;
  try { focus = await action(); }
  catch (error) { say(error instanceof Error ? error.message : 'Settings could not be updated.', true); }
  finally {
    busy = false;
    controls.disabled = false;
    form.removeAttribute('aria-busy');
  }
  focus?.focus();
}

function updateChoice() {
  save.disabled = !choice.value;
  browse.disabled = !choice.value || choice.selectedIndex === 0;
}

function renderChoices(result) {
  choice.replaceChildren();
  for (const entry of result.collections ?? []) {
    if (typeof entry.id !== 'string' || !entry.id || typeof entry.name !== 'string') continue;
    const option = document.createElement('option');
    option.value = entry.id;
    option.textContent = entry.name;
    choice.append(option);
  }
  updateChoice();
  picker.hidden = false;
  parent.hidden = folders.length === 0;
}

function resultMessage(result, fallback) {
  if (result.cleanupPending) return (result.message || fallback) + ' A saved password could not yet be removed from the system password store.';
  return result.message || fallback;
}

function finish(result, fallback) {
  password.value = '';
  choice.replaceChildren();
  form.hidden = true;
  say(resultMessage(result, fallback));
}

for (const mode of [local, webdav]) mode.addEventListener('change', showMode);
choice.addEventListener('change', updateChoice);
fields.addEventListener('input', () => {
  choice.replaceChildren();
  picker.hidden = true;
  folders = [];
});
back.addEventListener('click', (event) => {
  if (busy) event.preventDefault();
  else password.value = '';
});
window.addEventListener('pagehide', () => { password.value = ''; });

form.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!webdav.checked) return;
  void run(async () => {
    const values = {
      endpoint: endpoint.value.trim(), username: username.value.trim(),
      password: password.value, rememberPassword: remember.checked,
    };
    password.value = '';
    say('Testing WebDAV read access…');
    const result = await post('test', values);
    folders = [];
    renderChoices(result);
    say(resultMessage(result, choice.value ? 'Read access verified. Choose a collection.' : 'No collections were found.'));
    if (choice.value) return choice;
  });
});

browse.addEventListener('click', () => {
  if (!choice.value) return;
  const collectionId = choice.value;
  const current = choice.options[0]?.value;
  if (!current || current === collectionId) return;
  void run(async () => {
    const result = await post('browse', { collectionId });
    folders.push(current);
    renderChoices(result);
    say(resultMessage(result, 'Choose this folder or open a subfolder.'));
    if (choice.value) return choice;
  });
});

parent.addEventListener('click', () => {
  const collectionId = folders.at(-1);
  if (!collectionId) return;
  void run(async () => {
    const result = await post('browse', { collectionId });
    folders.pop();
    renderChoices(result);
    say(resultMessage(result, 'Choose this folder or open a subfolder.'));
    if (choice.value) return choice;
  });
});

save.addEventListener('click', () => {
  if (choice.value) void run(async () => finish(await post('save', { collectionId: choice.value }), 'Collection saved. Return to chat.'));
});
byId('use-local').addEventListener('click', () => {
  void run(async () => finish(await post('use_local'), 'Local folder selected. Return to chat.'));
});
byId('cancel').addEventListener('click', () => {
  password.value = '';
  void run(async () => finish(await post('cancel'), 'Setup cancelled. Return to chat.'));
});

if (!/^[a-f0-9]{64}$/u.test(token)) say('Open a new settings link from chat.', true);
else void run(async () => {
  const result = await post('claim');
  setToken(token);
  const sameAccount = !result.suggestedEndpoint || result.suggestedEndpoint === result.endpoint;
  webdav.checked = result.mode === 'webdav' || !!result.suggestedEndpoint;
  local.checked = !webdav.checked;
  endpoint.value = result.suggestedEndpoint || result.endpoint || '';
  username.value = sameAccount ? result.username || '' : '';
  remember.checked = sameAccount && result.rememberPassword === true;
  showMode();
  if (result.collections?.length) renderChoices(result);
  form.hidden = false;
  say(resultMessage(result, ''));
});
`;

export const settingsStyle = `
.collection-controls { border: 0; margin: 0; padding: 0; min-width: 0; }
.source { margin: 0 0 18px; min-width: 0; }
.source legend { padding: 0 5px; font-size: .9rem; font-weight: 650; }
.sources, .credentials { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.choice {
  display: flex; align-items: flex-start; gap: 11px; border: 1px solid var(--control-line);
  border-radius: 6px; padding: 12px; cursor: pointer;
}
.choice:has(:checked) { border-color: var(--accent); background: var(--hover); }
.choice input[type=radio] { width: 18px; min-height: 18px; height: 18px; padding: 0; margin: 3px 0 0; accent-color: var(--accent); }
.choice strong, .choice small { display: block; }
.choice small { margin-top: 2px; color: var(--quiet); font-size: .85rem; }
.remember { margin-top: 15px; }
.next { margin: 12px 0 0; }
#collection-picker { border-top: 1px solid var(--line); margin-top: 16px; padding-top: 16px; }
.collection-actions { margin-top: 12px; }
@media (max-width: 530px) { .sources, .credentials { grid-template-columns: 1fr; } }
.back-link { display: inline-block; margin-bottom: 16px; color: var(--accent); text-decoration: none; }
.back-link:hover { text-decoration: underline; }
.settings-menu { display: grid; gap: 12px; }
.setting {
  display: flex; justify-content: space-between; align-items: center; gap: 18px;
  margin: 0; color: inherit; text-decoration: none;
}
.setting:hover { background: var(--hover); border-color: var(--control-line); }
.setting strong { display: block; font-size: 1.1rem; }
.setting small { display: block; margin-top: 4px; color: var(--quiet); font-size: .9rem; }
.chevron { color: var(--accent); font-size: 26px; line-height: 1; }
`;
