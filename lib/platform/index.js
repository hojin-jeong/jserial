const Fs = require('fs')
const Net = require('net')
const Os = require('os')
const Path = require('path')
const { Writable } = require('stream')
const { attempt } = require('../utils/common')

const BaseFrameProcessor = require('../stream')
const Core = require('../core')
const STREAM_HELD_VIEW = Symbol.for('jserial.serializeViewHeld')

// A plain socket handed a buffer view whose writableLength stays 0 has passed
// every byte to the kernel inside write() (verified on Node 20 and 26), so
// our serializer may reuse its memory at once. Anything else keeps a copy.
function isPlainTcpSocket (stream) {
    return typeof Bun === 'undefined' &&
        stream.constructor === Net.Socket &&
        stream.write === Writable.prototype.write &&
        stream.writable === true &&
        stream.destroyed === false &&
        !stream.connecting &&
        !stream.pending &&
        stream.writableLength === 0 &&
        !(stream.writableCorked > 0)
}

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

  pushBlock(values) {
    let idx = 0
    const len = values.length
    while (idx < len && this.#resolvers.length > this.#resolversHead) {
      const entry = this.#resolvers[this.#resolversHead]
      if (typeof entry === 'function') {
        this.#consumeResolver()
        entry(values[idx++])
        continue
      }
      const take = Math.min(entry.remaining, len - idx)
      if (entry.frames.length === 0) {
        entry.frames = idx === 0 && take === len ? values : values.slice(idx, idx + take)
      } else {
        for (let k = 0; k < take; k++) entry.frames.push(values[idx + k])
      }
      idx += take
      entry.remaining -= take
      if (entry.remaining === 0) {
        this.#consumeResolver()
        entry.resolve(entry.frames)
      }
    }
    if (idx < len) {
      if (this.#buffer.length === this.#bufferHead) {
        this.#buffer = idx === 0 ? values : values.slice(idx)
        this.#bufferHead = 0
      } else {
        for (; idx < len; idx++) this.#buffer.push(values[idx])
      }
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
    const stream = this.#stream
    const heldView = this.#serializer?.[STREAM_HELD_VIEW]
    if (typeof heldView === 'function' && isPlainTcpSocket(stream)) {
        const held = this.#serializer[STREAM_HELD_VIEW](data)
        if (held instanceof Error) throw held
        if (held !== null) {
            return new Promise((resolve, reject) => {
                let settled = false
                const onClose = () => {
                    held.release()
                    if (!settled) {
                        settled = true
                        reject(new Error('Socket closed before write completed'))
                    }
                }
                const done = (err) => {
                    stream.removeListener('close', onClose)
                    held.release()
                    if (settled) return
                    settled = true
                    if (err) reject(err)
                    else resolve()
                }
                stream.once('close', onClose)
                try {
                    const view = held.view
                    stream.write(Buffer.isBuffer(view) ? view : Buffer.from(view.buffer, view.byteOffset, view.byteLength), done)
                } catch (err) {
                    done(err)
                    return
                }
                if (stream.writableLength === 0) held.release()
            })
        }
    }
    // The stream can keep the frame after this call, so it must own the bytes.
    const view = this.#serializer.serializeView(data)
    if (view instanceof Error) throw view
    const encoded = Buffer.from(view)
    return new Promise((resolve, reject) => {
      stream.write(encoded, (err) => {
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
        // (e.g. PassThrough sharing the same serializer) can overwrite the core output view.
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
 * Encoding, LZ4 framing and sequential decoding are all performed by the Rust core.
 */
class BlockFrameStream {
  #stream
  #core
  #recvCore
  #copyBuffers
  #blockSize
  #flushInterval
  #flushTimer = null
  #queue = new FrameQueue()
  #destroyed = false
  #active = 0
  #encodedLen = 0
  #timerError = null
  #coreResetPending = null
  #building = false
  #deferred = []
  #draining = false
  #receiving = false
  #chunks = []
  #fragParts = []
  #fragLen = 0

  constructor(stream, options = {}) {
    const {
      blockSize = 64 * 1024,
      flushInterval = 10,
      packrOptions = {}
    } = options

    this.#stream = stream
    this.#blockSize = blockSize
    this.#flushInterval = flushInterval
    this.#copyBuffers = packrOptions.copyBuffers !== undefined
      ? packrOptions.copyBuffers === true
      : true

    this.#stream.on('data', (chunk) => this.#_onData(chunk))
    this.#stream.on('end', () => this.#queue.drain(null))
    this.#stream.on('error', () => this.#queue.drain(null))
    this.#stream.on('close', () => this.#queue.drain(null))
  }

  #_onData(chunk) {
    if (this.#destroyed || !chunk || chunk.length === 0) return
    // A read callback or error handler can make a synchronous transport deliver
    // more data; queue a copy because the transport may reuse the chunk.
    if (this.#receiving) {
      this.#chunks.push(Buffer.from(chunk))
      return
    }
    this.#receiving = true
    this.#active++
    try {
      let bytes = chunk
      if (this.#chunks.length > 0) {
        this.#chunks.push(Buffer.from(chunk))
        bytes = this.#chunks.shift()
      }
      for (;;) {
        if (this.#copyBuffers) this.#_feed(bytes)
        else this.#_consumeChunk(bytes)
        if (this.#destroyed || this.#chunks.length === 0) break
        bytes = this.#chunks.shift()
      }
    } finally {
      this.#receiving = false
      this.#active--
      if (this.#destroyed && this.#active === 0) this.#_releaseCore()
    }
  }

  #_feed (bytes) {
    let feedError = null
    try {
      if (!this.#recvCore) this.#recvCore = Core.createInstance()
      if (this.#recvCore.blockFeed(bytes) !== 0) feedError = new Error('Block frame feed failed')
    } catch (err) {
      feedError = err
    }
    if (feedError) this.#stream.emit('error', feedError)
    else this.#_processBlocks()
  }

  // With copyBuffers:false decoded binary views point into the receive core's
  // WASM memory, so an incomplete block stays in JS: feeding it would grow WASM
  // memory and detach the previous block's views. The core owns framing and
  // reports how many more raw bytes it needs; feed exactly that much.
  #_consumeChunk (chunk) {
    let off = 0
    const len = chunk.length
    try {
      while (off < len && !this.#destroyed) {
        if (!this.#recvCore) this.#recvCore = Core.createInstance()
        const need = this.#recvCore.blockNeed()
        if (need === 0) {
          this.#_processBlocks()
          continue
        }
        const avail = len - off
        if (this.#fragLen === 0 && avail >= need) {
          const bytes = chunk.subarray(off, off + need)
          off += need
          this.#_feed(bytes)
          continue
        }
        if (this.#fragLen + avail < need) {
          this.#fragParts.push(Buffer.from(chunk.subarray(off)))
          this.#fragLen += avail
          return
        }
        const take = need - this.#fragLen
        const bytes = Buffer.allocUnsafe(need)
        let pos = 0
        for (let i = 0; i < this.#fragParts.length; i++) {
          const part = this.#fragParts[i]
          bytes.set(part, pos)
          pos += part.length
        }
        if (take > 0) bytes.set(chunk.subarray(off, off + take), pos)
        this.#fragParts.length = 0
        this.#fragLen = 0
        off += take
        this.#_feed(bytes)
      }
    } catch (err) {
      // A throwing 'error' listener leaves with the rest of this chunk unread.
      // Keep a copy so the next chunk can process it, as 0.2.8 does.
      if (!this.#destroyed && off < len) this.#chunks.unshift(Buffer.from(chunk.subarray(off)))
      throw err
    }
  }

  #_processBlocks() {
    for (;;) {
      let next
      try {
        next = this.#recvCore.blockNextBatch(this.#copyBuffers, this.#queue)
      } catch (err) {
        this.#stream.emit('error', err)
        return
      }
      if (next.needMore) break
      if (next.status !== 0) {
        // A corrupt block is skipped by the core; report it and keep decoding.
        this.#stream.emit('error', BaseFrameProcessor.decodeError(next.status))
        if (this.#destroyed) return
        continue
      }
      if (this.#destroyed) return
      if (next.failed) {
        this.#stream.emit('error', next.error)
        if (this.#destroyed) return
      } else if (next.errorStatus) {
        this.#stream.emit('error', BaseFrameProcessor.decodeError(next.errorStatus))
        if (this.#destroyed) return
      }
    }
  }

  // The core is busy while a getter or callback runs inside an encode. Encode a
  // nested write now in a spare core, then append its raw msgpack bytes in order.
  #_writeNested(values) {
    let item
    const promise = new Promise((resolve, reject) => { item = { fn: null, resolve, reject } })
    this.#deferred.push(item)
    let bytes = null
    let failed = false
    let failure = null
    let core = null
    let reusable = false
    try {
      core = Core.createInstance()
      reusable = true
      try {
        if (core.encodeValues(values).status !== 0) {
          failed = true
          failure = new Error('Serialization failed')
        }
      } catch (err) {
        failed = true
        failure = err
        if (Core.isTrapped(core)) reusable = false
      }
      if (reusable && core.seqPending() > 0) bytes = core.seqTakeRaw()
    } catch (err) {
      if (!failed || Core.isTrapped(core)) {
        failed = true
        failure = err
      }
      if (Core.isTrapped(core)) reusable = false
    } finally {
      if (core && reusable) Core.releaseInstance(core)
    }
    item.fn = () => this.#_appendNested(bytes, failed, failure)
    return promise
  }

  async #_appendNested(bytes, failed, failure) {
    if (this.#destroyed) throw new Error('Block frame stream destroyed')
    if (this.#coreResetPending) throw this.#coreResetPending
    if (bytes) {
      if (this.#core.hasPending()) this.#_commitPending()
      if (this.#core.seqAppendRaw(bytes) !== 0) throw new Error('Serialization failed')
      this.#encodedLen = this.#core.seqPending()
      this.#_resetFlushTimer()
      if (this.#encodedLen >= this.#blockSize) await this.#_flushNow()
    }
    if (failed) throw failure
  }

  #_defer(fn) {
    return new Promise((resolve, reject) => {
      this.#deferred.push({ fn, resolve, reject })
    })
  }

  #_drainDeferred() {
    if (this.#building || this.#draining || this.#deferred.length === 0) return
    this.#draining = true
    try {
      while (this.#deferred.length > 0) {
        const item = this.#deferred.shift()
        let result
        try {
          result = item.fn()
        } catch (e) {
          result = Promise.reject(e)
        }
        result.then(item.resolve, item.reject)
      }
    } finally {
      this.#draining = false
    }
  }

  read() { return this.#queue.read() }
  readV(count) { return this.#queue.readV(count) }

  #_consumeTimerError() {
    const err = this.#timerError
    this.#timerError = null
    return err
  }

  #_failSendCore(err) {
    this.#encodedLen = 0
    if (this.#draining) {
      if (!this.#coreResetPending) this.#coreResetPending = err
      return
    }
    this.#core = Core.createInstance()
  }

  #_applyPendingCoreReset() {
    if (!this.#coreResetPending) return
    this.#coreResetPending = null
    this.#encodedLen = 0
    this.#core = this.#destroyed && this.#active === 0 ? null : Core.createInstance()
  }

  #_commitPending() {
    let res
    try {
      res = this.#core.seqCommitPending()
    } catch (err) {
      this.#_failSendCore(err)
      throw err
    }
    this.#encodedLen = res.blockLen
    if (res.status !== 0) {
      const err = new Error('Serialization failed')
      this.#_failSendCore(err)
      throw err
    }
  }

  write(obj) {
    const timerError = this.#_consumeTimerError()
    if (timerError) return Promise.reject(timerError)
    if (this.#building || this.#draining) return this.#_writeNested([obj])
    return this.#_writeNow(obj)
  }

  async #_writeNow(obj) {
    if (this.#destroyed) throw new Error('Block frame stream destroyed')
    if (!this.#core) this.#core = Core.createInstance()
    this.#active++
    try {
      let bound
      this.#building = true
      try {
        bound = this.#core.seqAppend(obj)
      } finally {
        this.#building = false
      }
      if (this.#deferred.length > 0) this.#_drainDeferred()
      if (this.#coreResetPending) throw this.#coreResetPending
      if (this.#destroyed) throw new Error('Block frame stream destroyed')
      if (this.#encodedLen + bound >= this.#blockSize) {
        this.#_commitPending()
      }
      this.#_resetFlushTimer()
      if (this.#encodedLen >= this.#blockSize) {
        await this.flush()
      }
    } finally {
      this.#active--
      this.#_applyPendingCoreReset()
      if (this.#destroyed && this.#active === 0) this.#_releaseCore()
      this.#_drainDeferred()
      this.#_applyPendingCoreReset()
    }
  }

  writeV(dataArray) {
    const timerError = this.#_consumeTimerError()
    if (timerError) return Promise.reject(timerError)
    if (this.#building || this.#draining) return dataArray && dataArray.length > 0 ? this.#_writeNested(dataArray) : Promise.resolve()
    return this.#_writeVNow(dataArray)
  }

  async #_writeVNow(dataArray) {
    if (this.#destroyed) throw new Error('Block frame stream destroyed')
    if (!this.#core) this.#core = Core.createInstance()
    this.#active++
    try {
      if (this.#core.hasPending()) this.#_commitPending()
      if (dataArray && dataArray.length > 0) {
        let res
        let failed = false
        let failure = null
        this.#building = true
        try {
          res = this.#core.encodeValues(dataArray)
        } catch (e) {
          if (Core.isTrapped(this.#core)) this.#_failSendCore(e)
          else this.#encodedLen = this.#core.seqPending()
          failed = true
          failure = e
        } finally {
          this.#building = false
        }
        if (this.#deferred.length > 0) this.#_drainDeferred()
        if (this.#coreResetPending) throw this.#coreResetPending
        if (failed) throw failure
        this.#encodedLen = this.#core.seqPending()
        if (res.status !== 0) throw new Error('Serialization failed')
        if (res.over) this.#core.clearShapes()
        if (this.#destroyed) throw new Error('Block frame stream destroyed')
      }
      this.#_resetFlushTimer()
      if (this.#encodedLen >= this.#blockSize) {
        await this.flush()
      }
    } finally {
      this.#active--
      this.#_applyPendingCoreReset()
      if (this.#destroyed && this.#active === 0) this.#_releaseCore()
      this.#_drainDeferred()
      this.#_applyPendingCoreReset()
    }
  }

  flush() {
    const timerError = this.#_consumeTimerError()
    if (timerError) return Promise.reject(timerError)
    if (this.#building || this.#draining) return this.#_defer(() => this.#_flushNow())
    return this.#_flushNow()
  }

  async #_flushNow(fromTimer = false) {
    if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = null }
    if (this.#destroyed) return
    if (this.#core && this.#core.hasPending()) {
      try {
        this.#_commitPending()
      } catch (err) {
        if (fromTimer) this.#timerError = err
        throw err
      }
    }
    if (this.#encodedLen === 0) return

    let status
    try {
      status = this.#core.seqFlush()
    } catch (err) {
      this.#_failSendCore(err)
      if (fromTimer) this.#timerError = err
      throw err
    }
    if (status !== 0) {
      const err = new Error('LZ4 raw compression failed')
      this.#_failSendCore(err)
      if (fromTimer) this.#timerError = err
      throw err
    }
    this.#encodedLen = 0
    const output = Buffer.from(this.#core.outView())

    return new Promise((resolve, reject) => {
      this.#stream.write(output, (err) => err ? reject(err) : resolve())
    })
  }

  #_resetFlushTimer() {
    if (this.#flushInterval <= 0 || this.#destroyed) return
    if (this.#flushTimer) {
      this.#flushTimer.refresh()
    } else {
      this.#flushTimer = setTimeout(() => {
        this.#flushTimer = null
        this.#_flushNow(true).catch(() => {})
      }, this.#flushInterval)
    }
  }

  #_releaseCore() {
    if (this.#core) {
      Core.releaseInstance(this.#core)
      this.#core = null
    }
    if (this.#recvCore) {
      Core.releaseInstance(this.#recvCore)
      this.#recvCore = null
    }
  }

  destroy() {
    this.#destroyed = true
    if (this.#flushTimer) clearTimeout(this.#flushTimer)
    this.#flushTimer = null
    if (this.#active === 0) this.#_releaseCore()
    this.#chunks.length = 0
    this.#fragParts.length = 0
    this.#fragLen = 0
    this.#queue.clear()
  }

  unwrap() { return this.#stream }
}

module.exports = {
  loadStructures,
  saveStructures,
  FrameQueue,
  FrameStream,
  BlockFrameStream
}
