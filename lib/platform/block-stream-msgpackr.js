'use strict'

const Core = require('../core')
const { FrameQueue } = require('./index')

function copySharedRow (structure, index, useTwoByteRecords) {
  // Keep key names only so decoder reader caches never leak between tables.
  const copy = structure.slice()
  copy.isShared = true
  if (useTwoByteRecords && index >= 32) copy.highByte = (index - 32) >> 5
  return copy
}

function copySharedPrefix (structures, length, useTwoByteRecords) {
  const copy = new Array(length)
  for (let i = 0; i < length; i++) {
    const structure = structures[i]
    if (structure !== undefined) copy[i] = copySharedRow(structure, i, useTwoByteRecords)
  }
  return copy
}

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
  #callerStructures = null
  #maxSharedStructures = 0
  #useTwoByteRecords = false
  #outboundSharedLength = 0
  #inboundSharedLength = 0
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
    const suppliedStructures = packrOptions.structures
    const unpackrOptions = { copyBuffers: true, ...packrOptions, sequential: true }
    let packrOptionsWithStructures
    if (Array.isArray(suppliedStructures)) {
      // Sequential record state is private per stream and per direction.
      // Caller structures hold only the agreed shared prefix; Packr and
      // Unpackr copy rows into separate tables so transitions, own records,
      // reader caches and receive-side definitions cannot leak through options.
      let maxSharedStructures = packrOptions.maxSharedStructures
      if (maxSharedStructures == null) maxSharedStructures = 32
      let maxOwnStructures = packrOptions.maxOwnStructures
      if (maxOwnStructures == null) maxOwnStructures = 32
      const useTwoByteRecords = maxSharedStructures > 32 || maxSharedStructures + maxOwnStructures > 64
      let sharedLength = suppliedStructures.sharedLength
      if (sharedLength == null) sharedLength = suppliedStructures.length
      if (!(sharedLength > 0)) sharedLength = 0
      if (sharedLength > suppliedStructures.length) sharedLength = suppliedStructures.length
      const inboundLength = Math.max(0, Math.min(sharedLength, maxSharedStructures))
      const outboundStructures = copySharedPrefix(suppliedStructures, sharedLength, useTwoByteRecords)
      const inboundStructures = copySharedPrefix(suppliedStructures, inboundLength, useTwoByteRecords)
      suppliedStructures.sharedLength = sharedLength
      this.#callerStructures = suppliedStructures
      this.#maxSharedStructures = maxSharedStructures
      this.#useTwoByteRecords = useTwoByteRecords
      this.#outboundSharedLength = sharedLength
      this.#inboundSharedLength = inboundLength
      packrOptionsWithStructures = { ...packrOptions, structures: outboundStructures, sequential: true }
      unpackrOptions.structures = inboundStructures
    } else {
      packrOptionsWithStructures = { ...packrOptions, sequential: true }
    }
    this.#packr = new MP.Packr(packrOptionsWithStructures)
    this.#unpackr = new MP.Unpackr(unpackrOptions)
    this.#core = Core.createInstance()

    this.#stream.on('data', (chunk) => this.#_onData(chunk))
    this.#stream.on('end', () => this.#queue.drain(null))
    this.#stream.on('error', () => this.#queue.drain(null))
    this.#stream.on('close', () => this.#queue.drain(null))
  }

  #_callerSharedLength () {
    const structures = this.#callerStructures
    if (structures === null) return 0
    let length = structures.sharedLength
    if (length == null) length = structures.length
    if (!(length > 0)) return 0
    return length > structures.length ? structures.length : length
  }

  #_syncOutboundStructures () {
    const source = this.#callerStructures
    if (source === null) return
    const target = this.#packr.structures
    if (!target) return
    const length = this.#_callerSharedLength()
    const previous = this.#outboundSharedLength
    if (length === previous) return
    if (length < previous) {
      target.length = 0
      for (let i = 0; i < length; i++) {
        const structure = source[i]
        if (structure !== undefined) target[i] = copySharedRow(structure, i, this.#useTwoByteRecords)
      }
      target.length = length
      target.sharedLength = length
      target.nextId = length + 0x40
      target.nextOwnId = undefined
      target.transitions = null
      this.#packr.lastNamedStructuresLength = length
      this.#outboundSharedLength = length
      return
    }
    for (let i = previous; i < length; i++) {
      const structure = source[i]
      if (structure === undefined) delete target[i]
      else target[i] = copySharedRow(structure, i, this.#useTwoByteRecords)
    }
    if (target.length < length) target.length = length
    target.sharedLength = length
    target.transitions = null
    this.#outboundSharedLength = length
  }

  #_rollbackOutboundStructures (structures, sharedLength) {
    if (!structures) return
    structures.length = sharedLength
    structures.sharedLength = sharedLength
    structures.nextId = sharedLength + 0x40
    structures.nextOwnId = undefined
    structures.transitions = null
    this.#packr.lastNamedStructuresLength = sharedLength
  }

  #_commitSharedStructures (structures, previousLength) {
    const caller = this.#callerStructures
    if (caller === null || !structures) return
    const length = structures.sharedLength || 0
    if (length <= previousLength) return
    for (let i = previousLength; i < length; i++) {
      const structure = structures[i]
      if (structure !== undefined) caller[i] = copySharedRow(structure, i, this.#useTwoByteRecords)
    }
    if (caller.length < length) caller.length = length
    caller.sharedLength = length
    this.#outboundSharedLength = length
  }

  #_appendPacked (obj) {
    const packr = this.#packr
    this.#_syncOutboundStructures()
    const structures = packr.structures
    const sharedLength = structures ? structures.sharedLength || 0 : 0
    try {
      const packed = Core.packNested(packr, obj)
      const bytes = packed instanceof Uint8Array ? packed : new Uint8Array(packed)
      const ptr = this.#core.writeInput(bytes)
      const status = this.#core.exp.js_seq_append_raw(ptr, bytes.length) >>> 0
      this.#core.sync()
      if (status !== 0) throw new Error('Serialization failed')
    } catch (err) {
      // A failed pack can register record shapes before a getter throws.
      // Restore only this stream's private outbound table to its committed
      // shared prefix; caller shared entries, inbound definitions and queued
      // bytes stay intact, and later packs re-emit definitions.
      this.#_rollbackOutboundStructures(structures, sharedLength)
      throw err
    }
    this.#_commitSharedStructures(structures, sharedLength)
  }

  async write (obj) {
    this.#_appendPacked(obj)
    this.#_resetFlushTimer()
    if (this.#core.seqPending() >= this.#blockSize) {
      await this.flush()
    }
  }

  async writeV (dataArray) {
    let failed = false
    let failure
    try {
      for (let i = 0; i < dataArray.length; i++) {
        this.#_appendPacked(dataArray[i])
      }
    } catch (err) {
      failed = true
      failure = err
    }
    if (this.#core !== null && this.#core.seqPending() > 0) {
      this.#_resetFlushTimer()
      if (this.#core.seqPending() >= this.#blockSize) {
        try {
          await this.flush()
        } catch (err) {
          if (!failed) {
            failed = true
            failure = err
          }
        }
      }
    }
    if (failed) throw failure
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

  #_syncInboundStructures () {
    const source = this.#callerStructures
    if (source === null) return
    const target = this.#unpackr.structures
    if (!target) return
    let length = this.#_callerSharedLength()
    if (length > this.#maxSharedStructures) length = Math.max(0, this.#maxSharedStructures)
    const previous = this.#inboundSharedLength
    if (length === previous) return
    if (length > previous) {
      for (let i = previous; i < length; i++) {
        const structure = source[i]
        if (structure === undefined) delete target[i]
        else target[i] = copySharedRow(structure, i, this.#useTwoByteRecords)
      }
      if (target.length < length) target.length = length
    } else {
      for (let i = length; i < previous; i++) delete target[i]
    }
    target.sharedLength = length
    this.#inboundSharedLength = length
  }

  #_processBlocks () {
    for (;;) {
      const res = this.#core.exp.js_block_next_raw() >>> 0
      this.#core.sync()
      if (res === 0) break
      if (res !== 1) throw new Error('Block frame decode failed')
      this.#_syncInboundStructures()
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
