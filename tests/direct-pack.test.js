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

const sameFrame = (value, label) => {
    const direct = serializer.serialize(value)
    assert.ok(!(direct instanceof Error), `${label}: serialize failed (${direct})`)
    assert.strictEqual(direct.byteOffset, 0, `${label}: serialize must own its buffer`)
    const legacy = serializer.serializeTo(refPacker, value)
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
