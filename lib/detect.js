// Figures out what kind of project a folder is and how to install/start it.
const fs = require('fs');
const path = require('path');

const isWin = process.platform === 'win32';

function detect(dir) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  const read = (f) => {
    try {
      return fs.readFileSync(path.join(dir, f), 'utf8');
    } catch {
      return '';
    }
  };
  const json = (f) => {
    try {
      return JSON.parse(read(f));
    } catch {
      return null;
    }
  };

  if (!fs.existsSync(dir)) return { type: 'missing', start: '', install: '' };

  // 1. Explicit override shipped in the repo.
  const manifest = json('app-manager.json');
  if (manifest) {
    return {
      type: manifest.type || 'custom',
      framework: manifest.framework || '',
      start: manifest.start || '',
      install: manifest.install || '',
      build: manifest.build || '',
      prodStart: manifest.prodStart || '',
      url: manifest.url || '',
      port: manifest.port || '',
      env: manifest.env || {},
      name: manifest.name || '',
    };
  }

  // 2. Node / JS
  if (has('package.json')) {
    const pkg = json('package.json') || {};
    const pm = has('pnpm-lock.yaml') ? 'pnpm'
      : has('yarn.lock') ? 'yarn'
      : has('bun.lockb') || has('bun.lock') ? 'bun'
      : 'npm';
    const run = (s) => (pm === 'npm' ? (s === 'start' ? 'npm start' : `npm run ${s}`) : pm === 'bun' ? `bun run ${s}` : `${pm} ${s}`);
    const scripts = pkg.scripts || {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const script = ['dev', 'start', 'serve', 'develop', 'preview'].find((s) => scripts[s]);
    const entry = [pkg.main, 'server.js', 'index.js', 'app.js', 'main.js'].find((f) => f && has(f));
    const framework = deps.next ? 'Next.js'
      : deps.electron ? 'Electron'
      : deps.vite ? 'Vite'
      : deps['react-scripts'] ? 'Create React App'
      : deps.astro ? 'Astro'
      : deps['@sveltejs/kit'] ? 'SvelteKit'
      : deps.nuxt ? 'Nuxt'
      : deps.expo ? 'Expo'
      : deps.express ? 'Express'
      : deps.fastify ? 'Fastify'
      : '';
    // Production: build, then serve the build. Only offered when there's a build script.
    const build = scripts.build ? run('build') : '';
    const prodStart = !build ? ''
      : framework === 'Create React App' ? 'npx --yes serve -s build'
      : scripts.start ? run('start')
      : scripts.preview ? run('preview')
      : '';
    return {
      type: 'node',
      framework,
      start: script ? run(script) : entry ? `node ${entry}` : '',
      install: `${pm} install`,
      build: prodStart ? build : '',
      prodStart,
    };
  }

  // 3. Deno
  const denoCfg = json('deno.json') || json('deno.jsonc');
  if (denoCfg) {
    const task = ['dev', 'start', 'serve'].find((t) => denoCfg.tasks && denoCfg.tasks[t]);
    const entry = ['main.ts', 'server.ts', 'mod.ts'].find(has);
    return { type: 'deno', start: task ? `deno task ${task}` : entry ? `deno run -A ${entry}` : '', install: 'deno install' };
  }

  // 4. Python
  const pyFiles = ['manage.py', 'app.py', 'main.py', 'streamlit_app.py', 'run.py', 'server.py', 'bot.py'];
  if (['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py'].some(has) || pyFiles.some(has)) {
    const reqs = (read('requirements.txt') + read('pyproject.toml') + read('Pipfile')).toLowerCase();
    const runner = has('uv.lock') ? 'uv run ' : has('poetry.lock') ? 'poetry run ' : has('Pipfile') ? 'pipenv run ' : '';
    const hasVenv = has('.venv') || has('venv');
    const py = runner || hasVenv || isWin ? 'python' : 'python3';
    let install = '';
    if (has('uv.lock')) install = 'uv sync';
    else if (has('poetry.lock')) install = 'poetry install';
    else if (has('Pipfile')) install = 'pipenv install';
    else if (has('requirements.txt') || has('pyproject.toml') || has('setup.py')) {
      const target = has('requirements.txt') ? '-r requirements.txt' : '-e .';
      // Create a local .venv first; it's put on PATH automatically when commands run.
      install = `${hasVenv ? '' : `${py} -m venv .venv && `}python -m pip install ${target}`;
    }

    let start = '';
    let framework = '';
    const main = pyFiles.find(has);
    if (has('manage.py')) {
      framework = 'Django';
      start = `${runner}python manage.py runserver`;
    } else if (reqs.includes('streamlit')) {
      framework = 'Streamlit';
      start = `${runner}streamlit run ${['streamlit_app.py', 'app.py', 'main.py'].find(has) || main}`;
    } else if (reqs.includes('fastapi') && main) {
      framework = 'FastAPI';
      start = `${runner}uvicorn ${main.replace(/\.py$/, '')}:app --reload`;
    } else if (reqs.includes('flask') && main && !read(main).includes('.run(')) {
      framework = 'Flask';
      start = `${runner}flask --app ${main.replace(/\.py$/, '')} run`;
    } else if (main) {
      framework = reqs.includes('flask') ? 'Flask' : reqs.includes('gradio') ? 'Gradio' : '';
      start = `${runner}python ${main}`;
    }
    return { type: 'python', framework, start, install };
  }

  // 5. Docker Compose
  const compose = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].find(has);
  if (compose) return { type: 'docker', framework: 'Compose', start: 'docker compose up', install: 'docker compose build' };

  // 6. Other ecosystems
  if (has('Cargo.toml')) return { type: 'rust', start: 'cargo run', install: 'cargo build' };
  if (has('go.mod')) return { type: 'go', start: 'go run .', install: 'go mod download' };
  if (has('Gemfile')) {
    return {
      type: 'ruby',
      framework: has('bin/rails') ? 'Rails' : '',
      start: has('bin/rails') ? 'bin/rails server' : has('config.ru') ? 'bundle exec rackup' : '',
      install: 'bundle install',
    };
  }
  if (has('artisan')) return { type: 'php', framework: 'Laravel', start: 'php artisan serve', install: 'composer install' };
  if (has('composer.json')) return { type: 'php', start: 'php -S localhost:8000', install: 'composer install' };

  // 7. Generic runners
  const procfile = read('Procfile').match(/^web:\s*(.+)$/m);
  if (procfile) return { type: 'procfile', start: procfile[1].trim(), install: '' };
  const make = read('Makefile').match(/^(run|dev|start|serve):/m);
  if (make) return { type: 'make', start: `make ${make[1]}`, install: /^install:/m.test(read('Makefile')) ? 'make install' : '' };
  if (has('index.html')) return { type: 'static', start: 'npx --yes serve .', install: '' };

  return { type: 'unknown', start: '', install: '' };
}

// A folder looks like a project if we can detect it or it's a git repo.
function looksLikeProject(dir) {
  return fs.existsSync(path.join(dir, '.git')) || detect(dir).type !== 'unknown';
}

module.exports = { detect, looksLikeProject };
