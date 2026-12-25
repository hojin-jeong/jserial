'use strict'

const Core = require('./core')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')
const STREAM_CORE_UNPACKER = Symbol.for('jserial.coreStreamUnpacker')
const MAX_FRAME_SIZE = 64 * 1024 * 1024
const E_LZ4 = 6
const E_HEADER = 7
const E_NEED_SHARED = 10
const E_ALLOC = 12

// One idle receive core is shared by all frame processors and handed over
// without a reset, so its shape and constructor caches survive across chunks.
let idleReceiveCore = null

function acquireReceiveCore () {
  const core = idleReceiveCore
  if (core !== null) {
    idleReceiveCore = null
    return core
  }
  return Core.createInstance()
}

// Keep the receive core only when it is healthy, owns no handed-out views and
// stayed under the pooled-memory limit. Otherwise drop it with the stream.
function releaseReceiveCore (core) {
  if (Core.isTrapped(core) || core.handedOutViews || core.memory.buffer.byteLength > Core.MAX_POOLED_MEMORY) return
  if (idleReceiveCore === null) idleReceiveCore = core
  else Core.releaseInstance(core)
}

function decodeError (status) {
  switch (status) {
    case 2: return new Error('Unexpected end of MessagePack data')
    case 3: return new Error('Invalid extension data')
    case 4: return new Error('Invalid record structure')
    case 5: return new Error('Invalid UTF-8 string')
    case 9: return new Error('Invalid record structure')
    case 11: return new Error('Unsupported type')
    case 13: return new Error('Invalid record structure')
    case 14: return new Error('Data read, but end of buffer not reached')
    default: return new Error(`Invalid MessagePack data (status ${status})`)
  }
}

function frameError (status) {
  if (status === E_HEADER) return new Error('Buffer size is Wrong')
  if (status === E_LZ4 || status === E_ALLOC) return new Error('Decompression failed')
  if (status === E_NEED_SHARED) return new Error('Shared structures are missing')
  return decodeError(status)
}

class BaseFrameProcessor {
  #serializer
  #unpacker = null
  #core = null
  #coreDecode = false
  #copyBuffers = false
  #receiving = false
  #deferred = []

  /** Maximum allowed frame payload size (64MB) */
  static MAX_FRAME_SIZE = MAX_FRAME_SIZE

  constructor (serializer) {
    this.#serializer = serializer
    if (serializer && typeof serializer[STREAM_UNPACKER] === 'function' && typeof serializer.deserializeTo === 'function') {
      this.#unpacker = serializer[STREAM_UNPACKER]()
      if (this.#unpacker === STREAM_CORE_UNPACKER) {
        this.#coreDecode = true
        this.#copyBuffers = true
      }
    }
  }

  #acquireCore () {
    const core = this.#core
    if (core) {
      this.#core = null
      return core
    }
    return acquireReceiveCore()
  }

  // Give the core back as soon as no incomplete frame is buffered. A trapped
  // instance is dropped and never reused.
  #settleCore (core) {
    if (Core.isTrapped(core)) return
    if (core.framePending() === 0) releaseReceiveCore(core)
    else this.#core = core
  }

  // Parse jserial header: [n0][n1][s0...][s1...][data]
  parseHeader (buffer, offset = 0) {
    const held = this.#core
    const core = held || acquireReceiveCore()
    let total
    try {
      total = core.frameHeaderLength(buffer, offset, MAX_FRAME_SIZE)
    } catch (err) {
      if (held === core) {
        if (Core.isTrapped(core)) this.#core = null
      } else {
        releaseReceiveCore(core)
      }
      throw err
    }
    if (!held) releaseReceiveCore(core)
    if (total === 0) return null
    if (total === 0xffffffff) {
      throw new RangeError(`Frame payload too large (max ${MAX_FRAME_SIZE} bytes)`)
    }
    return total
  }

  processChunk (chunk) {
    const frames = []
    if (!chunk || chunk.length === 0) return frames
    // A callback can feed this same processor while it is decoding; queue the
    // nested chunk so every frame keeps its wire order.
    if (this.#receiving) {
      // The transport may reuse its chunk once this callback returns.
      this.#deferred.push(new Uint8Array(chunk))
      return frames
    }
    this.#receiving = true
    try {
      let current = chunk
      for (;;) {
        const core = this.#acquireCore()
        try {
          this.#drainFrames(core, current, frames)
        } finally {
          this.#settleCore(core)
        }
        if (this.#deferred.length === 0) break
        current = this.#deferred.shift()
      }
    } catch (err) {
      this.#deferred.length = 0
      throw err
    } finally {
      this.#receiving = false
    }
    return frames
  }

  #drainFrames (core, chunk, frames) {
    const status = core.frameFeed(chunk)
    if (status !== 0) throw frameError(status)
    for (;;) {
      if (this.#coreDecode) {
        const next = core.frameNext(this.#copyBuffers, MAX_FRAME_SIZE)
        if (next.needMore) break
        if (next.tooLarge) {
          throw new RangeError(`Frame payload too large (max ${MAX_FRAME_SIZE} bytes)`)
        }
        if (next.status !== 0) throw frameError(next.status)
        if (next.value instanceof Error) throw next.value
        frames.push(next.value)
      } else {
        const next = core.frameNextRaw(MAX_FRAME_SIZE)
        if (next.needMore) break
        if (next.tooLarge) {
          throw new RangeError(`Frame payload too large (max ${MAX_FRAME_SIZE} bytes)`)
        }
        if (next.status !== 0) throw frameError(next.status)
        const deserialized = this.#unpacker
          ? this.#serializer.deserializeTo(this.#unpacker, next.bytes)
          : this.#serializer.deserializeView(next.bytes)
        if (deserialized instanceof Error) throw deserialized
        frames.push(deserialized)
      }
    }
  }
}

BaseFrameProcessor.decodeError = decodeError

module.exports = BaseFrameProcessor
