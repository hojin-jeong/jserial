#!/usr/bin/env node
// Build the single Rust core WASM (fixed-width simd128) and update the
// committed base64 JS wrapper and raw Go copy. With --check, rebuild into a
// temporary target directory and fail if either committed file differs; the
// working tree is never modified.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const check = process.argv.includes('--check')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const crateDir = join(root, 'src/core')
const jsOut = join(root, 'lib/core.wasm.js')
const goOut = join(root, 'go/core.wasm')
const TOOLCHAIN = '1.97.1'

const home = homedir()
const cargoHome = process.env.CARGO_HOME || join(home, '.cargo')
const rustupHome = process.env.RUSTUP_HOME || join(home, '.rustup')
const remaps = [
  `${crateDir}=/src/core`,
  `${root}=/project`,
  `${cargoHome}=/cargo`,
  `${rustupHome}=/rustup`,
  `${home}=/home`,
]
// Ignore caller RUSTFLAGS so --check is reproducible from any shell.
const rustflags = [
  '-C target-feature=+simd128',
  ...remaps.map((r) => `--remap-path-prefix=${r}`),
].join(' ')

function runBuild() {
  const targetDir = mkdtempSync(join(tmpdir(), 'jserial-core-build-'))
  try {
    // Cargo drops profile LTO when the crate also lists rlib, which the native
    // Rust API uses. Build only the cdylib for WASM so LTO applies.
    execFileSync('cargo', ['+' + TOOLCHAIN, 'rustc', '--locked', '--offline', '--release', '--target', 'wasm32-unknown-unknown', '--crate-type', 'cdylib'], {
      cwd: crateDir,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env,
        CARGO_TARGET_DIR: targetDir,
        CARGO_INCREMENTAL: '0',
        RUSTFLAGS: rustflags,
        RUSTUP_TOOLCHAIN: TOOLCHAIN,
      },
    })
    const wasmPath = join(targetDir, 'wasm32-unknown-unknown/release/jserial.wasm')
    if (!existsSync(wasmPath)) {
      throw new Error(`WASM output missing: ${wasmPath}`)
    }
    const wasm = readFileSync(wasmPath)
    const mod = new WebAssembly.Module(wasm)
    const imports = WebAssembly.Module.imports(mod)
    if (imports.length !== 0) {
      throw new Error(`WASM must have no imports, got: ${imports.map((i) => `${i.module}.${i.name}`).join(', ')}`)
    }
    return wasm
  } finally {
    rmSync(targetDir, { recursive: true, force: true })
  }
}

function decodeCommittedJs(file) {
  if (!existsSync(file)) return null
  const text = readFileSync(file, 'utf8')
  const m = /^module\.exports = '([A-Za-z0-9+/=]+)'\r?\n?$/.exec(text)
  if (!m) return null
  return Buffer.from(m[1], 'base64')
}

const wasm = runBuild()
const wasmJs = `module.exports = '${wasm.toString('base64')}'\n`

if (check) {
  let failed = false
  const jsBytes = decodeCommittedJs(jsOut)
  if (!jsBytes) {
    console.error(`FAIL: ${jsOut} is missing or not in the expected base64 wrapper format`)
    failed = true
  } else if (!jsBytes.equals(wasm)) {
    console.error(`FAIL: ${jsOut} does not match a rebuild of src/core`)
    failed = true
  }
  if (!existsSync(goOut)) {
    console.error(`FAIL: ${goOut} is missing`)
    failed = true
  } else {
    const goBytes = readFileSync(goOut)
    if (!goBytes.equals(wasm)) {
      console.error(`FAIL: ${goOut} does not match a rebuild of src/core`)
      failed = true
    }
  }
  if (failed) process.exit(1)
  console.log(`OK: lib/core.wasm.js and go/core.wasm match rebuild (${wasm.length} bytes, 0 imports)`)
} else {
  mkdirSync(dirname(goOut), { recursive: true })
  writeFileSync(jsOut, wasmJs)
  writeFileSync(goOut, wasm)
  console.log(`built lib/core.wasm.js and go/core.wasm (${wasm.length} bytes, 0 imports)`)
}
