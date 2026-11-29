// Dashboard UI. Talks to the local server over JSON + Server-Sent Events.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = { apps: new Map(), git: new Map(), logs: new Map(), logApp: null, filter: '', menu: null, settings: {} };

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-app-manager': '1' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

let toastTimer;
function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isError ? ' error' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 5000 : 2500);
}
const attempt = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, true); } };

// ---------- rendering ----------

function since(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d`;
}

function gitLine(app) {
  const g = state.git.get(app.id);
  if (!g) return '';
  if (!g.isRepo) return `<div class="line">Not a git repo</div>`;
  const bits = [`<span>⎇ ${esc(g.branch)}</span>`];
  if (g.behind) bits.push(`<span class="behind" title="Commits on remote you don't have">↓ ${g.behind} behind</span>`);
  if (g.ahead) bits.push(`<span title="Local commits not pushed">↑ ${g.ahead}</span>`);
  if (g.changed) bits.push(`<span class="dirty" title="Uncommitted changes">● ${g.changed} changed</span>`);
  if (!g.behind && !g.ahead && g.hasUpstream) bits.push(`<span>up to date</span>`);
  if (g.webUrl) bits.push(`<a href="${esc(g.webUrl)}" target="_blank" rel="noopener">GitHub ↗</a>`);
  const last = g.lastCommit ? `<div class="line" title="${esc(g.lastCommit.subject)}"><span>${esc(g.lastCommit.hash)} · ${esc(g.lastCommit.subject)} · ${esc(g.lastCommit.when)}</span></div>` : '';
  return `<div class="line">${bits.join('')}</div>${last}`;
}

function commandLine(app) {
  const prod = app.mode === 'prod';
  const cmd = prod ? app.prodStart : app.start;
  if (!cmd) return `<span class="warn">No ${prod ? 'production ' : ''}start command — click ⋯ → Edit</span>`;
  const chip = (c) => `<code title="${esc(c)}">${esc(c)}</code>`;
  return prod && app.build ? `${chip(app.build)}<span class="arrow">→</span>${chip(cmd)}` : chip(cmd);
}

// DEV / PROD toggle. Only shown when the app has a production command.
function modeRow(app) {
  const mode = app.mode || 'dev';
  const sw = app.prodStart ? `<div class="switch" role="group" aria-label="Run mode">
      <button data-act="mode" data-mode="dev" class="${mode === 'dev' ? 'on' : ''}" aria-pressed="${mode === 'dev'}" title="Run the dev server">Dev</button>
      <button data-act="mode" data-mode="prod" class="${mode === 'prod' ? 'on' : ''}" aria-pressed="${mode === 'prod'}" title="Build, then run the production server">Prod</button>
    </div>` : '';
  return `<div class="line mode-row">${sw}${commandLine(app)}</div>`;
}

function cardHtml(app) {
  const running = app.status === 'running';
  const busy = !!app.task;
  const dotClass = busy ? 'busy' : app.status;
  const statusLabel = busy ? `${app.task}…`
    : running ? `running · ${since(app.startedAt)}`
    : app.status === 'crashed' ? `crashed (code ${app.exitCode})`
    : app.status;
  const g = state.git.get(app.id);
  const menuOpen = state.menu === app.id;

  return `
  <div class="card-head">
    <span class="dot ${dotClass}"></span>
    <span class="name" title="${esc(app.name)}">${esc(app.name)}</span>
    ${app.type && app.type !== 'unknown' ? `<span class="badge">${esc(app.framework || app.type)}</span>` : ''}
    ${app.expose ? `<span class="badge net" title="Open to network">Net</span>` : ''}
    ${app.publicUrl ? `<span class="badge web" title="Hosted on the internet through Caddy">Web</span>` : ''}
    <span class="spacer"></span>
    <span class="status-text ${busy ? '' : app.status}">${esc(statusLabel)}</span>
  </div>
  <div class="meta">
    <div class="line" title="${esc(app.path)}"><span>${esc(app.displayPath || app.path)}</span></div>
    ${!app.exists && app.type !== 'cloning' ? `<div class="line warn">Folder is missing</div>` : ''}
    ${modeRow(app, running || busy)}
    ${app.url ? `<div class="line url-line">${running ? `<a class="open-btn" href="${esc(app.url)}" target="_blank" rel="noopener" title="Open in a new tab">Open ↗</a>` : ''}<a href="${esc(app.url)}" target="_blank" rel="noopener">${esc(app.url)}</a></div>` : ''}
    ${app.publicUrl ? `<div class="line"><span>Internet</span><a href="${esc(app.publicUrl)}" target="_blank" rel="noopener">${esc(app.publicUrl)}</a></div>` : ''}
    ${app.lanUrl ? `<div class="line"><span>Network</span><a href="${esc(app.lanUrl)}" target="_blank" rel="noopener" title="Address for other devices on your network">${esc(app.lanUrl)}</a></div>` : ''}
    ${gitLine(app)}
    ${app.notes ? `<div class="line"><span>${esc(app.notes)}</span></div>` : ''}
  </div>
  <div class="card-actions">
    ${running || app.status === 'stopping'
      ? `<button data-act="stop" ${app.status === 'stopping' ? 'disabled' : ''}>Stop</button><button data-act="restart">Restart</button>`
      : `<button class="primary" data-act="start" ${!app.start || busy ? 'disabled' : ''}>Start</button>`}
    <button data-act="logs">Logs</button>
    <span class="spacer"></span>
    ${g && g.isRepo ? `<button data-act="update" ${busy ? 'disabled' : ''} title="git pull, install if changed, restart if running">${g.behind ? `Pull ↓${g.behind}` : 'Pull'}</button>` : ''}
    <div class="menu">
      <button data-act="menu" aria-label="More actions">⋯</button>
      ${menuOpen ? `<div class="menu-list">
        <button data-act="edit">Edit…</button>
        ${app.install ? `<button data-act="install" ${busy ? 'disabled' : ''}>Install dependencies</button>` : ''}
        ${g && g.isRepo ? `<button data-act="pull" ${busy ? 'disabled' : ''}>git pull only</button>` : ''}
        ${g && g.isRepo && g.changed ? `<button data-act="stash-update" ${busy ? 'disabled' : ''}>Stash changes &amp; update</button>` : ''}
        <button data-act="editor">Open in editor</button>
        <button data-act="folder">Open folder</button>
        <button data-act="remove" class="danger">Remove from dashboard</button>
      </div>` : ''}
    </div>
  </div>`;
}

function matches(app) {
  const f = state.filter.toLowerCase();
  return !f || [app.name, app.path, app.framework, app.type].some((s) => (s || '').toLowerCase().includes(f));
}

function sorted() {
  const rank = (a) => (a.status === 'running' || a.task ? 0 : a.status === 'crashed' ? 1 : 2);
  return [...state.apps.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

function render() {
  const grid = $('#grid');
  const list = sorted().filter(matches);
  const ids = new Set(list.map((a) => a.id));
  for (const el of [...grid.children]) if (!ids.has(el.dataset.id)) el.remove();
  list.forEach((app, i) => {
    let el = grid.querySelector(`[data-id="${app.id}"]`);
    if (!el) {
      el = document.createElement('article');
      el.className = 'card';
      el.dataset.id = app.id;
    }
    const html = cardHtml(app);
    if (el._html !== html) { el.innerHTML = html; el._html = html; }
    el.classList.toggle('selected', state.logApp === app.id);
    if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null);
  });
  $('#empty').hidden = state.apps.size > 0;
  const all = [...state.apps.values()];
  const running = all.filter((a) => a.status === 'running').length;
  const behind = [...state.git.values()].filter((g) => g.behind).length;
  $('#summary').textContent = all.length ? `${running}/${all.length} running${behind ? ` · ${behind} with updates` : ''}` : '';
}
setInterval(render, 15000); // keep uptimes fresh

// ---------- logs ----------

function logLineEl(e) {
  const span = document.createElement('span');
  span.className = e.stream;
  span.textContent = e.line + '\n';
  return span;
}

async function openLogs(id) {
  state.logApp = id;
  const app = state.apps.get(id);
  $('#logs').hidden = false;
  $('#logs-title').textContent = app ? app.name : '';
  const lines = await api('GET', `/api/apps/${id}/logs`);
  state.logs.set(id, lines);
  const body = $('#logs-body');
  body.replaceChildren(...lines.map(logLineEl));
  if (!lines.length) body.textContent = 'No output yet.\n';
  body.scrollTop = body.scrollHeight;
  render();
}

function appendLog(e) {
  if (e.id !== state.logApp) return;
  const body = $('#logs-body');
  if (body.textContent === 'No output yet.\n') body.textContent = '';
  body.appendChild(logLineEl(e));
  while (body.childNodes.length > 3000) body.firstChild.remove();
  if ($('#logs-follow').checked) body.scrollTop = body.scrollHeight;
}

$('#logs-close').onclick = () => { state.logApp = null; $('#logs').hidden = true; render(); };
$('#logs-clear').onclick = attempt(async () => {
  await api('POST', `/api/apps/${state.logApp}/clear-logs`);
  $('#logs-body').textContent = '';
});
$('#logs-copy').onclick = () => navigator.clipboard.writeText($('#logs-body').textContent).then(() => toast('Copied'));

// ---------- git ----------

async function refreshGit(id, fetch) {
  try {
    state.git.set(id, await api('GET', `/api/apps/${id}/git${fetch ? '?fetch=1' : ''}`));
    render();
  } catch {}
}

// ---------- card actions ----------

$('#grid').addEventListener('click', attempt(async (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.closest('.card').dataset.id;
  const app = state.apps.get(id);
  const act = btn.dataset.act;
  if (act !== 'menu') state.menu = null;

  switch (act) {
    case 'menu': state.menu = state.menu === id ? null : id; return render();
    case 'logs': return state.logApp === id && !$('#logs').hidden ? $('#logs-close').click() : openLogs(id);
    case 'edit': render(); return openEdit(id);
    case 'editor': render(); return api('POST', `/api/apps/${id}/open`, { what: 'editor' });
    case 'folder': render(); return api('POST', `/api/apps/${id}/open`, { what: 'folder' });
    case 'remove':
      render();
      if (!confirm(`Remove "${app.name}" from the dashboard?\n\nFiles on disk are not deleted.`)) return;
      return api('DELETE', `/api/apps/${id}`);
    case 'start': case 'restart': case 'install': case 'pull': case 'update':
      render();
      if (act !== 'restart') openLogs(id);
      if (act === 'update' || act === 'pull') {
        const g = state.git.get(id);
        if (g && g.changed && !confirm(`${app.name} has ${g.changed} uncommitted change(s). Pull anyway?\n\n(Your changes won't be overwritten. If they block the update, use ⋯ → Stash changes & update.)`)) return;
      }
      return api('POST', `/api/apps/${id}/${act}`);
    case 'stash-update': {
      render();
      if (!confirm(`Set aside ${app.name}'s ${state.git.get(id).changed} local change(s) and update?\n\nNothing is deleted: your changes go into git stash. Run "git stash pop" in the folder to get them back.`)) return;
      openLogs(id);
      return api('POST', `/api/apps/${id}/stash-update`);
    }
    case 'stop':
      return api('POST', `/api/apps/${id}/stop`);
    case 'mode': {
      const mode = btn.dataset.mode;
      if (mode === (app.mode || 'dev')) return;
      await api('POST', `/api/apps/${id}/mode`, { mode });
      if (app.status === 'running') { toast(`Restarting in ${mode.toUpperCase()} mode`); openLogs(id); }
      return;
    }
  }
}));

document.addEventListener('click', (e) => {
  if (state.menu && !e.target.closest('.menu')) { state.menu = null; render(); }
});

// ---------- add dialog ----------

const dlgAdd = $('#dlg-add');
let reposLoaded = false;
let repos = [];

function openAdd(tab = 'local') {
  $('#add-error').textContent = '';
  $('#apps-dir-hint').textContent = state.settings.appsDir || '';
  $('#scan-dir').value ||= state.settings.appsDir || '';
  showTab(tab);
  dlgAdd.showModal();
}
window.openAdd = openAdd;

function showTab(name) {
  dlgAdd.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  dlgAdd.querySelectorAll('.tab-panel').forEach((p) => (p.hidden = p.dataset.panel !== name));
  if (name === 'github' && !reposLoaded) loadRepos();
}
dlgAdd.querySelectorAll('.tab').forEach((t) => (t.onclick = () => showTab(t.dataset.tab)));

async function loadRepos() {
  reposLoaded = true;
  try {
    repos = await api('GET', '/api/github/repos');
    renderRepos();
  } catch (e) {
    $('#repo-list').innerHTML = `<p class="hint">${esc(e.message)}</p>`;
  }
}

function renderRepos() {
  const f = $('#repo-filter').value.toLowerCase();
  const added = new Set([...state.apps.values()].map((a) => (a.repoUrl || '').replace(/\.git$/, '').toLowerCase()));
  const rows = repos.filter((r) => !f || r.nameWithOwner.toLowerCase().includes(f) || (r.description || '').toLowerCase().includes(f));
  $('#repo-list').innerHTML = rows.length ? rows.map((r) => {
    const isAdded = added.has(r.url.toLowerCase()) || added.has(`https://github.com/${r.nameWithOwner}`.toLowerCase());
    return `<div class="repo">
      <div class="info"><div>${esc(r.nameWithOwner)} ${r.isPrivate ? '<span class="badge">private</span>' : ''}</div>
      <div class="desc">${esc(r.description || '')}</div></div>
      <button class="small" data-repo="${esc(r.nameWithOwner)}" ${isAdded ? 'disabled' : ''}>${isAdded ? 'Added' : 'Clone'}</button>
    </div>`;
  }).join('') : '<p class="hint">No repos match.</p>';
}
$('#repo-filter').oninput = renderRepos;

async function cloneRepo(repo) {
  $('#add-error').textContent = '';
  try {
    const app = await api('POST', '/api/apps', { repo, install: $('#add-install').checked });
    toast(`Cloning ${app.name}…`);
    dlgAdd.close();
    openLogs(app.id);
  } catch (e) {
    $('#add-error').textContent = e.message;
  }
}
$('#repo-list').onclick = (e) => { const b = e.target.closest('[data-repo]'); if (b) cloneRepo(b.dataset.repo); };
$('#add-repo-go').onclick = () => cloneRepo($('#add-repo').value);

$('#add-local-go').onclick = async () => {
  $('#add-error').textContent = '';
  try {
    const app = await api('POST', '/api/apps', { path: $('#add-path').value.trim() });
    toast(app.start ? `Added ${app.name}: ${app.framework || app.type} · ${app.start}` : `Added ${app.name}, but no start command found. Set one under ⋯ → Edit`, !app.start);
    $('#add-path').value = '';
    dlgAdd.close();
    refreshGit(app.id);
  } catch (e) {
    $('#add-error').textContent = e.message;
  }
};

$('#scan-go').onclick = async () => {
  $('#add-error').textContent = '';
  try {
    const added = await api('POST', '/api/scan', { dir: $('#scan-dir').value.trim() });
    const missing = added.filter((a) => !a.start).length;
    toast(added.length ? `Added ${added.length} app(s)${missing ? `, ${missing} need a start command` : ''}` : 'No new projects found');
    dlgAdd.close();
    added.forEach((a) => refreshGit(a.id));
  } catch (e) {
    $('#add-error').textContent = e.message;
  }
};

$('#btn-add').onclick = () => openAdd();

// ---------- edit dialog ----------

const dlgEdit = $('#dlg-edit');
const form = $('#edit-form');
let editing = null;

function fillEdit(app) {
  form.name.value = app.name || '';
  form.path.value = app.path || '';
  form.start.value = app.start || '';
  form.install.value = app.install || '';
  form.build.value = app.build || '';
  form.prodStart.value = app.prodStart || '';
  form.url.value = app.manualUrl || ''; // only a URL set by hand, not one detected from logs
  form.port.value = app.port || '';
  form.env.value = Object.entries(app.env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  form.notes.value = app.notes || '';
  form.autoStart.checked = !!app.autoStart;
  form.expose.checked = !!app.expose;
  form.public.checked = !!app.public;
  form.domain.value = app.domain || '';
}

async function openEdit(id) {
  editing = id;
  const app = await api('GET', `/api/apps/${id}`);
  fillEdit(app);
  dlgEdit.showModal();
}

dlgEdit.addEventListener('close', attempt(async () => {
  if (dlgEdit.returnValue !== 'save' || !editing) return;
  const env = {};
  for (const line of form.env.value.split('\n')) {
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  let saved;
  try {
    saved = await api('PATCH', `/api/apps/${editing}`, {
      name: form.name.value.trim(),
      path: form.path.value.trim(),
      start: form.start.value.trim(),
      install: form.install.value.trim(),
      build: form.build.value.trim(),
      prodStart: form.prodStart.value.trim(),
      url: form.url.value.trim(),
      port: form.port.value.trim(),
      env,
      notes: form.notes.value.trim(),
      autoStart: form.autoStart.checked,
      expose: form.expose.checked,
      public: form.public.checked,
      domain: form.domain.value.trim(),
    });
  } catch (e) {
    toast(e.message, true);
    dlgEdit.showModal(); // keep what you typed
    return;
  }
  refreshGit(editing);
  const c = saved.caddy;
  const caddyMsg = !c ? '' : c.ok ? `Caddy updated${saved.publicUrl ? `: ${saved.publicUrl}` : ''}` : c.error;
  toast([saved.note, saved.restarted ? 'Restarting to apply' : 'Saved', caddyMsg].filter(Boolean).join('. '), c && !c.ok);
}));

$('#edit-redetect').onclick = attempt(async () => {
  const app = await api('POST', `/api/apps/${editing}/redetect`);
  form.start.value = app.start || '';
  form.install.value = app.install || '';
  form.build.value = app.build || '';
  form.prodStart.value = app.prodStart || '';
  toast(app.start ? `Detected: ${app.framework || app.type}` : 'Could not detect a start command');
});

// ---------- settings ----------

const dlgSettings = $('#dlg-settings');
const sform = $('#settings-form');
async function showCaddyStatus() {
  const el = $('#caddy-status');
  el.textContent = 'Checking Caddy…';
  try {
    const s = await api('GET', '/api/caddy');
    const last = s.last && !s.last.ok ? ` Last update failed: ${s.last.error}` : '';
    el.textContent = (s.reachable ? `■ Caddy is running (${s.admin}).` : `□ Caddy isn't running or can't be reached at ${s.admin}.`)
      + (s.fileExists ? '' : ` ${s.file} doesn't exist yet; it's created when you host an app.`) + last;
    el.className = 'hint ' + (s.reachable && !last ? 'ok' : 'warn');
  } catch (e) {
    el.textContent = e.message;
  }
}

$('#btn-settings').onclick = () => {
  sform.appsDir.value = state.settings.appsDir || '';
  sform.editorCommand.value = state.settings.editorCommand || '';
  sform.caddyfile.value = state.settings.caddyfile || '';
  sform.caddyAdmin.value = state.settings.caddyAdmin || '';
  dlgSettings.showModal();
  showCaddyStatus();
};
dlgSettings.addEventListener('close', attempt(async () => {
  if (dlgSettings.returnValue !== 'save') return;
  state.settings = await api('PUT', '/api/settings', {
    appsDir: sform.appsDir.value.trim(),
    editorCommand: sform.editorCommand.value.trim(),
    caddyfile: sform.caddyfile.value.trim() || undefined,
    caddyAdmin: sform.caddyAdmin.value.trim() || undefined,
  });
  toast('Settings saved');
}));

// ---------- bulk ----------

$('#btn-fetch').onclick = attempt(async () => {
  const b = $('#btn-fetch');
  b.disabled = true;
  b.textContent = 'Checking…';
  try {
    const all = await api('POST', '/api/bulk/fetch');
    for (const [id, g] of Object.entries(all)) state.git.set(id, g);
    render();
    const behind = Object.values(all).filter((g) => g.behind).length;
    toast(behind ? `${behind} app(s) have updates` : 'Everything is up to date');
  } finally {
    b.disabled = false;
    b.textContent = 'Check updates';
  }
});

$('#btn-update-all').onclick = attempt(async () => {
  const behind = [...state.git.entries()].filter(([, g]) => g.behind).length;
  if (!behind) return toast('Nothing to update. Try "Check updates" first.');
  if (!confirm(`Pull updates for ${behind} app(s)? Apps with uncommitted changes are skipped. Running apps are restarted.`)) return;
  const r = await api('POST', '/api/bulk/update');
  toast(`Updating ${r.started} app(s)…`);
});

// ---------- live events ----------

function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (msg) => {
    const e = JSON.parse(msg.data);
    if (e.type === 'log') return appendLog(e);
    if (e.type === 'app') {
      const prev = state.apps.get(e.app.id);
      state.apps.set(e.app.id, e.app);
      // A task just finished: refresh git status.
      if (prev && prev.task && !e.app.task) refreshGit(e.app.id);
      if (state.logApp === e.app.id) $('#logs-title').textContent = e.app.name;
    }
    if (e.type === 'caddy' && !e.caddy.ok) toast(e.caddy.error, true);
    if (e.type === 'removed') {
      state.apps.delete(e.id);
      state.git.delete(e.id);
      if (state.logApp === e.id) $('#logs-close').click();
    }
    render();
  };
  es.onerror = () => {
    es.close();
    setTimeout(async () => { await load().catch(() => {}); connect(); }, 2000);
  };
}

async function load() {
  const [apps, settings] = await Promise.all([api('GET', '/api/apps'), api('GET', '/api/settings')]);
  state.settings = settings;
  state.apps = new Map(apps.map((a) => [a.id, a]));
  render();
  apps.forEach((a) => refreshGit(a.id));
}

$('#search').oninput = (e) => { state.filter = e.target.value; render(); };
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
    e.preventDefault();
    $('#search').focus();
  }
});

load().then(connect).catch((e) => toast(e.message, true));
