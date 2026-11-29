// Runs app processes and one-off tasks (git pull, install, clone), keeps logs, emits events.
const { spawn, execFile } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('./store');
const ports = require('./ports');
const caddy = require('./caddy');
const { detect, looksLikeProject } = require('./detect');

const isWin = process.platform === 'win32';
const MAX_LOG_LINES = 3000;
const events = new EventEmitter();
events.setMaxListeners(100);

// id -> { proc, status, exitCode, startedAt, detectedUrl, logs, task, stopping, partial }
const runtime = new Map();

function rt(id) {
  if (!runtime.has(id)) {
    runtime.set(id, { proc: null, status: 'stopped', exitCode: null, startedAt: null, detectedUrl: '', logs: [], task: null, partial: {} });
  }
  return runtime.get(id);
}

// ---------- views ----------

function view(app) {
  const r = rt(app.id);
  return {
    ...app,
    status: r.status,
    exitCode: r.exitCode,
    startedAt: r.startedAt,
    task: r.task ? r.task.name : null,
    manualUrl: app.url || '',
    mode: app.mode || 'dev',
    activePort: r.port || null,
    lanUrl: lanUrl(app, r),
    publicUrl: app.public && caddy.parseDomains(app.domain).length ? `https://${caddy.parseDomains(app.domain)[0]}` : '',
    url: app.url || r.detectedUrl || (r.port || app.port ? `http://localhost:${r.port || app.port}` : ''),
    displayPath: app.path.startsWith(os.homedir()) ? '~' + app.path.slice(os.homedir().length) : app.path,
    exists: fs.existsSync(app.path),
  };
}

// "http://192.168.1.20:4322" when the app is open to the network and running.
function lanUrl(app, r) {
  if (!app.expose || !r.proc) return '';
  const local = app.url || r.detectedUrl || '';
  const port = r.port || Number((local.match(/:(\d+)/) || [])[1]) || Number(app.port) || 0;
  const ip = ports.lanAddresses()[0];
  return ip && port ? `http://${ip}:${port}` : '';
}

function emitApp(id) {
  const app = store.getApp(id);
  if (app) events.emit('event', { type: 'app', app: view(app) });
}

// ---------- logging ----------

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const PORT_RE = /\b(?:listening|running|started|serving|server|available|live)\b.*?\b(?:port\s*:?\s*|on\s+(?:port\s+)?)(\d{2,5})\b/i;
const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{2,5}[^\s'")\]]*/;

function pushLine(id, line, stream) {
  const r = rt(id);
  const entry = { t: Date.now(), stream, line };
  r.logs.push(entry);
  if (r.logs.length > MAX_LOG_LINES) r.logs.splice(0, r.logs.length - MAX_LOG_LINES);
  events.emit('event', { type: 'log', id, ...entry });

  // Find the app's address. A full URL (http://localhost:5173) always wins; a bare port
  // ("Listening on 5006", "Server running on port 3000") is used until a full URL shows up.
  if (stream !== 'system' && r.proc && (!r.detectedUrl || r.urlGuessed)) {
    const m = line.match(URL_RE);
    if (m) {
      r.detectedUrl = m[0].replace('0.0.0.0', 'localhost').replace(/\[::1?\]/, 'localhost').replace(/[.,;]+$/, '');
      r.urlGuessed = false;
      return emitApp(id);
    }
    const p = !r.detectedUrl && line.match(PORT_RE);
    if (p && +p[1] >= 80 && +p[1] <= 65535) {
      r.detectedUrl = `http://localhost:${p[1]}`;
      r.urlGuessed = true;
      emitApp(id);
    }
  }
}

function log(id, chunk, stream) {
  const r = rt(id);
  const text = (r.partial[stream] || '') + chunk.toString().replace(ANSI, '');
  const lines = text.split(/\r?\n/);
  r.partial[stream] = lines.pop();
  for (let line of lines) {
    if (line.includes('\r')) line = line.slice(line.lastIndexOf('\r') + 1); // progress bars
    pushLine(id, line, stream);
  }
}

function flush(id) {
  const r = rt(id);
  for (const stream of Object.keys(r.partial)) {
    if (r.partial[stream]) pushLine(id, r.partial[stream], stream);
    r.partial[stream] = '';
  }
}

const sys = (id, msg) => pushLine(id, `[app-manager] ${msg}`, 'system');

// ---------- spawning ----------

function buildEnv(app, port) {
  const env = { ...process.env, BROWSER: 'none', ...(app.env || {}) };
  if (port || app.port) env.PORT = String(port || app.port);
  if (app.expose) env.HOST = '0.0.0.0'; // for tools that read HOST (e.g. Create React App, Nuxt)
  // Put project-local virtualenvs and node_modules/.bin on PATH.
  const bin = isWin ? 'Scripts' : 'bin';
  const extra = (app.dirs && app.dirs.length ? app.dirs : ['']).flatMap((d) => {
    const base = path.join(app.path, d);
    return [path.join(base, '.venv', bin), path.join(base, 'venv', bin), path.join(base, 'node_modules', '.bin')];
  });
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  env[key] = [...extra, env[key]].join(path.delimiter);
  delete env.VIRTUAL_ENV;
  return env;
}

// cmd: shell string, or [file, ...args] to run without a shell.
function spawnIn(app, cmd, cwd, port) {
  const opts = { cwd: cwd || app.path, env: buildEnv(app, port), detached: !isWin, windowsHide: true };
  return Array.isArray(cmd) ? spawn(cmd[0], cmd.slice(1), opts) : spawn(cmd, { ...opts, shell: true });
}

function killTree(proc, signal) {
  if (!proc || proc.exitCode !== null) return;
  if (isWin) {
    execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], () => {});
    return;
  }
  try {
    process.kill(-proc.pid, signal); // whole process group
  } catch {
    try { proc.kill(signal); } catch {}
  }
}

// ---------- app lifecycle ----------

// Validates synchronously (so callers get errors right away), then builds
// first in prod mode, then launches. Returns a promise.
function start(id) {
  const app = store.getApp(id);
  if (!app) throw new Error('App not found');
  const r = rt(id);
  if (r.proc || r.launching) return Promise.resolve();
  if (r.task) throw new Error(`Busy: ${r.task.name} is running`);
  if (!app.start && fs.existsSync(app.path)) redetect(id); // files may have appeared since it was added
  const prod = app.mode === 'prod';
  const cmd = prod ? app.prodStart : app.start;
  if (!cmd) throw new Error(prod ? 'No production start command. Edit the app to add one.' : 'No start command set. Edit the app to add one.');
  if (!fs.existsSync(app.path)) throw new Error(`Folder not found: ${app.path}`);

  Object.assign(r, { cancelStart: false, status: 'stopped', exitCode: null });
  return (async () => {
    if (prod && app.build) {
      const code = await runTask(id, 'build', app.build);
      if (r.cancelStart) {
        sys(id, 'start cancelled');
        return emitApp(id);
      }
      if (code !== 0) {
        r.status = 'crashed';
        r.exitCode = code;
        sys(id, 'build failed, not starting');
        return emitApp(id);
      }
    }
    await launch(id, cmd);
  })();
}

// If the app has a port, make sure it's free (else take the next free one), and pass it
// both as PORT and, for tools that ignore PORT (Vite, Flask, Django…), as a flag.
async function launch(id, baseCmd) {
  const app = store.getApp(id);
  const r = rt(id);
  let cmd = baseCmd;
  let port = null;
  if (app.port || app.expose) {
    r.launching = true;
    try {
      if (app.port) {
        const want = Number(app.port);
        port = await ports.findFreePort(want);
        if (port !== want) sys(id, `port ${want} is in use, using ${port} instead`);
      }
      const w = ports.adjustCommand(baseCmd, { port, expose: !!app.expose }, app.path);
      cmd = w.cmd;
      for (const n of w.notes) sys(id, `note: ${n}`);
      if (app.expose) sys(id, 'open to network: other devices can reach this app');
      if (app.public && port) r.pendingCaddy = true;
    } catch (e) {
      sys(id, e.message);
      port = app.port ? Number(app.port) : null;
    } finally {
      r.launching = false;
    }
    if (r.cancelStart) return sys(id, 'start cancelled');
  }
  sys(id, `$ ${cmd}`);
  const proc = spawnIn(app, cmd, null, port);
  Object.assign(r, { proc, port, status: 'running', exitCode: null, startedAt: Date.now(), detectedUrl: '', urlGuessed: false, stopping: false });
  proc.stdout.on('data', (d) => log(id, d, 'stdout'));
  proc.stderr.on('data', (d) => log(id, d, 'stderr'));
  proc.on('error', (e) => sys(id, `failed to start: ${e.message}`));
  proc.on('close', (code, signal) => {
    flush(id);
    const stopping = r.stopping;
    Object.assign(r, { proc: null, port: null, exitCode: code, startedAt: null, stopping: false });
    r.status = stopping || code === 0 ? 'stopped' : 'crashed';
    sys(id, `exited (${signal || `code ${code}`})`);
    emitApp(id);
    events.emit(`exit:${id}`);
  });
  emitApp(id);
  if (r.pendingCaddy) {
    r.pendingCaddy = false;
    syncCaddy();
  }
}

const RUN_KEYS = ['path', 'start', 'build', 'prodStart', 'port', 'env', 'expose'];
const CADDY_KEYS = ['public', 'domain', 'port', 'start', 'prodStart', 'mode'];

// ---------- Caddy (host on the internet) ----------

let caddyQueue = Promise.resolve();
let lastCaddy = null;

function caddySites() {
  return store.listApps()
    .filter((a) => a.public && caddy.parseDomains(a.domain).length && (rt(a.id).port || a.port))
    .map((a) => ({
      domains: caddy.parseDomains(a.domain),
      port: rt(a.id).port || Number(a.port),
      fixHost: ports.rejectsUnknownHosts(a.mode === 'prod' ? a.prodStart || '' : a.start || '', a.path, a.dirs || ['']),
    }));
}

// Serialised so two changes never write the Caddyfile at the same time.
function syncCaddy() {
  caddyQueue = caddyQueue.then(async () => {
    lastCaddy = { ...(await caddy.sync(caddySites())), at: Date.now() };
    events.emit('event', { type: 'caddy', caddy: lastCaddy });
    return lastCaddy;
  });
  return caddyQueue;
}

async function applyEdit(id, patch) {
  const app = store.getApp(id);
  const r = rt(id);
  let note = '';
  if ('domain' in patch) {
    const list = caddy.parseDomains(patch.domain);
    caddy.validateDomains(list);
    patch.domain = list.join(', ');
  }
  const willBePublic = 'public' in patch ? !!patch.public : !!app.public;
  if (willBePublic && !caddy.parseDomains('domain' in patch ? patch.domain : app.domain).length) {
    throw new Error('Enter a domain to host this app on the internet');
  }
  // Hosting needs a fixed port for Caddy to point at.
  if (willBePublic && !('port' in patch ? String(patch.port ?? '').trim() : app.port)) {
    patch.port = String(await ports.findFreePort(4000));
    note = `Port set to ${patch.port} so Caddy has a fixed address to forward to`;
  }
  if ('port' in patch) {
    const raw = String(patch.port ?? '').trim();
    if (!raw) patch.port = '';
    else {
      const want = Number(raw);
      if (!Number.isInteger(want) || want < 1 || want > 65535) throw new Error('Port must be a number from 1 to 65535');
      patch.port = want;
      // Skip the check if it's this app that's using it right now.
      if (String(want) !== String(app.port) && r.port !== want) {
        const free = await ports.findFreePort(want);
        if (free !== want) {
          patch.port = free;
          note = [note, `Port ${want} is in use, so it's set to ${free}`].filter(Boolean).join('. ');
        }
      }
    }
  }
  const oldCaddy = Object.fromEntries(CADDY_KEYS.map((k) => [k, JSON.stringify(app[k])]));
  const before = JSON.stringify(RUN_KEYS.map((k) => app[k] ?? ''));
  store.updateApp(id, patch);
  const after = JSON.stringify(RUN_KEYS.map((k) => store.getApp(id)[k] ?? ''));
  const restarted = !!r.proc && before !== after;
  const caddyChanged = CADDY_KEYS.some((k) => k in patch && JSON.stringify(patch[k]) !== oldCaddy[k]);
  if (restarted) {
    sys(id, 'settings changed, restarting');
    restart(id).catch((e) => sys(id, e.message));
  }
  emitApp(id);
  const caddyResult = caddyChanged || (patch.public && !lastCaddy) ? await syncCaddy() : null;
  return { note, restarted, caddy: caddyResult };
}

function setMode(id, mode) {
  if (!['dev', 'prod'].includes(mode)) throw new Error('Mode must be dev or prod');
  const app = store.getApp(id);
  if (mode === 'prod' && !app.prodStart) throw new Error('No production start command. Edit the app to add one.');
  store.updateApp(id, { mode });
  emitApp(id);
  if (rt(id).proc) {
    sys(id, `switching to ${mode.toUpperCase()} mode`);
    restart(id).catch((e) => sys(id, e.message));
  }
}

function stop(id) {
  const r = rt(id);
  if (r.launching) r.cancelStart = true;
  if (r.task && r.task.name === 'build') {
    r.cancelStart = true;
    killTree(r.task.proc, 'SIGTERM');
  }
  if (!r.proc) return Promise.resolve();
  const proc = r.proc;
  r.stopping = true;
  r.status = 'stopping';
  emitApp(id);
  sys(id, 'stopping…');
  return new Promise((resolve) => {
    events.once(`exit:${id}`, resolve);
    killTree(proc, 'SIGINT');
    const t1 = setTimeout(() => killTree(proc, 'SIGTERM'), 4000);
    const t2 = setTimeout(() => killTree(proc, 'SIGKILL'), 8000);
    events.once(`exit:${id}`, () => { clearTimeout(t1); clearTimeout(t2); });
  });
}

async function restart(id) {
  await stop(id);
  await start(id);
}

// ---------- tasks (pull / install / clone) ----------

function runTask(id, name, cmd, cwd) {
  const app = store.getApp(id);
  const r = rt(id);
  if (r.task) return Promise.reject(new Error(`Busy: ${r.task.name} is already running`));
  sys(id, `$ ${Array.isArray(cmd) ? cmd.join(' ') : cmd}`);
  return new Promise((resolve) => {
    const proc = spawnIn(app, cmd, cwd);
    r.task = { name, proc };
    emitApp(id);
    proc.stdout.on('data', (d) => log(id, d, 'stdout'));
    proc.stderr.on('data', (d) => log(id, d, 'stderr'));
    proc.on('error', (e) => sys(id, `${name} failed: ${e.message}`));
    proc.on('close', (code) => {
      flush(id);
      r.task = null;
      sys(id, `${name} ${code === 0 ? 'finished' : `failed (code ${code})`}`);
      emitApp(id);
      resolve(code);
    });
  });
}

// Lockfiles get rewritten by installs. Those edits are a side effect, not your work,
// so they shouldn't block pulling updates.
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock)$/;

async function localChanges(dir) {
  const out = await git(dir, ['status', '--porcelain']).catch(() => '');
  const all = out.split('\n').filter(Boolean).map((l) => ({ code: l.slice(0, 2), file: l.slice(3).replace(/^"|"$/g, '') }));
  const tracked = all.filter((c) => c.code !== '??');
  return {
    locks: tracked.filter((c) => LOCKFILE.test(c.file)).map((c) => c.file),
    others: tracked.filter((c) => !LOCKFILE.test(c.file)).map((c) => c.file),
  };
}

const isRepo = (app) => fs.existsSync(path.join(app.path, '.git'));
const resetFiles = (app, files) => git(app.path, ['checkout', 'HEAD', '--', ...files.map((f) => `:(top)${f}`)]);

async function install(id) {
  const app = store.getApp(id);
  if (!app.install) throw new Error('No install command for this app');
  const before = isRepo(app) ? (await localChanges(app.path)).locks : [];
  const code = await runTask(id, 'install', app.install);
  // Put back lockfiles the install changed, so they don't block the next pull.
  if (isRepo(app)) {
    const touched = (await localChanges(app.path)).locks.filter((f) => !before.includes(f));
    if (touched.length) {
      await resetFiles(app, touched).catch(() => {});
      sys(id, `restored ${touched.join(', ')} (changed by the install) so it won't block updates`);
    }
  }
  return code;
}

async function pull(id, { stash = false } = {}) {
  const app = store.getApp(id);
  const { locks, others } = await localChanges(app.path);
  if (locks.length) {
    await resetFiles(app, locks).catch((e) => sys(id, e.message));
    sys(id, `reset ${locks.join(', ')} (rewritten by an install; the update has the real version)`);
  }
  if (stash && others.length) {
    const msg = `app-manager: before update ${new Date().toISOString()}`;
    if ((await runTask(id, 'stash', ['git', 'stash', 'push', '-m', msg])) !== 0) return 1;
    sys(id, `your changes to ${others.length} file(s) are saved in git stash. Get them back with: git stash pop`);
  }
  const code = await runTask(id, 'pull', ['git', 'pull', '--ff-only']);
  if (code !== 0 && others.length && !stash) {
    sys(id, `pull blocked by your local changes: ${others.slice(0, 5).join(', ')}${others.length > 5 ? '…' : ''}`);
    sys(id, 'commit them, or use ⋯ → "Stash changes & update" to set them aside');
  }
  return code;
}

// Pull, install if anything changed, and restart if it was running.
async function update(id, opts = {}) {
  const app = store.getApp(id);
  const before = await git(app.path, ['rev-parse', 'HEAD']).catch(() => '');
  if ((await pull(id, opts)) !== 0) return;
  const after = await git(app.path, ['rev-parse', 'HEAD']).catch(() => '');
  if (before === after) return sys(id, 'already up to date');
  if (app.install && (await install(id)) !== 0) return;
  if (rt(id).proc) await restart(id);
}

// ---------- git ----------

function git(cwd, args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) =>
      err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout.replace(/\s+$/, '')));
  });
}

function webUrl(remote) {
  const m = remote.match(/^(?:https?:\/\/(?:[^@/]+@)?|git@|ssh:\/\/git@)([^:/]+)[:/](.+?)(?:\.git)?\/?$/);
  return m ? `https://${m[1]}/${m[2]}` : '';
}

async function gitInfo(id, { fetch = false } = {}) {
  const app = store.getApp(id);
  if (!app || !fs.existsSync(path.join(app.path, '.git'))) return { isRepo: false };
  const g = (args) => git(app.path, args).catch(() => '');
  if (fetch) await git(app.path, ['fetch', '--quiet'], 60000).catch((e) => sys(id, `fetch failed: ${e.message}`));
  const [branch, status, counts, last, remote] = await Promise.all([
    g(['rev-parse', '--abbrev-ref', 'HEAD']),
    g(['status', '--porcelain']),
    g(['rev-list', '--left-right', '--count', 'HEAD...@{u}']),
    g(['log', '-1', '--format=%h%x09%s%x09%cr']),
    g(['remote', 'get-url', 'origin']),
  ]);
  const [ahead, behind] = counts ? counts.split(/\s+/).map(Number) : [0, 0];
  const [hash, subject, when] = last.split('\t');
  return {
    isRepo: true,
    branch,
    // Lockfile edits from installs don't count: they're reset automatically on update.
    changed: status ? status.split('\n').filter((l) => !(l.slice(0, 2) !== '??' && LOCKFILE.test(l.slice(3).replace(/^"|"$/g, '')))).length : 0,
    ahead,
    behind,
    hasUpstream: !!counts,
    lastCommit: hash ? { hash, subject, when } : null,
    webUrl: webUrl(remote),
  };
}

// ---------- adding apps ----------

// Accepts ~, and paths pasted with quotes (Windows "Copy as path").
function resolveDir(input) {
  const s = String(input || '').trim().replace(/^["']|["']$/g, '');
  if (!s) throw new Error('Enter a folder path');
  return path.resolve(s.replace(/^~(?=$|[\\/])/, os.homedir()));
}

function addLocal(dir, extra = {}) {
  const abs = resolveDir(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Not a folder: ${abs}`);
  const existing = store.findByPath(abs);
  if (existing) return existing;
  const d = detect(abs);
  const app = store.addApp({
    name: d.name || path.basename(abs),
    path: abs,
    type: d.type,
    framework: d.framework || '',
    start: d.start,
    install: d.install,
    build: d.build || '',
    prodStart: d.prodStart || '',
    dirs: d.dirs || [''],
    mode: 'dev',
    url: d.url || '',
    port: d.port || '',
    env: d.env || {},
    ...extra,
  });
  emitApp(app.id);
  return app;
}

function normalizeRepoUrl(input) {
  const s = input.trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return `https://github.com/${s}.git`;
  if (/^(https:\/\/|ssh:\/\/|git@)[^\s]+$/.test(s)) return s;
  throw new Error('Enter a GitHub URL or owner/repo');
}

async function cloneRepo(input, { installAfter = true } = {}) {
  const url = normalizeRepoUrl(input);
  const root = path.resolve(store.getSettings().appsDir.replace(/^~(?=$|[\\/])/, os.homedir()));
  const dirName = url.replace(/\.git$/, '').split(/[/:]/).pop();
  const target = path.join(root, dirName);
  if (store.findByPath(target)) throw new Error(`Already added: ${target}`);
  if (fs.existsSync(target)) return addLocal(target, { repoUrl: url }); // already cloned, just register
  fs.mkdirSync(root, { recursive: true });

  const app = store.addApp({ name: dirName, path: target, type: 'cloning', framework: '', start: '', install: '', url: '', port: '', repoUrl: url });
  emitApp(app.id);
  // Run in background; progress shows in the app's logs.
  (async () => {
    const code = await runTask(app.id, 'clone', ['git', 'clone', '--progress', '--', url, target], root);
    if (code !== 0) return store.updateApp(app.id, { type: 'unknown' }) && emitApp(app.id);
    redetect(app.id);
    if (installAfter && store.getApp(app.id).install) await install(app.id).catch((e) => sys(app.id, e.message));
  })();
  return app;
}

function redetect(id) {
  const app = store.getApp(id);
  const d = detect(app.path);
  const mode = d.prodStart ? app.mode : 'dev';
  store.updateApp(id, { type: d.type, framework: d.framework || '', start: d.start, install: d.install, build: d.build || '', prodStart: d.prodStart || '', dirs: d.dirs || [''], mode, ...(d.url ? { url: d.url } : {}), ...(d.port ? { port: d.port } : {}) });
  emitApp(id);
  return store.getApp(id);
}

function scan(dir) {
  const abs = resolveDir(dir);
  const added = [];
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const full = path.join(abs, ent.name);
    if (store.findByPath(full) || !looksLikeProject(full)) continue;
    added.push(addLocal(full));
  }
  return added;
}

// Re-run detection for apps that still have no start command (or predate subfolder support).
function redetectIfMissing() {
  for (const a of store.listApps()) {
    if (a.type === 'cloning' || !fs.existsSync(a.path)) continue;
    if (!a.start) { redetect(a.id); continue; }
    // Older apps: only fill in fields that didn't exist yet, never overwrite edited commands.
    if (a.prodStart === undefined || a.dirs === undefined) {
      const d = detect(a.path);
      const patch = { dirs: a.dirs || d.dirs || [''] };
      if (a.prodStart === undefined) Object.assign(patch, { build: d.build || '', prodStart: d.prodStart || '', mode: 'dev' });
      store.updateApp(a.id, patch);
    }
  }
}

async function remove(id) {
  await stop(id);
  const r = rt(id);
  if (r.task) killTree(r.task.proc, 'SIGKILL');
  const wasPublic = !!(store.getApp(id) || {}).public;
  store.removeApp(id);
  runtime.delete(id);
  events.emit('event', { type: 'removed', id });
  if (wasPublic) syncCaddy();
}

// ---------- misc ----------

function listGithubRepos() {
  const jq = '.[] | {nameWithOwner: .full_name, url: .html_url, description, updatedAt: .updated_at, isPrivate: .private}';
  const args = ['api', '--paginate', 'user/repos?per_page=100&sort=updated', '--jq', jq];
  return new Promise((resolve, reject) => {
    execFile('gh', args, { timeout: 60000, maxBuffer: 32 * 1024 * 1024 }, (err, out, stderr) => {
      if (err) {
        return reject(new Error(err.code === 'ENOENT'
          ? 'GitHub CLI (gh) is not installed. Install it and run "gh auth login" to see your repos here, or paste a repo URL above.'
          : `${stderr.trim() || err.message} (run "gh auth login" if you haven't)`));
      }
      resolve(out.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    });
  });
}

function openPath(id, what) {
  const app = store.getApp(id);
  if (what === 'editor') {
    const editor = store.getSettings().editorCommand || 'code';
    spawn(editor, [isWin ? `"${app.path}"` : app.path], { detached: true, stdio: 'ignore', shell: isWin }).on('error', () => {}).unref();
  } else {
    const opener = isWin ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(opener, [app.path], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  }
}

async function shutdown() {
  await Promise.all([...runtime.keys()].map(stop));
}

module.exports = {
  events, view, start, stop, restart, install, pull, update, gitInfo, addLocal, cloneRepo, redetect, scan, remove,
  listGithubRepos, openPath, shutdown, emitApp, setMode, sys, redetectIfMissing, applyEdit,
  syncCaddy, caddyStatus: async () => ({ ...(await caddy.status()), last: lastCaddy }),
  logs: (id) => rt(id).logs,
  clearLogs: (id) => { rt(id).logs = []; },
};
