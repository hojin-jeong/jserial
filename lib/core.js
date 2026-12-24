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
const MAP = 14
const EXT = 15
const MAX_PAYLOAD = 0x0fffffff
const FLAG_SHAPES_OVER = 0x80000000
const FLAG_LOW = 0x7fffffff

const TYPED_NAMES = [
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array',
    'BigUint64Array'
]
const HAS_BUFFER = typeof Buffer !== 'undefined' && typeof Buffer.from === 'function'
const BYTE_ARRAY = HAS_BUFFER ? Buffer : Uint8Array

const globalState = {
    classExtensions: [],
    chronological: [],
    readByType: new Map(),
    msgpackrOnly: false,
    msgpackr: null
}

function decodeBase64 (b64) {
    if (HAS_BUFFER) return Buffer.from(b64, 'base64')
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
}

let cachedModule = null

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
    const mod = getCoreModule()
    try {
        return new CoreInstance(new WebAssembly.Instance(mod, {}))
    } catch (e) {
        if (e instanceof Error && /WebAssembly SIMD/.test(e.message)) throw e
        throw coreLoadError(e)
    }
}

function loadMsgPackr () {
    if (globalState.msgpackr) return globalState.msgpackr
    const m = require('msgpackr')
    for (const ext of globalState.chronological) m.addExtension(ext)
    globalState.msgpackr = m
    return m
}

function hasMsgpackrOnlyExtension () {
    return globalState.msgpackrOnly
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
    if (extension.pack || extension.unpack) globalState.msgpackrOnly = true
    globalState.chronological.push(extension)
    if (globalState.msgpackr) globalState.msgpackr.addExtension(extension)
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
    if (ext) {
        if (typeof ext.read === 'function') return ext.read(value)
        if (typeof ext === 'function') return ext(value)
    }
    throw new Error('Unknown extension ' + type)
}

function bigintFromBytes (bytes) {
    const len = bytes.length
    if (len === 0) return 0n
    let v = 0n
    for (let i = 0; i < len; i++) v = (v << 8n) | BigInt(bytes[i])
    if ((bytes[0] & 0x80) !== 0) v -= 1n << BigInt(len * 8)
    return v
}

function bigintToBytes (value) {
    const neg = value < 0n
    const absish = neg ? -value - 1n : value
    let bits = 0
    if (absish !== 0n) {
        const hex = absish.toString(16)
        const first = parseInt(hex[0], 16)
        bits = (hex.length - 1) * 4 + (32 - Math.clz32(first))
    }
    const len = Math.floor(bits / 8) + 1
    if (len > MAX_PAYLOAD) throw new Error('Value too large to serialize')
    const bytes = new Uint8Array(len)
    let u = BigInt.asUintN(len * 8, value)
    for (let i = len - 1; i >= 0; i--) {
        bytes[i] = Number(u & 0xffn)
        u >>= 8n
    }
    return bytes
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
        this.buf = null
        this.u8 = null
        this.u32 = null
        this.f64 = null
        this._views()
        this.scratch = this.exp.js_alloc(72)
        if (!this.scratch) throw new Error('jserial core allocation failed')
        this.inputPtr = 0
        this.inputCap = 0
        this.lanePtr = [0, 0, 0, 0]
        this.laneCap = [0, 0, 0, 0]
        this.laneLen = [0, 0, 0, 0]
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
        this.shapeRoot = { k: undefined, n: undefined, m: null, id: -1 }
        this.shapeInfos = []
    }

    _views () {
        const b = this.memory.buffer
        if (b !== this.buf) {
            this.buf = b
            this.u8 = new Uint8Array(b)
            this.u32 = new Uint32Array(b)
            this.f64 = new Float64Array(b)
        }
    }

    sync () {
        this.exp.js_sync(this.scratch)
        this._views()
        const u = this.u32
        const base = this.scratch >>> 2
        for (let k = 0; k < 4; k++) {
            const o = base + k * 3
            this.lanePtr[k] = u[o]
            this.laneLen[k] = u[o + 1]
            this.laneCap[k] = u[o + 2]
        }
        this.outPtr = u[base + 12]
        this.outLen = u[base + 13]
        this.jsonPtr = u[base + 14]
        this.jsonLen = u[base + 15]
        this.auxPtr = u[base + 16]
        this.auxLen = u[base + 17]
    }

    _ensureLane (kind, used, need) {
        if (need <= this.laneCap[kind]) return
        let cap = this.laneCap[kind] || 0
        if (cap < 1) cap = 1
        while (cap < need) cap *= 2
        const p = this.exp.js_lane(kind, used, cap) >>> 0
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

    pushRawWord (w) {
        if (this.wc >= this.laneCap[0]) this._ensureLane(0, this.wc, this.wc + 1)
        this.u32[(this.lanePtr[0] >>> 2) + this.wc] = w >>> 0
        this.wc++
    }

    pushF64 (v) {
        if (this.fc >= this.laneCap[1]) this._ensureLane(1, this.fc, this.fc + 1)
        this.f64[(this.lanePtr[1] >>> 3) + this.fc] = v
        this.fc++
    }

    pushString (s) {
        const units = s.length
        if (units > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        if (units === 0) {
            this.pushWord(STR)
            return
        }
        const bytes = encoder.encode(s)
        const need = this.sc + bytes.length
        if (need > this.laneCap[2]) this._ensureLane(2, this.sc, need)
        this.u8.set(bytes, this.lanePtr[2] + this.sc)
        this.sc = need
        if (bytes.length !== units) this.ascii = false
        this.pushWord((units << 4) | STR)
    }

    pushBytes (view) {
        this._views()
        let src = view
        if (src.buffer === this.memory.buffer) src = new Uint8Array(src)
        const len = src.byteLength
        if (len > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        const need = this.bc + len
        if (need > this.laneCap[3]) this._ensureLane(3, this.bc, need)
        if (len) this.u8.set(src, this.lanePtr[3] + this.bc)
        this.bc = need
        return len
    }

    writeInput (bytes) {
        this._views()
        let src = bytes
        if (src.buffer === this.memory.buffer) src = new Uint8Array(src)
        if (src.length > this.inputCap) {
            let newCap = Math.max(1024, this.inputCap * 2, src.length)
            while (newCap < src.length) newCap *= 2
            const p = this.exp.js_alloc(newCap) >>> 0
            if (!p) throw new Error('jserial core allocation failed')
            if (this.inputPtr) this.exp.js_free(this.inputPtr, this.inputCap)
            this.inputPtr = p
            this.inputCap = newCap
            this._views()
        }
        if (src.length) this.u8.set(src, this.inputPtr)
        return this.inputPtr
    }

    clearShapes () {
        this.shapeRoot = { k: undefined, n: undefined, m: null, id: -1 }
        this.shapeInfos = []
        this.exp.js_shapes_clear()
    }

    shapeFor (keys, node) {
        const json = JSON.stringify(keys)
        const bytes = encoder.encode(json)
        const ptr = this.writeInput(bytes)
        const id = this.exp.js_shape(ptr, bytes.length) >>> 0
        this._views()
        if (id === 0xffffffff) throw new Error('jserial core shape failed')
        if (id > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        node.id = id
        return id
    }

    shapeNode (node, key) {
        if (node.k === key) return node.n
        if (node.m) {
            const existing = node.m.get(key)
            if (existing) {
                node.k = key
                node.n = existing
                return existing
            }
        }
        const child = { k: undefined, n: undefined, m: null, id: -1 }
        if (!node.m) node.m = new Map()
        node.m.set(key, child)
        node.k = key
        node.n = child
        return child
    }

    getShapeInfo (id) {
        let info = this.shapeInfos[id]
        if (info !== undefined) return info
        if (id > 1000000) throw new Error('jserial core shape missing')
        const n = this.exp.js_shape_keys(id) >>> 0
        if (n === 0xffffffff) throw new Error('jserial core shape missing')
        this.sync()
        const p = this.auxPtr
        const len = this.auxLen
        const text = decoder.decode(this.u8.subarray(p, p + len))
        const keys = JSON.parse(text)
        for (let i = 0; i < keys.length; i++) {
            if (keys[i] === '__proto__') keys[i] = '__proto_'
        }
        this.shapeInfos[id] = keys
        return keys
    }

    // ---- encode ----

    encodeValue (value, mode = 'normal', context = null) {
        try {
            this.wc = 0
            this.fc = 0
            this.sc = 0
            this.bc = 0
            this.ascii = true
            const writer = new TapeWriter(this, context)
            writer.put(value)
            const commit = this.exp.js_tape_commit(this.wc, this.fc, this.sc, this.bc, this.ascii ? 1 : 0)
            if (commit !== 0) {
                this.clearShapes()
                return { status: commit, over: false, changed: false }
            }
            let status
            if (mode === 'dict') status = this.exp.js_encode_with_dict()
            else if (mode === 'seq') status = this.exp.js_seq_pack()
            else status = this.exp.js_encode()
            status >>>= 0
            this.sync()
            const low = status & FLAG_LOW
            if (low !== 0) {
                this.clearShapes()
                return { status: low, over: false, changed: false }
            }
            const over = (status & FLAG_SHAPES_OVER) !== 0
            const changed = mode === 'dict' ? this.exp.js_dict_changed() !== 0 : false
            return { status: 0, over, changed }
        } catch (e) {
            this.clearShapes()
            throw e
        }
    }

    outView () {
        return this.u8.subarray(this.outPtr, this.outPtr + this.outLen)
    }

    jsonView () {
        return this.u8.subarray(this.jsonPtr, this.jsonPtr + this.jsonLen)
    }

    seqPending () {
        return this.exp.js_seq_pending() >>> 0
    }

    seqFlush () {
        const status = this.exp.js_seq_flush() >>> 0
        this.sync()
        return status & FLAG_LOW
    }

    blockFeed (bytes) {
        const ptr = this.writeInput(bytes)
        const status = this.exp.js_block_feed(ptr, bytes.length) >>> 0
        this.sync()
        return status
    }

    blockNext (copyBuffers) {
        const res = this.exp.js_block_next() >>> 0
        this.sync()
        if (res === 0) return { status: 0, needMore: true }
        if (res > 0x100 || (res & FLAG_SHAPES_OVER) !== 0) {
            const over = (res & FLAG_SHAPES_OVER) !== 0
            const base = res & FLAG_LOW
            if (base !== 1) {
                const code = res & 0x100 ? (res & 0xff) : base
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
        return { status: res & FLAG_LOW, needMore: false }
    }

    // ---- decode ----

    decodeValue (bytes, copyBuffers = false, mode = 'normal') {
        const ptr = this.writeInput(bytes)
        const status = (mode === 'dict'
            ? this.exp.js_decode_with_dict(ptr, bytes.length)
            : this.exp.js_decode(ptr, bytes.length)) >>> 0
        this.sync()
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

    _prefetchTape (wPtr, wLen) {
        const wStart = wPtr >>> 2
        const wEnd = wStart + wLen
        let u32 = this.u32
        let wi = wStart
        let pending = 1
        while (pending > 0) {
            if (wi >= wEnd) throw new Error('Invalid core tape')
            const w = u32[wi++]
            pending--
            const tag = w & T_MASK
            const n = w >>> 4
            let add = 0
            if (tag === ARR || tag === SET) add = n
            else if (tag === MAP) add = n * 2
            else if (tag === EXT) add = 1
            else if (tag === TYPED) {
                if (wi >= wEnd) throw new Error('Invalid core tape')
                wi++
            } else if (tag === OBJ) {
                let info = this.shapeInfos[n]
                if (info === undefined) info = this.getShapeInfo(n)
                u32 = this.u32
                add = info.length
            }
            pending += add
            if (pending > wEnd - wi) throw new Error('Invalid core tape')
        }
        if (wi !== wEnd) throw new Error('Invalid core tape')
    }

    readTape (copyBuffers) {
        this._views()
        const wPtr = this.lanePtr[0]
        const wLen = this.laneLen[0]
        const fPtr = this.lanePtr[1]
        const fLen = this.laneLen[1]
        const sPtr = this.lanePtr[2]
        const sLen = this.laneLen[2]
        const bPtr = this.lanePtr[3]
        const bLen = this.laneLen[3]

        this._prefetchTape(wPtr, wLen)

        let u32 = this.u32
        let f64 = this.f64
        let u8 = this.u8
        const wStart = wPtr >>> 2
        const wEnd = wStart + wLen
        const fEnd = (fPtr >>> 3) + fLen
        const bEnd = bPtr + bLen
        let wi = wStart
        let fi = fPtr >>> 3
        let bi = bPtr
        let si = 0
        const S = sLen ? decoder.decode(u8.subarray(sPtr, sPtr + sLen)) : ''

        let result
        let done = false
        const stack = []

        const attach = (val) => {
            while (true) {
                if (stack.length === 0) {
                    result = val
                    done = true
                    return
                }
                const f = stack[stack.length - 1]
                switch (f.kind) {
                    case ARR:
                        f.arr[f.i++] = val
                        if (f.i === f.n) {
                            stack.pop()
                            val = f.arr
                            continue
                        }
                        return
                    case OBJ:
                        f.obj[f.keys[f.i++]] = val
                        if (f.i === f.keys.length) {
                            stack.pop()
                            val = f.obj
                            continue
                        }
                        return
                    case SET:
                        f.set.add(val)
                        if (++f.i === f.n) {
                            stack.pop()
                            val = f.set
                            continue
                        }
                        return
                    case MAP:
                        if (!f.hasKey) {
                            f.key = val
                            f.hasKey = true
                            return
                        }
                        f.map.set(f.key, val)
                        f.hasKey = false
                        if (++f.i === f.n) {
                            stack.pop()
                            val = f.map
                            continue
                        }
                        return
                    case EXT: {
                        stack.pop()
                        val = applyExtensionValue(f.typeId, val)
                        continue
                    }
                }
            }
        }

        while (!done) {
            if (wi >= wEnd) throw new Error('Invalid core tape')
            const w = u32[wi++]
            const tag = w & T_MASK
            const n = w >>> 4
            switch (tag) {
                case NULL:
                    attach(null)
                    break
                case FALSE:
                    attach(false)
                    break
                case TRUE:
                    attach(true)
                    break
                case UNDEF:
                    attach(undefined)
                    break
                case INT:
                    attach(w >> 4)
                    break
                case F64:
                    if (fi >= fEnd) throw new Error('Invalid core tape')
                    attach(f64[fi++])
                    break
                case STR: {
                    if (si + n > S.length) throw new Error('Invalid core tape')
                    const s = S.slice(si, si + n)
                    si += n
                    attach(s)
                    break
                }
                case ARR: {
                    if (n === 0) {
                        attach([])
                    } else {
                        stack.push({ kind: ARR, arr: new Array(n), i: 0, n })
                    }
                    break
                }
                case OBJ: {
                    const keys = this.getShapeInfo(n)
                    if (keys.length === 0) {
                        attach({})
                    } else {
                        stack.push({ kind: OBJ, obj: {}, keys, i: 0 })
                    }
                    break
                }
                case BIN: {
                    if (bi + n > bEnd) throw new Error('Invalid core tape')
                    const off = bi
                    bi += n
                    if (copyBuffers) {
                        if (HAS_BUFFER) attach(Buffer.from(new Uint8Array(this.memory.buffer, off, n)))
                        else attach(new Uint8Array(this.memory.buffer, off, n).slice())
                    } else if (HAS_BUFFER) {
                        attach(Buffer.from(this.memory.buffer, off, n))
                    } else {
                        attach(new Uint8Array(this.memory.buffer, off, n))
                    }
                    break
                }
                case DATE:
                    if (fi >= fEnd) throw new Error('Invalid core tape')
                    attach(new Date(f64[fi++]))
                    break
                case BIGINT: {
                    if (bi + n > bEnd) throw new Error('Invalid core tape')
                    const off = bi
                    bi += n
                    attach(bigintFromBytes(u8.subarray(off, off + n)))
                    break
                }
                case SET: {
                    if (n === 0) {
                        attach(new Set())
                    } else {
                        stack.push({ kind: SET, set: new Set(), i: 0, n })
                    }
                    break
                }
                case TYPED: {
                    if (wi >= wEnd) throw new Error('Invalid core tape')
                    const len = u32[wi++]
                    if (bi + len > bEnd) throw new Error('Invalid core tape')
                    const off = bi
                    bi += len
                    attach(makeTypedArray(n, u8.subarray(off, off + len)))
                    break
                }
                case MAP: {
                    if (n === 0) {
                        attach(new Map())
                    } else {
                        stack.push({ kind: MAP, map: new Map(), i: 0, n, hasKey: false, key: undefined })
                    }
                    break
                }
                case EXT:
                    stack.push({ kind: EXT, typeId: n })
                    break
                default:
                    throw new Error('Invalid core tape')
            }
        }
        if (wi !== wEnd || fi !== fEnd || si !== S.length || bi !== bEnd) {
            throw new Error('Invalid core tape')
        }
        return result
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
            const rv = this.exp.compress_with_header(srcPtr, srcLen, dstPtr, bound) >>> 0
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
            const written = this.exp.decompress_with_header(srcPtr, srcLen, dstPtr, dstCap) >>> 0
            this._views()
            if (written === 0) return { status: 6 }
            return { status: 0, bytes: this.u8.slice(dstPtr, dstPtr + written) }
        } finally {
            if (srcPtr) this.exp.js_free(srcPtr, srcLen)
            if (dstPtr) this.exp.js_free(dstPtr, dstCap)
        }
    }

    // ---- dictionary / json helpers used by later layers ----

    dictLoad (bytes) {
        const ptr = this.writeInput(bytes)
        const status = this.exp.js_dict_load(ptr, bytes.length) >>> 0
        this.sync()
        this.clearShapes()
        return status
    }

    dictSave () {
        const status = this.exp.js_dict_save() >>> 0
        this.sync()
        return status
    }

    encodeJson (bytes) {
        const ptr = this.writeInput(bytes)
        const status = this.exp.js_encode_json(ptr, bytes.length) >>> 0
        this.sync()
        if (status !== 0) this.clearShapes()
        else this.clearShapes()
        return status
    }

    decodeJson (bytes) {
        const ptr = this.writeInput(bytes)
        const status = this.exp.js_decode_json(ptr, bytes.length) >>> 0
        this.sync()
        if (status !== 0) this.clearShapes()
        else this.clearShapes()
        return status
    }
}

class TapeWriter {
    constructor (inst, context) {
        this.inst = inst
        this.context = context || {
            mapsAsObjects: true,
            variableMapSize: false,
            moreTypes: true,
            bundleStrings: false
        }
    }

    put (v) {
        const inst = this.inst
        const t = typeof v
        if (t === 'string') {
            inst.pushString(v)
            return
        }
        if (t === 'number') {
            if (Number.isInteger(v) && v >= -134217728 && v <= 134217727) {
                inst.pushWord(((v << 4) | INT) >>> 0)
            } else {
                inst.pushWord(F64)
                inst.pushF64(v)
            }
            return
        }
        if (t === 'bigint') {
            const bytes = bigintToBytes(v)
            inst.pushBytes(bytes)
            inst.pushWord((bytes.length << 4) | BIGINT)
            return
        }
        if (t === 'boolean') {
            inst.pushWord(v ? TRUE : FALSE)
            return
        }
        if (v === undefined) {
            inst.pushWord(UNDEF)
            return
        }
        if (t === 'symbol') throw new Error('Unknown type: symbol')
        if (t !== 'object' && t !== 'function') throw new Error('Unknown type: ' + t)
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

        const exts = globalState.classExtensions
        for (let i = 0; i < exts.length; i++) {
            const ext = exts[i]
            if (!(v instanceof ext.Class)) continue
            if (ext.type) inst.pushWord(((ext.type & 0xff) << 4) | EXT)
            if (ext.write) {
                const wrote = ext.write.call(this.context, v)
                if (wrote === v) {
                    if (Array.isArray(v)) this.putArray(v)
                    else this.putObject(v)
                } else {
                    this.put(wrote)
                }
                return
            }
            throw new Error('Extension has no write function')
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
            const arr = Array.from(v)
            if (arr.length > MAX_PAYLOAD) throw new Error('Value too large to serialize')
            inst.pushWord((arr.length << 4) | SET)
            for (let i = 0; i < arr.length; i++) this.put(arr[i])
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
        if (v instanceof ArrayBuffer) {
            if (ctor !== ArrayBuffer && hasCustomToJSON(v)) {
                this.putToJSON(v)
                return
            }
            this.putTyped(16, new Uint8Array(v))
            return
        }
        if (ArrayBuffer.isView(v)) {
            const isByte = (HAS_BUFFER && Buffer.isBuffer(v)) || v.constructor === BYTE_ARRAY
            if (isByte) {
                const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
                inst.pushBytes(bytes)
                inst.pushWord((bytes.byteLength << 4) | BIN)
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
        for (let i = 0; i < n; i++) this.put(v[i])
    }

    putMap (v) {
        const n = v.size
        if (n > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        this.inst.pushWord((n << 4) | MAP)
        let count = 0
        for (const entry of v) {
            this.put(entry[0])
            this.put(entry[1])
            count++
        }
        if (count !== n) throw new Error('Map changed during serialization')
    }

    putTyped (code, bytes) {
        const inst = this.inst
        if (bytes.byteLength > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        inst.pushBytes(bytes)
        inst.pushWord(((code & 0xff) << 4) | TYPED)
        inst.pushRawWord(bytes.byteLength)
    }

    putObject (v) {
        const inst = this.inst
        const keys = Object.keys(v)
        const n = keys.length
        if (n > MAX_PAYLOAD) throw new Error('Value too large to serialize')
        let node = inst.shapeRoot
        for (let i = 0; i < n; i++) node = inst.shapeNode(node, keys[i])
        const id = node.id >= 0 ? node.id : inst.shapeFor(keys, node)
        inst.pushWord((id << 4) | OBJ)
        for (let i = 0; i < n; i++) this.put(v[keys[i]])
    }
}

module.exports = {
    getCoreModule,
    createInstance,
    CoreInstance,
    loadMsgPackr,
    hasMsgpackrOnlyExtension,
    addExtension,
    FLAG_SHAPES_OVER,
    FLAG_LOW
}
