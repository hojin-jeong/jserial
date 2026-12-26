'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const net = require('node:net')
const path = require('node:path')
const EventEmitter = require('node:events')
const { PassThrough } = require('node:stream')
const { isDeepStrictEqual } = require('node:util')

const Core = require('../lib/core')
const JsonSerializer = require('../lib/jserial')
const LZ4 = require('../lib/lz4')
const BaseFrameProcessor = require('../lib/stream')
const BrowserPlatform = require('../lib/platform/browser')
const { installExportTrap } = require('./core-helpers')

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

    ;(async () => {
      const ser = new JsonSerializer({ namespace: 'no-buf-ns', options: { copyBuffers: true } })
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
    })().catch((e) => { console.error(e); process.exit(1) })
  `
  execFileSync(process.execPath, ['-e', script], { stdio: 'inherit' })
}

async function testTcpHeldWriteStallReuse () {
  const ser = new JsonSerializer({ namespace: `tcp-held-${process.pid}` })
  const connectPair = async () => {
    const srv = net.createServer()
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const serverSockP = new Promise((resolve) => srv.once('connection', resolve))
    const clientSock = net.connect({ port: srv.address().port, host: '127.0.0.1' })
    clientSock.setNoDelay(true)
    const serverSock = await serverSockP
    await new Promise((resolve) => clientSock.once('connect', resolve))
    return { srv, clientSock, serverSock }
  }
  try {
    // Receiver stalls (paused) while writes are started without awaiting and
    // the same serializer is reused for other values. Once the receiver
    // resumes, every frame must still carry its original bytes.
    const { srv, clientSock, serverSock } = await connectPair()
    const values = [
      { id: 1, data: deterministicBytes(70000, 'held-1') },
      { id: 2, data: deterministicBytes(200000, 'held-2') },
      { id: 3, data: deterministicBytes(1048576, 'held-3') },
      { id: 4, data: deterministicBytes(1048576, 'held-4') }
    ]
    const clientFs = JsonSerializer.createFrameStream(ser, clientSock)
    const serverFs = JsonSerializer.createFrameStream(ser, serverSock)
    serverSock.pause()
    const writes = []
    for (const v of values) {
      writes.push(clientFs.write(v))
      for (let i = 0; i < 3; i++) {
        const round = ser.deserialize(ser.serialize({ churn: i, data: deterministicBytes(4096, 'held-churn') }))
        assert.strictEqual(round.churn, i)
      }
    }
    const readP = serverFs.readV(values.length)
    serverSock.resume()
    await withTimeout(Promise.all(writes), 10000, 'held TCP writes settle')
    const got = await withTimeout(readP, 10000, 'held TCP reads')
    assert.strictEqual(got.length, values.length)
    for (let i = 0; i < values.length; i++) {
      assert.strictEqual(got[i].id, values[i].id)
      assert.ok(Buffer.from(got[i].data).equals(values[i].data), `held TCP write ${i} bytes changed`)
    }
    clientSock.destroy()
    serverSock.destroy()
    await new Promise((r) => srv.close(r))

    // Destroying the socket while a write is pending settles it (see below)
    // and leaves the serializer usable.
    const p2 = await connectPair()
    const fs2 = JsonSerializer.createFrameStream(ser, p2.clientSock)
    JsonSerializer.createFrameStream(ser, p2.serverSock)
    p2.serverSock.pause()
    const doomed = fs2.write({ data: deterministicBytes(33554432, 'held-doomed') })
    p2.clientSock.destroy()
    // The write must settle promptly: Node 26 reports the cancellation as an
    // error, while Node 20 completes the pending callback successfully when
    // the socket is destroyed. Either way the held lease is released.
    const settled = await withTimeout(
      doomed.then(() => 'resolved', (err) => err),
      10000,
      'destroyed-socket write settles'
    )
    assert.ok(settled === 'resolved' || settled instanceof Error, `unexpected write outcome: ${settled}`)
    p2.serverSock.destroy()
    await new Promise((r) => p2.srv.close(r))
    assert.deepStrictEqual(ser.deserialize(ser.serialize({ ok: true })), { ok: true })
  } finally {
    ser.destroy()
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
  await testTcpLoopbackSockets()
  await testTcpHeldWriteStallReuse()
  testRecordsFallbackRewriteAndNested()
  await testManyFramesPerChunk()
  testCorruptThenGoodFallback()
  await testBrowserFrameStream()
  testBrowserNoBuffer()
  console.log('STREAM TESTS: ALL PASSED')
  process.exitCode = 0
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
