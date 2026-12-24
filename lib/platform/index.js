const Fs = require('fs')
const Os = require('os')
const Path = require('path')
const { attempt } = require('../utils/common')

const BaseFrameProcessor = require('../stream')
const Core = require('../core')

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
  #building = false
  #deferred = []
  #draining = false
  #emittingDecodeError = false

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
    this.#core = Core.createInstance()
    this.#recvCore = this.#copyBuffers ? this.#core : Core.createInstance()

    this.#stream.on('data', (chunk) => this.#_onData(chunk))
    this.#stream.on('end', () => this.#queue.drain(null))
    this.#stream.on('error', () => {
      if (!this.#emittingDecodeError) this.#queue.drain(null)
    })
    this.#stream.on('close', () => this.#queue.drain(null))
  }

  #_onData(chunk) {
    if (this.#destroyed || !chunk || chunk.length === 0) return
    this.#active++
    try {
      if (this.#core.hasPending()) this.#_commitPending()
      const status = this.#recvCore.blockFeed(chunk)
      if (status !== 0) {
        this.#stream.emit('error', new Error('Block frame feed failed'))
        return
      }
      this.#_processBlocks()
    } catch (err) {
      this.#stream.emit('error', err)
    } finally {
      this.#active--
      if (this.#destroyed && this.#active === 0) this.#_releaseCore()
    }
  }

  #_emitDecodeError(err) {
    this.#emittingDecodeError = true
    try {
      this.#stream.emit('error', err)
    } finally {
      this.#emittingDecodeError = false
    }
  }

  #_processBlocks() {
    for (;;) {
      const next = this.#recvCore.blockNextBatch(this.#copyBuffers)
      if (next.needMore) break
      if (next.status !== 0) {
        // A corrupt block is skipped by the core; report it and keep decoding.
        this.#_emitDecodeError(BaseFrameProcessor.decodeError(next.status))
        continue
      }
      const values = next.values
      for (let i = 0; i < values.length; i++) this.#queue.push(values[i])
      if (next.error) this.#_emitDecodeError(next.error)
      else if (next.errorStatus) this.#_emitDecodeError(BaseFrameProcessor.decodeError(next.errorStatus))
    }
  }

  #_snapshot(value) {
    const core = Core.createInstance()
    try {
      const res = core.encodeValue(value, 'seq')
      if (res.status !== 0) throw new Error('Serialization failed')
      const flushed = core.seqFlush()
      if (flushed !== 0) throw new Error('LZ4 raw compression failed')
      const frame = core.outView().slice()
      const fed = core.blockFeed(frame)
      if (fed !== 0) throw new Error('Snapshot failed')
      const batch = core.blockNextBatch(true)
      if (batch.needMore) throw new Error('Snapshot failed')
      if (batch.status !== 0) throw BaseFrameProcessor.decodeError(batch.status)
      if (batch.error) throw batch.error
      if (batch.errorStatus) throw BaseFrameProcessor.decodeError(batch.errorStatus)
      if (batch.values.length !== 1) throw new Error('Snapshot failed')
      return batch.values[0]
    } finally {
      Core.releaseInstance(core)
    }
  }

  #_deferWrite(obj) {
    let resolve, reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    const item = { fn: null, resolve, reject }
    this.#deferred.push(item)
    try {
      const snapshot = this.#_snapshot(obj)
      item.fn = () => this.#_writeNow(snapshot)
    } catch (err) {
      const index = this.#deferred.indexOf(item)
      if (index !== -1) this.#deferred.splice(index, 1)
      reject(err)
    }
    return promise
  }

  #_deferWriteV(dataArray) {
    if (!dataArray || dataArray.length === 0) return Promise.resolve()
    let resolve, reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    const item = { fn: null, resolve, reject }
    this.#deferred.push(item)
    const snapshots = []
    let failure = null
    for (let i = 0; i < dataArray.length; i++) {
      try {
        snapshots.push(this.#_snapshot(dataArray[i]))
      } catch (err) {
        failure = err
        break
      }
    }
    if (snapshots.length > 0) {
      item.fn = () => this.#_writeVNow(snapshots)
    } else {
      const index = this.#deferred.indexOf(item)
      if (index !== -1) this.#deferred.splice(index, 1)
    }
    if (failure) reject(failure)
    return promise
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

  #_commitPending() {
    const res = this.#core.seqCommitPending()
    this.#encodedLen = res.blockLen
    if (res.status !== 0) {
      throw new Error('Serialization failed')
    }
  }

  write(obj) {
    if (this.#building || this.#draining) return this.#_deferWrite(obj)
    return this.#_writeNow(obj)
  }

  async #_writeNow(obj) {
    if (this.#destroyed) throw new Error('Block frame stream destroyed')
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
      if (this.#destroyed && this.#active === 0) this.#_releaseCore()
      this.#_drainDeferred()
    }
  }

  writeV(dataArray) {
    if (this.#building || this.#draining) return this.#_deferWriteV(dataArray)
    return this.#_writeVNow(dataArray)
  }

  async #_writeVNow(dataArray) {
    if (this.#destroyed) throw new Error('Block frame stream destroyed')
    this.#active++
    try {
      if (this.#core.hasPending()) this.#_commitPending()
      if (dataArray && dataArray.length > 0) {
        let res
        let failure = null
        this.#building = true
        try {
          res = this.#core.encodeValues(dataArray)
        } catch (e) {
          this.#encodedLen = this.#core.seqPending()
          failure = e
        } finally {
          this.#building = false
        }
        if (this.#deferred.length > 0) this.#_drainDeferred()
        if (failure) throw failure
        this.#encodedLen = this.#core.seqPending()
        if (res.status !== 0) {
          throw new Error('Serialization failed')
        }
        if (res.over) this.#core.clearShapes()
        if (this.#destroyed) throw new Error('Block frame stream destroyed')
      }
      this.#_resetFlushTimer()
      if (this.#encodedLen >= this.#blockSize) {
        await this.flush()
      }
    } finally {
      this.#active--
      if (this.#destroyed && this.#active === 0) this.#_releaseCore()
      this.#_drainDeferred()
    }
  }

  flush() {
    if (this.#building || this.#draining) return this.#_defer(() => this.#_flushNow())
    return this.#_flushNow()
  }

  async #_flushNow() {
    if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = null }
    if (this.#destroyed) return
    if (this.#core.hasPending()) this.#_commitPending()
    if (this.#encodedLen === 0) return

    const status = this.#core.seqFlush()
    if (status !== 0) {
      throw new Error('LZ4 raw compression failed')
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
        this.flush().catch(() => {})
      }, this.#flushInterval)
    }
  }

  #_releaseCore() {
    if (!this.#core) return
    if (this.#copyBuffers) Core.releaseInstance(this.#core)
    this.#core = null
    this.#recvCore = null
  }

  destroy() {
    this.#destroyed = true
    if (this.#flushTimer) clearTimeout(this.#flushTimer)
    this.#flushTimer = null
    if (this.#active === 0) this.#_releaseCore()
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
