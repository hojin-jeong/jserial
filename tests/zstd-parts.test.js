'use strict'
const assert = require('node:assert/strict')
const zlib = require('node:zlib')
const { randomFillSync } = require('node:crypto')
const JSerial = require('../lib/jserial')
const codec = require('../lib/zstd')

// Ensure standalone WASM has zero host imports
const wasmBytes = Buffer.from(require('../lib/zstd.wasm'), 'base64')
assert.equal(WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes)).length, 0)

const j = new JSerial({ options: { copyBuffers: true } })
// Node 20 has no built-in Zstd decoder; only this decode-back check is skipped there.
const canDecode = typeof zlib.zstdDecompressSync === 'function'
if (!canDecode) console.log(`SKIP Zstd decode-back checks: no zlib.zstdDecompressSync in Node ${process.version}`)
const assertDecodes = (frame, expected, serializer = j) => {
  if (canDecode) assert.deepEqual(serializer.deserialize(zlib.zstdDecompressSync(frame)), expected)
}
const obj = { data: Buffer.alloc(262144, 71), text: '한글-🧪' }
const packed = j.defaultPacker.pack(obj)
const out = codec.encodePackedParts([packed.subarray(0, 17), packed.subarray(17)])
assert.ok(out instanceof Uint8Array)
assertDecodes(out, obj)
const saved = Buffer.from(out)
assert.equal(codec.encodePackedParts([Buffer.alloc(32)]), undefined)
assert.equal(codec.encodePackedParts([randomFillSync(Buffer.alloc(262144))]), undefined)
assert.ok(codec.encodePackedParts([j.defaultPacker.pack({ data: Buffer.alloc(262144, 72) })]))
assert.deepEqual(Buffer.from(out), saved)

// Large -> small sequential reuse must slice workspace frame_len cleanly
const big = { data: Buffer.alloc(2 * 1024 * 1024, 65), tag: 'big' }
const small = { data: Buffer.alloc(262144, 66), tag: 'small' }
const zBig = codec.encodePackedParts([new Uint8Array(j.defaultPacker.pack(big))])
const zSmall = codec.encodePackedParts([new Uint8Array(j.defaultPacker.pack(small))])
assert.ok(zBig instanceof Uint8Array && zSmall instanceof Uint8Array)
assertDecodes(zBig, big)
assertDecodes(zSmall, small)

console.log('SUCCESS')
if (process.env.JSERIAL_OLD) {
  const Old = require(process.env.JSERIAL_OLD)
  const old = new Old({ options: { copyBuffers: true } })
  assertDecodes(out, obj, old)
}

const modulePath = require.resolve('../lib/zstd')
delete require.cache[modulePath]
const originalBuffer = globalThis.Buffer
try {
  globalThis.Buffer = undefined
  const browser = require('../lib/zstd')
  assert.ok(browser.encodePackedParts([new Uint8Array(packed)]))
} finally {
  globalThis.Buffer = originalBuffer
}
