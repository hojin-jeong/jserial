'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const net = require('node:net')
const path = require('node:path')
const EventEmitter = require('node:events')
const { Duplex, PassThrough } = require('node:stream')
const { isDeepStrictEqual } = require('node:util')

const Core = require('../lib/core')
const JsonSerializer = require('../lib/jserial')
const LZ4 = require('../lib/lz4')
const BaseFrameProcessor = require('../lib/stream')
const BrowserPlatform = require('../lib/platform/browser')
const { installExportTrap } = require('./core-helpers')
const { createDictionaryNamespace, cleanupDictionaryNamespace } = require('./dictionary-cleanup')

// Frames are decoded in the receive core, in the serializer's core or by msgpackr.
const FRAME_DECODERS = [{}, { copyBuffers: false }, { useRecords: false }]

const withTimeout = (promise, ms, label) => {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

const deterministicBytes = (len, seed) =>
  crypto.createHash('shake256', { outputLength: len }).update(`${seed}-${len}`).digest()
const field = (value, key) => value instanceof Map ? value.get(key) : value[key]

const asBuffer = (value) => Buffer.isBuffer(value)
  ? value
  : ArrayBuffer.isView(value)
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : Buffer.from(value)

const assertSameBytes = (actual, expected, label) => {
  const a = asBuffer(actual)
  const b = asBuffer(expected)
  assert.strictEqual(a.length, b.length, `${label}: length ${a.length} does not match expected ${b.length}`)
  if (!a.equals(b)) {
    let offset = 0
    while (offset < a.length && a[offset] === b[offset]) offset++
    assert.fail(`${label}: byte ${offset} differs (0x${a[offset].toString(16)} != 0x${b[offset].toString(16)})`)
  }
}

async function openTcpPair () {
  const srv = net.createServer()
  await new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', resolve)
  })
  const accepted = new Promise((resolve) => srv.once('connection', resolve))
  const client = net.connect({ port: srv.address().port, host: '127.0.0.1' })
  client.setNoDelay(true)
  client.on('error', () => {})
  const connected = new Promise((resolve, reject) => {
    client.once('connect', resolve)
    client.once('error', reject)
  })
  try {
    const server = await accepted
    server.on('error', () => {})
    await connected
    return { srv, client, server }
  } catch (err) {
    client.destroy()
    await new Promise((resolve) => srv.close(resolve))
    throw err
  }
}

async function closeTcpPair (pair) {
  pair.client.destroy()
  pair.server.destroy()
  await withTimeout(new Promise((resolve) => pair.srv.close(resolve)), 5000, 'TCP server close')
}

function collectSocketBytes (socket) {
  const chunks = []
  let length = 0
  socket.on('data', (chunk) => {
    chunks.push(Buffer.from(chunk))
    length += chunk.length
  })
  socket.pause()
  return {
    get length () { return length },
    bytes () { return Buffer.concat(chunks, length) }
  }
}

function waitForSocketEnd (socket, label, ms = 10000) {
  if (socket.readableEnded) return Promise.resolve()
  return withTimeout(new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off('end', onEnd)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onEnd = () => { cleanup(); resolve() }
    const onError = (err) => { cleanup(); reject(err) }
    const onClose = () => { cleanup(); reject(new Error(`${label}: socket closed before end`)) }
    socket.once('end', onEnd)
    socket.once('error', onError)
    socket.once('close', onClose)
  }), ms, label)
}

const assertWritePending = (socket, label) => {
  assert.ok(socket.writableLength > 0, `${label}: write is not pending (writableLength=${socket.writableLength})`)
}

async function testLz4Simd () {
  const a = LZ4.createInstance()
  const b = LZ4.createInstance()
  assert.strictEqual(a.Test(), true)
  assert.strictEqual(b.Test(), true)
  const ptr = a.Alloc(128)
  assert.ok(ptr > 0)
  a.Free(ptr, 128)
}

function testBaseFrameProcessor () {
  const ser = new JsonSerializer({ options: { copyBuffers: true } })
  const values = [
    null,
    { id: 1, text: '한글::🧪' },
    { data: deterministicBytes(1024, 'bfp-1k'), nested: [true, 42, -3.5] },
    { data: deterministicBytes(1048576, 'bfp-1m') }
  ]
  const frames = values.map((v) => ser.serialize(v))

  // parseHeader(buf, offset)
  const combined = Buffer.concat(frames)
  const procHdr = new BaseFrameProcessor(ser)
  assert.strictEqual(procHdr.parseHeader(combined.subarray(0, 1)), null)
  const f0Len = procHdr.parseHeader(combined, 0)
  assert.strictEqual(f0Len, frames[0].length)
  assert.strictEqual(procHdr.parseHeader(combined, f0Len), frames[1].length)

  // 1-byte chunks
  const p1 = new BaseFrameProcessor(ser)
  const out1 = []
  for (let i = 0; i < combined.length - frames[3].length; i++) {
    out1.push(...p1.processChunk(combined.subarray(i, i + 1)))
  }
  assert.deepStrictEqual(out1, values.slice(0, 3))

  // 7-byte chunks
  const p7 = new BaseFrameProcessor(ser)
  const out7 = []
  const smallCombined = Buffer.concat(frames.slice(0, 3))
  for (let i = 0; i < smallCombined.length; i += 7) {
    out7.push(...p7.processChunk(smallCombined.subarray(i, Math.min(i + 7, smallCombined.length))))
  }
  assert.deepStrictEqual(out7, values.slice(0, 3))

  // Header boundary split (bytes 1, 2, 3)
  const ph = new BaseFrameProcessor(ser)
  const outH = []
  outH.push(...ph.processChunk(smallCombined.subarray(0, 1)))
  outH.push(...ph.processChunk(smallCombined.subarray(1, 2)))
  outH.push(...ph.processChunk(smallCombined.subarray(2, 3)))
  outH.push(...ph.processChunk(smallCombined.subarray(3)))
  assert.deepStrictEqual(outH, values.slice(0, 3))

  // 1MB multi-chunk (16 x 64KB)
  const p1m = new BaseFrameProcessor(ser)
  const bigFrame = frames[3]
  const out1m = []
  for (let off = 0; off < bigFrame.length; off += 65536) {
    out1m.push(...p1m.processChunk(bigFrame.subarray(off, Math.min(off + 65536, bigFrame.length))))
  }
  assert.deepStrictEqual(out1m, [values[3]])

  // Oversized (>64MB) RangeError in single chunk and 1-byte chunks
  const bad = Buffer.from([1, 4, 1, 0x05, 0x00, 0x00, 0x00])
  assert.throws(() => new BaseFrameProcessor(ser).processChunk(bad), RangeError)
  const pBad1 = new BaseFrameProcessor(ser)
  assert.throws(() => {
    for (let i = 0; i < bad.length; i++) {
      pBad1.processChunk(bad.subarray(i, i + 1))
    }
  }, RangeError)

  ser.destroy()
}

function assertSameValue (actual, expected, label) {
  assert.strictEqual(actual.id, expected.id, label)
  if (expected.data) {
    assert.ok(Buffer.from(actual.data).equals(expected.data), `${label} binary mismatch`)
  } else {
    assert.strictEqual(actual.s, expected.s, label)
  }
}

function testFrameProcessorIdleCoreReuse () {
  const ser = new JsonSerializer()
  try {
    const frames = [
      ser.serialize({ a: 1, text: 'idle-a' }),
      ser.serialize({ b: 2, text: 'idle-b' })
    ]
    const savedReset = Core.CoreInstance.prototype.reset
    let resets = 0
    Core.CoreInstance.prototype.reset = function (...args) {
      resets++
      return savedReset.apply(this, args)
    }
    try {
      const proc = new BaseFrameProcessor(ser)
      assert.deepStrictEqual(proc.processChunk(frames[0]), [{ a: 1, text: 'idle-a' }])
      resets = 0
      assert.deepStrictEqual(proc.processChunk(frames[1]), [{ b: 2, text: 'idle-b' }])
      assert.strictEqual(resets, 0, 'receive core handed over without a reset')
      resets = 0
      assert.deepStrictEqual(new BaseFrameProcessor(ser).processChunk(frames[0]), [{ a: 1, text: 'idle-a' }])
      assert.strictEqual(resets, 0, 'idle receive core is shared across processors')
    } finally {
      Core.CoreInstance.prototype.reset = savedReset
    }
  } finally {
    ser.destroy()
  }
}

function testFrameProcessorErrorRecovery () {
  for (const options of FRAME_DECODERS) {
    const ser = new JsonSerializer({ options })
    try {
      const frame = ser.serialize({ ok: 'after-error' })
      const corrupt = Buffer.from([1, 1, 10, 1, 0xff])
      const proc = new BaseFrameProcessor(ser)
      assert.throws(() => proc.processChunk(corrupt), /Decompression failed/)
      assert.deepStrictEqual(proc.processChunk(frame), [{ ok: 'after-error' }])
      assert.throws(() => proc.processChunk(corrupt), /Decompression failed/)
      assert.deepStrictEqual(new BaseFrameProcessor(ser).processChunk(frame), [{ ok: 'after-error' }])
    } finally {
      ser.destroy()
    }
  }
}

function testFrameProcessorTrapRecovery () {
  const ser = new JsonSerializer()
  try {
    const first = ser.serialize({ drop: 1 })
    const second = ser.serialize({ keep: 2 })
    // Hold the shared idle core on a partial frame so the trapped path uses a
    // core created through Core.createInstance and wrapped by the trap.
    const holder = new BaseFrameProcessor(ser)
    assert.deepStrictEqual(holder.processChunk(first.subarray(0, 1)), [])
    const trap = installExportTrap(Core, 'js_frame_next', 'frame next trap')
    try {
      const proc = new BaseFrameProcessor(ser)
      trap.arm()
      assert.throws(() => proc.processChunk(first),
        (err) => err instanceof WebAssembly.RuntimeError && err.message.includes('frame next trap'))
      assert.strictEqual(trap.fired, true)
      assert.strictEqual(trap.reuses, 0)
      assert.strictEqual(trap.releasedDead, 0)
      assert.deepStrictEqual(proc.processChunk(second), [{ keep: 2 }])
      assert.strictEqual(trap.reuses, 0)
      assert.strictEqual(trap.releasedDead, 0)
    } finally {
      trap.restore()
    }
    holder.processChunk(first.subarray(1))
  } finally {
    ser.destroy()
  }
}

function testFrameProcessorInterleavedStreams () {
  const encoder = new JsonSerializer()
  const values = [
    { id: 1, data: deterministicBytes(150000, 'interleave-big') },
    { id: 2, s: 'other' }
  ]
  const frames = values.map((v) => encoder.serialize(v))
  const cut = frames[0].length >> 1
  const cut2 = cut + (frames[0].length >> 2)
  for (const options of FRAME_DECODERS) {
    const ser = new JsonSerializer({ options })
    try {
      const p1 = new BaseFrameProcessor(ser)
      const p2 = new BaseFrameProcessor(ser)
      assert.deepStrictEqual(p1.processChunk(frames[0].subarray(0, cut)), [])
      for (let i = 0; i < 2; i++) {
        const got = p2.processChunk(frames[1])
        assert.strictEqual(got.length, 1)
        assertSameValue(got[0], values[1], `interleave p2 #${i}`)
      }
      assert.deepStrictEqual(p1.processChunk(frames[0].subarray(cut, cut2)), [])
      const got2 = p2.processChunk(frames[1])
      assertSameValue(got2[0], values[1], 'interleave p2 #2')
      const got1 = p1.processChunk(frames[0].subarray(cut2))
      assert.strictEqual(got1.length, 1)
      assertSameValue(got1[0], values[0], 'interleave p1')
      for (let i = 0; i < 4; i++) {
        const a = p1.processChunk(frames[1])
        const b = p2.processChunk(frames[1])
        assertSameValue(a[0], values[1], `alternate p1 #${i}`)
        assertSameValue(b[0], values[1], `alternate p2 #${i}`)
      }
    } finally {
      ser.destroy()
    }
  }
  encoder.destroy()
}

function testPooledCoreMemoryLimit () {
  const ser = new JsonSerializer()
  const seen = []
  const savedFramePending = Core.CoreInstance.prototype.framePending
  Core.CoreInstance.prototype.framePending = function (...args) {
    seen.push(this)
    return savedFramePending.apply(this, args)
  }
  try {
    const big = ser.serialize({ data: Buffer.alloc(17 * 1024 * 1024, 0x5a) })
    const small = ser.serialize({ a: 1 })
    const proc = new BaseFrameProcessor(ser)
    const gotBig = proc.processChunk(big)
    assert.strictEqual(gotBig.length, 1)
    assert.strictEqual(gotBig[0].data.length, 17 * 1024 * 1024)
    assert.ok(seen[0].memory.buffer.byteLength > Core.MAX_POOLED_MEMORY,
      'big frame should grow the receive core past the pool limit')
    assert.deepStrictEqual(proc.processChunk(small), [{ a: 1 }])
    assert.notStrictEqual(seen[1], seen[0], 'oversized receive core must not be kept')
    assert.ok(seen[1].memory.buffer.byteLength <= Core.MAX_POOLED_MEMORY)
  } finally {
    Core.CoreInstance.prototype.framePending = savedFramePending
    ser.destroy()
  }
  const core = Core.createInstance()
  core.writeInput(new Uint8Array(17 * 1024 * 1024))
  assert.ok(core.memory.buffer.byteLength > Core.MAX_POOLED_MEMORY)
  Core.releaseInstance(core)
  const next = Core.createInstance()
  assert.notStrictEqual(next, core, 'releaseInstance drops oversized cores')
  assert.ok(next.memory.buffer.byteLength <= Core.MAX_POOLED_MEMORY)
}

function testFrameProcessorSplitAroundComplete () {
  const encoder = new JsonSerializer()
  const values = [
    { id: 1, s: 'first' },
    { id: 2, data: deterministicBytes(120000, 'split-2') },
    { id: 3, s: 'third' },
    { id: 4, data: deterministicBytes(70000, 'split-4') }
  ]
  const frames = values.map((v) => encoder.serialize(v))
  for (const options of FRAME_DECODERS) {
    const ser = new JsonSerializer({ options })
    try {
      const proc = new BaseFrameProcessor(ser)
      const out = []
      // Complete frame followed by a partial header
      out.push(...proc.processChunk(Buffer.concat([frames[0], frames[1].subarray(0, 2)])))
      assert.strictEqual(out.length, 1)
      assertSameValue(out[0], values[0], 'split first')
      // Continue the partial header
      assert.deepStrictEqual(proc.processChunk(frames[1].subarray(2, 10)), [])
      // Rest of frame 1 plus a complete frame 2
      out.push(...proc.processChunk(Buffer.concat([frames[1].subarray(10), frames[2]])))
      assert.strictEqual(out.length, 3)
      assertSameValue(out[1], values[1], 'split second')
      assertSameValue(out[2], values[2], 'split third')
      // Split frame 3 in the middle of its payload
      const half = frames[3].length >> 1
      assert.deepStrictEqual(proc.processChunk(frames[3].subarray(0, half)), [])
      const tail = proc.processChunk(frames[3].subarray(half))
      assert.strictEqual(tail.length, 1)
      assertSameValue(tail[0], values[3], 'split fourth')
    } finally {
      ser.destroy()
    }
  }
  encoder.destroy()
}

function testFrameProcessorReentrant () {
  class ReentrantExt {
    constructor (value) {
      this.value = value
    }
  }
  let proc = null
  let nested = null
  let nestedResult = null
  JsonSerializer.addExtension({
    Class: ReentrantExt,
    type: 77,
    write: (value) => value.value,
    read: (value) => {
      if (nested) {
        nestedResult = proc.processChunk(nested)
        nested.fill(0xaa)
        nested = null
      }
      return new ReentrantExt(value)
    }
  })
  const encoder = new JsonSerializer()
  const frames = [
    encoder.serialize(new ReentrantExt('a')),
    encoder.serialize({ tag: 'b' }),
    encoder.serialize({ tag: 'c' })
  ]
  for (const options of FRAME_DECODERS) {
    const ser = new JsonSerializer({ options })
    try {
      proc = new BaseFrameProcessor(ser)
      nested = new Uint8Array(frames[2])
      nestedResult = null
      const out = proc.processChunk(Buffer.concat([frames[0], frames[1]]))
      assert.deepStrictEqual(nestedResult, [], 'nested chunk is queued while decoding')
      assert.strictEqual(out.length, 3)
      assert.ok(out[0] instanceof ReentrantExt)
      assert.strictEqual(out[0].value, 'a')
      assert.deepStrictEqual(out[1], { tag: 'b' })
      assert.deepStrictEqual(out[2], { tag: 'c' })
    } finally {
      ser.destroy()
    }
  }
  encoder.destroy()
}

async function testNodeFrameStreamReuseListener () {
  const encoder = new JsonSerializer()
  const decoder = new JsonSerializer()
  try {
    const pt = new PassThrough({ highWaterMark: 1024 * 1024 })
    const fs = JsonSerializer.createFrameStream(encoder, pt)
    const chunks = []
    pt.on('data', (chunk) => {
      // Reuse the shared serializer synchronously before writeV returns.
      encoder.serialize({ overwrite: 9, text: 'y'.repeat(500) })
      chunks.push(Buffer.from(chunk))
    })
    const values = [
      { id: 1, data: deterministicBytes(80000, 'protect-1') },
      { id: 2, data: deterministicBytes(100000, 'protect-2') }
    ]
    await fs.writeV(values)
    const wire = Buffer.concat(chunks)
    const got = new BaseFrameProcessor(decoder).processChunk(wire)
    assert.strictEqual(got.length, 2)
    for (let i = 0; i < values.length; i++) assertSameValue(got[i], values[i], `writeV large[${i}]`)
    pt.destroy()
  } finally {
    encoder.destroy()
    decoder.destroy()
  }
}

async function testNodeFrameStream () {
  const ser = new JsonSerializer()

  // write/read, writeV/readV (pre-awaited, pre-buffered, partial buffered, readV(0))
  {
    const pt = new PassThrough({ highWaterMark: 1024 * 1024 })
    const fs = JsonSerializer.createFrameStream(ser, pt)
    assert.deepStrictEqual(await fs.readV(0), [])

    await fs.write({ hello: 'world' })
    assert.deepStrictEqual(await fs.read(), { hello: 'world' })

    const batch = Array.from({ length: 20 }, (_, i) => ({ i, v: 'msg-' + i }))
    const pWait = fs.readV(20)
    await fs.writeV(batch)
    assert.deepStrictEqual(await pWait, batch)

    await fs.writeV(batch)
    const partial = await fs.readV(5)
    assert.deepStrictEqual(partial, batch.slice(0, 5))
    assert.deepStrictEqual(await fs.readV(15), batch.slice(5))

    // Partial buffered + remaining waiter
    await fs.write({ part: 1 })
    const mixP = fs.readV(2)
    await fs.write({ part: 2 })
    assert.deepStrictEqual(await mixP, [{ part: 1 }, { part: 2 }])

    pt.destroy()
  }

  // Backpressure non-deadlock (highWaterMark: 256)
  {
    const pt = new PassThrough({ highWaterMark: 256 })
    const fs = JsonSerializer.createFrameStream(ser, pt)
    const msgs = Array.from({ length: 80 }, (_, i) => ({ i, data: 'x'.repeat(200) }))
    const readP = fs.readV(80)
    await withTimeout(fs.writeV(msgs), 5000, 'FrameStream writeV backpressure')
    assert.deepStrictEqual(await withTimeout(readP, 5000, 'FrameStream readV backpressure'), msgs)
    pt.destroy()
  }

  // Oversized (>64KB) mixed with small messages in writeV
  {
    const pt = new PassThrough({ highWaterMark: 1024 * 1024 })
    const fs = JsonSerializer.createFrameStream(ser, pt)
    const mixed = [
      { id: 1, s: 'small-before' },
      { id: 2, bin: deterministicBytes(80 * 1024, 'fs-big') },
      { id: 3, s: 'small-after' }
    ]
    const readP = fs.readV(3)
    await fs.writeV(mixed)
    const got = await readP
    assert.strictEqual(got.length, 3)
    assert.strictEqual(got[0].s, 'small-before')
    assert.ok(Buffer.from(got[1].bin).equals(mixed[1].bin))
    assert.strictEqual(got[2].s, 'small-after')
    pt.destroy()
  }

  // Stream end draining pending read() and readV(N)
  {
    const pt = new PassThrough()
    const fs = JsonSerializer.createFrameStream(ser, pt)
    const rSingle = fs.read()
    const rBatch = fs.readV(3)
    await fs.write({ only: 1 })
    pt.end()
    assert.deepStrictEqual(await withTimeout(rSingle, 2000, 'FrameStream end single'), { only: 1 })
    assert.deepStrictEqual(await withTimeout(rBatch, 2000, 'FrameStream end batch'), [null, null, null])
    pt.destroy()
  }

  // Binary payload integrity with default JsonSerializer() (no copyBuffers option)
  {
    const pt = new PassThrough({ highWaterMark: 1024 * 1024 })
    const fs = JsonSerializer.createFrameStream(ser, pt)
    const b1 = deterministicBytes(262144, 'fs-256k-1')
    const b2 = deterministicBytes(262144, 'fs-256k-2')
    const b3 = deterministicBytes(262144, 'fs-256k-3')
    await fs.writeV([{ id: 1, data: b1 }, { id: 2, data: b2 }, { id: 3, data: b3 }])
    const r1 = await fs.read()
    const r2 = await fs.read()
    const r3 = await fs.read()
    assert.ok(Buffer.from(r1.data).equals(b1), 'FrameStream r1 binary corrupted by subsequent reads')
    assert.ok(Buffer.from(r2.data).equals(b2), 'FrameStream r2 binary corrupted by subsequent reads')
    assert.ok(Buffer.from(r3.data).equals(b3), 'FrameStream r3 binary corrupted')
    pt.destroy()
  }

  // Explicit copyBuffers: false still respected
  {
    const serNoCopy = new JsonSerializer({ options: { copyBuffers: false } })
    const pt = new PassThrough({ highWaterMark: 1024 * 1024 })
    const fs = JsonSerializer.createFrameStream(serNoCopy, pt)
    const b1 = Buffer.alloc(262144, 0x41)
    const b2 = Buffer.alloc(262144, 0x42)
    await fs.write({ data: b1 })
    const r1 = await fs.read()
    await fs.write({ data: b2 })
    const r2 = await fs.read()
    assert.strictEqual(r1.data[0], 0x42, 'Explicit copyBuffers: false must preserve aliasing behavior')
    assert.strictEqual(r2.data[0], 0x42)
    pt.destroy()
    serNoCopy.destroy()
  }

  // A stream can keep written chunks: later calls must not change them.
  {
    const kept = []
    const sink = new EventEmitter()
    sink.write = (chunk, callback) => {
      kept.push(chunk)
      if (callback) setImmediate(callback)
      return true
    }
    const shared = new JsonSerializer()
    const fs = JsonSerializer.createFrameStream(shared, sink)
    const values = Array.from({ length: 6 }, (_, i) => ({ id: i, data: deterministicBytes(i < 3 ? 200 : 70000, `kept-${i}`) }))
    await Promise.all(values.map((value, i) => i % 2 ? fs.write(value) : fs.writeV([value])))
    shared.serializeView({ data: Buffer.alloc(70000, 0xee) })
    const reader = new JsonSerializer({ options: { copyBuffers: true } })
    values.forEach((value, i) => assert.ok(isDeepStrictEqual(reader.deserialize(kept[i]), value), `FrameStream write reused kept chunk ${i}`))
    reader.destroy()
    shared.destroy()
  }

  // A chunk can be a view of the memory that its own decode grows or replaces.
  for (const copyBuffers of [undefined, false, true]) {
    const both = new JsonSerializer({ options: copyBuffers === undefined ? {} : { copyBuffers } })
    const pt = new PassThrough({ highWaterMark: 4 * 1024 * 1024 })
    const fs = JsonSerializer.createFrameStream(both, pt)
    for (const size of [100, 70000, 2000000]) {
      const value = { data: Buffer.alloc(size, size & 255) }
      pt.write(both.serializeView(value))
      const got = await withTimeout(fs.read(), 5000, 'FrameStream own view')
      assert.ok(isDeepStrictEqual(got, value), `copyBuffers ${copyBuffers}: own view of ${size} bytes`)
    }
    pt.destroy()
    both.destroy()
  }

  // A chunk of several frames can be a binary that the same serializer decoded, so
  // decoding its first frame can overwrite or detach the others.
  for (const [options, usePacker] of [[{}, false], [{}, true], [{ copyBuffers: false }, false], [{ copyBuffers: false }, true]]) {
    for (const size of [300, 70000]) {
      for (const cut of [0, 3]) {
        const own = new JsonSerializer({ options })
        // Reading defaultPacker moves the serializer to msgpackr.
        const packer = usePacker ? own.defaultPacker : undefined
        const values = [{ data: Buffer.alloc(size, 1) }, { tag: 'x'.repeat(100) }, { data: Buffer.alloc(size, 2) }]
        const all = Buffer.concat(values.map((value) => ser.serialize(value)))
        const outer = ser.serialize(all.subarray(0, all.length - cut))
        for (const decode of [() => own.deserialize(outer), () => own.deserializeTo(packer, outer)]) {
          const pt = new PassThrough({ highWaterMark: 4 * 1024 * 1024 })
          const fs = JsonSerializer.createFrameStream(own, pt)
          const reads = fs.readV(values.length)
          pt.write(decode())
          if (cut) pt.write(all.subarray(all.length - cut))
          const got = await withTimeout(reads, 5000, 'FrameStream own chunk')
          assert.ok(isDeepStrictEqual(got, values), `${JSON.stringify(options)} packer ${usePacker}: own chunk with ${size} bytes, cut ${cut}`)
          pt.destroy()
        }
        own.destroy()
      }
    }
  }

  // Values of one chunk reach the caller together, so none may be lost to the next.
  for (const options of [{ copyBuffers: false }, { copyBuffers: true }, { copyBuffers: false, useRecords: true }]) {
    const writer = new JsonSerializer({ options })
    const values = [
      { data: Buffer.alloc(1000, 1) },
      { data: Buffer.alloc(1000, 2) },
      { list: new Array(50000).fill(1) },
      { data: Buffer.alloc(300000, 3) },
      { data: Buffer.alloc(1000, 4) }
    ]
    const frames = values.map((value) => writer.serialize(value))
    const all = Buffer.concat(frames)
    const last = all.length - frames[4].length
    for (const cuts of [[], [last], [last - 100], [frames[0].length + 1, last]]) {
      const pt = new PassThrough({ highWaterMark: 4 * 1024 * 1024 })
      const reader = new JsonSerializer({ options })
      const fs = JsonSerializer.createFrameStream(reader, pt)
      const reads = values.map((value, i) => fs.read().then((got) => assert.ok(
        isDeepStrictEqual(got, value), `${JSON.stringify(options)} cut at [${cuts}] lost value ${i}`)))
      let from = 0
      for (const to of [...cuts, all.length]) {
        pt.write(all.subarray(from, to))
        from = to
        await new Promise((resolve) => setImmediate(resolve))
      }
      await withTimeout(Promise.all(reads), 5000, 'FrameStream several frames per chunk')
      pt.destroy()
      reader.destroy()
    }
    writer.destroy()
  }

  ser.destroy()
}

async function testNodeBlockFrameStream () {
  // write/read, writeV/readV, readV(0), srcCap overflow grow
  {
    const pt = new PassThrough({ highWaterMark: 1024 * 1024 })
    const bfs = JsonSerializer.createBlockFrameStream(pt, { blockSize: 4096, flushInterval: 0 })
    assert.deepStrictEqual(await bfs.readV(0), [])

    await bfs.write({ a: 1 })
    await bfs.flush()
    assert.deepStrictEqual(await bfs.read(), { a: 1 })

    const bigBatch = Array.from({ length: 40 }, (_, i) => ({ id: i, text: 'z'.repeat(512) }))
    const readP = bfs.readV(40)
    await bfs.writeV(bigBatch)
    await bfs.flush()
    assert.deepStrictEqual(await readP, bigBatch)
    bfs.destroy()
    pt.destroy()
  }

  // flushInterval auto-flush without explicit flush()
  {
    const pt = new PassThrough()
    const bfs = JsonSerializer.createBlockFrameStream(pt, { blockSize: 64 * 1024, flushInterval: 15 })
    const p = bfs.readV(3)
    await bfs.write({ k: 1 })
    await bfs.write({ k: 2 })
    await bfs.write({ k: 3 })
    assert.deepStrictEqual(await withTimeout(p, 2000, 'BlockFrameStream flushInterval'), [{ k: 1 }, { k: 2 }, { k: 3 }])
    bfs.destroy()
    pt.destroy()
  }

  // 37-byte multi-chunk splitting across multiple blocks + malformed header skip
  {
    const wireChunks = []
    const sendPt = new PassThrough()
    sendPt.on('data', (c) => wireChunks.push(c))
    const sender = JsonSerializer.createBlockFrameStream(sendPt, { blockSize: 1024, flushInterval: 0 })
    const msgs = Array.from({ length: 30 }, (_, i) => ({ i, data: deterministicBytes(128, 'bfs-37-' + i) }))
    await sender.writeV(msgs.slice(0, 15))
    await sender.flush()
    await sender.writeV(msgs.slice(15))
    await sender.flush()
    const wire = Buffer.concat(wireChunks)
    sender.destroy()
    sendPt.destroy()

    const recvPt = new PassThrough()
    const recv = JsonSerializer.createBlockFrameStream(recvPt, { flushInterval: 0 })
    const badHdr = Buffer.alloc(8)
    badHdr.writeUInt32LE(100 * 1024 * 1024, 0)
    badHdr.writeUInt32LE(10, 4)
    const full = Buffer.concat([badHdr, wire])
    const rp = recv.readV(msgs.length)
    for (let off = 0; off < full.length; off += 37) {
      recvPt.write(full.subarray(off, Math.min(off + 37, full.length)))
    }
    const got = await rp
    assert.strictEqual(got.length, msgs.length)
    for (let i = 0; i < got.length; i++) {
      assert.strictEqual(got[i].i, msgs[i].i)
      assert.ok(Buffer.from(got[i].data).equals(msgs[i].data))
    }
    recv.destroy()
    recvPt.destroy()
  }

  // Stream end draining pending read() and readV(N)
  {
    const pt = new PassThrough()
    const bfs = JsonSerializer.createBlockFrameStream(pt, { flushInterval: 0 })
    const r1 = bfs.read()
    const r2 = bfs.readV(2)
    pt.end()
    assert.strictEqual(await withTimeout(r1, 2000, 'BlockFrameStream end read'), null)
    assert.deepStrictEqual(await withTimeout(r2, 2000, 'BlockFrameStream end readV'), [null, null])
    bfs.destroy()
    pt.destroy()
  }

  // 256KiB binary payload integrity across multiple blocks (default options, no copyBuffers)
  {
    const pt = new PassThrough({ highWaterMark: 1024 * 1024 })
    const bfs = JsonSerializer.createBlockFrameStream(pt, { blockSize: 64 * 1024, flushInterval: 0 })
    const payloads = [
      { id: 1, data: deterministicBytes(262144, 'bfs-256k-1') },
      { id: 2, data: deterministicBytes(262144, 'bfs-256k-2') },
      { id: 3, data: deterministicBytes(262144, 'bfs-256k-3') }
    ]
    const rp = bfs.readV(3)
    for (const p of payloads) {
      await bfs.write(p)
    }
    await bfs.flush()
    const got = await rp
    assert.strictEqual(got.length, 3)
    for (let i = 0; i < 3; i++) {
      assert.strictEqual(got[i].id, payloads[i].id)
      assert.ok(Buffer.from(got[i].data).equals(payloads[i].data), `BlockFrameStream 256KiB payload[${i}] corrupted`)
    }
    bfs.destroy()
    pt.destroy()
  }
}

async function testMsgpackrBlockStreamGetterFailure () {
  // First failure: the failed pack must not leave a record shape whose
  // definition never reached the stream.
  for (const packrOptions of [{ useRecords: true }, { useRecords: false }]) {
    const label = `msgpackr BlockFrameStream first failure ${JSON.stringify(packrOptions)}`
    const pt = new PassThrough({ highWaterMark: 1 << 20 })
    const errors = []
    pt.on('error', (err) => errors.push(err))
    const bfs = JsonSerializer.createBlockFrameStream(pt, { blockSize: 4096, flushInterval: 0, packrOptions })
    const failure = new Error(`first getter failure ${label}`)
    try {
      await assert.rejects(
        bfs.write({ id: 1, get field () { throw failure } }),
        (err) => err === failure,
        `${label}: write error`
      )
      await bfs.writeV([{ id: 2, field: 'two' }, { id: 3, field: 'three' }])
      await bfs.flush()
      const got = await withTimeout(bfs.readV(2), 3000, label)
      assert.deepStrictEqual(got, [{ id: 2, field: 'two' }, { id: 3, field: 'three' }], label)
      assert.deepStrictEqual(errors, [], label)
    } finally {
      bfs.destroy()
      pt.destroy()
    }
  }

  // Existing queued messages survive both write and writeV failures. A writeV
  // failure keeps the already packed prefix and drops the failed and later
  // elements; retries and later messages stay in order across blocks.
  {
    const label = 'msgpackr BlockFrameStream queued and partial writeV'
    const pt = new PassThrough({ highWaterMark: 1 << 20 })
    const errors = []
    pt.on('error', (err) => errors.push(err))
    const bfs = JsonSerializer.createBlockFrameStream(pt, {
      blockSize: 128,
      flushInterval: 0,
      packrOptions: { useRecords: true }
    })
    const writeFailure = new Error('queued write getter')
    const batchFailure = new Error('writeV getter')
    const queued = [
      { id: 1, field: 'one' },
      { id: 2, field: 'two' },
      { id: 5, field: 'five' },
      { id: 6, field: 'six' },
      { id: 7, other: 'seven' }
    ]
    const expected = [
      queued[0],
      queued[1],
      { id: 3, field: 'three' },
      { id: 3, field: 'retried' },
      queued[2],
      queued[3],
      queued[4]
    ]
    try {
      await bfs.write(queued[0])
      await bfs.write(queued[1])
      await assert.rejects(
        bfs.write({ id: 3, get extra () { throw writeFailure } }),
        (err) => err === writeFailure,
        `${label}: write error`
      )
      await assert.rejects(
        bfs.writeV([
          { id: 3, field: 'three' },
          { id: 4, get extra () { throw batchFailure } },
          { id: 99, field: 'not queued' }
        ]),
        (err) => err === batchFailure,
        `${label}: writeV error`
      )
      await bfs.write({ id: 3, field: 'retried' })
      await bfs.write(queued[2])
      await bfs.writeV(queued.slice(3))
      await bfs.flush()
      const got = await withTimeout(bfs.readV(expected.length), 3000, label)
      assert.deepStrictEqual(got, expected, label)
      assert.deepStrictEqual(errors, [], label)
    } finally {
      bfs.destroy()
      pt.destroy()
    }
  }

  // A failed writeV still schedules the flush timer for its successful prefix.
  {
    const label = 'msgpackr BlockFrameStream writeV failure flush timer'
    const pt = new PassThrough({ highWaterMark: 1 << 20 })
    const errors = []
    pt.on('error', (err) => errors.push(err))
    const bfs = JsonSerializer.createBlockFrameStream(pt, {
      blockSize: 64 * 1024,
      flushInterval: 15,
      packrOptions: { useRecords: true }
    })
    const failure = new Error('timer getter')
    try {
      const pending = bfs.read()
      await assert.rejects(
        bfs.writeV([{ id: 1, field: 'timer' }, { id: 2, get field () { throw failure } }]),
        (err) => err === failure,
        `${label}: writeV error`
      )
      assert.deepStrictEqual(await withTimeout(pending, 2000, label), { id: 1, field: 'timer' }, label)
      assert.deepStrictEqual(errors, [], label)
    } finally {
      bfs.destroy()
      pt.destroy()
    }
  }

  // Seeded shared records stay valid after a failed pack on both write and
  // writeV, including with separate sender and receiver streams.
  for (const mode of ['write', 'writeV']) {
    const label = `msgpackr BlockFrameStream seeded structures ${mode}`
    const seededStructures = [['id']]
    const seededOptions = () => ({ useRecords: true, maxSharedStructures: 3, structures: seededStructures })
    const chunks = []
    const sendPt = new PassThrough({ highWaterMark: 1 << 20 })
    sendPt.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    const sender = JsonSerializer.createBlockFrameStream(sendPt, {
      blockSize: 4096,
      flushInterval: 0,
      packrOptions: seededOptions()
    })
    const failure = new Error(`${label} getter`)
    const queued = { id: 1 }
    const prefix = { id: 3 }
    const later = { other: 2 }
    const retry = { id: 4, other: 5 }
    const expected = mode === 'writeV' ? [queued, prefix, later, retry] : [queued, later, retry]
    try {
      await sender.write(queued)
      const bad = { id: 4, get other () { throw failure } }
      await assert.rejects(
        mode === 'write' ? sender.write(bad) : sender.writeV([prefix, bad, { id: 99 }]),
        (err) => err === failure,
        `${label}: rejection`
      )
      await sender.write(later)
      await sender.write(retry)
      await sender.flush()
    } finally {
      sender.destroy()
      sendPt.destroy()
    }
    const recvPt = new PassThrough({ highWaterMark: 1 << 20 })
    const errors = []
    recvPt.on('error', (err) => errors.push(err))
    const receiver = JsonSerializer.createBlockFrameStream(recvPt, {
      blockSize: 4096,
      flushInterval: 0,
      packrOptions: seededOptions()
    })
    try {
      const pending = receiver.readV(expected.length)
      const wire = Buffer.concat(chunks)
      for (let offset = 0; offset < wire.length; offset += 37) {
        recvPt.write(wire.subarray(offset, Math.min(offset + 37, wire.length)))
      }
      assert.deepStrictEqual(await withTimeout(pending, 3000, label), expected, label)
      assert.deepStrictEqual(errors, [], label)
    } finally {
      receiver.destroy()
      recvPt.destroy()
    }
  }

  // Duplex peers sharing one seeded options object: sequential record state
  // stays private per stream, so the same nonshared shape round-trips in both
  // directions before and after a local getter failure, while the inbound
  // record definition and shared prefix remain usable.
  for (const method of ['write', 'writeV']) {
    const label = `msgpackr BlockFrameStream duplex seeded ${method}`
    const options = {
      blockSize: 4096,
      flushInterval: 0,
      packrOptions: { useRecords: true, structures: [['id']], maxSharedStructures: 1 }
    }
    let a
    let b
    const open = (getPeer) => {
      const stream = new Duplex({
        read () {},
        write (chunk, encoding, callback) {
          getPeer().stream.push(Buffer.from(chunk))
          callback()
        }
      })
      const errors = []
      stream.on('error', (err) => errors.push(err))
      const bfs = JsonSerializer.createBlockFrameStream(stream, options)
      return { stream, bfs, errors }
    }
    a = open(() => b)
    b = open(() => a)
    const send = async (from, to, value) => {
      await from.bfs.write(value)
      await from.bfs.flush()
      assert.deepStrictEqual(
        await withTimeout(to.bfs.read(), 3000, label),
        value,
        `${label}: ${JSON.stringify(value)}`
      )
    }
    try {
      await send(a, b, { other: 1 })
      await send(b, a, { other: 2 })

      const failure = new Error(`${label} getter`)
      const bad = { get id () { throw failure } }
      await assert.rejects(
        method === 'write' ? b.bfs.write(bad) : b.bfs.writeV([bad]),
        (err) => err === failure,
        `${label}: rejection`
      )

      await send(a, b, { other: 3 })
      await send(b, a, { other: 4 })
      await send(b, a, { id: 5 })
      await send(a, b, { id: 6 })
      assert.deepStrictEqual(a.errors, [], label)
      assert.deepStrictEqual(b.errors, [], label)
    } finally {
      a.bfs.destroy()
      b.bfs.destroy()
      a.stream.destroy()
      b.stream.destroy()
    }
  }

  // Independently seeded 40-row tables exercise two-byte shared id slot 32,
  // where the receiver needs high-byte reader metadata on its private copy.
  {
    const label = 'msgpackr BlockFrameStream independent shared slot 32'
    const makeOptions = () => ({
      blockSize: 4096,
      flushInterval: 0,
      packrOptions: {
        useRecords: true,
        maxSharedStructures: 40,
        structures: Array.from({ length: 40 }, (_, i) => [`k${i}`])
      }
    })
    let a
    let b
    const open = (getPeer) => {
      const stream = new Duplex({
        read () {},
        write (chunk, encoding, callback) {
          getPeer().stream.push(Buffer.from(chunk))
          callback()
        }
      })
      const errors = []
      stream.on('error', (err) => errors.push(err))
      const bfs = JsonSerializer.createBlockFrameStream(stream, makeOptions())
      return { stream, bfs, errors }
    }
    a = open(() => b)
    b = open(() => a)
    const send = async (from, to, value) => {
      await from.bfs.write(value)
      await from.bfs.flush()
      assert.deepStrictEqual(
        await withTimeout(to.bfs.read(), 3000, label),
        value,
        `${label}: ${JSON.stringify(value)}`
      )
    }
    try {
      const failure = new Error(`${label} getter`)
      await assert.rejects(
        a.bfs.write({ get k0 () { throw failure } }),
        (err) => err === failure,
        `${label}: rejection`
      )
      await send(a, b, { k32: 7 })
      await send(b, a, { k32: 8 })
      assert.deepStrictEqual(a.errors, [], label)
      assert.deepStrictEqual(b.errors, [], label)
    } finally {
      a.bfs.destroy()
      b.bfs.destroy()
      a.stream.destroy()
      b.stream.destroy()
    }
  }

  // A successful prefix that already fills a block is flushed despite the
  // rejection at the block boundary.
  {
    const label = 'msgpackr BlockFrameStream writeV failure block boundary'
    const pt = new PassThrough({ highWaterMark: 1 << 20 })
    const errors = []
    pt.on('error', (err) => errors.push(err))
    const bfs = JsonSerializer.createBlockFrameStream(pt, {
      blockSize: 64,
      flushInterval: 0,
      packrOptions: { useRecords: true }
    })
    const failure = new Error('boundary getter')
    const firstValue = { id: 1, field: 'b'.repeat(200) }
    const later = [{ id: 3, field: 'c'.repeat(200) }, { id: 4, field: 'd'.repeat(200) }]
    try {
      await assert.rejects(
        bfs.writeV([firstValue, { id: 2, get field () { throw failure } }]),
        (err) => err === failure,
        `${label}: writeV error`
      )
      assert.deepStrictEqual(await withTimeout(bfs.read(), 2000, `${label}: first block`), firstValue, label)
      await bfs.writeV(later)
      await bfs.flush()
      assert.deepStrictEqual(await withTimeout(bfs.readV(2), 2000, `${label}: later blocks`), later, label)
      assert.deepStrictEqual(errors, [], label)
    } finally {
      bfs.destroy()
      pt.destroy()
    }
  }
}

async function testTcpLoopbackSockets () {
  const ser = new JsonSerializer()

  // FrameStream over real TCP loopback socket
  {
    const serverReady = new Promise((resolve) => {
      const srv = net.createServer((sock) => resolve({ srv, sock }))
      srv.listen(0, '127.0.0.1', () => {
        const client = net.connect({ port: srv.address().port, host: '127.0.0.1' })
        client.setNoDelay(true)
        srv.clientSock = client
      })
    })
    const { srv, sock: serverSock } = await serverReady
    const clientSock = srv.clientSock

    const clientFs = JsonSerializer.createFrameStream(ser, clientSock)
    const serverFs = JsonSerializer.createFrameStream(ser, serverSock)

    const msgs = [
      { type: 'hello', text: '한글::🧪' },
      { type: 'bin', data: deterministicBytes(131072, 'tcp-fs-1') },
      { type: 'bin', data: deterministicBytes(131072, 'tcp-fs-2') }
    ]
    const readP = serverFs.readV(msgs.length)
    await clientFs.writeV(msgs)
    const got = await withTimeout(readP, 5000, 'TCP FrameStream readV')
    assert.strictEqual(got[0].text, msgs[0].text)
    assert.ok(Buffer.from(got[1].data).equals(msgs[1].data))
    assert.ok(Buffer.from(got[2].data).equals(msgs[2].data))

    clientSock.destroy()
    serverSock.destroy()
    await new Promise((r) => srv.close(r))
  }

  // BlockFrameStream over real TCP loopback socket
  {
    const serverReady = new Promise((resolve) => {
      const srv = net.createServer((sock) => resolve({ srv, sock }))
      srv.listen(0, '127.0.0.1', () => {
        const client = net.connect({ port: srv.address().port, host: '127.0.0.1' })
        client.setNoDelay(true)
        srv.clientSock = client
      })
    })
    const { srv, sock: serverSock } = await serverReady
    const clientSock = srv.clientSock

    const clientBfs = JsonSerializer.createBlockFrameStream(clientSock, { blockSize: 64 * 1024, flushInterval: 0 })
    const serverBfs = JsonSerializer.createBlockFrameStream(serverSock, { blockSize: 64 * 1024, flushInterval: 0 })

    const msgs = [
      { id: 1, data: deterministicBytes(65536, 'tcp-bfs-1') },
      { id: 2, data: deterministicBytes(262144, 'tcp-bfs-2') },
      { id: 3, ok: true }
    ]
    const readP = serverBfs.readV(msgs.length)
    await clientBfs.writeV(msgs)
    await clientBfs.flush()
    const got = await withTimeout(readP, 5000, 'TCP BlockFrameStream readV')
    assert.ok(Buffer.from(got[0].data).equals(msgs[0].data))
    assert.ok(Buffer.from(got[1].data).equals(msgs[1].data))
    assert.deepStrictEqual(got[2], msgs[2])

    clientBfs.destroy()
    serverBfs.destroy()
    clientSock.destroy()
    serverSock.destroy()
    await new Promise((r) => srv.close(r))
  }

  ser.destroy()
}

async function testTcpWritePackBufferBound () {
  const PACK_BUFFER_LIMIT = 4 * 1024 * 1024
  const ser = new JsonSerializer({ namespace: `tcp-pack-bound-${process.pid}` })
  const reader = new JsonSerializer()
  const pair = await openTcpPair()
  try {
    // Reading defaultPacker moves this serializer onto the msgpackr path.
    ser.defaultPacker
    const clientFs = JsonSerializer.createFrameStream(ser, pair.client)
    const serverFs = JsonSerializer.createFrameStream(reader, pair.server)
    let maxBuffer = 0
    const originalWrite = pair.client._write
    pair.client._write = function (chunk, encoding, callback) {
      if (chunk && chunk.buffer) maxBuffer = Math.max(maxBuffer, chunk.buffer.byteLength)
      return originalWrite.call(this, chunk, encoding, callback)
    }
    for (let i = 0; i < 16; i++) {
      const value = { i, text: `small-${i}` }
      const pending = serverFs.read()
      await withTimeout(clientFs.write(value), 5000, `tcp pack bound write ${i}`)
      const got = await withTimeout(pending, 5000, `tcp pack bound read ${i}`)
      assert.deepStrictEqual(got, value, `tcp pack bound value ${i}`)
    }
    assert.ok(maxBuffer > 0, 'no socket write buffer observed')
    assert.ok(maxBuffer <= PACK_BUFFER_LIMIT, `socket write buffer grew to ${maxBuffer} bytes`)
  } finally {
    await closeTcpPair(pair)
    ser.destroy()
    reader.destroy()
  }
}

async function testBrowserFrameStream () {
  const ser = new JsonSerializer()
  const { readable, writable } = new TransformStream()
  const bfs = new BrowserPlatform.FrameStream(ser, readable, writable)

  await bfs.write({ hello: 'browser' })
  assert.deepStrictEqual(await bfs.read(), { hello: 'browser' })

  // writeV crossing 64KB batch boundary + >64KB single item + binary integrity
  const b1 = deterministicBytes(40000, 'br-1')
  const b2 = deterministicBytes(40000, 'br-2')
  const b3 = deterministicBytes(80000, 'br-3')
  const batch = [
    { id: 1, data: b1 },
    { id: 2, data: b2 },
    { id: 3, data: b3 }
  ]
  await bfs.writeV(batch)
  const r1 = await bfs.read()
  const r2 = await bfs.read()
  const r3 = await bfs.read()
  assert.ok(Buffer.from(r1.data).equals(b1))
  assert.ok(Buffer.from(r2.data).equals(b2))
  assert.ok(Buffer.from(r3.data).equals(b3))

  const pendingRead = bfs.read()
  bfs.close()
  await writable.close()
  assert.strictEqual(await withTimeout(pendingRead, 2000, 'Browser FrameStream close drain'), null)
  ser.destroy()
}

function testBrowserNoBuffer () {
  const rootDir = path.resolve(__dirname, '..')
  const script = `
    'use strict'
    const assert = require('node:assert/strict')
    globalThis.Buffer = undefined
    const JsonSerializer = require(${JSON.stringify(path.join(rootDir, 'lib/jserial'))})
    const BrowserPlatform = require(${JSON.stringify(path.join(rootDir, 'lib/platform/browser'))})
    const { createDictionaryNamespace, cleanupDictionaryNamespace } = require(${JSON.stringify(path.join(rootDir, 'tests/dictionary-cleanup'))})

    ;(async () => {
      const namespace = createDictionaryNamespace('no-buf-ns')
      const ser = new JsonSerializer({ namespace, options: { copyBuffers: true } })
      const small = { msg: '한글::🧪', arr: [1, 2, 3], bin: new Uint8Array([10, 20, 30]) }
      const big = { id: 99, bin: new Uint8Array(100000).fill(0x5a) }

      const f1 = ser.serialize(small)
      assert.ok(f1 instanceof Uint8Array)
      assert.deepStrictEqual(ser.deserialize(f1), small)

      const view = ser.serializeView(big)
      assert.ok(view instanceof Uint8Array)
      assert.deepStrictEqual(ser.deserializeView(new Uint8Array(view)), big)

      // Exercise dictionary path (#_ensurePackBuf grow + saveStructures) without Buffer
      const d1 = ser.serializeWithDictionary(big)
      const d2 = ser.serializeWithDictionary(big)
      assert.deepStrictEqual(ser.deserializeWithDictionary(d2), big)
      assert.ok(d1 instanceof Uint8Array)

      // A decoded list of binaries survives being written back after a field
      // that grows the memory
      const views = new JsonSerializer()
      const list = [1, 2, 3].map((n) => new Uint8Array(100).fill(n))
      const field = new Uint8Array(3000000).fill(9)
      const decoded = views.deserialize(views.serialize(list))
      assert.deepStrictEqual(views.deserialize(views.serialize([field, decoded])), [field, list])
      views.destroy()

      // Exercise Browser FrameStream with TransformStream without Buffer
      const { readable, writable } = new TransformStream()
      const bfs = new BrowserPlatform.FrameStream(ser, readable, writable)
      await bfs.writeV([small, big])
      assert.deepStrictEqual(await bfs.read(), small)
      assert.deepStrictEqual(await bfs.read(), big)
      bfs.close()
      await writable.close()
      ser.destroy()
      cleanupDictionaryNamespace(namespace)
    })().catch((e) => { console.error(e); process.exit(1) })
  `
  execFileSync(process.execPath, ['-e', script], { stdio: 'inherit' })
}

async function testTcpHeldWriteStallReuse () {
  const heldSize = 24 << 20
  for (const options of [undefined, { useRecords: false }]) {
    const label = options ? JSON.stringify(options) : 'defaults'
    const ser = new JsonSerializer({ options, namespace: `tcp-held-${process.pid}` })
    const reference = new JsonSerializer({ options })
    const pair = await openTcpPair()
    try {
      // Receiver stalls (paused) while a held direct write is pending and the
      // same serializer is reused for another value of the same size. Once
      // the receiver resumes, every byte must still be the original frame.
      const received = collectSocketBytes(pair.server)
      const value = { id: 1, data: deterministicBytes(heldSize, `held-pending-${label}`) }
      const reuseValue = { id: 2, data: deterministicBytes(heldSize, `held-pending-reuse-${label}`) }
      const expected = asBuffer(reference.serialize(value))
      const writeP = JsonSerializer.createFrameStream(ser, pair.client).write(value)
      writeP.catch(() => {})
      assertWritePending(pair.client, `${label}: held write`)
      const reused = ser.serialize(reuseValue)
      assert.ok(!(reused instanceof Error), `${label}: serializer reuse failed (${reused})`)
      assertWritePending(pair.client, `${label}: held write after reuse`)
      pair.server.resume()
      await withTimeout(writeP, 15000, `${label}: held TCP write settles`)
      pair.client.end()
      await waitForSocketEnd(pair.server, `${label}: held TCP receiver end`)
      assertSameBytes(received.bytes(), expected, `${label}: held TCP frame bytes`)
    } finally {
      await closeTcpPair(pair)
      ser.destroy()
      reference.destroy()
    }
  }

  const ser = new JsonSerializer({ namespace: `tcp-held-${process.pid}` })
  try {
    // Destroying the socket while a write is pending settles it (see below)
    // and leaves the serializer usable.
    const p2 = await openTcpPair()
    try {
      const fs2 = JsonSerializer.createFrameStream(ser, p2.client)
      JsonSerializer.createFrameStream(ser, p2.server)
      p2.server.pause()
      const doomed = fs2.write({ data: deterministicBytes(33554432, 'held-doomed') })
      assertWritePending(p2.client, 'destroyed-socket write')
      p2.client.destroy()
      // The write must settle promptly: Node 26 reports the cancellation as an
      // error, while Node 20 completes the pending callback successfully when
      // the socket is destroyed. Either way the held lease is released.
      const settled = await withTimeout(
        doomed.then(() => 'resolved', (err) => err),
        10000,
        'destroyed-socket write settles'
      )
      assert.ok(settled === 'resolved' || settled instanceof Error, `unexpected write outcome: ${settled}`)
    } finally {
      await closeTcpPair(p2)
    }
    assert.deepStrictEqual(ser.deserialize(ser.serialize({ ok: true })), { ok: true })

    // The same reuse while a write is pending with map fallback options.
    const mapSer = new JsonSerializer({ options: { useRecords: false, mapsAsObjects: false }, namespace: `tcp-held-map-${process.pid}` })
    try {
      const p3 = await openTcpPair()
      try {
        const values = [
          new Map([['id', 1], ['data', deterministicBytes(heldSize, 'held-map-1')]]),
          new Map([['id', 2], ['data', deterministicBytes(300000, 'held-map-2')]])
        ]
        const clientFs = JsonSerializer.createFrameStream(mapSer, p3.client)
        const serverFs = JsonSerializer.createFrameStream(mapSer, p3.server)
        p3.server.pause()
        const writes = values.map((value) => clientFs.write(value))
        assertWritePending(p3.client, 'held map write')
        for (let i = 0; i < 3; i++) {
          const round = mapSer.deserialize(mapSer.serialize(new Map([['churn', i], ['data', deterministicBytes(4096, 'held-map-churn')]])))
          assert.ok(round instanceof Map)
          assert.strictEqual(round.get('churn'), i)
          assert.ok(Buffer.from(round.get('data')).equals(deterministicBytes(4096, 'held-map-churn')))
        }
        const readP = serverFs.readV(values.length)
        p3.server.resume()
        await withTimeout(Promise.all(writes), 15000, 'held map TCP writes settle')
        const got = await withTimeout(readP, 15000, 'held map TCP reads')
        assert.strictEqual(got.length, values.length)
        for (let i = 0; i < values.length; i++) {
          assert.ok(got[i] instanceof Map)
          assert.strictEqual(got[i].get('id'), values[i].get('id'))
          assert.ok(Buffer.from(got[i].get('data')).equals(values[i].get('data')), `held map TCP write ${i} bytes changed`)
        }
      } finally {
        await closeTcpPair(p3)
      }
    } finally {
      mapSer.destroy()
    }
  } finally {
    ser.destroy()
  }
}

async function testTcpDestroyBetweenPendingWrites () {
  const size = 24 << 20
  for (const options of [undefined, { useRecords: false }]) {
    const label = options ? JSON.stringify(options) : 'defaults'
    const ser = new JsonSerializer({ options, namespace: `tcp-destroy-${process.pid}` })
    const reference = new JsonSerializer({ options })
    const pairA = await openTcpPair()
    let pairB = null
    try {
      const receivedA = collectSocketBytes(pairA.server)
      const valueA = { id: 1, data: deterministicBytes(size, `destroy-a-${label}`) }
      const valueB = { id: 2, data: deterministicBytes(size, `destroy-b-${label}`) }
      const valueC = { id: 3, data: deterministicBytes(size, `destroy-c-${label}`) }
      const expectedA = asBuffer(reference.serialize(valueA))
      const expectedB = asBuffer(reference.serialize(valueB))

      const writeA = JsonSerializer.createFrameStream(ser, pairA.client).write(valueA)
      writeA.catch(() => {})
      assertWritePending(pairA.client, `${label}: first destroy write`)
      ser.destroy()

      pairB = await openTcpPair()
      const receivedB = collectSocketBytes(pairB.server)
      const writeB = JsonSerializer.createFrameStream(ser, pairB.client).write(valueB)
      writeB.catch(() => {})
      assertWritePending(pairB.client, `${label}: second destroy write`)

      pairA.server.resume()
      await withTimeout(writeA, 15000, `${label}: first destroy write settles`)
      pairA.client.end()
      await waitForSocketEnd(pairA.server, `${label}: first destroy receiver end`)
      assertSameBytes(receivedA.bytes(), expectedA, `${label}: first destroy frame bytes`)
      assertWritePending(pairB.client, `${label}: second destroy write after first completed`)

      const third = ser.serialize(valueC)
      assert.ok(!(third instanceof Error), `${label}: third serialize failed (${third})`)
      assertWritePending(pairB.client, `${label}: second destroy write after third serialize`)

      pairB.server.resume()
      await withTimeout(writeB, 15000, `${label}: second destroy write settles`)
      pairB.client.end()
      await waitForSocketEnd(pairB.server, `${label}: second destroy receiver end`)
      assertSameBytes(receivedB.bytes(), expectedB, `${label}: second destroy frame bytes`)
    } finally {
      await closeTcpPair(pairA)
      if (pairB) await closeTcpPair(pairB)
      ser.destroy()
      reference.destroy()
    }
  }
}

function testRecordsFallbackRewriteAndNested () {
  // mapsAsObjects:false keeps the serializer on the msgpackr fallback path;
  // nested calls during pack/unpack must still produce correct values.
  const ser = new JsonSerializer({ options: { useRecords: true, mapsAsObjects: false }, namespace: `records-fb-${process.pid}` })
  const plain = new JsonSerializer({ namespace: `records-plain-${process.pid}` })
  try {
    const rewriteCase = (binSize, fillerSize, seed) => {
      const bin = deterministicBytes(binSize, seed)
      const fresh = new JsonSerializer({ options: { useRecords: true, mapsAsObjects: false }, namespace: `records-rw-${seed}-${process.pid}` })
      try {
        const dec = fresh.deserialize(plain.serialize({ bin }))
        assert.ok(!(dec instanceof Error))
        const origBytes = Buffer.from(dec.bin)
        const filler = deterministicBytes(fillerSize, `${seed}-filler`)
        const enc = fresh.serialize({ bin: dec.bin, filler })
        assert.ok(!(enc instanceof Error), `rewrite serialize: ${enc && enc.message}`)
        const back = fresh.deserialize(enc)
        assert.ok(Buffer.from(back.bin).equals(origBytes), `decoded binary changed by rewrite (bin=${binSize}, filler=${fillerSize})`)
        assert.ok(Buffer.from(back.filler).equals(filler))
      } finally {
        fresh.destroy()
      }
    }
    rewriteCase(64, 0, 'rw-small')
    rewriteCase(200000, 500000, 'rw-large')

    const frameY = plain.serialize({ y: 42, bin: Buffer.from([9, 8, 7]) })
    const outer = {}
    Object.defineProperty(outer, 'inner', {
      enumerable: true,
      get () {
        const back = ser.deserialize(ser.serialize({ x: 1 }))
        return { back, decY: ser.deserialize(frameY) }
      }
    })
    const encOuter = ser.serialize(outer)
    assert.ok(!(encOuter instanceof Error), `getter serialize: ${encOuter && encOuter.message}`)
    assert.deepStrictEqual(ser.deserialize(encOuter), { inner: { back: { x: 1 }, decY: { y: 42, bin: Buffer.from([9, 8, 7]) } } })

    class Box {
      constructor (v) { this.v = v }
      toJSON () { return { wrapped: ser.serialize(this.v) } }
    }
    const encBox = ser.serialize(new Box({ n: 5 }))
    assert.ok(!(encBox instanceof Error), `toJSON serialize: ${encBox && encBox.message}`)
    const gotBox = ser.deserialize(encBox)
    const wrappedCopy = Buffer.from(gotBox.wrapped)
    const expectBytes = ser.serialize({ n: 5 })
    assert.ok(wrappedCopy.equals(Buffer.from(expectBytes)), 'toJSON nested serialize bytes differ')

    class Token { constructor (n) { this.n = n } }
    ser.addExtension({
      Class: Token,
      type: 199,
      write: (v) => ser.serialize(v.n),
      read: (data) => new Token(ser.deserialize(data))
    })
    const encTok = ser.serialize({ t: new Token({ deep: [1, 2, 3] }) })
    assert.ok(!(encTok instanceof Error), `extension serialize: ${encTok && encTok.message}`)
    const gotTok = ser.deserialize(encTok)
    assert.ok(gotTok.t instanceof Token)
    assert.deepStrictEqual(gotTok.t.n, { deep: [1, 2, 3] })
  } finally {
    ser.destroy()
    plain.destroy()
  }
}

async function testManyFramesPerChunk () {
  const optionSets = [
    { useRecords: true, mapsAsObjects: false },
    { useRecords: true, mapsAsObjects: false, copyBuffers: false },
    { useRecords: true, mapsAsObjects: false, copyBuffers: true }
  ]
  for (const options of optionSets) {
    const ser = new JsonSerializer({ options, namespace: `many-${process.pid}` })
    try {
      const values = [
        { i: 0, d: deterministicBytes(0, 'many-0') },
        { i: 1, d: deterministicBytes(10, 'many-1') },
        { i: 2, s: 'héllo' },
        { i: 3, d: deterministicBytes(70000, 'many-3') },
        { i: 4, n: 42 },
        { i: 5, d: deterministicBytes(3000, 'many-5') },
        { i: 6, arr: [1, 'a', null, true] },
        { i: 7, d: deterministicBytes(65536, 'many-7') }
      ]
      const chunk = Buffer.concat(values.map((v) => Buffer.from(ser.serialize(v))))
      const pt = new PassThrough()
      const fs = JsonSerializer.createFrameStream(ser, pt)
      const pending = fs.readV(values.length)
      pt.write(chunk)
      const got = await withTimeout(pending, 5000, `many frames per chunk (${Object.keys(options).join(',')})`)
      assert.strictEqual(got.length, values.length)
      for (let i = 0; i < values.length; i++) {
        assert.strictEqual(got[i].i, values[i].i)
        if (values[i].d) assert.ok(Buffer.from(got[i].d).equals(values[i].d), `frame ${i} binary changed`)
        if (values[i].s !== undefined) assert.strictEqual(got[i].s, values[i].s)
        if (values[i].arr) assert.deepStrictEqual(got[i].arr, values[i].arr)
      }
    } finally {
      ser.destroy()
    }
  }
}

function testMapFallbackNestedCalls () {
  const optionSets = [
    { useRecords: false, mapsAsObjects: false },
    { useRecords: false, mapsAsObjects: false, copyBuffers: false },
    { useRecords: false, mapsAsObjects: false, copyBuffers: true }
  ]
  for (const options of optionSets) {
    const ser = new JsonSerializer({ options, namespace: `map-fallback-${process.pid}` })
    try {
      // A getter decoding with the same serializer while encoding.
      const innerFrame = ser.serialize(new Map([['a', 1], ['bin', Buffer.from([7, 8, 9])]]))
      assert.ok(!(innerFrame instanceof Error), `map nested serialize: ${innerFrame && innerFrame.message}`)
      const outer = {}
      Object.defineProperty(outer, 'nested', {
        enumerable: true,
        get () {
          const value = ser.deserialize(innerFrame)
          assert.ok(!(value instanceof Error))
          return value
        }
      })
      const encoded = ser.serialize(outer)
      assert.ok(!(encoded instanceof Error), `map nested decode serialize: ${encoded && encoded.message}`)
      const decoded = ser.deserialize(encoded)
      assert.ok(decoded instanceof Map)
      const nested = decoded.get('nested')
      assert.ok(nested instanceof Map)
      assert.strictEqual(nested.get('a'), 1)
      assert.ok(Buffer.from(nested.get('bin')).equals(Buffer.from([7, 8, 9])))

      // A getter serializing with the same serializer while encoding.
      const outer2 = {}
      Object.defineProperty(outer2, 'wrapped', {
        enumerable: true,
        get () { return ser.serialize(new Map([['v', 9]])) }
      })
      const encoded2 = ser.serialize(outer2)
      assert.ok(!(encoded2 instanceof Error), `map nested serialize key: ${encoded2 && encoded2.message}`)
      const decoded2 = ser.deserialize(encoded2)
      assert.ok(decoded2 instanceof Map)
      const wrapped = ser.deserialize(decoded2.get('wrapped'))
      assert.ok(wrapped instanceof Map)
      assert.strictEqual(wrapped.get('v'), 9)

      // A decoded binary survives a rewrite with a larger filler.
      const writer = new JsonSerializer({ options: { ...options, copyBuffers: true }, namespace: `map-fallback-src-${process.pid}` })
      try {
        const bin = deterministicBytes(200000, 'map-fallback-bin')
        const filler = deterministicBytes(500000, 'map-fallback-filler')
        const source = writer.serialize(new Map([['bin', bin]]))
        assert.ok(!(source instanceof Error))
        const value = ser.deserialize(source)
        assert.ok(value instanceof Map)
        const kept = value.get('bin')
        const original = Buffer.from(kept)
        const rewritten = ser.serialize(new Map([['bin', kept], ['filler', filler]]))
        assert.ok(!(rewritten instanceof Error), `map rewrite serialize: ${rewritten && rewritten.message}`)
        if (options.copyBuffers === true) assert.ok(Buffer.from(kept).equals(original), 'copied map binary changed during rewrite')
        const back = ser.deserialize(rewritten)
        assert.ok(back instanceof Map)
        assert.ok(Buffer.from(back.get('bin')).equals(bin), 'map rewrite binary bytes changed')
        assert.ok(Buffer.from(back.get('filler')).equals(filler), 'map rewrite filler bytes changed')
        if (options.copyBuffers === true) {
          const churn = ser.deserialize(ser.serialize(new Map([['churn', deterministicBytes(300000, 'map-fallback-churn')]])))
          assert.ok(churn instanceof Map)
          assert.ok(Buffer.from(kept).equals(original), 'copied map binary changed after later decode')
        }
      } finally {
        writer.destroy()
      }
    } finally {
      ser.destroy()
    }
  }
}

function testCorruptStreamChunks () {
  const makeCorrupt = (frame) => {
    const bytes = Buffer.from(frame)
    bytes.fill(0xff, 2 + bytes[0] + bytes[1])
    return bytes
  }
  for (const options of [undefined, { useRecords: false, mapsAsObjects: false }]) {
    const ser = new JsonSerializer({ options, namespace: `corrupt-chunks-${process.pid}` })
    try {
      const frameA = Buffer.from(ser.serialize({ id: 'A', data: deterministicBytes(80, 'corrupt-a') }))
      const frameB = Buffer.from(ser.serialize({ id: 'B', data: deterministicBytes(80, 'corrupt-b') }))
      const frameC = Buffer.from(ser.serialize({ id: 'C', data: deterministicBytes(80, 'corrupt-c') }))
      const corrupt = makeCorrupt(frameB)
      const cut = Math.floor(frameB.length / 2)
      const idOf = (value) => field(value, 'id')
      const runCase = (name, chunks, expected) => {
        const proc = new BaseFrameProcessor(ser)
        assert.throws(() => proc.processChunk(chunks[0]), /Decompression failed/, `${name}: first chunk must fail`)
        const out = []
        for (let i = 1; i < chunks.length; i++) out.push(...proc.processChunk(chunks[i]))
        assert.deepStrictEqual(out.map(idOf), expected, `${name}: frames after the failed chunk`)
      }
      runCase('corrupt then a good chunk', [corrupt, frameB], ['B'])
      runCase('corrupt and a good frame in one chunk', [Buffer.concat([corrupt, frameB]), frameC], ['C'])
      runCase('a good frame, corrupt frame and another in one chunk', [Buffer.concat([frameA, corrupt, frameB]), frameC], ['C'])

      // A trailing partial frame from the failed chunk does not yield a value.
      const proc = new BaseFrameProcessor(ser)
      assert.throws(
        () => proc.processChunk(Buffer.concat([corrupt, frameB.subarray(0, cut)])),
        /Decompression failed/
      )
      assert.deepStrictEqual(proc.processChunk(frameB.subarray(cut)).map(idOf), [])
    } finally {
      ser.destroy()
    }
  }
}

async function testStreamDecodedBinariesSurviveReuse () {
  for (const options of [
    { useRecords: true },
    { useRecords: false, mapsAsObjects: false },
    { useRecords: false, mapsAsObjects: false, copyBuffers: false }
  ]) {
    const ser = new JsonSerializer({ options, namespace: `stream-reuse-${process.pid}` })
    try {
      const pt = new PassThrough({ highWaterMark: 4 * 1024 * 1024 })
      const fs = JsonSerializer.createFrameStream(ser, pt)
      const b1 = deterministicBytes(300000, 'stream-reuse-1')
      await fs.write({ data: b1 })
      const r1 = await fs.read()
      const first = field(r1, 'data')
      assert.ok(Buffer.from(first).equals(b1), `${JSON.stringify(options)} read binary changed`)
      const churn = ser.deserialize(ser.serialize({ data: deterministicBytes(300000, 'stream-reuse-churn') }))
      assert.ok(!(churn instanceof Error))
      assert.ok(Buffer.from(first).equals(b1), `${JSON.stringify(options)} read binary changed by a later call`)
      const b2 = deterministicBytes(300000, 'stream-reuse-2')
      await fs.write({ data: b2 })
      const r2 = await fs.read()
      assert.ok(Buffer.from(field(r2, 'data')).equals(b2), `${JSON.stringify(options)} second read binary changed`)
      pt.destroy()
    } finally {
      ser.destroy()
    }
  }
}

function testDictionaryFrameInsideDictionaryFrame () {
  const namespace = createDictionaryNamespace('dict-nested')
  const writer = new JsonSerializer({ namespace })
  const reader = new JsonSerializer({ namespace })
  try {
    const first = Buffer.from(writer.serializeWithDictionary({ payload: Buffer.from([1]) }))
    reader.deserializeWithDictionary(first)
    const pad = deterministicBytes(3000, 'dict-nested-pad').toString('hex')
    const inner = { z1: 1, q: 'inner', list: [{ m: 1, n: pad }, { m: 2, n: 'b' }] }
    const innerFrame = Buffer.from(writer.serializeWithDictionary(inner))
    const outer = Buffer.from(writer.serializeWithDictionary({ payload: innerFrame }))
    const payload = reader.deserializeWithDictionary(outer).payload
    assert.ok(Buffer.from(payload).equals(innerFrame), 'outer payload changed')
    assert.deepStrictEqual(reader.deserializeWithDictionary(payload), inner)
  } finally {
    writer.destroy()
    reader.destroy()
    cleanupDictionaryNamespace(namespace)
  }
}

function testForeignSerializerOwnsFrameBytes () {
  const writer = new JsonSerializer({ options: { useRecords: false } })
  try {
    const frame = (i) => Buffer.from(writer.serialize({ i, d: deterministicBytes(64, 'foreign-' + i) }))
    const check = (frames, label) => {
      const chunk = Buffer.concat(frames)
      const expected = frames.map((f) => Buffer.from(f))
      const processor = new BaseFrameProcessor({ deserializeView: (b) => b })
      const got = processor.processChunk(chunk)
      assert.strictEqual(got.length, frames.length, `${label} frame count`)
      chunk.fill(0)
      for (let i = 0; i < got.length; i++) {
        assert.ok(Buffer.isBuffer(got[i]), `${label} frame ${i} is not a Buffer`)
        assert.ok(got[i].equals(expected[i]), `${label} frame ${i} changed`)
      }
    }
    check([frame(1), frame(2), frame(3)], 'several frames')
    check([frame(4)], 'single frame')
  } finally {
    writer.destroy()
  }
}

async function testChunkInExtraCoreWhileWriting () {
  const ser = new JsonSerializer({ options: { useRecords: false, mapsAsObjects: true }, namespace: `extra-core-${process.pid}-${Date.now()}` })
  const plain = new JsonSerializer({ options: { useRecords: false } })
  const pair = await openTcpPair()
  let pending
  try {
    pair.server.pause()
    const fs = JsonSerializer.createFrameStream(ser, pair.client)
    pending = fs.write({ d: deterministicBytes(30 << 20, 'extra-core-write') }).catch(() => {})
    assertWritePending(pair.client, 'extra-core write')
    const frames = Array.from({ length: 12 }, (_, i) =>
      Buffer.from(plain.serialize({ i: i + 1, d: Buffer.alloc(3000, i + 1) })))
    const bundle = Buffer.concat(frames)
    const holder = ser.deserialize(Buffer.from(ser.serialize({ bundle })))
    const got = new BaseFrameProcessor(ser).processChunk(holder.bundle)
    assert.strictEqual(got.length, 12)
    for (let i = 0; i < got.length; i++) {
      assert.strictEqual(got[i].i, i + 1)
      assert.ok(Buffer.from(got[i].d).every((b) => b === i + 1), `bundle frame ${i} changed`)
    }
  } finally {
    await closeTcpPair(pair)
    if (pending) await withTimeout(pending, 10000, 'extra-core write settles')
    ser.destroy()
    plain.destroy()
  }
}

async function testHeldViewLimitAfterThrow () {
  const HELD_VIEW = Symbol.for('jserial.serializeViewHeld')
  for (const options of [undefined, { useRecords: false }]) {
    const serializer = new JsonSerializer({
      options,
      namespace: `held-count-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    })
    const held = []
    try {
      assert.strictEqual(typeof serializer[HELD_VIEW], 'function')
      for (let i = 0; i < 12; i++) {
        let threw = false
        let outcome
        try {
          outcome = serializer[HELD_VIEW]({ get bad () { throw new Error('held boom') } }, serializer.serializeView)
        } catch {
          threw = true
        }
        assert.ok(i < 4 ? threw : outcome === null, `throwing serialization ${i}`)
        const view = serializer[HELD_VIEW]({ i }, serializer.serializeView)
        if (view) held.push(view)
      }
      assert.strictEqual(held.length, 4, 'at most four held views survive throwing serializations')
    } finally {
      for (const view of held) view.release()
      serializer.destroy()
    }
  }
}

// With an explicit copyBuffers a stream decodes with the packer of its serializer,
// which can hold the record table, and still hands out values that stay intact.
async function testExplicitCopyUsesSerializerPacker () {
  for (const copyBuffers of [true, false]) {
    for (const prepare of ['shared records', 'defaultPacker before', 'defaultPacker after']) {
      const label = `${prepare}, copyBuffers ${copyBuffers}`
      const options = prepare === 'shared records' ? { useRecords: true, maxSharedStructures: 32, copyBuffers } : { copyBuffers }
      const ser = new JsonSerializer({ options, namespace: `own-packer-${process.pid}` })
      try {
        const values = () => [{}, { id: 7 }, { id: 8, big: 2n ** 60n }, ...[1, 2, 3].map((i) => ({ id: i, data: deterministicBytes(200, 'own-packer-' + i) }))]
        const expected = values()
        if (prepare === 'defaultPacker before') {
          ser.defaultPacker.int64AsType = 'string'
          expected[2].big = String(2n ** 60n)
        }
        const pt = new PassThrough()
        const errors = []
        pt.on('error', (err) => errors.push(err.message))
        const fs = JsonSerializer.createFrameStream(ser, pt)
        if (prepare === 'defaultPacker after') assert.ok(ser.defaultPacker)
        const single = []
        for (const value of values()) {
          await fs.write(value)
          single.push(await withTimeout(fs.read(), 5000, label))
        }
        const batch = fs.readV(expected.length)
        await fs.writeV(values())
        const joined = await withTimeout(batch, 5000, label)
        ser.deserialize(ser.serialize({ data: deterministicBytes(2000, 'own-packer-churn') }))
        assert.deepStrictEqual(errors, [], label)
        assert.deepStrictEqual(single, expected, `${label}: one frame per chunk`)
        assert.deepStrictEqual(joined, expected, `${label}: several frames per chunk`)
        const corrupt = Buffer.from(ser.serialize({ data: deterministicBytes(4096, 'own-packer-corrupt') }))
        corrupt[10] ^= 0xff
        assert.throws(() => new BaseFrameProcessor(ser).processChunk(corrupt), /Decompression failed/)
        assert.strictEqual(ser.defaultPacker.copyBuffers, copyBuffers, `${label}: copyBuffers of the packer changed`)
        pt.destroy()
      } finally {
        ser.destroy()
      }
    }
  }
}

// deserializeView() of a subclass can select msgpackr itself and can use the
// methods of the Buffer that Node streams deliver.
async function testOverriddenViewInspectsFrame () {
  class Reader extends JsonSerializer {
    deserializeView (bytes) {
      if (bytes.readUIntBE(2, bytes[0]) > 4096) throw new Error('too large')
      this.defaultPacker.int64AsType = 'string'
      return super.deserializeView(bytes)
    }
  }
  const values = () => [1, 2, 3].map((i) => ({ id: 2n ** 60n + BigInt(i), data: deterministicBytes(100, 'inspect-' + i) }))
  const expected = values().map((value) => ({ ...value, id: String(value.id) }))
  const plain = new JsonSerializer()
  const frames = values().map((value) => Buffer.from(plain.serialize(value)))
  try {
    for (const copyBuffers of [true, false]) {
      const read = async (label, feed) => {
        const ser = new Reader({ options: { copyBuffers } })
        const pt = new PassThrough()
        const errors = []
        pt.on('error', (err) => errors.push(err.message))
        try {
          const got = JsonSerializer.createFrameStream(ser, pt).readV(3)
          feed(pt)
          assert.deepStrictEqual([await withTimeout(got, 5000, label), errors], [expected, []], `${label}, copyBuffers ${copyBuffers}`)
          assert.strictEqual(ser.defaultPacker.copyBuffers, copyBuffers, `${label}: copyBuffers of the packer changed`)
        } finally {
          pt.destroy()
          ser.destroy()
        }
      }
      await read('one chunk', (pt) => pt.write(Buffer.concat(frames)))
      await read('one chunk per frame', (pt) => frames.forEach((frame) => pt.write(frame)))
      await read('split frames', (pt) => {
        const all = Buffer.concat(frames)
        for (let i = 0; i < all.length; i += 9) pt.write(all.subarray(i, i + 9))
      })
    }
  } finally {
    plain.destroy()
  }
}

// Another copy of the package in this process, as when a dependency brings its own.
function loadAnotherCopy () {
  const file = require.resolve('../lib/jserial')
  const cached = Object.entries(require.cache).filter(([key]) => key.startsWith(path.dirname(file) + path.sep))
  for (const [key] of cached) delete require.cache[key]
  try {
    return require(file)
  } finally {
    for (const [key, module] of cached) require.cache[key] = module
  }
}

// Extensions can decode embedded frames themselves. The library calls them several
// times per value and per chunk, so one result must survive the next one.
async function testExtensionsDecodingFrames () {
  const { Packr, Unpackr } = Core.loadMsgPackr()
  let decode
  class Part { constructor (bytes) { this.bytes = bytes } }
  const AnotherCopy = loadAnotherCopy()
  assert.notStrictEqual(AnotherCopy, JsonSerializer)
  // Copies in one process share extensions; registering on both is harmless.
  for (const Copy of [JsonSerializer, AnotherCopy]) {
    Copy.addExtension({ Class: Part, type: 198, write: (part) => part.bytes, read: (frame) => new Part(decode(frame)) })
  }
  const values = () => [1, 2].map((id) => ({ id, parts: [3, 40000].map((size) => new Part(deterministicBytes(size, `part-${id}-${size}`))) }))
  const expected = values()
  // Not deepStrictEqual: printing the difference of these binaries takes gigabytes.
  const check = (got, want, label) => assert.ok(isDeepStrictEqual(got, want), label)
  const inner = new JsonSerializer()
  const foreign = new AnotherCopy()
  const foreignRecords = new AnotherCopy({ options: { useRecords: true } })
  const frozen = Object.freeze(new Unpackr({ useRecords: false }))
  const decoders = {
    'the same serializer': (ser) => (frame) => ser.deserialize(frame),
    'another serializer': () => (frame) => inner.deserialize(frame),
    'another copy of the package': () => (frame) => foreign.deserialize(frame),
    'another copy with msgpackr': () => (frame) => foreignRecords.deserialize(frame),
    'a frozen Unpackr': (ser) => (frame) => ser.deserializeTo(frozen, frame)
  }
  // Every part holds a frame of its bytes.
  const sent = () => values().map(({ id, parts }) => ({ id, parts: parts.map((part) => new Part(inner.serialize(part.bytes))) }))
  const namespace = createDictionaryNamespace('ext-frames')
  try {
    for (const options of [{}, { copyBuffers: false }, { useRecords: true }, { useRecords: false, copyBuffers: false }]) {
      for (const [name, make] of Object.entries(decoders)) {
        const label = `${name}, ${JSON.stringify(options)}`
        const ser = new JsonSerializer({ options, namespace })
        decode = make(ser)
        try {
          for (const [i, value] of sent().entries()) check(ser.deserialize(ser.serialize(value)), expected[i], `deserialize: ${label}`)
          const dictionary = ser.serializeWithDictionary(sent()[0])
          check(ser.deserializeWithDictionary(dictionary), expected[0], `deserializeWithDictionary: ${label}`)
          const packr = new Packr({ useRecords: false })
          check(ser.deserializeTo(packr, ser.serializeTo(packr, sent()[0])), expected[0], `deserializeTo: ${label}`)
          const streams = {
            FrameStream: (pt) => JsonSerializer.createFrameStream(ser, pt),
            'FrameStream of another copy': (pt) => AnotherCopy.createFrameStream(ser, pt),
            BlockFrameStream: (pt) => JsonSerializer.createBlockFrameStream(pt),
            'BlockFrameStream with msgpackr': (pt) => JsonSerializer.createBlockFrameStream(pt, { packrOptions: { useRecords: true } })
          }
          for (const [stream, create] of Object.entries(streams)) {
            const pt = new PassThrough({ highWaterMark: 1 << 20 })
            const fs = create(pt)
            const got = fs.readV(2)
            await fs.writeV(sent())
            if (fs.flush) await fs.flush()
            check(await withTimeout(got, 5000, `${stream}: ${label}`), expected, `${stream}: ${label}`)
            fs.destroy?.()
            pt.destroy()
          }
        } finally {
          ser.destroy()
        }
      }
    }
  } finally {
    for (const ser of [inner, foreign, foreignRecords]) ser.destroy()
    cleanupDictionaryNamespace(namespace)
  }
}

// Getters and extensions can serialize while msgpackr packs the value around them,
// also with another copy of the package. Both share the pack target of msgpackr.
function testSerializingWhileMsgpackrPacks () {
  const { unpack } = Core.loadMsgPackr()
  const AnotherCopy = loadAnotherCopy()
  let inner
  class Allocated { constructor (value) { this.value = value } }
  class Packed { constructor (value) { this.value = value } }
  JsonSerializer.addExtension({
    Class: Allocated,
    type: 196,
    pack ({ value }, allocateForWrite) {
      const frame = inner.serialize(value)
      if (value === 'fail') throw new Error('extension failed')
      const { target, position } = allocateForWrite(6 + frame.length)
      target[position] = 0xc9
      target.writeUInt32BE(frame.length, position + 1)
      target[position + 5] = 196
      target.set(frame, position + 6)
    },
    unpack: (frame) => new Allocated(inner.deserialize(frame))
  })
  JsonSerializer.addExtension({
    Class: Packed,
    type: 197,
    write ({ value }) { return this.pack({ before: 1, get frame () { return inner.serialize(value) }, after: 2 }) },
    read (bytes) {
      const { before, frame, after } = unpack(bytes)
      assert.deepStrictEqual([before, after], [1, 2])
      return new Packed(inner.deserialize(frame))
    }
  })
  for (const options of [{}, { useRecords: true }, { useRecords: false }]) {
    for (const [name, Inner] of [['the same copy', JsonSerializer], ['another copy', AnotherCopy]]) {
      for (const innerOptions of [{}, { useRecords: true }]) {
        const label = `${JSON.stringify(options)}, ${JSON.stringify(innerOptions)} of ${name}`
        const ser = new JsonSerializer({ options })
        inner = new Inner({ options: innerOptions })
        try {
          for (const size of [3, 3, 40000, 3]) {
            const text = 'x'.repeat(size)
            const got = ser.deserialize(ser.serialize({ before: 1, get frame () { return inner.serialize(text) }, after: 2 }))
            assert.deepStrictEqual({ ...got, frame: inner.deserialize(Buffer.from(got.frame)) }, { before: 1, frame: text, after: 2 }, `getter: ${label}`)
            for (const Class of [Allocated, Packed]) {
              const value = [new Class(text), 'between', new Class([text, 1])]
              assert.deepStrictEqual(ser.deserialize(ser.serialize(value)), value, `${Class.name}: ${label}`)
              // The value itself, so msgpackr starts with the extension.
              assert.deepStrictEqual(ser.deserialize(ser.serialize(value[0])), value[0], `${Class.name} alone: ${label}`)
            }
            assert.throws(() => ser.serialize([new Allocated('fail')]), /extension failed/, label)
          }
        } finally {
          ser.destroy()
          inner.destroy()
        }
      }
    }
  }
}

// deserializeView() can decode with any serializer and any Unpackr. A stream must
// keep the values apart without changing the settings of an Unpackr it was not given.
async function testOverriddenViewDecodesElsewhere () {
  const { Unpackr } = Core.loadMsgPackr()
  const options = { useRecords: false, int64AsType: 'string' }
  const copying = new Unpackr({ ...options, copyBuffers: true })
  const viewing = new Unpackr(options)
  const settings = () => [copying, viewing].map((unpackr) => Object.entries(unpackr))
  const before = settings()
  const other = new JsonSerializer({ options })
  const decoders = {
    'copying Unpackr': (ser, frame) => ser.deserializeTo(copying, frame),
    'Unpackr that returns views': (ser, frame) => ser.deserializeTo(viewing, frame),
    'frozen copying Unpackr': (ser, frame) => ser.deserializeTo(Object.freeze(new Unpackr({ ...options, copyBuffers: true })), frame),
    'frozen Unpackr that returns views': (ser, frame) => ser.deserializeTo(Object.freeze(new Unpackr(options)), frame),
    'another serializer': (ser, frame) => other.deserialize(frame)
  }
  const values = () => [1, 2, 3].map((i) => ({ id: 2n ** 60n + BigInt(i), data: deterministicBytes(100, 'elsewhere-' + i) }))
  const expected = values().map((value) => ({ ...value, id: String(value.id) }))
  const plain = new JsonSerializer()
  const frames = values().map((value) => Buffer.from(plain.serialize(value)))
  try {
    for (const streamOptions of [{}, { copyBuffers: true }, { copyBuffers: false }]) {
      for (const [name, decode] of Object.entries(decoders)) {
        const ser = new JsonSerializer({ options: streamOptions })
        class Reader extends JsonSerializer {
          deserializeView (frame) { return decode(this, frame) }
        }
        const readers = { wrapper: { deserializeView: (frame) => decode(ser, frame) } }
        if (streamOptions.copyBuffers !== undefined) readers.subclass = new Reader({ options: streamOptions })
        for (const [kind, reader] of Object.entries(readers)) {
          const label = `${kind}, ${name}, ${JSON.stringify(streamOptions)}`
          assert.deepStrictEqual(new BaseFrameProcessor(reader).processChunk(Buffer.concat(frames)), expected, `one chunk: ${label}`)
          const processor = new BaseFrameProcessor(reader)
          const got = frames.flatMap((frame) => processor.processChunk(frame))
          assert.deepStrictEqual(got, expected, `one chunk per frame: ${label}`)
        }
      }
    }
    assert.deepStrictEqual(settings(), before, 'settings of the Unpackr changed')
  } finally {
    plain.destroy()
    other.destroy()
  }
}

// A stream must not go around the serializeView() and deserializeView() it was given.
async function testStreamsUseOverriddenViews () {
  class Envelope extends JsonSerializer {
    serialize (value) { return super.serialize({ msg: value }) }
    serializeView (value) { return super.serializeView({ msg: value }) }
    deserialize (bytes) { return super.deserialize(bytes).msg }
    deserializeView (bytes) { return super.deserializeView(bytes).msg }
  }
  const patched = (options) => {
    const ser = new JsonSerializer(options)
    const { serializeView, deserializeView } = ser
    ser.serializeView = (value) => serializeView.call(ser, { msg: value })
    ser.deserializeView = (bytes) => deserializeView.call(ser, bytes).msg
    return ser
  }
  const sent = [1, 2, 3, 4].map((i) => ({ i, data: deterministicBytes(100, 'envelope-' + i) }))
  const wrapped = sent.map((msg) => ({ msg }))
  for (const [label, make] of [['subclass', (options) => new Envelope(options)], ['instance', patched]]) {
    const writer = make({})
    const plain = new JsonSerializer()
    const pair = await openTcpPair()
    try {
      const out = JsonSerializer.createFrameStream(writer, pair.client)
      const got = JsonSerializer.createFrameStream(plain, pair.server).readV(4)
      await out.write(sent[0])
      await out.writeV([sent[1]])
      await out.writeV(sent.slice(2))
      assert.deepStrictEqual(await withTimeout(got, 5000, label), wrapped, `${label}: TCP writes`)
    } finally {
      await closeTcpPair(pair)
      writer.destroy()
      plain.destroy()
    }
    for (const copyBuffers of [true, false]) {
      const reader = make({ options: { copyBuffers } })
      try {
        const frames = wrapped.map((value) => Buffer.from(JsonSerializer.prototype.serialize.call(reader, value)))
        assert.deepStrictEqual(reader.deserializeView(frames[0]), sent[0], `${label}: deserializeView`)
        const got = new BaseFrameProcessor(reader).processChunk(Buffer.concat(frames))
        assert.deepStrictEqual(got, sent, `${label}: several frames per chunk, copyBuffers ${copyBuffers}`)
        assert.deepStrictEqual(new BaseFrameProcessor(reader).processChunk(frames[3]), [sent[3]], `${label}: one frame per chunk`)
      } finally {
        reader.destroy()
      }
    }
  }
}

function testCorruptThenGoodFallback () {
  const ser = new JsonSerializer({ options: { useRecords: true, mapsAsObjects: false }, namespace: `corrupt-fb-${process.pid}` })
  try {
    const good = { ok: 'after-corrupt', data: deterministicBytes(4096, 'cg') }
    const frame = ser.serialize(good)
    const corrupt = Buffer.from(frame)
    corrupt[10] ^= 0xff
    const proc = new BaseFrameProcessor(ser)
    assert.throws(() => proc.processChunk(corrupt), /Decompression failed/)
    assert.deepStrictEqual(proc.processChunk(frame), [good])
  } finally {
    ser.destroy()
  }
}

async function main () {
  // A promise that never settles ends the process early, without an error.
  process.exitCode = 1
  await testLz4Simd()
  await testTcpWritePackBufferBound()
  testBaseFrameProcessor()
  testFrameProcessorIdleCoreReuse()
  testFrameProcessorErrorRecovery()
  testFrameProcessorTrapRecovery()
  testFrameProcessorInterleavedStreams()
  testPooledCoreMemoryLimit()
  testFrameProcessorSplitAroundComplete()
  testFrameProcessorReentrant()
  await testNodeFrameStream()
  await testNodeFrameStreamReuseListener()
  await testNodeBlockFrameStream()
  await testMsgpackrBlockStreamGetterFailure()
  await testTcpLoopbackSockets()
  await testTcpHeldWriteStallReuse()
  await testTcpDestroyBetweenPendingWrites()
  testRecordsFallbackRewriteAndNested()
  testMapFallbackNestedCalls()
  await testManyFramesPerChunk()
  testCorruptThenGoodFallback()
  testCorruptStreamChunks()
  await testStreamDecodedBinariesSurviveReuse()
  testDictionaryFrameInsideDictionaryFrame()
  testForeignSerializerOwnsFrameBytes()
  await testChunkInExtraCoreWhileWriting()
  await testHeldViewLimitAfterThrow()
  await testExplicitCopyUsesSerializerPacker()
  await testStreamsUseOverriddenViews()
  await testOverriddenViewInspectsFrame()
  await testExtensionsDecodingFrames()
  testSerializingWhileMsgpackrPacks()
  await testOverriddenViewDecodesElsewhere()
  await testBrowserFrameStream()
  testBrowserNoBuffer()
  console.log('STREAM TESTS: ALL PASSED')
  process.exitCode = 0
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
