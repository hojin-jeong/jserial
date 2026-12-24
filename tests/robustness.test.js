'use strict'

const { PassThrough, Writable } = require('node:stream')

const Core = require('../lib/core')
const LZ4 = require('../lib/lz4')

// Observe WASM memory only during the bounded-memory workload.
const originalCreateInstance = Core.createInstance
let trackingInstances = false
const trackedInstances = []
Core.createInstance = function createInstanceTracked (...args) {
  const instance = originalCreateInstance.apply(this, args)
  if (trackingInstances) trackedInstances.push(instance)
  return instance
}

const Json = require('../lib/jserial')
const lz4 = LZ4.createInstance()

const failures = []
let checks = 0

function fail (label, issue) {
  failures.push(`${label}: ${issue && issue.message ? issue.message : String(issue)}`)
}

function check (label, condition, issue) {
  checks++
  if (!condition) fail(label, issue || 'check failed')
}

function withTimeout (promise, ms, label) {
  let timer
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    }),
  ])
}

function makeRng (seed) {
  let state = seed >>> 0 || 0x9e3779b9
  return () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x100000000
  }
}

function isWasmTrap (err) {
  if (!err || (typeof err !== 'object' && typeof err !== 'function')) return false
  if (typeof WebAssembly !== 'undefined' && typeof WebAssembly.RuntimeError === 'function' &&
      err instanceof WebAssembly.RuntimeError) {
    return true
  }
  if (err.name === 'RuntimeError') return true
  return /\bRuntimeError\b|WebAssembly\.RuntimeError|unreachable/i.test(String(err.message || err))
}

function noteTrap (label, err) {
  if (!isWasmTrap(err)) return false
  fail(label, `WASM trap ${err && err.name}: ${err && err.message}`)
  return true
}

function valueText (value) {
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (Buffer.isBuffer(value)) return `Buffer(${value.length})`
  if (value === null) return 'null'
  if (typeof value === 'string') {
    return `string(${JSON.stringify(value.length > 40 ? value.slice(0, 40) + '...' : value)})`
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    return (proto && proto.constructor && proto.constructor.name) || 'object'
  }
  return `${typeof value} ${String(value)}`
}

function makeFrame (payload) {
  const src = Buffer.from(payload)
  const capacity = 64 + src.length + Math.ceil(src.length / 10)
  const srcPtr = lz4.Alloc(src.length)
  const dstPtr = lz4.Alloc(capacity)
  try {
    lz4.U8(srcPtr, src.length).set(src)
    const packed = lz4.CompressWithHeader(srcPtr, src.length, dstPtr, capacity) >>> 0
    if (!packed) throw new Error('LZ4 compression failed for test frame')
    const start = packed & 0x1f
    const total = packed >>> 5
    return Buffer.from(lz4.U8(dstPtr, start + total)).subarray(start, start + total)
  } finally {
    lz4.Free(srcPtr, src.length)
    lz4.Free(dstPtr, capacity)
  }
}

function makeRawBlock (payload) {
  const src = Buffer.from(payload)
  if (src.length === 0) throw new Error('raw block payload must not be empty')
  const capacity = 64 + src.length + Math.ceil(src.length / 10)
  const srcPtr = lz4.Alloc(src.length)
  const dstPtr = lz4.Alloc(capacity)
  try {
    lz4.U8(srcPtr, src.length).set(src)
    const compressedLen = lz4.CompressRawInto(srcPtr, src.length, dstPtr, capacity) >>> 0
    if (!compressedLen) throw new Error('raw LZ4 compression failed for test block')
    const compressed = Buffer.from(lz4.U8(dstPtr, compressedLen))
    const header = Buffer.alloc(8)
    header.writeUInt32LE(src.length, 0)
    header.writeUInt32LE(compressed.length, 4)
    return Buffer.concat([header, compressed])
  } finally {
    lz4.Free(srcPtr, src.length)
    lz4.Free(dstPtr, capacity)
  }
}

function createGarbageCollector () {
  if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') {
    return () => { Bun.gc(true) }
  }
  if (typeof globalThis.gc === 'function') return () => { globalThis.gc() }
  try {
    const v8 = require('v8')
    const vm = require('vm')
    v8.setFlagsFromString('--expose-gc')
    const gc = vm.runInNewContext('gc')
    if (typeof gc === 'function') return () => { gc() }
  } catch {}
  return () => {}
}

const forceGC = createGarbageCollector()

const RECOVERY_VALUE = {
  flag: true,
  n: 12345,
  text: '복구 ✓',
  bytes: Buffer.from([1, 2, 3, 4]),
  when: new Date(1790000000123),
  big: 1n << 70n,
}

function isRecoveryValue (got) {
  return got !== null && typeof got === 'object' && !(got instanceof Error) &&
    got.flag === true &&
    got.n === 12345 &&
    got.text === RECOVERY_VALUE.text &&
    Buffer.isBuffer(got.bytes) && got.bytes.equals(RECOVERY_VALUE.bytes) &&
    got.when instanceof Date && got.when.getTime() === RECOVERY_VALUE.when.getTime() &&
    got.big === RECOVERY_VALUE.big
}

function verifyRecovery (serializer, label) {
  checks++
  let frame
  try {
    frame = serializer.serialize(RECOVERY_VALUE)
  } catch (err) {
    if (!noteTrap(`${label} recovery serialize`, err)) {
      fail(`${label} recovery serialize`, `${err.name}: ${err.message}`)
    }
    return
  }
  if (frame instanceof Error) {
    fail(`${label} recovery serialize`, `${frame.name}: ${frame.message}`)
    return
  }
  checks++
  let got
  try {
    got = serializer.deserialize(frame)
  } catch (err) {
    if (!noteTrap(`${label} recovery deserialize`, err)) {
      fail(`${label} recovery deserialize`, `${err.name}: ${err.message}`)
    }
    return
  }
  if (isWasmTrap(got)) {
    fail(`${label} recovery deserialize`, `returned WASM trap ${got.name}: ${got.message}`)
    return
  }
  if (!isRecoveryValue(got)) {
    fail(`${label} recovery`, `unexpected decoded value ${valueText(got)}`)
  }
}

function attemptCorruptFrame (serializer, frame, label, useView) {
  checks++
  let result
  try {
    result = useView ? serializer.deserializeView(frame) : serializer.deserialize(frame)
  } catch (err) {
    if (!noteTrap(label, err)) {
      // Ordinary JS errors from malformed input are expected.
    }
    return { error: true }
  }
  if (isWasmTrap(result)) {
    fail(label, `returned WASM trap ${result.name}: ${result.message}`)
    return { error: true }
  }
  if (result instanceof Error) return { error: true }
  return { error: false, value: result }
}

function testMemoryBound () {
  trackedInstances.length = 0
  trackingInstances = true
  const serializer = new Json({ options: { copyBuffers: true } })
  const makeValue = (i) => {
    const key = `k_${i}_` + 'x'.repeat(240)
    const nestedKey = `n_${i}_` + 'y'.repeat(120)
    return { [key]: { [nestedKey]: i, other: `v_${i}` } }
  }
  try {
    for (let i = 0; i < 2000; i++) {
      const value = makeValue(i)
      const frame = serializer.serialize(value)
      if (frame instanceof Error) throw frame
      const got = serializer.deserialize(frame)
      if (got instanceof Error) throw got
    }
    if (trackedInstances.length === 0) throw new Error('serializer did not create a core instance')
    const core = trackedInstances[0]
    forceGC()
    const warmWasm = core.memory.buffer.byteLength
    const warmRss = process.memoryUsage().rss
    for (let i = 0; i < 40000; i++) {
      const value = makeValue(i + 10000)
      const frame = serializer.serialize(value)
      if (frame instanceof Error) throw frame
      const got = serializer.deserialize(frame)
      if (got instanceof Error) throw got
      if ((i & 511) === 0) forceGC()
    }
    for (let wide = 0; wide < 3; wide++) {
      const object = {}
      for (let k = 0; k < 1000; k++) {
        object[`wide_${wide}_${k}_` + 'z'.repeat(160)] = k
      }
      const frame = serializer.serialize(object)
      if (frame instanceof Error) throw frame
      const got = serializer.deserialize(frame)
      if (got instanceof Error) throw got
    }
    forceGC()
    const endWasm = core.memory.buffer.byteLength
    const endRss = process.memoryUsage().rss
    const wasmLimit = 8 * 1024 * 1024
    const wasmGrowthLimit = 4 * 1024 * 1024
    const rssGrowthLimit = 96 * 1024 * 1024
    const rssLimit = 512 * 1024 * 1024
    check('memory-bound wasm absolute', endWasm <= wasmLimit,
      `WASM memory ${endWasm} exceeds ${wasmLimit} (warm ${warmWasm})`)
    check('memory-bound wasm growth', endWasm - warmWasm <= wasmGrowthLimit,
      `WASM memory grew ${endWasm - warmWasm} bytes from ${warmWasm} to ${endWasm}`)
    check('memory-bound rss absolute', endRss <= rssLimit,
      `RSS ${endRss} exceeds ${rssLimit}`)
    check('memory-bound rss growth', endRss - warmRss <= rssGrowthLimit,
      `RSS grew ${endRss - warmRss} bytes from ${warmRss} to ${endRss}`)
  } finally {
    try { serializer.destroy() } catch {}
    trackingInstances = false
    trackedInstances.length = 0
  }
}

function testCorruptFrames () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const validBundle = Buffer.from(
      '93d6620000000ac1fec105c1ffa9ed959ceab880eb819da56c6174696e', 'hex')
    const validBundleFrame = makeFrame(validBundle)
    let decoded
    try {
      decoded = serializer.deserialize(validBundleFrame)
    } catch (err) {
      noteTrap('bundled valid decode', err)
      fail('bundled valid decode', `${err.name}: ${err.message}`)
    }
    check('bundled valid decode',
      Array.isArray(decoded) && decoded.length === 3 &&
      decoded[0] === '한글' && decoded[1] === 'latin' && decoded[2] === '끝',
      `got ${valueText(decoded)}`)
    verifyRecovery(serializer, 'bundled-valid')

    for (let len = 1; len < validBundle.length; len++) {
      const label = `bundled-prefix-${len}`
      attemptCorruptFrame(serializer, makeFrame(validBundle.subarray(0, len)), label, false)
      verifyRecovery(serializer, label)
    }
    for (let pos = 0; pos < validBundle.length; pos++) {
      for (const mask of [0x01, 0xff]) {
        const mutated = Buffer.from(validBundle)
        mutated[pos] ^= mask
        const label = `bundled-mutate-${pos}-${mask}`
        attemptCorruptFrame(serializer, makeFrame(mutated), label, mask === 0x01)
        verifyRecovery(serializer, label)
      }
    }

    const malformedPayloads = [
      ['bundle-offset-zero', 'd66200000000'],
      ['bundle-offset-overflow', 'd662ffffffff'],
      ['bundle-offset-outside', 'd6627fffffff'],
      ['bundle-header-truncated', 'd66200'],
      ['bundle-missing-strings', 'd66200000006'],
      ['bundle-one-string', 'd66200000006a0'],
      ['bundle-invalid-string-length', 'd66200000006d9ff'],
      ['bundle-ref-no-bundle', 'c101'],
      ['bundle-ref-map-key-no-bundle', '81c10102'],
      ['bundle-ref-truncated', 'd6620000000ac1'],
      ['bundle-ref-positive-overflow', '93d6620000000ac1fec106c1ffa9ed959ceab880eb819da56c6174696e'],
      ['bundle-ref-negative-overflow', '93d6620000000ac1fcc105c1ffa9ed959ceab880eb819da56c6174696e'],
      ['bundle-ref-huge-positive', 'd6620000000acf7fffffffffffffff'],
      ['bundle-ref-huge-negative', 'd6620000000acf8000000000000000'],
      ['huge-string-len-db', 'db7fffffff'],
      ['huge-string-len-d9', 'd9ff00'],
      ['huge-array-dd', 'dd7fffffff'],
      ['huge-map-df', 'df7fffffff'],
      ['huge-bin-c6', 'c67fffffff'],
      ['huge-ext-c9', 'c97fffffff62'],
      ['truncated-ext-d6', 'd66200'],
      ['invalid-ext-header', 'd400'],
      ['missing-bundle-ref-length', 'c1'],
      ['negative-bundle-ref-missing', 'c1ff'],
    ]
    for (const [name, hex] of malformedPayloads) {
      const label = `malformed-payload-${name}`
      attemptCorruptFrame(serializer, makeFrame(Buffer.from(hex, 'hex')), label, false)
      verifyRecovery(serializer, label)
    }

    const validFrame = makeFrame(Buffer.from('81a16101', 'hex'))
    const corruptBody = Buffer.from(validFrame)
    corruptBody.fill(0xff, 2 + corruptBody[0] + corruptBody[1])
    const targetedFrames = [
      ['empty-frame', Buffer.alloc(0)],
      ['one-byte-frame', Buffer.from([0x01])],
      ['header-n0-255', Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.alloc(600, 0xff)])],
      ['huge-s0-header', Buffer.from([4, 0, 0x7f, 0xff, 0xff, 0xff])],
      ['huge-s0-max', Buffer.from([4, 0, 0xff, 0xff, 0xff, 0xff])],
      ['truncated-valid-frame', validFrame.subarray(0, validFrame.length - 1)],
      ['corrupt-compressed-body', corruptBody],
    ]
    for (const [name, frame] of targetedFrames) {
      const label = `targeted-frame-${name}`
      attemptCorruptFrame(serializer, frame, label, true)
      verifyRecovery(serializer, label)
    }

    const baseValues = [
      { text: 'hello', n: 1, arr: [1, 2, 3] },
      {
        unicode: '한글 🚀 테스트',
        date: new Date(1790000000123),
        big: 1n << 90n,
        set: new Set([1, 'two']),
        bin: Buffer.from(Array.from({ length: 64 }, (_, i) => i)),
        map: new Map([['a', 1]]),
      },
      { nested: { a: [1, 2, 3], b: 'x'.repeat(500) } },
      Buffer.from(Array.from({ length: 256 }, (_, i) => i & 0xff)),
    ]
    const baseFrames = baseValues.map((value) => {
      const frame = serializer.serialize(value)
      if (frame instanceof Error) throw frame
      return Buffer.from(frame)
    })
    const rng = makeRng(0x51a7c0de)
    let errorOutcomes = 0
    for (let iteration = 0; iteration < 250; iteration++) {
      const base = baseFrames[Math.floor(rng() * baseFrames.length)]
      const mode = Math.floor(rng() * 5)
      let bad
      if (mode === 0) {
        bad = Buffer.from(base)
        const flips = 1 + Math.floor(rng() * 5)
        for (let j = 0; j < flips; j++) {
          const pos = Math.floor(rng() * bad.length)
          bad[pos] ^= 1 << Math.floor(rng() * 8)
        }
      } else if (mode === 1) {
        const len = Math.floor(rng() * (base.length + 1))
        bad = Buffer.from(base.subarray(0, len))
      } else if (mode === 2) {
        const extra = 1 + Math.floor(rng() * 24)
        bad = Buffer.alloc(base.length + extra)
        base.copy(bad)
        for (let j = 0; j < extra; j++) bad[base.length + j] = Math.floor(rng() * 256)
      } else if (mode === 3) {
        const len = Math.floor(rng() * 129)
        bad = Buffer.alloc(len)
        for (let j = 0; j < len; j++) bad[j] = Math.floor(rng() * 256)
      } else {
        bad = Buffer.from(base)
        const prefix = Math.min(bad.length, 2 + Math.floor(rng() * 5))
        for (let j = 0; j < prefix; j++) bad[j] = Math.floor(rng() * 256)
      }
      const label = `random-frame-${iteration}-mode=${mode}-len=${bad.length}`
      const outcome = attemptCorruptFrame(serializer, bad, label, iteration % 2 === 0)
      if (outcome.error) errorOutcomes++
      verifyRecovery(serializer, label)
    }
    check('random frames reject corruption', errorOutcomes > 20, `only ${errorOutcomes}/250 returned errors`)
  } finally {
    try { serializer.destroy() } catch {}
  }
}

async function writeBlockWire (value) {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  const writer = Json.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    await withTimeout(writer.write(value), 3000, 'block corrupt writer write')
    await withTimeout(writer.flush(), 3000, 'block corrupt writer flush')
    return Buffer.concat(chunks)
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function decodeBlockValues (wire, count, label) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  receive.on('error', (err) => {
    errors.push(err)
    noteTrap(`${label} stream`, err)
  })
  const reader = Json.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0 })
  const reads = []
  for (let i = 0; i < count; i++) reads.push(reader.read())
  const values = []
  try {
    for (let offset = 0; offset < wire.length; offset += 19) {
      receive.write(wire.subarray(offset, Math.min(offset + 19, wire.length)))
    }
    for (let i = 0; i < count; i++) {
      try {
        values.push(await withTimeout(reads[i], 2000, `${label} read[${i}]`))
      } catch (err) {
        if (!noteTrap(label, err)) fail(`${label} read[${i}]`, `${err.name}: ${err.message}`)
        break
      }
    }
    return { values, errors }
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function feedBlockGarbage (wire, label, endAfter = false) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  receive.on('error', (err) => { noteTrap(`${label} stream`, err) })
  const reader = Json.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    for (let offset = 0; offset < wire.length; offset += 23) {
      receive.write(wire.subarray(offset, Math.min(offset + 23, wire.length)))
    }
    if (endAfter) receive.end()
    await new Promise((resolve) => setImmediate(resolve))
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
  checks++
}

function sameSimpleBlockValue (got, expected) {
  return got !== null && typeof got === 'object' && !(got instanceof Error) &&
    got.id === expected.id &&
    got.text === expected.text &&
    Buffer.isBuffer(got.bytes) && got.bytes.equals(expected.bytes)
}

async function testCorruptBlockStreams () {
  const value1 = { id: 'block-1', text: 'good-1', bytes: Buffer.from([1, 2, 3]) }
  const value2 = { id: 'block-2', text: 'good-2', bytes: Buffer.from([4, 5, 6]) }
  const good1 = await writeBlockWire(value1)
  const good2 = await writeBlockWire(value2)
  const badBytes = Buffer.from(good1)
  badBytes.fill(0xff, 8)
  const badLen = Buffer.from(good1)
  badLen.writeUInt32LE((badLen.readUInt32LE(0) + 9) >>> 0, 0)
  const hugeHeader = Buffer.alloc(8, 0xff)
  const malformedBlocks = [
    ['badbytes', badBytes],
    ['badlen', badLen],
    ['huge-header', hugeHeader],
    ['raw-bundle-offset-zero', makeRawBlock(Buffer.from('d66200000000', 'hex'))],
    ['raw-bundle-ref-no-bundle', makeRawBlock(Buffer.from('c101', 'hex'))],
    ['raw-huge-array', makeRawBlock(Buffer.from('dd7fffffff', 'hex'))],
  ]
  for (const [name, bad] of malformedBlocks) {
    const label = `corrupt-block-middle-${name}`
    const { values } = await decodeBlockValues(Buffer.concat([good1, bad, good2]), 2, label)
    check(`${label} count`, values.length === 2,
      `expected 2 values, got ${values.length}: ${values.map(valueText).join(', ')}`)
    if (values.length === 2) {
      check(`${label} first`, sameSimpleBlockValue(values[0], value1),
        `got ${valueText(values[0])}`)
      check(`${label} second`, sameSimpleBlockValue(values[1], value2),
        `got ${valueText(values[1])}`)
    }
  }

  const truncated = good1.subarray(0, Math.max(8, good1.length - 1))
  await feedBlockGarbage(truncated, 'corrupt-block-truncated', true)
  await feedBlockGarbage(Buffer.alloc(8), 'corrupt-block-zero-header', true)
  await feedBlockGarbage(Buffer.from([0xff, 0xff, 0xff, 0x7f, 0xff, 0xff, 0xff, 0x7f]),
    'corrupt-block-oversize-header', true)

  const rng = makeRng(0x0badf00d)
  for (let i = 0; i < 24; i++) {
    const size = 8 + Math.floor(rng() * 64)
    const garbage = Buffer.alloc(size)
    for (let j = 0; j < size; j++) garbage[j] = Math.floor(rng() * 256)
    await feedBlockGarbage(garbage, `random-block-${i}`)
  }
  for (let i = 0; i < 16; i++) {
    const damaged = Buffer.from(good1)
    const flips = 1 + Math.floor(rng() * 4)
    for (let j = 0; j < flips; j++) {
      const pos = 8 + Math.floor(rng() * Math.max(1, damaged.length - 8))
      if (pos < damaged.length) damaged[pos] ^= 1 << Math.floor(rng() * 8)
    }
    await feedBlockGarbage(damaged, `random-corrupt-block-${i}`)
  }

  const recovered = await decodeBlockValues(good2, 1, 'corrupt-block-recovery')
  check('corrupt-block-recovery value',
    recovered.values.length === 1 && sameSimpleBlockValue(recovered.values[0], value2),
    `got ${recovered.values.map(valueText).join(', ')}`)
}

function runFrameStreamInput (serializer, input, label, expectError) {
  const stream = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  stream.on('error', (err) => {
    errors.push(err)
    noteTrap(`${label} stream`, err)
  })
  Json.createFrameStream(serializer, stream)
  try {
    stream.write(input)
  } finally {
    try { stream.destroy() } catch {}
  }
  checks++
  if (expectError && !errors.some((err) => !isWasmTrap(err))) {
    fail(label, 'expected a non-trap decode error from corrupt FrameStream input')
  }
}

async function testCorruptFrameStream () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const value = { ok: true, text: 'frame recovery', bytes: Buffer.from([7, 8, 9]) }
    const validView = serializer.serializeView(value)
    if (validView instanceof Error) throw validView
    const validFrame = Buffer.from(validView)
    const headerSize = 2 + validFrame[0] + validFrame[1]
    const corruptBody = Buffer.from(validFrame)
    corruptBody.fill(0xff, headerSize)
    runFrameStreamInput(serializer, corruptBody, 'corrupt-frame-stream-body', true)
    runFrameStreamInput(serializer, validFrame.subarray(0, validFrame.length - 1),
      'corrupt-frame-stream-truncated', false)
    const hugeHeader = Buffer.from(validFrame)
    hugeHeader[0] = 1
    hugeHeader[1] = 4
    hugeHeader[2] = 0xff
    hugeHeader[3] = 0xff
    hugeHeader[4] = 0xff
    hugeHeader[5] = 0xff
    runFrameStreamInput(serializer, Buffer.concat([hugeHeader, Buffer.alloc(16, 0xff)]),
      'corrupt-frame-stream-huge-header', false)
    const rng = makeRng(0xf00dcafe)
    for (let i = 0; i < 12; i++) {
      const bad = Buffer.from(validFrame)
      if (bad.length > 1) bad[Math.floor(rng() * bad.length)] ^= 1 << Math.floor(rng() * 8)
      runFrameStreamInput(serializer, bad, `corrupt-frame-stream-random-${i}`, false)
    }
    verifyRecovery(serializer, 'corrupt-frame-stream')

    const goodStream = new PassThrough({ highWaterMark: 1 << 20 })
    goodStream.on('error', (err) => { noteTrap('frame-stream-recovery stream', err) })
    const goodFrameStream = Json.createFrameStream(serializer, goodStream)
    try {
      const pending = goodFrameStream.read()
      goodStream.write(validFrame)
      const got = await withTimeout(pending, 2000, 'FrameStream recovery read')
      check('frame-stream-recovery value',
        got !== null && typeof got === 'object' && !(got instanceof Error) &&
        got.ok === true && got.text === 'frame recovery' &&
        Buffer.isBuffer(got.bytes) && got.bytes.equals(Buffer.from([7, 8, 9])),
        `got ${valueText(got)}`)
    } finally {
      try { goodStream.destroy() } catch {}
    }
  } finally {
    try { serializer.destroy() } catch {}
  }
}

async function main () {
  const sections = [
    ['memory-bound', testMemoryBound],
    ['corrupt-frames', testCorruptFrames],
    ['corrupt-block-streams', testCorruptBlockStreams],
    ['corrupt-frame-stream', testCorruptFrameStream],
  ]
  for (const [label, fn] of sections) {
    try {
      await fn()
    } catch (err) {
      fail(label, `${err && err.name}: ${err && err.message}`)
    }
  }
  if (failures.length > 0) {
    console.error(`FAIL ${failures.length} check(s) failed:`)
    for (const failure of failures) console.error(`- ${failure}`)
    process.exitCode = 1
  } else {
    console.log(`PASS robustness (${checks} checks)`)
  }
}

if (require.main === module) {
  Promise.resolve().then(main).catch((err) => {
    console.error(err && err.stack ? err.stack : String(err))
    process.exit(1)
  })
}
