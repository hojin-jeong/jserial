'use strict'

const { spawnSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const Fs = require('node:fs')
const Os = require('node:os')
const Path = require('node:path')
const { PassThrough, Writable } = require('node:stream')
const { isDeepStrictEqual } = require('node:util')

const Core = require('../lib/core')
const LZ4 = require('../lib/lz4')
const BaseFrameProcessor = require('../lib/stream')
const { installExportTrap } = require('./core-helpers')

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

const CHILD_TIMEOUT_MS = 15000
const READ_TIMEOUT_MS = 2000
const RESYNC_READ_TIMEOUT_MS = 1000
const COST_SEED = 0x5eed1234
const COST_PAYLOAD_BYTES = 48
const COST_COUNTS = [5000, 50000]
const COST_RUNS = 3
const COST_MAX_GROWTH = 4
const COST_READ_TIMEOUT_MS = 8000
const RANDOM_SEED = 0x51a7c0de
const BLOCK_SEED = 0x0badf00d
const SENTINEL_MARKER = 'jserial-stale-marker-7f3a9c2e'
const SENTINEL_VALUE = { marker: SENTINEL_MARKER, nested: [SENTINEL_MARKER] }
const RECOVERY_VALUE = {
  flag: true,
  n: 12345,
  text: '복구 ✓',
  bytes: Buffer.from([1, 2, 3, 4]),
  when: new Date(1790000000123),
  big: 1n << 70n,
}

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

function makeBytes (len, seed) {
  const rng = makeRng(seed)
  const bytes = Buffer.alloc(len)
  for (let i = 0; i < len; i++) bytes[i] = Math.floor(rng() * 256)
  return bytes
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

function inputHex (value) {
  return Buffer.from(value).toString('hex')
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

function containsMarker (value, marker, seen = new Set()) {
  if (typeof value === 'string') return value.includes(marker)
  if (value === null || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).includes(Buffer.from(marker))
  }
  if (value instanceof Map) {
    for (const [key, item] of value) {
      if (containsMarker(key, marker, seen) || containsMarker(item, marker, seen)) return true
    }
    return false
  }
  if (value instanceof Set) {
    for (const item of value) if (containsMarker(item, marker, seen)) return true
    return false
  }
  for (const key of Object.keys(value)) {
    if (key.includes(marker) || containsMarker(value[key], marker, seen)) return true
  }
  return false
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

function dictionaryDir (namespace) {
  let base = Os.tmpdir()
  for (const dir of ['/dev/shm', '/run/shm']) {
    if (Fs.existsSync(dir)) {
      base = dir
      break
    }
  }
  return Path.join(base, 'jserial', String(namespace))
}

function recover (serializer, label, goodFrame, context = null) {
  const contextText = context ? `; corrupt-input=${context}` : ''
  checks++
  let got
  try {
    got = serializer.deserialize(goodFrame)
  } catch (err) {
    if (!noteTrap(`${label} recovery decode`, err)) {
      fail(`${label} recovery decode`, `${err.name}: ${err.message}; input=${inputHex(goodFrame)}${contextText}`)
    }
    return
  }
  if (isWasmTrap(got)) {
    fail(`${label} recovery decode`, `returned WASM trap ${got.name}: ${got.message}${contextText}`)
    return
  }
  if (!isDeepStrictEqual(got, RECOVERY_VALUE)) {
    fail(`${label} recovery decode`, `unexpected decoded value ${valueText(got)}${contextText}`)
    return
  }
  checks++
  let frame
  try {
    frame = serializer.serialize(RECOVERY_VALUE)
  } catch (err) {
    if (!noteTrap(`${label} recovery serialize`, err)) {
      fail(`${label} recovery serialize`, `${err.name}: ${err.message}${contextText}`)
    }
    return
  }
  if (frame instanceof Error) {
    fail(`${label} recovery serialize`, `${frame.name}: ${frame.message}${contextText}`)
    return
  }
  if (isWasmTrap(frame)) {
    fail(`${label} recovery serialize`, `returned WASM trap ${frame.name}: ${frame.message}${contextText}`)
    return
  }
  checks++
  try {
    got = serializer.deserialize(frame)
  } catch (err) {
    if (!noteTrap(`${label} recovery roundtrip`, err)) {
      fail(`${label} recovery roundtrip`, `${err.name}: ${err.message}; input=${inputHex(frame)}${contextText}`)
    }
    return
  }
  if (isWasmTrap(got)) {
    fail(`${label} recovery roundtrip`, `returned WASM trap ${got.name}: ${got.message}${contextText}`)
    return
  }
  if (!isDeepStrictEqual(got, RECOVERY_VALUE)) {
    fail(`${label} recovery roundtrip`, `unexpected decoded value ${valueText(got)}${contextText}`)
  }
}

function tryDeserialize (serializer, frame, label, useView) {
  checks++
  let result
  try {
    result = useView ? serializer.deserializeView(frame) : serializer.deserialize(frame)
  } catch (err) {
    if (!noteTrap(label, err)) {
      // Ordinary JS errors from malformed input are expected.
    }
    return { rejected: true, error: err }
  }
  if (isWasmTrap(result)) {
    fail(label, `returned WASM trap ${result.name}: ${result.message}; input=${inputHex(frame)}`)
    return { rejected: true, trap: true }
  }
  if (result instanceof Error) return { rejected: true, error: result }
  return { rejected: false, value: result }
}

function tryDictionaryDecode (serializer, frame, label) {
  checks++
  try {
    const result = serializer.deserializeWithDictionary(frame)
    if (isWasmTrap(result)) {
      fail(label, `returned WASM trap ${result.name}: ${result.message}; input=${inputHex(frame)}`)
      return { rejected: true, trap: true }
    }
    if (result instanceof Error) return { rejected: true, error: result }
    return { rejected: false, value: result }
  } catch (err) {
    if (!noteTrap(label, err)) {
      // Ordinary JS errors from corrupt dictionary data are expected.
    }
    return { rejected: true, error: err }
  }
}

function attemptMustReject (serializer, frame, label, useView, goodFrame) {
  const outcome = tryDeserialize(serializer, frame, label, useView)
  if (!outcome.rejected) {
    fail(label, `accepted invalid input as ${valueText(outcome.value)}; input=${inputHex(frame)}`)
  }
  recover(serializer, label, goodFrame, inputHex(frame))
  return outcome
}

function attemptPermissive (serializer, frame, label, useView, sentinelFrame, goodFrame) {
  checks++
  let primed
  try {
    primed = serializer.deserialize(sentinelFrame)
  } catch (err) {
    if (!noteTrap(`${label} sentinel`, err)) {
      fail(`${label} sentinel`, `${err.name}: ${err.message}; input=${inputHex(sentinelFrame)}`)
    }
    return { rejected: true, error: err }
  }
  if (!primed || typeof primed !== 'object' || primed.marker !== SENTINEL_MARKER) {
    fail(`${label} sentinel`, `sentinel decode returned ${valueText(primed)}`)
  }
  const outcome = tryDeserialize(serializer, frame, label, useView)
  if (!outcome.rejected) {
    checks++
    if (containsMarker(outcome.value, SENTINEL_MARKER)) {
      fail(label, `stale sentinel marker decoded; input=${inputHex(frame)}`)
    }
  }
  recover(serializer, label, goodFrame, inputHex(frame))
  return outcome
}

function testBigIntExactnessAndTiming () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const goodFrame = Buffer.from(serializer.serialize(RECOVERY_VALUE))
    const keyBytes = 100000
    const head = Buffer.alloc(7)
    head[0] = 0x81
    head[1] = 0xc9
    head.writeUInt32BE(keyBytes, 2)
    head[6] = 0x42
    const keyPayload = Buffer.alloc(keyBytes, 0x55)
    const keyFrame = makeFrame(Buffer.concat([head, keyPayload, Buffer.from([0x01])]))
    const expectedKey = BigInt('0x' + keyPayload.toString('hex')).toString()
    const started = performance.now()
    let decodedKey
    try {
      decodedKey = serializer.deserialize(keyFrame)
    } catch (err) {
      noteTrap('bigint-key decode', err) || fail('bigint-key decode', `${err.name}: ${err.message}`)
    }
    const keyMs = performance.now() - started
    if (decodedKey !== undefined) {
      checks++
      const keys = decodedKey && typeof decodedKey === 'object' ? Object.keys(decodedKey) : []
      if (keys.length !== 1 || keys[0] !== expectedKey || decodedKey[expectedKey] !== 1) {
        fail('bigint-key exact', `got ${keys.length} keys, match=${keys[0] === expectedKey}`)
      }
      checks++
      if (keyMs > 2000) {
        fail('bigint-key timing', `100000-byte BigInt key took ${keyMs.toFixed(1)}ms (limit 2000ms)`)
      }
    }
    recover(serializer, 'bigint-key', goodFrame)

    const values = [
      0n, 1n, -1n, 127n, 128n, -128n, -129n, 255n, 256n, -256n,
      1n << 31n, -(1n << 31n), (1n << 31n) - 1n, -(1n << 31n) - 1n,
      1n << 53n, -(1n << 53n), (1n << 53n) - 1n, -(1n << 53n) - 1n,
      (1n << 63n) - 1n, 1n << 63n, -(1n << 63n), -(1n << 63n) - 1n,
      (1n << 64n) - 1n, 1n << 64n, -(1n << 64n), -(1n << 64n) - 1n,
      (1n << 128n) - 1n, 1n << 128n, -(1n << 128n), -(1n << 128n) - 1n,
    ]
    const rng = makeRng(0xb16b00b5)
    for (let i = 0; i < 30; i++) {
      const len = 1 + Math.floor(rng() * 96)
      const raw = Buffer.alloc(len)
      for (let j = 0; j < len; j++) raw[j] = Math.floor(rng() * 256)
      raw[0] = (raw[0] & 0x7f) | 0x40
      values.push(BigInt('0x' + raw.toString('hex')))
      raw[0] |= 0x80
      values.push(BigInt('0x' + raw.toString('hex')) - (1n << BigInt(len * 8)))
    }
    for (const len of [1000, 10000, 100000]) {
      const raw = makeBytes(len, 0x51a7c0de ^ len)
      raw[0] = (raw[0] & 0x7f) | 0x40
      values.push(BigInt('0x' + raw.toString('hex')))
      raw[0] |= 0x80
      values.push(BigInt('0x' + raw.toString('hex')) - (1n << BigInt(len * 8)))
    }
    let bigIntFailures = 0
    for (const value of values) {
      try {
        const frame = serializer.serialize(value)
        if (frame instanceof Error) throw frame
        const got = serializer.deserialize(frame)
        if (got !== value) throw new Error(`mismatch for ${value.toString(16).slice(0, 40)}`)
      } catch (err) {
        bigIntFailures++
        if (bigIntFailures <= 5) {
          noteTrap('bigint-roundtrip', err) ||
            fail('bigint-roundtrip', `${err.name}: ${err.message}; bits=${value.toString(16).length * 4}`)
        }
      }
    }
    check('bigint-roundtrip exact', bigIntFailures === 0,
      `${bigIntFailures}/${values.length} values failed`)
    recover(serializer, 'bigint-roundtrip', goodFrame)
  } finally {
    try { serializer.destroy() } catch {}
  }
}

async function testBlockLaneCaps () {
  const makeTransport = () => {
    const transport = new EventEmitter()
    const chunks = []
    const errors = []
    transport.write = (chunk, cb) => {
      chunks.push(Buffer.from(chunk))
      if (cb) queueMicrotask(cb)
      return true
    }
    transport.end = () => {}
    transport.destroy = () => {}
    transport.on('error', (err) => errors.push(err))
    return { transport, chunks, errors }
  }
  const runCase = async (label, makeValue, count) => {
    const out = makeTransport()
    const writer = Json.createBlockFrameStream(out.transport, { blockSize: 64 << 20, flushInterval: 0 })
    const values = Array.from({ length: count }, (_, i) => makeValue(i))
    try {
      await writer.writeV(values)
      await writer.flush()
      const input = makeTransport()
      trackedInstances.length = 0
      trackingInstances = true
      const reader = Json.createBlockFrameStream(input.transport, { blockSize: 64 << 20, flushInterval: 0 })
      try {
        const pending = reader.readV(count)
        for (const chunk of out.chunks) input.transport.emit('data', chunk)
        const got = await withTimeout(pending, 8000, `${label} large read`)
        trackingInstances = false
        let bad = -1
        for (let i = 0; i < count; i++) {
          if (got[i] !== values[i]) { bad = i; break }
        }
        check(`${label} values`, got.length === count && bad === -1,
          `got ${got.length}/${count} firstMismatch ${bad}`)
        check(`${label} stream errors`, input.errors.length === 0,
          input.errors.map((err) => err.message).join('; '))
        const mem = trackedInstances.length ? trackedInstances[0].memory.buffer.byteLength : 0
        check(`${label} wasm cap`, mem > 0 && mem <= 128 * 1024 * 1024, `memory ${mem}`)

        const nextOut = makeTransport()
        const nextWriter = Json.createBlockFrameStream(nextOut.transport, { blockSize: 1 << 20, flushInterval: 0 })
        const nextValues = [1, 'ok', { x: 2 }, null]
        await nextWriter.writeV(nextValues)
        await nextWriter.flush()
        const nextPending = reader.readV(nextValues.length)
        for (const chunk of nextOut.chunks) input.transport.emit('data', chunk)
        const nextGot = await withTimeout(nextPending, 4000, `${label} continuation`)
        check(`${label} continuation`, isDeepStrictEqual(nextGot, nextValues),
          `got ${valueText(nextGot)}`)
        try { nextWriter.destroy() } catch {}
      } finally {
        trackingInstances = false
        try { reader.destroy() } catch {}
      }
    } finally {
      try { writer.destroy() } catch {}
    }
  }
  await runCase('block-string-lane-cap', (i) => 'abcdefgh' + (1000 + (i % 9000)), 300000)
  await runCase('block-word-lane-cap', (i) => i & 63, 1500000)
  await runCase('block-post-word-lane', (i) => 'abcdefgh' + (1000 + (i % 9000)), 300000)
}

function testMemoryBound () {
  trackedInstances.length = 0
  trackingInstances = true
  const writer = new Json({ options: { copyBuffers: true } })
  const reader = new Json({ options: { copyBuffers: true } })
  try {
    const makeValue = (i) => {
      const outerKey = `k_${i}_` + 'x'.repeat(240)
      const nestedKey = `n_${i}_` + 'y'.repeat(120)
      return { outerKey, nestedKey, object: { [outerKey]: { [nestedKey]: i, other: `v_${i}` } } }
    }
    const roundtrip = (i) => {
      const item = makeValue(i)
      const frame = writer.serialize(item.object)
      if (frame instanceof Error) throw frame
      const got = reader.deserialize(frame)
      if (got instanceof Error) throw got
      if (isWasmTrap(got)) throw new Error(`WASM trap ${got.name}: ${got.message}`)
      const keys = got && typeof got === 'object' ? Object.keys(got) : []
      if (keys.length !== 1 || keys[0] !== item.outerKey) {
        throw new Error(`unique key ${i} decoded keys ${keys.length ? JSON.stringify(keys[0]).slice(0, 80) : valueText(got)}`)
      }
      const inner = got[item.outerKey]
      if (!inner || typeof inner !== 'object') throw new Error(`value ${i} missing nested object`)
      const innerKeys = Object.keys(inner)
      if (innerKeys.length !== 2 || !innerKeys.includes(item.nestedKey) || !innerKeys.includes('other') ||
          inner[item.nestedKey] !== i || inner.other !== `v_${i}`) {
        throw new Error(`nested key/value mismatch for ${i}`)
      }
    }
    const wide = {}
    for (let k = 0; k < 1000; k++) wide[`wide_${k}_` + 'z'.repeat(160)] = k
    for (let i = 0; i < 1500; i++) roundtrip(i)
    const wideFrame = writer.serialize(wide)
    if (wideFrame instanceof Error) throw wideFrame
    const wideGot = reader.deserialize(wideFrame)
    if (wideGot instanceof Error) throw wideGot
    if (!wideGot || typeof wideGot !== 'object' || Object.keys(wideGot).length !== 1000) {
      throw new Error('wide object did not decode with 1000 keys')
    }
    if (trackedInstances.length !== 2) {
      throw new Error(`expected separate writer/reader instances, got ${trackedInstances.length}`)
    }
    const [writerCore, readerCore] = trackedInstances
    const snapshot = () => {
      forceGC()
      forceGC()
      const usage = process.memoryUsage()
      return {
        rss: usage.rss,
        heap: usage.heapUsed,
        wasm: [writerCore.memory.buffer.byteLength, readerCore.memory.buffer.byteLength],
      }
    }
    const warm = snapshot()
    const windows = []
    let next = 100000
    for (let w = 0; w < 6; w++) {
      for (let i = 0; i < 6000; i++) roundtrip(next++)
      windows.push(snapshot())
    }
    const last = windows[windows.length - 1]
    for (let side = 0; side < 2; side++) {
      const role = side === 0 ? 'writer' : 'reader'
      check(`memory-bound ${role} wasm absolute`, last.wasm[side] <= 8 * 1024 * 1024,
        `WASM memory ${last.wasm[side]} exceeds ${8 * 1024 * 1024} (warm ${warm.wasm[side]})`)
      check(`memory-bound ${role} wasm growth`, last.wasm[side] - warm.wasm[side] <= 4 * 1024 * 1024,
        `WASM memory grew ${last.wasm[side] - warm.wasm[side]} bytes (${warm.wasm[side]} -> ${last.wasm[side]})`)
    }
    const rssGrowth = last.rss - warm.rss
    const heapGrowth = last.heap - warm.heap
    const rssJumps = windows.map((item, i) => item.rss - (i === 0 ? warm.rss : windows[i - 1].rss))
    const heapJumps = windows.map((item, i) => item.heap - (i === 0 ? warm.heap : windows[i - 1].heap))
    const maxRssJump = Math.max(...rssJumps)
    const maxHeapJump = Math.max(...heapJumps)
    check('memory-bound rss absolute', last.rss <= 512 * 1024 * 1024,
      `RSS ${last.rss} exceeds ${512 * 1024 * 1024}`)
    check('memory-bound rss growth', rssGrowth <= 64 * 1024 * 1024,
      `RSS grew ${rssGrowth} bytes over windows (warm ${warm.rss} -> ${last.rss}; jumps ${rssJumps.join(',')})`)
    check('memory-bound heap growth', heapGrowth <= 16 * 1024 * 1024,
      `heap grew ${heapGrowth} bytes over windows (warm ${warm.heap} -> ${last.heap}; jumps ${heapJumps.join(',')})`)
    check('memory-bound rss windows', maxRssJump <= 24 * 1024 * 1024,
      `max RSS window jump ${maxRssJump} bytes (jumps ${rssJumps.join(',')})`)
    check('memory-bound heap windows', maxHeapJump <= 4 * 1024 * 1024,
      `max heap window jump ${maxHeapJump} bytes (jumps ${heapJumps.join(',')})`)
  } finally {
    try { writer.destroy() } catch {}
    try { reader.destroy() } catch {}
    trackingInstances = false
    trackedInstances.length = 0
  }
}

function testWideKeyMemoryBound () {
  const writer = new Json({ options: { copyBuffers: true } })
  try {
    const pad = 'z'.repeat(120)
    const makeValue = (i) => {
      const value = {}
      for (let k = 0; k < 2000; k++) value[`k_${i}_${k}_${pad}`] = k
      return value
    }
    const run = (i) => {
      const frame = writer.serialize(makeValue(i))
      if (frame instanceof Error) throw frame
      if (!frame || typeof frame.length !== 'number' || frame.length === 0) {
        throw new Error(`wide-key value ${i} did not serialize`)
      }
    }
    run(0)
    forceGC()
    forceGC()
    const base = process.memoryUsage().heapUsed
    let peak = base
    for (let i = 1; i <= 160; i++) {
      run(i)
      if (i % 40 === 0) {
        forceGC()
        forceGC()
        peak = Math.max(peak, process.memoryUsage().heapUsed)
      }
    }
    forceGC()
    forceGC()
    peak = Math.max(peak, process.memoryUsage().heapUsed)
    const growth = peak - base
    check('memory-bound wide-keys heap growth', growth <= 24 * 1024 * 1024,
      `heap grew ${growth} bytes retaining unique-key shapes (peak ${peak}, base ${base})`)
  } finally {
    try { writer.destroy() } catch {}
  }
}

function testConstructorMemoryBound () {
  // 3000 changing 20-key shapes exceed the 98304-unit constructor budget and
  // force repeated resets. Measured growth after forced GC is about 17 MiB on
  // Node 26 and 5.5 MiB on Node 20 (V8 retains transiently compiled code until
  // later GC cycles), so the real bound asserted here is 24 MiB.
  const CONSTRUCTOR_HEAP_BOUND = 24 * 1024 * 1024
  const SHAPES = 3000
  const run = (label, scalar) => {
    const writer = new Json({ options: { copyBuffers: true } })
    const frames = []
    try {
      for (let i = 0; i < SHAPES; i++) {
        const items = Array.from({ length: 32 }, (_, j) => {
          const value = {}
          for (let k = 0; k < 20; k++) {
            value[`k_${i}_${k}`] = scalar ? j + k : `${k}${j % 3 ? 's' : 'x'}`
          }
          return value
        })
        const frame = writer.serialize(items)
        if (frame instanceof Error) throw frame
        frames.push(Buffer.from(frame))
      }
    } finally {
      try { writer.destroy() } catch {}
    }
    const reader = new Json({ options: { copyBuffers: true } })
    try {
      forceGC()
      forceGC()
      const base = process.memoryUsage().heapUsed
      for (let i = 0; i < frames.length; i++) {
        const got = reader.deserialize(frames[i])
        if (got instanceof Error) throw got
        if (!Array.isArray(got) || got.length !== 32) throw new Error(`${label} frame ${i} wrong array`)
        const first = got[0]
        const expected = scalar ? 0 : '0x'
        if (!first || Object.keys(first).length !== 20 || first[`k_${i}_0`] !== expected) {
          throw new Error(`${label} frame ${i} wrong value`)
        }
      }
      forceGC()
      forceGC()
      const after = process.memoryUsage().heapUsed
      const growth = after - base
      check(`${label} heap growth`, growth <= CONSTRUCTOR_HEAP_BOUND,
        `heap grew ${growth} bytes retaining unique constructors (bound ${CONSTRUCTOR_HEAP_BOUND}, base ${base}, after ${after})`)
    } finally {
      try { reader.destroy() } catch {}
    }
  }
  run('memory-bound scalar-record-ctors', true)
  run('memory-bound short-record-ctors', false)
}

const MALFORMED_PAYLOADS = [
  ['bundle-offset-overflow', 'd662ffffffff'],
  ['bundle-offset-outside', 'd6627fffffff'],
  ['bundle-header-truncated', 'd66200'],
  ['bundle-missing-strings', 'd66200000006'],
  ['bundle-one-string', 'd66200000006a0'],
  ['bundle-invalid-string-length', 'd66200000006d9ff'],
  ['bundle-ref-no-bundle', 'c101'],
  ['bundle-ref-map-key-no-bundle', '81c10102'],
  ['bundle-ref-truncated', 'd6620000000ac1'],
  ['bundle-ref-huge-positive', 'd6620000000acf7fffffffffffffff'],
  ['bundle-ref-huge-negative', 'd6620000000acf8000000000000000'],
  ['negative-bundle-ref-missing', 'c1ff'],
  ['huge-string-len-db', 'db7fffffff'],
  ['huge-string-len-d9', 'd9ff00'],
  ['huge-array-dd', 'dd7fffffff'],
  ['huge-map-df', 'df7fffffff'],
  ['huge-bin-c6', 'c67fffffff'],
  ['huge-ext-c9', 'c97fffffff62'],
  ['invalid-ext-header', 'd400'],
  ['record-def-no-keys', 'd47240'],
  ['record-def-keys-array-truncated', 'd4724091'],
  ['record-def-key-truncated', 'd4724091a1'],
  ['record-def-values-missing', 'd4724091a161'],
  ['record-def-two-keys-missing-one', 'd4724092a161'],
  ['record-def-array16-truncated', 'd47240dc0001'],
  ['record-def-keys-not-array', 'd47240cc01'],
  ['record-def-key-not-string', 'd4724091c0'],
  ['record-def-in-map-key', '81d4724091a1610102'],
  ['bigint-empty-body', 'c70042'],
  ['bigint-truncated-len1', 'c70142'],
  ['bigint-truncated-len2', 'c7024201'],
  ['bigint-truncated-len8', 'c7084200000000000000'],
  ['bigint-fixext1-trailing', 'd4420100'],
  ['set-bad-array', 'd47300'],
  ['set-truncated-array', 'd4730091'],
]

// Malformed values that reach the core fast decoder's length/depth checks.
// Each entry is tested both as a top-level value and nested in an array and a map.
const FAST_LOOP_MALFORMED = [
  ['bin8-no-len', 'c4'],
  ['bin8-truncated', 'c401'],
  ['bin8-oversize', 'c405010203'],
  ['bin16-no-len', 'c5'],
  ['bin16-half-len', 'c500'],
  ['bin16-truncated', 'c50001'],
  ['bin16-oversize', 'c50010010203'],
  ['bin16-huge-len', 'c57fff'],
  ['bin32-no-len', 'c6'],
  ['bin32-part-len', 'c6000000'],
  ['bin32-truncated', 'c600000001'],
  ['bin32-oversize', 'c600010000aabb'],
  ['bin32-huge-len', 'c67fffffff'],
  ['bigint-u64-no-body', 'cf'],
  ['bigint-u64-missing-7', 'cf00'],
  ['bigint-u64-missing-4', 'cf00010203'],
  ['bigint-u64-missing-1', 'cf00010203040506'],
  ['bigint-i64-no-body', 'd3'],
  ['bigint-i64-missing-7', 'd300'],
  ['bigint-i64-missing-4', 'd300010203'],
  ['bigint-i64-missing-1', 'd300010203040506'],
  ['ext8-no-len', 'c7'],
  ['ext8-no-type', 'c701'],
  ['ext8-truncated', 'c70142'],
  ['ext8-empty-42', 'c70042'],
  ['ext8-oversize', 'c70542010203'],
  ['ext8-huge-len', 'c77f42'],
  ['ext16-no-len', 'c8'],
  ['ext16-half-len', 'c800'],
  ['ext16-no-type', 'c80001'],
  ['ext16-truncated', 'c8000142'],
  ['ext16-oversize', 'c8000542010203'],
  ['ext16-huge-len', 'c87fff42'],
  ['ext32-no-len', 'c9'],
  ['ext32-part-len', 'c9000000'],
  ['ext32-no-type', 'c900000001'],
  ['ext32-truncated', 'c90000000142'],
  ['ext32-oversize', 'c90000000542010203'],
  ['ext32-huge-len', 'c97fffffff42'],
  ['fixext1-no-type', 'd4'],
  ['fixext1-truncated', 'd442'],
  ['fixext2-no-type', 'd5'],
  ['fixext2-truncated', 'd54200'],
  ['fixext4-no-type', 'd6'],
  ['fixext4-truncated', 'd642000102'],
  ['fixext8-no-type', 'd7'],
  ['fixext8-truncated', 'd74200010203040506'],
  ['fixext16-no-type', 'd8'],
  ['fixext16-truncated', 'd842000102030405060708090a0b0c0d0e'],
  ['fixmap-1-no-pairs', '81'],
  ['fixmap-1-key-truncated', '81a1'],
  ['fixmap-1-key-str8-truncated', '81d90261'],
  ['fixmap-1-missing-value', '81a161'],
  ['fixmap-1-int-key-missing-value', '8101'],
  ['fixmap-2-missing-second', '82a16101'],
  ['fixmap-15-truncated', '8fa16101'],
  ['map16-no-len', 'de'],
  ['map16-half-len', 'de00'],
  ['map16-no-pairs', 'de0001'],
  ['map16-missing-value', 'de0001a161'],
  ['map16-oversize', 'de7fffa16101'],
  ['map16-2-missing-second', 'de0002a16101'],
  ['map32-no-len', 'df'],
  ['map32-part-len', 'df000000'],
  ['map32-no-pairs', 'df00000001'],
  ['map32-missing-value', 'df00000001a161'],
  ['map32-oversize', 'df7fffffffa16101'],
  ['map32-2-missing-second', 'df00000002a16101'],
]

function testFastLoopMalformedFrames () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const goodFrame = Buffer.from(serializer.serialize(RECOVERY_VALUE))
    for (const [name, hex] of FAST_LOOP_MALFORMED) {
      const raw = Buffer.from(hex, 'hex')
      const wrappers = [
        ['top', raw, false],
        ['nested-array', Buffer.concat([Buffer.from([0x91]), raw]), true],
        ['nested-map-value', Buffer.concat([Buffer.from([0x81, 0xa1, 0x61]), raw]), false],
      ]
      for (const [where, payload, useView] of wrappers) {
        const frame = makeFrame(payload)
        attemptMustReject(serializer, frame, `fast-loop-malformed-${name}-${where}`, useView, goodFrame)
      }
    }
  } finally {
    try { serializer.destroy() } catch {}
  }
}

async function testFastLoopMalformedBlockStreams () {
  const goodPayload = Buffer.from([0xa1, 0x61])
  for (const [name, hex] of FAST_LOOP_MALFORMED) {
    const label = `fast-loop-block-malformed-${name}`
    const badBlock = makeRawBlock(Buffer.from(hex, 'hex'))
    const goodBlock = makeRawBlock(goodPayload)
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => {
      errors.push(err)
      noteTrap(label, err)
    })
    const reader = Json.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
    try {
      transport.emit('data', badBlock)
      transport.emit('data', goodBlock)
      const got = await withTimeout(reader.read(), READ_TIMEOUT_MS, `${label} read`)
      checks++
      if (got !== 'a') fail(label, `expected 'a', got ${valueText(got)}; input=${hex}`)
      checks++
      if (errors.length !== 1 || !(errors[0] instanceof Error)) {
        fail(`${label} errors`, `expected 1 Error, got ${errors.length}: ${errors.map((err) => valueText(err)).join(', ')}; input=${hex}`)
      }
    } catch (err) {
      if (!noteTrap(label, err)) fail(label, `${err.name}: ${err.message}; input=${hex}`)
    } finally {
      try { reader.destroy() } catch {}
    }
  }
}

function testCorruptFrames () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const goodFrame = Buffer.from(serializer.serialize(RECOVERY_VALUE))
    const sentinelFrame = Buffer.from(serializer.serialize(SENTINEL_VALUE))
    const validBundle = Buffer.from(
      '93d6620000000ac1fec105c1ffa9ed959ceab880eb819da56c6174696e', 'hex')
    const validBundleFrame = makeFrame(validBundle)
    const decoded = serializer.deserialize(validBundleFrame)
    check('bundled valid decode',
      Array.isArray(decoded) && decoded.length === 3 &&
      decoded[0] === '한글' && decoded[1] === 'latin' && decoded[2] === '끝',
      `got ${valueText(decoded)}`)
    recover(serializer, 'bundled-valid', goodFrame)

    for (const [name, hex] of MALFORMED_PAYLOADS) {
      const frame = makeFrame(Buffer.from(hex, 'hex'))
      attemptMustReject(serializer, frame, `malformed-payload-${name}`, false, goodFrame)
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
      attemptMustReject(serializer, frame, `targeted-frame-${name}`, true, goodFrame)
    }

    for (let len = 1; len < validBundle.length; len++) {
      const label = `bundled-prefix-${len}`
      attemptPermissive(serializer, makeFrame(validBundle.subarray(0, len)), label, false, sentinelFrame, goodFrame)
    }
    for (let pos = 0; pos < validBundle.length; pos++) {
      for (const mask of [0x01, 0xff]) {
        const mutated = Buffer.from(validBundle)
        mutated[pos] ^= mask
        const label = `bundled-mutate-${pos}-${mask}`
        attemptPermissive(serializer, makeFrame(mutated), label, mask === 0x01, sentinelFrame, goodFrame)
      }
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
    const baseFrames = baseValues.map((value) => Buffer.from(serializer.serialize(value)))
    const rng = makeRng(RANDOM_SEED)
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
      const label = `random-frame-${iteration}-mode=${mode}-seed=0x${RANDOM_SEED.toString(16)}`
      const outcome = attemptPermissive(serializer, bad, label, iteration % 2 === 0, sentinelFrame, goodFrame)
      if (outcome.rejected) errorOutcomes++
    }
    check('random frames reject corruption', errorOutcomes > 20,
      `only ${errorOutcomes}/250 returned errors (seed=0x${RANDOM_SEED.toString(16)})`)
  } finally {
    try { serializer.destroy() } catch {}
  }
}

function testDictionary (namespace) {
  const dir = dictionaryDir(namespace)
  const serializer = new Json({ namespace })
  try {
    const goodFrame = Buffer.from(serializer.serialize(RECOVERY_VALUE))
    const first = { name: 'dictionary-one', count: 1 }
    const second = { name: 'dictionary-two', count: 2 }
    const f1 = serializer.serializeWithDictionary(first)
    const f2 = serializer.serializeWithDictionary(second)
    if (f1 instanceof Error) throw f1
    if (f2 instanceof Error) throw f2
    const dictFile = Path.join(dir, 'SharedStructures.data')
    check('dictionary file exists', Fs.existsSync(dictFile), `missing ${dictFile}`)
    const validDictFile = Fs.readFileSync(dictFile)
    const reader = new Json({ namespace })
    try {
      const g1 = reader.deserializeWithDictionary(f1)
      const g2 = reader.deserializeWithDictionary(f2)
      check('dictionary reuse first', isDeepStrictEqual(g1, first), `got ${valueText(g1)}`)
      check('dictionary reuse second', isDeepStrictEqual(g2, second), `got ${valueText(g2)}`)
      const corruptF1 = Buffer.from(f1)
      corruptF1.fill(0xff, 2 + corruptF1[0] + corruptF1[1])
      const corruptDataFrames = [
        ['dictionary-data-corrupt-lz4', corruptF1],
        ['dictionary-data-truncated', f1.subarray(0, f1.length - 1)],
        ['dictionary-data-bad-payload', makeFrame(Buffer.from('d66200000000', 'hex'))],
        ['dictionary-data-missing-value', makeFrame(Buffer.from('40', 'hex'))],
      ]
      for (const [name, badFrame] of corruptDataFrames) {
        const label = `${name}-input=${inputHex(badFrame)}`
        const outcome = tryDictionaryDecode(reader, badFrame, label)
        check(`${name} rejects`, outcome.rejected,
          `accepted corrupt dictionary data as ${valueText(outcome.value)}; input=${inputHex(badFrame)}`)
        recover(reader, label, goodFrame)
      }
      const again = reader.deserializeWithDictionary(f1)
      check('dictionary reuse after corrupt data', isDeepStrictEqual(again, first), `got ${valueText(again)}`)
    } finally {
      try { reader.destroy() } catch {}
    }
    const corruptDictFrames = [
      ['dictionary-bad-lz4', Buffer.from('deadbeef', 'hex')],
      ['dictionary-truncated-frame', validDictFile.subarray(0, Math.max(0, validDictFile.length - 1))],
      ['dictionary-scalar-root', makeFrame(Buffer.from('c0', 'hex'))],
      ['dictionary-map-root', makeFrame(Buffer.from('81a16101', 'hex'))],
      ['dictionary-too-many-shapes', makeFrame(Buffer.from('dc0021' + '90'.repeat(33), 'hex'))],
      ['dictionary-bad-keys', makeFrame(Buffer.from('919101', 'hex'))],
      ['dictionary-truncated-array', makeFrame(Buffer.from('91', 'hex'))],
    ]
    for (const [name, badFile] of corruptDictFrames) {
      Fs.writeFileSync(dictFile, badFile)
      const ds = new Json({ namespace })
      const label = `${name}-input=${inputHex(badFile)}`
      try {
        const outcome = tryDictionaryDecode(ds, f1, label)
        check(`${name} rejects`, outcome.rejected,
          `accepted corrupt dictionary frame as ${valueText(outcome.value)}; input=${inputHex(f1)}`)
        recover(ds, label, goodFrame)
        Fs.writeFileSync(dictFile, validDictFile)
        const retry = tryDictionaryDecode(ds, f1, `${name}-retry`)
        check(`${name} valid retry`, !retry.rejected && isDeepStrictEqual(retry.value, first),
          `got ${valueText(retry.value)}`)
      } catch (err) {
        if (!noteTrap(label, err)) fail(label, `${err.name}: ${err.message}`)
      } finally {
        try { ds.destroy() } catch {}
      }
    }
  } finally {
    try { serializer.destroy() } catch {}
    Fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function writeBlockChunks (values) {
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
    for (const value of values) {
      await withTimeout(writer.write(value), 3000, 'block corrupt writer write')
      await withTimeout(writer.flush(), 3000, 'block corrupt writer flush')
    }
    if (chunks.length !== values.length) {
      throw new Error(`expected ${values.length} block chunks, got ${chunks.length}`)
    }
    return chunks
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function readBlockWire (chunks, count, label, end = false) {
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
    for (const wire of chunks) {
      for (let offset = 0; offset < wire.length; offset += 19) {
        receive.write(wire.subarray(offset, Math.min(offset + 19, wire.length)))
      }
    }
    if (end) receive.end()
    for (let i = 0; i < count; i++) {
      try {
        values.push(await withTimeout(reads[i], READ_TIMEOUT_MS, `${label} read[${i}]`))
      } catch (err) {
        if (!noteTrap(label, err)) {
          fail(`${label} read[${i}]`, `${err.name}: ${err.message}; input=${chunks.map(inputHex).join(',')}`)
        }
        break
      }
    }
    return { values, errors }
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function readCorruptBlockMiddle (chunks, label, readAfter) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  receive.on('error', (err) => {
    errors.push(err)
    noteTrap(`${label} stream`, err)
  })
  const reader = Json.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0 })
  const pending = readAfter ? [] : [reader.read(), reader.read()]
  try {
    for (const wire of chunks) {
      for (let offset = 0; offset < wire.length; offset += 19) {
        receive.write(wire.subarray(offset, Math.min(offset + 19, wire.length)))
      }
    }
    if (readAfter) {
      await withTimeout(new Promise((resolve) => setImmediate(resolve)), READ_TIMEOUT_MS, `${label} settle`)
    }
    const values = []
    for (let i = 0; i < 2; i++) {
      try {
        values.push(await withTimeout(readAfter ? reader.read() : pending[i], READ_TIMEOUT_MS, `${label} read[${i}]`))
      } catch (err) {
        if (!noteTrap(label, err)) {
          fail(`${label} read[${i}]`, `${err.name}: ${err.message}; input=${chunks.map(inputHex).join(',')}`)
        }
        return { values, next: null, errors }
      }
    }
    if (readAfter || values[1] !== null) return { values, next: null, errors }
    try {
      const next = await withTimeout(reader.read(), READ_TIMEOUT_MS, `${label} next`)
      return { values, next, errors }
    } catch (err) {
      if (!noteTrap(label, err)) fail(`${label} next`, `${err.name}: ${err.message}`)
      return { values, next: null, errors }
    }
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function testCorruptBlockStreams () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const goodFrame = Buffer.from(serializer.serialize(RECOVERY_VALUE))
    const value1 = { id: 'block-1', text: 'good-1', bytes: Buffer.from([1, 2, 3]) }
    const value2 = { id: 'block-2', text: 'good-2', bytes: Buffer.from([4, 5, 6]) }
    const value3 = { other: 3, text: 'shape-b' }
    const blocks = await writeBlockChunks([value1, value2, value3])
    const valid = await readBlockWire(blocks, 3, 'block-sequential-valid')
    check('block-sequential-valid count', valid.values.length === 3, `got ${valid.values.length}`)
    check('block-sequential-valid values', valid.values.length === 3 &&
      isDeepStrictEqual(valid.values[0], value1) &&
      isDeepStrictEqual(valid.values[1], value2) &&
      isDeepStrictEqual(valid.values[2], value3),
      `got ${valid.values.map(valueText).join(', ')}`)

    const rawMalformed = [
      ['record-def-no-keys', 'd47240'],
      ['record-def-key-truncated', 'd4724091a1'],
      ['record-def-values-missing', 'd4724091a161'],
      ['bigint-empty-body', 'c70042'],
      ['bigint-truncated-len8', 'c7084200000000000000'],
      ['bundle-header-truncated', 'd66200'],
      ['huge-array-dd', 'dd7fffffff'],
    ]
    for (const [name, hex] of rawMalformed) {
      const bad = makeRawBlock(Buffer.from(hex, 'hex'))
      const label = `corrupt-block-middle-${name}`
      const chunks = [blocks[0], bad, blocks[1]]
      const pending = await readCorruptBlockMiddle(chunks, label, false)
      check(`${label} count`, pending.values.length === 2,
        `expected 2 values, got ${pending.values.length}: ${pending.values.map(valueText).join(', ')}; input=${inputHex(bad)}`)
      if (pending.values.length === 2) {
        check(`${label} first`, isDeepStrictEqual(pending.values[0], value1),
          `got ${valueText(pending.values[0])}; input=${inputHex(bad)}`)
        check(`${label} waiting`, pending.values[1] === null,
          `expected null, got ${valueText(pending.values[1])}; input=${inputHex(bad)}`)
        if (pending.values[1] === null) {
          check(`${label} next`, isDeepStrictEqual(pending.next, value2),
            `got ${valueText(pending.next)}; input=${inputHex(bad)}`)
        }
      }
      check(`${label} errors`, pending.errors.length === 1 && pending.errors[0] instanceof Error,
        `expected 1 error, got ${pending.errors.length}: ${pending.errors.map((err) => err.message).join(', ')}`)

      const after = await readCorruptBlockMiddle(chunks, `${label}-read-after`, true)
      check(`${label} read-after count`, after.values.length === 2,
        `expected 2 values, got ${after.values.length}: ${after.values.map(valueText).join(', ')}; input=${inputHex(bad)}`)
      if (after.values.length === 2) {
        check(`${label} read-after first`, isDeepStrictEqual(after.values[0], value1),
          `got ${valueText(after.values[0])}; input=${inputHex(bad)}`)
        check(`${label} read-after second`, isDeepStrictEqual(after.values[1], value2),
          `got ${valueText(after.values[1])}; input=${inputHex(bad)}`)
      }
      check(`${label} read-after errors`, after.errors.length === 1 && after.errors[0] instanceof Error,
        `expected 1 error, got ${after.errors.length}: ${after.errors.map((err) => err.message).join(', ')}`)
    }

    const corruptFirst = Buffer.from(blocks[0])
    corruptFirst.fill(0xff, 8)
    const corruptFirstLabel = 'corrupt-block-dependent-first'
    const afterCorruptFirst = await readBlockWire([corruptFirst, blocks[1], blocks[2]], 5, corruptFirstLabel)
    check(`${corruptFirstLabel} value`, afterCorruptFirst.values.length === 5 &&
      isDeepStrictEqual(afterCorruptFirst.values, [64, value2.id, value2.text, value2.bytes, value3]),
      `got ${afterCorruptFirst.values.map(valueText).join(', ')}; input=${inputHex(corruptFirst)}`)
    recover(serializer, corruptFirstLabel, goodFrame, inputHex(corruptFirst))

    const dependentOnlyLabel = 'corrupt-block-dependent-without-definition'
    const dependentOnly = await readBlockWire([blocks[1], blocks[0]], 5, dependentOnlyLabel)
    check(`${dependentOnlyLabel} value`, dependentOnly.values.length === 5 &&
      isDeepStrictEqual(dependentOnly.values, [64, value2.id, value2.text, value2.bytes, value1]),
      `got ${dependentOnly.values.map(valueText).join(', ')}`)
    recover(serializer, dependentOnlyLabel, goodFrame, inputHex(blocks[1]))

    const terminalBlocks = [
      ['corrupt-block-truncated', blocks[0].subarray(0, Math.max(8, blocks[0].length - 1)), true],
      ['corrupt-block-zero-header', Buffer.alloc(8), true],
      ['corrupt-block-oversize-header',
        Buffer.from([0xff, 0xff, 0xff, 0x7f, 0xff, 0xff, 0xff, 0x7f]), true],
    ]
    for (const [name, wire, expectNull] of terminalBlocks) {
      const { values } = await readBlockWire([wire], 1, name, true)
      check(`${name} terminates`, values.length === 1 && (!expectNull || values[0] === null),
        `expected null, got ${values.map(valueText).join(', ')}; input=${inputHex(wire)}`)
      recover(serializer, name, goodFrame, inputHex(wire))
    }

    const rng = makeRng(BLOCK_SEED)
    for (let i = 0; i < 24; i++) {
      const size = 8 + Math.floor(rng() * 64)
      const garbage = Buffer.alloc(size)
      for (let j = 0; j < size; j++) garbage[j] = Math.floor(rng() * 256)
      const label = `random-block-${i}-seed=0x${BLOCK_SEED.toString(16)}`
      const { values } = await readBlockWire([garbage], 1, label, true)
      check(`${label} settles`, values.length === 1,
        `no read result; input=${inputHex(garbage)}`)
      recover(serializer, label, goodFrame, inputHex(garbage))
    }
    for (let i = 0; i < 16; i++) {
      const damaged = Buffer.from(blocks[0])
      const flips = 1 + Math.floor(rng() * 4)
      for (let j = 0; j < flips; j++) {
        const pos = 8 + Math.floor(rng() * Math.max(1, damaged.length - 8))
        if (pos < damaged.length) damaged[pos] ^= 1 << Math.floor(rng() * 8)
      }
      const label = `random-corrupt-block-${i}-seed=0x${BLOCK_SEED.toString(16)}`
      const { values } = await readBlockWire([damaged], 1, label, true)
      check(`${label} settles`, values.length === 1,
        `no read result; input=${inputHex(damaged)}`)
      recover(serializer, label, goodFrame, inputHex(damaged))
    }

    const recovered = await readBlockWire(blocks.slice(0, 1), 1, 'corrupt-block-recovery')
    check('corrupt-block-recovery value',
      recovered.values.length === 1 && isDeepStrictEqual(recovered.values[0], value1),
      `got ${recovered.values.map(valueText).join(', ')}; input=${blocks[0] ? inputHex(blocks[0]) : 'none'}`)
  } finally {
    try { serializer.destroy() } catch {}
  }
}

async function readFrameStreamTerminal (serializer, chunks, label) {
  const stream = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  stream.on('error', (err) => {
    errors.push(err)
    noteTrap(`${label} stream`, err)
  })
  const reader = Json.createFrameStream(serializer, stream)
  const pending = reader.read()
  try {
    for (const chunk of chunks) stream.write(chunk)
    stream.end()
    const got = await withTimeout(pending, READ_TIMEOUT_MS, label)
    return { got, errors, timedOut: false }
  } catch (err) {
    if (!noteTrap(label, err)) {
      fail(label, `${err.name}: ${err.message}; input=${chunks.map(inputHex).join(',')}`)
    }
    return { got: undefined, errors, timedOut: true }
  } finally {
    try { stream.destroy() } catch {}
  }
}

async function testCorruptFrameStream () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const goodFrame = Buffer.from(serializer.serialize(RECOVERY_VALUE))
    const value = { ok: true, text: 'frame recovery', bytes: Buffer.from([7, 8, 9]) }
    const validFrame = Buffer.from(serializer.serialize(value))
    const headerSize = 2 + validFrame[0] + validFrame[1]
    const corruptBody = Buffer.from(validFrame)
    corruptBody.fill(0xff, headerSize)

    const recoverableStream = new PassThrough({ highWaterMark: 1 << 20 })
    const recoverableErrors = []
    recoverableStream.on('error', (err) => {
      recoverableErrors.push(err)
      noteTrap('frame-stream-corrupt-body stream', err)
    })
    const recoverableReader = Json.createFrameStream(serializer, recoverableStream)
    try {
      const corruptRead = recoverableReader.read()
      recoverableStream.write(corruptBody)
      const corruptResult = await withTimeout(corruptRead, READ_TIMEOUT_MS, 'frame-stream-corrupt-body read')
      check('frame-stream-corrupt-body read', corruptResult === null,
        `got ${valueText(corruptResult)}; input=${inputHex(corruptBody)}`)
      check('frame-stream-corrupt-body error emitted', recoverableErrors.length > 0,
        'no error emitted for corrupt frame')
      recoverableStream.write(validFrame)
      const got = await withTimeout(recoverableReader.read(), READ_TIMEOUT_MS, 'frame-stream-corrupt-body next')
      check('frame-stream-corrupt-body next value', isDeepStrictEqual(got, value),
        `got ${valueText(got)}; input=${inputHex(validFrame)}`)
      recoverableStream.write(validFrame)
      const next = await withTimeout(recoverableReader.read(), READ_TIMEOUT_MS, 'frame-stream-corrupt-body second')
      check('frame-stream-corrupt-body same reader', isDeepStrictEqual(next, value),
        `got ${valueText(next)}; input=${inputHex(validFrame)}`)
      recover(serializer, 'corrupt-frame-stream', goodFrame, inputHex(corruptBody))
    } catch (err) {
      if (!noteTrap('corrupt-frame-stream', err)) {
        fail('corrupt-frame-stream', `${err.name}: ${err.message}`)
      }
    } finally {
      try { recoverableStream.destroy() } catch {}
    }

    const hugeHeader = Buffer.from(validFrame)
    hugeHeader[0] = 1
    hugeHeader[1] = 4
    hugeHeader[2] = 0xff
    hugeHeader[3] = 0xff
    hugeHeader[4] = 0xff
    hugeHeader[5] = 0xff
    const hugeChunk = Buffer.concat([hugeHeader, Buffer.alloc(16, 0xff)])
    for (const [name, chunks, expectNull] of [
      ['corrupt-frame-stream-truncated', [validFrame.subarray(0, validFrame.length - 1)], true],
      ['corrupt-frame-stream-huge-header', [hugeChunk], true],
    ]) {
      const result = await readFrameStreamTerminal(serializer, chunks, name)
      check(`${name} terminates`, !result.timedOut && (!expectNull || result.got === null),
        `got ${valueText(result.got)}; input=${chunks.map(inputHex).join(',')}`)
      recover(serializer, name, goodFrame, chunks.map(inputHex).join(','))
    }

    const rng = makeRng(RANDOM_SEED)
    for (let i = 0; i < 12; i++) {
      const bad = Buffer.from(validFrame)
      if (bad.length > 1) bad[Math.floor(rng() * bad.length)] ^= 1 << Math.floor(rng() * 8)
      const label = `corrupt-frame-stream-random-${i}-seed=0x${RANDOM_SEED.toString(16)}`
      const result = await readFrameStreamTerminal(serializer, [bad], label)
      check(`${label} settles`, !result.timedOut, `timed out; input=${inputHex(bad)}`)
      recover(serializer, label, goodFrame, inputHex(bad))
    }
  } finally {
    try { serializer.destroy() } catch {}
  }
}

const FRAME_GARBAGE_HEADERS = [
  ['zeros-64', Buffer.alloc(64, 0)],
  ['ones-64', Buffer.alloc(64, 1)],
  ['bad-body-64', (() => {
    const bytes = Buffer.alloc(64, 0)
    bytes.set([1, 1, 0, 1, 0xff])
    return bytes
  })()],
  ['oversize-header', Buffer.from([0, 4, 0x7f, 0xff, 0xff, 0xff])],
]

async function testFrameStreamResync () {
  const values = [1, 2, 3, 4].map(i => ({ i, text: `resync-${i}`, bytes: Buffer.from([i, i + 1]) }))
  for (const [name, garbage] of FRAME_GARBAGE_HEADERS) {
    for (const [mode, joinCount] of [['separate', 0], ['joined', 2]]) {
      const label = `frame-stream-resync-${name}-${mode}`
      const serializer = new Json({ options: { copyBuffers: true } })
      try {
        const goodFrame = Buffer.from(serializer.serialize(RECOVERY_VALUE))
        const frames = values.map(value => Buffer.from(serializer.serialize(value)))
        const stream = new PassThrough({ highWaterMark: 1 << 20 })
        const errors = []
        let resolveFirstError
        const firstError = new Promise(resolve => { resolveFirstError = resolve })
        stream.on('error', (err) => {
          errors.push(err)
          noteTrap(label, err)
          resolveFirstError()
        })
        const reader = Json.createFrameStream(serializer, stream)
        try {
          let failed = false
          if (joinCount === 0) {
            stream.write(garbage)
          } else {
            stream.write(Buffer.concat([garbage, ...frames.slice(0, joinCount)]))
          }
          try {
            await withTimeout(firstError, RESYNC_READ_TIMEOUT_MS, `${label} error`)
          } catch (err) {
            if (!noteTrap(`${label} error`, err)) {
              fail(`${label} error`, `${err.message}; garbage=${inputHex(garbage)}`)
            }
            failed = true
          }
          for (let i = joinCount; !failed && i < frames.length; i++) {
            const pending = reader.read()
            stream.write(frames[i])
            let got
            try {
              got = await withTimeout(pending, RESYNC_READ_TIMEOUT_MS, `${label} good[${i}]`)
            } catch (err) {
              if (!noteTrap(`${label} good[${i}]`, err)) {
                fail(`${label} good[${i}]`, `${err.message}; garbage=${inputHex(garbage)}`)
              }
              failed = true
              break
            }
            if (!isDeepStrictEqual(got, values[i])) {
              fail(`${label} good[${i}]`, `got ${valueText(got)}; garbage=${inputHex(garbage)}`)
              failed = true
              break
            }
          }
          if (!failed) {
            check(`${label} errors`, errors.length === 1,
              `expected 1 error, got ${errors.length} (${errors.map(err => err.message).join(' | ')}); garbage=${inputHex(garbage)}`)
            recover(serializer, label, goodFrame, inputHex(garbage))
          }
        } finally {
          try { stream.destroy() } catch {}
        }
      } finally {
        try { serializer.destroy() } catch {}
      }
    }
  }
}

const HUGE_ANNOUNCED_FRAME = Buffer.concat([
  Buffer.from([4, 3, 128, 0, 0, 0, 129, 0, 0]),
  Buffer.alloc(0x810000),
])

async function testHugeAnnouncedFrameRecovery () {
  const optionCases = [
    ['default', {}],
    ['msgpackr-options', { options: { useRecords: false } }],
  ]
  for (const [optionName, options] of optionCases) {
    const label = `frame-stream-huge-${optionName}`
    const serializer = new Json(options)
    try {
      const source = new EventEmitter()
      source.write = () => true
      const errors = []
      source.on('error', (err) => {
        errors.push(err)
        noteTrap(`${label} error`, err)
      })
      const reader = Json.createFrameStream(serializer, source)
      const got = []
      let stop = false
      const pump = (async () => {
        try {
          while (!stop) {
            const value = await reader.read()
            if (stop) break
            got.push(value)
          }
        } catch (err) {
          noteTrap(`${label} pump`, err)
        }
      })()
      source.emit('data', HUGE_ANNOUNCED_FRAME)
      await new Promise(resolve => setImmediate(resolve))
      for (let i = 1; i <= 3; i++) {
        const frame = serializer.serialize({ i })
        if (frame instanceof Error) throw frame
        source.emit('data', Buffer.from(frame))
        await new Promise(resolve => setImmediate(resolve))
      }
      for (let i = 0; i < 50 && got.length < 4; i++) {
        await new Promise(resolve => setImmediate(resolve))
      }
      check(`${label} values`,
        got.length === 4 && got[0] === null && isDeepStrictEqual(got.slice(1), [{ i: 1 }, { i: 2 }, { i: 3 }]),
        `got ${valueText(got)}`)
      check(`${label} errors`,
        errors.length === 1 && errors[0] instanceof Error && errors[0].message === 'Decompression failed',
        `errors=${errors.map(err => valueText(err)).join(' | ')}`)
      stop = true
      source.emit('end')
      await withTimeout(pump, RESYNC_READ_TIMEOUT_MS, `${label} pump`)
    } finally {
      try { serializer.destroy() } catch {}
    }
  }
}

async function measureFrameCostRun (chunk, count, payload, label) {
  const serializer = new Json({ options: { copyBuffers: true } })
  const stream = new PassThrough({ highWaterMark: 1 << 24 })
  const errors = []
  stream.on('error', (err) => {
    errors.push(err)
    noteTrap(`${label} stream`, err)
  })
  const reader = Json.createFrameStream(serializer, stream)
  try {
    const pending = reader.readV(count)
    const start = performance.now()
    stream.write(chunk)
    const values = await withTimeout(pending, COST_READ_TIMEOUT_MS, `${label} readV`)
    const elapsed = performance.now() - start
    if (errors.length > 0) throw errors[0]
    if (!Array.isArray(values) || values.length !== count) {
      throw new Error(`expected ${count} values, got ${values && values.length}`)
    }
    for (let i = 0; i < values.length; i++) {
      if (!Buffer.isBuffer(values[i]) || !values[i].equals(payload)) {
        throw new Error(`decoded value ${i} mismatch`)
      }
    }
    return elapsed
  } finally {
    try { stream.destroy() } catch {}
    try { serializer.destroy() } catch {}
  }
}

async function testFrameStreamCost () {
  const serializer = new Json({ options: { copyBuffers: true } })
  try {
    const payload = makeBytes(COST_PAYLOAD_BYTES, COST_SEED)
    const rawFrame = serializer.serialize(payload)
    if (rawFrame instanceof Error) throw rawFrame
    const frame = Buffer.from(rawFrame)
    const chunks = {}
    for (const count of COST_COUNTS) {
      const chunk = Buffer.allocUnsafe(frame.length * count)
      for (let i = 0; i < count; i++) frame.copy(chunk, i * frame.length)
      chunks[count] = chunk
    }
    const best = {}
    for (const count of COST_COUNTS) {
      let min = Infinity
      for (let run = 0; run < COST_RUNS; run++) {
        min = Math.min(min, await measureFrameCostRun(
          chunks[count], count, payload, `frame-stream-cost-${count}`))
      }
      best[count] = min
    }
    const small = COST_COUNTS[0]
    const large = COST_COUNTS[COST_COUNTS.length - 1]
    const growth = (best[large] / large) / (best[small] / small)
    check('frame-stream-cost linearity', Number.isFinite(growth) && growth <= COST_MAX_GROWTH,
      `per-frame time grew ${growth.toFixed(2)}x from ${small} to ${large} frames ` +
      `(limit ${COST_MAX_GROWTH}x; best ${small}=${best[small].toFixed(2)}ms, best ${large}=${best[large].toFixed(2)}ms; ` +
      `seed=0x${COST_SEED.toString(16)}, frame=${inputHex(frame)})`)
  } finally {
    try { serializer.destroy() } catch {}
  }
}

// ---- core review regression fixes ----

async function testBlockDecodeErrors () {
  const cases = [
    ['prefix', Buffer.from([2, 0, 0, 0, 3, 0, 0, 0, 32, 1, 0xdb]), 1],
    ['zero', makeRawBlock(Buffer.from('d47240', 'hex')), null],
  ]
  for (const [name, wire, prefix] of cases) {
    const context = `block-decode-error-${name}`
    const transport = new PassThrough({ highWaterMark: 1 << 20 })
    const errors = []
    transport.on('error', (err) => {
      errors.push(err)
      noteTrap(context, err)
    })
    const stream = Json.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
    try {
      const first = prefix !== null ? withTimeout(stream.read(), READ_TIMEOUT_MS, `${context} first`) : null
      transport.write(wire)
      await new Promise((resolve) => setImmediate(resolve))
      if (first) {
        const got = await first
        check(`${context} prefix`, got === prefix, `got ${valueText(got)}`)
      }
      check(`${context} error event`, errors.length === 1 && errors[0] instanceof Error,
        `got ${errors.length} errors: ${errors.map((err) => err.message).join(', ')}`)
      await withTimeout(stream.write({ good: 1 }), READ_TIMEOUT_MS, `${context} write`)
      await withTimeout(stream.flush(), READ_TIMEOUT_MS, `${context} flush`)
      const later = await withTimeout(stream.read(), READ_TIMEOUT_MS, `${context} later`)
      check(`${context} later block`, isDeepStrictEqual(later, { good: 1 }), `got ${valueText(later)}`)
      check(`${context} error count`, errors.length === 1, `got ${errors.length} events`)
    } catch (err) {
      if (!noteTrap(context, err)) fail(context, err)
    } finally {
      try { stream.destroy() } catch {}
      try { transport.destroy() } catch {}
    }
  }
}

async function testBlockShapeRollback () {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  trackedInstances.length = 0
  trackingInstances = true
  let writer
  try {
    writer = Json.createBlockFrameStream(sink, { flushInterval: 0 })
    await writer.write({ keep: 1 })
  } finally {
    trackingInstances = false
  }
  const core = trackedInstances[0]
  try {
    check('shape-rollback core captured', !!core, `trackedInstances.length=${trackedInstances.length}`)
    let rejected = 0
    let unexpected = 0
    for (let i = 0; i < 2000; i++) {
      try {
        await withTimeout(writer.write({ ['id' + i]: Symbol() }), READ_TIMEOUT_MS, `shape-rollback reject[${i}]`)
        unexpected++
      } catch (err) {
        if (err instanceof Error && err.name === 'Error' && err.message === 'Unknown type: symbol') {
          rejected++
        } else {
          unexpected++
          if (!noteTrap('shape-rollback reject', err)) fail('shape-rollback reject', `${err && err.name}: ${err && err.message}`)
        }
      }
    }
    check('shape-rollback rejected', rejected === 2000 && unexpected === 0,
      `rejected ${rejected}/2000 unexpected ${unexpected}`)
    await writer.write(5)
    await writer.flush()
    const root = core && core.shapeRoot
    const entries = root ? (root.m ? root.m.size : (root.n !== undefined ? 1 : 0)) : -1
    check('shape-rollback trie', entries >= 0 && entries <= 1, `shapeRoot children=${entries}`)
    const { values } = await readBlockWire(chunks, 2, 'shape-rollback-read')
    check('shape-rollback values', values.length === 2 &&
      isDeepStrictEqual(values[0], { keep: 1 }) && values[1] === 5,
      `got ${values.map(valueText).join(', ')}`)
  } catch (err) {
    if (!noteTrap('shape-rollback', err)) fail('shape-rollback', err)
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
    trackingInstances = false
    trackedInstances.length = 0
  }
}

async function testBigIntBoundaryStreams () {
  const values = [
    0n, 1n, -1n, 2n ** 31n, -(2n ** 31n), 2n ** 31n - 1n, -(2n ** 31n) - 1n,
    2n ** 53n, -(2n ** 53n), 2n ** 53n - 1n, -(2n ** 53n) - 1n,
    2n ** 63n - 1n, 2n ** 63n, -(2n ** 63n),
    2n ** 64n - 1n,
  ]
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
    for (const value of values) {
      await withTimeout(writer.write(value), READ_TIMEOUT_MS, 'bigint-stream write')
    }
    await withTimeout(writer.flush(), READ_TIMEOUT_MS, 'bigint-stream flush')
    check('bigint-stream one block', chunks.length === 1, `got ${chunks.length} chunks`)
    const { values: got, errors } = await readBlockWire(chunks, values.length, 'bigint-stream-read', true)
    check('bigint-stream count', got.length === values.length, `got ${got.length}/${values.length}`)
    let mismatches = 0
    for (let i = 0; i < values.length && i < got.length; i++) {
      if (got[i] !== values[i]) mismatches++
    }
    check('bigint-stream exact', mismatches === 0, `${mismatches} mismatches`)
    check('bigint-stream errors', errors.length === 0, `got ${errors.length} errors`)
  } catch (err) {
    if (!noteTrap('bigint-stream', err)) fail('bigint-stream', err)
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function settlePromise (promise, label) {
  try {
    return { state: 'fulfilled', value: await withTimeout(promise, READ_TIMEOUT_MS, label) }
  } catch (error) {
    const state = error instanceof Error && error.message.includes(`${label} timed out after`)
      ? 'timeout'
      : 'rejected'
    return { state, error }
  }
}

async function expectTrapOutcome (operation, label, message) {
  const outcome = await settlePromise(Promise.resolve().then(operation), label)
  check(`${label} rejects`,
    outcome.state === 'rejected' && isWasmTrap(outcome.error) &&
      outcome.error.message.includes(message),
    outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
  return outcome
}

function chunkSink (chunks) {
  return new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
}

async function verifyRecoveredChunks (chunks, expected, context) {
  const { values, errors } = await readBlockWire(chunks, expected.length, context, true)
  const ok = values.length === expected.length &&
    expected.every((value, i) => isDeepStrictEqual(values[i], value)) &&
    errors.length === 0
  check(`${context} values`, ok,
    `got ${values.map(valueText).join(', ')}; errors=${errors.map((e) => e.message).join(', ')}`)
}

// With `cut`, frames arrive in two pieces, so the stream has to buffer them.
async function trapFrameStream (trap, label, message, secondValue, options, cut = false) {
  const setup = new Json()
  let firstFrame
  let secondFrame
  try {
    firstFrame = setup.serialize({ drop: 1 })
    secondFrame = setup.serialize(secondValue)
  } finally {
    try { setup.destroy() } catch {}
  }
  // Hold the shared idle frame core on a partial frame so the processor under
  // test acquires a core created through Core.createInstance and is wrapped by
  // the installed export trap.
  const holderSer = new Json()
  const holder = new BaseFrameProcessor(holderSer)
  holder.processChunk(firstFrame.subarray(0, 1))
  const transport = new EventEmitter()
  transport.write = () => true
  transport.destroy = () => {}
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const serializer = new Json(options)
  const stream = Json.createFrameStream(serializer, transport)
  try {
    trap.arm()
    transport.emit('data', cut ? firstFrame.subarray(0, 1) : firstFrame)
    check(`${label} trap reported`,
      errors.length === 1 && isWasmTrap(errors[0]) && errors[0].message.includes(message),
      `got ${errors.length} errors: ${errors.map(valueText).join(', ')}`)
    if (cut) transport.emit('data', secondFrame.subarray(0, 1))
    transport.emit('data', cut ? secondFrame.subarray(1) : secondFrame)
    check(`${label} no reuse error`, errors.length === 1,
      `got ${errors.length} errors: ${errors.map(valueText).join(', ')}`)
    if (errors.length === 1) {
      const got = await withTimeout(stream.read(), READ_TIMEOUT_MS, `${label} read`)
      check(`${label} recovered`, isDeepStrictEqual(got, secondValue), valueText(got))
    }
  } finally {
    try { serializer.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function testCoreTrapRecovery (namespace) {
  const withDict = (suffix, fn) => {
    const ns = `${namespace}-${suffix}`
    return async (trap, label, message) => {
      try {
        await fn(trap, label, message, ns)
      } finally {
        Fs.rmSync(dictionaryDir(ns), { recursive: true, force: true })
      }
    }
  }
  const blockCase = (fn, flushInterval = 0) => async (trap, label, message) => {
    const chunks = []
    const sink = chunkSink(chunks)
    const writer = Json.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval })
    try {
      await fn(trap, label, message, writer, chunks)
    } finally {
      try { writer.destroy() } catch {}
      try { sink.destroy() } catch {}
    }
  }
  const cases = [
    {
      label: 'trap-serialize-encode',
      exportName: 'js_encode',
      message: 'serialize trap',
      async run (trap, label, message) {
        const serializer = new Json()
        try {
          trap.arm()
          await expectTrapOutcome(() => serializer.serialize({ drop: 1 }), label, message)
          const frame = serializer.serialize({ keep: 1, text: 'after trap' })
          const got = serializer.deserialize(frame)
          check(`${label} recovered`,
            !(frame instanceof Error) && isDeepStrictEqual(got, { keep: 1, text: 'after trap' }),
            `${valueText(frame)} -> ${valueText(got)}`)
        } finally {
          try { serializer.destroy() } catch {}
        }
      },
    },
    {
      label: 'trap-serialize-decode',
      exportName: 'js_decode',
      message: 'deserialize trap',
      async run (trap, label, message) {
        const setup = new Json()
        let frame
        try {
          frame = setup.serialize({ keep: 2, text: 'after decode trap' })
        } finally {
          try { setup.destroy() } catch {}
        }
        const serializer = new Json()
        try {
          trap.arm()
          await expectTrapOutcome(() => serializer.deserialize(frame), label, message)
          const got = serializer.deserialize(frame)
          check(`${label} recovered`,
            isDeepStrictEqual(got, { keep: 2, text: 'after decode trap' }), valueText(got))
        } finally {
          try { serializer.destroy() } catch {}
        }
      },
    },
    {
      label: 'trap-dict-encode',
      exportName: 'js_encode_with_dict',
      message: 'dict encode trap',
      run: withDict('dict-encode', async (trap, label, message, ns) => {
        const dict = new Json({ namespace: ns })
        try {
          const first = { a: 1, z: 2 }
          const firstFrame = dict.serializeWithDictionary(first)
          trap.arm()
          await expectTrapOutcome(
            () => dict.serializeWithDictionary({ alpha: 1, beta: { gamma: 2 }, text: 'dictionary trap' }),
            label, message)
          const frame = dict.serializeWithDictionary({ q: 3, w: 1 })
          const got = dict.deserializeWithDictionary(frame)
          check(`${label} recovered`, isDeepStrictEqual(got, { q: 3, w: 1 }), valueText(got))
          let firstGot
          try {
            firstGot = dict.deserializeWithDictionary(firstFrame)
          } catch (err) {
            firstGot = err
          }
          check(`${label} old frame preserved`, isDeepStrictEqual(firstGot, first), valueText(firstGot))
        } finally {
          try { dict.destroy() } catch {}
        }
      }),
    },
    {
      label: 'trap-dict-decode',
      exportName: 'js_decode_with_dict',
      message: 'dict decode trap',
      run: withDict('dict-decode', async (trap, label, message, ns) => {
        const value = { alpha: 1, beta: { gamma: 2 }, text: 'dictionary trap' }
        const setup = new Json({ namespace: ns })
        let frame
        try {
          frame = setup.serializeWithDictionary(value)
        } finally {
          try { setup.destroy() } catch {}
        }
        const dict = new Json({ namespace: ns })
        try {
          const first = { a: 1, z: 2 }
          const firstFrame = dict.serializeWithDictionary(first)
          trap.arm()
          await expectTrapOutcome(() => dict.deserializeWithDictionary(frame), label, message)
          const nextFrame = dict.serializeWithDictionary({ q: 3, w: 1 })
          const nextGot = dict.deserializeWithDictionary(nextFrame)
          check(`${label} new keys`, isDeepStrictEqual(nextGot, { q: 3, w: 1 }), valueText(nextGot))
          let firstGot
          try {
            firstGot = dict.deserializeWithDictionary(firstFrame)
          } catch (err) {
            firstGot = err
          }
          check(`${label} old frame preserved`, isDeepStrictEqual(firstGot, first), valueText(firstGot))
          const decoded = dict.deserializeWithDictionary(frame)
          check(`${label} recovered`, isDeepStrictEqual(decoded, value), valueText(decoded))
          const next = dict.deserializeWithDictionary(dict.serializeWithDictionary({ alpha: 3 }))
          check(`${label} next`, isDeepStrictEqual(next, { alpha: 3 }), valueText(next))
        } finally {
          try { dict.destroy() } catch {}
        }
      }),
    },
    {
      label: 'trap-dict-load',
      exportName: 'js_dict_load',
      message: 'dict load trap',
      run: withDict('dict-load', async (trap, label, message, ns) => {
        const setup = new Json({ namespace: ns })
        try {
          setup.serializeWithDictionary({ alpha: 1, beta: { gamma: 2 } })
        } finally {
          try { setup.destroy() } catch {}
        }
        const dict = new Json({ namespace: ns })
        try {
          trap.arm()
          await expectTrapOutcome(() => dict.serializeWithDictionary({ alpha: 2 }), label, message)
          const frame = dict.serializeWithDictionary({ alpha: 3 })
          const got = dict.deserializeWithDictionary(frame)
          check(`${label} recovered`, isDeepStrictEqual(got, { alpha: 3 }), valueText(got))
        } finally {
          try { dict.destroy() } catch {}
        }
      }),
    },
    {
      label: 'trap-dict-save',
      exportName: 'js_dict_save',
      message: 'dict save trap',
      run: withDict('dict-save', async (trap, label, message, ns) => {
        const dict = new Json({ namespace: ns })
        try {
          trap.arm()
          await expectTrapOutcome(
            () => dict.serializeWithDictionary({ alpha: 1, beta: { gamma: 2 } }),
            label, message)
          const frame = dict.serializeWithDictionary({ alpha: 2 })
          const got = dict.deserializeWithDictionary(frame)
          check(`${label} recovered`, isDeepStrictEqual(got, { alpha: 2 }), valueText(got))
        } finally {
          try { dict.destroy() } catch {}
        }
      }),
    },
    {
      label: 'trap-frame-header',
      exportName: 'js_frame_header',
      message: 'frame header trap',
      async run (trap, label, message) {
        const setup = new Json()
        let frame
        try {
          frame = setup.serialize({ keep: 5, text: 'header' })
        } finally {
          try { setup.destroy() } catch {}
        }
        const serializer = new Json()
        const processor = new BaseFrameProcessor(serializer)
        try {
          trap.arm()
          await expectTrapOutcome(() => processor.parseHeader(frame), label, message)
          const total = processor.parseHeader(frame)
          check(`${label} recovered`, total === frame.length, `${valueText(total)} vs ${frame.length}`)
        } finally {
          try { serializer.destroy() } catch {}
        }
      },
    },
    {
      label: 'trap-frame-feed',
      exportName: 'js_frame_reserve',
      message: 'frame feed trap',
      run: (trap, label, message) => trapFrameStream(trap, label, message, { keep: 6 }, undefined),
    },
    {
      label: 'trap-frame-next',
      exportName: 'js_frame_next',
      message: 'frame next trap',
      run: (trap, label, message) => trapFrameStream(trap, label, message, { keep: 7 }, undefined),
    },
    {
      label: 'trap-frame-next-raw',
      exportName: 'js_frame_next_raw',
      message: 'frame raw trap',
      run: (trap, label, message) => trapFrameStream(trap, label, message, { keep: 8 }, { options: { useRecords: false } }, true),
    },
    {
      label: 'trap-frame-whole-header',
      exportName: 'js_frame_header',
      message: 'whole frame header trap',
      run: (trap, label, message) => trapFrameStream(trap, label, message, { keep: 8 }, { options: { copyBuffers: false } }),
    },
    {
      label: 'trap-frame-whole-decode',
      exportName: 'js_decode',
      message: 'whole frame decode trap',
      run: (trap, label, message) => trapFrameStream(trap, label, message, { keep: 8 }, { options: { copyBuffers: false } }),
    },
    {
      label: 'trap-fallback-compress',
      exportName: 'compress_with_header',
      message: 'fallback compress trap',
      async run (trap, label, message) {
        const serializer = new Json({ options: { useRecords: false } })
        try {
          trap.arm()
          await expectTrapOutcome(() => serializer.serialize({ drop: 1 }), label, message)
          const frame = serializer.serialize({ keep: 9, text: 'fallback' })
          const got = serializer.deserialize(frame)
          check(`${label} recovered`,
            frame instanceof Uint8Array && isDeepStrictEqual(got, { keep: 9, text: 'fallback' }),
            `${valueText(frame)} -> ${valueText(got)}`)
        } finally {
          try { serializer.destroy() } catch {}
        }
      },
    },
    {
      label: 'trap-fallback-decompress',
      exportName: 'decompress_with_header',
      message: 'fallback decompress trap',
      async run (trap, label, message) {
        const serializer = new Json({ options: { useRecords: false } })
        try {
          const frame = serializer.serialize({ keep: 10, text: 'fallback' })
          trap.arm()
          await expectTrapOutcome(() => serializer.deserialize(frame), label, message)
          const got = serializer.deserialize(frame)
          check(`${label} recovered`,
            isDeepStrictEqual(got, { keep: 10, text: 'fallback' }), valueText(got))
        } finally {
          try { serializer.destroy() } catch {}
        }
      },
    },
    {
      label: 'trap-block-commit',
      exportName: 'js_seq_pack_many',
      message: 'commit trap',
      run: blockCase(async (trap, label, message, writer, chunks) => {
        await withTimeout(writer.write({ drop: 1 }), READ_TIMEOUT_MS, `${label} write`)
        trap.arm()
        await expectTrapOutcome(() => writer.flush(), label, message)
        await withTimeout(writer.write({ keep: 2 }), READ_TIMEOUT_MS, `${label} keep write`)
        await withTimeout(writer.flush(), READ_TIMEOUT_MS, `${label} keep flush`)
        await verifyRecoveredChunks(chunks, [{ keep: 2 }], label)
      }),
    },
    {
      label: 'trap-block-flush',
      exportName: 'js_seq_flush',
      message: 'flush trap',
      run: blockCase(async (trap, label, message, writer, chunks) => {
        await withTimeout(writer.write({ drop: 3 }), READ_TIMEOUT_MS, `${label} write`)
        trap.arm()
        await expectTrapOutcome(() => writer.flush(), label, message)
        await withTimeout(writer.write({ keep: 4 }), READ_TIMEOUT_MS, `${label} keep write`)
        await withTimeout(writer.flush(), READ_TIMEOUT_MS, `${label} keep flush`)
        await verifyRecoveredChunks(chunks, [{ keep: 4 }], label)
      }),
    },
    {
      label: 'trap-block-writeV',
      exportName: 'js_seq_pack_many',
      message: 'writeV trap',
      run: blockCase(async (trap, label, message, writer, chunks) => {
        trap.arm()
        await expectTrapOutcome(() => writer.writeV([{ drop: 5 }]), label, message)
        await withTimeout(writer.write({ keep: 6 }), READ_TIMEOUT_MS, `${label} keep write`)
        await withTimeout(writer.flush(), READ_TIMEOUT_MS, `${label} keep flush`)
        await verifyRecoveredChunks(chunks, [{ keep: 6 }], label)
      }),
    },
    {
      label: 'trap-nested-spare',
      exportName: 'js_seq_pack_many',
      message: 'spare trap',
      run: blockCase(async (trap, label, message, writer, chunks) => {
        let nested = null
        trap.arm()
        const outer = await settlePromise(writer.write({
          get x () {
            nested = writer.write('inner')
            nested.catch(() => {})
            return 5
          },
        }), `${label} outer`)
        check(`${label} outer fulfilled`, outer.state === 'fulfilled',
          outer.state === 'fulfilled' ? 'ok' : valueText(outer.error))
        const nestedOutcome = await settlePromise(nested, `${label} nested`)
        check(`${label} nested rejected`,
          nestedOutcome.state === 'rejected' && isWasmTrap(nestedOutcome.error) &&
            nestedOutcome.error.message.includes(message),
          nestedOutcome.state === 'rejected' ? valueText(nestedOutcome.error) : `state=${nestedOutcome.state}`)
        await withTimeout(writer.write({ after: 12 }), READ_TIMEOUT_MS, `${label} write after`)
        await withTimeout(writer.flush(), READ_TIMEOUT_MS, `${label} flush after`)
        await verifyRecoveredChunks(chunks, [{ x: 5 }, { after: 12 }], label)
      }),
    },
    {
      label: 'trap-timer-flush',
      exportName: 'js_seq_flush',
      message: 'timer trap',
      run: blockCase(async (trap, label, message, writer, chunks) => {
        trap.arm()
        await withTimeout(writer.write({ drop: 9 }), READ_TIMEOUT_MS, `${label} write`)
        await withTimeout(trap.whenFired(), READ_TIMEOUT_MS, `${label} fired`)
        await new Promise((resolve) => setImmediate(resolve))
        check(`${label} no chunk`, chunks.length === 0, `got ${chunks.length} chunks`)
        const outcome = await settlePromise(writer.write({ ignored: 10 }), `${label} consume`)
        check(`${label} reported once`,
          outcome.state === 'rejected' && isWasmTrap(outcome.error) &&
            outcome.error.message.includes(message),
          outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
        await withTimeout(writer.write({ keep: 11 }), READ_TIMEOUT_MS, `${label} keep write`)
        await withTimeout(writer.flush(), READ_TIMEOUT_MS, `${label} keep flush`)
        await verifyRecoveredChunks(chunks, [{ keep: 11 }], label)
      }, 10),
    },
  ]

  for (const row of cases) {
    const trap = installExportTrap(Core, row.exportName, row.message)
    try {
      await row.run(trap, row.label, row.message)
      check(`${row.label} trap fired`, trap.fired, `target ${row.exportName} did not run`)
      check(`${row.label} dead core reused`, trap.reuses === 0, `reused ${trap.reuses} time(s)`)
      check(`${row.label} dead core released`, trap.releasedDead === 0,
        `released ${trap.releasedDead} dead core(s)`)
    } catch (err) {
      if (!noteTrap(row.label, err)) fail(row.label, err)
    } finally {
      trap.restore()
    }
  }

  {
    const chunks = []
    const sink = chunkSink(chunks)
    const writer = Json.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
    const proto = Core.CoreInstance.prototype
    const savedEncode = proto.encodeValues
    try {
      proto.encodeValues = function () {
        this.reset()
        return { status: 1, over: false }
      }
      const outcome = await settlePromise(writer.writeV([{ drop: 7 }]), 'send writeV status')
      check('send writeV status rejects', outcome.state === 'rejected' && outcome.error instanceof Error &&
        outcome.error.message === 'Serialization failed',
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
      proto.encodeValues = savedEncode
      await withTimeout(writer.write({ keep: 8 }), READ_TIMEOUT_MS, 'send writeV status keep write')
      await withTimeout(writer.flush(), READ_TIMEOUT_MS, 'send writeV status keep flush')
      await verifyRecoveredChunks(chunks, [{ keep: 8 }], 'send-writeV-status-recovery')
    } catch (err) {
      if (!noteTrap('send-trap', err)) fail('send-trap', err)
    } finally {
      proto.encodeValues = savedEncode
      try { writer.destroy() } catch {}
      try { sink.destroy() } catch {}
    }
  }

  for (const mode of ['callback', 'throw']) {
    const chunks = []
    const sink = new EventEmitter()
    sink.destroy = () => {}
    let writes = 0
    sink.write = (chunk, callback) => {
      writes++
      chunks.push(Buffer.from(chunk))
      if (writes === 1) {
        if (mode === 'throw') throw new Error('timer transport failure')
        callback(new Error('timer transport failure'))
        return true
      }
      callback()
      return true
    }
    const writer = Json.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 10 })
    try {
      await withTimeout(writer.write({ timer: 1 }), READ_TIMEOUT_MS, 'timer transport write')
      await new Promise((resolve) => setTimeout(resolve, 30))
      const outcome = await settlePromise(writer.write({ after: 2 }), 'timer transport consume')
      check(`timer ${mode} transport swallowed`, outcome.state === 'fulfilled',
        outcome.state === 'fulfilled' ? 'ok' : valueText(outcome.error))
      await withTimeout(writer.flush(), READ_TIMEOUT_MS, `timer ${mode} flush`)
      await verifyRecoveredChunks(chunks, [{ timer: 1 }, { after: 2 }], `timer-${mode}-transport`)
    } catch (err) {
      if (!noteTrap(`timer-${mode}-transport`, err)) fail(`timer-${mode}-transport`, err)
    } finally {
      try { writer.destroy() } catch {}
    }
  }

  {
    const chunks = []
    const sink = new EventEmitter()
    sink.destroy = () => {}
    let writes = 0
    sink.write = (chunk, callback) => {
      writes++
      chunks.push(Buffer.from(chunk))
      if (writes === 1) callback(new Error('flush transport failure'))
      else callback()
      return true
    }
    const writer = Json.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
    try {
      await withTimeout(writer.write({ a: 1 }), READ_TIMEOUT_MS, 'flush transport write')
      const outcome = await settlePromise(writer.flush(), 'explicit flush transport')
      check('explicit flush transport rejects',
        outcome.state === 'rejected' && outcome.error instanceof Error &&
          outcome.error.message === 'flush transport failure',
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
      await withTimeout(writer.write({ a: 2 }), READ_TIMEOUT_MS, 'flush transport write after')
      await withTimeout(writer.flush(), READ_TIMEOUT_MS, 'flush transport flush after')
      await verifyRecoveredChunks(chunks, [{ a: 1 }, { a: 2 }], 'flush-transport-recovery')
    } catch (err) {
      if (!noteTrap('flush-transport', err)) fail('flush-transport', err)
    } finally {
      try { writer.destroy() } catch {}
    }
  }
}

async function runSections (sections) {
  for (const [label, fn] of sections) {
    try {
      await fn()
    } catch (err) {
      fail(label, `${err && err.name}: ${err && err.message}`)
    }
  }
}

async function testFloatArrays () {
  const label = 'float-arrays'
  const serializer = new Json({ namespace: `${label}-${process.pid}` })
  const roundtrip = (value, what) => {
    let got
    try {
      const frame = serializer.serialize(value)
      if (frame instanceof Error) throw frame
      got = serializer.deserialize(frame)
    } catch (err) {
      if (!noteTrap(`${label} ${what}`, err)) fail(`${label} ${what}`, `${err.name}: ${err.message}`)
      return
    }
    check(`${label} ${what}`, isDeepStrictEqual(got, value), `mismatch (${what})`)
  }
  try {
    const floats = Array.from({ length: 100000 }, (_, i) => Math.sin(i) * 1000)
    roundtrip(floats, 'all-float 100k')
    const intFirst = floats.slice()
    intFirst[0] = 0
    roundtrip(intFirst, 'int-first 100k')
    const run = (n) => Array.from({ length: n }, (_, i) => i + 0.5)
    for (const n of [15, 16, 17]) roundtrip(run(n), `float run ${n}`)
    roundtrip([1, 2, ...run(20), 3, 4], 'float run starting mid-array')
    roundtrip([0, ...run(17), 'x', ...run(16), 2, ...run(15), ...run(16), null], 'several float runs')
    roundtrip({ a: [1, ...run(16), 'tail'], b: { c: [2, 3, ...run(17), 4] } }, 'nested float runs')
    // -0 reads back as 0 (it encodes as the integer 0), so scalars are
    // compared with === plus Object.is for NaN.
    {
      const mixed = [1.5, 'a', 2.5, null, 3.5, -0, NaN, Infinity, -Infinity]
      let got
      try {
        const frame = serializer.serialize(mixed)
        if (frame instanceof Error) throw frame
        got = serializer.deserialize(frame)
      } catch (err) {
        if (!noteTrap(`${label} mixed scalars`, err)) fail(`${label} mixed scalars`, `${err.name}: ${err.message}`)
        got = undefined
      }
      check(`${label} mixed scalars`,
        Array.isArray(got) && got.length === mixed.length &&
          got.every((g, i) => Object.is(g, mixed[i]) || g === mixed[i]),
        `mismatch (${got && got.map(String).join(',')})`)
    }
    roundtrip(Array.from({ length: 1000 }, (_, i) => ({ x: i * 0.5 + 0.25, y: `v${i}` })), 'records with floats')
    roundtrip({ samples: floats.slice(0, 5000) }, 'float array field')

    const dict = new Json({ namespace: `${label}-dict-${process.pid}` })
    try {
      const values = intFirst.slice(0, 20000)
      const frame = dict.serializeWithDictionary(values)
      check(`${label} dictionary frame`, !(frame instanceof Error), frame && frame.message)
      const got = dict.deserializeWithDictionary(frame)
      check(`${label} dictionary roundtrip`, isDeepStrictEqual(got, values))
    } catch (err) {
      if (!noteTrap(`${label} dictionary roundtrip`, err)) fail(`${label} dictionary roundtrip`, `${err.name}: ${err.message}`)
    } finally {
      try { dict.destroy() } catch {}
    }

    {
      const makeTransport = () => {
        const transport = new EventEmitter()
        const chunks = []
        transport.write = (chunk, cb) => { chunks.push(Buffer.from(chunk)); if (cb) queueMicrotask(cb); return true }
        transport.end = () => {}
        transport.destroy = () => {}
        transport.on('error', () => {})
        return { transport, chunks }
      }
      const out = makeTransport()
      const writer = Json.createBlockFrameStream(out.transport, { blockSize: 64 << 20, flushInterval: 0 })
      const values = [floats.slice(0, 5000), intFirst.slice(0, 5000)]
      try {
        await writer.writeV(values)
        await writer.flush()
        const input = makeTransport()
        const reader = Json.createBlockFrameStream(input.transport, { blockSize: 64 << 20, flushInterval: 0 })
        try {
          const pending = reader.readV(values.length)
          for (const chunk of out.chunks) input.transport.emit('data', chunk)
          const got = await withTimeout(pending, READ_TIMEOUT_MS, `${label} block read`)
          check(`${label} block stream`, isDeepStrictEqual(got, values), 'block stream mismatch')
        } catch (err) {
          if (!noteTrap(`${label} block stream`, err)) fail(`${label} block stream`, `${err.name}: ${err.message}`)
        } finally {
          try { reader.destroy() } catch {}
        }
      } finally {
        try { writer.destroy() } catch {}
      }
    }

    const frame = serializer.serialize(floats.slice(0, 1000))
    if (frame instanceof Error) {
      fail(`${label} truncated frame`, `serialize failed: ${frame.message}`)
    } else {
      let truncatedResult
      try {
        truncatedResult = serializer.deserialize(frame.subarray(0, frame.length - 10))
      } catch (err) {
        truncatedResult = err
      }
      check(`${label} truncated frame`, truncatedResult instanceof Error && !isWasmTrap(truncatedResult),
        `got ${valueText(truncatedResult)}`)
    }
  } finally {
    try { serializer.destroy() } catch {}
  }
}

function testShapeCacheLimits () {
  const label = 'shape-cache-limits'
  const producer = new Json({ namespace: `${label}-producer-${process.pid}` })
  const target = new Json({ namespace: `${label}-target-${process.pid}` })
  try {
    const frames = []
    for (let k = 0; k < 5000; k++) {
      frames.push(producer.serialize({ [`a${k}`]: 1, [`b${k}`]: 2, [`c${k}`]: 3, [`d${k}`]: 4 }))
    }
    check(`${label} producer frames`, frames.every((f) => !(f instanceof Error)))
    let failures = 0
    for (let pass = 0; pass < 2; pass++) {
      for (let k = 0; k < frames.length; k++) {
        let got
        try {
          got = target.deserialize(frames[k])
        } catch (err) {
          if (!noteTrap(`${label} decode`, err)) failures++
          continue
        }
        if (got instanceof Error || isWasmTrap(got)) { failures++; continue }
        if ((k === 0 || k === 2499 || k === 4999) &&
          !isDeepStrictEqual(got, { [`a${k}`]: 1, [`b${k}`]: 2, [`c${k}`]: 3, [`d${k}`]: 4 })) failures++
      }
    }
    check(`${label} 5000 alternating key sets x2`, failures === 0, `${failures} failures`)

    const dict = new Json({ namespace: `${label}-dict-${process.pid}` })
    try {
      const records = Array.from({ length: 300 }, (_, k) => ({ [`only${k}a`]: k, [`only${k}b`]: `${k}` }))
      let dictFailures = 0
      for (const rec of records) {
        const frame = dict.serializeWithDictionary(rec)
        if (frame instanceof Error) { dictFailures++; continue }
        const got = dict.deserializeWithDictionary(frame)
        if (!isDeepStrictEqual(got, rec)) dictFailures++
      }
      check(`${label} dictionary unique keys 300`, dictFailures === 0, `${dictFailures} failures`)
    } catch (err) {
      if (!noteTrap(`${label} dictionary unique keys`, err)) fail(`${label} dictionary unique keys`, `${err.name}: ${err.message}`)
    } finally {
      try { dict.destroy() } catch {}
    }
  } finally {
    try { producer.destroy() } catch {}
    try { target.destroy() } catch {}
  }
}

async function main () {
  if (process.argv[2] === '--worker') {
    const namespace = process.argv[3]
    await runSections([
      ['memory-bound', testMemoryBound],
      ['block-lane-caps', testBlockLaneCaps],
      ['wide-key-memory-bound', testWideKeyMemoryBound],
      ['constructor-memory-bound', testConstructorMemoryBound],
      ['bigint-exactness-timing', testBigIntExactnessAndTiming],
      ['bigint-boundary-streams', testBigIntBoundaryStreams],
      ['corrupt-frames', testCorruptFrames],
      ['fast-loop-malformed-frames', testFastLoopMalformedFrames],
      ['fast-loop-malformed-block-streams', testFastLoopMalformedBlockStreams],
      ['dictionary', () => testDictionary(namespace)],
      ['core-trap-recovery', () => testCoreTrapRecovery(namespace)],
      ['corrupt-block-streams', testCorruptBlockStreams],
      ['corrupt-frame-stream', testCorruptFrameStream],
      ['frame-stream-resync', testFrameStreamResync],
      ['frame-stream-huge', testHugeAnnouncedFrameRecovery],
      ['frame-stream-cost', testFrameStreamCost],
      ['block-decode-errors', testBlockDecodeErrors],
      ['block-shape-rollback', testBlockShapeRollback],
      ['float-arrays', testFloatArrays],
      ['shape-cache-limits', testShapeCacheLimits],
    ])
    process.stdout.write(JSON.stringify({ checks, failures }) + '\n')
    return
  }

  const namespace = `robust-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const dir = dictionaryDir(namespace)
  try {
    const result = spawnSync(process.execPath, [__filename, '--worker', namespace], {
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: process.env,
    })
    if (result.error) {
      if (result.error.code === 'ETIMEDOUT') {
        fail('corrupt-worker', `timed out after ${CHILD_TIMEOUT_MS}ms`)
      } else {
        fail('corrupt-worker', result.error.message)
      }
    } else if (result.signal) {
      fail('corrupt-worker', `killed by ${result.signal}`)
    } else {
      const lines = (result.stdout || '').trim().split('\n')
      let payload
      try {
        payload = JSON.parse(lines[lines.length - 1])
      } catch (err) {
        fail('corrupt-worker', `invalid worker output: ${err.message}; stdout=${result.stdout} stderr=${result.stderr}`)
      }
      if (payload) {
        checks += payload.checks
        failures.push(...payload.failures)
      }
      if (result.status !== 0) {
        fail('corrupt-worker', `exited with code ${result.status}; stderr=${result.stderr}`)
      }
    }
  } finally {
    Fs.rmSync(dir, { recursive: true, force: true })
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
