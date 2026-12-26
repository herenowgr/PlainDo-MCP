export const setupPage = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PlainDo-MCP calendar settings</title><link rel="stylesheet" href="/setup.css">
<script src="/setup.js" defer></script></head><body>
<header class="topbar">
  <div class="brand">
    <svg aria-hidden="true" viewBox="0 0 160 160" width="28" height="28">
      <rect width="160" height="160" rx="26" fill="#245CAA"/>
      <circle cx="45" cy="52" r="7" fill="#8DBAFF"/>
      <g fill="#FFFFFF"><circle cx="45" cy="80" r="6"/><circle cx="45" cy="108" r="6"/></g>
      <path d="M66 52H117 M66 80H117 M66 108H101" fill="none" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round"/>
    </svg>
    <span>PlainDo</span><span class="product">MCP</span>
  </div>
</header>
<main>
<a id="settings-back" hidden>‹ Back to MCP settings</a>
<h1>Calendar settings</h1>
<p class="intro">Connect the CalDAV calendars you want to use in chat.</p>
<p id="status" role="status">Opening settings…</p>
<div id="settings" hidden>
  <div id="accounts"></div>
  <form id="account" class="panel" hidden autocomplete="off" aria-labelledby="form-title">
    <h2 id="form-title">Connect a CalDAV account</h2>
    <label class="field">CalDAV URL <input name="endpoint" type="url" required maxlength="2048" placeholder="https://calendar.example.com" spellcheck="false"></label>
    <label class="field">Username <input name="username" required maxlength="512" spellcheck="false"></label>
    <label class="field">Password or app password
      <input name="password" type="password" autocomplete="new-password" maxlength="4096" aria-describedby="password-note">
    </label>
    <label class="remember">
      <input name="rememberPassword" type="checkbox" aria-describedby="password-note">
      <span>Remember password on this device</span>
    </label>
    <p id="password-note" class="hint">PlainDo-MCP uses your system password store when you remember a password. Otherwise it keeps the password for this session.</p>
    <div class="actions">
      <button class="primary">Test connection</button>
      <button type="button" id="close-account">Back to accounts</button>
    </div>
  </form>
  <div id="calendar-options" hidden>
    <button type="button" id="add" class="outlined">Add account</button>
    <label class="field">Default calendar for new events <select id="default"></select></label>
  </div>
  <div class="actions footer">
    <button id="save" class="primary" hidden>Save and close</button>
    <button id="cancel">Cancel setup</button>
  </div>
</div>
</main></body></html>`;

export const setupStyle = `
@font-face {
  font-family: Manrope; src: url("/manrope-700.woff2") format("woff2");
  font-weight: 700; font-display: swap;
}
@font-face {
  font-family: Inter; src: url("/inter-latin-wght-normal.woff2") format("woff2");
  font-weight: 100 900; font-display: swap;
  unicode-range: U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD;
}
@font-face {
  font-family: Inter; src: url("/inter-greek-wght-normal.woff2") format("woff2");
  font-weight: 100 900; font-display: swap;
  unicode-range: U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03FF;
}
:root {
  color-scheme: dark;
  font: 15px/1.5 Inter, system-ui, sans-serif;
  --bg: #18181b;
  --panel: #1e2128;
  --line: #39393f;
  --control-line: #777984;
  --text: #f2f2f4;
  --quiet: #b2b2bc;
  --accent: #a9c5ff;
  --hover: #27272c;
  --action: #3958a5;
  --action-hover: #4667b8;
  --error: #ff9aa6;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--bg); color: var(--text); }
h1, h2, p { margin: 0; }
.topbar { border-bottom: 1px solid var(--line); padding: 10px clamp(16px, 3vw, 32px); }
.brand { display: flex; align-items: center; gap: 8px; width: fit-content; font: 700 18px/1 Manrope, Inter, sans-serif; }
.product { color: var(--quiet); font: 500 13px/1 Inter, sans-serif; }
main { max-width: 660px; margin: 0 auto; padding: clamp(24px, 5vw, 48px) clamp(16px, 4vw, 32px); }
h1 { font-size: clamp(1.75rem, 5vw, 2.15rem); line-height: 1.2; letter-spacing: -.04em; font-weight: 700; }
h2 { font-size: 1.1rem; letter-spacing: -.015em; overflow-wrap: anywhere; }
.intro, .hint { color: var(--quiet); }
#settings-back { display: inline-block; margin-bottom: 16px; color: var(--accent); }
.intro { margin: 6px 0 22px; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: clamp(14px, 3vw, 22px); margin-bottom: 12px; }
.field { display: grid; gap: 5px; margin-top: 14px; font-size: .9rem; font-weight: 550; overflow-wrap: anywhere; }
.hint { margin: 8px 0 16px; font-size: .85rem; }
.remember { display: flex; align-items: center; gap: 8px; min-height: 36px; margin-top: 8px; font-size: .9rem; }
.remember + .hint { margin-top: 0; }
input, select, button { font: inherit; }
input:not([type=checkbox]), select {
  width: 100%; min-width: 0; min-height: 42px; padding: 8px 10px; border: 1px solid var(--control-line);
  border-radius: 5px; background: var(--bg); color: var(--text);
}
input::placeholder { color: var(--quiet); opacity: 1; }
input[type=checkbox] { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); }
button {
  min-height: 42px; padding: 7px 12px; border: 1px solid transparent; border-radius: 5px;
  color: var(--text); background: transparent; cursor: pointer; font-weight: 550;
}
button:hover { background: var(--hover); }
.outlined { border-color: var(--control-line); }
.primary { background: var(--action); color: white; }
.primary:hover { background: var(--action-hover); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.footer { margin-top: 18px; padding-top: 12px; border-top: 1px solid var(--line); }
.calendar-row {
  display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px;
  min-height: 42px; padding: 6px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere;
}
.calendar-visibility { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 10px; }
.calendar-access { color: var(--quiet); font-size: .8rem; }
.calendar-mode { margin-left: 26px; width: calc(100% - 26px); }
.account-actions { margin-top: 12px; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
#status { margin-bottom: 14px; color: var(--accent); }
#status:empty { display: none; }
#status[data-error] { color: var(--error); }
`;

export const setupScript = String.raw`
'use strict';
const byId = (id) => document.getElementById(id);
const form = byId('account');
const status = byId('status');
const settings = byId('settings');
const defaultCalendar = byId('default');
const addAccount = byId('add');
const save = byId('save');
let token = location.hash.slice(1);
let accounts = [];
let editing;
let busy = false;
history.replaceState(null, '', location.pathname);

async function post(operation, values = {}) {
  const response = await fetch('/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-PlainDo-Session': token },
    body: JSON.stringify({ operation, ...values }),
    cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || 'The settings session has ended.');
  return result;
}

function button(text, onClick) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  element.addEventListener('click', onClick);
  return element;
}

function showAccount(account, moveFocus = true) {
  editing = account?.id;
  form.reset();
  form.elements.namedItem('endpoint').value = account?.endpoint || '';
  form.elements.namedItem('username').value = account?.username || '';
  form.elements.namedItem('password').required = !account?.connected;
  form.elements.namedItem('rememberPassword').checked = !!account?.rememberPassword;
  byId('form-title').textContent = account ? 'Edit account' : 'Connect a CalDAV account';
  byId('close-account').hidden = !accounts.length;
  addAccount.hidden = true;
  form.hidden = false;
  if (moveFocus) form.elements.namedItem('endpoint').focus();
}

function closeAccount() {
  form.reset();
  form.hidden = true;
  addAccount.hidden = false;
  editing = undefined;
}

function render(state) {
  accounts = state.accounts;
  byId('calendar-options').hidden = !accounts.length;
  if (accounts.length) save.hidden = false;
  const list = byId('accounts');
  list.replaceChildren();
  defaultCalendar.replaceChildren(new Option('No default', ''));
  for (const account of accounts) {
    const section = document.createElement('section');
    section.className = 'panel';
    const heading = document.createElement('h2');
    heading.textContent = account.label;
    const connection = document.createElement('p');
    connection.className = 'hint';
    connection.textContent = account.connected
      ? account.rememberPassword ? 'Password will be remembered on this device' : 'Connected for this session'
      : 'Reconnect to use these calendars';
    section.append(heading, connection);
    for (const calendar of account.calendars) {
      const row = document.createElement('div');
      row.className = 'calendar-row';
      const label = document.createElement('label');
      label.className = 'calendar-visibility';
      const checkbox = document.createElement('input');
      const name = document.createElement('span');
      const access = document.createElement('span');
      name.textContent = calendar.name;
      access.className = 'calendar-access';
      access.textContent = 'Server: ' + calendar.access;
      checkbox.type = 'checkbox';
      checkbox.checked = calendar.active;
      checkbox.addEventListener('change', () => perform(async () => {
        try {
          render(await post('visibility', { id: calendar.id, active: checkbox.checked }));
        } catch (error) {
          checkbox.checked = calendar.active;
          throw error;
        }
      }));
      label.append(checkbox, name, access);
      const mode = document.createElement('select');
      mode.className = 'calendar-mode';
      mode.setAttribute('aria-label', 'Access mode for ' + calendar.name + ' - ' + account.label);
      mode.add(new Option('Respect calendar permissions', 'read-write'));
      mode.add(new Option('Force read-only', 'read-only'));
      mode.value = calendar.mode;
      mode.addEventListener('change', () => perform(async () => {
        try {
          render(await post('mode', { id: calendar.id, mode: mode.value }));
        } catch (error) {
          mode.value = calendar.mode;
          throw error;
        }
      }));
      row.append(label, mode);
      section.append(row);
      if (calendar.active && calendar.writable) defaultCalendar.add(new Option(calendar.name + ' — ' + account.label, calendar.id));
    }
    const actions = document.createElement('div');
    actions.className = 'actions account-actions';
    actions.append(button(account.connected ? 'Edit account' : 'Reconnect', () => showAccount(account)));
    if (account.rememberPassword) {
      actions.append(button('Forget password', () => perform(async () => {
        render(await post('forget', { id: account.id }));
        if (editing === account.id) closeAccount();
        status.textContent = 'Save and close to forget the password on this device.';
      })));
    }
    actions.append(button('Remove', () => {
      if (confirm('Remove this account from PlainDo-MCP? Its remote events will be kept.')) {
        void perform(async () => {
          render(await post('remove', { id: account.id }));
          if (!accounts.length) showAccount(undefined, false);
          else if (editing === account.id) closeAccount();
        });
      }
    }));
    section.append(actions);
    list.append(section);
  }
  defaultCalendar.value = state.defaultCalendar || '';
}

async function perform(action) {
  if (busy) return;
  busy = true;
  settings.inert = true;
  status.textContent = '';
  delete status.dataset.error;
  try { await action(); }
  catch (error) {
    status.dataset.error = '';
    status.textContent = error.message;
  }
  finally { settings.inert = false; busy = false; }
}

addAccount.addEventListener('click', () => showAccount());
byId('close-account').addEventListener('click', () => { closeAccount(); addAccount.focus(); });
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const { endpoint, username, password, rememberPassword } = form.elements;
  const fields = { endpoint: endpoint.value, username: username.value, password: password.value, rememberPassword: rememberPassword.checked };
  form.elements.namedItem('password').value = '';
  void perform(async () => {
    status.textContent = 'Testing connection…';
    render(await post('test', { ...fields, id: editing }));
    closeAccount();
    status.textContent = 'Connection verified. Choose calendars and save to apply.';
  });
});
defaultCalendar.addEventListener('change', () => perform(async () => {
  render(await post('default', { id: defaultCalendar.value || null }));
}));
for (const operation of ['save', 'cancel']) {
  byId(operation).addEventListener('click', () => perform(async () => {
    const result = await post(operation);
    token = '';
    form.reset();
    settings.hidden = true;
    status.textContent = result.message;
  }));
}
void perform(async () => {
  const result = await post('claim');
  token = result.token;
  if (result.backToSettings) {
    const back = byId('settings-back');
    back.href = '/settings#' + token;
    back.hidden = false;
  }
  render(result);
  if (result.credentialCleanupPending) {
    save.hidden = false;
    status.textContent = 'An old password still needs to be deleted. Unlock the system password store, then save again.';
  }
  settings.hidden = false;
  if (!accounts.length) showAccount(undefined, false);
});
`;
