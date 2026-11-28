// Persists app definitions and settings as JSON files in ./data (or $APP_MANAGER_DATA).
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const DATA_DIR = process.env.APP_MANAGER_DATA || path.join(__dirname, '..', 'data');
const APPS_FILE = path.join(DATA_DIR, 'apps.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULT_SETTINGS = {
  appsDir: path.join(os.homedir(), 'apps'), // where GitHub clones go
  editorCommand: 'code',
};

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

let apps = readJson(APPS_FILE, []);
let settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };

module.exports = {
  listApps: () => apps,
  getApp: (id) => apps.find((a) => a.id === id),
  findByPath: (p) => apps.find((a) => path.resolve(a.path) === path.resolve(p)),
  addApp(app) {
    const full = { id: crypto.randomUUID().slice(0, 8), env: {}, autoStart: false, ...app };
    apps.push(full);
    writeJson(APPS_FILE, apps);
    return full;
  },
  updateApp(id, patch) {
    const app = apps.find((a) => a.id === id);
    if (!app) return null;
    Object.assign(app, patch, { id });
    writeJson(APPS_FILE, apps);
    return app;
  },
  removeApp(id) {
    apps = apps.filter((a) => a.id !== id);
    writeJson(APPS_FILE, apps);
  },
  getSettings: () => settings,
  updateSettings(patch) {
    settings = { ...settings, ...patch };
    writeJson(SETTINGS_FILE, settings);
    return settings;
  },
};
