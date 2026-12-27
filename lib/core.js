'use strict'

// Shared WASM core loader and tape<->JS binding. Keeps msgpackr out of the
// common path: extensions with write/read are handled here; msgpackr-only
// features are exposed through lib/jserial.js lazily.

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

const T_MASK = 15
const NULL = 0
const FALSE = 1
const TRUE = 2
const UNDEF = 3
const INT = 4
const F64 = 5
const STR = 6
const ARR = 7
const OBJ = 8
const BIN = 9
const DATE = 10
const BIGINT = 11
const SET = 12
const TYPED = 13
const BIN_REF = 0x200
const WIDE_MAP = 0x201
const WIDE_REC = 0x202
const WIDE_REC_SLOT = 0x203
const STR_BYTES = 0x204
const BIN_ROOMY = 0x205
const BIN_ARR = 0x206
const BIG_ARR = 0x207
const FLOAT_ARR = 0x20b
const SCALAR_REC = 0x208
const LONG_STR = 0x209
const BIN_LONG = 0x20a
const WIDE_SEQ = 1 << 25
const WIDE_SLOT = 1 << 26
const LONG_STRING_UNITS = 256
const MAX_LONG_STRING_GUESS = 16 * 1024 * 1024
// From this size on, a binary gets `BIN_ROOM` free bytes on both sides, so the
// encoder can build a small value around it instead of copying it again.
const ROOMY_BIN_BYTES = 16384
const BIN_ROOM = 1024
// A batch write packs its values whenever they hold this many bytes of binaries.
const PACK_BYTES = 65536
const WIDE_SHAPE = 1 << 27
const MAP = 14
const EXT = 15
const MAX_PAYLOAD = 0x0fffffff
// A Vec in 32-bit WASM holds at most this many bytes.
const MAX_LANE = 0x7fffffff
const MAX_DOUBLED_LANE = 32 * 1024 * 1024
const MAX_SHAPE_TRIE_KEY_BYTES = 131072
const MAX_TRIE_SHAPES = 4096
const JOINED_STRING_UNITS = 4096
// Compiling a constructor only pays off for a key set that keeps coming back:
// a short one after CTOR_USES objects, the inlined one after FULL_CTOR_USES more.
const CTOR_USES = 16
const FULL_CTOR_USES = 8192
// Upper bound on compiled constructor code each reader keeps, in cost units
// (each key costs 3 and each constructor 12, reserving the later inlined form).
const MAX_CTOR_COST = 98304
const FLAG_SHAPES_OVER = 0x80000000
const FLAG_DICT_CHANGED = 0x20000000
const FLAG_LOW = 0x0fffffff
const E_ALLOC = 12

const TYPED_NAMES = [
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
    'BigUint64Array'
]
const HAS_BUFFER = typeof Buffer !== 'undefined' && typeof Buffer.from === 'function'
const HAS_UTF8_SLICE = HAS_BUFFER && typeof Buffer.prototype.utf8Slice === 'function'
const HAS_UTF8_WRITE = HAS_BUFFER && typeof Buffer.prototype.utf8Write === 'function'
const BYTE_ARRAY = HAS_BUFFER ? Buffer : Uint8Array

function fromCharCodeShort (u8, p, n) {
    switch (n) {
        case 1: return String.fromCharCode(u8[p])
        case 2: return String.fromCharCode(u8[p], u8[p + 1])
        case 3: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2])
        case 4: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3])
        case 5: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4])
        case 6: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5])
        case 7: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6])
        case 8: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7])
        case 9: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8])
        case 10: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8], u8[p + 9])
        case 11: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8], u8[p + 9], u8[p + 10])
        case 12: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8], u8[p + 9], u8[p + 10], u8[p + 11])
        case 13: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8], u8[p + 9], u8[p + 10], u8[p + 11], u8[p + 12])
        case 14: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8], u8[p + 9], u8[p + 10], u8[p + 11], u8[p + 12], u8[p + 13])
        case 15: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8], u8[p + 9], u8[p + 10], u8[p + 11], u8[p + 12], u8[p + 13], u8[p + 14])
        case 16: return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3], u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7], u8[p + 8], u8[p + 9], u8[p + 10], u8[p + 11], u8[p + 12], u8[p + 13], u8[p + 14], u8[p + 15])
    }
    return ''
}

function decodeAsciiShort (u8, p, n) {
    for (let i = 0; i < n; i++) {
        if (u8[p + i] >= 0x80) return null
    }
    return fromCharCodeShort(u8, p, n)
}

const hasOwn = Object.prototype.hasOwnProperty

// Extensions belong to the realm, not to one loaded copy of this package:
// values written by one copy must be readable by another, including through
// each copy's own msgpackr dependency. Copies share this registry and forward
// later registrations to every msgpackr module already loaded through it.
const globalState = globalThis[Symbol.for('jserial.extensions')] ??= {
    classExtensions: [],
    chronological: [],
    readByType: new Map(),
    extKinds: new Uint8Array(256),
    extVersion: 0,
    msgpackrModules: []
}

function decodeBase64 (b64) {
    if (HAS_BUFFER) return Buffer.from(b64, 'base64')
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
}

// Calls on the stack, over all serializers and streams. Copies of this package in
// one process share it, because they can call each other and share msgpackr.
const nesting = globalThis[Symbol.for('jserial.nesting')] ??= {
    // msgpackr packing or unpacking. Nested calls must not replace its pack target.
    msgpackr: 0,
    // Decodes whose value is handed out only after further decodes: of a stream
    // chunk, or by an extension while the message around it is still being decoded.
    // Views of a core's memory would not survive that, so binaries are copied.
    copying: 0
}

function packNested (packr, value) {
    nesting.msgpackr++
    try {
        return packr.pack(value)
    } finally {
        nesting.msgpackr--
    }
}

function readExtension (ext, value, readAt) {
    nesting.copying++
    try {
        return typeof ext === 'function' ? ext(value, readAt) : ext.read(value)
    } finally {
        nesting.copying--
    }
}

let cachedModule = null
const corePool = []
// A core whose WASM memory grew past this is never pooled: WASM memory cannot
// shrink, so keeping it would pin the peak allocation for the process.
const MAX_POOLED_MEMORY = 16 * 1024 * 1024
const MAX_KEPT_MEMORY = 1024 * 1024 * 1024

function coreLoadError (e) {
    const detail = e && e.message ? ': ' + e.message : ''
    const err = new Error('jserial requires WebAssembly SIMD (simd128)' + detail)
    err.cause = e
    return err
}

function getCoreModule () {
    if (cachedModule) return cachedModule
    let bytes
    try {
        bytes = decodeBase64(require('./core.wasm.js'))
    } catch (e) {
        throw coreLoadError(e)
    }
    try {
        if (typeof WebAssembly === 'undefined' || typeof WebAssembly.Module !== 'function') {
            throw new Error('WebAssembly is unavailable')
        }
        cachedModule = new WebAssembly.Module(bytes)
    } catch (e) {
        throw coreLoadError(e)
    }
    return cachedModule
}

function createInstance () {
    const pooled = corePool.pop()
    if (pooled) {
        pooled.reset()
        return pooled
    }
    const mod = getCoreModule()
    try {
        return new CoreInstance(new WebAssembly.Instance(mod, {}))
    } catch (e) {
        if (e instanceof Error && /WebAssembly SIMD/.test(e.message)) throw e
        throw coreLoadError(e)
    }
}

function releaseInstance (inst) {
    if (inst && !inst.handedOutViews && inst.memory.buffer.byteLength <= MAX_POOLED_MEMORY && corePool.length < 2) {
        corePool.push(inst)
    }
}

// subarray() of the memory msgpackr decodes from. It hands extensions a view of
// their payload, even with copyBuffers, and the next decode overwrites that
// memory. A value can keep the payload, so it gets a copy. Extensions are told
// apart by the header in front of the payload. Other data can look the same by
// chance and is then copied as well. Typed arrays (0x74, a code msgpackr
// reserves for itself) are the exception: msgpackr copies those itself, and a
// second copy would double the time.
function subarrayForMsgpackr (start, end) {
    const fixext = this[start - 2]
    if ((fixext >= 0xd4 && fixext <= 0xd8) ||
        this[start - 3] === 0xc7 || this[start - 4] === 0xc8 || this[start - 6] === 0xc9) {
        const type = this[start - 1]
        if (type === 0xff && end - start <= 12) {
            const copy = HAS_BUFFER ? Buffer.allocUnsafe(end - start) : new Uint8Array(end - start)
            for (let i = start; i < end; i++) copy[i - start] = this[i]
            return copy
        }
        if (type !== 0x74 || globalState.readByType.has(type)) {
            return Uint8Array.prototype.slice.call(this, start, end)
        }
    }
    return BYTE_ARRAY.prototype.subarray.call(this, start, end)
}

let loadedMsgPackr = null

function loadMsgPackr () {
    if (loadedMsgPackr) return loadedMsgPackr
    const m = require('msgpackr')
    if (!globalState.msgpackrModules.includes(m)) {
        for (const ext of globalState.chronological) m.addExtension(ext)
        globalState.msgpackrModules.push(m)
    }
    loadedMsgPackr = m
    return m
}

let plainPackr = null

// Pack one extension instance with a lazily created plain Packr so msgpackr
// supplies `this`, `allocateForWrite` and `pack`; read type/payload from the
// ext header of the returned bytes and copy the payload before the next call.
function packExtensionInstance (instance) {
    if (!plainPackr) plainPackr = new (loadMsgPackr().Packr)()
    const packed = packNested(plainPackr, instance)
    if (!packed) throw new Error('Extension pack returned no data')
    const bytes = packed instanceof Uint8Array ? packed : new Uint8Array(packed)
    if (bytes.length === 0) throw new Error('Extension pack returned no data')
    const head = bytes[0]
    let type
    let len
    let off
    if (head >= 0xd4 && head <= 0xd8) {
        len = 1 << (head - 0xd4)
        type = bytes[1]
        off = 2
    } else if (head === 0xc7) {
        len = bytes[1]
        type = bytes[2]
        off = 3
    } else if (head === 0xc8) {
        len = (bytes[1] << 8) | bytes[2]
        type = bytes[3]
        off = 4
    } else if (head === 0xc9) {
        len = ((bytes[1] << 24) | (bytes[2] << 16) | (bytes[3] << 8) | bytes[4]) >>> 0
        type = bytes[5]
        off = 6
    } else {
        throw new Error('Extension pack did not return ext data')
    }
    if (bytes.length < off + len) throw new Error('Extension pack returned truncated ext data')
    const payload = new Uint8Array(len)
    payload.set(bytes.subarray(off, off + len))
    return { type, payload }
}

class Packr {
    constructor () {
        this.mapsAsObjects = true
        this.variableMapSize = false
        this.moreTypes = true
        this.bundleStrings = false
        this._packer = null
    }

    pack (value) {
        if (!this._packer) {
            const MP = loadMsgPackr()
            this._packer = new MP.Packr({
                mapsAsObjects: this.mapsAsObjects,
                variableMapSize: this.variableMapSize,
                moreTypes: this.moreTypes,
                bundleStrings: this.bundleStrings
            })
        }
        const packed = packNested(this._packer, value)
        return HAS_BUFFER
            ? Uint8Array.prototype.slice.call(packed, 0, packed.length)
            : new Uint8Array(packed)
    }
}

function readAtUnsupported () {
    throw new Error('readAt is not supported for unpack extensions')
}

function addExtension (extension) {
    if (!extension || typeof extension !== 'object') {
        throw new TypeError('Extension must be an object')
    }
    if (extension.Class) {
        if (!extension.pack && !extension.write) {
            throw new Error('Extension has no pack or write function')
        }
        if (extension.pack && !extension.type) {
            throw new Error('Extension has no type (numeric code to identify the extension)')
        }
        globalState.classExtensions.unshift(extension)
    }
    if (extension.unpack) globalState.readByType.set(extension.type, extension.unpack)
    else globalState.readByType.set(extension.type, extension)
    if (Number.isInteger(extension.type) && extension.type >= 0 && extension.type <= 255) {
        let kind = 0
        if (typeof extension.unpack === 'function') kind = 2
        else if (typeof extension.read === 'function' || typeof extension.write === 'function') kind = 1
        else if (typeof extension.pack === 'function') kind = 2
        globalState.extKinds[extension.type] = kind
        globalState.extVersion++
    }
    globalState.chronological.push(extension)
    for (const m of globalState.msgpackrModules) m.addExtension(extension)
}

function makeDateToJSON () {
    return Date.prototype.toJSON
}

function hasCustomToJSON (v) {
    if (ArrayBuffer.isView(v)) return false
    const tj = v.toJSON
    return tj !== undefined && tj !== makeDateToJSON()
}

function applyExtensionValue (type, value) {
    if (type === 0x65) {
        const data = value
        if (Array.isArray(data) && data[0] === 'AggregateError' && typeof AggregateError === 'function') {
            return new AggregateError(data[3] || [], data[1], { cause: data[2] })
        }
        const name = data[0]
        const errors = {
            Error,
            EvalError,
            RangeError,
            ReferenceError,
            SyntaxError,
            TypeError,
            URIError
        }
        if (errors[name]) return new errors[name](data[1], { cause: data[2] })
        const err = Error(data[1], { cause: data[2] })
        err.name = name
        return err
    }
    if (type === 0x78) return new RegExp(value[0], value[1])
    if (type === 0x73) return new Set(value)
    const ext = globalState.readByType.get(type)
    if (ext && (typeof ext === 'function' || typeof ext.read === 'function')) return readExtension(ext, value)
    throw new Error('Unknown extension ' + type)
}

function bigintUnsigned (U, DV, off, len) {
    if (len === 8) return DV.getBigUint64(off)
    if (len < 8) {
        let v = 0n
        let i = 0
        if (len >= 4) {
            v = BigInt(DV.getUint32(off))
            i = 4
        }
        for (; i < len; i++) v = (v << 8n) | BigInt(U[off + i])
        return v
    }
    let lo = (len >>> 1) & ~7
    if (lo === 0) lo = 8
    const hi = len - lo
    return (bigintUnsigned(U, DV, off, hi) << BigInt(lo * 8)) |
        bigintUnsigned(U, DV, off + hi, lo)
}

function bigintFromBytes (U, DV, off, len) {
    if (len === 8) return DV.getBigInt64(off)
    if (len === 0) return 0n
    let v = bigintUnsigned(U, DV, off, len)
    if ((U[off] & 0x80) !== 0) v -= 1n << BigInt(len * 8)
    return v
}

function makeTypedArray (code, bytes) {
    const copy = bytes.slice()
    if (code >= 0 && code <= 10) {
        const name = TYPED_NAMES[code]
        const Ctor = globalThis[name]
        if (typeof Ctor !== 'function') throw new Error('Could not find typed array for code ' + code)
        return new Ctor(copy.buffer)
    }
    if (code === 16) return copy.buffer
    if (code === 17) return new DataView(copy.buffer)
    throw new Error('Could not find typed array for code ' + code)
}

class CoreInstance {
    constructor (instance) {
        this.exp = instance.exports
        this.memory = this.exp.memory
        this.trapped = false
        this.buf = null
        this.u8 = null
        this.u32 = null
        this.f64 = null
        this.dv = null
        // Whether JS holds views of this memory: decoded binaries or output.
        this.handedOutViews = false
        // In use by a call, or by a write that still needs its frame.
        this.busy = false
        this._holding = false
        this.over = false
        this._views()
        this.scratch = this.exp.js_sync_addr() >>> 0
        this.inputPtr = 0
        this.inputCap = 0
        this.rawPtr = 0
        this.rawCap = 0
        this.rawBuf = null
        this.dPtr = 0
        this.dCap = 0
        this.dBuf = null
        this.lanePtr = [0, 0, 0, 0]
        this.laneCap = [0, 0, 0, 0]
        this.laneLen = [0, 0, 0, 0]
        this._extVersion = globalState.extVersion === 0 ? 0 : -1
        this.outPtr = 0
        this.outLen = 0
        this.jsonPtr = 0
        this.jsonLen = 0
        this.auxPtr = 0
        this.auxLen = 0
        const initCaps = [4096, 1024, 4096, 1024]
        for (let k = 0; k < 4; k++) {
            const p = this.exp.js_lane(k, 0, initCaps[k]) >>> 0
            if (!p) throw new Error('jserial core allocation failed')
            this.lanePtr[k] = p
            this.laneCap[k] = initCaps[k]
        }
        this._views()
        this.sync()
        this.wc = 0
        this.fc = 0
        this.sc = 0
        this.bc = 0
        this.ascii = true
        this._resetShapeTrie()
        this.shapeInfos = []
        this._reader = null
        this._seqActive = false
        this._seqWriter = null
        this._seqCount = 0
    }

    reset () {
        this.trapped = false
        this.exp.js_reset()
        this.wc = 0
        this.fc = 0
        this.sc = 0
        this.bc = 0
        this.ascii = true
        this._resetShapeTrie()
        this.shapeInfos.length = 0
        this._seqActive = false
        this._seqWriter = null
        this._seqCount = 0
        this._reader = null
        this._views()
        this.sync()
    }

    _syncExtensions () {
        if (this._extVersion === globalState.extVersion) return
        const ptr = this.writeInput(globalState.extKinds)
        const status = this.exp.js_ext_set(ptr, 256) >>> 0
        if (status !== 0) throw new Error('jserial extension registry failed')
        this._extVersion = globalState.extVersion
    }

    _views () {
        if (this.u8 !== null && this.u8.byteLength !== 0) return
        const b = this.memory.buffer
        // Growing the memory has detached all earlier views.
        this.handedOutViews = false
        this.buf = b
        this.over = b.byteLength > MAX_KEPT_MEMORY
        this.u8 = new Uint8Array(b)
        this.u32 = new Uint32Array(b)
        this.f64 = new Float64Array(b)
        this.dv = new DataView(b)
        this.bufView = HAS_BUFFER ? Buffer.from(b) : null
    }

    sync () {
        this.exp.js_sync(this.scratch)
        this.readSync()
    }

    // While a value is written, it may hold views of this memory, and growing the
    // memory would detach them. So allocations then fail instead of growing it,
    // and `_leaveMemory` continues in a copy that nobody holds views of.
    _hold (on) {
        if (on === this._holding) return
        this._holding = on
        this.exp.js_hold_memory(on ? 1 : 0)
    }

    // `reading` keeps the bytes of the value that is being read.
    _leaveMemory (reading = false) {
        this._views()
        const exp = new WebAssembly.Instance(getCoreModule(), {}).exports
        exp.memory.grow((this.u8.length - exp.memory.buffer.byteLength) / 65536)
        // Everything the core knows is in its memory. The bytes of the last value,
        // which can be large, are not needed again.
        const to = new Uint8Array(exp.memory.buffer)
        const skip = reading ? [] : [[this.inputPtr, this.inputCap]]
        for (let i = 0; i < 2 && !reading; i++) skip.push([this.exp.js_unused(i, 0) >>> 0, this.exp.js_unused(i, 1) >>> 0])
        skip.sort((a, b) => a[0] - b[0])
        let at = 0
        for (const [ptr, len] of skip) {
            if (len < 65536) continue
            to.set(this.u8.subarray(at, ptr), at)
            at = ptr + len
        }
        to.set(this.u8.subarray(at), at)
        if (!reading) {
            exp.js_free_unused()
            if (this.inputPtr) exp.js_free(this.inputPtr, this.inputCap)
            this.inputPtr = 0
            this.inputCap = 0
        }
        this.exp = exp
        this.memory = exp.memory
        this.u8 = null
        // Views of the old memory stay readable, so nothing else would replace these.
        this.rawBuf = null
        this.dBuf = null
        this._views()
        this._holding = true
        this._hold(false)
    }

    _auxKeys (fn, arg, message) {
        // The part of the value read so far can hold views of this memory.
        if (this.handedOutViews) this._hold(true)
        let n
        try {
            n = this.exp[fn](arg) >>> 0
            if (n === 0xffffffff && this._holding) {
                this._leaveMemory(true)
                n = this.exp[fn](arg) >>> 0
            }
        } finally {
            // A new memory can be refused; later reads must be able to grow this one.
            this._hold(false)
        }
        if (n === 0xffffffff) throw new Error(message)
        this.sync()
        const p = this.auxPtr
        const len = this.auxLen
        const keys = JSON.parse(decoder.decode(this.u8.subarray(p, p + len)))
        for (let i = 0; i < keys.length; i++) {
            if (keys[i] === '__proto__') keys[i] = '__proto_'
        }
        return keys
    }

    readSync () {
        this._views()
        const u = this.u32
        const base = this.scratch >>> 2
        const p = this.lanePtr
        const l = this.laneLen
        const c = this.laneCap
        p[0] = u[base]; l[0] = u[base + 1]; c[0] = u[base + 2]
        p[1] = u[base + 3]; l[1] = u[base + 4]; c[1] = u[base + 5]
        p[2] = u[base + 6]; l[2] = u[base + 7]; c[2] = u[base + 8]
        p[3] = u[base + 9]; l[3] = u[base + 10]; c[3] = u[base + 11]
        this.outPtr = u[base + 12]
        this.outLen = u[base + 13]
        this.jsonPtr = u[base + 14]
        this.jsonLen = u[base + 15]
        this.auxPtr = u[base + 16]
        this.auxLen = u[base + 17]
    }

    _ensureLane (kind, used, need) {
        if (need <= this.laneCap[kind]) return
        if (need > MAX_LANE) throw new Error('Value too large to serialize')
        const old = this.laneCap[kind] || 1
        let cap = old
        // Doubling a large lane can ask for more than fits although the value does.
        while (cap < need) cap = cap < MAX_DOUBLED_LANE ? cap * 2 : Math.max(need, cap + (cap >>> 2))
        let p = this.exp.js_lane(kind, used, cap) >>> 0
        if (!p && this._holding) {
            this._leaveMemory()
            p = this.exp.js_lane(kind, used, cap) >>> 0
        }
        if (!p) {
            // Still a step in proportion: growing by single items would copy the lane each time.
            cap = Math.max(need, old + (old >>> 6))
            p = this.exp.js_lane(kind, used, cap) >>> 0
        }
        if (!p) throw new Error('jserial core allocation failed')
        this.lanePtr[kind] = p
        this.laneCap[kind] = cap
        this._views()
    }

    pushWord (w) {
        if (this.wc >= this.laneCap[0]) this._ensureLane(0, this.wc, this.wc + 1)
        this.u32[(this.lanePtr[0] >>> 2) + this.wc] = w >>> 0
        this.wc++
    }

    pushF64 (v) {
        if (this.fc >= this.laneCap[1]) this._ensureLane(1, this.fc, this.fc + 1)
        this.f64[(this.lanePtr[1] >>> 3) + this.fc] = v
        this.fc++
    }

    pushBigInt (v) {
        this._views()
        if (BigInt.asIntN(64, v) === v) {
            if (this.bc + 8 > this.laneCap[3]) this._ensureLane(3, this.bc, this.bc + 8)
            this.dv.setBigInt64(this.lanePtr[3] + this.bc, v)
            this.bc += 8
            return 8
        }
        const neg = v < 0n
        const absish = neg ? -v - 1n : v
        let hex
        let bits = 0
        if (absish !== 0n) {
            hex = absish.toString(16)
            const first = hex.charCodeAt(0)
            const nib = first <= 57 ? first - 48 : first - 87
            bits = (hex.length - 1) * 4 + (32 - Math.clz32(nib))
        }
        const len = Math.floor(bits / 8) + 1
        if (len > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        if (this.bc + len > this.laneCap[3]) this._ensureLane(3, this.bc, this.bc + len)
        if (neg) hex = BigInt.asUintN(len * 8, v).toString(16)
        const p = this.lanePtr[3] + this.bc
        const u = this.u8
        const pad = len * 2 - hex.length
        for (let i = 0; i < len; i++) {
            const n0 = i * 2 - pad
            const n1 = n0 + 1
            let h = 48
            let l = 48
            if (n1 >= 0) {
                if (n0 >= 0) h = hex.charCodeAt(n0)
                l = hex.charCodeAt(n1)
            }
            const hv = h <= 57 ? h - 48 : h - 87
            const lv = l <= 57 ? l - 48 : l - 87
            u[p + i] = (hv << 4) | lv
        }
        this.bc += len
        return len
    }

    pushBytes (view) {
        this._views()
        let src = view
        if (src.buffer === this.memory.buffer) src = new Uint8Array(src)
        const len = src.byteLength
        const need = this.bc + len
        if (need > this.laneCap[3]) this._ensureLane(3, this.bc, need)
        if (len) this.u8.set(src, this.lanePtr[3] + this.bc)
        this.bc = need
        return len
    }

    writeInput (bytes) {
        if (this.u8.byteLength === 0) this._views()
        let src = bytes
        if (src.buffer === this.buf) src = new Uint8Array(src)
        if (src.length > this.inputCap) {
            const newCap = Math.max(1024, Math.min(this.inputCap * 2, MAX_DOUBLED_LANE), src.length)
            // The old input is not needed any more, so its space can be reused.
            if (this.inputPtr) this.exp.js_free(this.inputPtr, this.inputCap)
            this.inputPtr = 0
            this.inputCap = 0
            let p = this.exp.js_alloc(newCap) >>> 0
            if (!p && this._holding) {
                this._leaveMemory()
                p = this.exp.js_alloc(newCap) >>> 0
            }
            if (!p) throw new Error('jserial core allocation failed')
            this.inputPtr = p
            this.inputCap = newCap
            this._views()
        }
        if (src.length) this.u8.set(src, this.inputPtr)
        return this.inputPtr
    }

    _resetShapeTrie () {
        this.shapeRoot = { k: undefined, n: undefined, m: null, id: -1, kb: 0 }
        this.shapeTrieShapes = 0
        this.shapeTrieKeyBytes = 0
    }

    clearShapes () {
        this._resetShapeTrie()
        this.shapeInfos.length = 0
        if (this._reader) this._reader.reset()
        this.exp.js_shapes_clear()
    }

    shapeFor (keys, node) {
        const json = JSON.stringify(keys)
        const bytes = encoder.encode(json)
        const ptr = this.writeInput(bytes)
        let id = this.exp.js_shape(ptr, bytes.length) >>> 0
        if (id === 0xffffffff && this._holding) {
            this._leaveMemory()
            id = this.exp.js_shape(this.writeInput(bytes), bytes.length) >>> 0
        }
        this._views()
        if (id === 0xffffffff) throw new Error('jserial core shape failed')
        if (id > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        node.id = id
        return id
    }

    newShapeNode (node, key) {
        const child = {
            k: undefined,
            n: undefined,
            m: null,
            id: -1,
            uses: 0,
            parent: node,
            edge: key,
            kb: (node.kb || 0) + key.length * 3 + 5
        }
        // A single child needs no Map: `k` and `n` hold it.
        if (node.n !== undefined) {
            if (!node.m) node.m = new Map([[node.k, node.n]])
            node.m.set(key, child)
        }
        node.k = key
        node.n = child
        return child
    }

    getShapeInfo (id) {
        let info = this.shapeInfos[id]
        if (info !== undefined) return info
        const keys = this._auxKeys('js_shape_keys', id, 'jserial core shape missing')
        this.shapeInfos[id] = keys
        return keys
    }

    getDictSlotKeys (slot) {
        return this._auxKeys('js_dict_keys', slot, 'jserial dictionary structure missing')
    }

    getSeqSlotKeys (slot) {
        return this._auxKeys('js_seq_keys', slot, 'jserial sequential structure missing')
    }

    // ---- encode ----

    encodeValue (value, mode = 'normal', context = null) {
        try {
            this.wc = 0
            this.fc = 0
            this.sc = 0
            this.bc = 0
            this.ascii = true
            if (this.handedOutViews) this._hold(true)
            const writer = new TapeWriter(this, context)
            writer.sequential = mode === 'seq'
            writer.roomyBins = mode !== 'seq'
            writer.put(value)
            writer.finish()
            this._hold(false)
            const commit = this.exp.js_tape_commit(this.wc, this.fc, this.sc, this.bc, this.ascii ? 1 : 0)
            if (commit !== 0) {
                this.clearShapes()
                return { status: commit, over: false, changed: false }
            }
            if (writer.tailEnd === this.bc) this.exp.js_tape_tail(writer.tailLen)
            let status
            this.trapped = true
            if (mode === 'dict') status = this.exp.js_encode_with_dict()
            else if (mode === 'seq') status = this.exp.js_seq_pack()
            else status = this.exp.js_encode()
            this.trapped = false
            status >>>= 0
            const dictChanged = mode === 'dict' && (status & FLAG_DICT_CHANGED) !== 0
            this.readSync()
            const low = status & FLAG_LOW
            if (low !== 0) {
                this.clearShapes()
                return { status: low, over: false, changed: false }
            }
            const over = (status & FLAG_SHAPES_OVER) !== 0 || this.shapeTrieShapes > MAX_TRIE_SHAPES || (this.shapeTrieShapes > 1 && this.shapeTrieKeyBytes > MAX_SHAPE_TRIE_KEY_BYTES)
            return { status: 0, over, changed: dictChanged }
        } catch (e) {
            this._hold(false)
            this.clearShapes()
            throw e
        }
    }

    outView () {
        return this.u8.subarray(this.outPtr, this.outPtr + this.outLen)
    }

    _seqStartPending () {
        this.wc = 0
        this.fc = 0
        this.sc = 0
        this.bc = 0
        this.ascii = true
        const writer = new TapeWriter(this, null)
        writer.sequential = true
        this.pushWord(ARR)
        this._seqWriter = writer
        this._seqCount = 0
        this._seqActive = true
    }

    _seqFinishAppend () {
        this._seqWriter.shapeLog.length = 0
        this._seqCount++
        this.u32[(this.lanePtr[0] >>> 2)] = (this._seqCount << 4) | ARR
        return (this.wc - 1) * 6 + this.fc * 4 + this.sc + this.bc +
            this._seqWriter.strs.length * 3 + this._seqWriter.keyBound
    }

    hasPending () {
        return this._seqActive
    }

    seqAppend (value) {
        if (!this._seqActive) this._seqStartPending()
        const writer = this._seqWriter
        const wb = this.wc
        const fb = this.fc
        const sb = this.sc
        const bb = this.bc
        const strs = writer.strs
        const pendingHigh = writer.pendingHigh
        const nonAscii = writer.nonAscii
        const keyBound = writer.keyBound
        try {
            writer.put(value)
        } catch (e) {
            this.wc = wb
            this.fc = fb
            this.sc = sb
            this.bc = bb
            writer.strs = strs
            writer.pendingHigh = pendingHigh
            writer.nonAscii = nonAscii
            writer.keyBound = keyBound
            writer.rollbackShapes()
            if (this._seqCount === 0) {
                this._seqActive = false
                this._seqWriter = null
                this.wc = 0
                this.fc = 0
                this.sc = 0
                this.bc = 0
                this.ascii = true
            }
            throw e
        }
        return this._seqFinishAppend()
    }

    seqCommitPending () {
        if (!this._seqActive) {
            return { status: 0, blockLen: this.exp.js_seq_pending() >>> 0 }
        }
        const writer = this._seqWriter
        writer.finish()
        const commit = this.exp.js_tape_commit(this.wc, this.fc, this.sc, this.bc, this.ascii ? 1 : 0)
        this._seqActive = false
        this._seqWriter = null
        this._seqCount = 0
        this.wc = 0
        this.fc = 0
        this.sc = 0
        this.bc = 0
        this.ascii = true
        if (commit !== 0) {
            this.clearShapes()
            return { status: commit, blockLen: 0 }
        }
        this.trapped = true
        const status = this.exp.js_seq_pack_many() >>> 0
        this.trapped = false
        this._views()
        const low = status & FLAG_LOW
        if (low !== 0) {
            this.clearShapes()
            return { status: low, blockLen: this.exp.js_seq_pending() >>> 0 }
        }
        const over = (status & FLAG_SHAPES_OVER) !== 0
        if (over) this.clearShapes()
        return { status: 0, blockLen: this.exp.js_seq_pending() >>> 0 }
    }

    _startValues () {
        this.wc = 0
        this.fc = 0
        this.sc = 0
        this.bc = 0
        this.ascii = true
        const writer = new TapeWriter(this, null)
        writer.sequential = true
        this.pushWord(ARR)
        return writer
    }

    // Append the `count` values on the tape to the pending block.
    _packValues (writer, count) {
        this.u32[this.lanePtr[0] >>> 2] = (count << 4) | ARR
        writer.finish()
        const commit = this.exp.js_tape_commit(this.wc, this.fc, this.sc, this.bc, this.ascii ? 1 : 0)
        if (commit !== 0) return commit
        this.trapped = true
        const status = this.exp.js_seq_pack_many() >>> 0
        this.trapped = false
        this._views()
        return status
    }

    encodeValues (values) {
        try {
            const n = values.length
            if (n > MAX_PAYLOAD) throw new Error('Value too large to serialize')
            let writer = this._startValues()
            let count = 0
            for (let i = 0; i < n; i++) {
                // Binaries leave the tape while they are still in the CPU cache.
                if (this.bc >= PACK_BYTES) {
                    const low = this._packValues(writer, count) & FLAG_LOW
                    if (low !== 0) {
                        this.clearShapes()
                        return { status: low, over: false }
                    }
                    writer = this._startValues()
                    count = 0
                }
                const wb = this.wc
                const fb = this.fc
                const sb = this.sc
                const bb = this.bc
                const strs = writer.strs
                const pendingHigh = writer.pendingHigh
                const nonAscii = writer.nonAscii
                const keyBound = writer.keyBound
                try {
                    writer.put(values[i])
                } catch (e) {
                    this.wc = wb
                    this.fc = fb
                    this.sc = sb
                    this.bc = bb
                    writer.strs = strs
                    writer.pendingHigh = pendingHigh
                    writer.nonAscii = nonAscii
                    writer.keyBound = keyBound
                    if (count > 0) this._packValues(writer, count)
                    throw e
                }
                count++
            }
            const status = this._packValues(writer, count)
            const low = status & FLAG_LOW
            if (low !== 0) {
                this.clearShapes()
                return { status: low, over: false }
            }
            return { status: 0, over: (status & FLAG_SHAPES_OVER) !== 0 }
        } catch (e) {
            this.clearShapes()
            throw e
        }
    }

    seqPending () {
        return this.exp.js_seq_pending() >>> 0
    }

    seqFlush () {
        this.trapped = true
        const status = this.exp.js_seq_flush() >>> 0
        this.trapped = false
        this.sync()
        return status & FLAG_LOW
    }

    // Pending block bytes without compression. They define their own records.
    seqTakeRaw () {
        if (this.exp.js_seq_take_raw() !== 0) throw new Error('Serialization failed')
        this.sync()
        return this.outView().slice()
    }

    seqAppendRaw (bytes) {
        const len = bytes.length
        const ptr = this.writeInput(bytes)
        const status = this.exp.js_seq_append_raw(ptr, len) >>> 0
        this.sync()
        return status
    }

    blockFeed (bytes) {
        this._views()
        const src = bytes.buffer === this.buf ? new Uint8Array(bytes) : bytes
        const ptr = this.exp.js_block_reserve(src.length) >>> 0
        this._views()
        if (!ptr) return 1
        this.u8.set(src, ptr)
        this.exp.js_block_commit(src.length)
        return 0
    }

    blockNeed () {
        return this.exp.js_block_need() >>> 0
    }

    _prefetchBlockShapes () {
        const n = this.exp.js_block_batch_shapes() >>> 0
        if (n === 0) return
        const ids = new Array(n)
        for (let i = 0; i < n; i++) ids[i] = this.exp.js_block_batch_shape(i) >>> 0
        for (let i = 0; i < n; i++) {
            if (this.shapeInfos[ids[i]] === undefined) this.getShapeInfo(ids[i])
        }
    }

    blockNextBatch (copyBuffers, sink) {
        this._syncExtensions()
        const res = this.exp.js_block_next_batch() >>> 0
        this.readSync()
        if (res === 0) return { status: 0, needMore: true }
        const count = res & 0x3fffffff
        const over = (res & 0x40000000) !== 0
        const failed = (res & 0x80000000) !== 0
        if (count === 0) {
            const code = (this.exp.js_block_batch_error() >>> 0) || 1
            this.clearShapes()
            return { status: code, needMore: false }
        }
        const errorStatus = failed ? ((this.exp.js_block_batch_error() >>> 0) || 1) : 0
        try {
            if (!copyBuffers) this._prefetchBlockShapes()
            const res = this.readBlock(copyBuffers, sink)
            if (res.failed) this.exp.js_block_abort(res.consumed)
            if (over) this.clearShapes()
            return { status: 0, needMore: false, failed: res.failed, error: res.error, errorStatus }
        } catch (e) {
            this.clearShapes()
            throw e
        }
    }

    // ---- decode ----

    decodeValue (bytes, copyBuffers = false, mode = 'normal', reloaded = false) {
        this._syncExtensions()
        // writeInput may grow the memory and detach `bytes`; keep its length.
        const len = bytes.length
        const ptr = this.writeInput(bytes)
        // Views of an earlier value end here, because its bytes are replaced.
        this.handedOutViews = false
        this.trapped = true
        const status = (mode === 'dict'
            ? this.exp.js_decode_with_dict(ptr, len, reloaded ? 1 : 0)
            : this.exp.js_decode(ptr, len)) >>> 0
        this.trapped = false
        this.readSync()
        const low = status & FLAG_LOW
        if (low !== 0) {
            this.clearShapes()
            return { status: low, over: false }
        }
        const over = (status & FLAG_SHAPES_OVER) !== 0
        try {
            const value = this.readTape(copyBuffers)
            if (over) this.clearShapes()
            return { status: 0, over, value }
        } catch (e) {
            this.clearShapes()
            throw e
        }
    }

    _initReader () {
        const inst = this
        const shapes = this.shapeInfos
        let ctors = []
        let uses = []
        let rawCtors = []
        let wideKeys = []
        let wideUses = []
        let wideCtors = []
        // Dictionary slots use indexes 0..31, sequential slots 32..95.
        let slotKeys = []
        let slotCtors = []
        let slotUses = []
        let slotGens = []
        let ctorCost = 0
        let W = this.u32
        let F = this.f64
        let U = this.u8
        let B = this.buf
        let BV = this.bufView
        let DV = this.dv
        let sTotal = 0
        let wi = 0
        let fi = 0
        let si = 0
        let bo = 0
        let S = ''
        let copyBuffers = false

        const decodeStringLane = (sPtr, sLen) => {
            if (sLen === 0) return ''
            if (sLen <= 16) {
                const short = decodeAsciiShort(U, sPtr, sLen)
                if (short !== null) return short
            }
            if (BV) {
                return HAS_UTF8_SLICE
                    ? BV.utf8Slice(sPtr, sPtr + sLen)
                    : BV.toString('utf8', sPtr, sPtr + sLen)
            }
            return decoder.decode(U.subarray(sPtr, sPtr + sLen))
        }

        const decodeLongString = (at, len) => {
            if (BV) {
                return HAS_UTF8_SLICE
                    ? BV.utf8Slice(at, at + len)
                    : BV.toString('utf8', at, at + len)
            }
            return decoder.decode(U.subarray(at, at + len))
        }

        const validName = /^[a-zA-Z_$][a-zA-Z\d_$]*$/
        // Cheap to compile; replaces itself with the inlined constructor once
        // the key set turns out to be frequent.
        const makeShortCtor = (keys, list, at) => {
            if (keys.length > 256 || keys.includes('__proto__')) return null
            let short
            const grow = () => {
                const cost = keys.length <= 16 ? keys.length * 16 + 64 : keys.length * 3 + 12
                if (ctorCost + cost > MAX_CTOR_COST) return null
                const fn = makeCtor(keys)
                if (fn === null) {
                    if (list[at] === short) list[at] = false
                    return fill(keys)
                }
                ctorCost += cost
                if (list[at] === short) list[at] = fn
                return fn()
            }
            try {
                short = new Function('g', 'grow', 'n', 'return function(){if(--n<0){var r=grow();if(r)return r;n=' +
                    FULL_CTOR_USES + '}return {' +
                    keys.map((k) => JSON.stringify(k) + ':g()').join(',') + '}}')(fastGet, grow, FULL_CTOR_USES)
            } catch (e) {
                return null
            }
            return short
        }

        const makeCtor = (keys) => {
            const n = keys.length
            if (n > 256) return null
            const parts = new Array(n)
            const names = new Array(n)
            const full = n <= 16
            let code = full ? 'var r,t,n,at,a,c,id' : 'var r,t'
            for (let i = 0; i < n; i++) {
                const k = keys[i]
                if (k === '__proto__') return null
                parts[i] = validName.test(k) ? k : JSON.stringify(k)
                names[i] = 'v' + i
                code += ',v' + i
            }
            code += ';'
            for (let i = 0; i < n; i++) {
                const v = names[i]
                if (full) {
                    code +=
                        `r=W[wi];t=r&15;` +
                        `if(t===4){wi++;${v}=r>>4}` +
                        `else if(t===13&&(r>>>4)===BIN_REF){wi++;n=W[wi++];at=W[wi++];` +
                        `${v}=copyBuffers?(HAS_BUFFER?Uint8Array.prototype.slice.call(BV,at,at+n):U.slice(at,at+n)):` +
                        `(inst.handedOutViews=true,HAS_BUFFER?BV.subarray(at,at+n):U.subarray(at,at+n))}` +
                        `else if(t===6){wi++;n=r>>>4;if(n===0){${v}=''}else{a=si;si=a+n;${v}=(a===0&&si===sTotal)?S:S.slice(a,si)}}` +
                        `else if(t===5){wi++;${v}=F[fi++]}` +
                        `else if(t===8){id=r>>>4;` +
                        `if(id<WIDE_SHAPE){c=ctors[id];if(c){wi++;${v}=c()}else{${v}=fastGet()}}` +
                        `else if(id&WIDE_SLOT){c=slotCtors[((id&WIDE_SEQ)!==0?32:0)+(id&63)];if(c){wi++;${v}=c()}else{${v}=get()}}` +
                        `else{${v}=fastGet()}}` +
                        `else if(t===0){wi++;${v}=null}` +
                        `else if(t===1){wi++;${v}=false}` +
                        `else if(t===2){wi++;${v}=true}` +
                        `else if(t===3){wi++;${v}=undefined}` +
                        `else if(t===10){wi++;${v}=new Date(F[fi++])}` +
                        `else if(t===11){wi++;n=r>>>4;at=bo;bo=at+n;${v}=n===8?DV.getBigInt64(at):bigintFromBytes(U,DV,at,n)}` +
                        `else if(t===9){wi++;n=r>>>4;at=bo;bo=at+n;` +
                        `${v}=copyBuffers?(HAS_BUFFER?Uint8Array.prototype.slice.call(BV,at,at+n):U.slice(at,at+n)):` +
                        `(inst.handedOutViews=true,HAS_BUFFER?BV.subarray(at,at+n):U.subarray(at,at+n))}` +
                        `else{${v}=fastGet()}`
                } else {
                    code += `r=W[wi];t=r&15;${v}=t===4?(wi++,r>>4):t===5?(wi++,F[fi++]):fastGet();`
                }
            }
            try {
                return eval('(function(){' + code + ';return {' + parts.map((p, i) => p + ':' + names[i]).join(',') + '}})')
            } catch (e) {
                return null
            }
        }

        const fill = (keys) => {
            const obj = {}
            for (let i = 0; i < keys.length; i++) obj[keys[i]] = fastGet()
            return obj
        }

        const construct = (keys, list, counts, at, slot = false) => {
            const c = list[at]
            if (c) return c()
            if (c === undefined) {
                const u = (counts[at] || 0) + 1
                counts[at] = u
                if (u >= CTOR_USES) {
                    const cost = keys.length * 3 + 12
                    if (!slot && ctorCost + cost > MAX_CTOR_COST) {
                        dropCtors()
                    } else {
                        if (!slot) ctorCost += cost
                        const fn = makeShortCtor(keys, list, at)
                        list[at] = fn === null ? false : fn
                        if (fn !== null) return fn()
                    }
                }
            }
            return fill(keys)
        }

        const clearWide = () => {
            if (wideKeys.length !== 0) {
                wideKeys.length = 0
                wideUses.length = 0
                wideCtors.length = 0
            }
        }

        const readWideSlotObj = (seq, slot, gen) => {
            const idx = slot + (seq ? 32 : 0)
            let keys = slotKeys[idx]
            if (keys === undefined || slotGens[idx] !== gen) {
                keys = seq ? inst.getSeqSlotKeys(slot) : inst.getDictSlotKeys(slot)
                slotKeys[idx] = keys
                slotCtors[idx] = undefined
                slotUses[idx] = 0
                slotGens[idx] = gen
                W = inst.u32
                F = inst.f64
                U = inst.u8
                B = inst.buf
                BV = inst.bufView
                DV = inst.dv
            }
            return construct(keys, slotCtors, slotUses, idx, true)
        }

        const readObj = (id) => {
            if (id >= WIDE_SHAPE) {
                if (id & WIDE_SLOT) {
                    return readWideSlotObj(
                        (id & WIDE_SEQ) !== 0,
                        id & 63,
                        (id >>> 6) & 0x7ffff
                    )
                }
                const k = id - WIDE_SHAPE
                return construct(wideKeys[k], wideCtors, wideUses, k)
            }
            let keys = shapes[id]
            if (keys === undefined) {
                keys = inst.getShapeInfo(id)
                W = inst.u32
                F = inst.f64
                U = inst.u8
                B = inst.buf
                BV = inst.bufView
                DV = inst.dv
            }
            return construct(keys, ctors, uses, id)
        }

        const readWideRecord = (n, slotWord) => {
            const keys = new Array(n)
            for (let i = 0; i < n; i++) {
                const a = si
                si = a + (W[wi++] >>> 4)
                const k = S.slice(a, si)
                keys[i] = k === '__proto__' ? '__proto_' : k
            }
            if (slotWord === undefined) {
                wideKeys.push(keys)
                wideUses.push(1)
                wideCtors.push(undefined)
                return fill(keys)
            }
            const slot = slotWord & 63
            const gen = (slotWord >>> 6) & 0x7ffff
            const idx = 32 + slot
            const old = slotKeys[idx]
            let same = old !== undefined && old.length === n
            if (same) {
                for (let i = 0; i < n; i++) {
                    if (old[i] !== keys[i]) {
                        same = false
                        break
                    }
                }
            }
            if (same) {
                slotGens[idx] = gen
                return readWideSlotObj(true, slot, gen)
            }
            slotKeys[idx] = keys
            slotCtors[idx] = undefined
            slotUses[idx] = 1
            slotGens[idx] = gen
            return fill(keys)
        }

        const readWideMap = (n) => {
            const obj = {}
            for (let i = 0; i < n; i++) {
                const x = W[wi++]
                const tag = x & 15
                let k
                if (tag === 6) {
                    const a = si
                    si = a + (x >>> 4)
                    k = S.slice(a, si)
                    if (k === '__proto__') k = '__proto_'
                } else {
                    k = tag === 4 ? x >> 4 : F[fi++]
                }
                const vw = W[wi]
                const vt = vw & 15
                if (vt === 4) {
                    wi++
                    obj[k] = vw >> 4
                } else if (vt === 5) {
                    wi++
                    obj[k] = F[fi++]
                } else if (vt === 6) {
                    wi++
                    const sl = vw >>> 4
                    if (sl === 0) {
                        obj[k] = ''
                    } else {
                        const a = si
                        si = a + sl
                        obj[k] = (a === 0 && si === sTotal) ? S : S.slice(a, si)
                    }
                } else {
                    obj[k] = fastGet()
                }
            }
            return obj
        }

        const dropCtors = () => {
            ctors = []
            uses = []
            rawCtors = []
            for (let i = 0; i < wideCtors.length; i++) {
                wideCtors[i] = undefined
                wideUses[i] = 0
            }
            ctorCost = 0
        }
        let rawAt = 0
        const rawNext = () => {
            const b = U[rawAt++]
            if (b < 64) return b
            if (b === 204) return U[rawAt++]
            if (b >= 224) return b - 256
            const at = rawAt
            if (b === 205) {
                rawAt = at + 2
                return (U[at] << 8) | U[at + 1]
            }
            rawAt = at + 4
            return ((U[at] << 24) | (U[at + 1] << 16) | (U[at + 2] << 8) | U[at + 3]) >>> 0
        }
        const makeShortRaw = (keys, id) => {
            if (keys.length > 256 || keys.includes('__proto__')) return false
            const cost = keys.length * 3 + 12
            if (ctorCost + cost > MAX_CTOR_COST) {
                dropCtors()
                return undefined
            }
            let make
            try {
                make = new Function('g', 'return function(){return {' + keys.map((k) => JSON.stringify(k) + ':g()').join(',') + '}}')(rawNext)
            } catch (e) {
                return false
            }
            ctorCost += cost
            let left = FULL_CTOR_USES
            return (at) => {
                if (--left < 0) {
                    left = FULL_CTOR_USES
                    const full = makeFullRaw(keys)
                    if (full) {
                        rawCtors[id] = full
                        return full(at)
                    }
                }
                rawAt = at
                return make()
            }
        }
        const makeFullRaw = (keys) => {
            const cost = keys.length * 16 + 64
            if (ctorCost + cost > MAX_CTOR_COST) return null
            const parts = new Array(keys.length)
            const names = new Array(keys.length)
            let code = 'var b'
            for (let i = 0; i < keys.length; i++) {
                const k = keys[i]
                parts[i] = validName.test(k) ? k : JSON.stringify(k)
                names[i] = 'v' + i
                code += ',' + names[i]
            }
            code += ';'
            for (let i = 0; i < keys.length; i++) {
                const v = names[i]
                code +=
                    `b=U[at++];if(b<64){${v}=b}` +
                    `else if(b===204){${v}=U[at++]}` +
                    `else if(b>=224){${v}=b-256}` +
                    `else if(b===205){${v}=(U[at]<<8)|U[at+1];at+=2}` +
                    `else{${v}=((U[at]<<24)|(U[at+1]<<16)|(U[at+2]<<8)|U[at+3])>>>0;at+=4};`
            }
            ctorCost += cost
            return eval('(function(at){' + code + 'return {' + parts.map((p, i) => p + ':' + names[i]).join(',') + '}})')
        }

        const readScalarRec = (id, at) => {
            let keys = shapes[id]
            if (keys === undefined) {
                keys = inst.getShapeInfo(id)
                W = inst.u32
                F = inst.f64
                U = inst.u8
                B = inst.buf
                BV = inst.bufView
                DV = inst.dv
            }
            let fn = rawCtors[id]
            if (fn === undefined && (uses[id] = (uses[id] || 0) + 1) >= CTOR_USES) {
                fn = makeShortRaw(keys, id)
                rawCtors[id] = fn
            }
            if (fn) return fn(at)
            const obj = {}
            for (let i = 0; i < keys.length; i++) {
                const b = U[at++]
                let v
                if (b < 64) v = b
                else if (b === 204) v = U[at++]
                else if (b >= 224) v = b - 256
                else if (b === 205) {
                    v = (U[at] << 8) | U[at + 1]
                    at += 2
                } else {
                    v = ((U[at] << 24) | (U[at + 1] << 16) | (U[at + 2] << 8) | U[at + 3]) >>> 0
                    at += 4
                }
                const k = keys[i]
                obj[k === '__proto__' ? '__proto_' : k] = v
            }
            return obj
        }

        const readBinArray = (n) => {
            const list = new Array(n)
            let w = wi
            if (copyBuffers) {
                if (HAS_BUFFER) {
                    for (let j = 0; j < n; j++) {
                        const len = W[w++]
                        const at = W[w++]
                        list[j] = Uint8Array.prototype.slice.call(BV, at, at + len)
                    }
                } else {
                    for (let j = 0; j < n; j++) {
                        const len = W[w++]
                        const at = W[w++]
                        list[j] = U.slice(at, at + len)
                    }
                }
            } else if (HAS_BUFFER) {
                inst.handedOutViews = true
                for (let j = 0; j < n; j++) {
                    const len = W[w++]
                    const at = W[w++]
                    list[j] = BV.subarray(at, at + len)
                }
            } else {
                inst.handedOutViews = true
                for (let j = 0; j < n; j++) {
                    const len = W[w++]
                    const at = W[w++]
                    list[j] = U.subarray(at, at + len)
                }
            }
            wi = w
            return list
        }

        const readTyped = (code) => {
            if (code === SCALAR_REC) {
                const id = W[wi++]
                const at = W[wi++]
                return readScalarRec(id, at)
            }
            if (code === LONG_STR) {
                const len = W[wi++]
                const at = W[wi++]
                return decodeLongString(at, len)
            }
            const len = W[wi++]
            if (code === BIN_REF) {
                const at = W[wi++]
                if (copyBuffers) {
                    if (HAS_BUFFER) return Uint8Array.prototype.slice.call(BV, at, at + len)
                    return U.slice(at, at + len)
                }
                inst.handedOutViews = true
                if (HAS_BUFFER) return BV.subarray(at, at + len)
                return U.subarray(at, at + len)
            }
            if (code === BIN_ARR) return readBinArray(len)
            if (code === BIG_ARR) {
                const n = len
                const at = W[wi++]
                const arr = new Array(n)
                for (let i = 0; i < n; i++) arr[i] = DV.getBigInt64(at + i * 9)
                return arr
            }
            if (code === WIDE_MAP) return readWideMap(len)
            if (code === WIDE_REC) return readWideRecord(len)
            if (code === WIDE_REC_SLOT) {
                const slot = W[wi++]
                return readWideRecord(len, slot)
            }
            const off = bo
            bo = off + len
            if (code >= 0x100) {
                const type = code & 0xff
                const ext = globalState.readByType.get(type)
                if (typeof ext !== 'function') throw new Error('Unknown extension ' + type)
                // Always a copy: the next write reuses the bytes lane while it
                // still reads its value.
                const data = HAS_BUFFER
                    ? Uint8Array.prototype.slice.call(BV, off, off + len)
                    : U.slice(off, off + len)
                return readExtension(ext, data, readAtUnsupported)
            }
            return makeTypedArray(code, U.subarray(off, off + len))
        }

        const readMap = (n) => {
            const map = new Map()
            for (let i = 0; i < n; i++) {
                let x = W[wi]
                let k
                if ((x & 15) === 4) {
                    wi++
                    k = x >> 4
                } else {
                    k = fastGet()
                }
                x = W[wi]
                let v
                if ((x & 15) === 4) {
                    wi++
                    v = x >> 4
                } else if ((x & 15) === 5) {
                    wi++
                    v = F[fi++]
                } else {
                    v = fastGet()
                }
                map.set(k, v)
            }
            return map
        }

        const get = () => {
            const w = W[wi++]
            switch (w & 15) {
                case 6: {
                    const n = w >>> 4
                    if (n === 0) return ''
                    const a = si
                    si = a + n
                    return S.slice(a, si)
                }
                case 4:
                    return w >> 4
                case 8: {
                    const id = w >>> 4
                    if (id < WIDE_SHAPE) {
                        const c = ctors[id]
                        return c ? c() : readObj(id)
                    }
                    if (id & WIDE_SLOT) {
                        const c = slotCtors[((id & WIDE_SEQ) !== 0 ? 32 : 0) + (id & 63)]
                        if (c) return c()
                    }
                    return readObj(id)
                }
                case 7: {
                    const n = w >>> 4
                    const arr = new Array(n)
                    for (let i = 0; i < n; i++) {
                        const x = W[wi]
                        switch (x & 15) {
                            case 4:
                                wi++
                                arr[i] = x >> 4
                                break
                            case 6: {
                                wi++
                                const sl = x >>> 4
                                if (sl === 0) {
                                    arr[i] = ''
                                } else {
                                    const a = si
                                    si = a + sl
                                    arr[i] = S.slice(a, si)
                                }
                                break
                            }
                            case 5: {
                                wi++
                                arr[i] = F[fi++]
                                break
                            }
                            case 8: {
                                const c = ctors[x >>> 4]
                                if (c) {
                                    wi++
                                    arr[i] = c()
                                } else {
                                    arr[i] = get()
                                }
                                break
                            }
                            case 13: {
                                wi++
                                if ((x >>> 4) === FLOAT_ARR) {
                                    const cnt = W[wi++]
                                    wi++
                                    for (let j = 0; j < cnt; j++) arr[i + j] = F[fi + j]
                                    fi += cnt
                                    i += cnt - 1
                                } else {
                                    arr[i] = readTyped(x >>> 4)
                                }
                                break
                            }
                            case 0:
                                wi++
                                arr[i] = null
                                break
                            case 1:
                                wi++
                                arr[i] = false
                                break
                            case 2:
                                wi++
                                arr[i] = true
                                break
                            case 3:
                                wi++
                                arr[i] = undefined
                                break
                            default:
                                arr[i] = get()
                        }
                    }
                    return arr
                }
                case 5:
                    return F[fi++]
                case 0:
                    return null
                case 1:
                    return false
                case 2:
                    return true
                case 3:
                    return undefined
                case 9: {
                    const n = w >>> 4
                    const off = bo
                    bo = off + n
                    if (copyBuffers) {
                        if (HAS_BUFFER) return Uint8Array.prototype.slice.call(BV, off, off + n)
                        return U.slice(off, off + n)
                    }
                    inst.handedOutViews = true
                    if (HAS_BUFFER) return BV.subarray(off, off + n)
                    return U.subarray(off, off + n)
                }
                case 10:
                    return new Date(F[fi++])
                case 11: {
                    const n = w >>> 4
                    const off = bo
                    bo = off + n
                    return n === 8 ? DV.getBigInt64(off) : bigintFromBytes(U, DV, off, n)
                }
                case 12: {
                    const n = w >>> 4
                    const set = new Set()
                    for (let i = 0; i < n; i++) set.add(fastGet())
                    return set
                }
                case 13:
                    return readTyped(w >>> 4)
                case 14:
                    return readMap(w >>> 4)
                case 15: {
                    const typeId = w >>> 4
                    return applyExtensionValue(typeId, get())
                }
            }
            throw new Error('Invalid core tape')
        }

        const fastGet = () => {
            const w = W[wi]
            const t = w & 15
            if (t === 4) {
                wi++
                return w >> 4
            }
            if (t === 6) {
                wi++
                const n = w >>> 4
                if (n === 0) return ''
                const a = si
                si = a + n
                return S.slice(a, si)
            }
            if (t === 5) {
                wi++
                return F[fi++]
            }
            if (t === 8) {
                const id = w >>> 4
                if (id < WIDE_SHAPE) {
                    const c = ctors[id]
                    if (c) {
                        wi++
                        return c()
                    }
                    return get()
                }
                if (id & WIDE_SLOT) {
                    const c = slotCtors[((id & WIDE_SEQ) !== 0 ? 32 : 0) + (id & 63)]
                    if (c) {
                        wi++
                        return c()
                    }
                }
                return get()
            }
            return get()
        }

        const reader = (wStart, wLen, fStart, fLen, sPtr, sLen, bPtr, bLen, cb) => {
            W = inst.u32
            F = inst.f64
            U = inst.u8
            B = inst.buf
            BV = inst.bufView
            DV = inst.dv
            wi = wStart
            fi = fStart
            bo = bPtr
            si = 0
            copyBuffers = cb
            clearWide()
            S = decodeStringLane(sPtr, sLen)
            sTotal = S.length
            const value = get()
            S = ''
            clearWide()
            if (wi !== wStart + wLen || fi !== fStart + fLen ||
                si !== sTotal || bo !== bPtr + bLen) {
                throw new Error('Invalid core tape')
            }
            return value
        }
        reader.block = (wStart, wLen, fStart, fLen, sPtr, sLen, bPtr, bLen, cb, sink) => {
            W = inst.u32
            F = inst.f64
            U = inst.u8
            B = inst.buf
            BV = inst.bufView
            DV = inst.dv
            wi = wStart
            fi = fStart
            bo = bPtr
            si = 0
            copyBuffers = cb
            clearWide()
            if (!cb) inst.handedOutViews = true
            S = decodeStringLane(sPtr, sLen)
            sTotal = S.length
            const root = W[wi++]
            if ((root & T_MASK) !== ARR) {
                S = ''
                clearWide()
                throw new Error('Invalid core tape')
            }
            const n = root >>> 4
            const batch = typeof sink.pushBlock === 'function' && globalState.readByType.size === 0
            const values = batch ? new Array(n) : null
            let error = null
            let failed = false
            let i = 0
            try {
                for (; i < n; i++) {
                    let value
                    const x = W[wi]
                    if ((x & 15) === 8) {
                        const id = x >>> 4
                        let c
                        if (id < WIDE_SHAPE) c = ctors[id]
                        else if (id & WIDE_SLOT) c = slotCtors[((id & WIDE_SEQ) !== 0 ? 32 : 0) + (id & 63)]
                        if (c) {
                            wi++
                            value = c()
                        } else {
                            value = get()
                        }
                    } else {
                        value = get()
                    }
                    if (batch) values[i] = value
                    else sink.push(value)
                }
            } catch (e) {
                error = e
                failed = true
                if (batch) values.length = i
            }
            S = ''
            clearWide()
            if (batch && i > 0) sink.pushBlock(values)
            if (failed) return { failed, error, consumed: i }
            if (wi !== wStart + wLen || fi !== fStart + fLen ||
                si !== sTotal || bo !== bPtr + bLen) {
                throw new Error('Invalid core tape')
            }
            return { failed: false, error: null }
        }
        reader.reset = () => {
            dropCtors()
            clearWide()
        }
        reader.resetSlots = () => {
            slotKeys = []
            slotCtors = []
            slotUses = []
            slotGens = []
        }
        this._reader = reader
        return reader
    }

    readBlock (copyBuffers, sink) {
        this._views()
        const reader = this._reader || this._initReader()
        return reader.block(
            this.lanePtr[0] >>> 2,
            this.laneLen[0],
            this.lanePtr[1] >>> 3,
            this.laneLen[1],
            this.lanePtr[2],
            this.laneLen[2],
            this.lanePtr[3],
            this.laneLen[3],
            copyBuffers,
            sink
        )
    }

    readTape (copyBuffers) {
        const reader = this._reader || this._initReader()
        return reader(
            this.lanePtr[0] >>> 2,
            this.laneLen[0],
            this.lanePtr[1] >>> 3,
            this.laneLen[1],
            this.lanePtr[2],
            this.laneLen[2],
            this.lanePtr[3],
            this.laneLen[3],
            copyBuffers
        )
    }

    compressMsgpackFrame (bytes) {
        this._views()
        let src = bytes
        if (src.buffer === this.memory.buffer) src = new Uint8Array(src)
        const srcLen = src.length
        if (srcLen === 0) return null
        const bound = 30 + srcLen + Math.floor(srcLen / 10)
        const srcPtr = this.exp.js_alloc(srcLen) >>> 0
        const dstPtr = this.exp.js_alloc(bound) >>> 0
        if (!srcPtr || !dstPtr) {
            if (srcPtr) this.exp.js_free(srcPtr, srcLen)
            if (dstPtr) this.exp.js_free(dstPtr, bound)
            return null
        }
        try {
            this._views()
            this.u8.set(src, srcPtr)
            this.trapped = true
            const rv = this.exp.compress_with_header(srcPtr, srcLen, dstPtr, bound) >>> 0
            this.trapped = false
            this._views()
            if (!rv) return null
            const start = rv & 0x1F
            const total = rv >>> 5
            return this.u8.slice(dstPtr + start, dstPtr + start + total)
        } finally {
            this.exp.js_free(srcPtr, srcLen)
            this.exp.js_free(dstPtr, bound)
        }
    }

    decompressFrame (bytes) {
        this._views()
        let src = bytes
        if (src.buffer === this.memory.buffer) src = new Uint8Array(src)
        const srcLen = src.length
        if (srcLen === 0) return { status: 7 }
        let srcPtr = 0
        let dstPtr = 0
        let dstCap = 0
        try {
            srcPtr = this.exp.js_alloc(srcLen) >>> 0
            if (!srcPtr) return { status: 12 }
            this._views()
            this.u8.set(src, srcPtr)
            const size = this.exp.get_decompressed_size(srcPtr, srcLen) >>> 0
            if (size === 0) return { status: 7 }
            dstCap = size
            dstPtr = this.exp.js_alloc(dstCap) >>> 0
            if (!dstPtr) return { status: 12 }
            this._views()
            this.trapped = true
            const written = this.exp.decompress_with_header(srcPtr, srcLen, dstPtr, dstCap) >>> 0
            this.trapped = false
            this._views()
            if (written === 0) return { status: 6 }
            return { status: 0, bytes: this.u8.slice(dstPtr, dstPtr + written) }
        } finally {
            if (srcPtr) this.exp.js_free(srcPtr, srcLen)
            if (dstPtr) this.exp.js_free(dstPtr, dstCap)
        }
    }

    _memView (ptr, cap) {
        return HAS_BUFFER ? Buffer.from(this.buf, ptr, cap) : new Uint8Array(this.buf, ptr, cap)
    }

    // Buffer msgpackr may pack straight into. Never allocates: growing the
    // memory would detach binaries the value being packed may still refer
    // to, so growth happens in compressRaw after packing instead.
    packTarget () {
        this._views()
        if (this.rawPtr === 0) return null
        if (this.rawBuf === null || this.rawBuf.buffer !== this.buf) {
            this.rawBuf = this._memView(this.rawPtr, this.rawCap)
        }
        return this.rawBuf
    }

    _growRaw (cap) {
        if (this.rawPtr !== 0) this.exp.js_free(this.rawPtr, this.rawCap)
        this.rawPtr = 0
        this.rawCap = 0
        this.rawBuf = null
        let ptr = this.exp.js_alloc(cap) >>> 0
        if (ptr === 0 && this._holding) {
            this._leaveMemory()
            ptr = this.exp.js_alloc(cap) >>> 0
        }
        if (ptr === 0) return false
        this.rawPtr = ptr
        this.rawCap = cap
        this._views()
        this.rawBuf = this._memView(ptr, cap)
        return true
    }

    _dst (cap) {
        if (cap > this.dCap) {
            const newCap = Math.max(cap, 65536, this.dCap * 2)
            if (this.dPtr !== 0) this.exp.js_free(this.dPtr, this.dCap)
            this.dPtr = 0
            this.dBuf = null
            this.dCap = 0
            let ptr = this.exp.js_alloc(newCap) >>> 0
            if (ptr === 0 && this._holding) {
                this._leaveMemory()
                ptr = this.exp.js_alloc(newCap) >>> 0
            }
            if (ptr === 0) return false
            this.dPtr = ptr
            this.dCap = newCap
        }
        this._views()
        if (this.dBuf === null || this.dBuf.buffer !== this.buf) {
            this.dBuf = this._memView(this.dPtr, this.dCap)
            this.dBuf.subarray = subarrayForMsgpackr
        }
        return true
    }

    // Compress bytes msgpackr already packed into a frame that is a view of
    // this memory. Bytes packed outside this memory are copied in here, after
    // packing. msgpackr leaves a pack buffer that cannot hold three bytes for
    // each character of a string, so the buffer grows for the next call until
    // it can.
    compressRaw (packed) {
        const n = packed.length
        if (n === 0) return null
        let src
        if (this.rawPtr !== 0 && packed.buffer === this.buf && packed.byteOffset === this.rawPtr) {
            src = this.rawPtr
        } else {
            let bytes = packed
            if (this.rawCap < n * 3 + 4096) {
                if (bytes.buffer === this.buf) bytes = new Uint8Array(bytes)
                const want = Math.max(n, 65536, this.rawCap * 2)
                if (!this._growRaw(want) && (want === n || !this._growRaw(n))) return null
            }
            this.u8.set(bytes, this.rawPtr)
            src = this.rawPtr
        }
        const bound = 30 + n + ((n / 10) | 0)
        if (bound > this.dCap && !this._dst(bound)) return null
        this.trapped = true
        const rv = this.exp.compress_with_header(src, n, this.dPtr, bound) >>> 0
        this.trapped = false
        if (this.u8.byteLength === 0) this._views()
        if (rv === 0) return null
        const at = this.dPtr + (rv & 31)
        const size = rv >>> 5
        return this.u8.subarray(at, at + size)
    }

    // Decompress a frame straight into the destination buffer. Returns the
    // decompressed length, -7 for a bad header and -6 on failure.
    decompressRaw (bytes) {
        // writeInput may grow the memory and detach `bytes`; keep its length.
        const len = bytes.length
        let src
        const u8 = this.u8
        if (bytes.buffer !== this.buf && len <= this.inputCap && u8.byteLength !== 0) {
            src = this.inputPtr
            if (len !== 0) u8.set(bytes, src)
        } else {
            src = this.writeInput(bytes)
        }
        if (this.dCap < 65536 || this.dBuf === null || this.dBuf.buffer.byteLength === 0) {
            if (!this._dst(65536)) return -6
        }
        const exp = this.exp
        this.trapped = true
        let n = exp.decompress_with_header(src, len, this.dPtr, this.dCap)
        if (n === 0) {
            const size = exp.get_decompressed_size(src, len) >>> 0
            if (size === 0) {
                this.trapped = false
                return -7
            }
            if (size <= this.dCap || !this._dst(size)) {
                this.trapped = false
                return -6
            }
            n = exp.decompress_with_header(src, len, this.dPtr, this.dCap)
        }
        this.trapped = false
        return n === 0 ? -6 : n
    }

    // ---- dictionary / json helpers used by later layers ----

    dictLoad (bytes) {
        // The value to be written may hold views of the bytes replaced here.
        if (this.handedOutViews) this._leaveMemory()
        const len = bytes.length
        const ptr = this.writeInput(bytes)
        this.trapped = true
        const status = this.exp.js_dict_load(ptr, len) >>> 0
        this.trapped = false
        this.sync()
        this.clearShapes()
        if (status === 0 && this._reader) this._reader.resetSlots()
        return status
    }

    dictSave () {
        this.trapped = true
        const status = this.exp.js_dict_save() >>> 0
        this.trapped = false
        this.sync()
        return status
    }

    // ---- streaming frame helpers ----

    frameHeaderLength (bytes, offset, maxData) {
        const ptr = this.writeInput(bytes)
        this.trapped = true
        const res = this.exp.js_frame_header(ptr, bytes.length, offset, maxData) >>> 0
        this.trapped = false
        return res
    }

    frameFeed (bytes) {
        if (!bytes || bytes.length === 0) return 0
        let src = bytes
        if (src.buffer === this.memory.buffer) src = new Uint8Array(src)
        this.trapped = true
        const ptr = this.exp.js_frame_reserve(src.length) >>> 0
        if (ptr === 0) {
            this.trapped = false
            return E_ALLOC
        }
        this._views()
        this.u8.set(src, ptr)
        this.exp.js_frame_commit(src.length)
        this.trapped = false
        return 0
    }

    frameNext (copyBuffers, maxData) {
        this._syncExtensions()
        this.trapped = true
        const res = this.exp.js_frame_next(maxData) >>> 0
        this.trapped = false
        this.readSync()
        if (res === 0) return { status: 0, needMore: true }
        if (res === 2) return { status: 0, needMore: false, tooLarge: true }
        const over = (res & FLAG_SHAPES_OVER) !== 0
        const raw = res & FLAG_LOW
        if (raw !== 1) {
            const code = res & 0x100 ? (res & 0xff) : raw
            this.clearShapes()
            return { status: code, needMore: false }
        }
        try {
            const value = this.readTape(copyBuffers)
            if (over) this.clearShapes()
            return { status: 0, value, over }
        } catch (e) {
            this.clearShapes()
            throw e
        }
    }

    framePending () {
        return this.exp.js_frame_pending() >>> 0
    }

    frameNextRaw (maxData) {
        this._syncExtensions()
        this.trapped = true
        const res = this.exp.js_frame_next_raw(maxData) >>> 0
        this.trapped = false
        this.readSync()
        if (res === 0) return { status: 0, needMore: true }
        if (res === 2) return { status: 0, needMore: false, tooLarge: true }
        const raw = res & FLAG_LOW
        if (raw !== 1) {
            const code = res & 0x100 ? (res & 0xff) : raw
            return { status: code, needMore: false }
        }
        return { status: 0, needMore: false, bytes: this.outView().slice() }
    }
}

class TapeWriter {
    constructor (inst, context) {
        this.inst = inst
        this.context = context || new Packr()
        this.strs = ''
        this.pendingHigh = false
        this.nonAscii = false
        this.sequential = false
        this.keyBound = 0
        this.shapeLog = []
        this.roomyBins = false
        // The last large binary: its length and where it ends in the bytes lane.
        this.tailLen = 0
        this.tailEnd = -1
    }

    finish () {
        this.flushStrings()
        if (this.nonAscii) this.inst.ascii = false
    }

    encodeStringBytes (s, units) {
        const inst = this.inst
        // The worst case wastes too much address space for a very long string.
        const max = HAS_BUFFER && units > MAX_LONG_STRING_GUESS ? Buffer.byteLength(s) : units * 3
        const need = inst.sc + max
        if (need > inst.laneCap[2]) inst._ensureLane(2, inst.sc, need)
        const ptr = inst.lanePtr[2] + inst.sc
        let bytes
        if (inst.bufView) {
            bytes = HAS_UTF8_WRITE
                ? inst.bufView.utf8Write(s, ptr, max)
                : inst.bufView.write(s, ptr, max, 'utf8')
        } else {
            const res = encoder.encodeInto(s, inst.u8.subarray(ptr, ptr + max))
            if (res.read !== units) throw new Error('jserial string encoding failed')
            bytes = res.written
        }
        if (bytes !== units) this.nonAscii = true
        inst.sc += bytes
        return bytes
    }

    flushStrings () {
        const strs = this.strs
        if (strs.length === 0) return
        const inst = this.inst
        const units = strs.length
        const need = inst.sc + units * 3
        if (need > inst.laneCap[2]) inst._ensureLane(2, inst.sc, need)
        const ptr = inst.lanePtr[2] + inst.sc
        const res = encoder.encodeInto(strs, inst.u8.subarray(ptr, ptr + units * 3))
        if (res.read !== units) throw new Error('jserial string encoding failed')
        if (res.written !== units) this.nonAscii = true
        inst.sc += res.written
        this.strs = ''
        this.pendingHigh = false
    }

    // Long strings are encoded on their own so the host hands the encoder a
    // byte length and does not join them into a temporary rope.
    putLongString (s) {
        const units = s.length
        if (this.strs.length !== 0) this.flushStrings()
        const inst = this.inst
        const bytes = this.encodeStringBytes(s, units)
        const wc = inst.wc
        if (wc + 2 > inst.laneCap[0]) inst._ensureLane(0, wc, wc + 2)
        const base = inst.lanePtr[0] >>> 2
        inst.u32[base + wc] = ((STR_BYTES << 4) | TYPED) >>> 0
        inst.u32[base + wc + 1] = bytes >>> 0
        inst.wc = wc + 2
        this.pendingHigh = false
    }

    addString (s) {
        if (s.length === 0) return
        if (this.pendingHigh) {
            const c = s.charCodeAt(0)
            if (c >= 0xDC00 && c <= 0xDFFF) this.flushStrings()
        }
        this.strs += s
        const last = s.charCodeAt(s.length - 1)
        this.pendingHigh = last >= 0xD800 && last <= 0xDBFF
        // Joined strings must stay below the engine's string length limit.
        if (this.strs.length > MAX_LONG_STRING_GUESS) this.flushStrings()
    }

    put (v) {
        const inst = this.inst
        const t = typeof v
        if (t === 'object') {
            if (v === null) {
                inst.pushWord(NULL)
                return
            }
            const ctor = v.constructor
            if (ctor === Object) {
                this.putObject(v)
                return
            }
            if (ctor === Array) {
                this.putArray(v)
                return
            }
            if (ctor === Map) {
                this.putMap(v)
                return
            }
            this.putOther(v, t)
            return
        }
        if (t === 'string') {
            const units = v.length
            if (units >= LONG_STRING_UNITS) {
                this.putLongString(v)
                return
            }
            inst.pushWord((units << 4) | STR)
            this.addString(v)
            return
        }
        if (t === 'number') {
            if ((v | 0) === v && v >= -134217728 && v < 134217728) {
                inst.pushWord(((v << 4) | INT) >>> 0)
            } else {
                inst.pushWord(F64)
                inst.pushF64(v)
            }
            return
        }
        if (t === 'boolean') {
            inst.pushWord(v ? TRUE : FALSE)
            return
        }
        if (t === 'bigint') {
            if (this.sequential && (v < -9223372036854775808n || v > 18446744073709551615n)) {
                throw new RangeError(
                    v + ' was too large to fit in MessagePack 64-bit integer format, ' +
                    'use useBigIntExtension, or set largeBigIntToFloat to convert to float-64, ' +
                    'or set largeBigIntToString to convert to string'
                )
            }
            const len = inst.pushBigInt(v)
            inst.pushWord((len << 4) | BIGINT)
            return
        }
        if (v === undefined) {
            inst.pushWord(UNDEF)
            return
        }
        if (t === 'symbol') throw new Error('Unknown type: symbol')
        if (t !== 'function') throw new Error('Unknown type: ' + t)
        this.putOther(v, t)
    }

    putOther (v, t) {
        const inst = this.inst
        const ctor = v.constructor
        const exts = globalState.classExtensions
        for (let i = 0; i < exts.length; i++) {
            const ext = exts[i]
            if (!(v instanceof ext.Class)) continue
            if (ext.write) {
                if (ext.type) inst.pushWord(((ext.type & 0xff) << 4) | EXT)
                const wrote = ext.write.call(this.context, v)
                if (wrote === v) {
                    if (Array.isArray(v)) this.putArray(v)
                    else this.putObject(v)
                } else {
                    this.put(wrote)
                }
                return
            }
            if (ext.pack) {
                const packed = packExtensionInstance(v)
                inst.pushBytes(packed.payload)
                inst.pushWord((((0x100 | (packed.type & 0xff)) << 4) | TYPED) >>> 0)
                inst.pushWord(packed.payload.byteLength)
                return
            }
            throw new Error('Extension has no write function')
        }

        if (ArrayBuffer.isView(v)) {
            const isByte = (HAS_BUFFER && Buffer.isBuffer(v)) || v.constructor === BYTE_ARRAY
            if (isByte) {
                this.putBinary(v)
                return
            }
            if (v instanceof DataView) {
                this.putTyped(17, new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
                return
            }
            const name = v.constructor && v.constructor.name
            let code = TYPED_NAMES.indexOf(name)
            if (code < 0) code = 255
            this.putTyped(code, new Uint8Array(v.buffer, v.byteOffset, v.byteLength))
            return
        }
        if (v instanceof ArrayBuffer) {
            if (ctor !== ArrayBuffer && hasCustomToJSON(v)) {
                this.putToJSON(v)
                return
            }
            this.putTyped(16, new Uint8Array(v))
            return
        }
        if (v instanceof Date) {
            if (ctor !== Date && hasCustomToJSON(v)) {
                this.putToJSON(v)
                return
            }
            inst.pushWord(DATE)
            inst.pushF64(v.getTime())
            return
        }
        if (v instanceof Set) {
            if (ctor !== Set && hasCustomToJSON(v)) {
                this.putToJSON(v)
                return
            }
            this.putSet(v)
            return
        }
        if (v instanceof Error) {
            if (ctor !== Error && hasCustomToJSON(v)) {
                this.putToJSON(v)
                return
            }
            inst.pushWord(((0x65 & 0xff) << 4) | EXT)
            const isAgg = typeof AggregateError === 'function' && v instanceof AggregateError
            inst.pushWord(((isAgg ? 4 : 3) << 4) | ARR)
            this.put(v.name)
            this.put(v.message)
            this.put(v.cause)
            if (isAgg) this.put(v.errors)
            return
        }
        if (v instanceof RegExp) {
            if (ctor !== RegExp && hasCustomToJSON(v)) {
                this.putToJSON(v)
                return
            }
            inst.pushWord(((0x78 & 0xff) << 4) | EXT)
            inst.pushWord((2 << 4) | ARR)
            this.put(v.source)
            this.put(v.flags)
            return
        }
        if (Array.isArray(v)) {
            this.putArray(v)
            return
        }
        if (v.toJSON) {
            this.putToJSON(v)
            return
        }
        if (t === 'function') {
            inst.pushWord(UNDEF)
            return
        }
        this.putObject(v)
    }

    putToJSON (v) {
        const json = v.toJSON()
        if (json !== v) {
            this.put(json)
            return
        }
        if (typeof v === 'function') this.inst.pushWord(UNDEF)
        else if (Array.isArray(v)) this.putArray(v)
        else this.putObject(v)
    }

    putArray (v) {
        const n = v.length
        if (n > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        this.inst.pushWord((n << 4) | ARR)
        this.putItems(v, n)
    }

    putSet (v) {
        const arr = Array.from(v)
        const n = arr.length
        if (n > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        this.inst.pushWord((n << 4) | SET)
        this.putItems(arr, n)
    }

    // Fill elements `0..n` of an array-like after its container word. Runs of
    // numbers, booleans/null/undefined and exact Dates write the lanes directly.
    putItems (v, n) {
        const inst = this.inst
        let i = 0
        if (n > 0) {
            let x = v[0]
            if (typeof x === 'number') {
                let u32 = inst.u32
                let f64 = inst.f64
                let wBase = inst.lanePtr[0] >>> 2
                let wCap = inst.laneCap[0]
                let fBase = inst.lanePtr[1] >>> 3
                let fCap = inst.laneCap[1]
                let wc = inst.wc
                let fc = inst.fc
                for (;;) {
                    if (typeof x !== 'number') break
                    if ((x | 0) === x && x >= -134217728 && x < 134217728) {
                        if (wc >= wCap) {
                            inst.wc = wc
                            inst.fc = fc
                            inst._ensureLane(0, wc, wc + 1)
                            u32 = inst.u32
                            f64 = inst.f64
                            wBase = inst.lanePtr[0] >>> 2
                            wCap = inst.laneCap[0]
                            fBase = inst.lanePtr[1] >>> 3
                            fCap = inst.laneCap[1]
                        }
                        u32[wBase + wc++] = ((x << 4) | INT) >>> 0
                    } else {
                        if (wc >= wCap || fc >= fCap) {
                            inst.wc = wc
                            inst.fc = fc
                            if (wc >= wCap) inst._ensureLane(0, wc, wc + 1)
                            if (fc >= fCap) inst._ensureLane(1, fc, fc + 1)
                            u32 = inst.u32
                            f64 = inst.f64
                            wBase = inst.lanePtr[0] >>> 2
                            wCap = inst.laneCap[0]
                            fBase = inst.lanePtr[1] >>> 3
                            fCap = inst.laneCap[1]
                        }
                        u32[wBase + wc++] = F64
                        f64[fBase + fc++] = x
                    }
                    if (++i >= n) break
                    x = v[i]
                }
                inst.wc = wc
                inst.fc = fc
            } else if (x === null || x === undefined || typeof x === 'boolean') {
                let u32 = inst.u32
                let wBase = inst.lanePtr[0] >>> 2
                let wCap = inst.laneCap[0]
                let wc = inst.wc
                for (;;) {
                    let w
                    if (x === null) w = NULL
                    else if (x === undefined) w = UNDEF
                    else if (typeof x === 'boolean') w = x ? TRUE : FALSE
                    else break
                    if (wc >= wCap) {
                        inst.wc = wc
                        inst._ensureLane(0, wc, wc + 1)
                        u32 = inst.u32
                        wBase = inst.lanePtr[0] >>> 2
                        wCap = inst.laneCap[0]
                    }
                    u32[wBase + wc++] = w
                    if (++i >= n) break
                    x = v[i]
                }
                inst.wc = wc
            } else if (x !== null && typeof x === 'object' && x.constructor === Date && globalState.classExtensions.length === 0) {
                let u32 = inst.u32
                let f64 = inst.f64
                let wBase = inst.lanePtr[0] >>> 2
                let wCap = inst.laneCap[0]
                let fBase = inst.lanePtr[1] >>> 3
                let fCap = inst.laneCap[1]
                let wc = inst.wc
                let fc = inst.fc
                for (;;) {
                    if (wc >= wCap || fc >= fCap) {
                        inst.wc = wc
                        inst.fc = fc
                        if (wc >= wCap) inst._ensureLane(0, wc, wc + 1)
                        if (fc >= fCap) inst._ensureLane(1, fc, fc + 1)
                        u32 = inst.u32
                        f64 = inst.f64
                        wBase = inst.lanePtr[0] >>> 2
                        wCap = inst.laneCap[0]
                        fBase = inst.lanePtr[1] >>> 3
                        fCap = inst.laneCap[1]
                    }
                    u32[wBase + wc++] = DATE
                    f64[fBase + fc++] = x.getTime()
                    if (++i >= n) break
                    x = v[i]
                    if (x === null || typeof x !== 'object' || x.constructor !== Date || globalState.classExtensions.length !== 0) break
                }
                inst.wc = wc
                inst.fc = fc
            }
            if (i < n) {
                this.putItem(x)
                i++
            }
        }
        for (; i < n; i++) this.putItem(v[i])
    }

    // `put` with the common short cases small enough to be inlined.
    // V8 stops inlining above 460 bytes of bytecode; this method is about 223 bytes.
    putItem (x) {
        const inst = this.inst
        let w
        if (typeof x === 'string') {
            const n = x.length
            if (n >= LONG_STRING_UNITS) {
                this.putLongString(x)
                return
            }
            w = (n << 4) | STR
            this.addString(x)
        } else if (typeof x === 'number' && (x | 0) === x && x >= -134217728 && x < 134217728) {
            w = (x << 4) | INT
        } else {
            this.put(x)
            return
        }
        const wc = inst.wc
        if (wc >= inst.laneCap[0]) inst._ensureLane(0, wc, wc + 1)
        inst.u32[(inst.lanePtr[0] >>> 2) + wc] = w
        inst.wc = wc + 1
    }

    putMap (v) {
        const n = v.size
        if (n > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        const inst = this.inst
        inst.pushWord((n << 4) | MAP)
        let count = 0
        for (const entry of v) {
            this.putItem(entry[0])
            this.putItem(entry[1])
            count++
        }
        if (count !== n) throw new Error('Map changed during serialization')
    }

    putBinary (v) {
        const inst = this.inst
        const len = v.byteLength
        if (len > MAX_LANE) throw new Error('Value too large to serialize')
        // Throws for a detached source, which must not be written as empty.
        if (len === 0) new Uint8Array(v.buffer)
        if (this.roomyBins && len >= ROOMY_BIN_BYTES) {
            const end = inst.bc + BIN_ROOM + len
            if (end + BIN_ROOM > inst.laneCap[3]) inst._ensureLane(3, inst.bc, end + BIN_ROOM)
            inst.u8.fill(0, inst.lanePtr[3] + inst.bc, inst.lanePtr[3] + inst.bc + BIN_ROOM)
            inst.bc += BIN_ROOM
            inst.pushBytes(v)
            inst.pushWord((BIN_ROOMY << 4) | TYPED)
            inst.pushWord(len)
            this.tailLen = len
            this.tailEnd = end
            return
        }
        inst.pushBytes(v)
        if (len > MAX_PAYLOAD) {
            inst.pushWord((BIN_LONG << 4) | TYPED)
            inst.pushWord(len)
            return
        }
        inst.pushWord((len << 4) | BIN)
    }

    putTyped (code, bytes) {
        const inst = this.inst
        inst.pushBytes(bytes)
        inst.pushWord(((code & 0xff) << 4) | TYPED)
        inst.pushWord(bytes.byteLength)
    }

    rollbackShapes () {
        const log = this.shapeLog
        for (let i = log.length - 1; i >= 0; i--) {
            const entry = log[i]
            if (entry.oldM === null) entry.parent.m = null
            else entry.parent.m.delete(entry.key)
            entry.parent.k = entry.oldK
            entry.parent.n = entry.oldN
        }
        log.length = 0
    }

    putObject (v) {
        const inst = this.inst
        const at = inst.wc
        if (at >= inst.laneCap[0]) inst._ensureLane(0, at, at + 1)
        inst.u32[(inst.lanePtr[0] >>> 2) + at] = 0
        inst.wc = at + 1
        const strAt = inst.sc
        const preStr = this.strs
        let node = inst.shapeRoot
        let count = 0
        let created = false
        for (const k in v) {
            if (!hasOwn.call(v, k)) continue
            let next = node.k === k ? node.n : (node.m && node.m.get(k))
            if (!next) {
                this.shapeLog.push({ parent: node, key: k, oldM: node.m, oldK: node.k, oldN: node.n })
                next = inst.newShapeNode(node, k)
                created = true
            }
            node = next
            count++
            const val = v[k]
            const t = typeof val
            if (t === 'number') {
                let wc = inst.wc
                if (wc >= inst.laneCap[0]) inst._ensureLane(0, wc, wc + 1)
                if ((val | 0) === val && val >= -134217728 && val < 134217728) {
                    inst.u32[(inst.lanePtr[0] >>> 2) + wc] = ((val << 4) | INT) >>> 0
                    inst.wc = wc + 1
                } else {
                    let fc = inst.fc
                    if (fc >= inst.laneCap[1]) inst._ensureLane(1, fc, fc + 1)
                    inst.u32[(inst.lanePtr[0] >>> 2) + wc] = F64
                    inst.wc = wc + 1
                    inst.f64[(inst.lanePtr[1] >>> 3) + fc] = val
                    inst.fc = fc + 1
                }
            } else if (t === 'object' && val !== null && val.constructor === Object) {
                this.putObject(val)
            } else {
                this.putItem(val)
            }
        }
        if (count > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        let id = node.id
        if (id < 0) {
            const keys = new Array(count)
            let x = node
            for (let i = count - 1; i >= 0; i--) {
                keys[i] = x.edge
                x = x.parent
            }
            // Once the cache is due to be dropped, a key set has to recur a few
            // times before registering it pays off.
            if (created || (inst.shapeTrieShapes > MAX_TRIE_SHAPES && ++node.uses < 8)) {
                const kb = node.kb || 0
                inst.shapeTrieKeyBytes += kb
                this.writeWideRecord(at, keys, preStr, strAt)
                this.keyBound += kb + 8
                return
            }
            id = inst.shapeFor(keys, node)
        }
        inst.u32[(inst.lanePtr[0] >>> 2) + at] = (id << 4) | OBJ
        this.keyBound += (node.kb || 0) + 8
    }

    // Insert the keys before the pending value strings, so all of them are
    // encoded with one call. A key that could pair up with a neighbouring
    // surrogate needs its own encoding.
    joinKeys (keys, preStr) {
        let joined = ''
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i]
            if (k.length === 0) continue
            const a = k.charCodeAt(0)
            const b = k.charCodeAt(k.length - 1)
            if ((a >= 0xD800 && a <= 0xDFFF) || (b >= 0xD800 && b <= 0xDFFF)) return false
            joined += k
        }
        if (this.strs.length === preStr.length) {
            this.strs = preStr + joined
            if (joined.length !== 0) this.pendingHigh = false
        } else {
            this.strs = preStr + joined + this.strs.slice(preStr.length)
        }
        return true
    }

    writeWideRecord (at, keys, preStr, strAt) {
        const inst = this.inst
        inst.shapeTrieShapes++
        const count = keys.length
        const wc = inst.wc
        const needW = wc + count + 1
        if (needW > inst.laneCap[0]) inst._ensureLane(0, wc, needW)
        const u32 = inst.u32
        const base = inst.lanePtr[0] >>> 2
        const values = wc - at - 1
        if (values > 32) u32.copyWithin(base + at + 2 + count, base + at + 1, base + wc)
        else for (let i = base + wc - 1, d = count + 1; i > base + at; i--) u32[i + d] = u32[i]
        u32[base + at] = ((WIDE_REC << 4) | TYPED) >>> 0
        u32[base + at + 1] = count >>> 0
        for (let i = 0; i < count; i++) {
            const units = keys[i].length
            if (units > MAX_PAYLOAD) throw new Error('Value too large to serialize')
            u32[base + at + 2 + i] = ((units << 4) | STR) >>> 0
        }
        inst.wc = needW
        if (inst.sc === strAt && this.strs.length < JOINED_STRING_UNITS && this.joinKeys(keys, preStr)) return
        this.flushStrings()
        let preBytes = 0
        if (preStr.length !== 0) {
            preBytes = inst.bufView ? Buffer.byteLength(preStr) : encoder.encode(preStr).length
        }
        const insertAt = strAt + preBytes
        let lens = null
        let bufs = null
        let total = 0
        if (inst.bufView) {
            lens = new Array(count)
            for (let i = 0; i < count; i++) {
                const k = keys[i]
                const n = Buffer.byteLength(k)
                lens[i] = n
                total += n
                if (n !== k.length) this.nonAscii = true
            }
        } else {
            bufs = new Array(count)
            for (let i = 0; i < count; i++) {
                const b = encoder.encode(keys[i])
                bufs[i] = b
                total += b.length
                if (b.length !== keys[i].length) this.nonAscii = true
            }
        }
        const needS = inst.sc + total
        if (needS > inst.laneCap[2]) inst._ensureLane(2, inst.sc, needS)
        const u8 = inst.u8
        const dst = inst.lanePtr[2] + insertAt
        const tail = inst.sc - insertAt
        if (tail > 0) u8.copyWithin(dst + total, dst, dst + tail)
        if (inst.bufView) {
            let p = dst
            for (let i = 0; i < count; i++) {
                const k = keys[i]
                const n = lens[i]
                const wrote = HAS_UTF8_WRITE
                    ? inst.bufView.utf8Write(k, p, n)
                    : inst.bufView.write(k, p, n, 'utf8')
                if (wrote !== n) throw new Error('jserial string encoding failed')
                p += n
            }
        } else {
            let p = dst
            for (let i = 0; i < count; i++) {
                u8.set(bufs[i], p)
                p += bufs[i].length
            }
        }
        inst.sc = needS
    }
}

function isTrapped (inst) {
    return !!(inst && inst.trapped)
}

// A serializer drops its core when it trapped or holds so much memory that the
// next large value may not fit into the 4 GiB address space.
function isSpent (inst) {
    return !!(inst && (inst.trapped || inst.over))
}

module.exports = {
    getCoreModule,
    createInstance,
    releaseInstance,
    CoreInstance,
    MAX_POOLED_MEMORY,
    isTrapped,
    isSpent,
    loadMsgPackr,
    nesting,
    packNested,
    addExtension,
    FLAG_SHAPES_OVER,
    FLAG_LOW
}
