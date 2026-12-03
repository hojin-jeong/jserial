'use strict'

const MsgPackr = require('msgpackr')
const LZ4 = require('./lz4')
const Utility = require('./utility')
const Platform = require('./platform')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')
const allocBytes = (size) => typeof Buffer !== 'undefined'
    ? Buffer.allocUnsafe(size)
    : new Uint8Array(size)

class JsonSerializer {
    #lz4 = null
    #srcPtr = 0
    #srcCap = 0
    #dstPtr = 0
    #dstCap = 0
    #srcBuf = null
    #dstView = null
    #packBuf = null
    #lastStart = 0
    #lastSize = 0
    #dstFullBuf = null

    #namespace
    #packerOptions
    #defaultPacker
    #dictionaryPacker
    #defaultPackerExposed = false

    static MAX_HEADER_RESERVE = 10

    constructor (opts = {}) {
        if (typeof opts === 'string') {
            opts = { namespace: opts }
        }
        this.#namespace = opts.namespace
        this.#packerOptions = {
            mapsAsObjects: true,
            variableMapSize: false,
            moreTypes: true,
            bundleStrings: false,
            ...opts.options
        }
        this.#defaultPacker = new MsgPackr.Packr(this.#packerOptions)
        this.#dictionaryPacker = null

        this.#lz4 = LZ4.createInstance()
        this.#_allocSrc(65536)
        this.#_allocDst(65536)
    }

    get defaultPacker () {
        this.#defaultPackerExposed = true
        this.#defaultPacker.useBuffer(this.#_ensurePackBuf())
        return this.#defaultPacker
    }
    get dictionaryPacker () { return this.#_ensureDictionaryPacker() }

    #_ensurePackBuf () {
        if (!this.#packBuf) {
            this.#packBuf = allocBytes(65536)
        }
        return this.#packBuf
    }

    #_getStructures () {
        const rawBuffer = Platform.loadStructures(this.#namespace)
        if (rawBuffer) {
            return this.#_deserializeWithPacker(this.#defaultPacker, rawBuffer)
        }
        return []
    }

    #_saveStructures (structures) {
        this.#defaultPacker.useBuffer(this.#_ensurePackBuf())
        const packed = this.#defaultPacker.pack(structures)
        const s0 = packed.length

        this.#_ensureSrc(s0)
        this.#srcBuf.set(packed)
        const MAX_HEADER = JsonSerializer.MAX_HEADER_RESERVE
        // lz4_flex::block::compress_into max output size: 16 + 4 + floor(srcLen * 110 / 100)
        const lz4FlexBound = 20 + s0 + Math.floor(s0 / 10)
        this.#_ensureDst(MAX_HEADER + lz4FlexBound)
        const rv = this.#lz4.CompressWithHeader(
            this.#srcPtr, s0, this.#dstPtr, this.#dstCap
        )
        if (rv === 0) return
        const headerStart = rv & 0x1F
        const totalSize = rv >>> 5
        const result = Utility.toBuffer(this.#dstView.slice(headerStart, headerStart + totalSize))
        Platform.saveStructures(this.#namespace, result)
    }

    #_ensureDictionaryPacker() {
        if (!this.#dictionaryPacker) {
            this.#dictionaryPacker = new MsgPackr.Packr({
                getStructures: this.#_getStructures.bind(this),
                saveStructures: this.#_saveStructures.bind(this),
                ...this.#packerOptions
            })
        }
        return this.#dictionaryPacker
    }

    #_allocSrc(newCap) {
        if (this.#srcPtr) this.#lz4.Free(this.#srcPtr, this.#srcCap)
        this.#srcCap = newCap
        this.#srcPtr = this.#lz4.Alloc(newCap)
        this.#_rebuildSrcView()
    }

    #_allocDst(newCap) {
        if (this.#dstPtr) this.#lz4.Free(this.#dstPtr, this.#dstCap)
        this.#dstCap = newCap
        this.#dstPtr = this.#lz4.Alloc(newCap)
        this.#_rebuildDstView()
    }

    #_rebuildSrcView() {
        const u8 = this.#lz4.U8(this.#srcPtr, this.#srcCap)
        this.#srcBuf = typeof Buffer !== 'undefined'
            ? Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)
            : u8
    }

    #_rebuildDstView() {
        this.#dstView = this.#lz4.U8(this.#dstPtr, this.#dstCap)
        this.#dstFullBuf = null
    }

    #_ensureSrc(needed) {
        if (needed > this.#srcCap) {
            let newCap = this.#srcCap
            while (newCap < needed) newCap *= 2
            this.#_allocSrc(newCap)
        } else if (this.#srcBuf.buffer.byteLength === 0) {
            this.#_rebuildSrcView()
        }
    }

    #_ensureDst(needed) {
        if (needed > this.#dstCap) {
            let newCap = this.#dstCap
            while (newCap < needed) newCap *= 2
            this.#_allocDst(newCap)
        } else if (this.#dstView.buffer.byteLength === 0) {
            this.#_rebuildDstView()
        }
    }

    // Whole-dst Buffer view avoids subarray allocation so msgpackr caches DataView across sizes
    #_getDstFullBuffer() {
        if (!this.#dstFullBuf || this.#dstFullBuf.buffer !== this.#dstView.buffer) {
            this.#dstFullBuf = typeof Buffer !== 'undefined'
                ? Buffer.from(this.#dstView.buffer, this.#dstView.byteOffset, this.#dstView.byteLength)
                : this.#dstView
        }
        return this.#dstFullBuf
    }

    #_serializeWithPacker (packer, json) {
        // defaultPacker writes straight into WASM src; dictionary packer uses #packBuf because
        // saveStructures re-enters #_saveStructures and overwrites #srcBuf.
        const direct = packer === this.#defaultPacker
        // Rebuild view if WASM memory.grow detached the previous ArrayBuffer
        if (direct && this.#srcBuf.buffer.byteLength === 0) this.#_rebuildSrcView()
        let packed
        if (direct) {
            packer.useBuffer(this.#srcBuf)
            if (this.#defaultPackerExposed) {
                try {
                    packed = packer.pack(json)
                } finally {
                    // Restore target so defaultPacker.pack() views never alias WASM memory
                    packer.useBuffer(this.#_ensurePackBuf())
                }
            } else {
                packed = packer.pack(json)
            }
        } else {
            packer.useBuffer(this.#_ensurePackBuf())
            packed = packer.pack(json)
        }
        const s0 = packed.length

        if (!direct || packed.buffer !== this.#srcBuf.buffer || packed.byteOffset !== this.#srcBuf.byteOffset) {
            if (!direct && s0 > this.#packBuf.length) {
                this.#packBuf = allocBytes(s0 * 2)
            }
            this.#_ensureSrc(s0)
            this.#srcBuf.set(packed)
        }

        const MAX_HEADER = JsonSerializer.MAX_HEADER_RESERVE
        const lz4FlexBound = 20 + s0 + Math.floor(s0 / 10)
        this.#_ensureDst(MAX_HEADER + lz4FlexBound)
        const rv = this.#lz4.CompressWithHeader(
            this.#srcPtr, s0, this.#dstPtr, this.#dstCap
        )
        if (rv === 0) return new Error('LZ4 compression failed')
        this.#lastStart = rv & 0x1F
        this.#lastSize = rv >>> 5
        return null
    }

    serialize (json) {
        const err = this.#_serializeWithPacker(this.#defaultPacker, json)
        if (err) return err
        return Utility.toBuffer(this.#dstView.slice(this.#lastStart, this.#lastStart + this.#lastSize))
    }

    // Returns a WASM memory view valid only until the next serialize*()/deserialize*() call.
    serializeView (json) {
        const err = this.#_serializeWithPacker(this.#defaultPacker, json)
        if (err) return err
        return this.#dstView.subarray(this.#lastStart, this.#lastStart + this.#lastSize)
    }

    serializeWithDictionary (json) {
        const err = this.#_serializeWithPacker(this.#_ensureDictionaryPacker(), json)
        if (err) return err
        return Utility.toBuffer(this.#dstView.slice(this.#lastStart, this.#lastStart + this.#lastSize))
    }

    serializeTo (packer = this.#defaultPacker, json) {
        const err = this.#_serializeWithPacker(packer, json)
        if (err) return err
        return this.#dstView.slice(this.#lastStart, this.#lastStart + this.#lastSize)
    }

    #_deserializeWithPacker (packer, buffer) {
        if (!buffer || !(buffer instanceof Uint8Array) || buffer.length < 2) {
            return new Error('Buffer is Wrong')
        }

        const frameLen = buffer.length
        this.#_ensureSrc(frameLen)
        this.#srcBuf.set(buffer)

        if (this.#dstView.buffer.byteLength === 0) {
            this.#_rebuildDstView()
        }

        // Try 1-call decompress; only query GetDecompressedSize if #dstCap was too small
        let decompLen = this.#lz4.DecompressWithHeader(
            this.#srcPtr, frameLen,
            this.#dstPtr, this.#dstCap
        )
        if (decompLen === 0) {
            const s0 = this.#lz4.GetDecompressedSize(this.#srcPtr, frameLen)
            if (s0 === 0) return new Error('Buffer size is Wrong')
            if (s0 <= this.#dstCap) return new Error('Decompression failed')
            this.#_ensureDst(s0)
            decompLen = this.#lz4.DecompressWithHeader(
                this.#srcPtr, frameLen,
                this.#dstPtr, this.#dstCap
            )
            if (decompLen === 0) return new Error('Decompression failed')
        }

        return packer.unpack(this.#_getDstFullBuffer(), decompLen)
    }

    deserialize (buffer) {
        return this.#_deserializeWithPacker(this.#defaultPacker, buffer)
    }

    deserializeWithDictionary (buffer) {
        return this.#_deserializeWithPacker(this.#_ensureDictionaryPacker(), buffer)
    }

    deserializeTo (packer = this.#defaultPacker, buffer) {
        return this.#_deserializeWithPacker(packer, buffer)
    }

    deserializeView (buffer) {
        return this.#_deserializeWithPacker(this.#defaultPacker, buffer)
    }

    // Stream frames use an isolated Unpackr with copyBuffers: true unless explicitly configured
    [STREAM_UNPACKER] () {
        if (this.#packerOptions.copyBuffers !== undefined) return null
        return new MsgPackr.Unpackr({ ...this.#packerOptions, copyBuffers: true })
    }

    addExtension (extension) {
        MsgPackr.addExtension(extension)
    }

    static addExtension (extension) {
        MsgPackr.addExtension(extension)
    }

    static createFrameStream(serializer, stream, writable) {
        if (writable !== undefined) {
            return new Platform.FrameStream(serializer, stream, writable)
        }
        return new Platform.FrameStream(serializer, stream)
    }

    static createBlockFrameStream(stream, options = {}) {
        return new Platform.BlockFrameStream(stream, options)
    }

    static get isNativeAccelerationEnabled () {
        return MsgPackr.isNativeAccelerationEnabled === true
    }

    destroy () {
        if (this.#srcPtr) {
            this.#lz4.Free(this.#srcPtr, this.#srcCap)
            this.#srcPtr = 0
        }
        if (this.#dstPtr) {
            this.#lz4.Free(this.#dstPtr, this.#dstCap)
            this.#dstPtr = 0
        }
        this.#srcBuf = null
        this.#dstView = null
        this.#dstFullBuf = null
        this.#packBuf = null
    }
}

module.exports = JsonSerializer
