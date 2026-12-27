'use strict'

const Utility = require('./utility')
const Platform = require('./platform')
const Core = require('./core')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')
const STREAM_CORE_UNPACKER = Symbol.for('jserial.coreStreamUnpacker')
const STREAM_USES_CORE = Symbol.for('jserial.streamUsesCore')
const STREAM_HELD_VIEW = Symbol.for('jserial.serializeViewHeld')
const STREAM_CORE_BUFFER = Symbol.for('jserial.coreMemoryBuffer')
const STREAM_DECODE_COPYING = Symbol.for('jserial.decodeCopying')
const STREAM_CORE_DECODES = Symbol.for('jserial.coreDecodes')

const allocBytes = (size) => typeof Buffer !== 'undefined'
    ? Buffer.allocUnsafe(size)
    : new Uint8Array(size)

const E_LZ4 = 6
const E_HEADER = 7
const E_NEED_SHARED = 10
const E_ALLOC = 12

function decodeError (status) {
    if (status === 2) return new Error('Unexpected end of MessagePack data')
    if (status === 14) return new Error('Data read, but end of buffer not reached')
    if (status === 3) return new Error('Invalid extension data')
    if (status === 4 || status === 9 || status === 13) return new Error('Invalid record structure')
    if (status === 5) return new Error('Invalid UTF-8 string')
    if (status === 11) return new Error('Unsupported type')
    return new Error('Invalid MessagePack data (' + status + ')')
}

// msgpackr has one pack target for the whole process and appends to it, so what
// anybody packed stays intact until that target is reused. Targets given to it
// here are therefore only installed during a pack. Afterwards msgpackr gets a
// full one, so it allocates another of that size before it writes again.
const FULL_TARGET = allocBytes(8192)
let packBuf = null

// msgpackr calls on the stack, over all serializers.
let msgpackrDepth = 0

class JsonSerializer {
    #namespace
    #packerOptions
    #coreOptionsOk
    #core = null
    #extraCores = []
    #dictCore = null
    #dictBusy = false
    #dictWriting = false
    #defaultPacker = null
    #dictionaryPacker = null
    #defaultPackerExposed = false
    #dictionaryExposed = false
    #dictLoaded = false
    #streamFallbackUnpacker = null
    #heldViews = 0
    #decodeCopying = false

    static MAX_HEADER_RESERVE = 10

    constructor (opts = {}) {
        if (typeof opts === 'string') opts = { namespace: opts }
        this.#namespace = opts.namespace
        const userOptions = opts.options || {}
        this.#packerOptions = {
            mapsAsObjects: true,
            variableMapSize: false,
            moreTypes: true,
            bundleStrings: false,
            ...userOptions
        }
        const allowed = new Set(['mapsAsObjects', 'variableMapSize', 'moreTypes', 'bundleStrings', 'copyBuffers'])
        this.#coreOptionsOk = Object.keys(userOptions).every((k) => allowed.has(k)) &&
            (userOptions.mapsAsObjects === undefined || userOptions.mapsAsObjects === true) &&
            (userOptions.variableMapSize === undefined || userOptions.variableMapSize === false) &&
            (userOptions.moreTypes === undefined || userOptions.moreTypes === true) &&
            (userOptions.bundleStrings === undefined || userOptions.bundleStrings === false)
        if (!this.#coreOptionsOk) this.#ensureDefaultPacker()
    }

    get defaultPacker () {
        this.#defaultPackerExposed = true
        return this.#ensureDefaultPacker()
    }

    get dictionaryPacker () {
        this.#dictionaryExposed = true
        return this.#ensureDictionaryPacker()
    }

    #shouldFallback () {
        return !this.#coreOptionsOk || this.#defaultPackerExposed
    }

    #ensureDefaultPacker () {
        if (!this.#defaultPacker) {
            const MP = Core.loadMsgPackr()
            this.#defaultPacker = new MP.Packr(this.#packerOptions)
        }
        return this.#defaultPacker
    }

    #ensureDictionaryPacker () {
        if (!this.#dictionaryPacker) {
            const MP = Core.loadMsgPackr()
            this.#dictionaryPacker = new MP.Packr({
                getStructures: this.#getStructuresFallback.bind(this),
                saveStructures: this.#saveStructuresFallback.bind(this),
                ...this.#packerOptions
            })
        }
        return this.#dictionaryPacker
    }

    #primaryCore () {
        if (this.#core === null) this.#core = Core.createInstance()
        return this.#core
    }

    #acquireCore () {
        const core = this.#primaryCore()
        if (!core.busy) {
            core.busy = true
            return { core, primary: true }
        }
        for (const extra of this.#extraCores) {
            if (!extra.busy) {
                extra.busy = true
                return { core: extra, primary: false }
            }
        }
        const extra = Core.createInstance()
        extra.busy = true
        this.#extraCores.push(extra)
        return { core: extra, primary: false }
    }

    #releaseCore (lease) {
        const core = lease.core
        if (lease.primary) {
            if (Core.isSpent(core) && this.#core === core) this.#core = null
            core.busy = false
            return
        }
        // A core made only for an overlapping call is not worth keeping once it
        // grew past the pool bound.
        if (Core.isSpent(core) || core.memory.buffer.byteLength > Core.MAX_POOLED_MEMORY) {
            const i = this.#extraCores.indexOf(core)
            if (i >= 0) this.#extraCores.splice(i, 1)
            return
        }
        core.busy = false
    }

    #withCore (fn) {
        const core = this.#primaryCore()
        if (!core.busy) {
            core.busy = true
            try {
                return fn(core)
            } finally {
                if (Core.isSpent(core) && this.#core === core) this.#core = null
                core.busy = false
            }
        }
        const lease = this.#acquireCore()
        try {
            return fn(lease.core)
        } finally {
            this.#releaseCore(lease)
        }
    }

    #encodeFallbackDefaultOn (packer, value, kind, core) {
        const packed = this.#packFallback(packer, value, core)
        const view = core.compressRaw(packed)
        if (!view) return new Error('LZ4 compression failed')
        if (kind === 'view') {
            core.handedOutViews = true
            return view
        }
        return kind === 'copy' ? view.slice() : Utility.copyToBuffer(view)
    }

    #withDictCore (fn) {
        if (!this.#dictCore) {
            this.#dictCore = Core.createInstance()
            this.#dictLoaded = false
        }
        this.#dictBusy = true
        try {
            return fn(this.#dictCore)
        } finally {
            // A failed write can return an error instead of throwing.
            if (Core.isSpent(this.#dictCore)) this.#dictCore = null
            this.#dictBusy = false
        }
    }

    #copyBuffers () {
        return this.#decodeCopying || this.#packerOptions.copyBuffers === true
    }

    #serializeCore (value, kind) {
        return this.#withCore((core) => {
            const res = core.encodeValue(value, 'normal')
            if (res.status !== 0) return new Error('LZ4 compression failed')
            const view = core.outView()
            if (kind === 'view') core.handedOutViews = true
            let out
            if (kind === 'view') out = view
            else if (kind === 'copy') out = view.slice()
            else out = Utility.copyToBuffer(view)
            if (res.over) core.clearShapes()
            return out
        })
    }

    // The result must be compressed before anything else is packed. msgpackr
    // saves its state and packs into a new buffer in nested calls (from a getter,
    // toJSON or extension callback), but only if nobody replaces the target.
    #packFallback (packer, value, core) {
        const outermost = msgpackrDepth === 0
        if (outermost) packer.useBuffer(core?.packTarget() ?? (packBuf ??= allocBytes(65536)))
        msgpackrDepth++
        try {
            return packer.pack(value)
        } finally {
            msgpackrDepth--
            if (outermost) {
                packer.useBuffer(FULL_TARGET)
                packer.position = FULL_TARGET.length
            }
        }
    }

    #serializeFallback (packer, value, kind) {
        if (packer === this.#defaultPacker) {
            return this.#withCore((core) => this.#encodeFallbackDefaultOn(packer, value, kind, core))
        }
        const packed = this.#packFallback(packer, value, null)
        const frame = this.#compressViaCore(packed)
        if (!frame) return new Error('LZ4 compression failed')
        if (kind === 'view' || kind === 'copy') return frame
        return Utility.toBuffer(frame)
    }

    #compressViaCore (packed) {
        return this.#withCore((core) => core.compressMsgpackFrame(packed))
    }

    #decompressViaCore (buffer) {
        return this.#withCore((core) => {
            const res = core.decompressFrame(buffer)
            if (res.status === 0) return { bytes: res.bytes }
            if (res.status === E_HEADER) return { error: new Error('Buffer size is Wrong') }
            return { error: new Error('Decompression failed') }
        })
    }

    #decodeCoreOn (core, buffer, copyBuffers, mode) {
        if (!(buffer instanceof Uint8Array) || buffer.length < 2) {
            return new Error('Buffer is Wrong')
        }
        // A view handed out earlier can point into the input lane this decode
        // overwrites, including a dictionary retry.
        if (core.handedOutViews && buffer.buffer === core.memory.buffer) buffer = new Uint8Array(buffer)
        let res = core.decodeValue(buffer, copyBuffers, mode)
        if (mode === 'dict' && res.status === E_NEED_SHARED) {
            const raw = Platform.loadStructures(this.#namespace)
            if (raw && raw.length) {
                const loaded = core.dictLoad(raw)
                if (loaded === 0 && core === this.#dictCore) this.#dictLoaded = true
            }
            // When no usable structures file exists, retry once as a reloaded
            // decode so unknown shared ids fall back to plain integers, as
            // msgpackr does when getStructures returns nothing.
            res = core.decodeValue(buffer, copyBuffers, mode, true)
        }
        if (res.status === 0) return res.value
        if (res.status === E_HEADER) return new Error('Buffer size is Wrong')
        if (res.status === E_LZ4 || res.status === E_ALLOC) return new Error('Decompression failed')
        if (res.status === E_NEED_SHARED) throw new Error('Shared structures are missing')
        throw decodeError(res.status)
    }

    #deserializeCore (buffer, mode = 'normal') {
        return this.#withCore((core) => this.#decodeCoreOn(core, buffer, this.#copyBuffers(), mode))
    }

    // A stream hands out the values of a chunk after decoding all of it, so
    // binaries must be copied. Decided here, because deserializeView() can be
    // overridden and select the packer only when it is called.
    #unpackCopying (packer, core, n) {
        const { copyBuffers } = packer
        packer.copyBuffers = true
        try {
            return packer.unpack(core.dBuf, n)
        } finally {
            packer.copyBuffers = copyBuffers
        }
    }

    #decodeFallbackOn (packer, buffer, core) {
        let n
        try {
            n = core.decompressRaw(buffer)
        } catch (e) {
            if (core.trapped) throw e
            return new Error('Decompression failed')
        }
        if (n < 0) {
            return new Error(n === -7 ? 'Buffer size is Wrong' : 'Decompression failed')
        }
        msgpackrDepth++
        try {
            if (this.#decodeCopying) return this.#unpackCopying(packer, core, n)
            if (packer.copyBuffers !== true) core.handedOutViews = true
            return packer.unpack(core.dBuf, n)
        } finally {
            msgpackrDepth--
        }
    }

    #deserializeFallback (packer, buffer) {
        if (!(buffer instanceof Uint8Array) || buffer.length < 2) {
            return new Error('Buffer is Wrong')
        }
        const core = this.#primaryCore()
        if (!core.busy) {
            const depth = msgpackrDepth
            core.busy = true
            msgpackrDepth = depth + 1
            let result
            try {
                let n
                try {
                    n = core.decompressRaw(buffer)
                } catch (e) {
                    if (core.trapped) throw e
                    n = -1
                    result = new Error('Decompression failed')
                }
                if (n < 0) {
                    if (result === undefined) {
                        result = new Error(n === -7 ? 'Buffer size is Wrong' : 'Decompression failed')
                    }
                } else {
                    if (this.#decodeCopying) result = this.#unpackCopying(packer, core, n)
                    else {
                        if (packer.copyBuffers !== true) core.handedOutViews = true
                        result = packer.unpack(core.dBuf, n)
                    }
                }
            } catch (e) {
                msgpackrDepth = depth
                core.busy = false
                if (core.trapped || core.over) {
                    if (this.#core === core) this.#core = null
                }
                throw e
            }
            msgpackrDepth = depth
            core.busy = false
            if (core.trapped || core.over) {
                if (this.#core === core) this.#core = null
            }
            return result
        }
        return this.#withCore((core) => this.#decodeFallbackOn(packer, buffer, core))
    }

    #ensureDictLoaded (core) {
        if (this.#dictLoaded) return
        const raw = Platform.loadStructures(this.#namespace)
        if (raw && raw.length) {
            if (core.dictLoad(raw) !== 0) return
        }
        this.#dictLoaded = true
    }

    #getStructuresFallback () {
        const raw = Platform.loadStructures(this.#namespace)
        if (!raw || !raw.length) return []
        const dec = this.#decompressViaCore(raw)
        if (dec.error) throw dec.error
        const packer = this.#ensureDefaultPacker()
        msgpackrDepth++
        try {
            return packer.unpack(Utility.toBuffer(dec.bytes))
        } finally {
            msgpackrDepth--
        }
    }

    #saveStructuresFallback (structures) {
        const packer = this.#ensureDefaultPacker()
        const packed = this.#packFallback(packer, structures, null)
        const frame = this.#compressViaCore(packed)
        if (frame) Platform.saveStructures(this.#namespace, Utility.toBuffer(frame))
    }

    serialize (json) {
        if (this.#coreOptionsOk && !this.#defaultPackerExposed) {
            return this.#serializeCore(json, 'buffer')
        }
        return this.#serializeFallback(this.#defaultPacker ?? this.#ensureDefaultPacker(), json, 'buffer')
    }

    serializeView (json) {
        if (!this.#coreOptionsOk || this.#defaultPackerExposed) {
            return this.#serializeFallback(this.#defaultPacker ?? this.#ensureDefaultPacker(), json, 'view')
        }
        return this.#serializeCore(json, 'view')
    }

    serializeWithDictionary (json) {
        if (this.#shouldFallback() || this.#dictionaryExposed) {
            return this.#serializeFallback(this.#ensureDictionaryPacker(), json, 'buffer')
        }
        if (this.#dictWriting || this.#dictBusy) {
            return this.#serializeCore(json, 'buffer')
        }
        this.#dictWriting = true
        try {
            return this.#withDictCore((core) => {
                this.#ensureDictLoaded(core)
                const res = core.encodeValue(json, 'dict')
                if (res.status !== 0) return new Error('Serialization failed')
                const frame = Utility.copyToBuffer(core.outView())
                if (res.over) core.clearShapes()
                if (res.changed) {
                    const saved = core.dictSave()
                    if (saved === 0) {
                        Platform.saveStructures(this.#namespace, Utility.copyToBuffer(core.outView()))
                    }
                }
                return frame
            })
        } finally {
            this.#dictWriting = false
        }
    }

    serializeTo (packer, json) {
        if (packer === undefined) {
            if (this.#shouldFallback()) {
                return this.#serializeFallback(this.#ensureDefaultPacker(), json, 'copy')
            }
            return this.#serializeCore(json, 'copy')
        }
        return this.#serializeFallback(packer, json, 'copy')
    }

    deserialize (buffer) {
        return this.#deserializeDefault(buffer)
    }

    #deserializeDefault (buffer) {
        if (!this.#coreOptionsOk || this.#defaultPackerExposed) {
            return this.#deserializeFallback(this.#defaultPacker ?? this.#ensureDefaultPacker(), buffer)
        }
        return this.#deserializeCore(buffer)
    }

    deserializeWithDictionary (buffer) {
        if (this.#shouldFallback() || this.#dictionaryExposed) {
            return this.#deserializeFallback(this.#ensureDictionaryPacker(), buffer)
        }
        if (this.#dictBusy) {
            return this.#withCore((core) => {
                if (!(buffer instanceof Uint8Array) || buffer.length < 2) {
                    return new Error('Buffer is Wrong')
                }
                const raw = Platform.loadStructures(this.#namespace)
                if (raw && raw.length) core.dictLoad(raw)
                return this.#decodeCoreOn(core, buffer, this.#copyBuffers(), 'dict')
            })
        }
        return this.#withDictCore((core) => this.#decodeCoreOn(core, buffer, this.#copyBuffers(), 'dict'))
    }

    deserializeTo (packer, buffer) {
        if (packer === STREAM_CORE_UNPACKER) {
            if (this.#shouldFallback()) {
                if (!this.#streamFallbackUnpacker) {
                    const MP = Core.loadMsgPackr()
                    this.#streamFallbackUnpacker = new MP.Unpackr({ ...this.#packerOptions, copyBuffers: true })
                }
                return this.#deserializeFallback(this.#streamFallbackUnpacker, buffer)
            }
            return this.#withCore((core) => this.#decodeCoreOn(core, buffer, true, 'normal'))
        }
        if (packer === undefined) {
            if (this.#shouldFallback()) {
                return this.#deserializeFallback(this.#ensureDefaultPacker(), buffer)
            }
            return this.#deserializeCore(buffer)
        }
        return this.#deserializeFallback(packer, buffer)
    }

    // Not through deserialize(): a subclass can override both.
    deserializeView (buffer) {
        return this.#deserializeDefault(buffer)
    }

    [STREAM_UNPACKER] () {
        if (this.#packerOptions.copyBuffers !== undefined) return null
        if (!this.#shouldFallback()) return STREAM_CORE_UNPACKER
        const MP = Core.loadMsgPackr()
        return new MP.Unpackr({ ...this.#packerOptions, copyBuffers: true })
    }

    // Call deserializeView() of the serializer a stream sees, which can be a proxy
    // of this one, and copy the binaries of everything it decodes with this one.
    [STREAM_DECODE_COPYING] (serializer, bytes) {
        const copying = this.#decodeCopying
        this.#decodeCopying = true
        try {
            return serializer.deserializeView(bytes)
        } finally {
            this.#decodeCopying = copying
        }
    }

    // Reading defaultPacker moves this serializer to msgpackr at any time.
    [STREAM_USES_CORE] () {
        return !this.#shouldFallback()
    }

    // Whether the receive core may decode instead of the deserializeView the
    // stream sees, which can be another one, for example in a subclass.
    [STREAM_CORE_DECODES] (deserializeView) {
        return deserializeView === DESERIALIZE_VIEW && !this.#shouldFallback()
    }

    [STREAM_CORE_BUFFER] (buffer) {
        if (this.#core !== null && buffer === this.#core.memory.buffer) return true
        for (const extra of this.#extraCores) {
            if (buffer === extra.memory.buffer) return true
        }
        return this.#dictCore !== null && buffer === this.#dictCore.memory.buffer
    }

    // Serialize keeping the producing core leased until release() is called,
    // so its memory cannot be reused while a consumer still reads the view.
    // Returns null when too many views are already held or the serializeView the
    // caller sees is not the one below, for example in a subclass. The caller
    // then calls that one and copies the frame.
    [STREAM_HELD_VIEW] (value, serializeView) {
        if (this.#heldViews >= 4 || serializeView !== SERIALIZE_VIEW) return null
        const lease = this.#acquireCore()
        this.#heldViews++
        let released = false
        const release = () => {
            if (released) return
            released = true
            this.#heldViews--
            this.#releaseCore(lease)
        }
        try {
            let view
            if (this.#shouldFallback()) {
                const packer = this.#ensureDefaultPacker()
                const packed = this.#packFallback(packer, value, lease.core)
                view = lease.core.compressRaw(packed)
                if (view === null) {
                    release()
                    return new Error('LZ4 compression failed')
                }
            } else {
                const res = lease.core.encodeValue(value, 'normal')
                if (res.status !== 0) {
                    release()
                    return new Error('LZ4 compression failed')
                }
                view = lease.core.outView()
                if (res.over) {
                    lease.core.clearShapes()
                    view = lease.core.outView()
                }
            }
            lease.core.handedOutViews = true
            return { view, release }
        } catch (e) {
            release()
            throw e
        }
    }

    addExtension (extension) {
        Core.addExtension(extension)
    }

    static addExtension (extension) {
        Core.addExtension(extension)
    }

    static createFrameStream (serializer, stream, writable) {
        if (writable !== undefined) {
            return new Platform.FrameStream(serializer, stream, writable)
        }
        return new Platform.FrameStream(serializer, stream)
    }

    static createBlockFrameStream (stream, options = {}) {
        const packrOptions = options && options.packrOptions
        let needsMsgpackr = false
        if (packrOptions && typeof packrOptions === 'object') {
            for (const key of Object.keys(packrOptions)) {
                if (key !== 'copyBuffers') {
                    needsMsgpackr = true
                    break
                }
            }
        }
        if (needsMsgpackr) {
            const MsgpackrBlockFrameStream = require('./platform/block-stream-msgpackr')
            return new MsgpackrBlockFrameStream(stream, options)
        }
        return new Platform.BlockFrameStream(stream, options)
    }

    static get isNativeAccelerationEnabled () {
        return Core.loadMsgPackr().isNativeAccelerationEnabled === true
    }

    destroy () {
        this.#core = null
        this.#extraCores = []
        this.#dictCore = null
        this.#dictBusy = false
        this.#dictWriting = false
        this.#dictLoaded = false
        this.#streamFallbackUnpacker = null
    }
}

const { serializeView: SERIALIZE_VIEW, deserializeView: DESERIALIZE_VIEW } = JsonSerializer.prototype

module.exports = JsonSerializer
