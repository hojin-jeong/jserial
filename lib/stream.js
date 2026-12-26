'use strict'

const Core = require('./core')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')
const STREAM_CORE_UNPACKER = Symbol.for('jserial.coreStreamUnpacker')
const STREAM_USES_CORE = Symbol.for('jserial.streamUsesCore')
const STREAM_CORE_BUFFER = Symbol.for('jserial.coreMemoryBuffer')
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

// Total size of the frame at offset in a complete chunk, 0 when the header
// or payload is not all here yet, -1 when the payload exceeds the maximum.
function jsFrameTotal (buffer, offset) {
  const avail = buffer.length - offset
  if (avail < 2) return 0
  const n0 = buffer[offset]
  const n1 = buffer[offset + 1]
  const header = 2 + n0 + n1
  if (avail < header) return 0
  let dataSize = 0
  for (let i = 0; i < n1; i++) {
    dataSize = dataSize * 256 + buffer[offset + 2 + n0 + i]
    if (dataSize > MAX_FRAME_SIZE) return -1
  }
  return header + dataSize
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
  #ownSerializer = false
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
      this.#ownSerializer = typeof serializer[STREAM_USES_CORE] === 'function'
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
        if (this.#core === null && this.#tryDirectChunk(current, frames)) {
          // Complete frames from our fallback serializer need no receive core.
        } else {
          const core = this.#acquireCore()
          try {
            this.#drainFrames(core, current, frames)
          } finally {
            this.#settleCore(core)
          }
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

  #tryDirectChunk (chunk, frames) {
    if (this.#coreDecode) return false
    if (this.#unpacker === null || this.#unpacker === STREAM_CORE_UNPACKER) return false
    if (this.#serializer[STREAM_USES_CORE]?.() !== false) return false
    const first = jsFrameTotal(chunk, 0)
    if (first < 0) throw tooLarge()
    if (first === 0) return false
    if (this.#ownSerializer && first === chunk.length) {
      frames.push(this.#decode(chunk))
      return true
    }
    if (first > chunk.length) return false
    let offset = first
    while (offset < chunk.length) {
      const total = jsFrameTotal(chunk, offset)
      if (total < 0) throw tooLarge()
      if (total === 0 || offset + total > chunk.length) return false
      offset += total
    }
    const owned = this.#serializer[STREAM_CORE_BUFFER]?.(chunk.buffer) ? new Uint8Array(chunk) : chunk
    offset = 0
    while (offset < owned.length) {
      const total = jsFrameTotal(owned, offset)
      frames.push(this.#decode(owned.subarray(offset, offset + total)))
      offset += total
    }
    return true
  }

  #drainFrames (core, chunk, frames) {
    let coreDecode = this.#coreDecode
    if (!coreDecode) {
      const pending = core.framePending()
      // A chunk that is exactly one frame needs no buffering. Any other chunk is
      // buffered before the first decode, which can change the chunk's memory.
      // Core-path serializers keep the WASM header parse; fallback serializers
      // (whose frames are decoded straight from the chunk below) use the
      // equivalent JS parse.
      const first = pending === 0
        ? (this.#serializer[STREAM_USES_CORE]?.() === false
          ? jsFrameTotal(chunk, 0)
          : core.frameHeaderLength(chunk.subarray(0, MAX_HEADER_SIZE), 0, MAX_FRAME_SIZE))
        : 0
      if (this.#ownSerializer && first === chunk.length) {
        frames.push(this.#decode(chunk))
        return
      }
      coreDecode = this.#explicitCopy && this.#serializer[STREAM_USES_CORE]?.()
      if (!coreDecode && pending === 0 && this.#unpacker !== STREAM_CORE_UNPACKER) {
        if (this.#unpacker === null && this.#serializer[STREAM_USES_CORE]?.() === false) {
          const unpacker = this.#serializer[STREAM_UNPACKER]?.()
          if (unpacker && unpacker !== STREAM_CORE_UNPACKER) this.#unpacker = unpacker
        }
      }
      if (!coreDecode && pending === 0 && this.#unpacker !== null && this.#unpacker !== STREAM_CORE_UNPACKER) {
        // Decode complete frames straight from the chunk instead of copying
        // them through the receive core. A chunk living in any memory of the
        // serializer's cores is copied first, because a decode may grow that
        // memory and detach it. A partial tail at the end still goes through
        // the receive core below.
        const owned = this.#serializer[STREAM_CORE_BUFFER]?.(chunk.buffer) ? new Uint8Array(chunk) : chunk
        let offset = 0
        while (offset < owned.length) {
          const total = offset === 0 ? first : jsFrameTotal(owned, offset)
          if (total < 0) throw tooLarge()
          if (total === 0 || offset + total > owned.length) break
          frames.push(this.#decode(owned.subarray(offset, offset + total)))
          offset += total
        }
        if (offset === owned.length) return
        chunk = owned.subarray(offset)
      }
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
      if (next.value instanceof Error) throw next.value
      frames.push(coreDecode ? next.value : this.#decode(next.bytes))
    }
  }

  #decode (bytes) {
    const value = this.#unpacker
      ? this.#serializer.deserializeTo(this.#unpacker, bytes)
      : this.#serializer.deserializeView(bytes)
    if (value instanceof Error) throw value
    return value
  }
}

BaseFrameProcessor.decodeError = decodeError

module.exports = BaseFrameProcessor
