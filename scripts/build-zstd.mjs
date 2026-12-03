import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../src/zstd/', import.meta.url)));
const home = homedir();
const cargoHome = process.env.CARGO_HOME || join(home, '.cargo');
const rustupHome = process.env.RUSTUP_HOME || join(home, '.rustup');

const remapFlags = [
  `--remap-path-prefix=${root}=/src/zstd`,
  `--remap-path-prefix=${cargoHome}=/cargo`,
  `--remap-path-prefix=${rustupHome}=/rustup`,
  `--remap-path-prefix=${home}=/home`,
].join(' ');

const cPrefixFlags = [
  `-ffile-prefix-map=${cargoHome}=/cargo`,
  `-ffile-prefix-map=${root}=/src/zstd`,
  `-ffile-prefix-map=${home}=/home`,
].join(' ');

const env = {
  ...process.env,
  RUSTFLAGS: [process.env.RUSTFLAGS, remapFlags].filter(Boolean).join(' '),
  CFLAGS_wasm32_unknown_unknown: [process.env.CFLAGS_wasm32_unknown_unknown, cPrefixFlags].filter(Boolean).join(' '),
};

execFileSync('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown'], {
  cwd: root,
  env,
  stdio: 'inherit',
});

const b = readFileSync(new URL('../src/zstd/target/wasm32-unknown-unknown/release/jserial_zstd.wasm', import.meta.url));
writeFileSync(new URL('../lib/zstd.wasm.js', import.meta.url), `module.exports = '${b.toString('base64')}'\n`);
rmSync(join(root, 'target'), { recursive: true, force: true });
