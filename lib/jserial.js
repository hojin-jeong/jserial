'use strict'

const Utility = require('./utility')
const Platform = require('./platform')
const Core = require('./core')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')
const STREAM_CORE_UNPACKER = Symbol.for('jserial.coreStreamUnpacker')
const STREAM_USES_CORE = Symbol.for('jserial.streamUsesCore')
const STREAM_HELD_VIEW = Symbol.for('jserial.serializeViewHeld')
const STREAM_CORE_BUFFER = Symbol.for('jserial.coreMemoryBuffer')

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

class JsonSerializer {
    #namespace
    #packerOptions
    #coreOptionsOk
    #core = null
    #extraCores = []
    #busy = false
    #dictCore = null
    #dictBusy = false
    #dictWriting = false
    #defaultPacker = null
    #dictionaryPacker = null
    #defaultPackerExposed = false
    #dictionaryExposed = false
    #packBuf = null
    #directPackBuf = null
    #dictLoaded = false
    #streamFallbackUnpacker = null
    #fallbackBusy = 0
    #heldViews = 0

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
        const packer = this.#ensureDefaultPacker()
        packer.useBuffer(this.#ensurePackBuf())
        return packer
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

    #ensurePackBuf (size = 65536) {
        if (!this.#packBuf || this.#packBuf.length < size) {
            this.#packBuf = allocBytes(Math.max(65536, size))
        }
        return this.#packBuf
    }

    #acquireCore () {
        if (!this.#core) this.#core = Core.createInstance()
        if (!this.#busy) {
            this.#busy = true
            return { core: this.#core, primary: true }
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
        if (Core.isSpent(lease.core)) {
            this.#dropLease(lease)
            return
        }
        lease.core.busy = false
        if (lease.primary) this.#busy = false
    }

    #dropLease (lease) {
        if (lease.primary) {
            if (this.#core === lease.core) this.#core = null
            this.#busy = false
        } else {
            const i = this.#extraCores.indexOf(lease.core)
            if (i >= 0) this.#extraCores.splice(i, 1)
        }
    }

    #withCore (fn) {
        const primary = this.#core
        if (primary !== null && !this.#busy) {
            this.#busy = true
            try {
                return fn(primary)
            } finally {
                if ((primary.trapped || primary.u8.length > 1073741824) && this.#core === primary) this.#core = null
                this.#busy = false
            }
        }
        const lease = this.#acquireCore()
        try {
            return fn(lease.core)
        } finally {
            this.#releaseCore(lease)
        }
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
        return this.#packerOptions.copyBuffers === true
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

    #serializeFallback (packer, value, kind) {
        // msgpackr's pack/unpack state is shared across instances, so a call
        // nested inside a getter, toJSON or extension callback running during
        // another fallback call would corrupt it. Nested calls go through the
        // core instead, on another leased core. The leased-core flag covers
        // the paths below that hold a lease while packing; the counter covers
        // the paths that pack without one.
        if (this.#fallbackBusy > 0 || this.#busy) return this.#serializeCore(value, kind)
        if (packer === this.#defaultPacker) {
            if (!this.#defaultPackerExposed) {
                const primary = this.#core
                const usePrimary = primary !== null && !this.#busy
                let lease = null
                let core
                if (usePrimary) {
                    core = primary
                    this.#busy = true
                } else {
                    lease = this.#acquireCore()
                    core = lease.core
                }
                try {
                    const rawBuf = core.rawBuf
                    const target = rawBuf !== null && rawBuf.byteLength !== 0
                        ? rawBuf
                        : core.packTarget()
                    packer.useBuffer(target === null ? this.#ensurePackBuf() : target)
                    const packed = packer.pack(value)
                    const view = core.compressRaw(packed, kind === 'view')
                    if (!view) return new Error('LZ4 compression failed')
                    if (kind === 'view') {
                        core.handedOutViews = true
                        return view
                    }
                    if (kind === 'copy') return view
                    return typeof Buffer !== 'undefined'
                        ? Buffer.from(view.buffer, 0, view.byteLength)
                        : view
                } finally {
                    if (usePrimary) {
                        if ((core.trapped || core.u8.length > 1073741824) && this.#core === core) this.#core = null
                        this.#busy = false
                    } else {
                        this.#releaseCore(lease)
                    }
                }
            }
        }
        let packed
        if (packer === this.#defaultPacker && this.#defaultPackerExposed) {
            if (!this.#directPackBuf) this.#directPackBuf = allocBytes(65536)
            try {
                packer.useBuffer(this.#directPackBuf)
                this.#fallbackBusy++
                try {
                    packed = packer.pack(value)
                } finally {
                    this.#fallbackBusy--
                }
            } finally {
                packer.useBuffer(this.#ensurePackBuf())
            }
        } else {
            packer.useBuffer(this.#ensurePackBuf())
            this.#fallbackBusy++
            try {
                packed = packer.pack(value)
            } finally {
                this.#fallbackBusy--
            }
        }
        const frame = this.#compressViaCore(packed)
        if (!frame) return new Error('LZ4 compression failed')
        if (kind === 'view' || kind === 'copy') return frame
        return Utility.toBuffer(frame)
    }

    #deserializeNested (buffer, packer) {
        if (packer === this.#dictionaryPacker) {
            return this.#withCore((core) => {
                const raw = Platform.loadStructures(this.#namespace)
                if (raw && raw.length) core.dictLoad(raw)
                return this.#decodeCoreOn(core, buffer, this.#copyBuffers(), 'dict')
            })
        }
        return this.#deserializeCore(buffer)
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
        // A frame in the core's own memory would be lost when that memory grows
        // or the last value is replaced.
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

    #deserializeFallback (packer, buffer, withLength = false) {
        if (!(buffer instanceof Uint8Array) || buffer.length < 2) {
            return new Error('Buffer is Wrong')
        }
        if (this.#fallbackBusy > 0 || this.#busy) return this.#deserializeNested(buffer, packer)
        const primary = this.#core
        const usePrimary = primary !== null && !this.#busy
        let lease = null
        let core
        if (usePrimary) {
            core = primary
            this.#busy = true
        } else {
            lease = this.#acquireCore()
            core = lease.core
        }
        try {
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
            if (packer.copyBuffers !== true) core.handedOutViews = true
            return packer.unpack(core.dBuf, n)
        } finally {
            if (usePrimary) {
                if ((core.trapped || core.u8.length > 1073741824) && this.#core === core) this.#core = null
                this.#busy = false
            } else {
                this.#releaseCore(lease)
            }
        }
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
        this.#fallbackBusy++
        try {
            return packer.unpack(Utility.toBuffer(dec.bytes))
        } finally {
            this.#fallbackBusy--
        }
    }

    #saveStructuresFallback (structures) {
        const packer = this.#ensureDefaultPacker()
        packer.useBuffer(this.#ensurePackBuf())
        this.#fallbackBusy++
        let packed
        try {
            packed = packer.pack(structures)
        } finally {
            this.#fallbackBusy--
        }
        const frame = this.#compressViaCore(packed)
        if (frame) Platform.saveStructures(this.#namespace, Utility.toBuffer(frame))
    }

    serialize (json) {
        if (!this.#coreOptionsOk || this.#defaultPackerExposed) {
            return this.#serializeFallback(this.#defaultPacker ?? this.#ensureDefaultPacker(), json, 'buffer')
        }
        return this.#serializeCore(json, 'buffer')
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
        return this.#deserializeFallback(packer, buffer, true)
    }

    deserializeView (buffer) {
        return this.deserialize(buffer)
    }

    [STREAM_UNPACKER] () {
        if (!this.#shouldFallback()) {
            return this.#packerOptions.copyBuffers !== undefined ? null : STREAM_CORE_UNPACKER
        }
        // Stream values own their bytes even when the chunk holds several
        // frames, so the fallback unpacker always copies them out.
        const MP = Core.loadMsgPackr()
        return new MP.Unpackr({ ...this.#packerOptions, copyBuffers: true })
    }

    // Reading defaultPacker moves this serializer to msgpackr at any time.
    [STREAM_USES_CORE] () {
        return !this.#shouldFallback()
    }

    [STREAM_CORE_BUFFER] () {
        return this.#core !== null ? this.#core.memory.buffer : null
    }

    // Serialize keeping the producing core leased until release() is called,
    // so its memory cannot be reused while a consumer still reads the view.
    // Returns null when too many views are already held; the caller then
    // copies the frame itself.
    [STREAM_HELD_VIEW] (value) {
        if (this.#heldViews >= 4) return null
        const busyBefore = this.#busy
        const lease = this.#acquireCore()
        let released = false
        const release = () => {
            if (released) return
            released = true
            if (this.#heldViews > 0) this.#heldViews--
            this.#releaseCore(lease)
        }
        try {
            let view
            if (this.#shouldFallback() && this.#fallbackBusy === 0 && !busyBefore) {
                const packer = this.#ensureDefaultPacker()
                let packed
                if (this.#defaultPackerExposed) {
                    if (!this.#directPackBuf) this.#directPackBuf = allocBytes(65536)
                    try {
                        packer.useBuffer(this.#directPackBuf)
                        packed = packer.pack(value)
                    } finally {
                        packer.useBuffer(this.#ensurePackBuf())
                    }
                } else {
                    const target = lease.core.rawBuf !== null && lease.core.rawBuf.byteLength !== 0
                        ? lease.core.rawBuf
                        : lease.core.packTarget()
                    packer.useBuffer(target === null ? this.#ensurePackBuf() : target)
                    packed = packer.pack(value)
                }
                view = lease.core.compressRaw(packed, true)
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
            this.#heldViews++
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
        this.#busy = false
        this.#dictCore = null
        this.#dictBusy = false
        this.#dictWriting = false
        this.#packBuf = null
        this.#directPackBuf = null
        this.#dictLoaded = false
        this.#streamFallbackUnpacker = null
        this.#fallbackBusy = 0
        this.#heldViews = 0
    }
}

module.exports = JsonSerializer
