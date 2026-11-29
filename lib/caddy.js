// Caddy integration: App Manager owns one marked section of your Caddyfile, writes a
// site block per hosted app, and tells the running Caddy to reload via its admin API.
// Everything outside the marked section is left alone.
const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('./store');

const START = '# >>> app-manager: this section is managed by App Manager; edits here are overwritten';
const END = '# <<< app-manager';

function config() {
  const s = store.getSettings();
  const file = s.caddyfile || (process.platform === 'win32' ? 'C:\\caddy\\Caddyfile' : path.join(os.homedir(), 'caddy', 'Caddyfile'));
  return { file, admin: (s.caddyAdmin || 'http://localhost:2019').replace(/\/+$/, '') };
}

// "https://Goalpost.training/, www.goalpost.training" -> ['goalpost.training', 'www.goalpost.training']
function parseDomains(input) {
  return String(input || '')
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, ''))
    .filter(Boolean);
}

function validateDomains(list) {
  for (const d of list) {
    if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) {
      throw new Error(`"${d}" doesn't look like a domain name (example: goalpost.training)`);
    }
  }
}

function siteBlock({ domains, port, fixHost }) {
  // Vite/Astro reject unknown Host headers; present the request as localhost to them.
  const proxy = fixHost
    ? `\treverse_proxy localhost:${port} {\n\t\theader_up Host {upstream_hostport}\n\t}`
    : `\treverse_proxy localhost:${port}`;
  return `${domains.join(', ')} {\n${proxy}\n}`;
}

function stripManaged(text) {
  const a = text.indexOf(START);
  const b = text.indexOf(END);
  if (a === -1 || b === -1 || b < a) return text;
  return (text.slice(0, a) + text.slice(b + END.length)).replace(/\n{3,}/g, '\n\n');
}

// Remove top-level site blocks (outside our section) that serve any of `domains`,
// e.g. the block you wrote by hand before App Manager took over. Returns removed addresses.
function adoptBlocks(text, domains) {
  const lines = text.split(/\r?\n/);
  const keep = [];
  const removed = [];
  let depth = 0;
  let block = null; // { start, header, lines }
  const code = (l) => l.replace(/(^|\s)#.*$/, '');
  for (const line of lines) {
    const c = code(line);
    const opens = (c.match(/{/g) || []).length;
    const closes = (c.match(/}/g) || []).length;
    if (depth === 0 && opens > 0 && !block) {
      const header = c.slice(0, c.indexOf('{')).trim();
      const addrs = parseDomains(header);
      block = { lines: [line], match: header && addrs.some((x) => domains.includes(x)), header };
    } else if (block) {
      block.lines.push(line);
    } else {
      keep.push(line);
    }
    depth += opens - closes;
    if (block && depth <= 0) {
      if (block.match) removed.push(block.header);
      else keep.push(...block.lines);
      block = null;
      depth = 0;
    }
  }
  if (block) keep.push(...block.lines); // unbalanced: leave as is
  return { text: keep.join('\n'), removed };
}

async function adminLoad(admin, text) {
  const res = await fetch(`${admin}/load`, {
    method: 'POST',
    headers: { 'content-type': 'text/caddyfile' },
    body: text,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let msg = body;
    try { msg = JSON.parse(body).error || body; } catch {}
    throw new Error(msg.trim() || `Caddy returned ${res.status}`);
  }
}

async function status() {
  const { file, admin } = config();
  let reachable = false;
  try {
    const r = await fetch(`${admin}/config/`, { signal: AbortSignal.timeout(2000) });
    reachable = r.ok;
  } catch {}
  return { file, admin, fileExists: fs.existsSync(file), reachable };
}

// sites: [{ domains, port, fixHost }]. Writes the Caddyfile, then reloads Caddy.
// Returns { ok, written, reloaded, adopted, error }.
async function sync(sites) {
  const { file, admin } = config();
  const result = { ok: false, written: false, reloaded: false, adopted: [], error: '' };
  try {
    let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!text && !sites.length) return { ...result, ok: true };
    const original = text;

    text = stripManaged(text);
    const adopted = adoptBlocks(text, sites.flatMap((s) => s.domains));
    if (adopted.removed.length) {
      fs.writeFileSync(`${file}.bak`, original); // keep what you had
      result.adopted = adopted.removed;
      text = adopted.text.replace(/\n{3,}/g, '\n\n');
    }
    text = text.replace(/\s+$/, '');
    if (sites.length) text += `${text ? '\n\n' : ''}${START}\n\n${sites.map(siteBlock).join('\n\n')}\n\n${END}`;
    text += '\n';

    if (text !== original) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      result.written = true;
    }
    try {
      await adminLoad(admin, text);
      result.reloaded = true;
      result.ok = true;
    } catch (e) {
      result.error = e.name === 'TimeoutError' || /fetch failed|ECONNREFUSED/.test(e.message + (e.cause ? e.cause.code : ''))
        ? `Caddy isn't running (couldn't reach ${admin}). The Caddyfile is saved; start Caddy and it will pick it up.`
        : `Caddy rejected the config: ${e.message}`;
    }
  } catch (e) {
    result.error = `Couldn't write ${file}: ${e.message}`;
  }
  return result;
}

module.exports = { parseDomains, validateDomains, sync, status, config, _test: { adoptBlocks, stripManaged, siteBlock } };
