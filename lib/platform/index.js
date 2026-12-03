const Fs = require('fs')
const Os = require('os')
const Path = require('path')
const { attempt } = require('../utils/common')

const BaseFrameProcessor = require('../stream')
const LZ4 = require('../lz4')

let _cachedTmpDir = null

const getCacheStoragePath = (...optionalPaths) => {
    if (!_cachedTmpDir) {
        const cacheStorageList = [
            '/dev/shm',
            '/run/shm',
            Os.tmpdir()
        ]
        for (const dir of cacheStorageList) {
            if (Fs.existsSync(dir)) {
                _cachedTmpDir = dir
                break
            }
        }
        if (!_cachedTmpDir) _cachedTmpDir = Os.tmpdir()
    }

    const targetDir = Path.join(_cachedTmpDir, 'jserial', ...optionalPaths.filter(p => !!p).map(String))
    const dirPath = Path.dirname(targetDir)

    if (!Fs.existsSync(dirPath)) {
        attempt(() => Fs.mkdirSync(dirPath, { recursive: true }))
    }
    return targetDir
}

const loadStructures = (namespace) => {
  const path = getCacheStoragePath(namespace, 'SharedStructures.data')
  if (Fs.existsSync(path)) {
    const content = attempt(() => Fs.readFileSync(path))
    if (content instanceof Error) return null
    return content
  }
  return null
}

const saveStructures = (namespace, data) => {
  const path = getCacheStoragePath(namespace, 'SharedStructures.data')
  attempt(() => Fs.writeFileSync(path, data))
}

class FrameQueue {
  #buffer = []
  #bufferHead = 0
  #resolvers = []
  #resolversHead = 0

  push(frame) {
    if (this.#resolvers.length > this.#resolversHead) {
      const entry = this.#resolvers[this.#resolversHead]
      if (typeof entry === 'function') {
        this.#consumeResolver()
        entry(frame)
      } else {
        entry.frames.push(frame)
        if (--entry.remaining === 0) {
          this.#consumeResolver()
          entry.resolve(entry.frames)
        }
      }
    } else {
      this.#buffer.push(frame)
    }
  }

  #consumeResolver() {
    this.#resolvers[this.#resolversHead++] = undefined
    if (this.#resolversHead === this.#resolvers.length) {
      this.#resolvers.length = 0
      this.#resolversHead = 0
    } else if (this.#resolversHead > 1000) {
      this.#resolvers = this.#resolvers.slice(this.#resolversHead)
      this.#resolversHead = 0
    }
  }

  #compactBuffer() {
    if (this.#bufferHead === this.#buffer.length) {
      this.#buffer.length = 0
      this.#bufferHead = 0
    } else if (this.#bufferHead > 1000) {
      this.#buffer = this.#buffer.slice(this.#bufferHead)
      this.#bufferHead = 0
    }
  }

  drain(value) {
    while (this.#resolvers.length > this.#resolversHead) {
      const entry = this.#resolvers[this.#resolversHead]
      this.#resolvers[this.#resolversHead++] = undefined
      if (typeof entry === 'function') {
        entry(value)
      } else {
        while (entry.remaining > 0) {
          entry.frames.push(value)
          entry.remaining--
        }
        entry.resolve(entry.frames)
      }
    }
    this.#resolvers.length = 0
    this.#resolversHead = 0
  }

  async read() {
    if (this.#buffer.length > this.#bufferHead) {
      const frame = this.#buffer[this.#bufferHead]
      this.#buffer[this.#bufferHead++] = undefined
      this.#compactBuffer()
      return frame
    }
    return new Promise(resolve => this.#resolvers.push(resolve))
  }

  async readV(count) {
    if (count <= 0) return []
    const available = this.#buffer.length - this.#bufferHead
    if (available >= count) {
      const end = this.#bufferHead + count
      const frames = this.#buffer.slice(this.#bufferHead, end)
      for (let i = this.#bufferHead; i < end; i++) {
        this.#buffer[i] = undefined
      }
      this.#bufferHead = end
      this.#compactBuffer()
      return frames
    }

    const frames = this.#bufferHead === 0 && this.#buffer.length === 0
      ? []
      : this.#buffer.slice(this.#bufferHead)
    this.#buffer.length = 0
    this.#bufferHead = 0

    const remaining = count - frames.length
    return new Promise(resolve => this.#resolvers.push({ remaining, frames, resolve }))
  }

  clear() {
    this.#buffer = []
    this.#bufferHead = 0
    this.#resolvers = []
    this.#resolversHead = 0
  }
}

class FrameStream {
  #processor
  #serializer
  #stream
  #queue = new FrameQueue()

  constructor(serializer, stream) {
    this.#serializer = serializer
    this.#stream = stream
    this.#processor = new BaseFrameProcessor(serializer)

    this.#stream.on('data', (chunk) => {
      let frames
      try {
        frames = this.#processor.processChunk(chunk)
      } catch (err) {
        this.#stream.emit('error', err)
        return
      }
      for (let i = 0; i < frames.length; i++) {
        this.#queue.push(frames[i])
      }
    })

    this.#stream.on('end', () => this.#queue.drain(null))
    this.#stream.on('error', () => this.#queue.drain(null))
    this.#stream.on('close', () => this.#queue.drain(null))
  }

  read() { return this.#queue.read() }
  readV(count) { return this.#queue.readV(count) }

  async write(data) {
    const encoded = this.#serializer.serializeView(data)
    if (encoded instanceof Error) throw encoded
    return new Promise((resolve, reject) => {
      this.#stream.write(encoded, (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  }

  async writeV(dataArray) {
    if (!dataArray || dataArray.length === 0) return
    if (dataArray.length === 1) return this.write(dataArray[0])

    const BATCH_SIZE = 65536
    let batch = Buffer.allocUnsafe(BATCH_SIZE)
    let pos = 0

    for (let i = 0; i < dataArray.length; i++) {
      const encoded = this.#serializer.serializeView(dataArray[i])
      if (encoded instanceof Error) throw encoded
      const len = encoded.length

      if (pos + len > batch.length) {
        // Copy encoded before stream.write() because synchronous 'data' listeners
        // (e.g. PassThrough sharing the same serializer) can overwrite WASM #dstView.
        if (len > BATCH_SIZE) {
          const owned = Buffer.from(encoded)
          if (pos > 0) {
            const flushBuf = batch.subarray(0, pos)
            batch = Buffer.allocUnsafe(BATCH_SIZE)
            pos = 0
            if (!this.#stream.write(flushBuf)) {
              await new Promise(resolve => this.#stream.once('drain', resolve))
            }
          }
          if (!this.#stream.write(owned)) {
            await new Promise(resolve => this.#stream.once('drain', resolve))
          }
          continue
        }
        const nextBatch = Buffer.allocUnsafe(BATCH_SIZE)
        nextBatch.set(encoded, 0)
        const flushBuf = pos > 0 ? batch.subarray(0, pos) : null
        batch = nextBatch
        pos = len
        if (flushBuf && !this.#stream.write(flushBuf)) {
          await new Promise(resolve => this.#stream.once('drain', resolve))
        }
        continue
      }

      batch.set(encoded, pos)
      pos += len
    }

    if (pos > 0) {
      const canContinue = this.#stream.write(batch.subarray(0, pos))
      if (!canContinue) {
        await new Promise(resolve => this.#stream.once('drain', resolve))
      }
    }
  }

  unwrap() { return this.#stream }
}

/**
 * Wire format: [4B decompressed_len LE][4B compressed_len LE][LZ4 compressed sequential msgpack]
 */
class BlockFrameStream {
  #stream
  #packr
  #unpackr
  #lz4
  #msgBufLen = 0
  #srcPtr = 0
  #srcCap = 0
  #srcView = null
  #packBuf = Buffer.allocUnsafe(65536)
  #dstPtr = 0
  #dstCap = 0
  #blockSize
  #flushInterval
  #flushTimer = null

  #queue = new FrameQueue()

  #recvChunks = []
  #recvChunksHead = 0
  #recvOffset = 0
  #recvLen = 0
  #headerBuf = Buffer.allocUnsafe(8)

  #recvSrcPtr = 0
  #recvSrcCap = 0
  #recvSrcView = null
  #recvDstPtr = 0
  #recvDstCap = 0
  #recvDstBuf = null

  constructor(stream, options = {}) {
    const {
      blockSize = 64 * 1024,
      flushInterval = 10,
      packrOptions = {}
    } = options

    this.#stream = stream
    this.#blockSize = blockSize
    this.#flushInterval = flushInterval

    const { Packr, Unpackr } = require('msgpackr')
    this.#packr = new Packr({ ...packrOptions, sequential: true })
    this.#unpackr = new Unpackr({ copyBuffers: true, ...packrOptions, sequential: true })
    this.#lz4 = LZ4.createInstance()

    this.#srcCap = blockSize * 2
    this.#srcPtr = this.#lz4.Alloc(this.#srcCap)
    this.#srcView = this.#lz4.U8(this.#srcPtr, this.#srcCap)

    this.#dstCap = 20 + this.#srcCap + Math.floor(this.#srcCap / 10) + 8
    this.#dstPtr = this.#lz4.Alloc(this.#dstCap)

    this.#stream.on('data', (chunk) => this.#_onData(chunk))
    this.#stream.on('end', () => this.#queue.drain(null))
    this.#stream.on('error', () => this.#queue.drain(null))
    this.#stream.on('close', () => this.#queue.drain(null))
  }

  #_ensureSrcView() {
    if (!this.#srcView || this.#srcView.buffer.byteLength === 0) {
      this.#srcView = this.#lz4.U8(this.#srcPtr, this.#srcCap)
    }
  }

  #_ensureRecvSrcView() {
    if (!this.#recvSrcView || this.#recvSrcView.buffer.byteLength === 0) {
      this.#recvSrcView = this.#lz4.U8(this.#recvSrcPtr, this.#recvSrcCap)
    }
  }

  #_ensureRecvDstBuf() {
    if (!this.#recvDstBuf || this.#recvDstBuf.buffer.byteLength === 0) {
      const u8 = this.#lz4.U8(this.#recvDstPtr, this.#recvDstCap)
      this.#recvDstBuf = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)
    }
  }

  #_growSrc(newCap, copyExisting = true) {
    const existing = copyExisting && this.#msgBufLen > 0
      ? Buffer.from(this.#lz4.U8(this.#srcPtr, this.#msgBufLen))
      : null
    this.#lz4.Free(this.#srcPtr, this.#srcCap)
    this.#srcCap = newCap
    this.#srcPtr = this.#lz4.Alloc(this.#srcCap)
    if (!this.#srcPtr) {
      throw new Error('WASM allocation failed: out of memory')
    }
    this.#srcView = this.#lz4.U8(this.#srcPtr, this.#srcCap)
    if (existing) {
      this.#srcView.set(existing)
    }
  }

  #_onData(chunk) {
    this.#recvChunks.push(chunk)
    this.#recvLen += chunk.length
    try {
      this.#_processBlocks()
    } catch (err) {
      this.#stream.emit('error', err)
    }
  }

  #_ensureRecvSrc(needed) {
    if (needed > this.#recvSrcCap) {
      if (this.#recvSrcPtr) this.#lz4.Free(this.#recvSrcPtr, this.#recvSrcCap)
      this.#recvSrcCap = needed * 2
      this.#recvSrcPtr = this.#lz4.Alloc(this.#recvSrcCap)
      this.#recvSrcView = null
    }
  }

  #_ensureRecvDst(needed) {
    if (needed > this.#recvDstCap) {
      if (this.#recvDstPtr) this.#lz4.Free(this.#recvDstPtr, this.#recvDstCap)
      this.#recvDstCap = needed * 2
      this.#recvDstPtr = this.#lz4.Alloc(this.#recvDstCap)
      this.#recvDstBuf = null
    }
  }

  #_processBlocks() {
    while (this.#recvLen >= 8) {
      const first = this.#recvChunks[this.#recvChunksHead]
      const firstAvail = first.length - this.#recvOffset
      let decompressedLen, compressedLen

      if (firstAvail >= 8) {
        decompressedLen = first.readUInt32LE(this.#recvOffset)
        compressedLen = first.readUInt32LE(this.#recvOffset + 4)
      } else {
        const header = this.#_readBytesFromChunks(0, 8)
        decompressedLen = header.readUInt32LE(0)
        compressedLen = header.readUInt32LE(4)
      }
      const totalBlockSize = 8 + compressedLen

      const MAX_BLOCK = 64 * 1024 * 1024
      if (decompressedLen > MAX_BLOCK || compressedLen > MAX_BLOCK) {
        // Malformed header: advance past these 8 bytes and resync
        this.#_consumeChunks(8)
        continue
      }

      if (this.#recvLen < totalBlockSize) break

      const lz4 = this.#lz4
      this.#_ensureRecvSrc(compressedLen)
      this.#_ensureRecvDst(decompressedLen)
      this.#_ensureRecvSrcView()

      if (firstAvail >= totalBlockSize) {
        this.#recvSrcView.set(first.subarray(this.#recvOffset + 8, this.#recvOffset + totalBlockSize))
      } else {
        this.#_copyChunksToWasm(8, compressedLen)
      }

      const written = lz4.DecompressRawInto(this.#recvSrcPtr, compressedLen, this.#recvDstPtr, decompressedLen)
      this.#_consumeChunks(totalBlockSize)

      if (written !== decompressedLen) {
        continue
      }

      this.#_ensureRecvDstBuf()
      const decompressedView = this.#recvDstBuf.subarray(0, written)
      this.#unpackr.unpackMultiple(decompressedView, (val) => {
        this.#queue.push(val)
      })
    }
  }

  #_readBytesFromChunks(offset, length) {
    const result = length === 8 ? this.#headerBuf : Buffer.allocUnsafe(length)
    let written = 0
    let pos = 0
    for (let ci = this.#recvChunksHead; ci < this.#recvChunks.length; ci++) {
      const chunk = this.#recvChunks[ci]
      const base = ci === this.#recvChunksHead ? this.#recvOffset : 0
      const cLen = chunk.length - base
      if (pos + cLen <= offset) {
        pos += cLen
        continue
      }
      const chunkStart = base + Math.max(0, offset - pos)
      const available = chunk.length - chunkStart
      const toCopy = Math.min(available, length - written)
      chunk.copy(result, written, chunkStart, chunkStart + toCopy)
      written += toCopy
      if (written >= length) break
      pos += cLen
    }
    return result
  }

  #_copyChunksToWasm(skipBytes, length) {
    let remaining = length
    let skip = skipBytes
    let wasmOffset = 0
    for (let ci = this.#recvChunksHead; ci < this.#recvChunks.length; ci++) {
      const chunk = this.#recvChunks[ci]
      const base = ci === this.#recvChunksHead ? this.#recvOffset : 0
      const cLen = chunk.length - base
      if (skip >= cLen) {
        skip -= cLen
        continue
      }
      const chunkStart = base + skip
      const available = chunk.length - chunkStart
      const toCopy = Math.min(available, remaining)
      this.#recvSrcView.set(chunk.subarray(chunkStart, chunkStart + toCopy), wasmOffset)
      wasmOffset += toCopy
      remaining -= toCopy
      skip = 0
      if (remaining === 0) break
    }
  }

  #_consumeChunks(bytes) {
    let remaining = bytes
    while (remaining > 0 && this.#recvChunksHead < this.#recvChunks.length) {
      const first = this.#recvChunks[this.#recvChunksHead]
      const avail = first.length - this.#recvOffset
      if (avail <= remaining) {
        remaining -= avail
        this.#recvChunks[this.#recvChunksHead++] = undefined
        this.#recvOffset = 0
      } else {
        this.#recvOffset += remaining
        remaining = 0
      }
    }
    if (this.#recvChunksHead === this.#recvChunks.length) {
      this.#recvChunks.length = 0
      this.#recvChunksHead = 0
      this.#recvOffset = 0
    } else if (this.#recvChunksHead > 1000) {
      this.#recvChunks = this.#recvChunks.slice(this.#recvChunksHead)
      this.#recvChunksHead = 0
    }
    this.#recvLen -= bytes
    if (this.#recvLen < 0) this.#recvLen = 0
  }

  read() { return this.#queue.read() }
  readV(count) { return this.#queue.readV(count) }

  async write(obj) {
    this.#packr.useBuffer(this.#packBuf)
    const packed = this.#packr.pack(obj)
    const len = packed.length
    if (len > this.#packBuf.length) {
      this.#packBuf = Buffer.allocUnsafe(len * 2)
    }

    if (this.#msgBufLen + len > this.#srcCap) {
      if (this.#msgBufLen > 0) {
        const owned = Buffer.from(packed)
        await this.flush()
        if (len > this.#srcCap) {
          this.#_growSrc(len * 2, false)
        }
        this.#_ensureSrcView()
        this.#srcView.set(owned, this.#msgBufLen)
        this.#msgBufLen += len
      } else {
        this.#_growSrc(len * 2, false)
        this.#_ensureSrcView()
        this.#srcView.set(packed, 0)
        this.#msgBufLen = len
      }
    } else {
      this.#_ensureSrcView()
      this.#srcView.set(packed, this.#msgBufLen)
      this.#msgBufLen += len
    }

    this.#_resetFlushTimer()
    if (this.#msgBufLen >= this.#blockSize) {
      await this.flush()
    }
  }

  async writeV(dataArray) {
    for (let i = 0; i < dataArray.length; i++) {
      this.#packr.useBuffer(this.#packBuf)
      const packed = this.#packr.pack(dataArray[i])
      const len = packed.length
      if (len > this.#packBuf.length) {
        this.#packBuf = Buffer.allocUnsafe(len * 2)
      }
      if (this.#msgBufLen + len > this.#srcCap) {
        this.#_growSrc(Math.max(this.#srcCap * 2, this.#msgBufLen + len * 2), true)
      }
      this.#_ensureSrcView()
      this.#srcView.set(packed, this.#msgBufLen)
      this.#msgBufLen += len
    }
    this.#_resetFlushTimer()
    if (this.#msgBufLen >= this.#blockSize) {
      await this.flush()
    }
  }

  async flush() {
    if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = null }
    if (this.#msgBufLen === 0) return

    const decompressedLen = this.#msgBufLen
    this.#msgBufLen = 0

    const compressBound = 20 + decompressedLen + Math.floor(decompressedLen / 10)
    const lz4 = this.#lz4

    const needed = 8 + compressBound
    if (needed > this.#dstCap) {
      lz4.Free(this.#dstPtr, this.#dstCap)
      this.#dstCap = needed * 2
      this.#dstPtr = lz4.Alloc(this.#dstCap)
    }

    const written = lz4.CompressRawInto(this.#srcPtr, decompressedLen, this.#dstPtr + 8, compressBound)

    if (written === 0) {
      throw new Error('LZ4 raw compression failed')
    }

    const headerView = lz4.U8(this.#dstPtr, 8)
    headerView[0] = decompressedLen & 0xFF
    headerView[1] = (decompressedLen >>> 8) & 0xFF
    headerView[2] = (decompressedLen >>> 16) & 0xFF
    headerView[3] = (decompressedLen >>> 24) & 0xFF
    headerView[4] = written & 0xFF
    headerView[5] = (written >>> 8) & 0xFF
    headerView[6] = (written >>> 16) & 0xFF
    headerView[7] = (written >>> 24) & 0xFF

    const output = Buffer.from(lz4.U8(this.#dstPtr, 8 + written))

    return new Promise((resolve, reject) => {
      this.#stream.write(output, (err) => err ? reject(err) : resolve())
    })
  }

  #_resetFlushTimer() {
    if (this.#flushInterval <= 0) return
    if (this.#flushTimer) {
      this.#flushTimer.refresh()
    } else {
      this.#flushTimer = setTimeout(() => {
        this.#flushTimer = null
        this.flush().catch(() => {})
      }, this.#flushInterval)
    }
  }

  destroy() {
    if (this.#flushTimer) clearTimeout(this.#flushTimer)
    this.#flushTimer = null
    if (this.#lz4) {
      if (this.#srcPtr) this.#lz4.Free(this.#srcPtr, this.#srcCap)
      if (this.#dstPtr) this.#lz4.Free(this.#dstPtr, this.#dstCap)
      if (this.#recvSrcPtr) this.#lz4.Free(this.#recvSrcPtr, this.#recvSrcCap)
      if (this.#recvDstPtr) this.#lz4.Free(this.#recvDstPtr, this.#recvDstCap)
    }
    this.#recvSrcPtr = 0
    this.#recvSrcCap = 0
    this.#recvSrcView = null
    this.#recvDstPtr = 0
    this.#recvDstCap = 0
    this.#recvDstBuf = null
    this.#lz4 = null
    this.#srcPtr = 0
    this.#srcCap = 0
    this.#srcView = null
    this.#packBuf = null
    this.#dstPtr = 0
    this.#dstCap = 0
    this.#msgBufLen = 0
    this.#queue.clear()
    this.#recvChunks = []
    this.#recvChunksHead = 0
    this.#recvOffset = 0
    this.#recvLen = 0
  }

  unwrap() { return this.#stream }
}

module.exports = {
  loadStructures,
  saveStructures,
  FrameStream,
  BlockFrameStream
}
