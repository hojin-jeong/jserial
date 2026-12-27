'use strict'

const Core = require('../core')
const { FrameQueue } = require('./index')

/**
 * BlockFrameStream fallback for msgpackr-only `packrOptions`.
 * msgpackr performs message packing/unpacking; the Rust core still owns LZ4
 * compression, block framing and the block queue framing via ABI calls.
 */
class MsgpackrBlockFrameStream {
  #stream
  #core
  #packr
  #unpackr
  #blockSize
  #flushInterval
  #flushTimer = null
  #queue = new FrameQueue()
  #destroyed = false

  constructor (stream, options = {}) {
    const {
      blockSize = 64 * 1024,
      flushInterval = 10,
      packrOptions = {}
    } = options

    this.#stream = stream
    this.#blockSize = blockSize
    this.#flushInterval = flushInterval

    const MP = Core.loadMsgPackr()
    this.#packr = new MP.Packr({ ...packrOptions, sequential: true })
    this.#unpackr = new MP.Unpackr({ copyBuffers: true, ...packrOptions, sequential: true })
    this.#core = Core.createInstance()

    this.#stream.on('data', (chunk) => this.#_onData(chunk))
    this.#stream.on('end', () => this.#queue.drain(null))
    this.#stream.on('error', () => this.#queue.drain(null))
    this.#stream.on('close', () => this.#queue.drain(null))
  }

  #_appendPacked (obj) {
    let packed
    Core.nesting.msgpackr++
    try {
      packed = this.#packr.pack(obj)
    } finally {
      Core.nesting.msgpackr--
    }
    const bytes = packed instanceof Uint8Array ? packed : new Uint8Array(packed)
    const ptr = this.#core.writeInput(bytes)
    const status = this.#core.exp.js_seq_append_raw(ptr, bytes.length) >>> 0
    this.#core.sync()
    if (status !== 0) throw new Error('Serialization failed')
  }

  async write (obj) {
    this.#_appendPacked(obj)
    this.#_resetFlushTimer()
    if (this.#core.seqPending() >= this.#blockSize) {
      await this.flush()
    }
  }

  async writeV (dataArray) {
    for (let i = 0; i < dataArray.length; i++) {
      this.#_appendPacked(dataArray[i])
    }
    this.#_resetFlushTimer()
    if (this.#core.seqPending() >= this.#blockSize) {
      await this.flush()
    }
  }

  async flush () {
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer)
      this.#flushTimer = null
    }
    if (this.#destroyed || this.#core.seqPending() === 0) return

    const status = this.#core.seqFlush()
    if (status !== 0) throw new Error('LZ4 raw compression failed')
    this.#core.sync()
    const output = Buffer.from(this.#core.outView())

    return new Promise((resolve, reject) => {
      this.#stream.write(output, (err) => err ? reject(err) : resolve())
    })
  }

  #_resetFlushTimer () {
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

  #_onData (chunk) {
    if (this.#destroyed || !chunk || chunk.length === 0) return
    try {
      const status = this.#core.blockFeed(chunk)
      if (status !== 0) {
        this.#stream.emit('error', new Error('Block frame feed failed'))
        return
      }
      this.#_processBlocks()
    } catch (err) {
      this.#stream.emit('error', err)
    }
  }

  #_processBlocks () {
    for (;;) {
      const res = this.#core.exp.js_block_next_raw() >>> 0
      this.#core.sync()
      if (res === 0) break
      if (res !== 1) throw new Error('Block frame decode failed')
      const block = Buffer.from(this.#core.outView())
      Core.nesting.copying++
      try {
        this.#unpackr.unpackMultiple(block, (val) => {
          this.#queue.push(val)
        })
      } finally {
        Core.nesting.copying--
      }
    }
  }

  read () { return this.#queue.read() }
  readV (count) { return this.#queue.readV(count) }

  destroy () {
    this.#destroyed = true
    if (this.#flushTimer) {
      clearTimeout(this.#flushTimer)
      this.#flushTimer = null
    }
    this.#core = null
    this.#queue.clear()
  }

  unwrap () { return this.#stream }
}

module.exports = MsgpackrBlockFrameStream
