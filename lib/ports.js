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

// Flag for tools that need the port on the command line. '' = rely on the PORT env var.
// Order matters: more specific patterns first.
const FLAGS = [
  [/\bvitest\b/, () => ''],
  [/\bvite\b/, (p) => `--port ${p}`],
  [/\bastro\b/, (p) => `--port ${p}`],
  [/\bnuxi?\b/, (p) => `--port ${p}`],
  [/\bnext\s+(dev|start)\b/, (p) => `-p ${p}`],
  [/\bng\s+serve\b/, (p) => `--port ${p}`],
  [/\bgatsby\s+develop\b/, (p) => `-p ${p}`],
  [/\bwebpack(-dev-server|\s+serve)\b/, (p) => `--port ${p}`],
  [/\bsirv\b/, (p) => `--port ${p}`],
  [/\bmanage\.py\s+runserver\b/, (p) => `${p}`],
  [/\bflask\b.*\brun\b/, (p) => `--port ${p}`],
  [/\buvicorn\b/, (p) => `--port ${p}`],
  [/\bstreamlit\s+run\b/, (p) => `--server.port ${p}`],
  [/\bhttp\.server\b/, (p) => `${p}`],
  [/\bartisan\s+serve\b/, (p) => `--port=${p}`],
  [/\brails\s+s(erver)?\b|\brackup\b/, (p) => `-p ${p}`],
  [/\bjekyll\s+serve\b|\bhugo\s+server\b/, (p) => `--port ${p}`],
  [/\bserve\b/, (p) => `-l ${p}`], // npx serve
];
const HAS_PORT = /(--port|--server\.port|-p|-l|--listen)[=\s]+\d+|\brunserver\s+[\d.:]+|\bhttp\.server\s+\d+/;

function scriptsIn(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {};
  } catch {
    return {};
  }
}

// Returns { cmd, note } — the command with a port flag added when the tool needs one.
function withPort(cmd, port, appDir) {
  if (!port) return { cmd };
  if (/\bconcurrently\b/.test(cmd)) {
    return { cmd, note: 'this app runs several services, so the port is only passed as the PORT variable' };
  }

  // Peel off a leading "cd sub && " so we look at the right package.json.
  let prefix = '';
  let rest = cmd;
  let dir = appDir;
  const cd = cmd.match(/^cd\s+(?:"([^"]+)"|(\S+))\s+&&\s+/);
  if (cd) {
    prefix = cd[0];
    rest = cmd.slice(prefix.length);
    dir = path.join(appDir, cd[1] || cd[2]);
  }

  // Direct "php -S host:port": swap the port in place.
  if (/\bphp\s+-S\s+\S+:\d+/.test(rest)) return { cmd: prefix + rest.replace(/(-S\s+\S+:)\d+/, `$1${port}`) };

  // "npm run dev" etc: look at what the script actually runs.
  let body = rest;
  let pm = null;
  const run = rest.match(/^(npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)\s*$/);
  if (run && scriptsIn(dir)[run[2]]) {
    pm = run[1];
    body = scriptsIn(dir)[run[2]];
  }

  const hit = FLAGS.find(([re]) => re.test(body));
  const flag = hit ? hit[1](port) : '';
  if (!flag) return { cmd };
  if (HAS_PORT.test(body)) return { cmd, note: 'the start command already sets its own port' };
  return { cmd: `${prefix}${rest}${pm === 'npm' ? ' -- ' : ' '}${flag}` };
}

module.exports = { isPortFree, findFreePort, withPort };
