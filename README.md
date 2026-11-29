# App Manager

A local dashboard to run, stop, update and clone all your apps, no matter how each one starts (npm, Python, Docker, Rust, Go…).

## Run it

Needs Node 18+. No dependencies.

```bash
npm start
```

Open http://localhost:4321. To use another port: `npm start -- --port 5000`.

## What it does

- **Add apps** from a local folder, from GitHub (clone by URL or pick from your repos), or **scan** a folder full of projects.
- **Auto-detects** how to install and start each app:
  | Detected | Start | Install |
  |---|---|---|
  | `package.json` (npm/pnpm/yarn/bun) | `dev` → `start` → `serve` script | `<pm> install` |
  | Python (Django, FastAPI, Flask, Streamlit, plain) | e.g. `python manage.py runserver` | creates `.venv` + `pip install`, or uv/poetry/pipenv |
  | `docker-compose.yml` / `compose.yaml` | `docker compose up` | `docker compose build` |
  | Deno, Rust, Go, Ruby/Rails, PHP/Laravel | the usual | the usual |
  | `Procfile`, `Makefile` (`run`/`dev`/`start`), `index.html` | `web:` line, `make run`, static server | |
  Every command is editable per app.
- **DEV / PROD switch** on each card. DEV runs the dev server (`npm run dev`). PROD runs the build (`npm run build`), then the production server (`npm start`, or `npm run preview` for Vite). Flipping it on a running app restarts it in the new mode. Shown for any app with a production start command; set one under ⋯ → Edit.
- **Start / stop / restart** with live logs. The app's URL is picked up from its output.
- **Git:** shows branch, commits behind/ahead and uncommitted changes. **Update** = pull, reinstall if something changed, restart if running. **Check updates** / **Update all** do this across every app (repos with local changes are skipped).
- **Ports:** set a port under ⋯ → Edit and the app runs on it. It's passed as `PORT` and, for tools that ignore that (Vite, Next, Astro, Flask, Django, uvicorn, Streamlit, Rails, Laravel, `serve`, …), as the right `--port` flag. If the port is taken, the next free one is used. Changing it on a running app restarts it.
- **Open to network:** tick it under ⋯ → Edit to make an app reachable from other devices (and port forwarding). Adds the right flag (`--host`, `-H 0.0.0.0`, `0.0.0.0:PORT`, …) and shows the app's network address on the card.
- **Host on the internet (Caddy):** under ⋯ → Edit, tick *Host on the internet* and enter a domain. App Manager writes a site block into its own section of your Caddyfile and reloads Caddy, which handles HTTPS. Site blocks you wrote by hand for the same domain are taken over (a `.bak` copy is kept). If the app's port shifts because it was busy, Caddy is re-pointed automatically. Caddyfile location and admin address are in Settings (default `C:\caddy\Caddyfile`, `http://localhost:2019`).
- Per-app env vars, notes, and **auto-start** when App Manager launches.
- Open any app in your editor (`code` by default) or file browser.

Project-local `.venv`, `venv` and `node_modules/.bin` are put on `PATH` automatically.

## Seeing your GitHub repos

The "From GitHub" tab lists your repos using the [GitHub CLI](https://cli.github.com). Install it and run:

```bash
gh auth login
```

Without it you can still paste any repo URL or `owner/repo`. Private repos clone using your normal git credentials.

## Tell it exactly how to run an app

Drop an `app-manager.json` in a project's root and it wins over auto-detection:

```json
{
  "name": "My App",
  "start": "npm run dev -- --host",
  "install": "npm ci",
  "build": "npm run build",
  "prodStart": "npm start",
  "port": 3000,
  "url": "http://localhost:3000",
  "env": { "NODE_ENV": "development" }
}
```

Tip: add this line to your global `CLAUDE.md` so new projects come with one:

> When creating a new app, add an `app-manager.json` in the root with `name`, `start`, `install`, `build`, `prodStart`, and `port`.

## Notes

- Only listens on `127.0.0.1`, and rejects requests from other websites, because it can run commands on your machine.
- Your app list lives in `data/` (git-ignored). Set `APP_MANAGER_DATA` to keep it somewhere else.
- Stopping App Manager (Ctrl+C) stops the apps it started.
