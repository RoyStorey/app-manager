#!/usr/bin/env node
// App Manager: a local dashboard to run, update and manage all your projects.
const http = require('http');
const fs = require('fs');
const path = require('path');
const store = require('./lib/store');
const m = require('./lib/manager');

const argPort = process.argv.indexOf('--port');
const PORT = Number(argPort > -1 ? process.argv[argPort + 1] : process.env.PORT) || 4321;
const HOST = '127.0.0.1'; // local only: this server can run commands on your machine
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const send = (res, code, data) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
};

const readBody = (req) => new Promise((resolve, reject) => {
  let s = '';
  req.on('data', (c) => { s += c; if (s.length > 1e6) req.destroy(); });
  req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
});

// Block other websites from driving this API (DNS rebinding / CSRF).
function allowed(req) {
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return false;
  if (req.method !== 'GET' && req.headers['x-app-manager'] !== '1') return false;
  return true;
}

const EDITABLE = ['name', 'path', 'start', 'install', 'build', 'prodStart', 'url', 'port', 'env', 'expose', 'public', 'domain', 'autoStart', 'notes'];

async function api(req, res, parts, query) {
  const [, , resource, id, action] = parts; // /api/<resource>/<id>/<action>
  const method = req.method;

  if (resource === 'events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': connected\n\n');
    const onEvent = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    m.events.on('event', onEvent);
    req.on('close', () => { m.events.off('event', onEvent); clearInterval(ping); });
    return;
  }

  if (resource === 'settings') {
    if (method === 'GET') return send(res, 200, store.getSettings());
    if (method === 'PUT') {
      const b = await readBody(req);
      const before = JSON.stringify([store.getSettings().caddyfile, store.getSettings().caddyAdmin]);
      const saved = store.updateSettings({ appsDir: b.appsDir, editorCommand: b.editorCommand, caddyfile: b.caddyfile, caddyAdmin: b.caddyAdmin });
      if (before !== JSON.stringify([saved.caddyfile, saved.caddyAdmin]) && store.listApps().some((a) => a.public)) m.syncCaddy();
      return send(res, 200, saved);
    }
  }

  if (resource === 'caddy') {
    if (method === 'GET') return send(res, 200, await m.caddyStatus());
    if (method === 'POST' && id === 'sync') return send(res, 200, await m.syncCaddy());
  }

  if (resource === 'github' && id === 'repos') return send(res, 200, await m.listGithubRepos());

  if (resource === 'scan' && method === 'POST') {
    const b = await readBody(req);
    return send(res, 200, m.scan(b.dir || store.getSettings().appsDir).map(m.view));
  }

  if (resource === 'bulk' && method === 'POST') {
    const apps = store.listApps();
    if (id === 'fetch') {
      const out = {};
      await Promise.all(apps.map(async (a) => { out[a.id] = await m.gitInfo(a.id, { fetch: true }); }));
      return send(res, 200, out);
    }
    if (id === 'update') {
      // Only repos with no local changes that are behind.
      const targets = [];
      for (const a of apps) {
        const g = await m.gitInfo(a.id);
        if (g.isRepo && g.behind > 0 && !g.changed) targets.push(a.id);
      }
      (async () => { for (const t of targets) await m.update(t).catch(() => {}); })();
      return send(res, 200, { started: targets.length });
    }
  }

  if (resource !== 'apps') return send(res, 404, { error: 'Not found' });

  if (!id) {
    if (method === 'GET') return send(res, 200, store.listApps().map(m.view));
    if (method === 'POST') {
      const b = await readBody(req);
      const app = b.repo ? await m.cloneRepo(b.repo, { installAfter: b.install !== false }) : m.addLocal(b.path);
      return send(res, 200, m.view(app));
    }
  }

  const app = store.getApp(id);
  if (!app) return send(res, 404, { error: 'App not found' });

  if (!action) {
    if (method === 'GET') return send(res, 200, m.view(app));
    if (method === 'PATCH') {
      const b = await readBody(req);
      const patch = Object.fromEntries(Object.entries(b).filter(([k]) => EDITABLE.includes(k)));
      const result = await m.applyEdit(id, patch);
      return send(res, 200, { ...m.view(store.getApp(id)), ...result });
    }
    if (method === 'DELETE') { await m.remove(id); return send(res, 200, { ok: true }); }
  }

  if (method === 'GET' && action === 'logs') return send(res, 200, m.logs(id));
  if (method === 'GET' && action === 'git') return send(res, 200, await m.gitInfo(id, { fetch: query.get('fetch') === '1' }));

  if (method === 'POST') {
    const actions = {
      start: () => { m.start(id).catch((e) => m.sys(id, e.message)); },
      mode: async () => m.setMode(id, (await readBody(req)).mode),
      stop: () => m.stop(id),
      restart: () => { m.restart(id).catch((e) => m.sys(id, e.message)); },
      redetect: () => m.redetect(id),
      'clear-logs': () => m.clearLogs(id),
      open: async () => m.openPath(id, (await readBody(req)).what),
      // Long-running: kick off and return; progress arrives via events.
      pull: () => { m.pull(id).catch(() => {}); },
      install: () => { m.install(id).catch(() => {}); },
      update: () => { m.update(id).catch(() => {}); },
      'stash-update': () => { m.update(id, { stash: true }).catch(() => {}); },
    };
    if (!actions[action]) return send(res, 404, { error: 'Unknown action' });
    if (action === 'install' && !app.install) throw new Error('No install command for this app');
    if (['pull', 'install', 'update', 'stash-update'].includes(action) && m.view(app).task) throw new Error(`Busy: ${m.view(app).task} is running`);
    await actions[action]();
    return send(res, 200, m.view(store.getApp(id) || app));
  }

  send(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  if (!allowed(req)) return send(res, 403, { error: 'Forbidden' });
  const u = new URL(req.url, 'http://localhost');
  const parts = u.pathname.split('/');
  try {
    if (parts[1] === 'api') return await api(req, res, parts, u.searchParams);
    const file = path.join(PUBLIC, u.pathname === '/' ? 'index.html' : path.normalize(u.pathname));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

m.redetectIfMissing();
if (store.listApps().some((a) => a.public)) m.syncCaddy(); // make sure Caddy matches on startup

server.listen(PORT, HOST, () => {
  console.log(`App Manager running at http://localhost:${PORT}`);
  for (const a of store.listApps()) {
    if (a.autoStart) try { m.start(a.id).catch(() => {}); } catch (e) { console.log(`Could not auto-start ${a.name}: ${e.message}`); }
  }
});

let quitting = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (quitting) process.exit(1);
    quitting = true;
    console.log('\nStopping apps…');
    await Promise.race([m.shutdown(), new Promise((r) => setTimeout(r, 10000))]);
    process.exit(0);
  });
}
