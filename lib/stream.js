'use strict'

const Core = require('./core')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')
const STREAM_CORE_UNPACKER = Symbol.for('jserial.coreStreamUnpacker')
const MAX_FRAME_SIZE = 64 * 1024 * 1024
const E_LZ4 = 6
const E_HEADER = 7
const E_NEED_SHARED = 10
const E_ALLOC = 12

function isRuntimeError (err) {
  return (typeof WebAssembly !== 'undefined' && WebAssembly.RuntimeError && err instanceof WebAssembly.RuntimeError) ||
    (err !== null && typeof err === 'object' && err.name === 'RuntimeError')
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

  #ensureCore () {
    if (!this.#core) this.#core = Core.createInstance()
    return this.#core
  }

  // Parse jserial header: [n0][n1][s0...][s1...][data]
  parseHeader (buffer, offset = 0) {
    let core
    try {
      core = this.#ensureCore()
      const total = core.frameHeaderLength(buffer, offset, MAX_FRAME_SIZE)
      if (total === 0) return null
      if (total === 0xffffffff) {
        throw new RangeError(`Frame payload too large (max ${MAX_FRAME_SIZE} bytes)`)
      }
      return total
    } catch (err) {
      if (isRuntimeError(err)) this.#core = null
      throw err
    }
  }

  processChunk (chunk) {
    const frames = []
    if (!chunk || chunk.length === 0) return frames
    let core
    try {
      core = this.#ensureCore()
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
      return frames
    } catch (err) {
      if (isRuntimeError(err)) this.#core = null
      throw err
    }
  }
}

BaseFrameProcessor.decodeError = decodeError

module.exports = BaseFrameProcessor
