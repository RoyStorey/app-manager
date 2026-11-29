// Port helpers: check whether a port is free, find the next free one, and add
// the right "--port" flag for tools that ignore the PORT environment variable.
const net = require('net');
const fs = require('fs');
const path = require('path');

function canConnect(port, host) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(300);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

function canListen(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (e) => resolve(!['EADDRINUSE', 'EACCES'].includes(e.code))); // other errors: e.g. no IPv6
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)));
  });
}

// Free = nothing answers on it and we could bind it ourselves (IPv4 and IPv6).
async function isPortFree(port) {
  if ((await canConnect(port, '127.0.0.1')) || (await canConnect(port, '::1'))) return false;
  return (await canListen(port, '0.0.0.0')) && (await canListen(port, '::'));
}

async function findFreePort(start, tries = 100) {
  for (let p = start; p < start + tries && p <= 65535; p++) {
    if (await isPortFree(p)) return p;
  }
  throw new Error(`No free port found from ${start} to ${start + tries - 1}`);
}

// Per-tool flags: `port` for tools that ignore the PORT env var, `host` to listen on
// all network interfaces (needed for LAN access / port forwarding). Most specific first.
const TOOLS = [
  { re: /\bvitest\b/ },
  { re: /\bvite\b/, port: (p) => `--port ${p}`, host: '--host' },
  { re: /\bastro\b/, port: (p) => `--port ${p}`, host: '--host' },
  { re: /\bnuxi?\b/, port: (p) => `--port ${p}`, host: '--host 0.0.0.0' },
  { re: /\bnext\s+(dev|start)\b/, port: (p) => `-p ${p}`, host: '-H 0.0.0.0' },
  { re: /\bng\s+serve\b/, port: (p) => `--port ${p}`, host: '--host 0.0.0.0' },
  { re: /\bgatsby\s+(develop|serve)\b/, port: (p) => `-p ${p}`, host: '-H 0.0.0.0' },
  { re: /\bwebpack(-dev-server|\s+serve)\b/, port: (p) => `--port ${p}`, host: '--host 0.0.0.0' },
  { re: /\bsirv\b/, port: (p) => `--port ${p}`, host: '--host 0.0.0.0' },
  { re: /\bmanage\.py\s+runserver\b/, addr: true },
  { re: /\bflask\b.*\brun\b/, port: (p) => `--port ${p}`, host: '--host 0.0.0.0' },
  { re: /\buvicorn\b/, port: (p) => `--port ${p}`, host: '--host 0.0.0.0' },
  { re: /\bstreamlit\s+run\b/, port: (p) => `--server.port ${p}`, host: '--server.address 0.0.0.0' },
  { re: /\bhttp\.server\b/, port: (p) => `${p}`, host: '--bind 0.0.0.0' },
  { re: /\bartisan\s+serve\b/, port: (p) => `--port=${p}`, host: '--host=0.0.0.0' },
  { re: /\brails\s+s(erver)?\b|\brackup\b/, port: (p) => `-p ${p}`, host: '-b 0.0.0.0' },
  { re: /\bjekyll\s+serve\b/, port: (p) => `--port ${p}`, host: '--host 0.0.0.0' },
  { re: /\bhugo\s+server\b/, port: (p) => `--port ${p}`, host: '--bind 0.0.0.0' },
  { re: /\bserve\b/, port: (p) => `-l ${p}` }, // npx serve: listens on all interfaces already
];
const HAS_PORT = /(--port|--server\.port|-p|-l|--listen)[=\s]+\d+|\brunserver\s+[\d.:]+|\bhttp\.server\s+\d+/;
const HAS_HOST = /(--host|--hostname|-H|-b|--bind|--server\.address)(?=[=\s]|$)|0\.0\.0\.0/;

function scriptsIn(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {};
  } catch {
    return {};
  }
}

// Add port / network flags to a start command. Returns { cmd, notes }.
//   port:   number to run on (also passed as PORT by the caller)
//   expose: listen on all network interfaces instead of just this computer
function adjustCommand(cmd, { port, expose } = {}, appDir) {
  const notes = [];
  if (!port && !expose) return { cmd, notes };
  if (/\bconcurrently\b/.test(cmd)) {
    notes.push('this app runs several services, so port/network settings are only passed as PORT/HOST variables');
    return { cmd, notes };
  }

  // Peel off a leading "cd sub && " so we read the right package.json.
  let prefix = '';
  let rest = cmd;
  let dir = appDir;
  const cd = cmd.match(/^cd\s+(?:"([^"]+)"|(\S+))\s+&&\s+/);
  if (cd) {
    prefix = cd[0];
    rest = cmd.slice(prefix.length);
    dir = path.join(appDir, cd[1] || cd[2]);
  }

  // "php -S host:port": rewrite in place.
  const php = rest.match(/\bphp\s+-S\s+([^\s:]+):(\d+)/);
  if (php) {
    return { cmd: prefix + rest.replace(php[0], `php -S ${expose ? '0.0.0.0' : php[1]}:${port || php[2]}`), notes };
  }

  // "npm run dev", "npm run preview -- --host", "pnpm dev": look at what the script runs.
  let body = rest;
  let pm = null;
  let hasSep = false;
  const run = rest.match(/^(npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)(\s+--(?=\s|$))?(.*)$/);
  if (run && scriptsIn(dir)[run[2]]) {
    pm = run[1];
    hasSep = !!run[3];
    body = `${scriptsIn(dir)[run[2]]} ${run[4] || ''}`;
  }

  const tool = TOOLS.find((t) => t.re.test(body));
  const flags = [];
  if (tool && tool.addr) {
    // Django: one "host:port" argument.
    if (HAS_PORT.test(body)) notes.push('the start command already sets its own address');
    else flags.push(`${expose ? '0.0.0.0' : '127.0.0.1'}:${port || 8000}`);
  } else if (tool) {
    if (port && tool.port) {
      if (HAS_PORT.test(body)) notes.push('the start command already sets its own port');
      else flags.push(tool.port(port));
    }
    if (expose && tool.host && !HAS_HOST.test(body)) flags.push(tool.host);
  }
  if (!flags.length) return { cmd, notes };
  const sep = pm === 'npm' && !hasSep ? ' --' : '';
  return { cmd: `${prefix}${rest}${sep} ${flags.join(' ')}`, notes };
}

// Vite and Astro block requests whose Host header they don't recognise (e.g. your domain),
// so Caddy needs to present requests to them as localhost.
function rejectsUnknownHosts(cmd, appDir, dirs = ['']) {
  const re = /\b(vite|astro)\b(?!st)/;
  if (re.test(cmd)) return true;
  return dirs.some((d) => Object.values(scriptsIn(path.join(appDir, d))).some((s) => re.test(s)));
}

// This computer's LAN IPv4 addresses, for showing a "network" URL.
function lanAddresses() {
  const out = [];
  for (const list of Object.values(require('os').networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

module.exports = { isPortFree, findFreePort, adjustCommand, lanAddresses, rejectsUnknownHosts };
