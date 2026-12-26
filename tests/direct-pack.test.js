'use strict'

const assert = require('assert')
const MsgPackr = require('msgpackr')
const JsonSerializer = require('../lib/jserial')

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

console.log('SUCCESS')
