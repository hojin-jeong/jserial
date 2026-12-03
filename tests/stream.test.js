'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const net = require('node:net')
const path = require('node:path')
const { PassThrough } = require('node:stream')

const JsonSerializer = require('../lib/jserial')
const LZ4 = require('../lib/lz4')
const BaseFrameProcessor = require('../lib/stream')
const BrowserPlatform = require('../lib/platform/browser')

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

async function main () {
  await testLz4Simd()
  testBaseFrameProcessor()
  await testNodeFrameStream()
  await testNodeBlockFrameStream()
  await testTcpLoopbackSockets()
  await testBrowserFrameStream()
  testBrowserNoBuffer()
  console.log('STREAM TESTS: ALL PASSED')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
