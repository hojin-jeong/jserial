// Minimally resolves and evaluates the package's CommonJS modules in the
// browser, honoring package.json's `browser` field the way a bundler would.
const fetchCache = new Map();

function normalizePath(path) {
  const url = new URL(path, location.origin);
  return url.pathname;
}

async function fetchText(path) {
  if (fetchCache.has(path)) return fetchCache.get(path);
  const response = await fetch(path, { cache: 'no-store' });
  const text = response.ok ? await response.text() : null;
  if (!response.ok && response.status !== 404) {
    throw new Error(`fetch ${path}: HTTP ${response.status}`);
  }
  fetchCache.set(path, text);
  return text;
}

async function fetchJson(path) {
  const text = await fetchText(path);
  if (text === null) throw new Error(`missing ${path}`);
  return JSON.parse(text);
}

const REQUIRE_RE = /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;

function listRequires(source) {
  const specs = new Set();
  for (const match of source.matchAll(REQUIRE_RE)) specs.add(match[2]);
  return [...specs];
}

export async function loadSerializer() {
  const pkg = await fetchJson('/package.json');
  const fileBrowser = new Map();
  const bareBrowser = new Map();
  if (pkg.browser && typeof pkg.browser === 'object') {
    for (const [key, value] of Object.entries(pkg.browser)) {
      const mapped = value === false ? false : normalizePath('/' + value.replace(/^\.\//, ''));
      if (key.startsWith('.') || key.startsWith('/')) {
        fileBrowser.set(normalizePath('/' + key.replace(/^\.\//, '')), mapped);
      } else {
        bareBrowser.set(key, mapped);
      }
    }
  }
  const entry = '/' + (pkg.main || 'index.js').replace(/^\.\//, '');
  const files = new Map();
  const resolutions = new Map();
  const esm = new Map();
  const modules = new Map();
  const emptyModule = {};

  async function resolveFile(path) {
    const mapped = fileBrowser.get(path);
    if (mapped === false) return { kind: 'empty' };
    const target = mapped || path;
    const candidates = [target];
    if (!target.endsWith('.js')) {
      candidates.push(target + '.js', target + '/index.js');
    }
    for (const candidate of candidates) {
      const text = await fetchText(candidate);
      if (text !== null) {
        const finalMapped = fileBrowser.get(candidate);
        if (finalMapped === false) return { kind: 'empty' };
        if (finalMapped && finalMapped !== candidate) {
          return resolveFile(finalMapped);
        }
        return { kind: 'file', path: candidate, source: text };
      }
    }
    return null;
  }

  function packageEntry(pkgInfo) {
    let entry = null;
    const exp = pkgInfo.exports;
    if (exp !== undefined) {
      let root = exp;
      if (typeof exp === 'object' && !Array.isArray(exp) && '.' in exp) root = exp['.'];
      if (typeof root === 'string') {
        entry = root;
      } else if (root && typeof root === 'object') {
        const pick = (value) => {
          if (typeof value === 'string') return value;
          if (value && typeof value === 'object') {
            for (const key of ['browser', 'import', 'default', 'require']) {
              const inner = pick(value[key]);
              if (inner) return inner;
            }
          }
          return null;
        };
        entry = pick(root);
      }
    }
    if (!entry) {
      if (typeof pkgInfo.browser === 'string') entry = pkgInfo.browser;
      else entry = pkgInfo.module || pkgInfo.main || 'index.js';
    }
    return entry;
  }

  async function resolveSpecifier(fromPath, spec) {
    if (spec.startsWith('.') || spec.startsWith('/')) {
      const resolvedPath = spec.startsWith('/')
        ? normalizePath(spec)
        : normalizePath(new URL(spec, location.origin + fromPath).pathname);
      const res = await resolveFile(resolvedPath);
      if (!res) throw new Error(`cannot resolve require('${spec}') from ${fromPath}`);
      return res;
    }
    if (bareBrowser.has(spec)) {
      const mapped = bareBrowser.get(spec);
      if (mapped === false) return { kind: 'empty' };
      const res = await resolveFile(mapped);
      if (!res) throw new Error(`cannot resolve browser mapping for '${spec}'`);
      return res;
    }
    const pkgDir = `/node_modules/${spec}`;
    const pkgInfo = await fetchJson(`${pkgDir}/package.json`).catch(() => {
      throw new Error(`cannot resolve package '${spec}' from ${fromPath}`);
    });
    const entryFile = '/' + normalizePath(`${pkgDir}/${packageEntry(pkgInfo)}`).replace(/^\//, '');
    const isEsm = pkgInfo.type === 'module' || entryFile.endsWith('.mjs');
    if (isEsm) return { kind: 'esm', path: entryFile };
    const res = await resolveFile(entryFile);
    if (!res) throw new Error(`cannot resolve entry for package '${spec}'`);
    return res;
  }

  async function registerFile(path, source) {
    if (files.has(path)) return;
    const text = source !== undefined ? source : await fetchText(path);
    if (text === null) throw new Error(`missing module ${path}`);
    files.set(path, text);
    for (const spec of listRequires(text)) {
      const key = `${path}\0${spec}`;
      if (resolutions.has(key)) continue;
      const res = await resolveSpecifier(path, spec);
      resolutions.set(key, res);
      if (res.kind === 'file') await registerFile(res.path, res.source);
      else if (res.kind === 'esm' && !esm.has(res.path)) {
        esm.set(res.path, await import(res.path));
      }
    }
  }

  function evaluate(path) {
    if (modules.has(path)) return modules.get(path).exports;
    const source = files.get(path);
    if (source === undefined) throw new Error(`module not loaded: ${path}`);
    const module = { exports: {} };
    modules.set(path, module);
    const localRequire = (spec) => {
      const res = resolutions.get(`${path}\0${spec}`);
      if (!res) throw new Error(`unresolved require('${spec}') from ${path}`);
      if (res.kind === 'empty') return emptyModule;
      if (res.kind === 'esm') return esm.get(res.path);
      return evaluate(res.path);
    };
    const dir = path.slice(0, path.lastIndexOf('/')) || '/';
    const fn = new Function(
      'require',
      'module',
      'exports',
      '__filename',
      '__dirname',
      'global',
      source + `\n//# sourceURL=${location.origin}${path}`,
    );
    fn(localRequire, module, module.exports, path, dir, globalThis);
    return module.exports;
  }

  const entryRes = await resolveFile(normalizePath(entry));
  if (!entryRes) throw new Error(`cannot resolve package entry ${entry}`);
  if (entryRes.kind === 'empty') throw new Error('package entry resolved to empty');
  await registerFile(entryRes.path, entryRes.source);
  const exported = evaluate(entryRes.path);
  return exported && exported.default ? exported.default : exported;
}
