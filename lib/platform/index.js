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

class FrameStream {
  #processor
  #serializer
  #stream
  #readBuffer = []
  #readBufferHead = 0
  #readResolvers = []
  #readResolversHead = 0

  constructor(serializer, stream) {
    this.#serializer = serializer
    this.#stream = stream
    this.#processor = new BaseFrameProcessor(serializer)

    // Listen to incoming data
    this.#stream.on('data', (chunk) => {
      let frames
      try {
        frames = this.#processor.processChunk(chunk)
      } catch (err) {
        this.#stream.emit('error', err)
        return
      }
      for (let i = 0; i < frames.length; i++) {
        this.#_deliverFrame(frames[i])
      }
    })

    this.#stream.on('end', () => this.#_drainResolvers(null))
    this.#stream.on('error', () => this.#_drainResolvers(null))
    this.#stream.on('close', () => this.#_drainResolvers(null))
  }

  #_deliverFrame(frame) {
    if (this.#readResolvers.length > this.#readResolversHead) {
      const entry = this.#readResolvers[this.#readResolversHead]
      if (typeof entry === 'function') {
        this.#readResolvers[this.#readResolversHead++] = undefined
        if (this.#readResolversHead === this.#readResolvers.length) {
          this.#readResolvers.length = 0
          this.#readResolversHead = 0
        } else if (this.#readResolversHead > 1000) {
          this.#readResolvers = this.#readResolvers.slice(this.#readResolversHead)
          this.#readResolversHead = 0
        }
        entry(frame)
      } else {
        entry.frames.push(frame)
        if (--entry.remaining === 0) {
          this.#readResolvers[this.#readResolversHead++] = undefined
          if (this.#readResolversHead === this.#readResolvers.length) {
            this.#readResolvers.length = 0
            this.#readResolversHead = 0
          } else if (this.#readResolversHead > 1000) {
            this.#readResolvers = this.#readResolvers.slice(this.#readResolversHead)
            this.#readResolversHead = 0
          }
          entry.resolve(entry.frames)
        }
      }
    } else {
      this.#readBuffer.push(frame)
    }
  }

  #_drainResolvers(value) {
    while (this.#readResolvers.length > this.#readResolversHead) {
      const entry = this.#readResolvers[this.#readResolversHead]
      this.#readResolvers[this.#readResolversHead++] = undefined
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
    this.#readResolvers.length = 0
    this.#readResolversHead = 0
  }

  // Read next frame (returns Promise)
  async read() {
    if (this.#readBuffer.length > this.#readBufferHead) {
      const frame = this.#readBuffer[this.#readBufferHead]
      this.#readBuffer[this.#readBufferHead++] = undefined
      if (this.#readBufferHead === this.#readBuffer.length) {
        this.#readBuffer.length = 0
        this.#readBufferHead = 0
      } else if (this.#readBufferHead > 1000) {
        this.#readBuffer = this.#readBuffer.slice(this.#readBufferHead)
        this.#readBufferHead = 0
      }
      return frame
    }
    return new Promise(resolve => {
      this.#readResolvers.push(resolve)
    })
  }

  /**
   * Read multiple frames in batch (more efficient than multiple read() calls when messages are buffered)
   * @param {number} count - Number of frames to read
   * @returns {Promise<Array>}
   */
  async readV(count) {
    if (count <= 0) return []
    const available = this.#readBuffer.length - this.#readBufferHead

    // 모든 메시지가 이미 버퍼에 있는 경우 — Promise 생성 없이 즉시 반환
    if (available >= count) {
      const end = this.#readBufferHead + count
      const frames = this.#readBuffer.slice(this.#readBufferHead, end)
      for (let i = this.#readBufferHead; i < end; i++) {
        this.#readBuffer[i] = undefined
      }
      this.#readBufferHead = end
      if (this.#readBufferHead === this.#readBuffer.length) {
        this.#readBuffer.length = 0
        this.#readBufferHead = 0
      } else if (this.#readBufferHead > 1000) {
        this.#readBuffer = this.#readBuffer.slice(this.#readBufferHead)
        this.#readBufferHead = 0
      }
      return frames
    }

    // 버퍼에 있는 것 먼저 드레인
    const frames = this.#readBufferHead === 0 && this.#readBuffer.length === 0
      ? []
      : this.#readBuffer.slice(this.#readBufferHead)
    this.#readBuffer.length = 0
    this.#readBufferHead = 0

    // 단일 배치 waiter 로 남은 메시지 대기 (Promise N+1개 생성 방지)
    const remaining = count - frames.length
    return new Promise(resolve => {
      this.#readResolvers.push({ remaining, frames, resolve })
    })
  }

  // Write data as frame (returns Promise)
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

  /**
   * Write multiple messages as frames in batch (more efficient than multiple write() calls).
   * Copies serializeView() outputs into 64KB chunked owned buffers and respects backpressure
   * without holding cork() across await drain.
   * @param {Array} dataArray - Array of data objects to write
   * @returns {Promise<void>}
   */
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
        // Copy encoded BEFORE stream.write() because synchronous 'data' listeners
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

  // Get underlying stream
  unwrap() {
    return this.#stream
  }
}

/**
 * BlockFrameStream - LZ4 block compression streaming variant using msgpackr sequential structures.
 * 
 * Wire format:
 * [4 bytes: decompressed_len (uint32 LE)]
 * [4 bytes: compressed_len   (uint32 LE)]
 * [compressed_len bytes: LZ4 compressed data]
 * 
 * The LZ4-compressed payload is raw concatenated msgpack bytes (multiple objects in one block).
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

  // Read side
  #readBuffer = []
  #readBufferHead = 0
  #readResolvers = []
  #readResolversHead = 0

  // Receive-side chunk accumulation (zero-copy optimization)
  #recvChunks = []
  #recvChunksHead = 0
  #recvOffset = 0
  #recvLen = 0
  #headerBuf = Buffer.allocUnsafe(8)  // 헤더 읽기 전용 재사용 버퍼 (8바이트 고정)

  // Receive-side pre-allocated WASM buffers (grow-only, avoids per-block Alloc/Free)
  #recvSrcPtr = 0
  #recvSrcCap = 0
  #recvSrcView = null
  #recvDstPtr = 0
  #recvDstCap = 0
  #recvDstBuf = null

  /**
   * @param {Duplex} stream - Node.js Duplex stream
   * @param {object} options - { blockSize, flushInterval, packrOptions }
   */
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

    // Pre-allocate WASM accumulation buffer (2× blockSize for safety margin)
    this.#srcCap = blockSize * 2
    this.#srcPtr = this.#lz4.Alloc(this.#srcCap)
    this.#srcView = this.#lz4.U8(this.#srcPtr, this.#srcCap)

    // Pre-allocate flush destination buffer (lz4_flex bound of srcCap + 8 header bytes)
    this.#dstCap = 20 + this.#srcCap + Math.floor(this.#srcCap / 10) + 8
    this.#dstPtr = this.#lz4.Alloc(this.#dstCap)

    // Incoming data handler
    this.#stream.on('data', (chunk) => {
      this.#_onData(chunk)
    })

    this.#stream.on('end', () => this.#_drainResolvers(null))
    this.#stream.on('error', () => this.#_drainResolvers(null))
    this.#stream.on('close', () => this.#_drainResolvers(null))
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

  #_drainResolvers(value) {
    while (this.#readResolvers.length > this.#readResolversHead) {
      const entry = this.#readResolvers[this.#readResolversHead]
      this.#readResolvers[this.#readResolversHead++] = undefined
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
    this.#readResolvers.length = 0
    this.#readResolversHead = 0
  }

  // Receive-side data handler — accumulate chunks without concat
  #_onData(chunk) {
    this.#recvChunks.push(chunk)
    this.#recvLen += chunk.length
    try {
      this.#_processBlocks()
    } catch (err) {
      this.#stream.emit('error', err)
    }
  }

  // Ensure receive-side source buffer is large enough (grow-only)
  #_ensureRecvSrc(needed) {
    if (needed > this.#recvSrcCap) {
      if (this.#recvSrcPtr) this.#lz4.Free(this.#recvSrcPtr, this.#recvSrcCap)
      this.#recvSrcCap = needed * 2
      this.#recvSrcPtr = this.#lz4.Alloc(this.#recvSrcCap)
      this.#recvSrcView = null
    }
  }

  // Ensure receive-side destination buffer is large enough (grow-only)
  #_ensureRecvDst(needed) {
    if (needed > this.#recvDstCap) {
      if (this.#recvDstPtr) this.#lz4.Free(this.#recvDstPtr, this.#recvDstCap)
      this.#recvDstCap = needed * 2
      this.#recvDstPtr = this.#lz4.Alloc(this.#recvDstCap)
      this.#recvDstBuf = null
    }
  }

  // Process complete blocks from the accumulated chunk array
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

      // Validate header bounds to detect malformed data
      const MAX_BLOCK = 64 * 1024 * 1024  // 64MB
      if (decompressedLen > MAX_BLOCK || compressedLen > MAX_BLOCK) {
        // Malformed header — skip these 8 bytes and continue
        this.#_consumeChunks(8)
        continue
      }

      if (this.#recvLen < totalBlockSize) break  // incomplete block

      // Use grow-only pre-allocated receive buffers (avoids per-block Alloc/Free)
      const lz4 = this.#lz4
      this.#_ensureRecvSrc(compressedLen)
      this.#_ensureRecvDst(decompressedLen)
      this.#_ensureRecvSrcView()

      // Copy compressed bytes (skipping 8 header bytes) directly into WASM memory
      if (firstAvail >= totalBlockSize) {
        this.#recvSrcView.set(first.subarray(this.#recvOffset + 8, this.#recvOffset + totalBlockSize))
      } else {
        this.#_copyChunksToWasm(8, compressedLen)
      }

      // Decompress
      const written = lz4.DecompressRawInto(this.#recvSrcPtr, compressedLen, this.#recvDstPtr, decompressedLen)

      // Consume processed bytes from chunk array
      this.#_consumeChunks(totalBlockSize)

      if (written !== decompressedLen) {
        continue
      }

      // Zero-copy cached Buffer view for Node utf8Slice fast path + callback to avoid array alloc
      this.#_ensureRecvDstBuf()
      const decompressedView = this.#recvDstBuf.subarray(0, written)
      this.#unpackr.unpackMultiple(decompressedView, (val) => {
        this.#_pushFrame(val)
      })
    }
  }

  // Read `length` bytes starting at virtual `offset` in the chunk array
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

  // Copy `length` bytes starting at virtual offset `skipBytes` into WASM recvSrc memory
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

  // Remove the first `bytes` bytes from the chunk array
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

  // Push frame to read queue (same resolver pattern as FrameStream)
  #_pushFrame(value) {
    if (this.#readResolvers.length > this.#readResolversHead) {
      const entry = this.#readResolvers[this.#readResolversHead]
      if (typeof entry === 'function') {
        this.#readResolvers[this.#readResolversHead++] = undefined
        if (this.#readResolversHead === this.#readResolvers.length) {
          this.#readResolvers.length = 0
          this.#readResolversHead = 0
        } else if (this.#readResolversHead > 1000) {
          this.#readResolvers = this.#readResolvers.slice(this.#readResolversHead)
          this.#readResolversHead = 0
        }
        entry(value)
      } else {
        entry.frames.push(value)
        if (--entry.remaining === 0) {
          this.#readResolvers[this.#readResolversHead++] = undefined
          if (this.#readResolversHead === this.#readResolvers.length) {
            this.#readResolvers.length = 0
            this.#readResolversHead = 0
          } else if (this.#readResolversHead > 1000) {
            this.#readResolvers = this.#readResolvers.slice(this.#readResolversHead)
            this.#readResolversHead = 0
          }
          entry.resolve(entry.frames)
        }
      }
    } else {
      this.#readBuffer.push(value)
    }
  }

  /**
   * Read next frame (returns Promise)
   * @returns {Promise<*>}
   */
  async read() {
    if (this.#readBuffer.length > this.#readBufferHead) {
      const frame = this.#readBuffer[this.#readBufferHead]
      this.#readBuffer[this.#readBufferHead++] = undefined
      if (this.#readBufferHead === this.#readBuffer.length) {
        this.#readBuffer.length = 0
        this.#readBufferHead = 0
      } else if (this.#readBufferHead > 1000) {
        this.#readBuffer = this.#readBuffer.slice(this.#readBufferHead)
        this.#readBufferHead = 0
      }
      return frame
    }
    return new Promise(resolve => {
      this.#readResolvers.push(resolve)
    })
  }

  /**
   * Read multiple frames in batch
   * @param {number} count - Number of frames to read
   * @returns {Promise<Array>}
   */
  async readV(count) {
    if (count <= 0) return []
    const available = this.#readBuffer.length - this.#readBufferHead

    if (available >= count) {
      const end = this.#readBufferHead + count
      const frames = this.#readBuffer.slice(this.#readBufferHead, end)
      for (let i = this.#readBufferHead; i < end; i++) {
        this.#readBuffer[i] = undefined
      }
      this.#readBufferHead = end
      if (this.#readBufferHead === this.#readBuffer.length) {
        this.#readBuffer.length = 0
        this.#readBufferHead = 0
      } else if (this.#readBufferHead > 1000) {
        this.#readBuffer = this.#readBuffer.slice(this.#readBufferHead)
        this.#readBufferHead = 0
      }
      return frames
    }

    // Drain buffer
    const frames = this.#readBufferHead === 0 && this.#readBuffer.length === 0
      ? []
      : this.#readBuffer.slice(this.#readBufferHead)
    this.#readBuffer.length = 0
    this.#readBufferHead = 0

    // Single batch waiter Promise
    const remaining = count - frames.length
    return new Promise(resolve => {
      this.#readResolvers.push({ remaining, frames, resolve })
    })
  }

  /**
   * Write data as frame — encode + buffer; auto-flushes if blockSize reached
   * @param {*} obj - Object to serialize
   * @returns {Promise<void>}
   */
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

  /**
   * Write multiple messages in batch
   * @param {Array} dataArray - Array of data objects
   * @returns {Promise<void>}
   */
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

  /**
   * Explicit flush — compress and send what's buffered
   * @returns {Promise<void>}
   */
  async flush() {
    if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = null }
    if (this.#msgBufLen === 0) return

    const decompressedLen = this.#msgBufLen
    this.#msgBufLen = 0

    const compressBound = 20 + decompressedLen + Math.floor(decompressedLen / 10)
    const lz4 = this.#lz4

    // Grow pre-allocated dst buffer if needed (rare: only when block exceeds initial cap)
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

  /**
   * Reset idle flush timer
   */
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

  /**
   * Cleanup resources
   */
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
    this.#readBuffer = []
    this.#readBufferHead = 0
    this.#readResolvers = []
    this.#readResolversHead = 0
    this.#recvChunks = []
    this.#recvChunksHead = 0
    this.#recvOffset = 0
    this.#recvLen = 0
  }

  /**
   * Return underlying stream
   * @returns {Duplex}
   */
  unwrap() {
    return this.#stream
  }
}

module.exports = {
  loadStructures,
  saveStructures,
  FrameStream,
  BlockFrameStream
}
