'use strict'

const assert = require('assert')
const crypto = require('node:crypto')
const { PassThrough } = require('node:stream')
const MsgPackr = require('msgpackr')
const JsonSerializer = require('../lib/jserial')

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

async function testExtensionPayloadOwnership () {
    JsonSerializer.addExtension({
        Class: StoredExtPayload,
        type: STORED_EXT_TYPE,
        pack: (value) => value.bytes,
        unpack: (bytes) => new StoredExtPayload(bytes)
    })
    const bytesFirst = Buffer.alloc(128, 0x31)
    const bytesSecond = Buffer.alloc(128, 0x72)
    for (const [label, options] of EXTENSION_OPTIONS) {
        const ser = new JsonSerializer({ options })
        try {
            const frameFirst = ser.serialize(new StoredExtPayload(bytesFirst))
            assert.ok(!(frameFirst instanceof Error), `${label}: first serialize failed (${frameFirst})`)
            const frameSecond = ser.serialize(new StoredExtPayload(bytesSecond))
            assert.ok(!(frameSecond instanceof Error), `${label}: second serialize failed (${frameSecond})`)
            const first = ser.deserialize(frameFirst)
            const second = ser.deserialize(frameSecond)
            assert.ok(first instanceof StoredExtPayload, `${label}: first standalone value`)
            assert.ok(second instanceof StoredExtPayload, `${label}: second standalone value`)
            assertSameBytes(first.bytes, bytesFirst, `${label}: first standalone payload`)
            assertSameBytes(second.bytes, bytesSecond, `${label}: second standalone payload`)
        } finally {
            ser.destroy()
        }

        const streamSer = new JsonSerializer({ options })
        const pass = new PassThrough({ highWaterMark: 1024 * 1024 })
        try {
            const frames = [
                Buffer.from(streamSer.serialize(new StoredExtPayload(bytesFirst))),
                Buffer.from(streamSer.serialize(new StoredExtPayload(bytesSecond)))
            ]
            const fs = JsonSerializer.createFrameStream(streamSer, pass)
            const readP = fs.readV(2)
            pass.write(Buffer.concat(frames))
            const got = await withTimeout(readP, 5000, `${label}: FrameStream readV(2)`)
            assert.strictEqual(got.length, 2, `${label}: stream frame count`)
            assert.ok(got[0] instanceof StoredExtPayload, `${label}: first streamed value`)
            assert.ok(got[1] instanceof StoredExtPayload, `${label}: second streamed value`)
            assertSameBytes(got[0].bytes, bytesFirst, `${label}: first streamed payload`)
            assertSameBytes(got[1].bytes, bytesSecond, `${label}: second streamed payload`)
        } finally {
            pass.destroy()
            streamSer.destroy()
        }
    }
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
}

;(async () => {
    await testExtensionPayloadOwnership()
    testCachedDefaultPacker()
    testNestedSerializerGetter()
    console.log('SUCCESS')
})().catch((err) => {
    console.error(err)
    process.exitCode = 1
})
