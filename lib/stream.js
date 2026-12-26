'use strict'

const Core = require('./core')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')
const STREAM_CORE_UNPACKER = Symbol.for('jserial.coreStreamUnpacker')
const STREAM_USES_CORE = Symbol.for('jserial.streamUsesCore')
// Two length bytes and two sizes of at most 8 bytes.
const MAX_HEADER_SIZE = 18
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

function tooLarge () {
  return new RangeError(`Frame payload too large (max ${MAX_FRAME_SIZE} bytes)`)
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
  #explicitCopy = false
  #receiving = false
  #deferred = []

  /** Maximum allowed frame payload size (64MB) */
  static MAX_FRAME_SIZE = MAX_FRAME_SIZE

  constructor (serializer) {
    this.#serializer = serializer
    if (serializer && typeof serializer[STREAM_UNPACKER] === 'function' && typeof serializer.deserializeTo === 'function') {
      this.#unpacker = serializer[STREAM_UNPACKER]()
      this.#coreDecode = this.#unpacker === STREAM_CORE_UNPACKER
      // The serializer's own copyBuffers setting applies.
      this.#explicitCopy = this.#unpacker === null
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
      throw tooLarge()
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
    let coreDecode = this.#coreDecode
    if (!coreDecode) {
      const usesCore = this.#explicitCopy && this.#serializer[STREAM_USES_CORE]?.()
      if (core.framePending() === 0) {
        const length = chunk.length
        const used = this.#decodeWhole(core, chunk, frames, usesCore)
        if (used === length) return
        if (used > 0) chunk = chunk.subarray(used)
      }
      coreDecode = usesCore
    }
    const status = core.frameFeed(chunk)
    if (status !== 0) throw frameError(status)
    for (;;) {
      // The caller gets these values after the whole chunk is decoded, so they
      // own their bytes even with copyBuffers: false.
      const next = coreDecode ? core.frameNext(true, MAX_FRAME_SIZE) : core.frameNextRaw(MAX_FRAME_SIZE)
      if (next.needMore) break
      if (next.tooLarge) throw tooLarge()
      if (next.status !== 0) throw frameError(next.status)
      const value = coreDecode ? next.value : this.#decode(next.bytes)
      if (value instanceof Error) throw value
      frames.push(value)
    }
  }

  // Decode the complete frames of a chunk without buffering them, and return their
  // length. With onlySingle, do so only when the chunk is exactly one frame.
  #decodeWhole (core, chunk, frames, onlySingle) {
    // A chunk in the serializer's memory can be gone once it is decoded.
    const length = chunk.length
    let at = 0
    while (at < length) {
      const total = core.frameHeaderLength(chunk.subarray(at, at + MAX_HEADER_SIZE), 0, MAX_FRAME_SIZE)
      if (total === 0xffffffff) throw tooLarge()
      const end = at + total
      if (total === 0 || end > length || (onlySingle && end !== length)) break
      const value = this.#decode(chunk.subarray(at, end))
      if (value instanceof Error) throw value
      frames.push(value)
      at = end
    }
    return at
  }

  #decode (bytes) {
    return this.#unpacker
      ? this.#serializer.deserializeTo(this.#unpacker, bytes)
      : this.#serializer.deserializeView(bytes)
  }
}

BaseFrameProcessor.decodeError = decodeError

module.exports = BaseFrameProcessor
