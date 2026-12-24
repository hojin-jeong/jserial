import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { compareObjectKeys, expectedDescription } from './neutral.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const runtimeEntry = path.join(here, 'runtime.mjs');
const goDir = path.join(here, 'go');
const rustManifest = path.join(here, 'rust', 'Cargo.toml');

const values = JSON.parse(fs.readFileSync(path.join(here, 'values.json'), 'utf8'));
const caseNames = Object.keys(values);
const sources = ['Node', 'Bun', 'Chrome', 'Go', 'Rust'];
const expectedBySource = Object.fromEntries(
  sources.map((source) => [
    source,
    Object.fromEntries(
      caseNames.map((name) => [
        name,
        expectedDescription(values[name], { sortObjectKeys: source === 'Go' }),
      ])
    ),
  ])
);

function canonicalizeObjectOrder(description) {
  if (!description || typeof description !== 'object') return description;
  if (description.$ === 'array' || description.$ === 'set') {
    return { $: description.$, v: description.v.map(canonicalizeObjectOrder) };
  }
  if (description.$ === 'object') {
    const entries = description.v.map(([key, value]) => [key, canonicalizeObjectOrder(value)]);
    entries.sort((a, b) => compareObjectKeys(a[0], b[0]));
    return { $: 'object', v: entries };
  }
  return description;
}

function findInPath(names) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Keep looking.
      }
    }
  }
  return null;
}

function resolveRuntimes() {
  const node = { label: 'Node', command: process.execPath, kind: 'js' };
  const bunPath = findInPath(['bun']);
  const chromePath = findInPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);
  const goPath = findInPath(['go']);
  const cargoPath = findInPath(['cargo']);
  const missing = [];
  if (!bunPath) missing.push('bun');
  if (!chromePath) missing.push('google-chrome');
  if (!goPath) missing.push('go');
  if (!cargoPath) missing.push('cargo');
  if (missing.length > 0) {
    throw new Error(`missing required runtime(s): ${missing.join(', ')} (not found in PATH)`);
  }
  return {
    Node: node,
    Bun: { label: 'Bun', command: bunPath, kind: 'js' },
    Chrome: { label: 'Chrome', command: chromePath, kind: 'browser' },
    Go: { label: 'Go', command: goPath, kind: 'go' },
    Rust: { label: 'Rust', command: cargoPath, kind: 'rust' },
  };
}

function killGroup(child) {
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

function runProcess(command, args, options = {}) {
  const {
    cwd = root,
    env = process.env,
    input,
    timeout = 120000,
  } = options;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeout);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function stderrTail(text) {
  const trimmed = (text || '').trim();
  if (trimmed.length <= 2000) return trimmed;
  return `...${trimmed.slice(-2000)}`;
}

async function runBuild(label, command, args, options = {}) {
  const result = await runProcess(command, args, { timeout: 180000, ...options });
  if (result.timedOut) {
    throw new Error(`${label} timed out after 180s\n${stderrTail(result.stderr)}`);
  }
  if (result.code !== 0) {
    throw new Error(
      `${label} failed with exit code ${result.code}${result.signal ? ` (${result.signal})` : ''}\n` +
      `${stderrTail(result.stderr)}\n${stderrTail(result.stdout)}`.trimEnd()
    );
  }
}

function parseRuntimeJson(label, result) {
  if (result.timedOut) {
    throw new Error(`${label} timed out\n${stderrTail(result.stderr)}`);
  }
  if (result.code !== 0) {
    throw new Error(
      `${label} failed with exit code ${result.code}${result.signal ? ` (${result.signal})` : ''}\n` +
      `${stderrTail(result.stderr)}`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(`${label} returned invalid JSON: ${err.message}\nstdout: ${stderrTail(result.stdout)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} returned a non-object response`);
  }
  return parsed;
}

async function runJsRuntime(runtime, request) {
  const result = await runProcess(runtime.command, [runtimeEntry], {
    input: JSON.stringify(request),
    timeout: 120000,
  });
  return parseRuntimeJson(runtime.label, result);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function requestAllowed(pathname) {
  return (
    pathname === '/package.json' ||
    pathname.startsWith('/lib/') ||
    pathname.startsWith('/node_modules/') ||
    pathname.startsWith('/tests/conformance/')
  );
}

async function runChrome(chromePath, request, tempDir) {
  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    } catch {
      res.writeHead(400);
      res.end('bad request');
      return;
    }
    if (pathname === '/__request.json') {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(request));
      return;
    }
    const file = path.resolve(root, `.${pathname}`);
    if (
      !requestAllowed(pathname) ||
      !file.startsWith(`${root}${path.sep}`) ||
      !fs.existsSync(file) ||
      !fs.statSync(file).isFile()
    ) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const profile = fs.mkdtempSync(path.join(tempDir, 'chrome-profile-'));
  try {
    const url = `http://127.0.0.1:${port}/tests/conformance/browser.html`;
    const args = [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--disable-extensions',
      `--user-data-dir=${profile}`,
      '--virtual-time-budget=30000',
      '--dump-dom',
      url,
    ];
    const result = await runProcess(chromePath, args, { timeout: 120000 });
    if (result.timedOut) {
      throw new Error(`Chrome timed out\n${stderrTail(result.stderr)}`);
    }
    if (result.code !== 0) {
      throw new Error(
        `Chrome failed with exit code ${result.code}${result.signal ? ` (${result.signal})` : ''}\n` +
        `${stderrTail(result.stderr)}`
      );
    }
    const match = /<pre[^>]*id="result"[^>]*>([\s\S]*?)<\/pre>/.exec(result.stdout);
    if (!match) {
      throw new Error(`Chrome returned no browser harness result\n${stderrTail(result.stderr)}`);
    }
    const content = match[1];
    if (content === 'PENDING') {
      throw new Error('Chrome browser harness did not finish before the virtual time budget ended');
    }
    if (content.startsWith('OK:')) {
      let parsed;
      try {
        parsed = JSON.parse(Buffer.from(content.slice(3), 'base64').toString('utf8'));
      } catch (err) {
        throw new Error(`Chrome returned invalid harness JSON: ${err.message}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Chrome returned a non-object response');
      }
      return parsed;
    }
    if (content.startsWith('ERR:')) {
      const message = Buffer.from(content.slice(4), 'base64').toString('utf8');
      throw new Error(`Chrome browser harness failed: ${message}`);
    }
    throw new Error(`Chrome returned an unexpected harness result: ${content.slice(0, 120)}`);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

async function runBinaryRuntime(label, binaryPath, request) {
  const result = await runProcess(binaryPath, [], {
    input: JSON.stringify(request),
    timeout: 120000,
  });
  return parseRuntimeJson(label, result);
}

function validateEncode(label, response, expectJsOnly) {
  if (!response.frames || typeof response.frames !== 'object' || Array.isArray(response.frames)) {
    throw new Error(`${label} encode response is missing frames`);
  }
  const got = Object.keys(response.frames).sort();
  const want = [...caseNames].sort();
  if (!isDeepStrictEqual(got, want)) {
    throw new Error(
      `${label} encode frames mismatch: expected [${want.join(', ')}], got [${got.join(', ')}]`
    );
  }
  for (const name of caseNames) {
    const frame = response.frames[name];
    if (typeof frame !== 'string' || frame.length === 0 || frame.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(frame)) {
      throw new Error(`${label} encode frame ${name} is not valid base64`);
    }
  }
  if (expectJsOnly) {
    const jsOnly = response.jsOnlyFrames;
    if (!jsOnly || typeof jsOnly !== 'object' || Array.isArray(jsOnly)) {
      throw new Error(`${label} encode response is missing jsOnlyFrames`);
    }
    const jsNames = ['RegExp', 'Error', 'Float32Array', 'custom'];
    if (!isDeepStrictEqual(Object.keys(jsOnly).sort(), [...jsNames].sort())) {
      throw new Error(`${label} jsOnlyFrames keys mismatch: ${Object.keys(jsOnly).join(', ')}`);
    }
    for (const name of jsNames) {
      if (typeof jsOnly[name] !== 'string' || jsOnly[name].length === 0) {
        throw new Error(`${label} jsOnlyFrames ${name} is missing`);
      }
    }
  }
}

function validateDecode(label, response, expectedKeys, expectJsOnly) {
  if (!response.frames || typeof response.frames !== 'object' || Array.isArray(response.frames)) {
    throw new Error(`${label} decode response is missing frames`);
  }
  const got = Object.keys(response.frames).sort();
  const want = [...expectedKeys].sort();
  if (!isDeepStrictEqual(got, want)) {
    const missing = want.filter((key) => !got.includes(key));
    const extra = got.filter((key) => !want.includes(key));
    throw new Error(
      `${label} decode frames mismatch: missing [${missing.join(', ')}], extra [${extra.join(', ')}]`
    );
  }
  if (expectJsOnly) {
    if (!response.jsOnly || typeof response.jsOnly !== 'object' || Array.isArray(response.jsOnly)) {
      throw new Error(`${label} decode response is missing jsOnly results`);
    }
  }
}

function brief(value) {
  const text = JSON.stringify(value);
  if (text === undefined) return String(value);
  if (text.length <= 280) return text;
  return `${text.slice(0, 280)}… (${text.length} chars)`;
}

async function main() {
  const runtimes = resolveRuntimes();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jserial-conformance-'));
  try {
    const goBinary = path.join(tempDir, 'go-conformance');
    const rustTarget = path.join(tempDir, 'rust-target');
    const rustBinary = path.join(rustTarget, 'debug', 'jserial-conformance-rust');

    await runBuild('Go conformance build', runtimes.Go.command, [
      'build', '-mod=readonly', '-o', goBinary, '.',
    ], {
      cwd: goDir,
      env: { ...process.env, GOTOOLCHAIN: 'local' },
    });
    await runBuild('Rust conformance build', runtimes.Rust.command, [
      'build', '--offline', '--locked',
      '--manifest-path', rustManifest,
      '--target-dir', rustTarget,
    ]);

    const runEncode = async (label) => {
      const runtime = runtimes[label];
      if (runtime.kind === 'js') {
        const request = { mode: 'encode', values };
        if (label === 'Node') request.encodeJsOnly = true;
        return runJsRuntime(runtime, request);
      }
      if (runtime.kind === 'browser') {
        return runChrome(runtime.command, { mode: 'encode', values }, tempDir);
      }
      if (runtime.kind === 'go') {
        return runBinaryRuntime(label, goBinary, { mode: 'encode', values });
      }
      return runBinaryRuntime(label, rustBinary, { mode: 'encode', values });
    };

    const encoded = {};
    for (const source of sources) {
      const response = await runEncode(source);
      validateEncode(source, response, source === 'Node');
      encoded[source] = response;
    }

    const frames = {};
    for (const source of sources) {
      for (const name of caseNames) {
        frames[`${source}:${name}`] = encoded[source].frames[name];
      }
    }
    const frameKeys = Object.keys(frames);

    const runDecode = async (label) => {
      const runtime = runtimes[label];
      const request = { mode: 'decode', frames };
      if (label === 'Go' || label === 'Rust') {
        request.jsOnlyFrames = encoded.Node.jsOnlyFrames;
      }
      if (runtime.kind === 'js') return runJsRuntime(runtime, request);
      if (runtime.kind === 'browser') return runChrome(runtime.command, request, tempDir);
      if (runtime.kind === 'go') return runBinaryRuntime(label, goBinary, request);
      return runBinaryRuntime(label, rustBinary, request);
    };

    const decoded = {};
    for (const target of sources) {
      const response = await runDecode(target);
      validateDecode(target, response, frameKeys, target === 'Go' || target === 'Rust');
      decoded[target] = response;
    }

    let failedPairs = 0;
    const mismatchDetails = [];
    for (const source of sources) {
      for (const target of sources) {
        const mismatches = [];
        for (const name of caseNames) {
          const key = `${source}:${name}`;
          const expected = expectedBySource[source][name];
          const actual = decoded[target].frames[key];
          const matches =
            target === 'Go'
              ? isDeepStrictEqual(
                  canonicalizeObjectOrder(actual),
                  canonicalizeObjectOrder(expected)
                )
              : isDeepStrictEqual(actual, expected);
          if (!matches) {
            mismatches.push({ name, key, expected, actual });
          }
        }
        if (mismatches.length === 0) {
          console.log(`${source} -> ${target}: ok (${caseNames.length} cases)`);
        } else {
          failedPairs++;
          console.log(`${source} -> ${target}: FAIL (${mismatches.length}/${caseNames.length} cases)`);
          for (const mismatch of mismatches) {
            mismatchDetails.push(
              `  ${mismatch.key}:\n    expected: ${brief(mismatch.expected)}\n    actual:   ${brief(mismatch.actual)}`
            );
          }
        }
      }
    }

    const jsOnlyExpected = {
      RegExp: 'RegExp',
      Error: 'Error',
      Float32Array: 'Float32Array',
      custom: 'custom class (extension 0x01)',
    };
    const jsOnlyPrefixes = {
      Go: 'jserial: unsupported JS type: ',
      Rust: 'unsupported JS type: ',
    };
    let failedJsOnly = 0;
    const jsOnlyDetails = [];
    for (const target of ['Go', 'Rust']) {
      const results = decoded[target].jsOnly || {};
      const problems = [];
      for (const [name, typeName] of Object.entries(jsOnlyExpected)) {
        const entry = results[name];
        if (!entry || typeof entry !== 'object') {
          problems.push(`${name}: missing result`);
          continue;
        }
        if (entry.error !== `${jsOnlyPrefixes[target]}${typeName}`) {
          problems.push(
            `${name}: expected error ${JSON.stringify(`${jsOnlyPrefixes[target]}${typeName}`)}, got ${brief(entry)}`
          );
        }
      }
      for (const name of Object.keys(results)) {
        if (!(name in jsOnlyExpected)) {
          problems.push(`${name}: unexpected jsOnly result`);
        }
      }
      if (problems.length === 0) {
        console.log(`${target} JS-only errors: ok (${Object.keys(jsOnlyExpected).join(', ')})`);
      } else {
        failedJsOnly++;
        console.log(`${target} JS-only errors: FAIL`);
        for (const problem of problems) jsOnlyDetails.push(`  ${target} ${problem}`);
      }
    }

    if (mismatchDetails.length > 0) {
      console.log('\nValue mismatches:');
      for (const detail of mismatchDetails) console.log(detail);
    }
    if (jsOnlyDetails.length > 0) {
      console.log('\nJS-only type check failures:');
      for (const detail of jsOnlyDetails) console.log(detail);
    }

    const totalPairs = sources.length * sources.length;
    const totalJsOnly = 2;
    const passed = failedPairs === 0 && failedJsOnly === 0;
    console.log(
      `Total: ${totalPairs - failedPairs}/${totalPairs} pairs passed, ` +
      `${totalJsOnly - failedJsOnly}/${totalJsOnly} JS-only error checks passed ` +
      `(${caseNames.length} cases per pair)`
    );
    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`conformance failed: ${err && err.message ? err.message : String(err)}`);
  process.exitCode = 1;
});
