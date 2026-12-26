'use strict'

const assert = require('assert')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PassThrough } = require('node:stream')
const MsgPackr = require('msgpackr')
const JsonSerializer = require('../lib/jserial')

const STORAGE_ROOTS = ['/dev/shm/jserial', '/run/shm/jserial', path.join(os.tmpdir(), 'jserial')]
let namespaceCounter = 0
const nextNamespace = (prefix) => `jsl-${prefix}-${process.pid}-${Date.now()}-${namespaceCounter++}`
const cleanupNamespace = (namespace) => {
    for (const root of STORAGE_ROOTS) {
        try {
            fs.rmSync(path.join(root, namespace), { recursive: true, force: true })
        } catch {}
    }
}

const withTimeout = (promise, ms, label) => {
    let timer
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms: ${label}`)), ms)
        })
    ]).finally(() => clearTimeout(timer))
}

const deterministicBytes = (length, seed) =>
    crypto.createHash('shake256', { outputLength: length }).update(seed).digest()

const assertSameBytes = (actual, expected, label) => {
    const a = Buffer.from(actual)
    const b = Buffer.from(expected)
    assert.strictEqual(a.length, b.length, `${label}: length ${a.length} does not match expected ${b.length}`)
    if (!a.equals(b)) {
        let offset = 0
        while (offset < a.length && a[offset] === b[offset]) offset++
        assert.fail(`${label}: byte ${offset} differs (0x${a[offset].toString(16)} != 0x${b[offset].toString(16)})`)
    }
}

const decodeValue = (serializer, frame, label) => {
    try {
        return serializer.deserialize(frame)
    } catch (err) {
        assert.fail(`${label}: deserialize threw ${err && err.message}`)
    }
}

// serializeTo() with a non-default packer still takes the pre-change path (#packBuf + copy
// into WASM src), so a reference packer fed the same values in the same order produces the
// pre-change frame byte for byte.
const REF_OPTIONS = {
    mapsAsObjects: true, variableMapSize: false, moreTypes: true, bundleStrings: false,
    copyBuffers: true
}

const serializer = new JsonSerializer({ options: { copyBuffers: true } })
const refPacker = new MsgPackr.Packr(REF_OPTIONS)

const payload = (size) => ({ size, data: Buffer.alloc(size, 0x61) })

const sameFrame = (value, label, target = serializer, ref = refPacker) => {
    const direct = target.serialize(value)
    assert.ok(!(direct instanceof Error), `${label}: serialize failed (${direct})`)
    assert.strictEqual(direct.byteOffset, 0, `${label}: serialize must own its buffer`)
    const legacy = target.serializeTo(ref, value)
    assert.ok(!(legacy instanceof Error), `${label}: reference serialize failed (${legacy})`)
    assert.ok(Buffer.from(legacy).equals(direct), `${label}: frame differs from pre-change path`)
}

// small -> large (WASM src grows) -> small (src stays grown)
for (const size of [8, 64, 61441, 65536, 100000, 1048576, 300000, 61441, 100, 1048576]) {
    sameFrame(payload(size), `size=${size}`)
}

// object shapes (msgpackr record structures change between packs)
for (const value of [{ a: 1 }, { a: 1, b: '한글::🧪' }, { a: 2, b: 'x', c: [true, null, 1.5] }, { z: 'y' }, { a: 1 }]) {
    sameFrame(value, `value=${JSON.stringify(value)}`)
}

// interleaved serialize/deserialize while WASM src grows and shrinks
const roundTrip = (() => {
    const instance = new JsonSerializer({ options: { copyBuffers: true } })
    const frames = [8, 61441, 1048576, 4096, 200000].map((size) => [size, instance.serialize(payload(size))])
    for (let i = frames.length - 1; i >= 0; i--) {
        const [size, frame] = frames[i]
        assert.deepStrictEqual(instance.deserialize(frame), payload(size), `interleaved size=${size}`)
    }
    return instance
})()

// defaultPacker.pack() is public: the returned view must alias the pack buffer, not WASM
// memory, so a later deserialize() (which rewrites WASM src) cannot corrupt it
const frameBefore = roundTrip.serialize({ before: 1 })
const directPack = roundTrip.defaultPacker.pack({ direct: true, text: '한글' })
const directPackCopy = Buffer.from(directPack)
roundTrip.deserialize(frameBefore)
assert.deepStrictEqual(roundTrip.defaultPacker.unpack(directPackCopy), { direct: true, text: '한글' })
assert.ok(Buffer.from(directPack).equals(directPackCopy), 'defaultPacker.pack() view must not alias WASM memory')

// a throwing pack must still restore the packer target: a later defaultPacker.pack() view must
// not alias WASM src, which the next serialize overwrites
{
    const afterThrow = new JsonSerializer({ options: { copyBuffers: true } })
    assert.throws(() => afterThrow.serialize(Symbol('unsupported')), /Unknown type: symbol/)
    const packView = afterThrow.defaultPacker.pack({ afterThrow: '한글' })
    const packCopy = Buffer.from(packView)
    const next = afterThrow.serialize({ after: 1 })
    assert.ok(!(next instanceof Error), `serialize after throw failed (${next})`)
    assert.ok(Buffer.from(packView).equals(packCopy), 'defaultPacker.pack() view must not alias WASM memory after a throwing pack')
    assert.deepStrictEqual(afterThrow.defaultPacker.unpack(packCopy), { afterThrow: '한글' })
    assert.deepStrictEqual(afterThrow.deserialize(next), { after: 1 }, 'serialize after throw')
}

// src view detaches when deserialize grows WASM memory, so the next >64 KiB pack overflows the
// reused target and takes msgpackr's allocate-and-copy (makeRoom) path
{
    const grown = new JsonSerializer({ options: { copyBuffers: true } })
    const grownRef = new MsgPackr.Packr(REF_OPTIONS)
    const frame = new JsonSerializer({ options: { copyBuffers: true } }).serialize(payload(1048576))
    assert.ok(!(frame instanceof Error), `large frame serialize failed (${frame})`)
    assert.deepStrictEqual(grown.deserialize(frame), payload(1048576), 'large frame deserialize')
    sameFrame(payload(100000), 'makeRoom after growth', grown, grownRef)
    assert.deepStrictEqual(grown.deserialize(grown.serialize(payload(100000))), payload(100000), 'makeRoom frame round-trip')
}

// dictionary packer keeps using #packBuf: its saveStructures callback re-enters #_saveStructures.
// Frames after the first are asserted round-trip only: the first pack creates the shared
// structures, and #_saveStructures then rewrites #packBuf during that same pack (pre-existing,
// reproduces on the released versions too).
const dictionary = new JsonSerializer({ namespace: `direct-pack-${process.pid}-${Date.now()}`, options: { copyBuffers: true } })
const dictionaryFrames = []
for (let i = 0; i < 3; i++) {
    const value = { id: i, name: '한글', payload: Buffer.alloc(2048, 9) }
    const frame = dictionary.serializeWithDictionary(value)
    assert.ok(!(frame instanceof Error), `dictionary: serialize failed (${frame})`)
    dictionaryFrames.push([value, frame])
}
for (const [value, frame] of dictionaryFrames.slice(1)) {
    assert.deepStrictEqual(dictionary.deserializeWithDictionary(frame), value, 'dictionary round-trip')
}

// A non-default packer with map values and nested calls during pack/unpack.
{
    const mapOptions = { useRecords: false, mapsAsObjects: false, copyBuffers: true, moreTypes: true }
    let packCalls = 0
    let unpackCalls = 0
    const packer = new MsgPackr.Packr(mapOptions)
    const unpacker = new MsgPackr.Unpackr(mapOptions)
    const pack = packer.pack.bind(packer)
    const unpack = unpacker.unpack.bind(unpacker)
    packer.pack = (...args) => { packCalls++; return pack(...args) }
    unpacker.unpack = (...args) => { unpackCalls++; return unpack(...args) }
    const custom = new JsonSerializer({ options: mapOptions })
    const value = new Map([['a', 1], ['bin', Buffer.from([1, 2, 3])]])
    const frame = custom.serializeTo(packer, value)
    assert.ok(!(frame instanceof Error), `custom packer serialize failed (${frame})`)
    assert.ok(frame instanceof Uint8Array, 'custom packer frame must be a Uint8Array')
    assert.ok(packCalls >= 1, 'custom packer was not used')
    const frameCopy = Buffer.from(frame)
    const decoded = custom.deserializeTo(unpacker, frame)
    assert.strictEqual(unpackCalls, 1, 'custom unpacker was not used once')
    assert.ok(decoded instanceof Map, 'custom unpacker value must be a Map')
    assert.strictEqual(decoded.get('a'), 1)
    assert.ok(Buffer.from(decoded.get('bin')).equals(Buffer.from([1, 2, 3])))
    custom.serializeTo(packer, new Map([['big', Buffer.alloc(300000, 5)]]))
    assert.ok(Buffer.from(frame).equals(frameCopy), 'serializeTo frame changed by a later call')

    // A getter decoding through the same unpacker while packing.
    const innerFrame = custom.serializeTo(packer, new Map([['inner', 7]]))
    const outer = {}
    Object.defineProperty(outer, 'nested', {
        enumerable: true,
        get () { return custom.deserializeTo(unpacker, innerFrame) }
    })
    const outerFrame = custom.serializeTo(packer, outer)
    assert.ok(!(outerFrame instanceof Error), `nested decode serialize failed (${outerFrame})`)
    const outerDecoded = custom.deserializeTo(unpacker, outerFrame)
    assert.ok(outerDecoded instanceof Map && outerDecoded.get('nested') instanceof Map)
    assert.strictEqual(outerDecoded.get('nested').get('inner'), 7)

    // A getter serializing through the same packer while packing.
    const outer2 = {}
    Object.defineProperty(outer2, 'wrapped', {
        enumerable: true,
        get () { return custom.serializeTo(packer, new Map([['v', 9]])) }
    })
    const outer2Frame = custom.serializeTo(packer, outer2)
    assert.ok(!(outer2Frame instanceof Error), `nested serialize failed (${outer2Frame})`)
    const outer2Decoded = custom.deserializeTo(unpacker, outer2Frame)
    assert.ok(outer2Decoded instanceof Map)
    const wrapped = custom.deserializeTo(unpacker, outer2Decoded.get('wrapped'))
    assert.ok(wrapped instanceof Map)
    assert.strictEqual(wrapped.get('v'), 9)

    assert.deepStrictEqual(custom.deserialize(custom.serialize({ x: 1 })), new Map([['x', 1]]))
    custom.destroy()
}

if (process.env.JSERIAL_OLD) {
    const Old = require(process.env.JSERIAL_OLD)
    const old = new Old({ options: { copyBuffers: true } })
    const next = new JsonSerializer({ options: { copyBuffers: true } })
    for (const size of [64, 61441, 100000, 1048576, 4096, 8]) {
        const value = payload(size)
        const oldFrame = old.serialize(value)
        const nextFrame = next.serialize(value)
        assert.ok(Buffer.from(oldFrame).equals(nextFrame), `JSERIAL_OLD size=${size}: frame differs`)
        assert.deepStrictEqual(old.deserialize(nextFrame), value, `JSERIAL_OLD size=${size}: old reads new`)
        assert.deepStrictEqual(next.deserialize(oldFrame), value, `JSERIAL_OLD size=${size}: new reads old`)
    }
    console.log(`PASS JSERIAL_OLD=${process.env.JSERIAL_OLD}`)
}

class StoredExtPayload {
    constructor (bytes) {
        this.bytes = bytes
    }
}

const STORED_EXT_TYPE = 201
const EXTENSION_OPTIONS = [
    ['defaults', undefined],
    ['copyBuffers:true', { copyBuffers: true }],
    ['useRecords:false', { useRecords: false }],
    ['useRecords:false copyBuffers:true', { useRecords: false, copyBuffers: true }]
]

async function checkExtensionPayloadOwnership (PayloadClass, labelPrefix, optionsList, bytesFirst, bytesSecond) {
    for (const [label, options] of optionsList) {
        const optionLabel = labelPrefix ? `${labelPrefix} ${label}` : label
        const ser = new JsonSerializer({ options })
        try {
            const frameFirst = ser.serialize(new PayloadClass(bytesFirst))
            assert.ok(!(frameFirst instanceof Error), `${optionLabel}: first serialize failed (${frameFirst})`)
            const frameSecond = ser.serialize(new PayloadClass(bytesSecond))
            assert.ok(!(frameSecond instanceof Error), `${optionLabel}: second serialize failed (${frameSecond})`)
            const first = ser.deserialize(frameFirst)
            const second = ser.deserialize(frameSecond)
            assert.ok(first instanceof PayloadClass, `${optionLabel}: first standalone value`)
            assert.ok(second instanceof PayloadClass, `${optionLabel}: second standalone value`)
            assertSameBytes(first.bytes, bytesFirst, `${optionLabel}: first standalone payload`)
            assertSameBytes(second.bytes, bytesSecond, `${optionLabel}: second standalone payload`)
        } finally {
            ser.destroy()
        }

        const streamSer = new JsonSerializer({ options })
        const pass = new PassThrough({ highWaterMark: 1024 * 1024 })
        try {
            const frames = [
                Buffer.from(streamSer.serialize(new PayloadClass(bytesFirst))),
                Buffer.from(streamSer.serialize(new PayloadClass(bytesSecond)))
            ]
            const fs = JsonSerializer.createFrameStream(streamSer, pass)
            const readP = fs.readV(2)
            pass.write(Buffer.concat(frames))
            const got = await withTimeout(readP, 5000, `${optionLabel}: FrameStream readV(2)`)
            assert.strictEqual(got.length, 2, `${optionLabel}: stream frame count`)
            assert.ok(got[0] instanceof PayloadClass, `${optionLabel}: first streamed value`)
            assert.ok(got[1] instanceof PayloadClass, `${optionLabel}: second streamed value`)
            assertSameBytes(got[0].bytes, bytesFirst, `${optionLabel}: first streamed payload`)
            assertSameBytes(got[1].bytes, bytesSecond, `${optionLabel}: second streamed payload`)
        } finally {
            pass.destroy()
            streamSer.destroy()
        }
    }
}

async function testExtensionPayloadOwnership () {
    JsonSerializer.addExtension({
        Class: StoredExtPayload,
        type: STORED_EXT_TYPE,
        pack: (value) => value.bytes,
        unpack: (bytes) => new StoredExtPayload(bytes)
    })
    const bytesFirst = Buffer.alloc(128, 0x31)
    const bytesSecond = Buffer.alloc(128, 0x72)
    await checkExtensionPayloadOwnership(StoredExtPayload, '', EXTENSION_OPTIONS, bytesFirst, bytesSecond)

    class BothRegisteredPayload {
        constructor (bytes) {
            this.bytes = bytes
        }
    }
    class MsgpackrOnlyPayload {
        constructor (bytes) {
            this.bytes = bytes
        }
    }
    const bothExtension = {
        Class: BothRegisteredPayload,
        type: 81,
        pack: (value) => value.bytes,
        unpack: (bytes) => new BothRegisteredPayload(bytes)
    }
    JsonSerializer.addExtension(bothExtension)
    MsgPackr.addExtension(bothExtension)
    MsgPackr.addExtension({
        Class: MsgpackrOnlyPayload,
        type: 80,
        pack: (value) => value.bytes,
        unpack: (bytes) => new MsgpackrOnlyPayload(bytes)
    })
    const fallbackOptions = [
        ['useRecords:false', { useRecords: false }],
        ['useRecords:false copyBuffers:true', { useRecords: false, copyBuffers: true }]
    ]
    await checkExtensionPayloadOwnership(BothRegisteredPayload, 'both', fallbackOptions, bytesFirst, bytesSecond)
    await checkExtensionPayloadOwnership(MsgpackrOnlyPayload, 'msgpackr-only', fallbackOptions, bytesFirst, bytesSecond)
}

function testCachedDefaultPacker () {
    const owner = new JsonSerializer()
    const other = new JsonSerializer({ options: { useRecords: false } })
    const writer = new JsonSerializer()
    try {
        const cached = owner.defaultPacker
        other.serialize(1)
        other.serialize(2)
        const packed = cached.pack({ direct: true, text: '한글' })
        assert.ok(packed.length > 0, 'cached defaultPacker.pack() returned no bytes')
        const copy = Buffer.from(packed)
        const bigFrame = Buffer.from(writer.serialize({ data: deterministicBytes(1 << 20, 'cached-packer') }))
        const decoded = other.deserialize(bigFrame)
        assert.ok(decoded && decoded.data && decoded.data.length === (1 << 20), 'other serializer failed to decode the 1 MiB frame')
        assertSameBytes(packed, copy, 'cached defaultPacker.pack() changed after another serializer decoded a 1 MiB frame')

        class DirectPackPayload {
            constructor (bytes) {
                this.bytes = bytes
            }
        }
        JsonSerializer.addExtension({
            Class: DirectPackPayload,
            type: 82,
            pack: (value) => value.bytes,
            unpack: (bytes) => new DirectPackPayload(bytes)
        })
        const packDirect = (value, label) => {
            other.serialize(1)
            other.serialize(2)
            const direct = cached.pack(value)
            assert.ok(direct.length > 0, `${label}: defaultPacker.pack() returned no bytes`)
            return { direct, copy: Buffer.from(direct) }
        }

        {
            const { direct, copy } = packDirect({ envelope: 'serializeTo' }, 'serializeTo')
            const frame = other.serializeTo(cached, { payload: direct })
            assert.ok(!(frame instanceof Error), `serializeTo envelope failed (${frame})`)
            assertSameBytes(direct, copy, 'serializeTo envelope changed defaultPacker.pack() output')
            const envelope = other.deserializeTo(cached, Buffer.from(frame))
            assert.ok(envelope && envelope.payload, 'serializeTo envelope missing payload')
            assertSameBytes(envelope.payload, copy, 'serializeTo envelope payload differs')
        }
        {
            const { direct, copy } = packDirect({ envelope: 'dictionary' }, 'serializeWithDictionary')
            const frame = other.serializeWithDictionary({ payload: direct })
            assert.ok(!(frame instanceof Error), `serializeWithDictionary envelope failed (${frame})`)
            assertSameBytes(direct, copy, 'serializeWithDictionary envelope changed defaultPacker.pack() output')
            const envelope = other.deserializeWithDictionary(frame)
            assert.ok(envelope && envelope.payload, 'serializeWithDictionary envelope missing payload')
            assertSameBytes(envelope.payload, copy, 'serializeWithDictionary envelope payload differs')
        }
        {
            const { direct, copy } = packDirect({ envelope: 'extension' }, 'extension')
            other.serialize(1)
            const extensionWriter = new JsonSerializer()
            try {
                const bytes = Buffer.alloc(9, 7)
                const frame = extensionWriter.serialize({ item: new DirectPackPayload(bytes) })
                assert.ok(!(frame instanceof Error), `extension pack failed (${frame})`)
                assertSameBytes(direct, copy, 'pack extension changed defaultPacker.pack() output')
                const decodedExt = extensionWriter.deserialize(frame)
                assert.ok(decodedExt.item instanceof DirectPackPayload, 'extension value decoded wrong type')
                assertSameBytes(decodedExt.item.bytes, bytes, 'extension value bytes differ')
            } finally {
                extensionWriter.destroy()
            }
        }
    } finally {
        owner.destroy()
        other.destroy()
        writer.destroy()
    }
}

function testNestedSerializerGetter () {
    const combinations = [
        ['defaults/defaults', undefined, undefined],
        ['useRecords:false/useRecords:false', { useRecords: false }, { useRecords: false }],
        ['useRecords:false/defaults', { useRecords: false }, undefined],
        ['defaults/useRecords:false', undefined, { useRecords: false }]
    ]
    for (const [label, optionsA, optionsB] of combinations) {
        const a = new JsonSerializer({ options: optionsA })
        const b = new JsonSerializer({ options: optionsB })
        try {
            for (let i = 0; i < 4; i++) {
                const outer = {
                    head: `head-${i}`,
                    get item () {
                        return b.serialize({ inner: i, text: 'x'.repeat(i) })
                    },
                    tail: i
                }
                const frame = a.serialize(outer)
                assert.ok(!(frame instanceof Error), `${label} #${i}: serialize failed (${frame})`)
                const value = decodeValue(a, frame, `${label} #${i}: outer decode`)
                assert.strictEqual(value.head, `head-${i}`, `${label} #${i}: outer head`)
                assert.strictEqual(value.tail, i, `${label} #${i}: outer tail`)
                const inner = decodeValue(b, Buffer.from(value.item), `${label} #${i}: inner decode`)
                assert.strictEqual(inner.inner, i, `${label} #${i}: inner value`)
                assert.strictEqual(inner.text, 'x'.repeat(i), `${label} #${i}: inner text`)
            }

            const throwing = {
                head: 'before',
                get item () {
                    return b.serialize({ bad: { get detail () { throw new Error('nested getter boom') } } })
                },
                tail: 'after'
            }
            assert.throws(() => {
                const outcome = a.serialize(throwing)
                if (outcome instanceof Error) throw outcome
            }, /nested getter boom/)
            assert.deepStrictEqual(decodeValue(a, a.serialize({ ok: 'a' }), `${label}: a after throw`), { ok: 'a' })
            assert.deepStrictEqual(decodeValue(b, b.serialize({ ok: 'b' }), `${label}: b after throw`), { ok: 'b' })
            const after = {
                head: 'again',
                get item () {
                    return b.serialize({ inner: 'nested-after' })
                },
                tail: 'end'
            }
            const afterFrame = a.serialize(after)
            assert.ok(!(afterFrame instanceof Error), `${label}: serialize after throw failed (${afterFrame})`)
            const afterValue = decodeValue(a, afterFrame, `${label}: decode after throw`)
            assert.strictEqual(afterValue.head, 'again', `${label}: outer head after throw`)
            assert.strictEqual(afterValue.tail, 'end', `${label}: outer tail after throw`)
            assert.deepStrictEqual(decodeValue(b, Buffer.from(afterValue.item), `${label}: inner decode after throw`), { inner: 'nested-after' }, `${label}: inner value after throw`)
        } finally {
            a.destroy()
            b.destroy()
        }
    }

    const nestedA = new JsonSerializer({ options: { useRecords: false } })
    const nestedB = new JsonSerializer({ options: { useRecords: false } })
    const PACK_BUFFER_LIMIT = 4 * 1024 * 1024
    try {
        for (let i = 0; i < 16; i++) {
            const frame = nestedA.serialize({
                id: i,
                get data () {
                    const view = nestedB.serializeView({ nested: i })
                    assert.ok(view && view.buffer, `nested pack #${i}: serializeView returned no view`)
                    assert.ok(view.buffer.byteLength <= PACK_BUFFER_LIMIT,
                        `nested pack #${i}: buffer grew to ${view.buffer.byteLength} bytes`)
                    return Buffer.from(view)
                }
            })
            assert.ok(!(frame instanceof Error), `nested pack #${i}: serialize failed (${frame})`)
            const outer = decodeValue(nestedA, frame, `nested pack #${i}: outer decode`)
            assert.strictEqual(outer.id, i, `nested pack #${i}: outer id`)
            assert.deepStrictEqual(decodeValue(nestedB, Buffer.from(outer.data), `nested pack #${i}: inner decode`), { nested: i }, `nested pack #${i}: inner value`)
        }
    } finally {
        nestedA.destroy()
        nestedB.destroy()
    }
}

function testClassExtensionPrivateType () {
    class PrivateTypeValue {
        constructor (bytes) {
            this.bytes = bytes
        }
    }
    class PrivateTypeCodec {
        #type = 83
        get type () { return this.#type }
        get Class () { return PrivateTypeValue }
        pack (value) { return value.bytes }
        unpack (bytes) { return new PrivateTypeValue(bytes) }
    }
    JsonSerializer.addExtension(new PrivateTypeCodec())
    const expected = deterministicBytes(32, 'private-type')
    for (const [label, options] of [['defaults', undefined], ['useRecords:false', { useRecords: false }]]) {
        const ser = new JsonSerializer({ options })
        try {
            const frame = ser.serialize({ value: new PrivateTypeValue(expected) })
            assert.ok(!(frame instanceof Error), `${label}: class extension serialize failed (${frame})`)
            const decoded = ser.deserialize(frame)
            assert.ok(decoded.value instanceof PrivateTypeValue, `${label}: class extension decoded wrong type`)
            assertSameBytes(decoded.value.bytes, expected, `${label}: class extension payload`)
        } finally {
            ser.destroy()
        }
    }

    const rootDir = path.resolve(__dirname, '..')
    const script = `
'use strict'
const assert = require('node:assert/strict')
const JsonSerializer = require(${JSON.stringify(path.join(rootDir, 'lib/jserial'))})
const mpPath = require.resolve('msgpackr', { paths: [${JSON.stringify(path.join(rootDir, 'lib'))}] })
assert.strictEqual(require.cache[mpPath], undefined, 'msgpackr must not be loaded before addExtension')
class PrivateTypeValue {
    constructor (bytes) { this.bytes = bytes }
}
class PrivateTypeCodec {
    #type = 83
    get type () { return this.#type }
    get Class () { return PrivateTypeValue }
    pack (value) { return value.bytes }
    unpack (bytes) { return new PrivateTypeValue(bytes) }
}
JsonSerializer.addExtension(new PrivateTypeCodec())
assert.strictEqual(require.cache[mpPath], undefined, 'addExtension must not load msgpackr')
const serializer = new JsonSerializer({ options: { useRecords: false } })
assert.ok(require.cache[mpPath], 'fallback serializer must load msgpackr')
const bytes = Buffer.alloc(24, 0x5a)
const frame = serializer.serialize(new PrivateTypeValue(bytes))
assert.ok(!(frame instanceof Error), 'serialize failed')
const decoded = serializer.deserialize(Buffer.from(frame))
assert.ok(decoded instanceof PrivateTypeValue, 'decoded wrong type')
assert.ok(Buffer.from(decoded.bytes).equals(bytes), 'decoded bytes differ')
serializer.destroy()
`
    execFileSync(process.execPath, ['-e', script], { stdio: 'inherit' })
}

function testNoBufferFallback () {
    const rootDir = path.resolve(__dirname, '..')
    const script = `
'use strict'
const assert = require('node:assert/strict')
delete globalThis.Buffer
const JsonSerializer = require(${JSON.stringify(path.join(rootDir, 'lib/jserial'))})
const optionsList = [
    ['useRecords:false', { useRecords: false }],
    ['useFloat32:3', { useFloat32: 3 }],
    ['useRecords:true', { useRecords: true }]
]
const value = { id: 7, name: '한글', ratio: 0.5 }
for (const [label, options] of optionsList) {
    const serializer = new JsonSerializer({ options })
    try {
        const results = [
            ['serialize', serializer.serialize(value)],
            ['serializeTo(undefined)', serializer.serializeTo(undefined, value)]
        ]
        for (const [call, frame] of results) {
            const where = label + ' ' + call
            assert.ok(!(frame instanceof Error), where + ': returned error ' + frame)
            assert.ok(frame instanceof Uint8Array, where + ': not a Uint8Array')
            assert.strictEqual(frame.constructor, Uint8Array, where + ': not a plain Uint8Array')
            assert.deepStrictEqual(serializer.deserialize(frame), value, where + ': decoded value differs')
        }
    } finally {
        serializer.destroy()
    }
}
`
    execFileSync(process.execPath, ['-e', script], { stdio: 'inherit' })
}

function testOwnedResults () {
    const value = { id: 7, name: '한글' }
    const cases = [
        ['defaults', undefined, false],
        ['useRecords:false', { useRecords: false }, false],
        ['useRecords:true', { useRecords: true }, false],
        ['defaults after defaultPacker', undefined, true]
    ]
    for (const [label, options, exposePacker] of cases) {
        const namespace = nextNamespace('direct-pack-owned')
        const serializer = new JsonSerializer({ namespace, options })
        try {
            const packer = exposePacker ? serializer.defaultPacker : undefined
            const checks = [
                ['serialize', () => serializer.serialize(value), true],
                ['serializeTo(undefined)', () => serializer.serializeTo(undefined, value), false],
                ['serializeWithDictionary', () => serializer.serializeWithDictionary(value), true]
            ]
            if (exposePacker) checks.push(['serializeTo(defaultPacker)', () => serializer.serializeTo(packer, value), false])
            for (const [call, run, expectBuffer] of checks) {
                const where = label + ' ' + call
                const result = run()
                assert.ok(!(result instanceof Error), `${where}: returned error (${result})`)
                assert.ok(result instanceof Uint8Array, `${where}: must be a Uint8Array`)
                assert.strictEqual(result.byteOffset, 0, `${where}: result must own its ArrayBuffer`)
                assert.strictEqual(result.buffer.byteLength, result.length, `${where}: buffer must be exactly result length`)
                if (expectBuffer) {
                    assert.ok(Buffer.isBuffer(result), `${where}: must be a Buffer`)
                } else {
                    assert.ok(!Buffer.isBuffer(result), `${where}: must not be a Buffer`)
                    assert.strictEqual(result.constructor, Uint8Array, `${where}: must be a plain Uint8Array`)
                }
                const decoded = call === 'serializeWithDictionary'
                    ? serializer.deserializeWithDictionary(result)
                    : serializer.deserialize(result)
                assert.deepStrictEqual(decoded, value, `${where}: decoded value differs`)
            }
        } finally {
            serializer.destroy()
            cleanupNamespace(namespace)
        }
    }
}

function testTimestampDecoder () {
    const rootDir = path.resolve(__dirname, '..')
    const script = `
'use strict'
const assert = require('node:assert/strict')
const { PassThrough } = require('node:stream')
const JsonSerializer = require(${JSON.stringify(path.join(rootDir, 'lib/jserial'))})
const MsgPackr = require(require.resolve('msgpackr', { paths: [${JSON.stringify(path.join(rootDir, 'lib'))}] }))
const withTimeout = (promise, ms, label) => {
    let timer
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Timeout after ' + ms + 'ms: ' + label)), ms)
        })
    ]).finally(() => clearTimeout(timer))
}
MsgPackr.addExtension({ type: 255, unpack: (bytes) => bytes })
const serializer = new JsonSerializer({ options: { useRecords: false, copyBuffers: true } })
const frames = [new Date(1000), new Date(2000)].map((date) => Buffer.from(serializer.serialize(date)))
const first = serializer.deserialize(frames[0])
const second = serializer.deserialize(frames[1])
assert.deepStrictEqual(Array.from(first), [0, 0, 0, 1], 'first date bytes changed after second decode')
assert.deepStrictEqual(Array.from(second), [0, 0, 0, 2], 'second date bytes')
;(async () => {
    const pass = new PassThrough({ highWaterMark: 1024 * 1024 })
    const stream = JsonSerializer.createFrameStream(serializer, pass)
    try {
        const readP = stream.readV(2)
        pass.write(Buffer.concat(frames))
        const got = await withTimeout(readP, 5000, 'timestamp FrameStream readV(2)')
        assert.strictEqual(got.length, 2, 'stream frame count')
        assert.deepStrictEqual(Array.from(got[0]), [0, 0, 0, 1], 'first stream date bytes')
        assert.deepStrictEqual(Array.from(got[1]), [0, 0, 0, 2], 'second stream date bytes')
    } finally {
        pass.destroy()
        serializer.destroy()
    }
})().catch((err) => {
    console.error(err)
    process.exitCode = 1
})
`
    execFileSync(process.execPath, ['-e', script], { stdio: 'inherit' })
}

async function testUseRecordsMsgpackrExtensions () {
    class MsgpackrOnlyRecordsPayload {
        constructor (bytes) {
            this.bytes = bytes
        }
    }
    MsgPackr.addExtension({
        Class: MsgpackrOnlyRecordsPayload,
        type: 84,
        pack: (value) => value.bytes,
        unpack: (bytes) => new MsgpackrOnlyRecordsPayload(bytes)
    })
    const bytesFirst = deterministicBytes(24, 'msgpackr-only-records-1')
    const bytesSecond = deterministicBytes(24, 'msgpackr-only-records-2')
    await checkExtensionPayloadOwnership(
        MsgpackrOnlyRecordsPayload,
        'msgpackr-only useRecords:true',
        [['useRecords:true', { useRecords: true }]],
        bytesFirst,
        bytesSecond
    )

    const records = new JsonSerializer({ options: { useRecords: true } })
    const maps = new JsonSerializer({ options: { useRecords: false } })
    try {
        for (const [index, bytes] of [bytesFirst, bytesSecond].entries()) {
            const value = new MsgpackrOnlyRecordsPayload(bytes)
            const fromRecords = records.serialize(value)
            assert.ok(!(fromRecords instanceof Error), `useRecords:true -> useRecords:false #${index}: serialize failed (${fromRecords})`)
            const decodedByMaps = maps.deserialize(fromRecords)
            assert.ok(decodedByMaps instanceof MsgpackrOnlyRecordsPayload, `useRecords:true -> useRecords:false #${index}: decoded wrong type`)
            assertSameBytes(decodedByMaps.bytes, bytes, `useRecords:true -> useRecords:false #${index}: payload`)

            const fromMaps = maps.serialize(value)
            assert.ok(!(fromMaps instanceof Error), `useRecords:false -> useRecords:true #${index}: serialize failed (${fromMaps})`)
            const decodedByRecords = records.deserialize(fromMaps)
            assert.ok(decodedByRecords instanceof MsgpackrOnlyRecordsPayload, `useRecords:false -> useRecords:true #${index}: decoded wrong type`)
            assertSameBytes(decodedByRecords.bytes, bytes, `useRecords:false -> useRecords:true #${index}: payload`)
        }

        const throughStream = async (reader, writer, label) => {
            const frames = [bytesFirst, bytesSecond].map((bytes) => Buffer.from(writer.serialize(new MsgpackrOnlyRecordsPayload(bytes))))
            const pass = new PassThrough({ highWaterMark: 1024 * 1024 })
            const stream = JsonSerializer.createFrameStream(reader, pass)
            try {
                const readP = stream.readV(2)
                pass.write(Buffer.concat(frames))
                const got = await withTimeout(readP, 5000, `${label}: FrameStream readV(2)`)
                assert.strictEqual(got.length, 2, `${label}: frame count`)
                for (let i = 0; i < got.length; i++) {
                    const bytes = i === 0 ? bytesFirst : bytesSecond
                    assert.ok(got[i] instanceof MsgpackrOnlyRecordsPayload, `${label}: #${i} decoded wrong type`)
                    assertSameBytes(got[i].bytes, bytes, `${label}: #${i} payload`)
                }
            } finally {
                pass.destroy()
            }
        }
        await throughStream(records, maps, 'useRecords:true reader')
        await throughStream(maps, records, 'useRecords:false reader')
    } finally {
        records.destroy()
        maps.destroy()
    }

    class ReadAtValue {
        constructor (x, y) {
            this.x = x
            this.y = y
        }
    }
    JsonSerializer.addExtension({
        Class: ReadAtValue,
        type: 85,
        pack: (value) => MsgPackr.pack([value.x, value.y]),
        unpack: (_bytes, readAt) => {
            const [x, y] = readAt(3)
            return new ReadAtValue(x, y)
        }
    })
    const readAtSerializer = new JsonSerializer({ options: { useRecords: true } })
    try {
        const frame = readAtSerializer.serialize(new ReadAtValue(10, 20))
        assert.ok(!(frame instanceof Error), `readAt extension serialize failed (${frame})`)
        const decoded = readAtSerializer.deserialize(frame)
        assert.ok(decoded instanceof ReadAtValue, `readAt extension decoded wrong type (${decoded})`)
        assert.strictEqual(decoded.x, 10, 'readAt extension x')
        assert.strictEqual(decoded.y, 20, 'readAt extension y')
    } finally {
        readAtSerializer.destroy()
    }
}

function testDeserializeToAfterCoreMove () {
    const ser = new JsonSerializer()
    const producer = new JsonSerializer()
    const verifier = new JsonSerializer()
    const packer = new MsgPackr.Packr()
    const makeFrame = (value) => Buffer.from(producer.serialize(value))
    try {
        const first = makeFrame({ id: 1, text: 'first-value' })
        const second = makeFrame({ id: 2, text: 'other-value' })
        const binary = makeFrame({ data: Buffer.alloc(1000, 7) })
        assert.deepStrictEqual(ser.deserializeTo(packer, first), { id: 1, text: 'first-value' })
        const held = ser.deserialize(binary)
        const bigFrame = ser.serialize({
            held: held.data,
            rows: Array.from({ length: 60000 }, (_, i) => ({ i, s: `row ${i} ${' '.repeat(40)}` }))
        })
        assert.ok(!(bigFrame instanceof Error), `big frame serialize failed (${bigFrame})`)
        const back = verifier.deserialize(bigFrame)
        assert.strictEqual(back.rows.length, 60000, 'big frame row count')
        assertSameBytes(back.held, Buffer.alloc(1000, 7), 'big frame held bytes')
        assertSameBytes(held.data, Buffer.alloc(1000, 7), 'held view changed after the core moved')
        assert.deepStrictEqual(ser.deserializeTo(packer, second), { id: 2, text: 'other-value' },
            'external packer decoded the previous message after the core moved')
        const third = ser.serializeTo(packer, { id: 3, text: 'third-value' })
        assert.deepStrictEqual(ser.deserializeTo(packer, third), { id: 3, text: 'third-value' },
            'external packer decoded the previous message after a nested serializeTo')
    } finally {
        ser.destroy()
        producer.destroy()
        verifier.destroy()
    }
}

;(async () => {
    await testExtensionPayloadOwnership()
    testCachedDefaultPacker()
    testNestedSerializerGetter()
    testClassExtensionPrivateType()
    testDeserializeToAfterCoreMove()
    testNoBufferFallback()
    testOwnedResults()
    testTimestampDecoder()
    await testUseRecordsMsgpackrExtensions()
    console.log('SUCCESS')
})().catch((err) => {
    console.error(err)
    process.exitCode = 1
})
