import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../src/zstd/',import.meta.url));
execFileSync('cargo',['build','--locked','--release','--target','wasm32-unknown-unknown'],{cwd:root,stdio:'inherit'});
const b=readFileSync(new URL('../src/zstd/target/wasm32-unknown-unknown/release/jserial_zstd.wasm',import.meta.url));
writeFileSync(new URL('../lib/zstd.wasm.js',import.meta.url),`module.exports = '${b.toString('base64')}'\n`);
