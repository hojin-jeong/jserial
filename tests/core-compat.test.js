'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { PassThrough, Writable } = require('node:stream')
const { spawnSync } = require('node:child_process')
const LZ4 = require('../lib/lz4')
const Core = require('../lib/core')
const Candidate = require('../lib/jserial')
const {
  withTimeout,
  protoName,
  valueText,
  compareValues,
  expectedDecodedError,
  compareErrors,
  expectStreamEnd,
  installExportTrap,
} = require('./core-helpers')

const CANDIDATE_PATH = path.resolve(__dirname, '../lib/jserial.js')
const STORAGE_ROOTS = ['/dev/shm/jserial', '/run/shm/jserial', path.join(os.tmpdir(), 'jserial')]
let namespaceCounter = 0
const failures = []
let checks = 0

function fail (label, issue) {
  failures.push(`${label} :: ${issue && issue.message ? issue.message : String(issue)}`)
}

function check (label, condition, issue) {
  checks++
  if (!condition) fail(label, issue || 'check failed')
}

function nextNamespace (prefix) {
  return `jsl-${prefix}-${process.pid}-${Date.now()}-${namespaceCounter++}`
}

function cleanupNamespace (namespace) {
  for (const root of STORAGE_ROOTS) {
    try {
      fs.rmSync(path.join(root, namespace), { recursive: true, force: true })
    } catch {}
  }
}

function runPair (from, to, value) {
  let frame
  try {
    frame = from.serialize(value)
  } catch (err) {
    return { stage: 'serialize-throw', error: err }
  }
  if (frame instanceof Error) return { stage: 'serialize-return-error', error: frame }
  if (!(frame instanceof Uint8Array)) return { stage: 'serialize-value', value: frame }
  try {
    return { stage: 'value', value: to.deserialize(frame) }
  } catch (err) {
    return { stage: 'deserialize-throw', error: err }
  }
}

function outcomeDiff (actual, expected) {
  if (actual.stage !== expected.stage) {
    return `stage expected ${expected.stage}${expected.error ? ` (${valueText(expected.error)})` : ''}, got ${actual.stage}${actual.error ? ` (${valueText(actual.error)})` : ''}`
  }
  if (actual.stage === 'value' || actual.stage === 'serialize-value') {
    return compareValues(actual.value, expected.value)
  }
  return compareErrors(actual.error, expected.error)
}

class PlainClass {
  constructor () {
    this.own = 1
    this.label = 'plain'
  }
}

class InstanceToJSON {
  constructor () {
    this.a = 1
    this.b = 'toJSON'
  }

  toJSON () {
    return { converted: true, n: this.a }
  }
}

class InheritedToJSON {
  constructor () {
    this.a = 2
  }
}

InheritedToJSON.prototype.toJSON = function () {
  return { converted: 'inherited', n: this.a }
}

class DateToJSON extends Date {
  toJSON () {
    return { dateToJSON: true }
  }
}

class SimpleExt {
  constructor (value) {
    this.value = value
  }
}

class NestedExt {
  constructor (value, tag) {
    this.value = value
    this.tag = tag
  }
}

function registerSimpleExtension (Json) {
  if (typeof Json.addExtension !== 'function') return
  Json.addExtension({
    Class: SimpleExt,
    type: 33,
    write (value) {
      return { value: value.value }
    },
    read (data) {
      return new SimpleExt(data.value)
    },
  })
}

function makeValues () {
  const smallBytes = Uint8Array.from([1, 2, 3, 254, 255])
  const arrayBuffer = Uint8Array.from([10, 20, 30, 40, 50]).buffer
  const dataView = new DataView(Uint8Array.from([7, 8, 9, 10]).buffer, 1, 2)
  const shared = { sharedKey: 'x', n: 1 }
  const inherited = Object.create({ inherited: 'parent', inheritedGetter: 1 })
  inherited.own = 2
  const protoKey = JSON.parse('{"__proto__":{"nested":1},"normal":2}')
  const cycle = { name: 'cycle' }
  cycle.self = cycle
  cycle.list = [cycle]
  const getterObject = {
    get computed () {
      return 42
    },
    normal: 'ok',
  }
  const throwingGetter = {
    get bad () {
      throw new Error('getter boom')
    },
    ok: 1,
  }
  const sparse = []
  sparse[0] = 'a'
  sparse[2] = 'c'
  sparse.length = 4
  const errors = ['EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError'].map(
    (name) => new globalThis[name](`${name} boom`, { cause: new Error(`cause ${name}`) })
  )
  errors.push(new Error('base with cause', { cause: new RangeError('root', { cause: new TypeError('deep') }) }))
  errors.push(new AggregateError([new TypeError('agg one'), new RangeError('agg two')], 'aggregate boom', { cause: new Error('agg cause') }))
  const unknownNameError = new Error('unknown name boom', { cause: new Error('unknown cause') })
  unknownNameError.name = 'CustomError'
  errors.push(unknownNameError)
  const symbolValue = Symbol('token')
  const symbolKeyObject = { a: 1 }
  symbolKeyObject[symbolValue] = 2
  const regularExpression = /ab/g
  regularExpression.lastIndex = 3
  const largeShapesFrame = []
  for (let i = 0; i < 70; i++) {
    largeShapesFrame.push({ [`shape_${i}`]: i, common: i })
  }
  return [
    {
      name: 'numbers',
      value: [
        -0, 0, 1, -1, 31, 32, 63, 64, 127, 128, 255, 256, 65535, 65536, 0xffffffff, 0x100000000,
        Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 2 ** 53, -(2 ** 53), 2 ** 31 - 1, 2 ** 31, -(2 ** 31), -(2 ** 31) - 1,
        1e300, -1e300, Number.MIN_VALUE, NaN, Infinity, -Infinity,
      ],
    },
    {
      name: 'strings',
      value: {
        long: 'long text '.repeat(7000),
        korean: '한글 문자열 '.repeat(500),
        bom: '\ufeffbom start\ufeffmid',
        lone: 'a\ud800b\udc00c',
        escaped: '\\"\n\r\t\0',
        adjacent: ['\ud83d', '\ude00'],
        emoji: '😀🧪',
        longLone: 'a\ud800b\udc00c'.repeat(60),
        longSplit: [
          'x'.repeat(255) + '\ud83d',
          '\ude00' + 'y'.repeat(255),
          'z'.repeat(300) + '\ud800',
          '\udc00' + 'w'.repeat(300),
          'a'.repeat(255) + '가',
          'b'.repeat(255),
        ],
        asciiBoundary: ['a'.repeat(254), 'a'.repeat(255), 'a'.repeat(256), 'a'.repeat(257), '가'.repeat(255), '가'.repeat(256)],
      },
    },
    { name: 'loneSurrogateKey', value: { 'key\ud800tail': 1, normal: 2 } },
    {
      name: 'dates',
      value: [
        new Date(0), new Date(1234567890123), new Date(-1), new Date(-123456789), new Date('invalid'),
        new Date(4294967295000), new Date(4294967296000), new Date(17179869183999),
        new Date(-1000), new Date(-1001), new Date(8640000000000000), new Date(-8640000000000000),
      ],
    },
    {
      name: 'constants',
      value: [true, false, true, null, undefined, false, null, undefined],
    },
    {
      name: 'constantsMixed',
      value: [true, false, true, 'tail', 1, null, { a: 1 }, undefined, 2.5],
    },
    {
      name: 'fastSets',
      value: {
        ints: new Set(Array.from({ length: 600 }, (_, i) => i * 7 - 100)),
        mixed: new Set([1, true, false, null, undefined, 's', { x: 2 }, 4]),
        floats: new Set([1.5, -0.5, 0, 2]),
      },
    },
    {
      name: 'fastArrayError',
      value: [true, false, null, undefined, new Date(1), { get bad () { throw new Error('fast array boom') } }, 1],
    },
    {
      name: 'bigints',
      value: [0n, 1n, -1n, 2n ** 63n - 1n, 2n ** 63n, -(2n ** 63n), 2n ** 64n, 1n << 200n, -(1n << 200n)],
    },
    {
      name: 'mapSet',
      value: {
        map: new Map([['a', 1], ['b', { x: 2 }]]),
        mapPrimitiveKeys: new Map([[1, 'one'], [true, 't'], [null, 'n']]),
        set: new Set([1, 'a', { x: 2 }]),
      },
    },
    {
      name: 'binary',
      value: {
        buffer: Buffer.from(smallBytes),
        longBuffer: Buffer.alloc(1024, 0xab),
        u8: Uint8Array.from(smallBytes),
        arrayBuffer,
        dataView,
      },
    },
    {
      name: 'typedArrays',
      value: {
        i8: new Int8Array([1, -2]),
        u8: new Uint8Array([1, 2]),
        u8c: new Uint8ClampedArray([1, 255]),
        i16: new Int16Array([1, -2]),
        u16: new Uint16Array([1, 65535]),
        i32: new Int32Array([1, -2]),
        u32: new Uint32Array([1, 2]),
        f32: new Float32Array([1.5, -0, NaN]),
        f64: new Float64Array([1.5, -0, NaN, Infinity]),
        i64: new BigInt64Array([1n, -2n]),
        u64: new BigUint64Array([1n, 2n]),
        arrayBuffer,
        dataView,
      },
    },
    { name: 'regexps', value: [/abc/gi, /한글/u, regularExpression] },
    { name: 'errors', value: errors },
    { name: 'undefined', value: { undef: undefined, array: [undefined, 1] } },
    { name: 'topUndefined', value: undefined },
    { name: 'functions', value: [function topFn () {}, { fn: function () {}, ok: 1 }, [function () {}, 2]] },
    { name: 'symbol', value: Symbol('top') },
    { name: 'symbolProperty', value: { symbol: Symbol('value'), ok: 1 } },
    { name: 'symbolKey', value: symbolKeyObject },
    { name: 'classes', value: [new PlainClass(), new SimpleExt(7)] },
    {
      name: 'toJSON',
      value: {
        plain: { a: 1, toJSON () { return { fromToJSON: true } } },
        instance: new InstanceToJSON(),
        inherited: new InheritedToJSON(),
        dateSubclass: new DateToJSON(0),
      },
    },
    { name: 'getters', value: getterObject },
    { name: 'throwingGetter', value: throwingGetter },
    { name: 'inheritedKeys', value: inherited },
    { name: 'protoKeys', value: protoKey },
    { name: 'nullPrototype', value: Object.assign(Object.create(null), { a: 1, b: 'two' }) },
    { name: 'sharedReferences', value: { a: shared, b: shared, array: [shared, shared] } },
    { name: 'cyclic', value: cycle },
    { name: 'sparseArray', value: sparse },
    { name: 'largeShapesFrame', value: largeShapesFrame },
  ]
}

function testValues (Old, Candidate) {
  const values = makeValues()
  for (const copyBuffers of [true, false]) {
    const opts = { options: { copyBuffers } }
    const oldBase = new Old(opts)
    const oldWrite = new Old(opts)
    const oldRead = new Old(opts)
    const newBase = new Candidate(opts)
    const newWrite = new Candidate(opts)
    const newRead = new Candidate(opts)
    for (const entry of values) {
      const expected = runPair(oldBase, oldBase, entry.value)
      const results = [
        ['old->new', runPair(oldWrite, newRead, entry.value)],
        ['new->old', runPair(newWrite, oldRead, entry.value)],
        ['new->new', runPair(newBase, newBase, entry.value)],
      ]
      for (const [direction, actual] of results) {
        const label = `values copyBuffers=${copyBuffers} case=${entry.name} direction=${direction}`
        checks++
        const issue = outcomeDiff(actual, expected)
        if (issue) fail(label, issue)
      }
    }
  }
}

function testManyShapes (Old, Candidate) {
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const serializer = new Lib({ options: { copyBuffers: true } })
    for (let i = 0; i < 300; i++) {
      const value = { [`shape_key_${i}`]: i, common: i % 7, label: `shape ${i}` }
      const caseLabel = `manyShapes ${label} case=${i}`
      checks++
      try {
        const frame = serializer.serialize(value)
        if (frame instanceof Error) throw frame
        const got = serializer.deserialize(frame)
        if (got instanceof Error) throw got
        const issue = compareValues(got, value)
        if (issue) fail(caseLabel, issue)
      } catch (err) {
        fail(caseLabel, `${err.name}: ${err.message}`)
        break
      }
    }
  }
}

function readBeUint (bytes, offset, length) {
  let value = 0
  for (let i = 0; i < length; i++) value = value * 256 + bytes[offset + i]
  return value
}

function decompressRawPayload (compressed, decompressedLen, context) {
  if (!compressed.length || !decompressedLen) throw new Error(`${context}: empty LZ4 payload`)
  const lz = LZ4.createInstance()
  const srcPtr = lz.Alloc(compressed.length)
  const dstPtr = lz.Alloc(decompressedLen)
  try {
    lz.U8(srcPtr, compressed.length).set(compressed)
    const written = lz.DecompressRawInto(srcPtr, compressed.length, dstPtr, decompressedLen) >>> 0
    if (written !== decompressedLen) {
      throw new Error(`${context}: raw LZ4 decompressed ${written}, expected ${decompressedLen}`)
    }
    return Buffer.from(lz.U8(dstPtr, written))
  } finally {
    lz.Free(srcPtr, compressed.length)
    lz.Free(dstPtr, decompressedLen)
  }
}

function decompressFramePayload (frame, context) {
  const bytes = Buffer.from(frame)
  if (bytes.length < 2) throw new Error(`${context}: frame too short`)
  const n0 = bytes[0]
  const n1 = bytes[1]
  const headerSize = 2 + n0 + n1
  if (bytes.length < headerSize) throw new Error(`${context}: incomplete frame header`)
  const decompressedLen = readBeUint(bytes, 2, n0)
  const compressedLen = readBeUint(bytes, 2 + n0, n1)
  if (!decompressedLen || bytes.length !== headerSize + compressedLen) {
    throw new Error(`${context}: frame length mismatch`)
  }
  return decompressRawPayload(bytes.subarray(headerSize), decompressedLen, context)
}

function decompressBlockPayload (wire, context) {
  const bytes = Buffer.from(wire)
  if (bytes.length < 8) throw new Error(`${context}: block wire too short`)
  const decompressedLen = bytes.readUInt32LE(0)
  const compressedLen = bytes.readUInt32LE(4)
  if (!decompressedLen || bytes.length !== 8 + compressedLen) {
    throw new Error(`${context}: block wire length mismatch`)
  }
  return decompressRawPayload(bytes.subarray(8), decompressedLen, context)
}

function getDecompressedPayload (kind, frame, context) {
  try {
    return kind === 'block'
      ? decompressBlockPayload(frame, context)
      : decompressFramePayload(frame, context)
  } catch (err) {
    fail(context, `${err && err.name}: ${err && err.message}`)
    return null
  }
}

function assertSamePayload (kind, leftFrame, rightFrame, context) {
  const left = getDecompressedPayload(kind, leftFrame, `${context} left`)
  const right = getDecompressedPayload(kind, rightFrame, `${context} right`)
  if (!left || !right) return null
  checks++
  if (!left.equals(right)) {
    fail(context, `decompressed payloads differ left=${left.toString('hex')} right=${right.toString('hex')}`)
  }
  return left
}

function assertPayloadDiffers (kind, optionFrame, defaultFrame, context) {
  const optionPayload = getDecompressedPayload(kind, optionFrame, `${context} option`)
  const defaultPayload = getDecompressedPayload(kind, defaultFrame, `${context} default`)
  if (!optionPayload || !defaultPayload) return
  checks++
  if (optionPayload.equals(defaultPayload)) {
    fail(context, 'option did not change the msgpack payload')
  }
}

function makeOptionFixtures () {
  const shared = { x: 1 }
  const cyclic = { name: 'cyc' }
  cyclic.self = cyclic
  return {
    map: new Map([['a', 1], ['b', { c: 2 }]]),
    big: 1234567890123456789n,
    shared: { a: shared, b: shared },
    cyclic,
    binary: { bin: Buffer.from([1, 2, 3, 4]) },
  }
}

function makeFrame (payload) {
  const lz = LZ4.createInstance()
  const src = Buffer.from(payload)
  const capacity = 64 + src.length + Math.ceil(src.length / 10)
  const srcPtr = lz.Alloc(src.length)
  const dstPtr = lz.Alloc(capacity)
  try {
    lz.U8(srcPtr, src.length).set(src)
    const packed = lz.CompressWithHeader(srcPtr, src.length, dstPtr, capacity)
    if (!packed) throw new Error('LZ4 compression failed')
    const start = packed & 0x1f
    const total = packed >>> 5
    return Buffer.from(lz.U8(dstPtr, start + total).slice(start, start + total))
  } finally {
    lz.Free(srcPtr, src.length)
    lz.Free(dstPtr, capacity)
  }
}

function testInvalidFrames (Old, Candidate) {
  const oldSerializer = new Old({ options: { copyBuffers: true } })
  const newSerializer = new Candidate({ options: { copyBuffers: true } })
  const badSequences = [
    ['ff', [0xff]],
    ['e2-82', [0xe2, 0x82]],
    ['ed-a0-80', [0xed, 0xa0, 0x80]],
    ['c0-80', [0xc0, 0x80]],
  ]
  for (const [name, bytes] of badSequences) {
    const short = makeFrame([0xa0 | bytes.length, ...bytes])
    const longBody = [...Buffer.from('a'.repeat(300)), ...bytes]
    const long = makeFrame([0xda, longBody.length >> 8, longBody.length & 0xff, ...longBody])
    for (const [kind, frame] of [['short', short], ['long', long]]) {
      const label = `invalidUtf8 ${kind} case=${name}`
      checks++
      const expected = (() => {
        try {
          return { stage: 'value', value: oldSerializer.deserialize(frame) }
        } catch (err) {
          return { stage: 'throw', error: err }
        }
      })()
      const actual = (() => {
        try {
          return { stage: 'value', value: newSerializer.deserialize(frame) }
        } catch (err) {
          return { stage: 'throw', error: err }
        }
      })()
      const issue = outcomeDiff(actual, expected)
      if (issue) fail(label, issue)
    }
  }
  const validFrame = Buffer.from(oldSerializer.serialize({ a: 1 }))
  const invalidFrames = [
    ['empty', new Uint8Array(0)],
    ['short', Uint8Array.of(1)],
    ['badHeader', Uint8Array.of(1, 1)],
    ['zeroHeader', Uint8Array.of(0, 0, 0, 0)],
    ['truncated', validFrame.subarray(0, validFrame.length - 1)],
  ]
  for (const [name, frame] of invalidFrames) {
    const label = `invalidFrame case=${name}`
    checks++
    const expected = (() => {
      try {
        return { stage: 'value', value: oldSerializer.deserialize(frame) }
      } catch (err) {
        return { stage: 'throw', error: err }
      }
    })()
    const actual = (() => {
      try {
        return { stage: 'value', value: newSerializer.deserialize(frame) }
      } catch (err) {
        return { stage: 'throw', error: err }
      }
    })()
    const issue = outcomeDiff(actual, expected)
    if (issue) fail(label, issue)
  }
}

function runNested (Candidate) {
  function fresh () {
    return new Candidate({ options: { copyBuffers: true } })
  }
  let nestedSerializer = null
  if (typeof Candidate.addExtension === 'function') {
    try {
      Candidate.addExtension({
        Class: NestedExt,
        type: 34,
        write (value) {
          return { tag: value.tag, frame: nestedSerializer.serialize({ inner: value.value }) }
        },
        read (data) {
          return new NestedExt(nestedSerializer.deserialize(data.frame).inner, data.tag)
        },
      })
    } catch (err) {
      fail('nested register extension', `${err.name}: ${err.message}`)
    }
  }
  function runCase (name, body) {
    const serializer = fresh()
    try {
      body(serializer)
    } catch (err) {
      fail(`nested case=${name}`, `${err && err.name}: ${err && err.message}`)
    }
    try {
      const after = { after: name, ok: 1 }
      const got = serializer.deserialize(serializer.serialize(after))
      const issue = compareValues(got, after)
      if (issue) fail(`nested case=${name} after`, issue)
    } catch (err) {
      fail(`nested case=${name} after`, `${err && err.name}: ${err && err.message}`)
    }
  }
  function expectInner (serializer, outer, innerExpected, label) {
    if (!outer || typeof outer !== 'object') throw new Error(`outer corrupted: ${valueText(outer)}`)
    if (!(outer.nested instanceof Uint8Array)) throw new Error(`outer nested frame missing: ${valueText(outer.nested)}`)
    const issue = compareValues(serializer.deserialize(outer.nested), innerExpected)
    if (issue) throw new Error(issue)
    if (outer.id === undefined || outer.tail !== label) throw new Error(`outer fields corrupted: ${valueText(outer)}`)
  }
  runCase('getter-serialize-same', (s) => {
    const outer = {
      id: 1,
      get nested () {
        return s.serialize({ inner: 7 })
      },
      tail: 'same',
    }
    const decoded = s.deserialize(s.serialize(outer))
    expectInner(s, decoded, { inner: 7 }, 'same')
    check('nested getter-serialize-same outer', decoded.id === 1)
  })
  runCase('getter-serialize-other', (s) => {
    const other = fresh()
    const outer = {
      id: 1,
      get nested () {
        return other.serialize({ inner: 8 })
      },
      tail: 'other',
    }
    const decoded = s.deserialize(s.serialize(outer))
    expectInner(s, decoded, { inner: 8 }, 'other')
  })
  runCase('getter-deserialize-same', (s) => {
    const innerFrame = Buffer.from(s.serialize({ inner: 9 }))
    const outer = {
      id: 2,
      get nested () {
        return s.deserialize(innerFrame)
      },
      tail: 'same',
    }
    const decoded = s.deserialize(s.serialize(outer))
    const issue = compareValues(decoded, { id: 2, nested: { inner: 9 }, tail: 'same' })
    if (issue) throw new Error(issue)
  })
  runCase('getter-deserialize-other', (s) => {
    const other = fresh()
    const innerFrame = Buffer.from(other.serialize({ inner: 10 }))
    const outer = {
      id: 2,
      get nested () {
        return other.deserialize(innerFrame)
      },
      tail: 'other',
    }
    const decoded = s.deserialize(s.serialize(outer))
    const issue = compareValues(decoded, { id: 2, nested: { inner: 10 }, tail: 'other' })
    if (issue) throw new Error(issue)
  })
  runCase('toJSON-serialize-same', (s) => {
    class ToJSONSame {
      toJSON () {
        return { id: 3, inner: s.serialize({ inner: 11 }), tail: 'same' }
      }
    }
    const decoded = s.deserialize(s.serialize(new ToJSONSame()))
    if (!decoded || decoded.id !== 3 || decoded.tail !== 'same' || !(decoded.inner instanceof Uint8Array)) {
      throw new Error(`outer corrupted: ${valueText(decoded)}`)
    }
    const issue = compareValues(s.deserialize(decoded.inner), { inner: 11 })
    if (issue) throw new Error(issue)
  })
  runCase('toJSON-serialize-other', (s) => {
    const other = fresh()
    class ToJSONOther {
      toJSON () {
        return { id: 3, inner: other.serialize({ inner: 12 }), tail: 'other' }
      }
    }
    const decoded = s.deserialize(s.serialize(new ToJSONOther()))
    if (!decoded || decoded.id !== 3 || decoded.tail !== 'other' || !(decoded.inner instanceof Uint8Array)) {
      throw new Error(`outer corrupted: ${valueText(decoded)}`)
    }
    const issue = compareValues(s.deserialize(decoded.inner), { inner: 12 })
    if (issue) throw new Error(issue)
  })
  runCase('extension-same-serializer', (s) => {
    nestedSerializer = s
    const decoded = s.deserialize(s.serialize(new NestedExt(13, 'tag')))
    if (!(decoded instanceof NestedExt)) throw new Error(`expected NestedExt, got ${valueText(decoded)}`)
    const issue = compareValues([decoded.value, decoded.tag], [13, 'tag'])
    if (issue) throw new Error(issue)
  })
  nestedSerializer = null
}

function makeDictionaryValues () {
  return [
    { name: 'profile', value: { profile: { id: 1, name: 'alpha', nested: { a: 1, b: 'x' } }, tags: ['a', 'b'] } },
    { name: 'order', value: { order: { id: 10, total: 99.5, paid: true }, items: [{ sku: 'sku-a', qty: 2 }] } },
    { name: 'device', value: { device: { name: 'sensor-1', location: 'seoul', active: true }, readings: [1, 2, 3] } },
  ]
}

function createDictionaryWriter (Lib, namespace) {
  return new Lib({ namespace, options: { copyBuffers: true } })
}

function writeDictionaryFrames (Lib, namespace, values, context) {
  const serializer = createDictionaryWriter(Lib, namespace)
  const frames = []
  for (const entry of values) {
    try {
      const frame = serializer.serializeWithDictionary(entry.value)
      if (frame instanceof Error) throw frame
      if (!(frame instanceof Uint8Array)) throw new Error(`expected frame bytes, got ${valueText(frame)}`)
      frames.push(Buffer.from(frame))
    } catch (err) {
      fail(`${context} case=${entry.name}`, `serializeWithDictionary failed: ${err.name}: ${err.message}`)
      return null
    }
  }
  return frames
}

function readDictionaryFrames (Lib, namespace, frames, values, context) {
  const serializer = new Lib({ namespace, options: { copyBuffers: true } })
  for (let i = 0; i < frames.length; i++) {
    const entry = values[i]
    try {
      const got = serializer.deserializeWithDictionary(frames[i])
      if (got instanceof Error) throw got
      const issue = compareValues(got, entry.value)
      if (issue) fail(`${context} case=${entry.name}`, issue)
    } catch (err) {
      fail(`${context} case=${entry ? entry.name : i}`, `deserializeWithDictionary failed: ${err.name}: ${err.message}`)
      return
    }
  }
}

function libraryHasNamespaceFile (namespace) {
  return STORAGE_ROOTS.some((root) => fs.existsSync(path.join(root, namespace, 'SharedStructures.data')))
}

function testDictionaryInProcess (Old, Candidate) {
  const values = makeDictionaryValues()
  const directions = [
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
    ['old->old', Old, Old],
  ]
  for (const [direction, Writer, Reader] of directions) {
    const namespace = nextNamespace('dict')
    const context = `feature=dictionary direction=${direction} writer=${Writer === Old ? 'old' : 'candidate'} reader=${Reader === Old ? 'old' : 'candidate'}`
    try {
      const frames = writeDictionaryFrames(Writer, namespace, values, context)
      if (!frames) continue
      check(`${context} file`, libraryHasNamespaceFile(namespace), `no SharedStructures.data created`)
      if (Writer === Candidate) {
        const emptyNamespace = nextNamespace('empty')
        try {
          const probeContext = `${context} case=profile`
          const emptySerializer = new Old({ namespace: emptyNamespace, options: { copyBuffers: true } })
          let recovered = false
          try {
            const probe = emptySerializer.deserializeWithDictionary(frames[0])
            if (!(probe instanceof Error) && compareValues(probe, values[0].value) === null) recovered = true
          } catch {}
          check(probeContext, !recovered, 'old reader without dictionary namespace recovered the profile')
        } finally {
          cleanupNamespace(emptyNamespace)
        }
      }
      checks++
      readDictionaryFrames(Reader, namespace, frames, values, context)
    } finally {
      cleanupNamespace(namespace)
    }
  }
}

function runDictChild (libPath, namespace, mode, payload) {
  const result = spawnSync(process.execPath, [
    __filename,
    '--dict-child',
    libPath,
    namespace,
    mode,
    JSON.stringify(payload),
  ], {
    encoding: 'utf8',
    env: { ...process.env, JSERIAL_OLD: process.env.JSERIAL_OLD || '' },
    timeout: 30000,
  })
  if (result.status !== 0) {
    throw new Error(`dict child ${mode} failed: ${(result.stderr || result.stdout || '').trim().split('\n')[0]}`)
  }
  const lines = (result.stdout || '').trim().split('\n')
  return JSON.parse(lines[lines.length - 1])
}

function dictChildMain () {
  const [libPath, namespace, mode, payloadText] = process.argv.slice(3)
  const Json = require(path.resolve(libPath))
  const payload = JSON.parse(payloadText)
  try {
    const serializer = new Json({ namespace, options: { copyBuffers: true } })
    if (mode === 'write') {
      const frames = payload.map((value) => {
        const frame = serializer.serializeWithDictionary(value)
        if (frame instanceof Error) throw frame
        return Buffer.from(frame).toString('base64')
      })
      process.stdout.write(JSON.stringify({ frames }))
    } else if (mode === 'read') {
      const values = payload.map((b64) => {
        const value = serializer.deserializeWithDictionary(Buffer.from(b64, 'base64'))
        if (value instanceof Error) throw value
        return value
      })
      process.stdout.write(JSON.stringify({ values }))
    } else if (mode === 'write-one') {
      const frame = serializer.serializeWithDictionary(payload)
      if (frame instanceof Error) throw frame
      process.stdout.write(JSON.stringify({ frame: Buffer.from(frame).toString('base64') }))
    } else {
      throw new Error(`unknown dict child mode ${mode}`)
    }
  } catch (err) {
    process.stderr.write(`${err && err.name}: ${err && err.message}\n`)
    process.exitCode = 1
  }
}

function testDictionaryAcrossProcesses (Old, Candidate) {
  const values = makeDictionaryValues().map((entry) => entry.value)
  const oldPath = path.resolve(process.env.JSERIAL_OLD)
  const cases = [
    ['old-writes-new-reads', oldPath, CANDIDATE_PATH],
    ['new-writes-old-reads', CANDIDATE_PATH, oldPath],
  ]
  for (const [direction, writerPath, readerPath] of cases) {
    const namespace = nextNamespace('proc')
    const context = `feature=dictionary direction=${direction}`
    try {
      const written = runDictChild(writerPath, namespace, 'write', values)
      const read = runDictChild(readerPath, namespace, 'read', written.frames)
      checks++
      const issue = compareValues(read.values, values)
      if (issue) fail(context, issue)
    } catch (err) {
      fail(context, err)
    } finally {
      cleanupNamespace(namespace)
    }
  }
  // Stale-namespace exception: the parent writer starts with {a:1}, the child
  // overwrites SharedStructures.data while writing {b:2}, and the parent's next
  // write {c:3} replaces the shared structure referenced by the child frame.
  // A fresh 0.2.8 reader therefore decodes the child frame as {c:2}.
  const runStaleDictionaryCase = (Lib, libPath, namespace) => {
    const writer = createDictionaryWriter(Lib, namespace)
    const firstFrame = writer.serializeWithDictionary({ a: 1 })
    if (firstFrame instanceof Error) throw firstFrame
    const child = runDictChild(libPath, namespace, 'write-one', { b: 2 })
    const secondFrame = writer.serializeWithDictionary({ c: 3 })
    if (secondFrame instanceof Error) throw secondFrame
    const fresh = new Lib({ namespace, options: { copyBuffers: true } })
    const gotChild = fresh.deserializeWithDictionary(Buffer.from(child.frame, 'base64'))
    const gotSecond = fresh.deserializeWithDictionary(secondFrame)
    return { gotChild, gotSecond }
  }
  const oldStaleNamespace = nextNamespace('stale')
  let oldStale = null
  try {
    oldStale = runStaleDictionaryCase(Old, oldPath, oldStaleNamespace)
    checks++
    const issueChild = compareValues(oldStale.gotChild, { c: 2 })
    if (issueChild) fail('feature=dictionary direction=stale-old case=stale-child-frame', issueChild)
    checks++
    const issueSecond = compareValues(oldStale.gotSecond, { c: 3 })
    if (issueSecond) fail('feature=dictionary direction=stale-old case=second-frame', issueSecond)
  } catch (err) {
    fail('feature=dictionary direction=stale-old', err)
  } finally {
    cleanupNamespace(oldStaleNamespace)
  }
  const namespace = nextNamespace('stale')
  const context = 'feature=dictionary direction=stale-candidate'
  try {
    const candidateStale = runStaleDictionaryCase(Candidate, CANDIDATE_PATH, namespace)
    if (oldStale) {
      checks++
      const issueChild = compareValues(candidateStale.gotChild, oldStale.gotChild)
      if (issueChild) fail(`${context} case=stale-child-frame`, issueChild)
      checks++
      const issueSecond = compareValues(candidateStale.gotSecond, oldStale.gotSecond)
      if (issueSecond) fail(`${context} case=second-frame`, issueSecond)
    }
  } catch (err) {
    fail(context, err)
  } finally {
    cleanupNamespace(namespace)
  }
}

async function testWideRecordSlotWrapAndHostHoles (Old, Candidate) {
  {
    const context = 'feature=recordSlotWrap mode=normal'
    const writer = new Candidate()
    try {
      writer.serialize({ a: 1 })
      writer.serialize({ a: 1 })
      let u = 0
      const value = [{ a: 'first' }]
      for (let i = 0; i < 64; i++) value.push({ ['fresh' + (u++)]: i })
      value.push({ a: 'last' })
      const frame = writer.serialize(value)
      if (frame instanceof Error) {
        fail(context, `serialize returned ${frame.name}: ${frame.message}`)
      } else {
        for (const [label, Lib] of [['candidate', Candidate], ['old', Old]]) {
          let reader
          try {
            reader = new Lib()
            const got = reader.deserialize(frame)
            checks++
            const issue = compareValues(got, value)
            if (issue) fail(`${context} ${label}-reader`, issue)
          } catch (err) {
            fail(`${context} ${label}-reader`, `${err && err.name}: ${err && err.message}`)
          } finally {
            try { if (reader && typeof reader.destroy === 'function') reader.destroy() } catch {}
          }
        }
      }
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
    } finally {
      try { writer.destroy() } catch {}
    }
  }
  {
    const context = 'feature=recordSlotWrap mode=block'
    const { sink, chunks } = makeChunkSink()
    const all = []
    const batch1 = []
    for (let i = 0; i < 256; i++) batch1.push({ ['reg' + i]: i })
    const batch2 = []
    for (let i = 0; i < 40; i++) {
      batch2.push({ ['direct' + i]: i })
      batch2.push({ ['reg' + (255 - (i % 32))]: 'again' + i })
    }
    const batch3 = []
    for (let i = 0; i < 64; i++) batch3.push({ ['reg' + (255 - (i % 40))]: 'later' + i })
    all.push(...batch1, ...batch2, ...batch3)
    let writer
    try {
      writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
      await withTimeout(writer.writeV(batch1), 5000, `${context} writeV batch1`)
      await withTimeout(writer.writeV(batch2), 5000, `${context} writeV batch2`)
      await withTimeout(writer.writeV(batch3), 5000, `${context} writeV batch3`)
      await withTimeout(writer.flush(), 5000, `${context} flush`)
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
      return
    } finally {
      try { writer && writer.destroy() } catch {}
      try { sink.destroy() } catch {}
    }
    const wire = Buffer.concat(chunks)
    await readBlockWire(Candidate, wire, all, `${context} candidate-reader`)
    await readBlockWire(Old, wire, all, `${context} old-reader`)
  }
  {
    const context = 'feature=hostBinaryHoles mode=normal'
    const serializer = new Candidate({ options: { copyBuffers: true } })
    try {
      const ab = new ArrayBuffer(20000, { maxByteLength: 40000 })
      const u = Buffer.from(ab)
      u.fill(5)
      const shrunk = serializer.serialize({
        bin: u,
        get x () {
          ab.resize(4100)
          return 1
        },
      })
      if (shrunk instanceof Error) throw shrunk
      const wanted = { bin: Buffer.alloc(20000, 5), x: 1 }
      for (const [label, Lib] of [['candidate', Candidate], ['old', Old]]) {
        checks++
        const issue = compareValues(new Lib().deserialize(Buffer.from(shrunk)), wanted)
        if (issue) fail(`${context} shrunk-source ${label}-reader`, issue)
      }
      const follow = { after: 1, bin: Buffer.alloc(20000, 0x3c), s: 'ok' }
      const frame = serializer.serialize(follow)
      if (frame instanceof Error) {
        fail(`${context} follow-up`, `serialize returned ${frame.name}: ${frame.message}`)
      } else {
        let reader
        try {
          reader = new Candidate()
          const got = reader.deserialize(frame)
          checks++
          const issue = compareValues(got, follow)
          if (issue) fail(`${context} follow-up`, issue)
        } catch (err) {
          fail(`${context} follow-up`, `${err && err.name}: ${err && err.message}`)
        } finally {
          try { if (reader && typeof reader.destroy === 'function') reader.destroy() } catch {}
        }
      }
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
    } finally {
      try { serializer.destroy() } catch {}
    }
  }
}

async function testBlockStreams (Old, Candidate) {
  const values = []
  for (let i = 0; i < 70; i++) {
    values.push({ [`shape_${i}`]: i, id: i, label: `value ${i}` })
  }
  const pairs = [
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
    ['old->old', Old, Old],
  ]
  for (const [direction, Writer, Reader] of pairs) {
    const context = `feature=blockFrameStream direction=${direction}`
    const chunks = []
    const sink = new Writable({
      highWaterMark: 1 << 20,
      write (chunk, encoding, callback) {
        chunks.push(Buffer.from(chunk))
        callback()
      },
    })
    let writer
    let writeOk = true
    try {
      writer = Writer.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
      for (let i = 0; i < values.length; i++) {
        try {
          await withTimeout(writer.write(values[i]), 5000, 'BlockFrameStream write')
          if (i === 16 || i === 51) await withTimeout(writer.flush(), 5000, 'BlockFrameStream flush')
        } catch (err) {
          fail(`${context} case=write-${i}`, `${err.name}: ${err.message}`)
          writeOk = false
          break
        }
      }
      if (writeOk) {
        try {
          await withTimeout(writer.flush(), 5000, 'BlockFrameStream flush')
        } catch (err) {
          fail(`${context} case=flush`, `${err.name}: ${err.message}`)
          writeOk = false
        }
      }
    } finally {
      try { writer && writer.destroy() } catch {}
      try { sink.destroy() } catch {}
    }
    if (!writeOk) continue
    const wire = Buffer.concat(chunks)
    const receive = new PassThrough({ highWaterMark: 1 << 20 })
    let sourceError = null
    receive.on('error', (err) => { sourceError = err })
    const reader = Reader.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0 })
    let readOk = true
    try {
      for (let offset = 0; offset < wire.length; offset += 37) {
        receive.write(wire.subarray(offset, Math.min(offset + 37, wire.length)))
      }
      if (sourceError) {
        fail(`${context} case=feed`, `source error: ${sourceError.message}`)
        readOk = false
      }
      for (let i = 0; readOk && i < values.length; i++) {
        let got
        try {
          got = await withTimeout(reader.read(), 5000, 'BlockFrameStream read')
        } catch (err) {
          fail(`${context} case=value-${i}`, `${err.name}: ${err.message}`)
          readOk = false
          break
        }
        if (sourceError) {
          fail(`${context} case=value-${i}`, `source error: ${sourceError.message}`)
          readOk = false
          break
        }
        checks++
        const issue = compareValues(got, values[i])
        if (issue) {
          fail(`${context} case=value-${i}`, issue)
          readOk = false
          break
        }
      }
      if (readOk) {
        const endIssue = await expectStreamEnd(reader, receive, () => sourceError, `${context} case=eof`)
        if (endIssue) {
          fail(`${context} case=eof`, endIssue)
          readOk = false
        }
      }
    } finally {
      try { reader.destroy() } catch {}
      try { receive.destroy() } catch {}
    }
  }
}

function serializeOutcome (serializer, value) {
  let frame
  try {
    frame = serializer.serialize(value)
  } catch (err) {
    return { stage: 'serialize-throw', error: err }
  }
  if (frame instanceof Error) return { stage: 'serialize-return-error', error: frame }
  return { stage: 'frame', frame: Buffer.from(frame) }
}

function outcomeText (outcome) {
  if (outcome.error) return `${outcome.stage} ${outcome.error.name}: ${outcome.error.message}`
  return outcome.stage
}

function fullRoundTrip (WriterLib, ReaderLib, options, value) {
  const writer = new WriterLib({ options })
  const reader = new ReaderLib({ options })
  let outcome
  const serialized = serializeOutcome(writer, value)
  if (serialized.stage !== 'frame') {
    outcome = serialized
  } else {
    try {
      const decoded = reader.deserialize(serialized.frame)
      outcome = decoded instanceof Error
        ? { stage: 'deserialize-return-error', error: decoded, frame: serialized.frame }
        : { stage: 'value', value: decoded, frame: serialized.frame }
    } catch (err) {
      outcome = { stage: 'deserialize-throw', error: err, frame: serialized.frame }
    }
  }
  return {
    outcome,
    cleanup () {
      try { writer.destroy && writer.destroy() } catch {}
      try { reader.destroy && reader.destroy() } catch {}
    },
  }
}

function testJsonSerializerOptions (Old, Candidate) {
  const values = makeOptionFixtures()
  const cases = [
    { name: 'useRecords', options: { useRecords: false }, entries: ['map', 'shared'], changesWriting: true },
    { name: 'mapsAsObjects', options: { mapsAsObjects: false }, entries: ['map'], effect: 'map' },
    { name: 'int64AsType', options: { int64AsType: 'number' }, entries: ['big'], effect: 'number' },
    { name: 'structuredClone', options: { structuredClone: true }, entries: ['shared', 'cyclic'], changesWriting: true, effect: 'clone' },
    { name: 'copyBuffers', options: { copyBuffers: false }, entries: ['binary'] },
  ]
  for (const testCase of cases) {
    for (const valueName of testCase.entries) {
      const value = values[valueName]
      const context = `feature=jsonOptions option=${testCase.name} value=${valueName}`
      const expectedRun = fullRoundTrip(Old, Old, testCase.options, value)
      try {
        checks++
        if (expectedRun.outcome.stage !== 'value') {
          fail(context, `0.2.8 baseline failed: ${outcomeText(expectedRun.outcome)}`)
          continue
        }
        const runs = {}
        for (const [direction, Writer, Reader] of [
          ['old->new', Old, Candidate],
          ['new->old', Candidate, Old],
          ['new->new', Candidate, Candidate],
        ]) {
          const run = fullRoundTrip(Writer, Reader, testCase.options, value)
          try {
            checks++
            const issue = outcomeDiff(run.outcome, expectedRun.outcome)
            if (issue) fail(`${context} direction=${direction}`, issue)
            runs[direction] = run.outcome
          } finally {
            run.cleanup()
          }
        }
        if (testCase.changesWriting) {
          const newFrame = runs['new->new'] && runs['new->new'].frame
          const oldFrame = expectedRun.outcome.frame
          if (!newFrame) {
            fail(`${context} payload`, `new->new did not produce frame: ${outcomeText(runs['new->new'])}`)
          } else {
            assertSamePayload('frame', oldFrame, newFrame, `${context} payload`)
            const defaultRun = fullRoundTrip(Old, Old, {}, value)
            try {
              if (defaultRun.outcome.stage === 'value') {
                assertPayloadDiffers('frame', oldFrame, defaultRun.outcome.frame, `${context} effect`)
              } else if (testCase.effect !== 'clone' || valueName !== 'cyclic') {
                fail(`${context} effect`, `0.2.8 default serialization failed: ${outcomeText(defaultRun.outcome)}`)
              }
            } finally {
              defaultRun.cleanup()
            }
          }
        }
        if (testCase.effect === 'map') {
          const defaultRun = fullRoundTrip(Old, Old, {}, value)
          try {
            checks++
            if (!(expectedRun.outcome.value instanceof Map)) fail(`${context} effect`, '0.2.8 mapsAsObjects:false did not produce Map')
            checks++
            if (defaultRun.outcome.stage !== 'value' || defaultRun.outcome.value instanceof Map) {
              fail(`${context} effect`, '0.2.8 default did not differ from mapsAsObjects:false')
            }
          } finally {
            defaultRun.cleanup()
          }
        } else if (testCase.effect === 'number') {
          const defaultRun = fullRoundTrip(Old, Old, {}, value)
          try {
            checks++
            if (typeof expectedRun.outcome.value !== 'number' || expectedRun.outcome.value !== 1234567890123456800) {
              fail(`${context} effect`, `0.2.8 int64AsType:number produced ${valueText(expectedRun.outcome.value)}`)
            }
            checks++
            if (defaultRun.outcome.stage !== 'value' || typeof defaultRun.outcome.value !== 'bigint') {
              fail(`${context} effect`, '0.2.8 default did not produce BigInt')
            }
          } finally {
            defaultRun.cleanup()
          }
        } else if (testCase.effect === 'clone') {
          if (valueName === 'shared') {
            const defaultRun = fullRoundTrip(Old, Old, {}, value)
            try {
              checks++
              if (expectedRun.outcome.value.a !== expectedRun.outcome.value.b) {
                fail(`${context} effect`, '0.2.8 structuredClone:true did not preserve shared reference')
              }
              checks++
              if (defaultRun.outcome.stage !== 'value' || defaultRun.outcome.value.a === defaultRun.outcome.value.b) {
                fail(`${context} effect`, '0.2.8 default unexpectedly preserved shared reference')
              }
            } finally {
              defaultRun.cleanup()
            }
          } else {
            const defaultRun = fullRoundTrip(Old, Old, {}, value)
            try {
              checks++
              if (expectedRun.outcome.value.self !== expectedRun.outcome.value) {
                fail(`${context} effect`, '0.2.8 structuredClone:true did not preserve cycle')
              }
              checks++
              if (defaultRun.outcome.stage !== 'serialize-throw' || defaultRun.outcome.error.name !== 'RangeError') {
                fail(`${context} effect`, `0.2.8 default cyclic outcome was ${outcomeText(defaultRun.outcome)}`)
              }
            } finally {
              defaultRun.cleanup()
            }
          }
        }
      } finally {
        expectedRun.cleanup()
      }
    }
  }
}

function testCopyBuffersAlias (Old, Candidate) {
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const copyBuffers of [false, true]) {
      const context = `feature=copyBuffers api=JsonSerializer version=${label} copyBuffers=${copyBuffers}`
      const serializer = new Lib({ options: { copyBuffers } })
      try {
        const first = serializer.deserialize(serializer.serialize({ bin: Buffer.from([1, 2, 3, 4]) }))
        checks++
        if (!(first.bin instanceof Uint8Array) || first.bin.join(',') !== '1,2,3,4') {
          fail(context, `initial decoded binary was ${valueText(first.bin)}`)
        }
        const backing = first.bin.buffer.byteLength
        if (copyBuffers) {
          checks++
          if (backing > 256 * 1024) fail(context, `copyBuffers:true output backing is ${backing}`)
        } else {
          checks++
          if (backing <= 256 * 1024) fail(context, `copyBuffers:false output did not view core memory (${backing})`)
        }
        serializer.deserialize(serializer.serialize({ bin: Buffer.from([9, 9, 9]) }))
        const expected = copyBuffers ? '1,2,3,4' : '9,9'
        const actual = first.bin.join(',')
        checks++
        if (copyBuffers ? actual !== expected : !actual.startsWith(expected)) {
          fail(context, `after next decode expected ${copyBuffers ? expected : expected + ',...'}, got ${actual}`)
        }
      } catch (err) {
        fail(context, `${err && err.name}: ${err && err.message}`)
      } finally {
        try { serializer.destroy && serializer.destroy() } catch {}
      }
    }
  }
}

function assertExactBinaryBuffer (context, value, expected) {
  checks++
  const bin = value && value.bin
  if (!Buffer.isBuffer(bin) || bin.byteOffset !== 0 ||
      bin.buffer.byteLength !== bin.length || bin.length !== expected.length ||
      !bin.equals(expected)) {
    const details = bin && bin.buffer
      ? `${bin.constructor ? bin.constructor.name : typeof bin} length=${bin.length} byteOffset=${bin.byteOffset} backing=${bin.buffer.byteLength}`
      : valueText(bin)
    fail(context, `expected exact Buffer length ${expected.length}, got ${details}`)
  }
}

async function writeFrameValue (WriterLib, value, context) {
  const { sink, chunks } = makeChunkSink()
  const serializer = new WriterLib()
  const stream = WriterLib.createFrameStream(serializer, sink)
  try {
    await withTimeout(stream.write(value), 5000, `${context} write`)
    return Buffer.concat(chunks)
  } finally {
    try { stream.destroy && stream.destroy() } catch {}
    try { serializer.destroy && serializer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function readFrameValue (ReaderLib, wire, context) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  let sourceError = null
  receive.on('error', (err) => { if (!sourceError) sourceError = err })
  const serializer = new ReaderLib()
  const stream = ReaderLib.createFrameStream(serializer, receive)
  try {
    receive.write(wire)
    if (sourceError) throw sourceError
    const value = await withTimeout(stream.read(), 5000, `${context} read`)
    if (sourceError) throw sourceError
    const endIssue = await expectStreamEnd(stream, receive, () => sourceError, `${context} eof`)
    if (endIssue) throw new Error(endIssue)
    return value
  } finally {
    try { stream.destroy && stream.destroy() } catch {}
    try { serializer.destroy && serializer.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function testHostBinaryWriteSources (Candidate, Old) {
  const backing = Buffer.alloc(40000, 0)
  for (let i = 0; i < backing.length; i++) backing[i] = (i * 53 + 11) & 0xff
  const snapshot = Buffer.from(backing)
  const below = backing.subarray(13, 13 + 16383)
  const first = backing.subarray(101, 101 + 16384)
  const second = backing.subarray(5003, 5003 + 16385)
  const value = {
    short: below,
    first,
    second,
    shared: [first, 'middle', second, below],
    nested: { again: second, tail: first },
  }
  const verify = (label, got) => {
    checks++
    if (!Buffer.from(got.short).equals(Buffer.from(below)) ||
        !Buffer.from(got.first).equals(Buffer.from(first)) ||
        !Buffer.from(got.second).equals(Buffer.from(second)) ||
        !Buffer.from(got.shared[0]).equals(Buffer.from(first)) ||
        !Buffer.from(got.shared[2]).equals(Buffer.from(second)) ||
        !Buffer.from(got.nested.again).equals(Buffer.from(second)) ||
        !Buffer.from(got.nested.tail).equals(Buffer.from(first))) {
      fail(`feature=hostBinary ${label}`, 'decoded binary content differs from source views')
    }
  }
  const unchanged = (label) => {
    checks++
    if (!backing.equals(snapshot)) fail(`feature=hostBinary ${label}`, 'serialization mutated source binary bytes')
  }
  const writer = new Candidate()
  try {
    const wire = writer.serialize(value)
    if (wire instanceof Error) throw wire
    unchanged('surface=normal')
    verify('surface=normal', writer.deserialize(wire))

    let failure = null
    try {
      writer.serialize({ head: first, get bad () { throw new Error('host binary boom') }, tail: second })
    } catch (err) {
      failure = err
    }
    checks++
    if (!failure || failure.message !== 'host binary boom') {
      fail('feature=hostBinary surface=normal-error', failure ? `unexpected error ${failure.message}` : 'expected error was not thrown')
    }
    unchanged('surface=normal-error')
    const recovered = writer.serialize({ head: first, tail: second })
    if (recovered instanceof Error) throw recovered
    const recoveredValue = writer.deserialize(recovered)
    checks++
    if (!Buffer.from(recoveredValue.head).equals(Buffer.from(first)) ||
        !Buffer.from(recoveredValue.tail).equals(Buffer.from(second))) {
      fail('feature=hostBinary surface=normal-recovered', 'decoded binary content differs after rejected write')
    }

    const frameWire = await writeFrameValue(Candidate, value, 'host binary FrameStream')
    unchanged('surface=FrameStream')
    verify('surface=FrameStream', await readFrameValue(Candidate, frameWire, 'host binary FrameStream read'))

    const firstWire = await writeBlockWithOptions(Candidate, {}, value)
    unchanged('surface=BlockFrameStream')
    const firstRead = await readBlockWithOptions(Candidate, {}, firstWire)
    if (firstRead.error) throw firstRead.error
    const secondWire = await writeBlockWithOptions(Candidate, {}, value)
    unchanged('surface=BlockFrameStream-again')
    const secondRead = await readBlockWithOptions(Candidate, {}, secondWire)
    if (secondRead.error) throw secondRead.error
    checks++
    const blockIssue = compareValues(secondRead.value, firstRead.value)
    if (blockIssue) fail('feature=hostBinary surface=BlockFrameStream', blockIssue)

    const ns = nextNamespace('host-bin')
    const dict = new Candidate({ namespace: ns, options: { copyBuffers: true } })
    try {
      const dictWire = dict.serializeWithDictionary(value)
      if (dictWire instanceof Error) throw dictWire
      unchanged('surface=dictionary')
      verify('surface=dictionary', dict.deserializeWithDictionary(dictWire))
      const oldReader = new Old({ namespace: ns, options: { copyBuffers: true } })
      try {
        verify('surface=dictionary-candidate-to-old', oldReader.deserializeWithDictionary(dictWire))
      } finally {
        try { oldReader.destroy() } catch {}
      }
      let dictFailure = null
      try {
        dict.serializeWithDictionary({ head: first, get bad () { throw new Error('host binary dict boom') }, tail: second })
      } catch (err) {
        dictFailure = err
      }
      checks++
      if (!dictFailure || dictFailure.message !== 'host binary dict boom') {
        fail('feature=hostBinary surface=dictionary-error', dictFailure ? `unexpected error ${dictFailure.message}` : 'expected error was not thrown')
      }
      unchanged('surface=dictionary-error')
      const dictRecovered = dict.serializeWithDictionary(value)
      if (dictRecovered instanceof Error) throw dictRecovered
      verify('surface=dictionary-recovered', dict.deserializeWithDictionary(dictRecovered))
    } finally {
      try { dict.destroy() } catch {}
      cleanupNamespace(ns)
    }
    {
      const { sink, chunks } = makeChunkSink()
      sink.on('error', () => {})
      const block = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
      const expected = [{ v: 'base' }]
      try {
        await block.write({ v: 'base' })
        let singleFailure = null
        try {
          await block.write({ head: first, get bad () { throw new Error('block binary boom') }, tail: second })
        } catch (err) {
          singleFailure = err
        }
        checks++
        if (!singleFailure || singleFailure.message !== 'block binary boom') {
          fail('feature=hostBinary surface=BlockFrameStream-error', singleFailure ? `unexpected error ${singleFailure.message}` : 'expected error was not thrown')
        }
        unchanged('surface=BlockFrameStream-error')
        const after = { v: 'after', b: second }
        await block.write(after)
        expected.push(after)
        let batchFailure = null
        const good = { v: 'good', b: second }
        try {
          await block.writeV([
            good,
            { v: 'bad', list: [first, { get bad () { throw new Error('block binary writeV boom') } }] },
          ])
        } catch (err) {
          batchFailure = err
        }
        checks++
        if (!batchFailure || batchFailure.message !== 'block binary writeV boom') {
          fail('feature=hostBinary surface=BlockFrameStream-writeV-error', batchFailure ? `unexpected error ${batchFailure.message}` : 'expected error was not thrown')
        }
        unchanged('surface=BlockFrameStream-writeV-error')
        expected.push(good)
        const after2 = { v: 'after2', b: first }
        await block.write(after2)
        expected.push(after2)
        await block.flush()
      } finally {
        try { block.destroy() } catch {}
        try { sink.destroy() } catch {}
      }
      unchanged('surface=BlockFrameStream-recovered')
      const read = await readBlockSequenceWithOptions(Candidate, {}, chunks, [expected], 'host binary block rollback')
      if (read.error) throw read.error
    }
    const oldNs = nextNamespace('host-bin-old')
    const oldDict = new Old({ namespace: oldNs, options: { copyBuffers: true } })
    const newReader = new Candidate({ namespace: oldNs, options: { copyBuffers: true } })
    try {
      const oldWire = oldDict.serializeWithDictionary(value)
      if (oldWire instanceof Error) throw oldWire
      unchanged('surface=dictionary-old-write')
      verify('surface=dictionary-old-to-candidate', newReader.deserializeWithDictionary(oldWire))
    } finally {
      try { oldDict.destroy() } catch {}
      try { newReader.destroy() } catch {}
      cleanupNamespace(oldNs)
    }
  } finally {
    try { writer.destroy() } catch {}
  }
}

function rawBytes (value) {
  return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
}

async function testHostBinaryDeferredCopies (Old, Candidate) {
  const makeCases = () => [
    ['buffer-small', () => Buffer.alloc(4096, 1)],
    ['buffer-below', () => Buffer.alloc(16383, 1)],
    ['buffer-at', () => Buffer.alloc(16384, 1)],
    ['u8-above', () => new Uint8Array(8192).fill(1)],
    ['u16-above', () => new Uint16Array(2048).fill(1)],
  ]
  const fillFor = (value, i) => value.fill(i)
  for (const [name, make] of makeCases()) {
    for (const mode of ['manual', 'timer']) {
      const { sink, chunks } = makeChunkSink()
      sink.on('error', () => {})
      const writer = Candidate.createBlockFrameStream(sink, {
        blockSize: 1 << 20,
        flushInterval: mode === 'timer' ? 10 : 0,
      })
      const context = `feature=deferredBinary surface=block-${mode} case=${name}`
      try {
        const value = make()
        const expected = rawBytes(value)
        await withTimeout(writer.write({ bin: value }), 5000, `${context} write`)
        fillFor(value, 2)
        if (mode === 'timer') await new Promise(resolve => setTimeout(resolve, 60))
        await withTimeout(writer.flush(), 5000, `${context} flush`)
        const wire = Buffer.concat(chunks)
        for (const [label, Lib] of [['candidate', Candidate], ['old', Old]]) {
          const read = await readBlockWithOptions(Lib, {}, wire)
          checks++
          if (read.error) {
            fail(`${context} read=${label}`, read.error.message)
            continue
          }
          if (!rawBytes(read.value.bin).equals(expected)) {
            fail(`${context} read=${label}`, 'binary bytes changed after write returned')
          }
        }
      } catch (err) {
        checks++
        fail(context, `${err && err.name}: ${err && err.message}`)
      } finally {
        try { writer.destroy() } catch {}
        try { sink.destroy() } catch {}
      }
    }
  }
  for (let ci = 0; ci < makeCases().length; ci++) {
    const [name, make] = makeCases()[ci]
    const expectedFor = (i) => {
      const copy = make()
      fillFor(copy, i)
      return rawBytes(copy)
    }
    {
      const scratch = make()
      class ScratchWriteExt {
        constructor (i, nested) {
          this.i = i
          this.nested = nested
        }
      }
      Candidate.addExtension({
        Class: ScratchWriteExt,
        type: 60 + ci,
        write (value) {
          fillFor(scratch, value.i)
          return value.nested ? { b: scratch } : scratch
        },
        read (data) {
          return data && data.b ? { b: data.b } : data
        },
      })
      const context = `feature=deferredBinary surface=extension-write case=${name}`
      try {
        const s = new Candidate()
        const values = [new ScratchWriteExt(1, false), new ScratchWriteExt(2, false), new ScratchWriteExt(3, true)]
        const got = s.deserialize(s.serialize(values))
        checks++
        const items = [got[0], got[1], got[2].b]
        for (let i = 0; i < items.length; i++) {
          if (!rawBytes(items[i]).equals(expectedFor(i + 1))) {
            fail(`${context} item=${i}`, 'scratch buffer content changed between values')
          }
        }
      } catch (err) {
        checks++
        fail(context, `${err && err.name}: ${err && err.message}`)
      }
    }
    {
      const scratch = make()
      class ScratchToJSON {
        constructor (i, nested) {
          this.i = i
          this.nested = nested
        }

        toJSON () {
          fillFor(scratch, this.i)
          return this.nested ? { b: scratch } : scratch
        }
      }
      const context = `feature=deferredBinary surface=toJSON case=${name}`
      try {
        const s = new Candidate()
        const values = [new ScratchToJSON(1, false), new ScratchToJSON(2, false), new ScratchToJSON(3, true)]
        const got = s.deserialize(s.serialize(values))
        checks++
        const items = [got[0], got[1], got[2].b]
        for (let i = 0; i < items.length; i++) {
          if (!rawBytes(items[i]).equals(expectedFor(i + 1))) {
            fail(`${context} item=${i}`, 'scratch buffer content changed between values')
          }
        }
      } catch (err) {
        checks++
        fail(context, `${err && err.name}: ${err && err.message}`)
      }
    }
  }
}

// Getters may refill one buffer: every binary keeps the bytes it had when it
// was read, also when it ends up in the middle of the output.
async function testRefilledBuffers (Old, Candidate) {
  const libs = [['candidate', Candidate], ['old', Old]]
  for (const size of [1024, 4096, 16383, 16384, 65536]) {
    const scratch = Buffer.alloc(size)
    const filled = (i) => Buffer.alloc(size, i)
    const text = 'x'.repeat(3000)
    const values = [
      ['rows', () => [1, 2, 3].map((i) => ({ get p () { return scratch.fill(i) } })),
        [1, 2, 3].map((i) => ({ p: filled(i) }))],
      ['fields', () => ({
        get a () { return scratch.fill(1) },
        get b () { return scratch.fill(2) },
        get c () { return scratch.fill(3) },
      }), { a: filled(1), b: filled(2), c: filled(3) }],
      ['last', () => ({
        id: 7,
        get p () { return scratch.fill(4) },
        get after () { scratch.fill(9); return 'z' },
      }), { id: 7, p: filled(4), after: 'z' }],
      ['longPrefix', () => ({
        text,
        small: Buffer.alloc(100, 5),
        get p () { return scratch.fill(6) },
        get end () { scratch.fill(9); return [1, 'z'] },
      }), { text, small: Buffer.alloc(100, 5), p: filled(6), end: [1, 'z'] }],
    ]
    for (const [name, make, expected] of values) {
      const context = `feature=refilledBuffer size=${size} value=${name}`
      const verify = (surface, label, got) => {
        checks++
        const issue = got instanceof Error ? got.message : compareValues(got, expected)
        if (issue) fail(`${context} surface=${surface} reader=${label}`, issue)
      }
      const namespace = nextNamespace('refilled')
      const created = []
      const open = (Lib, options) => {
        const instance = new Lib({ ...options, options: { copyBuffers: true } })
        created.push(instance)
        return instance
      }
      try {
        const plain = Buffer.from(open(Candidate).serialize(make()))
        for (const [label, Lib] of libs) verify('serialize', label, open(Lib).deserialize(plain))
        // The first write also saves new structures.
        const writer = open(Candidate, { namespace })
        const frames = [1, 2].map(() => Buffer.from(writer.serializeWithDictionary(make())))
        for (const [label, Lib] of libs) {
          const reader = open(Lib, { namespace })
          // 0.2.8 returns a Uint8Array for a Buffer on the read that loads structures.
          if (Lib === Old) reader.deserializeWithDictionary(frames[0])
          for (const frame of frames) verify('dictionary', label, reader.deserializeWithDictionary(frame))
        }
        const single = await writeFrameValue(Candidate, make(), `${context} FrameStream`)
        for (const [label, Lib] of libs) {
          verify('FrameStream', label, await readFrameValue(Lib, single, `${context} FrameStream`))
        }
        {
          const { sink, chunks } = makeChunkSink()
          const frameStream = Candidate.createFrameStream(open(Candidate), sink)
          created.push(frameStream)
          await withTimeout(frameStream.writeV([make(), make()]), 5000, `${context} FrameStream.writeV`)
          const batchWire = Buffer.concat(chunks)
          for (const [label, Lib] of libs) {
            const receive = new PassThrough({ highWaterMark: 1 << 20 })
            const frameReadStream = Lib.createFrameStream(open(Lib), receive)
            created.push(frameReadStream, receive)
            receive.write(batchWire)
            for (let i = 0; i < 2; i++) {
              verify('FrameStream.writeV', label, await withTimeout(frameReadStream.read(), 5000, `${context} FrameStream.writeV read`))
            }
          }
        }
        for (const batch of [false, true]) {
          const { sink, chunks } = makeChunkSink()
          const block = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
          created.push(block)
          if (batch) await withTimeout(block.writeV([make(), make()]), 5000, `${context} writeV`)
          else for (let i = 0; i < 2; i++) await withTimeout(block.write(make()), 5000, `${context} write`)
          await withTimeout(block.flush(), 5000, `${context} flush`)
          for (const [label, Lib] of libs) {
            await readBlockWire(Lib, Buffer.concat(chunks), [expected, expected],
              `${context} surface=BlockFrameStream batch=${batch} reader=${label}`)
          }
        }
      } catch (err) {
        checks++
        fail(context, `${err && err.name}: ${err && err.message}`)
      } finally {
        for (const instance of created) {
          try { if (typeof instance.destroy === 'function') instance.destroy() } catch {}
        }
        cleanupNamespace(namespace)
      }
    }
  }
}

// Reading must neither lose a frame that lies in the core's own memory nor detach
// binaries of the value being read when the memory grows.
function testReadsKeepOwnMemory (Old, Candidate) {
  const { isDeepStrictEqual } = require('node:util')
  const unwrap = (frame) => {
    if (frame instanceof Error) throw frame
    return Buffer.from(frame)
  }
  const run = (name, expected, body) => {
    checks++
    const context = `feature=readsKeepOwnMemory case=${name}`
    try {
      const got = body()
      if (got instanceof Error) throw got
      if (!isDeepStrictEqual(got, expected)) fail(context, 'wrong value')
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
    }
  }
  for (const size of [100, 65536, 300000]) {
    // Not compressible, so the frame is as large as the data.
    const data = Buffer.alloc(size)
    for (let i = 0; i < size; i += 4) data.writeUInt32LE(i, i)
    const reads = {
      deserializeView: (s, frame) => s.deserializeView(frame),
      deserialize: (s, frame) => s.deserialize(frame),
      deserializeTo: (s, frame) => s.deserializeTo(undefined, frame)
    }
    for (const [name, read] of Object.entries(reads)) {
      run(`${name} of serializeView size=${size}`, { data }, () => {
        const s = new Candidate()
        return read(s, s.serializeView({ data }))
      })
      run(`${name} of a decoded frame size=${size}`, { data }, () => {
        const s = new Candidate()
        const outer = unwrap(new Old().serialize({ frame: unwrap(new Old().serialize({ data })) }))
        return read(s, s.deserialize(outer).frame)
      })
    }
  }
  // The core keeps dictionary key sets this large out of its shape cache, and
  // JS asks for the keys after it has read the binary before them.
  const wide = Object.fromEntries(Array.from({ length: 4500 }, (_, i) => [`productName:AA/inventory/warehouse/${i}`, i]))
  for (const [writerName, Writer] of [['old', Old], ['new', Candidate]]) {
    for (const size of [0, 10, 4000, 70000]) {
      const value = [Buffer.alloc(size, 3), wide, Buffer.alloc(size, 4), wide]
      const namespace = nextNamespace('widekeys')
      try {
        const writer = new Writer({ namespace })
        const seed = unwrap(writer.serializeWithDictionary({ ok: true }))
        const frame = unwrap(writer.serializeWithDictionary(value))
        for (const copyBuffers of [undefined, true]) {
          run(`dictionary writer=${writerName} size=${size} copyBuffers=${copyBuffers}`, value, () => {
            const reader = new Candidate({ namespace, options: copyBuffers === undefined ? {} : { copyBuffers } })
            reader.deserializeWithDictionary(seed)
            return reader.deserializeWithDictionary(frame)
          })
        }
      } finally {
        cleanupNamespace(namespace)
      }
    }
  }
  // The host can refuse the new memory that such a read asks for.
  const namespace = nextNamespace('refusedmemory')
  const Instance = WebAssembly.Instance
  try {
    const writer = new Candidate({ namespace })
    const seed = unwrap(writer.serializeWithDictionary({ ok: true }))
    const frame = unwrap(writer.serializeWithDictionary([Buffer.alloc(4000, 3), wide]))
    const large = { data: Buffer.alloc(5000000) }
    const largeFrame = unwrap(new Old().serialize(large))
    run('read after a refused memory', large, () => {
      const reader = new Candidate({ namespace })
      reader.deserializeWithDictionary(seed)
      let refused = 0
      WebAssembly.Instance = function () {
        refused++
        throw new RangeError('refused')
      }
      try {
        reader.deserializeWithDictionary(frame)
      } catch (err) {
        if (err.message !== 'refused') throw err
      } finally {
        WebAssembly.Instance = Instance
      }
      if (refused === 0) throw new Error('no new memory was asked for')
      return reader.deserializeWithDictionary(largeFrame)
    })
  } finally {
    cleanupNamespace(namespace)
  }
}

function testViewInputsAndDecodedBinaries (Old, Candidate) {
  const field = (value, key) => value instanceof Map ? value.get(key) : value[key]
  const run = (context, body) => {
    checks++
    try {
      body()
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
    }
  }
  for (const options of [
    { useRecords: true },
    { useRecords: false, mapsAsObjects: false },
    { useRecords: false, mapsAsObjects: false, copyBuffers: false }
  ]) {
    for (const size of [100, 70000, 300000, 3000000]) {
      const bytes = Buffer.alloc(size, (size + (options.useRecords === true ? 0 : 17)) & 0xff)
      const tag = `options=${JSON.stringify(options)} size=${size}`
      run(`feature=viewInput surface=serializeView key=deserialize ${tag}`, () => {
        const serializer = new Candidate({ options })
        try {
          const view = serializer.serializeView({ data: bytes, tail: 'view' })
          if (view instanceof Error) throw view
          const got = serializer.deserialize(view)
          if (got instanceof Error) throw got
          if (!Buffer.from(field(got, 'data')).equals(bytes)) throw new Error('wrong bytes')
          if (field(got, 'tail') !== 'view') throw new Error('wrong tail')
        } finally {
          serializer.destroy()
        }
      })
      const old = new Old({ options: { copyBuffers: true } })
      let source
      try {
        source = Buffer.from(old.serialize({ data: bytes }))
      } finally {
        if (typeof old.destroy === 'function') old.destroy()
      }
      run(`feature=viewInput surface=oldFrame key=reserialize ${tag}`, () => {
        const serializer = new Candidate({ options })
        try {
          const decoded = serializer.deserialize(source)
          if (decoded instanceof Error) throw decoded
          const frame = serializer.serialize({ data: field(decoded, 'data'), tail: 'again' })
          if (frame instanceof Error) throw frame
          const back = serializer.deserialize(frame)
          if (back instanceof Error) throw back
          if (!Buffer.from(field(back, 'data')).equals(bytes)) throw new Error('wrong bytes after reserialize')
          if (field(back, 'tail') !== 'again') throw new Error('wrong tail after reserialize')
        } finally {
          serializer.destroy()
        }
      })
    }
  }
  // With copied binaries, a value read now must survive later reads and writes.
  for (const options of [
    { useRecords: true, copyBuffers: true },
    { useRecords: false, mapsAsObjects: false, copyBuffers: true }
  ]) {
    for (const size of [70000, 300000, 3000000]) {
      const bytes = Buffer.alloc(size, (size + 31) & 0xff)
      run(`feature=viewInput surface=retainedBinary options=${JSON.stringify(options)} size=${size}`, () => {
        const serializer = new Candidate({ options })
        try {
          const frame = serializer.serialize({ data: bytes })
          if (frame instanceof Error) throw frame
          const decoded = serializer.deserialize(frame)
          if (decoded instanceof Error) throw decoded
          const kept = field(decoded, 'data')
          const original = Buffer.from(kept)
          const churn = serializer.deserialize(serializer.serialize({ data: Buffer.alloc(size + 4096, 0x99) }))
          if (churn instanceof Error) throw churn
          if (!Buffer.from(kept).equals(original)) throw new Error('decoded binary changed after later decode')
          const filler = Buffer.alloc(300000, 0x88)
          const rewritten = serializer.serialize({ data: kept, filler })
          if (rewritten instanceof Error) throw rewritten
          const back = serializer.deserialize(rewritten)
          if (back instanceof Error) throw back
          if (!Buffer.from(field(back, 'data')).equals(bytes)) throw new Error('wrong bytes after rewrite')
          if (!Buffer.from(field(back, 'filler')).equals(filler)) throw new Error('wrong filler after rewrite')
        } finally {
          serializer.destroy()
        }
      })
    }
  }
}

function testRandomRecordsMatchOldBytes (Old, Candidate) {
  const initialSeed = 123456789
  for (const options of [{ useRecords: true }, {}]) {
    let seed = initialSeed
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const int = (n) => Math.floor(next() * n)
    const make = (depth) => {
      const kind = int(depth <= 0 ? 7 : 10)
      switch (kind) {
        case 0: return null
        case 1: return next() < 0.5
        case 2: return int(2000000) - 1000000
        case 3: return (next() * 2 - 1) * 100000
        case 4: return ['', 'a', '한글', 'x'.repeat(int(50)), 'emoji🧪'][int(5)]
        case 5: {
          const bytes = Buffer.alloc(int(20))
          for (let i = 0; i < bytes.length; i++) bytes[i] = int(256)
          return bytes
        }
        case 6: return next()
        case 7: {
          const items = []
          for (let i = 0, n = int(8); i < n; i++) items.push(make(depth - 1))
          return items
        }
        case 8: return { ['f' + int(5)]: make(depth - 1), ['g' + int(5)]: make(depth - 1) }
        default: {
          const value = {}
          for (let i = 0, n = int(5); i < n; i++) value['k' + int(20) + i] = make(depth - 1)
          return value
        }
      }
    }
    const old = new Old({ options })
    const candidate = new Candidate({ options })
    try {
      for (let i = 0; i < 300; i++) {
        const value = make(3)
        const context = `feature=randomRecords options=${JSON.stringify(options)} case=${i}`
        checks++
        try {
          const oldFrame = Buffer.from(old.serialize(value))
          const newFrame = Buffer.from(candidate.serialize(value))
          if (!oldFrame.equals(newFrame)) throw new Error(`frames differ (${oldFrame.length} vs ${newFrame.length})`)
          const got = candidate.deserialize(newFrame)
          if (got instanceof Error) throw got
          const issue = compareValues(got, value)
          if (issue) throw new Error(issue)
        } catch (err) {
          fail(context, `${err && err.name}: ${err && err.message}`)
        }
      }
    } finally {
      if (typeof old.destroy === 'function') old.destroy()
      candidate.destroy()
    }
  }
}

// Decoded binaries are views of the serializer's memory by default. Writing such
// a value back with the same serializer must keep its bytes, also when the
// write needs more memory.
function testWriteBackOwnViews (Old, Candidate) {
  const { isDeepStrictEqual } = require('node:util')
  const unwrap = (frame) => {
    if (frame instanceof Error) throw frame
    return Buffer.from(frame)
  }
  const asBuffer = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength)
  const manyRecords = unwrap(new Old().serialize(Array(9000).fill({ a: 1, b: 2 })))
  for (const copyBuffers of [undefined, false]) {
    for (const size of [0, 100, 5000, 20000, 70000, 300000, 2000000]) {
      const a = Buffer.alloc(size, 4)
      const b = Buffer.alloc(size, 5)
      const source = unwrap(new Old().serialize({ a, b }))
      const run = (name, body) => {
        const namespace = nextNamespace('writeback')
        const context = `feature=writeBackOwnViews case=${name} copyBuffers=${copyBuffers} size=${size}`
        checks++
        try {
          const options = copyBuffers === undefined ? {} : { copyBuffers }
          const serializer = new Candidate({ namespace, options })
          const [gotA, gotB] = body(serializer, namespace)
          if (!asBuffer(gotA).equals(a) || !asBuffer(gotB).equals(b)) fail(context, 'wrong bytes')
        } catch (err) {
          fail(context, `${err && err.name}: ${err && err.message}`)
        } finally {
          cleanupNamespace(namespace)
        }
      }
      const readOld = (frame) => new Old().deserialize(unwrap(frame))
      // 0.2.8 can return wrong binaries on the read that loads structures.
      const readOldDictionary = (frame, namespace) => {
        const copy = unwrap(frame)
        const reader = new Old({ namespace })
        reader.deserializeWithDictionary(copy)
        return reader.deserializeWithDictionary(copy)
      }
      for (const method of ['serialize', 'serializeView']) {
        run(method, (s) => {
          const got = readOld(s[method](s.deserialize(source)))
          return [got.a, got.b]
        })
        run(`${method} with a large value first`, (s) => {
          const got = readOld(s[method]({ large: Buffer.alloc(3000000, 9), ...s.deserialize(source) }))
          return [got.a, got.b]
        })
        run(`${method} read by a getter`, (s) => {
          const got = readOld(s[method]({ get v () { return s.deserialize(source) }, c: a }))
          return [got.v.a, got.v.b]
        })
      }
      // Records and lists of binaries have decode paths of their own. Records
      // take theirs once the serializer has read some 8,200 with the same keys.
      for (const [name, item] of [['records', { a, b }], ['list', a]]) {
        if (size > 5000) break
        const items = Array(40).fill(item)
        const frame = unwrap(new Old().serialize(items))
        run(`${name} after a large value`, (s) => {
          s.deserialize(manyRecords)
          const got = readOld(s.serialize([Buffer.alloc(500000, 9), s.deserialize(frame)]))[1]
          if (!isDeepStrictEqual(got, items)) throw new Error('wrong items')
          return [a, b]
        })
      }
      run('own output', (s) => {
        const got = readOld(s.serialize({ frame: s.serializeView({ a }), b }))
        return [readOld(got.frame).a, got.b]
      })
      run('new key sets', (s) => {
        const value = s.deserialize(source)
        const rows = Array.from({ length: 300 }, (_, i) => ({ ['k'.repeat(300) + i]: i }))
        const got = readOld(s.serialize({ a: value.a, rows, b: value.b }))
        return [got.a, got.b]
      })
      run('dictionary', (s, namespace) => {
        const got = readOldDictionary(s.serializeWithDictionary(s.deserialize(source)), namespace)
        return [got.a, got.b]
      })
      run('dictionary loaded by the write', (s, namespace) => {
        const writer = new Old({ namespace })
        writer.serializeWithDictionary({ k1: 1, k2: 2 })
        const value = s.deserialize(source)
        const got = readOldDictionary(s.serializeWithDictionary({ k1: value.a, k2: value.b }), namespace)
        return [got.k1, got.k2]
      })
      run('frame inside a value, dictionary loaded by the read', (s, namespace) => {
        const writer = new Old({ namespace })
        writer.serializeWithDictionary({ a, b })
        const inner = unwrap(writer.serializeWithDictionary({ a, b }))
        const outer = s.deserialize(unwrap(new Old().serialize([inner])))
        const got = s.deserializeWithDictionary(outer[0])
        return [got.a, got.b]
      })
    }
  }
  // A detached source is an error, not an empty binary.
  for (const size of [100, 20000]) {
    const bytes = new Uint8Array(size)
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] })
    checks++
    let failed = false
    try {
      failed = new Candidate().serialize({ bytes }) instanceof Error
    } catch {
      failed = true
    }
    if (!failed) fail(`feature=writeBackOwnViews case=detached size=${size}`, 'expected an error')
  }
}

async function testCopyBuffersExactMemory (Old, Candidate) {
  const sizes = [4, 100, 20000, 100000]
  const directions = [
    ['old->old', Old, Old],
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
  ]
  const makePayload = (size) => {
    const bytes = Buffer.allocUnsafe(size)
    for (let i = 0; i < size; i++) bytes[i] = (i * 7 + 1) & 0xff
    return bytes
  }
  for (const size of sizes) {
    const payload = makePayload(size)
    const value = { bin: payload, tag: size }
    for (const [direction, WriterLib, ReaderLib] of directions) {
      let writer = null
      let reader = null
      let context = `feature=copyBuffersExact surface=deserialize option=copyBuffers:true size=${size} direction=${direction}`
      try {
        writer = new WriterLib()
        reader = new ReaderLib({ options: { copyBuffers: true } })
        const wire = writer.serialize(value)
        if (wire instanceof Error) throw wire
        const got = reader.deserialize(wire)
        if (got instanceof Error) throw got
        assertExactBinaryBuffer(context, got, payload)
      } catch (err) {
        checks++
        fail(context, `${err && err.name}: ${err && err.message}`)
      } finally {
        try { writer && writer.destroy && writer.destroy() } catch {}
        try { reader && reader.destroy && reader.destroy() } catch {}
      }
      context = `feature=copyBuffersExact surface=FrameStream option=default size=${size} direction=${direction}`
      try {
        const wire = await writeFrameValue(WriterLib, value, context)
        const got = await readFrameValue(ReaderLib, wire, context)
        assertExactBinaryBuffer(context, got, payload)
      } catch (err) {
        checks++
        fail(context, `${err && err.name}: ${err && err.message}`)
      }
      context = `feature=copyBuffersExact surface=BlockFrameStream option=default size=${size} direction=${direction}`
      try {
        const wire = await writeBlockWithOptions(WriterLib, {}, value)
        const read = await readBlockWithOptions(ReaderLib, {}, wire)
        if (read.error) throw read.error
        assertExactBinaryBuffer(context, read.value, payload)
      } catch (err) {
        checks++
        fail(context, `${err && err.name}: ${err && err.message}`)
      }
    }
  }
}

async function writeBlockWithOptions (Writer, packrOptions, value) {
  return writeBlockValuesWithOptions(Writer, packrOptions, [value])
}

async function writeBlockValuesWithOptions (Writer, packrOptions, values) {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  const writer = Writer.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0, packrOptions })
  try {
    for (const value of values) {
      await withTimeout(writer.write(value), 5000, 'BlockFrameStream option write')
    }
    await withTimeout(writer.flush(), 5000, 'BlockFrameStream option flush')
    return Buffer.concat(chunks)
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function readBlockWithOptions (Reader, packrOptions, wire) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  let sourceError = null
  receive.on('error', (err) => { sourceError = err })
  const reader = Reader.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0, packrOptions })
  try {
    for (let offset = 0; offset < wire.length; offset += 41) {
      receive.write(wire.subarray(offset, Math.min(offset + 41, wire.length)))
    }
    if (sourceError) return { error: sourceError }
    let value
    try {
      value = await withTimeout(reader.read(), 5000, 'BlockFrameStream option read')
    } catch (err) {
      return { error: sourceError || err }
    }
    if (sourceError) return { error: sourceError }
    const endIssue = await expectStreamEnd(reader, receive, () => sourceError, 'BlockFrameStream option')
    if (endIssue) return { error: new Error(endIssue) }
    return { value }
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function testBlockPackrOptions (Old, Candidate) {
  const values = makeOptionFixtures()
  const copyBuffersSmall = {
    first: Buffer.alloc(4, 0x41),
    second: Buffer.alloc(100, 0x42),
  }
  // mapsAsObjects:false alone is identical to 0.2.8 BlockFrameStream default
  // (both decode maps as Map), so only JsonSerializer options covers that case.
  const cases = [
    { name: 'useRecords', packrOptions: { useRecords: false }, entries: ['map', 'shared'], changesWriting: true, effect: 'record' },
    { name: 'int64AsType', packrOptions: { int64AsType: 'number' }, entries: ['big'], effect: 'number' },
    { name: 'structuredClone', packrOptions: { structuredClone: true }, entries: ['shared', 'cyclic'], changesWriting: true, effect: 'clone' },
    { name: 'copyBuffers', packrOptions: { copyBuffers: false }, entries: ['binary'], effect: 'copy' },
  ]
  for (const testCase of cases) {
    for (const valueName of testCase.entries) {
      const value = values[valueName]
      const context = `feature=blockPackrOptions option=${testCase.name} value=${valueName}`
      try {
        const oldWire = await writeBlockWithOptions(Old, testCase.packrOptions, value)
        const newWire = await writeBlockWithOptions(Candidate, testCase.packrOptions, value)
        let oldPayload = null
        if (testCase.changesWriting) {
          oldPayload = assertSamePayload('block', oldWire, newWire, `${context} payload`)
        }
        const baseline = await readBlockWithOptions(Old, testCase.packrOptions, oldWire)
        if (baseline.error) {
          checks++
          fail(context, `0.2.8 baseline read failed: ${baseline.error.name}: ${baseline.error.message}`)
          continue
        }
        const results = { 'old->old': baseline }
        for (const [direction, Reader, wire] of [
          ['old->new', Candidate, oldWire],
          ['new->old', Old, newWire],
          ['new->new', Candidate, newWire],
        ]) {
          const actual = await readBlockWithOptions(Reader, testCase.packrOptions, wire)
          results[direction] = actual
          checks++
          if (actual.error) {
            fail(`${context} direction=${direction}`, `${actual.error.name}: ${actual.error.message}`)
          } else {
            const issue = compareValues(actual.value, baseline.value)
            if (issue) fail(`${context} direction=${direction}`, issue)
          }
        }
        if (testCase.changesWriting) {
          let defaultWire = null
          let defaultError = null
          try {
            defaultWire = await writeBlockWithOptions(Old, {}, value)
          } catch (err) {
            defaultError = err
          }
          if (defaultWire) {
            if (oldPayload) assertPayloadDiffers('block', oldWire, defaultWire, `${context} effect`)
          } else if (!(defaultError && defaultError.name === 'RangeError')) {
            fail(`${context} effect`, `0.2.8 default block write failed with ${defaultError && defaultError.name}: ${defaultError && defaultError.message}`)
          }
        }
        if (testCase.effect === 'record') {
          checks++
          if (valueName === 'map' && baseline.value instanceof Map) {
            fail(`${context} effect`, '0.2.8 block useRecords:false decoded Map as Map')
          }
          if (valueName === 'shared' && baseline.value instanceof Map) {
            fail(`${context} effect`, '0.2.8 block useRecords:false decoded shared object as Map')
          }
        } else if (testCase.effect === 'number') {
          checks++
          if (typeof baseline.value !== 'number' || baseline.value !== 1234567890123456800) {
            fail(`${context} effect`, `0.2.8 block int64AsType:number produced ${valueText(baseline.value)}`)
          }
          const defaultRead = await readBlockWithOptions(Old, {}, oldWire)
          checks++
          if (defaultRead.error || typeof defaultRead.value !== 'bigint') {
            fail(`${context} effect`, '0.2.8 default block read did not produce BigInt')
          }
        } else if (testCase.effect === 'clone') {
          if (valueName === 'shared') {
            checks++
            if (baseline.value.a !== baseline.value.b) fail(`${context} effect`, '0.2.8 block structuredClone:true did not preserve shared reference')
          } else {
            checks++
            if (baseline.value.self !== baseline.value) fail(`${context} effect`, '0.2.8 block structuredClone:true did not preserve cycle')
          }
        } else if (testCase.effect === 'copy') {
          for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
            const falseWire = await writeBlockWithOptions(Lib, { copyBuffers: false }, copyBuffersSmall)
            const falseRead = await readBlockWithOptions(Lib, { copyBuffers: false }, falseWire)
            checks++
            const falseValue = falseRead.value
            const shared = !falseRead.error && falseValue &&
              falseValue.first instanceof Uint8Array && falseValue.second instanceof Uint8Array &&
              falseValue.first.length === 4 && falseValue.second.length === 100 &&
              falseValue.first.buffer === falseValue.second.buffer &&
              Buffer.from(falseValue.first).equals(copyBuffersSmall.first) &&
              Buffer.from(falseValue.second).equals(copyBuffersSmall.second)
            if (!shared) {
              fail(`${context} effect`, `${label} copyBuffers:false binaries did not share an intact backing: ${falseRead.error ? falseRead.error.message : valueText(falseRead.value)}`)
            }
            const defaultRead = await readBlockWithOptions(Lib, {}, falseWire)
            checks++
            const defaultValue = defaultRead.value
            const separate = !defaultRead.error && defaultValue &&
              defaultValue.first instanceof Uint8Array && defaultValue.second instanceof Uint8Array &&
              defaultValue.first.length === 4 && defaultValue.second.length === 100 &&
              defaultValue.first.buffer !== defaultValue.second.buffer &&
              Buffer.from(defaultValue.first).equals(copyBuffersSmall.first) &&
              Buffer.from(defaultValue.second).equals(copyBuffersSmall.second)
            if (!separate) {
              fail(`${context} effect`, `${label} default binaries shared backing: ${defaultRead.error ? defaultRead.error.message : valueText(defaultRead.value)}`)
            }
          }
        }
      } catch (err) {
        fail(context, `${err && err.name}: ${err && err.message}`)
      }
    }
  }
}

async function writeBlockMultiCopyBuffers (Lib, values) {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  const writer = Lib.createBlockFrameStream(sink, {
    blockSize: 1 << 20,
    flushInterval: 0,
    packrOptions: { copyBuffers: false },
  })
  try {
    await withTimeout(writer.writeV(values), 5000, 'BlockFrameStream multi writeV')
    await withTimeout(writer.flush(), 5000, 'BlockFrameStream multi flush')
    return Buffer.concat(chunks)
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function readBlockMultiCopyBuffers (Lib, wire, expected) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  let sourceError = null
  receive.on('error', (err) => { sourceError = err })
  const reader = Lib.createBlockFrameStream(receive, {
    blockSize: 1 << 20,
    flushInterval: 0,
    packrOptions: { copyBuffers: false },
  })
  const issues = []
  const got = []
  const pending = reader.read()
  receive.write(wire)
  try {
    for (let i = 0; i < expected.length; i++) {
      let value
      try {
        value = await withTimeout(i === 0 ? pending : reader.read(), 5000, `BlockFrameStream multi read ${i}`)
      } catch (err) {
        issues.push(`read[${i}] ${err.name}: ${err.message}`)
        break
      }
      got.push(value)
      const issue = compareValues(value, expected[i])
      if (issue) issues.push(`immediate[${i}] ${issue}`)
    }
    if (got.length === expected.length) {
      await new Promise((resolve) => setImmediate(resolve))
      for (let i = 0; i < got.length; i++) {
        const issue = compareValues(got[i], expected[i])
        if (issue) issues.push(`after-block[${i}] ${issue}`)
      }
      const endIssue = await expectStreamEnd(reader, receive, () => sourceError, 'BlockFrameStream multi')
      if (endIssue) issues.push(endIssue)
    } else if (sourceError) {
      issues.push(`source error ${sourceError.message}`)
    }
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
  return { got, issues }
}

async function testBlockCopyBuffersMulti (Old, Candidate) {
  const values = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, buf: Buffer.alloc(4, i + 1) }))
  const wires = {}
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `feature=blockCopyBuffersMulti writer=${label}`
    try {
      const wire = await writeBlockMultiCopyBuffers(Lib, values)
      checks++
      if (wire.length < 8) {
        fail(context, `wire too short: ${wire.length}`)
        continue
      }
      const decompressedLen = wire.readUInt32LE(0)
      const compressedLen = wire.readUInt32LE(4)
      if (decompressedLen === 0 || wire.length !== 8 + compressedLen) {
        fail(context, `expected one block, decompressedLen=${decompressedLen} compressedLen=${compressedLen} wireLength=${wire.length}`)
      }
      wires[label] = wire
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
    }
  }
  for (const [writerLabel, wire] of Object.entries(wires)) {
    for (const [readerLabel, Lib] of [['old', Old], ['candidate', Candidate]]) {
      const context = `feature=blockCopyBuffersMulti writer=${writerLabel} reader=${readerLabel}`
      const { issues } = await readBlockMultiCopyBuffers(Lib, wire, values)
      checks++
      if (issues.length > 0) fail(context, issues.slice(0, 6).join('; '))
    }
  }
}

function testExtensionPackers () {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'core-extensions.test.js')], {
    encoding: 'utf8',
    env: { ...process.env, JSERIAL_OLD: process.env.JSERIAL_OLD || '' },
    timeout: 180000,
  })
  checks++
  if (result.status !== 0) {
    const lines = `${result.stderr || ''}\n${result.stdout || ''}`.trim().split('\n').filter(Boolean)
    const useful = lines.slice(0, 12).join(' | ')
    fail('extension-packers suite', useful || `child exited ${result.status}${result.signal ? ` signal=${result.signal}` : ''}`)
  }
}

function testMsgpackrNotLoaded () {
  const result = spawnSync(process.execPath, [__filename, '--no-msgpackr-child'], {
    encoding: 'utf8',
    env: { ...process.env, JSERIAL_OLD: process.env.JSERIAL_OLD || '' },
    timeout: 30000,
  })
  checks++
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || '').trim().split('\n').slice(0, 3).join(' | ')
    fail('msgpackr-not-loaded', output || `child exited ${result.status}`)
  }
}

async function noMsgpackrChildMain () {
  const Json = require('../lib/jserial')
  registerSimpleExtension(Json)
  const serializer = new Json({ options: { copyBuffers: true } })
  const value = {
    text: '한글 core',
    when: new Date(1790000000123),
    big: 1n << 80n,
    set: new Set([1, 'two']),
    binary: Buffer.from([1, 2, 3]),
    typed: new Float64Array([1.5, -0]),
    regex: /ab/gi,
    error: new TypeError('core', { cause: new Error('cause') }),
    ext: new SimpleExt(7),
  }
  const expected = {
    ...value,
    error: expectedDecodedError(TypeError, 'core', 'cause'),
  }
  const frame = serializer.serialize(value)
  if (frame instanceof Error) throw frame
  const got = serializer.deserialize(frame)
  if (got instanceof Error) throw got
  const issue = compareValues(got, expected)
  if (issue) throw new Error(issue)
  serializer.serializeView({ a: 1 })
  serializer.deserializeView(serializer.serialize({ a: 1 }))
  const optionValue = {
    text: '한글 option',
    when: new Date(1790000000123),
    big: 1n << 40n,
    set: new Set([1, 'two']),
    binary: Buffer.from([1, 2, 3]),
  }
  for (const [label, config] of [
    ['default constructor', {}],
    ['empty options', { options: {} }],
    ['copyBuffers false', { options: { copyBuffers: false } }],
    ['copyBuffers true', { options: { copyBuffers: true } }],
  ]) {
    const optionSerializer = new Json(config)
    try {
      const optionFrame = optionSerializer.serialize(optionValue)
      if (optionFrame instanceof Error) throw optionFrame
      const optionGot = optionSerializer.deserialize(optionFrame)
      if (optionGot instanceof Error) throw optionGot
      const optionIssue = compareValues(optionGot, optionValue)
      if (optionIssue) throw new Error(`JsonSerializer ${label}: ${optionIssue}`)
    } finally {
      try { optionSerializer.destroy && optionSerializer.destroy() } catch {}
    }
  }
  const dictNamespace = nextNamespace('nomsg-dict')
  try {
    const dict = new Json({ namespace: dictNamespace, options: { copyBuffers: true } })
    const dictValue = { profile: { id: 1, nested: { a: 1 } } }
    const dictFrame = dict.serializeWithDictionary(dictValue)
    if (dictFrame instanceof Error) throw dictFrame
    const dictGot = dict.deserializeWithDictionary(dictFrame)
    if (dictGot instanceof Error) throw dictGot
    const dictIssue = compareValues(dictGot, dictValue)
    if (dictIssue) throw new Error(dictIssue)
  } finally {
    cleanupNamespace(dictNamespace)
  }
  const stream = new PassThrough({ highWaterMark: 1 << 20 })
  const frameErrors = []
  stream.on('error', (err) => { frameErrors.push(err) })
  const frameStream = Json.createFrameStream(serializer, stream)
  await withTimeout(frameStream.write({ frame: 1 }), 5000, 'FrameStream write')
  const frameGot = await withTimeout(frameStream.read(), 5000, 'FrameStream read')
  if (compareValues(frameGot, { frame: 1 })) throw new Error('FrameStream mismatch')
  const frameEndIssue = await expectStreamEnd(frameStream, stream, () => frameErrors[0], 'FrameStream no-msgpackr')
  if (frameEndIssue) throw new Error(frameEndIssue)
  try { if (typeof frameStream.destroy === 'function') frameStream.destroy() } catch {}
  stream.destroy()
  const blockStream = new PassThrough({ highWaterMark: 1 << 20 })
  const blockErrors = []
  blockStream.on('error', (err) => { blockErrors.push(err) })
  const blockFrame = Json.createBlockFrameStream(blockStream, { blockSize: 4096, flushInterval: 0 })
  await withTimeout(blockFrame.write({ block: 1 }), 5000, 'BlockFrameStream write')
  await withTimeout(blockFrame.flush(), 5000, 'BlockFrameStream flush')
  const blockGot = await withTimeout(blockFrame.readV(1), 5000, 'BlockFrameStream read')
  const blockIssue = compareValues(blockGot, [{ block: 1 }])
  if (blockIssue) throw new Error(blockIssue)
  const blockEndIssue = await expectStreamEnd(blockFrame, blockStream, () => blockErrors[0], 'BlockFrameStream no-msgpackr')
  if (blockEndIssue) throw new Error(blockEndIssue)
  blockFrame.destroy()
  blockStream.destroy()
  for (const [label, packrOptions] of [
    ['empty packrOptions', {}],
    ['copyBuffers false', { copyBuffers: false }],
    ['copyBuffers true', { copyBuffers: true }],
  ]) {
    const optionStream = new PassThrough({ highWaterMark: 1 << 20 })
    const optionErrors = []
    optionStream.on('error', (err) => { optionErrors.push(err) })
    const optionBlock = Json.createBlockFrameStream(optionStream, {
      blockSize: 4096,
      flushInterval: 0,
      packrOptions,
    })
    const optionValue = {
      block: label,
      text: '한글 block option',
      when: new Date(1790000000123),
      big: 1n << 40n,
      binary: Buffer.from([1, 2, 3]),
    }
    try {
      await withTimeout(optionBlock.write(optionValue), 5000, `BlockFrameStream ${label} write`)
      await withTimeout(optionBlock.flush(), 5000, `BlockFrameStream ${label} flush`)
      const optionGot = await withTimeout(optionBlock.readV(1), 5000, `BlockFrameStream ${label} read`)
      const optionIssue = compareValues(optionGot, [optionValue])
      if (optionIssue) throw new Error(`BlockFrameStream ${label}: ${optionIssue}`)
      const optionEndIssue = await expectStreamEnd(optionBlock, optionStream, () => optionErrors[0], `BlockFrameStream ${label}`)
      if (optionEndIssue) throw new Error(optionEndIssue)
    } finally {
      try { optionBlock.destroy() } catch {}
      try { optionStream.destroy() } catch {}
    }
  }
  const loaded = Object.keys(require.cache).filter((key) => /node_modules[\\/]msgpackr(?:[\\/]|$)/.test(key))
  if (loaded.length > 0) throw new Error(`msgpackr was loaded: ${loaded.join(', ')}`)
  process.stdout.write('PASS no msgpackr\n')
}

function testNativeAccelerationStates () {
  for (const [name, disabled] of [['enabled', false], ['disabled', true]]) {
    const env = { ...process.env }
    delete env.MSGPACKR_NATIVE_ACCELERATION_DISABLED
    if (disabled) env.MSGPACKR_NATIVE_ACCELERATION_DISABLED = 'true'
    const result = spawnSync(process.execPath, [__filename, '--native-child'], {
      encoding: 'utf8',
      env,
      timeout: 30000,
    })
    checks++
    if (result.status !== 0) {
      const output = (result.stderr || result.stdout || '').trim().split('\n').slice(0, 3).join(' | ')
      fail(`native-acceleration case=${name}`, output || `child exited ${result.status}`)
    }
  }
}

function nativeChildMain () {
  const Json = require('../lib/jserial')
  const disabled = process.env.MSGPACKR_NATIVE_ACCELERATION_DISABLED === 'true'
  const expectedEnabled = !disabled
  if (Json.isNativeAccelerationEnabled !== expectedEnabled) {
    throw new Error(`isNativeAccelerationEnabled expected ${expectedEnabled}, got ${String(Json.isNativeAccelerationEnabled)}`)
  }
  const serializer = new Json({ options: { copyBuffers: true } })
  const value = {
    text: '한글 native',
    when: new Date(1790000000123),
    big: 1n << 70n,
    set: new Set([1, 'a']),
    binary: Buffer.from([1, 2, 3]),
    typed: new Float64Array([1.5, -0]),
    regex: /ab/gi,
  }
  const frame = serializer.serialize(value)
  if (frame instanceof Error) throw frame
  const got = serializer.deserialize(frame)
  if (got instanceof Error) throw got
  const issue = compareValues(got, value)
  if (issue) throw new Error(issue)
  if (Json.isNativeAccelerationEnabled !== expectedEnabled) {
    throw new Error(`isNativeAccelerationEnabled changed to ${String(Json.isNativeAccelerationEnabled)} after roundtrip`)
  }
  process.stdout.write(`PASS native child ${disabled ? 'disabled' : 'enabled'}\n`)
}

function testNoCodegenChild () {
  const result = spawnSync(process.execPath, ['--disallow-code-generation-from-strings', __filename, '--codegen-child'], {
    encoding: 'utf8',
    env: { ...process.env, JSERIAL_OLD: process.env.JSERIAL_OLD || '' },
    timeout: 30000,
  })
  checks++
  if (result.status !== 0) {
    const output = (result.stderr || result.stdout || '').trim().split('\n').slice(0, 3).join(' | ')
    fail('codegen-child', output || `child exited ${result.status}`)
  }
}

async function codegenChildMain () {
  const Json = require('../lib/jserial')
  registerSimpleExtension(Json)
  const serializer = new Json({ options: { copyBuffers: true } })
  const values = [
    { text: '한글', date: new Date(1790000000123), big: 1n << 80n, set: new Set([1, 'a']) },
    { buffer: Buffer.from([1, 2, 3]), u8: Uint8Array.from([4, 5]), typed: new Float64Array([1.5, -0]) },
    { regex: /ab/gi, error: new TypeError('boom', { cause: new Error('cause') }) },
    { ext: new SimpleExt(9), undef: undefined, fn: undefined },
  ]
  for (const value of values) {
    const frame = serializer.serialize(value)
    if (frame instanceof Error) throw frame
    const got = serializer.deserialize(frame)
    if (got instanceof Error) throw got
    const expected = value.error instanceof Error
      ? { ...value, error: expectedDecodedError(TypeError, 'boom', 'cause') }
      : value
    const issue = compareValues(got, expected)
    if (issue) throw new Error(issue)
  }
  const namespace = nextNamespace('codegen')
  try {
    const dict = new Json({ namespace, options: { copyBuffers: true } })
    const value = { profile: { id: 1, nested: { a: '한글' } } }
    const frame = dict.serializeWithDictionary(value)
    if (frame instanceof Error) throw frame
    const got = dict.deserializeWithDictionary(frame)
    if (got instanceof Error) throw got
    const issue = compareValues(got, value)
    if (issue) throw new Error(issue)
  } finally {
    cleanupNamespace(namespace)
  }
  process.stdout.write('PASS codegen child\n')
}

class ThrowingReadExt {
  constructor (value) {
    this.value = value
  }
}

function registerThrowingReadExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: ThrowingReadExt,
    type: 41,
    write (value) {
      return value.value
    },
    read (value) {
      if (value === 13) throw new Error('read extension boom')
      return new ThrowingReadExt(value)
    },
  })
}

async function settleWithTimeout (promise, ms, context) {
  let timer
  let timedOut = false
  try {
    const value = await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error(`${context} timed out after ${ms}ms`))
        }, ms)
      }),
    ])
    return { state: 'fulfilled', value }
  } catch (error) {
    return { state: timedOut ? 'timeout' : 'rejected', error }
  } finally {
    clearTimeout(timer)
  }
}

async function expectStreamValues (reader, expected, context) {
  for (let i = 0; i < expected.length; i++) {
    let got
    try {
      got = await withTimeout(reader.read(), 5000, `${context} read[${i}]`)
    } catch (err) {
      fail(`${context} read[${i}]`, `${err.name}: ${err.message}`)
      return false
    }
    checks++
    const issue = compareValues(got, expected[i])
    if (issue) {
      fail(`${context} value[${i}]`, issue)
      return false
    }
  }
  return true
}

function makeChunkSink () {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  return { sink, chunks }
}

async function readBlockWire (Lib, wire, expected, context) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  receive.on('error', (err) => errors.push(err))
  const reader = Lib.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    receive.write(wire)
    const readOk = await expectStreamValues(reader, expected, context)
    if (readOk) {
      const endIssue = await expectStreamEnd(reader, receive, () => errors[0], context)
      if (endIssue) fail(`${context} eof`, endIssue)
    }
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function runWriteVRejection (Lib, makeBad, context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    const outcome = await settleWithTimeout(
      stream.writeV([{ a: 1 }, makeBad(), { a: 2 }]),
      5000,
      `${context} writeV`
    )
    checks++
    if (outcome.state !== 'rejected') {
      fail(`${context} writeV`, outcome.state === 'timeout' ? outcome.error.message : 'expected writeV to reject, but it resolved')
      return
    }
    if (!(outcome.error instanceof Error)) {
      fail(`${context} writeV`, `rejection was not an Error: ${valueText(outcome.error)}`)
      return
    }
    try {
      await withTimeout(stream.write({ a: 3 }), 5000, `${context} write`)
      await withTimeout(stream.flush(), 5000, `${context} flush`)
    } catch (err) {
      fail(`${context} write`, `${err.name}: ${err.message}`)
      return
    }
    const readOk = await expectStreamValues(stream, [{ a: 1 }, { a: 3 }], context)
    if (readOk) {
      const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
      if (endIssue) fail(`${context} eof`, endIssue)
    }
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function runReadExtensionError (Lib, context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    try {
      for (const value of [{ a: 1 }, { a: 2 }, new ThrowingReadExt(13), { a: 4 }]) {
        await withTimeout(stream.write(value), 5000, `${context} write`)
      }
      await withTimeout(stream.flush(), 5000, `${context} flush 1`)
      await withTimeout(stream.write({ a: 5 }), 5000, `${context} write 5`)
      await withTimeout(stream.flush(), 5000, `${context} flush 2`)
    } catch (err) {
      fail(`${context} feed`, `${err.name}: ${err.message}`)
      return
    }
    const readOk = await expectStreamValues(stream, [{ a: 1 }, { a: 2 }, { a: 5 }], context)
    if (readOk) {
      // The single read extension error is expected and counted below.
      const endIssue = await expectStreamEnd(stream, transport, null, context)
      if (endIssue) fail(`${context} eof`, endIssue)
    }
    checks++
    if (errors.length !== 1) {
      fail(`${context} errors`, `expected exactly one error event, got ${errors.length}${errors.length > 0 ? ` (${valueText(errors[0])})` : ''}`)
    } else if (!(errors[0] instanceof Error)) {
      fail(`${context} errors`, `error event value was ${valueText(errors[0])}`)
    }
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function runCopyBuffersRetained (Lib, context) {
  const transport1 = new PassThrough({ highWaterMark: 1 << 20 })
  transport1.on('error', (err) => fail(`${context} first`, `${err.name}: ${err.message}`))
  const stream1 = Lib.createBlockFrameStream(transport1, {
    blockSize: 1 << 20,
    flushInterval: 0,
    packrOptions: { copyBuffers: false },
  })
  let kept = null
  let firstRead = false
  try {
    try {
      await withTimeout(stream1.write({ b: Buffer.from([1, 2, 3, 4]) }), 5000, `${context} write 1`)
      await withTimeout(stream1.flush(), 5000, `${context} flush 1`)
      kept = await withTimeout(stream1.read(), 5000, `${context} read 1`)
      firstRead = true
    } catch (err) {
      fail(`${context} first`, `${err.name}: ${err.message}`)
    }
    if (firstRead) {
      checks++
      const issue = compareValues(kept, { b: Buffer.from([1, 2, 3, 4]) })
      if (issue) {
        fail(`${context} first`, issue)
      }
    }
  } finally {
    try { stream1.destroy() } catch {}
    try { transport1.destroy() } catch {}
  }
  const transport2 = new PassThrough({ highWaterMark: 1 << 20 })
  transport2.on('error', (err) => fail(`${context} second`, `${err.name}: ${err.message}`))
  const stream2 = Lib.createBlockFrameStream(transport2, {
    blockSize: 1 << 20,
    flushInterval: 0,
    packrOptions: { copyBuffers: false },
  })
  try {
    try {
      await withTimeout(stream2.write({ b: Buffer.from([9, 9, 9, 9]) }), 5000, `${context} write 2`)
      await withTimeout(stream2.flush(), 5000, `${context} flush 2`)
      const second = await withTimeout(stream2.read(), 5000, `${context} read 2`)
      checks++
      const issue = compareValues(second, { b: Buffer.from([9, 9, 9, 9]) })
      if (issue) fail(`${context} second`, issue)
    } catch (err) {
      fail(`${context} second`, `${err.name}: ${err.message}`)
    }
  } finally {
    try { stream2.destroy() } catch {}
    try { transport2.destroy() } catch {}
  }
  if (kept) {
    checks++
    const issue = compareValues(kept, { b: Buffer.from([1, 2, 3, 4]) })
    if (issue) fail(`${context} retained`, issue)
  }
}

async function runWriteSnapshot (Lib, context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    const value = { a: 1, nested: { x: 1 }, list: [1], bin: Buffer.from([1, 2, 3]) }
    try {
      await withTimeout(stream.write(value), 5000, `${context} write 1`)
      value.a = 99
      value.nested.x = 99
      value.list.push(2)
      value.bin[0] = 9
      await withTimeout(stream.write(value), 5000, `${context} write 2`)
      await withTimeout(stream.flush(), 5000, `${context} flush`)
    } catch (err) {
      fail(`${context} write`, `${err.name}: ${err.message}`)
      return
    }
    const expected = [
      { a: 1, nested: { x: 1 }, list: [1], bin: Buffer.from([1, 2, 3]) },
      { a: 99, nested: { x: 99 }, list: [1, 2], bin: Buffer.from([9, 2, 3]) },
    ]
    const readOk = await expectStreamValues(stream, expected, context)
    if (readOk) {
      const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
      if (endIssue) fail(`${context} eof`, endIssue)
    }
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function runWriteFailure (Lib, context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    try {
      await withTimeout(stream.write({ a: 1 }), 5000, `${context} write 1`)
    } catch (err) {
      fail(`${context} write 1`, `${err.name}: ${err.message}`)
      return
    }
    const outcome = await settleWithTimeout(
      stream.write({ a: Symbol('write failure') }),
      5000,
      `${context} failing write`
    )
    checks++
    if (outcome.state !== 'rejected') {
      fail(`${context} failing write`, outcome.state === 'timeout' ? outcome.error.message : 'expected write to reject, but it resolved')
      return
    }
    if (!(outcome.error instanceof Error)) {
      fail(`${context} failing write`, `rejection was not an Error: ${valueText(outcome.error)}`)
    }
    try {
      await withTimeout(stream.write({ a: 2 }), 5000, `${context} write 2`)
      await withTimeout(stream.flush(), 5000, `${context} flush`)
    } catch (err) {
      fail(`${context} write 2`, `${err.name}: ${err.message}`)
      return
    }
    const readOk = await expectStreamValues(stream, [{ a: 1 }, { a: 2 }], context)
    if (readOk) {
      const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
      if (endIssue) fail(`${context} eof`, endIssue)
    }
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function runBlockSizeFlush (Lib, context) {
  const { sink, chunks } = makeChunkSink()
  const writer = Lib.createBlockFrameStream(sink, { blockSize: 1000, flushInterval: 0 })
  const values = []
  let ok = true
  let flushed = false
  try {
    for (let i = 0; i < 64; i++) {
      const value = { i, pad: 'x'.repeat(90) }
      values.push(value)
      try {
        await withTimeout(writer.write(value), 5000, `${context} write[${i}]`)
      } catch (err) {
        fail(`${context} write[${i}]`, `${err.name}: ${err.message}`)
        ok = false
        break
      }
      if (i === 0) {
        checks++
        if (chunks.length !== 0) {
          fail(`${context} preflush`, `flushed ${chunks.length} block(s) before blockSize was reached`)
          ok = false
          break
        }
      }
      if (chunks.length > 0) {
        flushed = true
        break
      }
    }
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
  if (!ok) return
  checks++
  if (!flushed) {
    fail(`${context} flush`, 'write() did not flush after reaching blockSize')
    return
  }
  await readBlockWire(Lib, Buffer.concat(chunks), values, `${context} read`)
}

async function runTimerFlush (Lib, context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  let dataEvents = 0
  transport.on('data', () => { dataEvents++ })
  const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 10 })
  try {
    try {
      await withTimeout(stream.write({ timer: true }), 5000, `${context} write`)
    } catch (err) {
      fail(`${context} write`, `${err.name}: ${err.message}`)
      return
    }
    checks++
    if (dataEvents !== 0) {
      fail(`${context} preflush`, 'write() flushed before the flush timer')
      return
    }
    let got
    try {
      got = await withTimeout(stream.read(), 5000, `${context} read`)
    } catch (err) {
      fail(`${context} read`, `${err.name}: ${err.message}`)
      return
    }
    checks++
    const issue = compareValues(got, { timer: true })
    if (issue) {
      fail(`${context} value`, issue)
      return
    }
    const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
    if (endIssue) fail(`${context} eof`, endIssue)
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function testBlockFrameStreamEdgeCases (Old, Candidate) {
  registerThrowingReadExtension(Old)
  registerThrowingReadExtension(Candidate)
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const base = `feature=blockFrameStream version=${label}`
    await runWriteVRejection(Lib, () => ({ f: Symbol('writeV-symbol') }), `${base} case=writeV-symbol`)
    await runWriteVRejection(Lib, () => ({ get f () { throw new Error('writeV-getter') } }), `${base} case=writeV-getter`)
    await runReadExtensionError(Lib, `${base} case=read-extension`)
    await runCopyBuffersRetained(Lib, `${base} case=copyBuffers-retained`)
    await runWriteSnapshot(Lib, `${base} case=write-snapshot`)
    await runWriteFailure(Lib, `${base} case=write-failure`)
    await runBlockSizeFlush(Lib, `${base} case=blockSize-flush`)
    await runTimerFlush(Lib, `${base} case=timer-flush`)
  }
}

async function checkRecoveredBlockWire (Old, Candidate, chunks, expected, context) {
  const wire = Buffer.concat(chunks)
  await readBlockWire(Candidate, wire, expected, `${context} candidate read`)
  await readBlockWire(Old, wire, expected, `${context} old read`)
}

function installCoreMethod (proto, name, replacement) {
  const saved = proto[name]
  proto[name] = replacement
  return () => {
    proto[name] = saved
  }
}

async function runRecoveredCommit (Old, Candidate, context, mode) {
  const { sink, chunks } = makeChunkSink()
  const trap = mode === 'trap'
    ? installExportTrap(Core, 'js_seq_pack_many', `${context} commit trap`)
    : null
  const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
  const proto = Core.CoreInstance.prototype
  try {
    await withTimeout(writer.write({ old: 0 }), 5000, `${context} write old`)
    await withTimeout(writer.flush(), 5000, `${context} flush old`)
    await withTimeout(writer.write({ drop: 1 }), 5000, `${context} write drop`)
    let restore = null
    if (trap) {
      trap.arm()
    } else {
      restore = installCoreMethod(proto, 'seqCommitPending', () => ({ status: 1, blockLen: 0 }))
    }
    let outcome
    try {
      outcome = await settleWithTimeout(writer.flush(), 5000, `${context} failed flush`)
    } finally {
      if (restore) restore()
    }
    checks++
    if (mode === 'trap') {
      check(`${context} rejected`,
        outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
          outcome.error.message.includes('commit trap'),
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
      check(`${context} trap fired`, trap.fired, 'js_seq_pack_many did not run')
    } else {
      check(`${context} rejected`,
        outcome.state === 'rejected' && outcome.error instanceof Error &&
          outcome.error.message === 'Serialization failed',
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
    }
    await withTimeout(writer.write({ keep: 2 }), 5000, `${context} write keep`)
    await withTimeout(writer.flush(), 5000, `${context} flush keep`)
    if (trap) {
      check(`${context} dead core unused`, trap.reuses === 0 && trap.releasedDead === 0,
        `reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    }
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ old: 0 }, { keep: 2 }], context)
  } catch (err) {
    fail(context, err)
  } finally {
    if (trap) trap.restore()
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function runRecoveredFlush (Old, Candidate, context, mode) {
  const { sink, chunks } = makeChunkSink()
  const trap = mode === 'trap'
    ? installExportTrap(Core, 'js_seq_flush', `${context} flush trap`)
    : null
  const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
  const proto = Core.CoreInstance.prototype
  try {
    await withTimeout(writer.write({ old: 0 }), 5000, `${context} write old`)
    await withTimeout(writer.flush(), 5000, `${context} flush old`)
    await withTimeout(writer.write({ drop: 1 }), 5000, `${context} write drop`)
    let restore = null
    if (trap) {
      trap.arm()
    } else {
      restore = installCoreMethod(proto, 'seqFlush', () => 1)
    }
    let outcome
    try {
      outcome = await settleWithTimeout(writer.flush(), 5000, `${context} failed flush`)
    } finally {
      if (restore) restore()
    }
    checks++
    if (mode === 'trap') {
      check(`${context} rejected`,
        outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
          outcome.error.message.includes('flush trap'),
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
      check(`${context} trap fired`, trap.fired, 'js_seq_flush did not run')
    } else {
      check(`${context} rejected`,
        outcome.state === 'rejected' && outcome.error instanceof Error &&
          outcome.error.message === 'LZ4 raw compression failed',
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
    }
    await withTimeout(writer.write({ keep: 2 }), 5000, `${context} write keep`)
    await withTimeout(writer.flush(), 5000, `${context} flush keep`)
    if (trap) {
      check(`${context} dead core unused`, trap.reuses === 0 && trap.releasedDead === 0,
        `reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    }
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ old: 0 }, { keep: 2 }], context)
  } catch (err) {
    fail(context, err)
  } finally {
    if (trap) trap.restore()
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function runRecoveredTimer (Old, Candidate, context, consumeMethod) {
  const { sink, chunks } = makeChunkSink()
  const trap = installExportTrap(Core, 'js_seq_flush', `${context} timer trap`)
  const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 10 })
  try {
    trap.arm()
    await withTimeout(writer.write({ drop: 1 }), 5000, `${context} write drop`)
    await withTimeout(trap.whenFired(), 5000, `${context} timer`)
    await new Promise((resolve) => setImmediate(resolve))
    checks++
    check(`${context} dropped block`, chunks.length === 0, `got ${chunks.length} chunk(s)`)
    let outcome
    if (consumeMethod === 'write') {
      outcome = await settleWithTimeout(writer.write({ ignored: 1 }), 5000, `${context} consume write`)
    } else if (consumeMethod === 'writeV') {
      outcome = await settleWithTimeout(writer.writeV([{ ignored: 1 }]), 5000, `${context} consume writeV`)
    } else {
      outcome = await settleWithTimeout(writer.flush(), 5000, `${context} consume flush`)
    }
    checks++
    check(`${context} reported once`,
      outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
        outcome.error.message.includes('timer trap'),
      outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
    await withTimeout(writer.write({ keep: 2 }), 5000, `${context} write keep`)
    await withTimeout(writer.flush(), 5000, `${context} flush keep`)
    check(`${context} dead core unused`, trap.fired && trap.reuses === 0 && trap.releasedDead === 0,
      `fired=${trap.fired} reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ keep: 2 }], context)
  } catch (err) {
    fail(context, err)
  } finally {
    trap.restore()
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function runRecoveredNestedSpare (Old, Candidate, context) {
  const { sink, chunks } = makeChunkSink()
  const trap = installExportTrap(Core, 'js_seq_pack_many', `${context} spare trap`)
  let writer = null
  try {
    writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
    let nested = null
    trap.arm()
    await withTimeout(writer.write({
      get x () {
        nested = writer.write('inner')
        nested.catch(() => {})
        return 5
      },
    }), 5000, `${context} outer write`)
    const nestedOutcome = await settleWithTimeout(nested, 5000, `${context} nested`)
    checks++
    check(`${context} nested rejected`,
      nestedOutcome.state === 'rejected' && nestedOutcome.error instanceof WebAssembly.RuntimeError &&
        nestedOutcome.error.message.includes('spare trap'),
      nestedOutcome.state === 'rejected' ? valueText(nestedOutcome.error) : `state=${nestedOutcome.state}`)
    check(`${context} spare dropped`, trap.fired && trap.reuses === 0 && trap.releasedDead === 0,
      `fired=${trap.fired} reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    await withTimeout(writer.write({ after: 1 }), 5000, `${context} write after`)
    await withTimeout(writer.flush(), 5000, `${context} flush after`)
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ x: 5 }, { after: 1 }], context)
  } catch (err) {
    fail(context, err)
  } finally {
    trap.restore()
    try { if (writer) writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function runRecoveredNestedCommit (Old, Candidate, context) {
  const { sink, chunks } = makeChunkSink()
  const trap = installExportTrap(Core, 'js_seq_pack_many', `${context} nested commit trap`)
  let writer = null
  try {
    writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
    await withTimeout(writer.write({ old: 0 }), 5000, `${context} write old`)
    await withTimeout(writer.flush(), 5000, `${context} flush old`)
    let nested = null
    let nested2 = null
    const outcome = await settleWithTimeout(writer.write({
      get x () {
        nested = writer.write({ inner: 1 })
        nested.catch(() => {})
        nested2 = writer.write({ inner: 2 })
        nested2.catch(() => {})
        trap.arm()
        return 2
      },
    }), 5000, `${context} outer write`)
    const nestedOutcome = await settleWithTimeout(nested, 5000, `${context} nested write`)
    const nested2Outcome = await settleWithTimeout(nested2, 5000, `${context} second nested write`)
    checks++
    check(`${context} outer rejected`,
      outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
        outcome.error.message.includes('nested commit trap'),
      outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
    check(`${context} nested rejected`,
      nestedOutcome.state === 'rejected' && nestedOutcome.error instanceof WebAssembly.RuntimeError &&
        nestedOutcome.error.message.includes('nested commit trap'),
      nestedOutcome.state === 'rejected' ? valueText(nestedOutcome.error) : `state=${nestedOutcome.state}`)
    check(`${context} second nested rejected`,
      nested2Outcome.state === 'rejected' && nested2Outcome.error instanceof WebAssembly.RuntimeError &&
        nested2Outcome.error.message.includes('nested commit trap'),
      nested2Outcome.state === 'rejected' ? valueText(nested2Outcome.error) : `state=${nested2Outcome.state}`)
    await withTimeout(writer.write({ keep: 5 }), 5000, `${context} write keep`)
    await withTimeout(writer.flush(), 5000, `${context} flush keep`)
    check(`${context} dead core unused`, trap.fired && trap.reuses === 0 && trap.releasedDead === 0,
      `fired=${trap.fired} reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ old: 0 }, { keep: 5 }], context)
  } catch (err) {
    fail(`${context} recovery`, err)
  } finally {
    trap.restore()
    try { if (writer) writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function runRecoveredNestedFlush (Old, Candidate, context) {
  const { sink, chunks } = makeChunkSink()
  const trap = installExportTrap(Core, 'js_seq_flush', `${context} nested flush trap`)
  let writer = null
  try {
    writer = Candidate.createBlockFrameStream(sink, { blockSize: 1000, flushInterval: 0 })
    await withTimeout(writer.write({ old: 0 }), 5000, `${context} write old`)
    await withTimeout(writer.flush(), 5000, `${context} flush old`)
    let nested = null
    let nested2 = null
    const outcome = await settleWithTimeout(writer.write({
      get x () {
        nested = writer.write({ inner: 'x'.repeat(2000) })
        nested.catch(() => {})
        nested2 = writer.write({ inner: 'small' })
        nested2.catch(() => {})
        trap.arm()
        return 1
      },
    }), 5000, `${context} outer write`)
    const nestedOutcome = await settleWithTimeout(nested, 5000, `${context} nested write`)
    const nested2Outcome = await settleWithTimeout(nested2, 5000, `${context} second nested write`)
    checks++
    check(`${context} outer rejected`,
      outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
        outcome.error.message.includes('nested flush trap'),
      outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
    check(`${context} nested rejected`,
      nestedOutcome.state === 'rejected' && nestedOutcome.error instanceof WebAssembly.RuntimeError &&
        nestedOutcome.error.message.includes('nested flush trap'),
      nestedOutcome.state === 'rejected' ? valueText(nestedOutcome.error) : `state=${nestedOutcome.state}`)
    check(`${context} second nested rejected`,
      nested2Outcome.state === 'rejected' && nested2Outcome.error instanceof WebAssembly.RuntimeError &&
        nested2Outcome.error.message.includes('nested flush trap'),
      nested2Outcome.state === 'rejected' ? valueText(nested2Outcome.error) : `state=${nested2Outcome.state}`)
    await withTimeout(writer.write({ keep: 5 }), 5000, `${context} write keep`)
    await withTimeout(writer.flush(), 5000, `${context} flush keep`)
    check(`${context} dead core unused`, trap.fired && trap.reuses === 0 && trap.releasedDead === 0,
      `fired=${trap.fired} reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ old: 0 }, { keep: 5 }], context)
  } catch (err) {
    fail(`${context} recovery`, err)
  } finally {
    trap.restore()
    try { if (writer) writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function runRecoveredPrefixPackTrap (Old, Candidate, context) {
  const { sink, chunks } = makeChunkSink()
  const trap = installExportTrap(Core, 'js_seq_pack_many', `${context} prefix trap`)
  let writer = null
  try {
    writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
    trap.arm()
    const outcome = await settleWithTimeout(
      writer.writeV([{ keep: 1 }, { get bad () { throw new Error('prefix inner') } }]),
      5000,
      `${context} prefix writeV`
    )
    checks++
    check(`${context} rejected`,
      outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
        outcome.error.message.includes('prefix trap'),
      outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
    check(`${context} trap fired`, trap.fired, 'js_seq_pack_many did not run')
    await withTimeout(writer.write({ after: 2 }), 5000, `${context} write after`)
    await withTimeout(writer.flush(), 5000, `${context} flush after`)
    check(`${context} dead core unused`, trap.reuses === 0 && trap.releasedDead === 0,
      `reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ after: 2 }], context)
  } catch (err) {
    fail(`${context} recovery`, err)
  } finally {
    trap.restore()
    try { if (writer) writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function runForeignRuntimeError (Old, Candidate, context) {
  for (const mode of ['write', 'writeV', 'nested-write', 'nested-writeV']) {
    const { sink, chunks } = makeChunkSink()
    const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
    const label = `${context} ${mode}`
    try {
      await withTimeout(writer.write({ v: 1 }), 5000, `${label} initial write`)
      const bad = { get x () { throw new WebAssembly.RuntimeError('from the app') } }
      let outcome
      if (mode === 'write') {
        outcome = await settleWithTimeout(writer.write(bad), 5000, `${label} write`)
      } else if (mode === 'writeV') {
        outcome = await settleWithTimeout(writer.writeV([{ v: 3 }, bad]), 5000, `${label} writeV`)
      } else {
        let inner = null
        const outer = await settleWithTimeout(writer.write({
          get a () {
            inner = mode === 'nested-write'
              ? writer.write(bad)
              : writer.writeV([{ v: 3 }, bad])
            inner.catch(() => {})
            return 1
          },
        }), 5000, `${label} outer`)
        checks++
        check(`${label} outer fulfilled`, outer.state === 'fulfilled',
          outer.state === 'fulfilled' ? 'ok' : valueText(outer.error))
        outcome = await settleWithTimeout(inner, 5000, `${label} inner`)
      }
      checks++
      check(`${label} rejected`,
        outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
          outcome.error.message === 'from the app',
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
      await withTimeout(writer.write({ v: 4 }), 5000, `${label} write after`)
      await withTimeout(writer.flush(), 5000, `${label} flush after`)
      const expected = mode === 'write'
        ? [{ v: 1 }, { v: 4 }]
        : mode === 'writeV'
          ? [{ v: 1 }, { v: 3 }, { v: 4 }]
          : mode === 'nested-write'
            ? [{ v: 1 }, { a: 1 }, { v: 4 }]
            : [{ v: 1 }, { a: 1 }, { v: 3 }, { v: 4 }]
      await checkRecoveredBlockWire(Old, Candidate, chunks, expected, label)
    } catch (err) {
      fail(label, err)
    } finally {
      try { writer.destroy() } catch {}
      try { sink.destroy() } catch {}
    }
  }
}

async function runRecoveredWriteV (Old, Candidate, context, mode) {
  const { sink, chunks } = makeChunkSink()
  const trap = mode === 'trap'
    ? installExportTrap(Core, 'js_seq_pack_many', `${context} writeV trap`)
    : null
  const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
  const proto = Core.CoreInstance.prototype
  try {
    let restore = null
    if (trap) {
      trap.arm()
    } else {
      restore = installCoreMethod(proto, 'encodeValues', function () {
        this.reset()
        return { status: 1, over: false }
      })
    }
    let outcome
    try {
      outcome = await settleWithTimeout(writer.writeV([{ drop: 1 }]), 5000, `${context} writeV`)
    } finally {
      if (restore) restore()
    }
    checks++
    if (mode === 'trap') {
      check(`${context} rejected`,
        outcome.state === 'rejected' && outcome.error instanceof WebAssembly.RuntimeError &&
          outcome.error.message.includes('writeV trap'),
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
      check(`${context} trap fired`, trap.fired, 'js_seq_pack_many did not run')
    } else {
      check(`${context} rejected`,
        outcome.state === 'rejected' && outcome.error instanceof Error &&
          outcome.error.message === 'Serialization failed',
        outcome.state === 'rejected' ? valueText(outcome.error) : `state=${outcome.state}`)
    }
    await withTimeout(writer.write({ keep: 2 }), 5000, `${context} write keep`)
    await withTimeout(writer.flush(), 5000, `${context} flush keep`)
    if (trap) {
      check(`${context} dead core unused`, trap.reuses === 0 && trap.releasedDead === 0,
        `reuses=${trap.reuses} releasedDead=${trap.releasedDead}`)
    }
    await checkRecoveredBlockWire(Old, Candidate, chunks, [{ keep: 2 }], context)
  } catch (err) {
    fail(`${context} recovery`, err)
  } finally {
    if (trap) trap.restore()
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function testSendFailureRecovery (Old, Candidate) {
  const base = 'feature=sendFailureRecovery'
  await runRecoveredCommit(Old, Candidate, `${base} case=commit-trap`, 'trap')
  await runRecoveredCommit(Old, Candidate, `${base} case=commit-status`, 'status')
  await runRecoveredFlush(Old, Candidate, `${base} case=flush-trap`, 'trap')
  await runRecoveredFlush(Old, Candidate, `${base} case=flush-status`, 'status')
  for (const method of ['write', 'writeV', 'flush']) {
    await runRecoveredTimer(Old, Candidate, `${base} case=timer-${method}`, method)
  }
  await runRecoveredNestedSpare(Old, Candidate, `${base} case=nested-spare`)
  await runRecoveredNestedCommit(Old, Candidate, `${base} case=nested-commit`)
  await runRecoveredNestedFlush(Old, Candidate, `${base} case=nested-flush`)
  await runRecoveredWriteV(Old, Candidate, `${base} case=writeV-trap`, 'trap')
  await runRecoveredWriteV(Old, Candidate, `${base} case=writeV-status`, 'status')
  await runRecoveredPrefixPackTrap(Old, Candidate, `${base} case=prefix-pack-trap`)
  await runForeignRuntimeError(Old, Candidate, `${base} case=foreign-runtime`)
}

const REJECTED_WRITE_VALUES = {
  getter: () => ({ get g () { throw new Error('write getter boom') } }),
  symbol: () => ({ f: Symbol('write symbol') }),
  fastPrefix: () => ({
    list: [true, false, null, undefined, new Date(1), { get g () { throw new Error('write fast list boom') } }, 1],
  }),
  longPrefix: () => ({
    list: ['x'.repeat(300), '가'.repeat(300), { get g () { throw new Error('write long prefix boom') } }, 'y'.repeat(300)],
  }),
  setPrefix: () => ({
    set: new Set([1, 2, 3, true, null, undefined, { get g () { throw new Error('write set prefix boom') } }, 4]),
  }),
  binPrefix: () => ({
    list: [
      Buffer.alloc(5000, 0x11),
      Buffer.alloc(4096, 0x22),
      { get g () { throw new Error('write binary prefix boom') } },
      Buffer.alloc(4097, 0x33),
    ],
  }),
}

const RANDOM_MIX_SEED = 123456789
const RANDOM_MIX_SCRIPTS = 64

function makeSeededRandom (seed) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function outcomeDetail (outcome) {
  return outcome.error instanceof Error
    ? `${outcome.error.name}: ${outcome.error.message}`
    : valueText(outcome.error)
}

async function expectFulfilled (operation, context, step) {
  const outcome = await settleWithTimeout(Promise.resolve().then(operation), 5000, `${context} ${step}`)
  checks++
  if (outcome.state !== 'fulfilled') {
    fail(`${context} ${step}`, `${outcome.state} ${outcomeDetail(outcome)}`)
    return false
  }
  return true
}

async function expectRejectedWrite (operation, context, step) {
  const outcome = await settleWithTimeout(Promise.resolve().then(operation), 5000, `${context} ${step}`)
  checks++
  if (outcome.state !== 'rejected') {
    fail(`${context} ${step}`, outcome.state === 'timeout' ? outcome.error.message : 'expected write to reject, but it resolved')
    return false
  }
  if (!(outcome.error instanceof Error)) {
    fail(`${context} ${step}`, `rejection was not an Error: ${valueText(outcome.error)}`)
  }
  return true
}

async function runRejectedWritePlacement (Lib, placement, kind, context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    const accepted = []
    if (placement === 'after-flush') {
      if (!(await expectFulfilled(() => stream.write({ i: 0, phase: 'setup' }), context, 'setup-write'))) return
      if (!(await expectFulfilled(() => stream.flush(), context, 'setup-flush'))) return
      accepted.push({ i: 0, phase: 'setup' })
    } else if (placement === 'after-writeV') {
      const setup = [{ i: 0, phase: 'setup' }, { i: 1, phase: 'setup' }]
      if (!(await expectFulfilled(() => stream.writeV(setup), context, 'setup-writeV'))) return
      accepted.push(...setup)
    }
    if (!(await expectRejectedWrite(() => stream.write(REJECTED_WRITE_VALUES[kind]()), context, 'rejected-write'))) return
    const viaV = [{ i: 10, phase: 'writeV' }, { i: 11, phase: 'writeV' }]
    if (!(await expectFulfilled(() => stream.writeV(viaV), context, 'writeV'))) return
    accepted.push(...viaV)
    const viaWrite = { i: 20, phase: 'write' }
    if (!(await expectFulfilled(() => stream.write(viaWrite), context, 'write'))) return
    accepted.push(viaWrite)
    if (!(await expectFulfilled(() => stream.flush(), context, 'flush'))) return
    const readOk = await expectStreamValues(stream, accepted, context)
    if (readOk) {
      const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
      if (endIssue) fail(`${context} eof`, endIssue)
    }
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

// 0.2.8 itself can mis-encode after rejected writes with complex shapes; compare only with accepted messages.
async function runRandomWriteMix (Old, Candidate, context) {
  const random = makeSeededRandom(RANDOM_MIX_SEED)
  const ri = (n) => Math.floor(random() * n)
  const pick = (list) => list[ri(list.length)]
  let nextId = 0
  const makeGood = () => ({ i: nextId++, tag: pick(['a', 'b', '한글', null]), n: pick([1, -2, 2.5, 42]) })
  const makeBad = () => pick([REJECTED_WRITE_VALUES.getter, REJECTED_WRITE_VALUES.symbol])()
  for (let script = 0; script < RANDOM_MIX_SCRIPTS; script++) {
    const { sink, chunks } = makeChunkSink()
    const writer = Candidate.createBlockFrameStream(sink, {
      blockSize: pick([256, 1024, 65536]),
      flushInterval: 0,
    })
    const accepted = []
    const scriptContext = `${context} script=${script}`
    try {
      const opCount = 5 + ri(8)
      for (let op = 0; op < opCount; op++) {
        const stepContext = `${scriptContext} op=${op}`
        const roll = ri(20)
        if (roll < 8) {
          const value = makeGood()
          if (!(await expectFulfilled(() => writer.write(value), stepContext, 'write'))) return
          accepted.push(value)
        } else if (roll < 11) {
          if (!(await expectRejectedWrite(() => writer.write(makeBad()), stepContext, 'rejected-write'))) return
        } else if (roll < 17) {
          const values = Array.from({ length: ri(3) }, makeGood)
          if (!(await expectFulfilled(() => writer.writeV(values), stepContext, 'writeV'))) return
          accepted.push(...values)
        } else {
          if (!(await expectFulfilled(() => writer.flush(), stepContext, 'flush'))) return
        }
      }
      if (!(await expectFulfilled(() => writer.flush(), scriptContext, 'final-flush'))) return
    } finally {
      try { writer.destroy() } catch {}
      try { sink.destroy() } catch {}
    }
    const wire = Buffer.concat(chunks)
    const failureCount = failures.length
    await readBlockWire(Old, wire, accepted, `${scriptContext} reader=old`)
    if (failures.length > failureCount) return
    await readBlockWire(Candidate, wire, accepted, `${scriptContext} reader=candidate`)
    if (failures.length > failureCount) return
  }
}

async function testBlockFrameStreamRejectedWrite (Old, Candidate) {
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const placement of ['new', 'after-flush', 'after-writeV']) {
      for (const kind of Object.keys(REJECTED_WRITE_VALUES)) {
        const context = `feature=blockFrameStream version=${label} case=rejected-write placement=${placement} bad=${kind}`
        await runRejectedWritePlacement(Lib, placement, kind, context)
      }
    }
  }
  const mixContext = `feature=blockFrameStream version=candidate case=random-mix seed=${RANDOM_MIX_SEED}`
  try {
    await runRandomWriteMix(Old, Candidate, mixContext)
  } catch (err) {
    fail(mixContext, err)
  }
}

const ONE_BYTE_INT_OPTIONS = [
  { name: 'useRecordsFalse', options: { useRecords: false } },
  { name: 'useRecordsFalseMapsAsObjectsFalse', options: { useRecords: false, mapsAsObjects: false } },
  { name: 'useRecordsFalseUseFloat32', options: { useRecords: false, useFloat32: 3 } },
]
const ONE_BYTE_STREAM_TIMEOUT = 2000

function makeOneByteIntegerCases () {
  const values = []
  for (const n of [63, 64, 85, 127, 128]) {
    values.push({ name: `top-${n}`, value: n })
    values.push({ name: `field-${n}`, value: { n } })
    values.push({ name: `array-${n}`, value: [n] })
  }
  values.push({ name: 'array-all', value: [63, 64, 85, 127, 128] })
  values.push({ name: 'field-siblings', value: { a: 1, n: 85, s: 'x' } })
  return values
}

function oneByteExpected (surface, value) {
  if (surface === 'block' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return new Map(Object.entries(value))
  }
  return value
}

function makeOneByteSink () {
  const chunks = []
  const stream = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  return { stream, chunks }
}

function destroyOneByteStream (stream) {
  try { if (stream && typeof stream.destroy === 'function') stream.destroy() } catch {}
}

function testOneByteIntegerDeserialize (Old, Candidate) {
  const cases = makeOneByteIntegerCases()
  const directions = [
    ['old->old', Old, Old],
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
  ]
  for (const optionCase of ONE_BYTE_INT_OPTIONS) {
    for (const [direction, WriterLib, ReaderLib] of directions) {
      let writer = null
      let reader = null
      try {
        writer = new WriterLib({ options: optionCase.options })
        reader = new ReaderLib()
        for (const testCase of cases) {
          const context = `feature=oneByteInteger surface=deserialize option=${optionCase.name} direction=${direction} value=${testCase.name}`
          let frame
          try {
            frame = writer.serialize(testCase.value)
          } catch (err) {
            checks++
            fail(context, `serialize threw ${err.name}: ${err.message}`)
            continue
          }
          if (frame instanceof Error || !(frame instanceof Uint8Array)) {
            checks++
            fail(context, `serialize failed: ${valueText(frame)}`)
            continue
          }
          let got
          try {
            got = reader.deserialize(frame)
          } catch (err) {
            checks++
            fail(context, `deserialize threw ${err.name}: ${err.message}`)
            continue
          }
          if (got instanceof Error) {
            checks++
            fail(context, `deserialize returned ${got.name}: ${got.message}`)
            continue
          }
          checks++
          const issue = compareValues(got, oneByteExpected('deserialize', testCase.value))
          if (issue) fail(context, issue)
        }
      } finally {
        destroyOneByteStream(writer)
        destroyOneByteStream(reader)
      }
    }
  }
}

async function runOneByteFrameStreamDirection (WriterLib, ReaderLib, optionCase, cases, direction) {
  const contextBase = `feature=oneByteInteger surface=FrameStream option=${optionCase.name} direction=${direction}`
  const sink = makeOneByteSink()
  let writerSerializer = null
  let writerStream = null
  try {
    writerSerializer = new WriterLib({ options: optionCase.options })
    writerStream = WriterLib.createFrameStream(writerSerializer, sink.stream)
    for (const testCase of cases) {
      const context = `${contextBase} value=${testCase.name}`
      try {
        await withTimeout(writerStream.write(testCase.value), ONE_BYTE_STREAM_TIMEOUT, `${context} write`)
      } catch (err) {
        checks++
        fail(`${context} write`, `${err.name}: ${err.message}`)
        return
      }
    }
  } catch (err) {
    checks++
    fail(contextBase, `${err.name}: ${err.message}`)
    return
  } finally {
    destroyOneByteStream(writerStream)
    destroyOneByteStream(sink.stream)
    destroyOneByteStream(writerSerializer)
  }
  const wire = Buffer.concat(sink.chunks)
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  let sourceError = null
  receive.on('error', (err) => { if (!sourceError) sourceError = err })
  let readerSerializer = null
  let readerStream = null
  try {
    readerSerializer = new ReaderLib()
    readerStream = ReaderLib.createFrameStream(readerSerializer, receive)
    for (let offset = 0; offset < wire.length; offset += 37) {
      receive.write(wire.subarray(offset, Math.min(offset + 37, wire.length)))
    }
    if (sourceError) {
      checks++
      fail(`${contextBase} feed`, `${sourceError.name}: ${sourceError.message}`)
      return
    }
    for (const testCase of cases) {
      const context = `${contextBase} value=${testCase.name}`
      let got
      try {
        got = await withTimeout(readerStream.read(), ONE_BYTE_STREAM_TIMEOUT, `${context} read`)
      } catch (err) {
        checks++
        fail(`${context} read`, `${err.name}: ${err.message}${sourceError ? `; stream error ${sourceError.message}` : ''}`)
        return
      }
      if (sourceError) {
        checks++
        fail(`${context} read`, `stream error: ${sourceError.name}: ${sourceError.message}`)
        return
      }
      checks++
      const issue = compareValues(got, oneByteExpected('FrameStream', testCase.value))
      if (issue) {
        fail(context, issue)
        return
      }
    }
    const endIssue = await expectStreamEnd(readerStream, receive, () => sourceError, `${contextBase} eof`)
    checks++
    if (endIssue) fail(`${contextBase} eof`, endIssue)
  } catch (err) {
    checks++
    fail(contextBase, `${err.name}: ${err.message}`)
  } finally {
    destroyOneByteStream(readerStream)
    destroyOneByteStream(receive)
    destroyOneByteStream(readerSerializer)
  }
}

async function testOneByteIntegerFrameStreams (Old, Candidate) {
  const cases = makeOneByteIntegerCases()
  for (const optionCase of ONE_BYTE_INT_OPTIONS) {
    for (const [direction, WriterLib, ReaderLib] of [
      ['old->old', Old, Old],
      ['old->new', Old, Candidate],
      ['new->old', Candidate, Old],
      ['new->new', Candidate, Candidate],
    ]) {
      await runOneByteFrameStreamDirection(WriterLib, ReaderLib, optionCase, cases, direction)
    }
  }
}

async function runOneByteBlockStreamDirection (WriterLib, ReaderLib, optionCase, cases, direction) {
  const contextBase = `feature=oneByteInteger surface=BlockFrameStream option=${optionCase.name} direction=${direction}`
  const sink = makeOneByteSink()
  let writer = null
  try {
    writer = WriterLib.createBlockFrameStream(sink.stream, {
      flushInterval: 0,
      packrOptions: optionCase.options,
    })
    for (const testCase of cases) {
      const context = `${contextBase} value=${testCase.name}`
      try {
        await withTimeout(writer.write(testCase.value), ONE_BYTE_STREAM_TIMEOUT, `${context} write`)
      } catch (err) {
        checks++
        fail(`${context} write`, `${err.name}: ${err.message}`)
        return
      }
    }
    try {
      await withTimeout(writer.flush(), ONE_BYTE_STREAM_TIMEOUT, `${contextBase} flush`)
    } catch (err) {
      checks++
      fail(`${contextBase} flush`, `${err.name}: ${err.message}`)
      return
    }
  } catch (err) {
    checks++
    fail(contextBase, `${err.name}: ${err.message}`)
    return
  } finally {
    destroyOneByteStream(writer)
    destroyOneByteStream(sink.stream)
  }
  const wire = Buffer.concat(sink.chunks)
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  let sourceError = null
  receive.on('error', (err) => { if (!sourceError) sourceError = err })
  let reader = null
  try {
    reader = ReaderLib.createBlockFrameStream(receive, { flushInterval: 0 })
    for (let offset = 0; offset < wire.length; offset += 41) {
      receive.write(wire.subarray(offset, Math.min(offset + 41, wire.length)))
    }
    if (sourceError) {
      checks++
      fail(`${contextBase} feed`, `${sourceError.name}: ${sourceError.message}`)
      return
    }
    for (const testCase of cases) {
      const context = `${contextBase} value=${testCase.name}`
      if (sourceError) {
        checks++
        fail(`${context} read`, `stream error: ${sourceError.name}: ${sourceError.message}`)
        return
      }
      let got
      try {
        got = await withTimeout(reader.read(), ONE_BYTE_STREAM_TIMEOUT, `${context} read`)
      } catch (err) {
        checks++
        fail(`${context} read`, `${err.name}: ${err.message}${sourceError ? `; stream error ${sourceError.message}` : ''}`)
        return
      }
      if (sourceError) {
        checks++
        fail(`${context} read`, `stream error: ${sourceError.name}: ${sourceError.message}`)
        return
      }
      checks++
      const issue = compareValues(got, oneByteExpected('block', testCase.value))
      if (issue) {
        fail(context, issue)
        return
      }
    }
    const endIssue = await expectStreamEnd(reader, receive, () => sourceError, `${contextBase} eof`)
    checks++
    if (endIssue) fail(`${contextBase} eof`, endIssue)
  } catch (err) {
    checks++
    fail(contextBase, `${err.name}: ${err.message}`)
  } finally {
    destroyOneByteStream(reader)
    destroyOneByteStream(receive)
  }
}

async function testOneByteIntegerBlockStreams (Old, Candidate) {
  const cases = makeOneByteIntegerCases()
  for (const optionCase of ONE_BYTE_INT_OPTIONS) {
    for (const [direction, WriterLib, ReaderLib] of [
      ['old->old', Old, Old],
      ['old->new', Old, Candidate],
      ['new->old', Candidate, Old],
      ['new->new', Candidate, Candidate],
    ]) {
      await runOneByteBlockStreamDirection(WriterLib, ReaderLib, optionCase, cases, direction)
    }
  }
}

function testNumericMapKeysAndBundledLengths (Old, Candidate) {
  const options = { options: { copyBuffers: true } }
  const keys = [
    1e-6, 1e-7, 1.5e-7, 0.1, 1 / 3, 1e20, 1e21, 1.5e21,
    123456789012345680000, 1000000000000000100, 2 ** 53, 2 ** 53 + 2,
    2 ** 63, 2 ** 64, -0, NaN, Infinity, -Infinity, 5e-324,
    1.7976931348623157e308, 0.000001234, 100, -7, 2 ** 31, 4294967296.5,
    64, 85, 100, 127,
  ]
  const directions = [
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
  ]
  for (const key of keys) {
    const value = new Map([[key, 1]])
    const expected = runPair(new Old(options), new Old(options), value)
    for (const [direction, WriterLib, ReaderLib] of directions) {
      const context = `feature=numericMapKey key=${String(key)} direction=${direction}`
      const actual = runPair(new WriterLib(options), new ReaderLib(options), value)
      checks++
      const issue = outcomeDiff(actual, expected)
      if (issue) fail(context, issue)
    }
  }
  const collision = new Map([[1e-6, 'num'], ['1e-6', 'str']])
  const expectedCollision = runPair(new Old(options), new Old(options), collision)
  for (const [direction, WriterLib, ReaderLib] of directions) {
    const context = `feature=numericMapKey collision direction=${direction}`
    const actual = runPair(new WriterLib(options), new ReaderLib(options), collision)
    checks++
    const issue = outcomeDiff(actual, expectedCollision)
    if (issue) fail(context, issue)
  }

  const bundled = [
    ['value', 'd6620000000ec1cf0000000100000001a0a161'],
    ['key', 'd6620000000e81c1cf000000010000000100a0a161'],
    ['key2', 'd6620000001081c1cf000000010000000100a0a161'],
  ]
  for (const [name, hex] of bundled) {
    const frame = makeFrame(Buffer.from(hex, 'hex'))
    for (const [readerName, Library] of [['old', Old], ['new', Candidate]]) {
      const context = `feature=bundledStringLength case=${name} reader=${readerName}`
      let rejected = false
      let detail = ''
      try {
        const result = new Library().deserialize(frame)
        if (result instanceof Error) {
          rejected = true
          detail = `${result.name}: ${result.message}`
        } else {
          detail = `decoded ${valueText(result)}`
        }
      } catch (err) {
        rejected = err instanceof Error && err.name !== 'RuntimeError' &&
          !/unreachable/i.test(String(err.message || err))
        detail = `${err && err.name}: ${err && err.message}`
      }
      check(`${context} rejects`, rejected, detail)
    }
  }
}

function testIntegerMapKeysAndTruncations (Old, Candidate) {
  const options = { options: { copyBuffers: true } }
  const keys = [
    0, 1, 63, 64, 127, 128, 255, 256, 65535, 65536, 2147483647, 2147483648,
    4294967295, -1, -128, -129, -32768, -32769, -2147483648,
  ]
  const directions = [
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
  ]
  for (const key of keys) {
    for (const shape of ['single', 'collision']) {
      const value = shape === 'single'
        ? new Map([[key, 1]])
        : new Map([[key, 'num'], [String(key), 'str']])
      const expected = runPair(new Old(options), new Old(options), value)
      for (const [direction, WriterLib, ReaderLib] of directions) {
        const context = `feature=integerMapKey key=${key} shape=${shape} direction=${direction}`
        const actual = runPair(new WriterLib(options), new ReaderLib(options), value)
        checks++
        const issue = outcomeDiff(actual, expected)
        if (issue) fail(context, issue)
      }
    }
  }
  const malformed = [
    '81cc', '81cd00', '81ce000000', '81d0', '81d100', '81d2000000',
    '8101', '81cc05', '81cd0001', '81ce00000001', '81d005', '81d10005',
    '81d200000005', '81d3', '81cf',
  ]
  const oldReader = new Old(options)
  const newReader = new Candidate(options)
  try {
    for (const hex of malformed) {
      const frame = makeFrame(Buffer.from(hex, 'hex'))
      const expected = (() => {
        try {
          return { stage: 'value', value: oldReader.deserialize(frame) }
        } catch (err) {
          return { stage: 'throw', error: err }
        }
      })()
      const actual = (() => {
        try {
          return { stage: 'value', value: newReader.deserialize(frame) }
        } catch (err) {
          return { stage: 'throw', error: err }
        }
      })()
      checks++
      const context = `feature=integerMapKeyMalformed payload=${hex}`
      const issue = outcomeDiff(actual, expected)
      if (issue) fail(context, issue)
    }
  } finally {
    try { oldReader.destroy() } catch {}
    try { newReader.destroy() } catch {}
  }
}

// ---- core review regression fixes ----

function testReviewViewShapeGrowth (Old, Candidate) {
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `review=view-shape-growth version=${label}`
    const writer = new Lib()
    const reader = new Lib()
    try {
      const bigKey = 'k'.repeat(50000)
      const frame = writer.serialize([Buffer.from('abc'), { [bigKey]: 1 }])
      if (frame instanceof Error) {
        check(context, false, frame)
        continue
      }
      const got = reader.deserialize(frame)
      if (got instanceof Error) {
        check(context, false, got)
        continue
      }
      check(`${context} buffer`, Buffer.isBuffer(got[0]) && got[0].length === 3 && got[0].toString() === 'abc',
        `got ${got[0] && got[0].length}`)
      check(`${context} key`, !!got[1] && got[1][bigKey] === 1, 'missing large key')
      check(`${context} backing`, got[0].buffer.byteLength > 256 * 1024, `backing ${got[0].buffer.byteLength}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { writer.destroy && writer.destroy() } catch {}
      try { reader.destroy && reader.destroy() } catch {}
    }
  }
}

async function runReviewBlockNested (Lib, mode, context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  const nestedPromises = []
  try {
    await withTimeout(stream.write('before'), 2000, `${context} write before`)
    await withTimeout(stream.write({
      get x () {
        try {
          let promise
          if (mode === 'flush') promise = stream.flush()
          else if (mode === 'writeV') promise = stream.writeV(['inner'])
          else promise = stream.write('inner')
          promise.catch((err) => errors.push(err))
          nestedPromises.push(promise)
        } catch (err) {
          errors.push(err)
        }
        return 5
      }
    }), 2000, `${context} write value`)
    for (const promise of nestedPromises) {
      await withTimeout(promise, 2000, `${context} nested`)
    }
    await withTimeout(stream.write('after'), 2000, `${context} write after`)
    await withTimeout(stream.flush(), 2000, `${context} flush`)
    const count = mode === 'flush' ? 3 : 4
    const values = []
    for (let i = 0; i < count; i++) {
      values.push(await withTimeout(stream.read(), 2000, `${context} read[${i}]`))
    }
    const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
    return { values, errors, endIssue }
  } catch (err) {
    fail(context, err)
    return null
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function runReviewNestedSnapshot (context) {
  class SnapshotExt {
    constructor (data) {
      this.data = data
    }
  }
  if (typeof Candidate.addExtension === 'function') {
    Candidate.addExtension({
      Class: SnapshotExt,
      type: 42,
      write (value) { return value.data },
      read (data) { return new SnapshotExt(data) },
    })
  }
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Candidate.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  let nested = null
  try {
    const msg = {
      n: 1,
      date: new Date(1700000000000),
      big: 1234567890123456789n,
      set: new Set([1, 'two']),
      map: new Map([['k', 2], ['bin', Buffer.from('m')]]),
      bin: Buffer.from('abc'),
      typed: new Uint16Array([1, 2, 3]),
      re: /a+b/gi,
      err: new TypeError('inner error'),
      ext: new SnapshotExt({ x: 7 }),
      undef: undefined,
    }
    const expected = {
      n: 1,
      date: new Date(1700000000000),
      big: 1234567890123456789n,
      set: [1, 'two'],
      map: new Map([['k', 2], ['bin', Buffer.from('m')]]),
      bin: Buffer.from('abc'),
      typed: Buffer.from([1, 0, 2, 0, 3, 0]),
      re: ['a+b', 'gi'],
      err: ['TypeError', 'inner error', undefined],
      ext: new SnapshotExt({ x: 7 }),
      undef: undefined,
    }
    await withTimeout(stream.write({
      get x () {
        nested = stream.write(msg)
        nested.catch((err) => errors.push(err))
        msg.n = 2
        msg.bin[0] = 0x7a
        return 5
      }
    }), 2000, `${context} write outer`)
    await withTimeout(nested, 2000, `${context} nested write`)
    await withTimeout(stream.flush(), 2000, `${context} flush`)
    const outer = await withTimeout(stream.read(), 2000, `${context} read outer`)
    const snapshot = await withTimeout(stream.read(), 2000, `${context} read snapshot`)
    const outerIssue = compareValues(outer, { x: 5 })
    check(`${context} outer`, !outerIssue, outerIssue || '')
    const snapshotIssue = compareValues(snapshot, expected)
    check(`${context} snapshot`, !snapshotIssue, snapshotIssue || '')
    const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
    check(`${context} eof`, !endIssue, endIssue || '')
    check(`${context} errors`, errors.length === 0, `got ${errors.length} errors`)
  } catch (err) {
    check(context, false, err)
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function runReviewNestedOrder (context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Candidate.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  let first = null
  let second = null
  try {
    await withTimeout(stream.write({
      get x () {
        first = stream.write('first')
        second = stream.write('second')
        first.catch((err) => errors.push(err))
        second.catch((err) => errors.push(err))
        return 1
      }
    }), 2000, `${context} write outer`)
    await withTimeout(stream.write('third'), 2000, `${context} write third`)
    await withTimeout(Promise.all([first, second]), 2000, `${context} nested writes`)
    await withTimeout(stream.flush(), 2000, `${context} flush`)
    const values = await withTimeout(stream.readV(4), 2000, `${context} readV`)
    const issue = compareValues(values, [{ x: 1 }, 'first', 'second', 'third'])
    check(`${context} values`, !issue, issue || '')
    const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
    check(`${context} eof`, !endIssue, endIssue || '')
    check(`${context} errors`, errors.length === 0, `got ${errors.length} errors`)
  } catch (err) {
    check(context, false, err)
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function runReviewNestedOuterFailure (context) {
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Candidate.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  let nested = null
  try {
    const outcome = await settleWithTimeout(stream.write({
      get a () {
        nested = stream.write('nested')
        nested.catch((err) => errors.push(err))
        return 1
      },
      get b () {
        throw new Error('outer failed')
      }
    }), 2000, `${context} outer`)
    check(`${context} outer rejected`,
      outcome.state === 'rejected' && outcome.error instanceof Error && outcome.error.message === 'outer failed',
      `got ${outcome.state}${outcome.error ? ` ${outcome.error.message}` : ''}`)
    await withTimeout(nested, 2000, `${context} nested write`)
    await withTimeout(stream.flush(), 2000, `${context} flush`)
    const value = await withTimeout(stream.read(), 2000, `${context} read`)
    check(`${context} value`, value === 'nested', `got ${valueText(value)}`)
    const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
    check(`${context} eof`, !endIssue, endIssue || '')
    check(`${context} errors`, errors.length === 0, `got ${errors.length} errors`)
  } catch (err) {
    check(context, false, err)
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

async function testReviewBlockStreamIsolation (Old, Candidate) {
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `review=block-view-outbound version=${label}`
    const transport = new PassThrough({ highWaterMark: 1 << 20 })
    const stream = Lib.createBlockFrameStream(transport, {
      blockSize: 1 << 20,
      flushInterval: 0,
      packrOptions: { copyBuffers: false }
    })
    try {
      await withTimeout(stream.write(Buffer.from('Hello')), 2000, `${context} write Hello`)
      await withTimeout(stream.flush(), 2000, `${context} flush`)
      const kept = await withTimeout(stream.read(), 2000, `${context} kept`)
      await withTimeout(stream.write(Buffer.from('World')), 2000, `${context} write World`)
      await withTimeout(stream.write(Buffer.alloc(200000, 0x41)), 2000, `${context} write large`)
      check(`${context} bytes`, Buffer.isBuffer(kept) && kept.length === 5 && kept.toString() === 'Hello',
        `got length ${kept && kept.length} text ${Buffer.isBuffer(kept) ? kept.toString().slice(0, 16) : ''}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { stream.destroy() } catch {}
      try { transport.destroy() } catch {}
    }
  }

  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `review=block-nested-flush version=${label}`
    const result = await runReviewBlockNested(Lib, 'flush', context)
    if (!result) continue
    const issue = compareValues(result.values, ['before', { x: 5 }, 'after'])
    check(`${context} values`, !issue, issue || '')
    check(`${context} errors`, result.errors.length === 0, `got ${result.errors.length} errors`)
    check(`${context} eof`, !result.endIssue, result.endIssue || '')
  }

  for (const mode of ['writeV', 'write']) {
    const context = `review=block-nested-${mode} version=candidate`
    const result = await runReviewBlockNested(Candidate, mode, context)
    if (!result) continue
    check(`${context} length`, result.values.length === 4, `got ${result.values.length}`)
    if (result.values.length === 4) {
      const middle = result.values.slice(1, 3)
      const ordered = compareValues(middle, [{ x: 5 }, 'inner']) === null ||
        compareValues(middle, ['inner', { x: 5 }]) === null
      check(`${context} values`, result.values[0] === 'before' && result.values[3] === 'after' && ordered,
        `got ${JSON.stringify(result.values)}`)
    }
    check(`${context} errors`, result.errors.length === 0, `got ${result.errors.length} errors`)
    check(`${context} eof`, !result.endIssue, result.endIssue || '')
  }

  await runReviewNestedSnapshot('review=block-nested-snapshot version=candidate')
  await runReviewNestedOrder('review=block-nested-order version=candidate')
  await runReviewNestedOuterFailure('review=block-nested-outer-failure version=candidate')
}

async function testReviewFrameErrorValue (Old, Candidate) {
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `review=frame-error-value version=${label}`
    const serializer = new Lib()
    const transport = new PassThrough({ highWaterMark: 1 << 20 })
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const stream = Lib.createFrameStream(serializer, transport)
    try {
      const pending = stream.read()
      await withTimeout(stream.write(new Error('oops')), 2000, `${context} write`)
      transport.end()
      const got = await withTimeout(pending, 2000, context)
      check(`${context} value`, got === null, `got ${got instanceof Error ? `Error(${got.message})` : valueText(got)}`)
      check(`${context} error`, errors.length === 1 && errors[0] instanceof Error && errors[0].message === 'oops',
        `got ${errors.length} errors: ${errors.map((err) => err.message).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { serializer.destroy && serializer.destroy() } catch {}
      try { transport.destroy() } catch {}
    }
  }
}

class NonInverseExt {
  constructor (n) {
    this.n = n
  }
}

const nonInverseCounts = { write: 0, read: 0 }

function registerNonInverseExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: NonInverseExt,
    type: 43,
    write (value) {
      nonInverseCounts.write++
      return value.n
    },
    read (value) {
      nonInverseCounts.read++
      return new NonInverseExt(value + 1)
    },
  })
}

async function runReviewNestedNonInverse (mode, context) {
  nonInverseCounts.write = 0
  nonInverseCounts.read = 0
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Candidate.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  let nested = null
  try {
    await withTimeout(stream.write(new NonInverseExt(1)), 2000, `${context} first write`)
    const target = { v: new NonInverseExt(1) }
    await withTimeout(stream.write({
      a: 1,
      get g () {
        nested = mode === 'writeV'
          ? stream.writeV([target, new NonInverseExt(5)])
          : stream.write(target)
        nested.catch((err) => errors.push(err))
        target.v = null
        return 1
      },
    }), 2000, `${context} outer write`)
    await withTimeout(nested, 2000, `${context} nested write`)
    await withTimeout(stream.flush(), 2000, `${context} flush`)
    const count = mode === 'writeV' ? 4 : 3
    const expected = mode === 'writeV'
      ? [new NonInverseExt(2), { a: 1, g: 1 }, { v: new NonInverseExt(2) }, new NonInverseExt(6)]
      : [new NonInverseExt(2), { a: 1, g: 1 }, { v: new NonInverseExt(2) }]
    let values = null
    try {
      values = await withTimeout(stream.readV(count), 2000, `${context} readV`)
    } catch (err) {
      fail(`${context} readV`, `${err.name}: ${err.message}`)
    }
    if (values) {
      const issue = compareValues(values, expected)
      check(`${context} values`, !issue, issue || '')
    }
    const expectedCalls = mode === 'writeV' ? 3 : 2
    check(`${context} write calls`, nonInverseCounts.write === expectedCalls, `got ${nonInverseCounts.write}`)
    check(`${context} read calls`, nonInverseCounts.read === expectedCalls, `got ${nonInverseCounts.read}`)
    const endIssue = await expectStreamEnd(stream, transport, () => errors[0], context)
    check(`${context} eof`, !endIssue, endIssue || '')
    check(`${context} errors`, errors.length === 0, `got ${errors.length} errors`)
  } catch (err) {
    check(context, false, err)
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

class ReentryExt {
  constructor (n) {
    this.n = n
  }
}

let reentryHook = () => {}

function registerReentryExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: ReentryExt,
    type: 44,
    write (value) {
      return value.n
    },
    read (value) {
      reentryHook(value)
      return new ReentryExt(value)
    },
  })
}

function makeRawBlock (payload) {
  const literal = Buffer.from(payload)
  const head = []
  if (literal.length < 15) {
    head.push(literal.length << 4)
  } else {
    head.push(0xf0)
    let rest = literal.length - 15
    while (rest >= 255) {
      head.push(255)
      rest -= 255
    }
    head.push(rest)
  }
  const compressed = Buffer.concat([Buffer.from(head), literal])
  const header = Buffer.alloc(8)
  header.writeUInt32LE(literal.length, 0)
  header.writeUInt32LE(compressed.length, 4)
  return Buffer.concat([header, compressed])
}

async function runReviewStreamReentry (WireLib, Lib, mode, copyBuffers, context) {
  const { sink, chunks } = makeChunkSink()
  const errors = []
  const nested = []
  const track = (promise) => {
    promise.catch((err) => errors.push(err))
    nested.push(promise)
    return promise
  }
  sink.on('error', (err) => {
    errors.push(err)
    if (mode.startsWith('error') && errors.length === 1) {
      track(stream.write({ nack: 1, why: 'bad', f: [1.5] }))
      if (mode === 'error-flush') track(stream.flush())
    }
  })
  const stream = Lib.createBlockFrameStream(sink, {
    blockSize: 1 << 20,
    flushInterval: 0,
    packrOptions: { copyBuffers },
  })
  try {
    await withTimeout(stream.write({ before: 1, s: 'x' }), 5000, `${context} write before`)
    let expectedInbound
    let expectedSent
    if (mode.startsWith('callback')) {
      const wire = await writeBlockWithOptions(WireLib, {}, {
        p: new ReentryExt(1),
        after: 'after text',
        f: 3.25,
        q: new ReentryExt(2),
        b: Buffer.from('abcd'),
        t: 'tail',
      })
      let k = 0
      reentryHook = (n) => {
        if (k++ < 2) {
          track(stream.write({ ack: n, text: 'yyy', a: [1.5] }))
          if (mode === 'callback-flush') track(stream.flush())
        }
      }
      sink.emit('data', wire)
      reentryHook = () => {}
      expectedInbound = [{
        p: new ReentryExt(1),
        after: 'after text',
        f: 3.25,
        q: new ReentryExt(2),
        b: Buffer.from('abcd'),
        t: 'tail',
      }]
      expectedSent = [
        { before: 1, s: 'x' },
        { ack: 1, text: 'yyy', a: [1.5] },
        { ack: 2, text: 'yyy', a: [1.5] },
        { before: 2, s: 'y' },
      ]
    } else {
      const wire1 = await writeBlockWithOptions(WireLib, {}, { p: new ReentryExt(1) })
      const wire2 = await writeBlockWithOptions(WireLib, {}, { p: new ReentryExt(2) })
      sink.emit('data', Buffer.concat([makeRawBlock([7, 0x82, 0xa1]), wire1]))
      sink.emit('data', wire2)
      expectedInbound = [7, { p: new ReentryExt(1) }, { p: new ReentryExt(2) }]
      expectedSent = [
        { before: 1, s: 'x' },
        { nack: 1, why: 'bad', f: [1.5] },
        { before: 2, s: 'y' },
      ]
    }
    for (const promise of nested) await withTimeout(promise, 5000, `${context} nested`)
    await withTimeout(stream.write({ before: 2, s: 'y' }), 5000, `${context} write before 2`)
    await withTimeout(stream.flush(), 5000, `${context} flush`)
    await expectStreamValues(stream, expectedInbound, `${context} inbound`)
    const expectedErrors = mode.startsWith('error') ? 1 : 0
    check(`${context} errors`, errors.length === expectedErrors,
      `expected ${expectedErrors} errors, got ${errors.length}: ${errors.map((err) => err.message).join(', ')}`)
    await readBlockWire(Lib, Buffer.concat(chunks), expectedSent, `${context} peer`)
  } catch (err) {
    check(context, false, err)
  } finally {
    reentryHook = () => {}
    try { stream.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function testReviewBlockReentry (Old, Candidate) {
  registerReentryExtension(Old)
  registerReentryExtension(Candidate)
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const copyBuffers of [true, false]) {
      for (const mode of ['callback-write', 'callback-flush', 'error-write', 'error-flush']) {
        const context = `review=block-reentry version=${label} mode=${mode} copyBuffers=${copyBuffers}`
        await runReviewStreamReentry(Old, Lib, mode, copyBuffers, context)
      }
    }
  }
}

async function runReviewSyncPeer (context) {
  const a = new EventEmitter()
  const b = new EventEmitter()
  a.write = (data, cb) => {
    b.emit('data', Buffer.from(data))
    if (cb) cb()
    return true
  }
  b.write = (data, cb) => {
    a.emit('data', Buffer.from(data))
    if (cb) cb()
    return true
  }
  const errors = []
  const nested = []
  const track = (promise) => {
    promise.catch((err) => errors.push(err))
    nested.push(promise)
    return promise
  }
  a.on('error', (err) => errors.push(err))
  b.on('error', (err) => errors.push(err))
  const streamA = Candidate.createBlockFrameStream(a, { blockSize: 1 << 20, flushInterval: 0 })
  const streamB = Candidate.createBlockFrameStream(b, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    reentryHook = (n) => {
      if (n < 100) {
        track(streamB.write({ ack: new ReentryExt(n + 100), s: 'ack text' }))
        track(streamB.flush())
      } else if (n < 200) {
        track(streamA.write({ fin: new ReentryExt(n + 100), s: 'fin text' }))
        track(streamA.flush())
      }
    }
    await withTimeout(streamA.write({
      p: new ReentryExt(1),
      after: 'after text',
      q: new ReentryExt(2),
      t: 'tail',
    }), 5000, `${context} write first`)
    await withTimeout(streamA.write({ x: 'second' }), 5000, `${context} write second`)
    await withTimeout(streamA.flush(), 5000, `${context} flush`)
    for (const promise of nested) await withTimeout(promise, 5000, `${context} nested`)
    const expectedA = [
      { ack: new ReentryExt(101), s: 'ack text' },
      { ack: new ReentryExt(102), s: 'ack text' },
    ]
    const expectedB = [
      { p: new ReentryExt(1), after: 'after text', q: new ReentryExt(2), t: 'tail' },
      { x: 'second' },
      { fin: new ReentryExt(201), s: 'fin text' },
      { fin: new ReentryExt(202), s: 'fin text' },
    ]
    await expectStreamValues(streamA, expectedA, `${context} A`)
    await expectStreamValues(streamB, expectedB, `${context} B`)
    check(`${context} errors`, errors.length === 0, `got ${errors.length} errors: ${errors.map((err) => err.message).join(', ')}`)
  } catch (err) {
    check(context, false, err)
  } finally {
    reentryHook = () => {}
    try { streamA.destroy() } catch {}
    try { streamB.destroy() } catch {}
  }
}

class DestroyReadExt {
  constructor (n) {
    this.n = n
  }
}

let destroyReadHook = () => {}

function registerDestroyReadExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: DestroyReadExt,
    type: 45,
    write (value) {
      return value.n
    },
    read (value) {
      destroyReadHook(value)
      return new DestroyReadExt(value)
    },
  })
}

async function testReviewBlockCopyBuffersGrowth (Old, Candidate) {
  const noise = (n) => {
    const bytes = Buffer.allocUnsafe(n)
    let x = 1
    for (let i = 0; i < n; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0
      bytes[i] = x >>> 16
    }
    return bytes
  }
  const chunks = []
  const sink = new EventEmitter()
  sink.write = (chunk, encoding, callback) => {
    chunks.push(Buffer.from(chunk))
    const done = typeof encoding === 'function' ? encoding : callback
    if (done) done()
    return true
  }
  const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 26, flushInterval: 0 })
  try {
    await withTimeout(writer.write({
      a: Buffer.from([1, 2, 3, 4]),
      b: Buffer.from('abcdefgh'),
    }), 5000, 'review=block-view-retention write 1')
    await withTimeout(writer.flush(), 5000, 'review=block-view-retention flush 1')
    await withTimeout(writer.write({ big: noise(12 << 20) }), 5000, 'review=block-view-retention write 2')
    await withTimeout(writer.flush(), 5000, 'review=block-view-retention flush 2')
  } catch (err) {
    check('review=block-view-retention wire', false, err)
    return
  } finally {
    try { writer.destroy() } catch {}
  }
  if (chunks.length !== 2) {
    check('review=block-view-retention wire', false, `expected 2 block chunks, got ${chunks.length}`)
    return
  }
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `review=block-view-retention version=${label}`
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = Lib.createBlockFrameStream(transport, {
      blockSize: 1 << 26,
      flushInterval: 0,
      packrOptions: { copyBuffers: false },
    })
    try {
      const pending = reader.read()
      transport.emit('data', chunks[0])
      const first = await withTimeout(pending, 5000, `${context} first read`)
      const expectedFirst = { a: Buffer.from([1, 2, 3, 4]), b: Buffer.from('abcdefgh') }
      const initialIssue = compareValues(first, expectedFirst)
      check(`${context} initial`, !initialIssue, initialIssue || '')
      check(`${context} shared backing`, first.a instanceof Uint8Array && first.b instanceof Uint8Array &&
        first.a.length === 4 && first.b.length === 8 && first.a.buffer === first.b.buffer,
      'views did not share one block backing')
      const big = chunks[1]
      for (let offset = 0; offset < big.length - 10; offset += 65536) {
        transport.emit('data', big.subarray(offset, Math.min(offset + 65536, big.length - 10)))
      }
      const retainedIssue = compareValues(first, expectedFirst)
      check(`${context} retained`, !retainedIssue, retainedIssue || '')
      check(`${context} retained shared backing`, first.a instanceof Uint8Array && first.b instanceof Uint8Array &&
        first.a.buffer === first.b.buffer,
      'views did not keep one shared block backing while next block arrived')
      check(`${context} errors`, errors.length === 0,
        `got ${errors.length} errors: ${errors.map((err) => err.message).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { reader.destroy() } catch {}
    }
  }
}

async function testReviewBlockDestroyRead (Old, Candidate) {
  registerDestroyReadExtension(Old)
  registerDestroyReadExtension(Candidate)
  const values = [{ first: 1 }, { p: new DestroyReadExt(1) }, { last: 1 }]
  let wire
  try {
    wire = await writeBlockValuesWithOptions(Old, {}, values)
  } catch (err) {
    check('review=block-destroy-read wire', false, err)
    return
  }
  const pendingOutcome = (promise, ms) => {
    let timer
    return Promise.race([
      promise.then(() => 'settled', () => 'settled'),
      new Promise((resolve) => { timer = setTimeout(resolve, ms, 'pending') }),
    ]).finally(() => clearTimeout(timer))
  }
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const copyBuffers of [true, false]) {
      const context = `review=block-destroy-read version=${label} copyBuffers=${copyBuffers}`
      const transport = new EventEmitter()
      transport.write = () => true
      const errors = []
      transport.on('error', (err) => errors.push(err))
      const reader = Lib.createBlockFrameStream(transport, {
        blockSize: 1 << 20,
        flushInterval: 0,
        packrOptions: { copyBuffers },
      })
      try {
        const pending = [reader.read(), reader.read(), reader.read()]
        destroyReadHook = () => { reader.destroy() }
        transport.emit('data', wire)
        destroyReadHook = () => {}
        let first = null
        let firstError = null
        try {
          first = await withTimeout(pending[0], 2000, `${context} first read`)
        } catch (err) {
          firstError = err
        }
        if (firstError) {
          check(`${context} first read`, false, firstError)
        } else {
          const issue = compareValues(first, { first: 1 })
          check(`${context} first value`, !issue, issue || '')
        }
        const outcomes = await Promise.all([
          pendingOutcome(pending[1], 150),
          pendingOutcome(pending[2], 150),
        ])
        const stayedPending = outcomes.every((outcome) => outcome === 'pending')
        check(`${context} pending`, stayedPending, `got ${outcomes.join(', ')}`)
        if (!firstError && stayedPending) {
          let after = null
          try {
            after = [
              await withTimeout(reader.read(), 2000, `${context} after p`),
              await withTimeout(reader.read(), 2000, `${context} after last`),
            ]
          } catch (err) {
            check(`${context} after reads`, false, err)
          }
          if (after) {
            const pIssue = compareValues(after[0], { p: new DestroyReadExt(1) })
            const lastIssue = compareValues(after[1], { last: 1 })
            check(`${context} after p`, !pIssue, pIssue || '')
            check(`${context} after last`, !lastIssue, lastIssue || '')
          }
        }
        check(`${context} errors`, errors.length === 0,
          `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
      } catch (err) {
        check(context, false, err)
      } finally {
        destroyReadHook = () => {}
        try { reader.destroy() } catch {}
      }
    }
  }
}

async function testReviewNestedFalsyThrow (Old, Candidate) {
  const reasons = [
    ['null', null],
    ['undefined', undefined],
    ['false', false],
    ['zero', 0],
    ['empty', ''],
  ]
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const mode of ['write', 'writeV']) {
      for (const [reasonLabel, reasonValue] of reasons) {
        const context = `review=block-nested-falsy version=${label} mode=${mode} reason=${reasonLabel}`
        const transport = new EventEmitter()
        transport.write = () => true
        const errors = []
        transport.on('error', (err) => errors.push(err))
        const stream = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
        let nestedOutcome = null
        try {
          await withTimeout(stream.write({
            a: 1,
            get g () {
              const value = { get x () { throw reasonValue } }
              const reject = (reason) => ({ status: 'rejected', reason })
              const fulfill = (value) => ({ status: 'fulfilled', value })
              nestedOutcome = mode === 'writeV'
                ? stream.writeV([value]).then(fulfill, reject)
                : stream.write(value).then(fulfill, reject)
              return 1
            },
          }), 5000, `${context} outer write`)
          let outcome
          try {
            outcome = await withTimeout(nestedOutcome, 5000, `${context} nested write`)
          } catch (err) {
            outcome = { status: 'timeout', reason: err }
          }
          check(`${context} rejected`, outcome.status === 'rejected', `got ${outcome.status}`)
          if (outcome.status === 'rejected') {
            check(`${context} reason`, Object.is(outcome.reason, reasonValue),
              `expected ${valueText(reasonValue)} (${typeof reasonValue}), got ${valueText(outcome.reason)} (${typeof outcome.reason})`)
          }
          check(`${context} errors`, errors.length === 0,
            `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
        } catch (err) {
          check(context, false, err)
        } finally {
          try { stream.destroy() } catch {}
        }
      }
    }
  }
}

function bigintBoundaryValues () {
  const p = (n) => 1n << BigInt(n)
  return [
    ['0', 0n],
    ['1', 1n],
    ['-1', -1n],
    ['2^7-1', p(7) - 1n],
    ['2^7', p(7)],
    ['-2^7', -p(7)],
    ['-2^7-1', -p(7) - 1n],
    ['2^15-1', p(15) - 1n],
    ['2^15', p(15)],
    ['-2^15', -p(15)],
    ['-2^15-1', -p(15) - 1n],
    ['2^23-1', p(23) - 1n],
    ['2^23', p(23)],
    ['-2^23', -p(23)],
    ['-2^23-1', -p(23) - 1n],
    ['2^31-1', p(31) - 1n],
    ['2^31', p(31)],
    ['-2^31', -p(31)],
    ['-2^31-1', -p(31) - 1n],
    ['2^39-1', p(39) - 1n],
    ['2^39', p(39)],
    ['-2^39', -p(39)],
    ['-2^39-1', -p(39) - 1n],
    ['2^47-1', p(47) - 1n],
    ['2^47', p(47)],
    ['-2^47', -p(47)],
    ['-2^47-1', -p(47) - 1n],
    ['2^53-1', p(53) - 1n],
    ['2^53', p(53)],
    ['-2^53', -p(53)],
    ['-2^53-1', -p(53) - 1n],
    ['2^55-1', p(55) - 1n],
    ['2^55', p(55)],
    ['-2^55', -p(55)],
    ['-2^55-1', -p(55) - 1n],
    ['2^63-1', p(63) - 1n],
    ['2^63', p(63)],
    ['-2^63', -p(63)],
    ['-2^63-1', -p(63) - 1n],
    ['2^64-1', p(64) - 1n],
    ['2^64', p(64)],
    ['-2^64', -p(64)],
    ['-2^64-1', -p(64) - 1n],
  ]
}

function testBigIntBoundaries (Old, Candidate) {
  const oldWriter = new Old({ options: { copyBuffers: true } })
  const oldReader = new Old({ options: { copyBuffers: true } })
  const newWriter = new Candidate({ options: { copyBuffers: true } })
  const newReader = new Candidate({ options: { copyBuffers: true } })
  try {
    const directions = [
      ['old->old', oldWriter, oldReader],
      ['old->new', oldWriter, newReader],
      ['new->old', newWriter, oldReader],
      ['new->new', newWriter, newReader],
    ]
    for (const [name, value] of bigintBoundaryValues()) {
      const shapes = [
        ['scalar', value],
        ['array', [value]],
        ['object', { big: value }],
      ]
      for (const [shape, payload] of shapes) {
        const base = `bigint-boundary value=${name} shape=${shape}`
        const expected = runPair(oldWriter, oldReader, payload)
        checks++
        if (expected.stage !== 'value') {
          fail(`${base} baseline`, `old serialize/decode failed: ${expected.stage}${expected.error ? ` ${expected.error.name}: ${expected.error.message}` : ''}`)
        }
        for (const [direction, from, to] of directions) {
          const actual = runPair(from, to, payload)
          const issue = outcomeDiff(actual, expected)
          if (issue) fail(`${base} direction=${direction}`, issue)
        }
      }
    }
  } finally {
    try { oldWriter.destroy() } catch {}
    try { oldReader.destroy() } catch {}
    try { newWriter.destroy() } catch {}
    try { newReader.destroy() } catch {}
  }
}

async function writeSequentialBlockOutcome (Lib, value, context) {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  sink.on('error', () => {})
  const writer = Lib.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    await withTimeout(writer.write(value), 5000, `${context} write`)
    await withTimeout(writer.flush(), 5000, `${context} flush`)
    return { wire: Buffer.concat(chunks) }
  } catch (err) {
    return { error: err }
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function testBigIntBoundaryBlockStreams (Old, Candidate) {
  for (const [name, value] of bigintBoundaryValues()) {
    const context = `bigint-boundary-block value=${name}`
    const oldWrite = await writeSequentialBlockOutcome(Old, value, `${context} old-write`)
    const newWrite = await writeSequentialBlockOutcome(Candidate, value, `${context} new-write`)
    if (oldWrite.error || newWrite.error) {
      checks++
      if (!oldWrite.error) {
        fail(`${context} old-accepted`, `0.2.8 wrote the value but candidate rejected it: ${newWrite.error && newWrite.error.name}: ${newWrite.error && newWrite.error.message}`)
      } else if (!newWrite.error) {
        fail(`${context} candidate-accepted`, `candidate wrote the value but 0.2.8 rejected it: ${oldWrite.error.name}: ${oldWrite.error.message}`)
      } else {
        const issue = compareErrors(newWrite.error, oldWrite.error)
        if (issue) fail(`${context} error`, issue)
      }
      continue
    }
    for (const [writerLabel, wire] of [['old', oldWrite.wire], ['new', newWrite.wire]]) {
      for (const [readerLabel, Reader] of [['old', Old], ['new', Candidate]]) {
        const read = await readBlockWithOptions(Reader, {}, wire)
        checks++
        if (read.error) {
          fail(`${context} ${writerLabel}->${readerLabel}`, `${read.error.name}: ${read.error.message}`)
          continue
        }
        const issue = compareValues(read.value, value)
        if (issue) fail(`${context} ${writerLabel}->${readerLabel}`, issue)
      }
    }
  }
}

function binaryReferenceBytes (n, seed) {
  const bytes = Buffer.allocUnsafe(n)
  for (let i = 0; i < n; i++) bytes[i] = (i * 37 + seed) & 0xff
  return bytes
}

function binaryReferenceDeserializeCases (n) {
  return [
    ['scalar', binaryReferenceBytes(n, 1)],
    ['object', { id: n, bin: binaryReferenceBytes(n, 2) }],
    ['map', new Map([[1, binaryReferenceBytes(n, 3)], ['k', binaryReferenceBytes(n + 1, 4)]])],
    ['fallback', [new Date(1234567890123), binaryReferenceBytes(n, 5)]],
  ]
}

function testBinaryReferences (Old, Candidate) {
  for (const copyBuffers of [true, false]) {
    const oldWriter = new Old({ options: { copyBuffers } })
    const oldReader = new Old({ options: { copyBuffers } })
    const newWriter = new Candidate({ options: { copyBuffers } })
    const newReader = new Candidate({ options: { copyBuffers } })
    try {
      for (const n of [255, 256, 257]) {
        for (const [shape, payload] of binaryReferenceDeserializeCases(n)) {
          const base = `binary-ref deserialize copyBuffers=${copyBuffers} size=${n} shape=${shape}`
          const baselineReader = new Old({ options: { copyBuffers } })
          try {
            const expected = runPair(oldWriter, baselineReader, payload)
            checks++
            if (expected.stage !== 'value') {
              fail(`${base} baseline`, expected.error ? `${expected.error.name}: ${expected.error.message}` : `stage ${expected.stage}`)
              continue
            }
            for (const [direction, from, to] of [
              ['old->old', oldWriter, oldReader],
              ['old->new', oldWriter, newReader],
              ['new->old', newWriter, oldReader],
              ['new->new', newWriter, newReader],
            ]) {
              const actual = runPair(from, to, payload)
              checks++
              if (actual.stage !== 'value') {
                fail(`${base} direction=${direction}`, actual.error ? `${actual.error.name}: ${actual.error.message}` : `stage ${actual.stage}`)
                continue
              }
              const issue = compareValues(actual.value, expected.value)
              if (issue) fail(`${base} direction=${direction}`, issue)
            }
          } finally {
            try { baselineReader.destroy() } catch {}
          }
        }
      }
    } finally {
      for (const instance of [oldWriter, oldReader, newWriter, newReader]) {
        try { instance.destroy() } catch {}
      }
    }
  }
}

function binaryReferenceBlocks (n) {
  return [
    [{ pre: n }],
    [{ [`shape_${n}`]: binaryReferenceBytes(n, 1) }],
    [new Map([[1, binaryReferenceBytes(n, 2)], ['k', binaryReferenceBytes(n + 1, 3)]])],
    [[new Date(1234567890123), binaryReferenceBytes(n, 4)]],
  ]
}

async function writeBlockSequenceWithOptions (Writer, packrOptions, blocks) {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  sink.on('error', () => {})
  const writer = Writer.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0, packrOptions })
  try {
    for (const block of blocks) {
      for (const value of block) {
        await withTimeout(writer.write(value), 5000, 'block binary-ref write')
      }
      await withTimeout(writer.flush(), 5000, 'block binary-ref flush')
    }
    return chunks
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

async function readBlockSequenceWithOptions (Reader, packrOptions, chunks, expectedBlocks, context) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  let sourceError = null
  receive.on('error', (err) => { sourceError = err })
  const reader = Reader.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0, packrOptions })
  try {
    for (let b = 0; b < chunks.length; b++) {
      const wire = chunks[b]
      for (let offset = 0; offset < wire.length; offset += 37) {
        receive.write(wire.subarray(offset, Math.min(offset + 37, wire.length)))
      }
      if (sourceError) return { error: sourceError }
      for (const expected of expectedBlocks[b]) {
        let value
        try {
          value = await withTimeout(reader.read(), 5000, `${context} read`)
        } catch (err) {
          return { error: sourceError || err }
        }
        if (sourceError) return { error: sourceError }
        const issue = compareValues(value, expected)
        if (issue) return { error: new Error(issue) }
      }
    }
    const endIssue = await expectStreamEnd(reader, receive, () => sourceError, `${context} eof`)
    if (endIssue) return { error: new Error(endIssue) }
    return { error: null }
  } finally {
    try { reader.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function testBinaryReferenceBlockStreams (Old, Candidate) {
  for (const copyBuffers of [true, false]) {
    const packrOptions = { copyBuffers }
    for (const n of [255, 256, 257]) {
      const blocks = binaryReferenceBlocks(n)
      const wires = {}
      for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
        const context = `binary-ref block writer=${label} copyBuffers=${copyBuffers} size=${n}`
        try {
          wires[label] = await writeBlockSequenceWithOptions(Lib, packrOptions, blocks)
          checks++
          if (wires[label].length !== blocks.length) {
            fail(context, `expected ${blocks.length} blocks, got ${wires[label].length}`)
          }
        } catch (err) {
          fail(context, `${err && err.name}: ${err && err.message}`)
        }
      }
      for (const [writerLabel, chunks] of Object.entries(wires)) {
        if (chunks.length !== blocks.length) continue
        for (const [readerLabel, Lib] of [['old', Old], ['candidate', Candidate]]) {
          const context = `binary-ref block writer=${writerLabel} reader=${readerLabel} copyBuffers=${copyBuffers} size=${n}`
          const result = await readBlockSequenceWithOptions(Lib, packrOptions, chunks, blocks, context)
          checks++
          if (result.error) fail(context, `${result.error.name}: ${result.error.message}`)
        }
      }
    }
  }
}

async function testBinaryViewLifetime (Candidate) {
  const size = 512
  const makeValue = (fill) => ({ id: 1, b: Buffer.alloc(size, fill) })
  const capture = []
  const sink = new EventEmitter()
  sink.write = (chunk, encoding, cb) => {
    capture.push(Buffer.from(chunk))
    if (typeof encoding === 'function') encoding()
    else if (cb) cb()
    return true
  }
  const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    await withTimeout(writer.write(makeValue(7)), 5000, 'view lifetime write 1')
    await withTimeout(writer.flush(), 5000, 'view lifetime flush 1')
    await withTimeout(writer.write(makeValue(9)), 5000, 'view lifetime write 2')
    await withTimeout(writer.flush(), 5000, 'view lifetime flush 2')
  } finally {
    try { writer.destroy() } catch {}
  }
  if (capture.length !== 2) {
    check('binary view lifetime wire', false, `expected 2 blocks, got ${capture.length}`)
    return
  }
  const plain = Array.from({ length: 8 }, (_, i) => ({ k: i, s: 'view lifetime ' + i }))
  const intact = (view, fill) => view.length === size && view.every((x) => x === fill)
  for (const copyBuffers of [true, false]) {
    const context = `binary view lifetime copyBuffers=${copyBuffers}`
    const transport = new EventEmitter()
    transport.write = (chunk, encoding, cb) => {
      if (typeof encoding === 'function') encoding()
      else if (cb) cb()
      return true
    }
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = Candidate.createBlockFrameStream(transport, {
      blockSize: 1 << 20,
      flushInterval: 0,
      packrOptions: { copyBuffers },
    })
    try {
      transport.emit('data', capture[0])
      const first = await withTimeout(reader.read(), 5000, `${context} read 1`)
      checks++
      const firstIssue = compareValues(first, makeValue(7))
      if (firstIssue) fail(`${context} first`, firstIssue)
      const view = first.b
      checks++
      if (!intact(view, 7)) fail(`${context} initial`, 'decoded binary is not intact')
      await withTimeout(reader.write(plain), 5000, `${context} stream write`)
      await withTimeout(reader.flush(), 5000, `${context} stream flush`)
      checks++
      if (!intact(view, 7)) fail(`${context} write`, 'view changed after stream write')
      const bad = Buffer.from(capture[1])
      bad.fill(0xff, 8)
      transport.emit('data', bad)
      checks++
      if (!intact(view, 7)) fail(`${context} damaged`, 'view changed after damaged block')
      transport.emit('data', capture[1])
      const second = await withTimeout(reader.read(), 5000, `${context} read 2`)
      checks++
      const secondIssue = compareValues(second, makeValue(9))
      if (secondIssue) fail(`${context} second`, secondIssue)
      checks++
      if (copyBuffers) {
        if (view.buffer.byteLength !== view.byteLength) {
          fail(`${context} backing`, `expected exact backing, got ${view.buffer.byteLength}`)
        }
        if (!intact(view, 7)) fail(`${context} next`, 'copied binary changed after next block decode')
      } else if (intact(view, 7)) {
        fail(`${context} next`, 'shared view survived the next block decode')
      }
      checks++
      if (errors.length > 0) fail(`${context} errors`, errors.map((e) => e.message).join('; '))
    } finally {
      try { reader.destroy() } catch {}
    }
  }
}

function makeBlockFragmentNoise (len) {
  const bytes = Buffer.allocUnsafe(len)
  let x = 1
  for (let i = 0; i < len; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    bytes[i] = x >>> 16
  }
  return bytes
}

async function writeSequentialBlocks (Lib, values) {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 1 << 20,
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  sink.on('error', () => {})
  const writer = Lib.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    for (const value of values) {
      await withTimeout(writer.write(value), 5000, 'block-fragment wire write')
      await withTimeout(writer.flush(), 5000, 'block-fragment wire flush')
    }
    return chunks
  } finally {
    try { writer.destroy() } catch {}
    try { sink.destroy() } catch {}
  }
}

function makeCopyBuffersFalseReader (Lib, transport) {
  return Lib.createBlockFrameStream(transport, {
    blockSize: 1 << 20,
    flushInterval: 0,
    packrOptions: { copyBuffers: false },
  })
}

async function feedChunksAndRead (Lib, chunks, count, context) {
  const transport = new EventEmitter()
  transport.write = () => true
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const reader = makeCopyBuffersFalseReader(Lib, transport)
  try {
    const reads = []
    for (let i = 0; i < count; i++) reads.push(reader.read())
    for (const chunk of chunks) transport.emit('data', chunk)
    const values = []
    for (const pending of reads) {
      values.push(await withTimeout(pending, 5000, `${context} read`))
    }
    return { values, errors }
  } finally {
    try { reader.destroy() } catch {}
  }
}

function pendingFragmentOutcome (promise, ms) {
  let timer
  return Promise.race([
    promise.then((value) => value === null ? 'null' : 'value', () => 'reject'),
    new Promise((resolve) => { timer = setTimeout(resolve, ms, 'pending') }),
  ]).finally(() => clearTimeout(timer))
}

async function testBlockCopyBuffersFragments (Old, Candidate) {
  const valueA = { id: 'A', bin: Buffer.from([1, 2, 3, 4, 5]) }
  const valueB = { id: 'B', text: 'hello', bin: Buffer.from('abcdefgh') }
  const valueC = { id: 'C', n: 3 }
  const blocks = await writeSequentialBlocks(Candidate, [valueA, valueB, valueC])
  if (blocks.length !== 3) {
    check('block-fragment wire', false, `expected 3 blocks, got ${blocks.length}`)
    return
  }
  const multiValues = [{ id: 'A', n: 1 }, { id: 'B', text: 'hello' }, { id: 'C', n: 3 }]
  const multiBlocks = await writeSequentialBlocks(Candidate, multiValues)
  if (multiBlocks.length !== 3) {
    check('block-fragment multi wire', false, `expected 3 blocks, got ${multiBlocks.length}`)
    return
  }

  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const split of [1, 2, 3, 4, 5, 6, 7]) {
      const context = `block-fragment header-split=${split} version=${label}`
      try {
        const result = await feedChunksAndRead(
          Lib,
          [blocks[0].subarray(0, split), blocks[0].subarray(split)],
          1,
          context,
        )
        check(`${context} errors`, result.errors.length === 0,
          `got ${result.errors.length} errors: ${result.errors.map((err) => valueText(err)).join(', ')}`)
        const issue = compareValues(result.values[0], valueA)
        check(`${context} value`, !issue, issue || '')
      } catch (err) {
        check(context, false, err)
      }
    }

    const multiContext = `block-fragment multi-block version=${label}`
    try {
      const result = await feedChunksAndRead(
        Lib,
        [Buffer.concat(multiBlocks)],
        3,
        multiContext,
      )
      check(`${multiContext} errors`, result.errors.length === 0,
        `got ${result.errors.length} errors: ${result.errors.map((err) => valueText(err)).join(', ')}`)
      const issue = compareValues(result.values, multiValues)
      check(`${multiContext} values`, !issue, issue || '')
    } catch (err) {
      check(multiContext, false, err)
    }

    const bigValue = { tag: 'big', payload: makeBlockFragmentNoise(2048) }
    const bigBlocks = await writeSequentialBlocks(Candidate, [
      { a: Buffer.from([1, 2, 3, 4]), b: Buffer.from('abcdefgh') },
      bigValue,
    ])
    const retentionContext = `block-fragment retention version=${label}`
    {
      const transport = new EventEmitter()
      transport.write = () => true
      const errors = []
      transport.on('error', (err) => errors.push(err))
      const reader = makeCopyBuffersFalseReader(Lib, transport)
      try {
        const pendingFirst = reader.read()
        transport.emit('data', bigBlocks[0])
        const first = await withTimeout(pendingFirst, 5000, `${retentionContext} first`)
        const expectedFirst = { a: Buffer.from([1, 2, 3, 4]), b: Buffer.from('abcdefgh') }
        const firstIssue = compareValues(first, expectedFirst)
        check(`${retentionContext} first`, !firstIssue, firstIssue || '')
        check(`${retentionContext} shared backing`, first.a instanceof Uint8Array && first.b instanceof Uint8Array &&
          first.a.buffer === first.b.buffer, 'views did not share one block backing')
        const big = bigBlocks[1]
        const partialEnd = big.length - 10
        transport.emit('data', big.subarray(0, 3))
        transport.emit('data', big.subarray(3, 8))
        for (let off = 8; off < partialEnd; off += 37) {
          transport.emit('data', big.subarray(off, Math.min(off + 37, partialEnd)))
        }
        const retainedIssue = compareValues(first, expectedFirst)
        check(`${retentionContext} retained`, !retainedIssue, retainedIssue || '')
        check(`${retentionContext} retained shared backing`, first.a instanceof Uint8Array && first.b instanceof Uint8Array &&
          first.a.buffer === first.b.buffer, 'views did not keep one shared block backing while next block arrived')
        for (let off = partialEnd; off < big.length; off += 3) {
          transport.emit('data', big.subarray(off, Math.min(off + 3, big.length)))
        }
        const second = await withTimeout(reader.read(), 5000, `${retentionContext} second`)
        const secondIssue = compareValues(second, bigValue)
        check(`${retentionContext} second`, !secondIssue, secondIssue || '')
        check(`${retentionContext} errors`, errors.length === 0,
          `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
      } catch (err) {
        check(retentionContext, false, err)
      } finally {
        try { reader.destroy() } catch {}
      }
    }
  }

  const reuseBlocks = await writeSequentialBlocks(Candidate, [
    { id: 1, bin: Buffer.from([9, 8]) },
    { id: 2, bin: Buffer.from([7]) },
    { id: 3, bin: Buffer.from([6]) },
  ])
  const reuseValues = [
    { id: 1, bin: Buffer.from([9, 8]) },
    { id: 2, bin: Buffer.from([7]) },
    { id: 3, bin: Buffer.from([6]) },
  ]
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `block-fragment reusable-buffer blocks version=${label}`
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = makeCopyBuffersFalseReader(Lib, transport)
    try {
      const reuse = Buffer.alloc(Math.max(...reuseBlocks.map((block) => block.length)))
      for (let i = 0; i < reuseBlocks.length; i++) {
        const block = reuseBlocks[i]
        const pending = reader.read()
        block.copy(reuse, 0, 0, block.length)
        transport.emit('data', reuse.subarray(0, block.length))
        reuse.fill(0xaa)
        const value = await withTimeout(pending, 5000, `${context} read[${i}]`)
        const issue = compareValues(value, reuseValues[i])
        check(`${context} value[${i}]`, !issue, issue || '')
      }
      check(`${context} errors`, errors.length === 0,
        `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { reader.destroy() } catch {}
    }
  }
  {
    // 0.2.8 stores chunk references, so reusing a buffer while a block is split
    // between chunks corrupts it; the new frame loop copies partial fragments.
    const context = 'block-fragment reusable-buffer-split version=candidate'
    const splitBlock = reuseBlocks[0]
    const boundaries = [0, 5, 12, splitBlock.length]
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = makeCopyBuffersFalseReader(Candidate, transport)
    try {
      const pending = reader.read()
      const reuse = Buffer.alloc(Math.max(...boundaries.slice(1).map((end, i) => end - boundaries[i])))
      for (let i = 0; i < boundaries.length - 1; i++) {
        const start = boundaries[i]
        const end = boundaries[i + 1]
        splitBlock.copy(reuse, 0, start, end)
        transport.emit('data', reuse.subarray(0, end - start))
        reuse.fill(0x55)
      }
      const value = await withTimeout(pending, 5000, `${context} read`)
      const issue = compareValues(value, reuseValues[0])
      check(`${context} value`, !issue, issue || '')
      check(`${context} errors`, errors.length === 0,
        `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { reader.destroy() } catch {}
    }
  }

  const goodRaw = makeRawBlock([0xa1, 0x62])
  const corruptLz4 = makeRawBlock([0xa1, 0x61])
  corruptLz4.fill(0xff, 8)
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const [variant, chunks] of [
      ['same-chunk', [Buffer.concat([corruptLz4, goodRaw])]],
      ['separate-chunks', [corruptLz4, goodRaw]],
    ]) {
      const context = `block-fragment corrupt-lz4 ${variant} version=${label}`
      try {
        const result = await feedChunksAndRead(Lib, chunks, 1, context)
        check(`${context} errors`, result.errors.length === 0,
          `got ${result.errors.length} errors: ${result.errors.map((err) => valueText(err)).join(', ')}`)
        const issue = compareValues(result.values[0], 'b')
        check(`${context} value`, !issue, issue || '')
      } catch (err) {
        check(context, false, err)
      }
    }
  }

  const badMsgpack = makeRawBlock([0x82, 0xa1])
  const goodMsgpack = makeRawBlock([0xa1, 0x61])
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `block-fragment corrupt-msgpack separate-chunks version=${label}`
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = makeCopyBuffersFalseReader(Lib, transport)
    try {
      transport.emit('data', badMsgpack)
      await new Promise((resolve) => setImmediate(resolve))
      transport.emit('data', goodMsgpack)
      const value = await withTimeout(reader.read(), 5000, `${context} read`)
      const issue = compareValues(value, 'a')
      check(`${context} value`, !issue, issue || '')
      check(`${context} errors`, errors.length === 1 && errors[0] instanceof Error,
        `expected 1 error, got ${errors.length}: ${errors.map((err) => valueText(err)).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { reader.destroy() } catch {}
    }
  }
  {
    const context = 'block-fragment corrupt-msgpack same-chunk version=candidate'
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = makeCopyBuffersFalseReader(Candidate, transport)
    try {
      transport.emit('data', Buffer.concat([badMsgpack, goodMsgpack]))
      const value = await withTimeout(reader.read(), 5000, `${context} read`)
      const issue = compareValues(value, 'a')
      check(`${context} value`, !issue, issue || '')
      check(`${context} errors`, errors.length === 1 && errors[0] instanceof Error,
        `expected 1 error, got ${errors.length}: ${errors.map((err) => valueText(err)).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { reader.destroy() } catch {}
    }
  }

  const hugeHeaders = [
    ['dec-huge', Buffer.from([0xff, 0xff, 0xff, 0x7f, 0x03, 0, 0, 0])],
    ['comp-huge', Buffer.from([0x02, 0, 0, 0, 0xff, 0xff, 0xff, 0x7f])],
  ]
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    for (const [hname, header] of hugeHeaders) {
      for (const [variant, chunks] of [
        ['same-chunk', [Buffer.concat([header, goodRaw])]],
        ['split', [header.subarray(0, 3), header.subarray(3, 7), header.subarray(7), goodRaw.subarray(0, 5), goodRaw.subarray(5)]],
      ]) {
        const context = `block-fragment huge-header=${hname} ${variant} version=${label}`
        try {
          const result = await feedChunksAndRead(Lib, chunks, 1, context)
          check(`${context} errors`, result.errors.length === 0,
            `got ${result.errors.length} errors: ${result.errors.map((err) => valueText(err)).join(', ')}`)
          const issue = compareValues(result.values[0], 'b')
          check(`${context} value`, !issue, issue || '')
        } catch (err) {
          check(context, false, err)
        }
      }
    }
  }

  const errorValue = { id: 'frag-error', bin: Buffer.from([1, 2, 3, 4]) }
  const errorBlocks = await writeSequentialBlocks(Candidate, [errorValue])
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `block-fragment transport-error version=${label}`
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = makeCopyBuffersFalseReader(Lib, transport)
    try {
      const wire = errorBlocks[0]
      transport.emit('data', wire.subarray(0, 5))
      transport.emit('error', new Error('transport-error'))
      transport.emit('data', wire.subarray(5))
      const first = await withTimeout(reader.read(), 5000, `${context} read`)
      const issue = compareValues(first, errorValue)
      check(`${context} value`, !issue, issue || '')
      check(`${context} errors`, errors.length === 1 && errors[0] instanceof Error && errors[0].message === 'transport-error',
        `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { reader.destroy() } catch {}
    }
  }

  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `block-fragment destroy-mid-fragment version=${label}`
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = makeCopyBuffersFalseReader(Lib, transport)
    try {
      const pending = reader.read()
      const wire = errorBlocks[0]
      transport.emit('data', wire.subarray(0, 5))
      reader.destroy()
      transport.emit('data', wire.subarray(5))
      const outcome = await pendingFragmentOutcome(pending, 60)
      check(`${context} pending`, outcome === 'pending', `expected pending, got ${outcome}`)
      check(`${context} errors`, errors.length === 0,
        `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      try { reader.destroy() } catch {}
    }
  }
}

function pendingCheck (promise, ms) {
  let timer
  return Promise.race([
    promise.then(() => 'settled', () => 'settled'),
    new Promise((resolve) => { timer = setTimeout(resolve, ms, 'pending') }),
  ]).finally(() => clearTimeout(timer))
}

class RejectReadExt {
  constructor (n) {
    this.n = n
  }
}

function registerRejectReadExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: RejectReadExt,
    type: 46,
    write (value) {
      return value.n
    },
    read (value) {
      throw new Error(`review reject ${value}`)
    },
  })
}

async function testReviewConsumeChunkErrorListener (Old, Candidate) {
  registerRejectReadExtension(Old)
  registerRejectReadExtension(Candidate)
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const blocks = await writeSequentialBlocks(Lib, ['a', new RejectReadExt(9), 'b', 'c'])
    if (blocks.length !== 4) {
      check(`review=consume-chunk-error-listener version=${label} wire`, false,
        `expected 4 blocks, got ${blocks.length}`)
      continue
    }
    for (const copyBuffers of [true, false]) {
      for (const rest of ['block-boundary', 'inside-block']) {
        const context = `review=consume-chunk-error-listener version=${label} copyBuffers=${copyBuffers} rest=${rest}`
        const transport = new EventEmitter()
        transport.write = () => true
        const errors = []
        transport.on('error', (err) => {
          errors.push(err)
          throw err
        })
        const reader = Lib.createBlockFrameStream(transport, {
          blockSize: 1 << 20,
          flushInterval: 0,
          packrOptions: { copyBuffers },
        })
        try {
          let firstChunk
          let secondChunk
          if (rest === 'block-boundary') {
            firstChunk = Buffer.concat(blocks.slice(0, 3))
            secondChunk = blocks[3]
          } else {
            const cut = blocks[2].length - 4
            firstChunk = Buffer.concat([blocks[0], blocks[1], blocks[2].subarray(0, cut)])
            secondChunk = Buffer.concat([blocks[2].subarray(cut), blocks[3]])
          }
          let thrown = null
          try {
            transport.emit('data', firstChunk)
          } catch (err) {
            thrown = err
          }
          checks++
          if (!(thrown instanceof Error) || thrown.message !== 'review reject 9') {
            fail(`${context} throw`, `expected thrown rejection error, got ${valueText(thrown)}`)
          }
          const first = await withTimeout(reader.read(), 1000, `${context} first read`)
          checks++
          if (first !== 'a') fail(`${context} first`, `expected 'a', got ${valueText(first)}`)
          const beforeNext = reader.read()
          const state = await pendingCheck(beforeNext, 30)
          check(`${context} retained until next chunk`, state === 'pending', `got ${state}`)
          let secondThrown = null
          try {
            transport.emit('data', secondChunk)
          } catch (err) {
            secondThrown = err
          }
          checks++
          if (secondThrown) fail(`${context} second throw`, `${secondThrown.name}: ${secondThrown.message}`)
          const second = await withTimeout(beforeNext, 1000, `${context} second read`)
          const third = await withTimeout(reader.read(), 1000, `${context} third read`)
          const issue = compareValues([first, second, third], ['a', 'b', 'c'])
          check(`${context} values`, !issue, issue || '')
          check(`${context} errors`, errors.length === 1 && errors[0] instanceof Error &&
            errors[0].message === 'review reject 9',
          `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
        } catch (err) {
          check(context, false, err)
        } finally {
          try { reader.destroy() } catch {}
        }
      }
    }
  }
}

class FalsyReadExt {}
let falsyReadThrow

function registerFalsyReadExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: FalsyReadExt,
    type: 49,
    write () {
      return 1
    },
    read () {
      throw falsyReadThrow
    },
  })
}

async function testReviewFalsyReadThrow (Old, Candidate) {
  registerFalsyReadExtension(Old)
  registerFalsyReadExtension(Candidate)
  const values = [
    ['undefined', undefined],
    ['null', null],
    ['zero', 0],
  ]
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    let badWire
    let tailWire
    try {
      badWire = await writeBlockValuesWithOptions(Lib, {}, ['a', new FalsyReadExt()])
      tailWire = await writeBlockWithOptions(Lib, {}, 'tail')
    } catch (err) {
      check(`review=falsy-read-throw version=${label} wire`, false, err)
      continue
    }
    for (const [valueLabel, thrownValue] of values) {
      for (const copyBuffers of [true, false]) {
        falsyReadThrow = thrownValue
        const context = `review=falsy-read-throw version=${label} value=${valueLabel} copyBuffers=${copyBuffers}`
        const transport = new EventEmitter()
        transport.write = () => true
        const errors = []
        transport.on('error', (err) => errors.push(err))
        const reader = Lib.createBlockFrameStream(transport, {
          blockSize: 1 << 20,
          flushInterval: 0,
          packrOptions: { copyBuffers },
        })
        try {
          const pending = [reader.read(), reader.read()]
          transport.emit('data', badWire)
          const first = await withTimeout(pending[0], 1000, `${context} first`)
          const second = await withTimeout(pending[1], 1000, `${context} second`)
          check(`${context} values`, first === 'a' && second === null,
            `got ${valueText(first)}, ${valueText(second)}`)
          check(`${context} error`, errors.length === 1 && Object.is(errors[0], thrownValue),
            `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
          transport.emit('data', tailWire)
          const tail = await withTimeout(reader.read(), 1000, `${context} tail`)
          check(`${context} recovery`, tail === 'tail', `got ${valueText(tail)}`)
        } catch (err) {
          check(context, false, err)
        } finally {
          try { reader.destroy() } catch {}
        }
      }
    }
  }
  falsyReadThrow = undefined
}

function testReviewPutArrayReadsOnce (Old, Candidate) {
  const cases = [
    ['ints', [1, 2, 3]],
    ['floats', [1.5, 2.5]],
    ['num-then-str', [1, 2, 'x', 3, 4]],
    ['num-then-str-end', [1, 'x']],
    ['strs', ['a', 'b']],
    ['str-then-num', ['a', 1, 2]],
    ['objects', [{ a: 1 }, { a: 2 }]],
    ['single-num', [7]],
  ]
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const writer = new Lib({ options: { copyBuffers: true } })
    const reader = new Lib({ options: { copyBuffers: true } })
    try {
      for (const [name, value] of cases) {
        const context = `review=put-array-once version=${label} case=${name}`
        const log = []
        const proxy = new Proxy(value, {
          get (target, key, receiver) {
            if (typeof key === 'string' && /^(0|[1-9][0-9]*)$/.test(key)) log.push(key)
            return Reflect.get(target, key, receiver)
          },
        })
        let frame
        try {
          frame = writer.serialize(proxy)
        } catch (err) {
          check(context, false, err)
          continue
        }
        if (frame instanceof Error) {
          check(context, false, frame)
          continue
        }
        const got = reader.deserialize(frame)
        if (got instanceof Error) {
          check(context, false, got)
          continue
        }
        const issue = compareValues(got, value)
        check(`${context} value`, !issue, issue || '')
        const expectedReads = Array.from({ length: value.length }, (_, i) => String(i)).join(',')
        check(`${context} reads`, log.join(',') === expectedReads,
          `expected [${expectedReads}], got [${log.join(',')}]`)
      }
      {
        const context = `review=put-array-once version=${label} case=alternating-getter`
        let calls = 0
        const value = [0, 'x']
        Object.defineProperty(value, 1, {
          enumerable: true,
          get () { return ++calls % 2 ? 's' : 5 },
        })
        let frame
        try {
          frame = writer.serialize(value)
        } catch (err) {
          check(context, false, err)
          continue
        }
        if (frame instanceof Error) {
          check(context, false, frame)
          continue
        }
        const got = reader.deserialize(frame)
        if (got instanceof Error) {
          check(context, false, got)
          continue
        }
        const issue = compareValues(got, [0, 's'])
        check(`${context} value`, !issue, issue || '')
        check(`${context} reads`, calls === 1, `expected 1 read, got ${calls}`)
      }
    } finally {
      try { writer.destroy && writer.destroy() } catch {}
      try { reader.destroy && reader.destroy() } catch {}
    }
  }
}

class QueueReuseExt {
  constructor (n) {
    this.n = n
  }
}

let queueReuseHook = () => {}

function registerQueueReuseExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: QueueReuseExt,
    type: 47,
    write (value) {
      return value.n
    },
    read (value) {
      queueReuseHook(value)
      return new QueueReuseExt(value)
    },
  })
}

async function testReviewQueuedChunkCopy (Candidate) {
  registerQueueReuseExtension(Candidate)
  const chunks = await writeSequentialBlocks(Candidate, [
    { p: new QueueReuseExt(1), t: 'x' },
    'inner',
    'wrong',
  ])
  if (chunks.length !== 3 || chunks[1].length !== chunks[2].length) {
    check('review=queued-chunk-copy wire', false,
      `chunks=${chunks.length} lengths=${chunks.map((chunk) => chunk.length).join(',')}`)
    return
  }
  for (const copyBuffers of [true, false]) {
    const context = `review=queued-chunk-copy copyBuffers=${copyBuffers}`
    const transport = new EventEmitter()
    transport.write = () => true
    const errors = []
    transport.on('error', (err) => errors.push(err))
    const reader = Candidate.createBlockFrameStream(transport, {
      blockSize: 1 << 20,
      flushInterval: 0,
      packrOptions: { copyBuffers },
    })
    const reuse = Buffer.alloc(chunks[1].length)
    try {
      let fired = false
      queueReuseHook = () => {
        if (fired) return
        fired = true
        chunks[1].copy(reuse)
        transport.emit('data', reuse)
        chunks[2].copy(reuse)
      }
      transport.emit('data', chunks[0])
      queueReuseHook = () => {}
      check(`${context} hook`, fired, 'read callback did not run')
      const outer = await withTimeout(reader.read(), 1000, `${context} outer`)
      const outerIssue = compareValues(outer, { p: new QueueReuseExt(1), t: 'x' })
      check(`${context} outer value`, !outerIssue, outerIssue || '')
      const inner = await withTimeout(reader.read(), 1000, `${context} inner`)
      check(`${context} inner`, inner === 'inner', `got ${valueText(inner)}`)
      check(`${context} errors`, errors.length === 0,
        `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
    } catch (err) {
      check(context, false, err)
    } finally {
      queueReuseHook = () => {}
      try { reader.destroy() } catch {}
    }
  }
}

class DestroyActiveExt {
  constructor (n) {
    this.n = n
  }
}

let destroyActiveHook = () => {}

function registerDestroyActiveExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension({
    Class: DestroyActiveExt,
    type: 48,
    write (value) {
      return value.n
    },
    read (value) {
      destroyActiveHook(value)
      return new DestroyActiveExt(value)
    },
  })
}

async function testReviewDestroyActiveCore (Candidate) {
  registerDestroyActiveExtension(Candidate)
  const context = 'review=destroy-active-core'
  let wire
  try {
    wire = await writeBlockValuesWithOptions(Candidate, {}, [new DestroyActiveExt(1), { last: 1 }])
  } catch (err) {
    check(`${context} wire`, false, err)
    return
  }
  const drainers = [
    new Candidate({ options: { copyBuffers: true } }),
    new Candidate({ options: { copyBuffers: true } }),
  ]
  let thief = null
  let reader = null
  const transport = new EventEmitter()
  transport.write = () => true
  const errors = []
  transport.on('error', (err) => errors.push(err))
  try {
    for (const drainer of drainers) drainer.serialize({ drain: 1 })
    reader = Candidate.createBlockFrameStream(transport, {
      blockSize: 1 << 20,
      flushInterval: 0,
      packrOptions: { copyBuffers: true },
    })
    destroyActiveHook = () => {
      reader.destroy()
      thief = new Candidate({ options: { copyBuffers: true } })
      thief.serialize({ thief: 1 })
    }
    transport.emit('data', wire)
    destroyActiveHook = () => {}
    const first = await withTimeout(reader.read(), 1000, `${context} first`)
    const second = await withTimeout(reader.read(), 1000, `${context} second`)
    const firstIssue = compareValues(first, new DestroyActiveExt(1))
    const secondIssue = compareValues(second, { last: 1 })
    check(`${context} first`, !firstIssue, firstIssue || '')
    check(`${context} second`, !secondIssue, secondIssue || '')
    check(`${context} errors`, errors.length === 0,
      `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
  } catch (err) {
    check(context, false, err)
  } finally {
    destroyActiveHook = () => {}
    try { reader && reader.destroy() } catch {}
    try { thief && thief.destroy && thief.destroy() } catch {}
    for (const drainer of drainers) {
      try { drainer.destroy && drainer.destroy() } catch {}
    }
  }
}

async function testReviewNestedWriteVPrefix (Candidate) {
  const context = 'review=nested-writev-prefix'
  const transport = new PassThrough({ highWaterMark: 1 << 20 })
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const stream = Candidate.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  let nested = null
  try {
    await withTimeout(stream.write({
      a: 1,
      get g () {
        nested = stream.writeV([{ p: 1 }, { p: 2 }, { bad: Symbol('nested writeV') }])
        nested.catch(() => {})
        return 2
      },
    }), 1000, `${context} outer write`)
    const outcome = await settleWithTimeout(nested, 1000, `${context} nested writeV`)
    check(`${context} rejected`,
      outcome.state === 'rejected' && outcome.error instanceof Error &&
        outcome.error.message === 'Unknown type: symbol',
      `got ${outcome.state}${outcome.error ? ` ${outcome.error.message}` : ''}`)
    await withTimeout(stream.flush(), 1000, `${context} flush`)
    const values = await withTimeout(stream.readV(3), 1000, `${context} readV`)
    const issue = compareValues(values, [{ a: 1, g: 2 }, { p: 1 }, { p: 2 }])
    check(`${context} values`, !issue, issue || '')
    check(`${context} errors`, errors.length === 0,
      `got ${errors.length} errors: ${errors.map((err) => valueText(err)).join(', ')}`)
  } catch (err) {
    check(context, false, err)
  } finally {
    try { stream.destroy() } catch {}
    try { transport.destroy() } catch {}
  }
}

function testReviewFloatLaneGrowth (Old, Candidate) {
  const value = Array.from({ length: 6000 }, (_, i) => i % 2 === 0 ? i + 0.25 : -(i + 0.5))
  for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
    const context = `review=float-lane-growth version=${label}`
    const writer = new Lib({ options: { copyBuffers: true } })
    const reader = new Lib({ options: { copyBuffers: true } })
    try {
      const frame = writer.serialize(value)
      if (frame instanceof Error) {
        check(context, false, frame)
        continue
      }
      const got = reader.deserialize(frame)
      if (got instanceof Error) {
        check(context, false, got)
        continue
      }
      const issue = compareValues(got, value)
      check(`${context} value`, !issue, issue || '')
    } catch (err) {
      check(context, false, err)
    } finally {
      try { writer.destroy && writer.destroy() } catch {}
      try { reader.destroy && reader.destroy() } catch {}
    }
  }
}

function testFloatRuns (Old, Candidate) {
  const run = (n) => Array.from({ length: n }, (_, i) => i + 0.5)
  const mapValue = new Map([
    [1, [1, ...run(16)]],
    [2, 'tail'],
    [3, [...run(17), 'x']],
    [4, 7],
  ])
  const mapExpected = {
    1: [1, ...run(16)],
    2: 'tail',
    3: [...run(17), 'x'],
    4: 7,
  }
  const cases = []
  for (const n of [15, 16, 17]) {
    cases.push(
      [`alone-${n}`, run(n)],
      [`after-int-${n}`, [7, ...run(n)]],
      [`after-null-${n}`, [null, ...run(n)]],
      [`after-false-${n}`, [false, ...run(n)]],
      [`after-true-${n}`, [true, ...run(n)]]
    )
  }
  cases.push(
    ['after-uint-16', [300, ...run(16)]],
    ['leading-scalar-runs', [1.5, null, ...run(16), true, ...run(17)]],
    ['two-runs-null', [...run(16), null, ...run(16)]],
    ['two-runs-string', [...run(17), 'x', ...run(16), 'tail']],
    ['nested-object-fields', {
      before: 1,
      list: [2, ...run(17), 'tail'],
      after: 'more',
      inner: { values: [...run(16), 3], tail: 4 },
      last: null,
    }],
    ['integer-key-map', mapValue, mapExpected],
    ['integer-key-object', { 10: [1, ...run(16)], 20: 'tail', 30: [...run(17), 'x'], 40: 7 }]
  )
  for (const copyBuffers of [true, false]) {
    const opts = { options: { copyBuffers } }
    const oldBase = new Old(opts)
    const oldWrite = new Old(opts)
    const oldRead = new Old(opts)
    const newBase = new Candidate(opts)
    const newWrite = new Candidate(opts)
    const newRead = new Candidate(opts)
    try {
      for (const [name, value, expectedValue = value] of cases) {
        const base = `feature=floatRuns copyBuffers=${copyBuffers} case=${name}`
        const expected = runPair(oldBase, oldBase, value)
        checks++
        if (expected.stage !== 'value') {
          fail(`${base} old`, `${expected.stage}: ${valueText(expected.error || expected.value)}`)
          continue
        }
        let issue = compareValues(expected.value, expectedValue)
        if (issue) fail(`${base} old`, issue)
        for (const [direction, actual] of [
          ['old->new', runPair(oldWrite, newRead, value)],
          ['new->old', runPair(newWrite, oldRead, value)],
          ['new->new', runPair(newBase, newBase, value)],
        ]) {
          checks++
          issue = outcomeDiff(actual, expected)
          if (issue) {
            fail(`${base} direction=${direction}`, issue)
            continue
          }
          const valueIssue = compareValues(actual.value, expectedValue)
          if (valueIssue) fail(`${base} direction=${direction}`, valueIssue)
        }
      }
    } finally {
      for (const serializer of [oldBase, oldWrite, oldRead, newBase, newWrite, newRead]) {
        try { serializer.destroy && serializer.destroy() } catch {}
      }
    }
  }
  const floatToken = (v) => {
    const b = Buffer.alloc(9)
    b[0] = 0xcb
    b.writeDoubleBE(v, 1)
    return b
  }
  const header = mpArrayHeader(16)
  const cutPayload = Buffer.concat([header, ...run(16).map(floatToken)]).subarray(0, header.length + 8 * 9 + 5)
  const overclaimPayload = Buffer.concat([mpArrayHeader(20), ...run(16).map(floatToken)])
  const badFrames = [
    ['cut-mid-float', makeFrame(cutPayload)],
    ['array-overclaim', makeFrame(overclaimPayload)],
  ]
  const validValue = [0, ...run(16), 'tail']
  for (const copyBuffers of [true, false]) {
    const opts = { options: { copyBuffers } }
    const oldReader = new Old(opts)
    const serializer = new Candidate(opts)
    try {
      const validFrame = serializer.serialize(validValue)
      if (validFrame instanceof Error) {
        fail(`feature=floatRuns truncated copyBuffers=${copyBuffers} serialize`, validFrame)
        continue
      }
      for (const [name, badFrame] of badFrames) {
        const context = `feature=floatRuns truncated copyBuffers=${copyBuffers} case=${name}`
        const expected = syncOutcome(() => oldReader.deserialize(badFrame))
        checks++
        if (expected.stage !== 'throw') {
          fail(`${context} old`, expected.stage === 'value' ? `decoded ${valueText(expected.value)}` : `${expected.stage}: ${valueText(expected.error)}`)
        }
        const actual = syncOutcome(() => serializer.deserialize(badFrame))
        checks++
        const issue = outcomeDiff(actual, expected)
        if (issue) fail(context, issue)
        checks++
        const recovered = syncOutcome(() => serializer.deserialize(validFrame))
        if (recovered.stage !== 'value') {
          fail(`${context} recovery`, `${recovered.stage}: ${valueText(recovered.error || recovered.value)}`)
        } else {
          const recoveryIssue = compareValues(recovered.value, validValue)
          if (recoveryIssue) fail(`${context} recovery`, recoveryIssue)
        }
      }
    } finally {
      try { oldReader.destroy && oldReader.destroy() } catch {}
      try { serializer.destroy && serializer.destroy() } catch {}
    }
  }
}

async function testReviewCoreFixes (Old, Candidate) {
  testReviewViewShapeGrowth(Old, Candidate)
  await testReviewBlockStreamIsolation(Old, Candidate)
  await testReviewBlockCopyBuffersGrowth(Old, Candidate)
  await testReviewBlockDestroyRead(Old, Candidate)
  await testReviewNestedFalsyThrow(Old, Candidate)
  registerNonInverseExtension(Candidate)
  await runReviewNestedNonInverse('write', 'review=block-nested-non-inverse mode=write version=candidate')
  await runReviewNestedNonInverse('writeV', 'review=block-nested-non-inverse mode=writeV version=candidate')
  await testReviewBlockReentry(Old, Candidate)
  await runReviewSyncPeer('review=block-sync-peer version=candidate')
  await testReviewFrameErrorValue(Old, Candidate)
  await testReviewConsumeChunkErrorListener(Old, Candidate)
  await testReviewFalsyReadThrow(Old, Candidate)
  testReviewPutArrayReadsOnce(Old, Candidate)
  await testReviewQueuedChunkCopy(Candidate)
  await testReviewDestroyActiveCore(Candidate)
  await testReviewNestedWriteVPrefix(Candidate)
  testReviewFloatLaneGrowth(Old, Candidate)
}

async function testReviewBlockMixedFastPaths (Old, Candidate) {
  const scalarRec = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['f' + i, [0, 200, 70000, -5][i % 4]]))
  const values = [
    [Buffer.from('a'), 5, 0, 0, 0, 0],
    ...Array.from({ length: 20 }, () => 0),
    'tail',
    [Buffer.from('a'), 100000, Buffer.alloc(200000)],
    [1.5, 2.25, 3.5, 'x', null],
    ['x'.repeat(300), 'short', 'y'.repeat(300), 'tail', 7],
    [9007199254740993n, -9007199254740993n, 1, 'tail'],
    [Buffer.alloc(5000, 1), 'tail', 7, Buffer.alloc(4096, 2), null],
    scalarRec,
    scalarRec,
  ]
  const readAll = async (Reader, wire) => {
    const receive = new PassThrough({ highWaterMark: 1 << 20 })
    let sourceError = null
    receive.on('error', (err) => { if (!sourceError) sourceError = err })
    const reader = Reader.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0 })
    try {
      receive.write(wire)
      if (sourceError) throw sourceError
      const got = await withTimeout(reader.readV(values.length), 5000, 'block mixed read')
      if (sourceError) throw sourceError
      return got
    } finally {
      try { reader.destroy && reader.destroy() } catch {}
      try { receive.destroy() } catch {}
    }
  }
  for (const [direction, Writer, Reader] of [
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
  ]) {
    const context = `feature=reviewBlockMixed direction=${direction}`
    try {
      const wire = await writeBlockValuesWithOptions(Writer, {}, values)
      const got = await readAll(Reader, wire)
      check(`${context} length`, got.length === values.length, `expected ${values.length}, got ${got.length}`)
      for (let i = 0; i < Math.min(got.length, values.length); i++) {
        const issue = compareValues(got[i], values[i])
        check(`${context} value=${i}`, !issue, issue)
      }
    } catch (err) {
      fail(context, `${err.name}: ${err.message}`)
    }
  }
}

async function testReviewSlotGeneration (Candidate) {
  const keyA = Buffer.alloc(70000, 0x61)
  const keyB = Buffer.alloc(70000, 0x62)
  const keyC = Buffer.alloc(70000, 0x63)
  const keyD = Buffer.alloc(70000, 0x64)
  const def = (slot, first, second, v1, v2) => Buffer.concat([
    Buffer.from([0xd4, 0x72, 0x40 | slot, 0x92]),
    msgpackStr32(first), msgpackStr32(second), Buffer.from([v1, v2]),
  ])
  const ref = (slot, v1, v2) => Buffer.from([0x40 | slot, v1, v2])
  const badRegexExt = Buffer.from([0xd4, 0x78, 0x00, 0x92, 0xa1, 0x5b, 0xa0])
  const transport = new EventEmitter()
  transport.write = () => true
  transport.end = () => {}
  transport.destroy = () => {}
  const errors = []
  transport.on('error', (err) => errors.push(err))
  const reader = Candidate.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20))
  const context = 'feature=reviewSlotGeneration'
  try {
    transport.emit('data', makeRawBlock(def(0, keyA, keyB, 1, 2)))
    await pause()
    const first = await withTimeout(reader.read(), 5000, `${context} first`)
    check(`${context} firstKeys`,
      first && first[keyA.toString()] === 1 && first[keyB.toString()] === 2 && Object.keys(first).length === 2,
      `got ${valueText(first)}`)

    transport.emit('data', makeRawBlock(Buffer.from([0x92, ...badRegexExt, ...def(0, keyC, keyD, 5, 6)])))
    await pause()
    check(`${context} hostError`, errors.length > 0, 'expected invalid RegExp error from block reader')
    transport.emit('data', makeRawBlock(ref(0, 7, 8)))
    await pause()
    const got = await withTimeout(reader.read(), 5000, `${context} ref`)
    check(`${context} refreshedKeys`,
      got && got[keyC.toString()] === 7 && got[keyD.toString()] === 8 && Object.keys(got).length === 2,
      `got ${valueText(got)}`)
  } catch (err) {
    fail(context, `${err.name}: ${err.message}`)
  } finally {
    try { reader.destroy && reader.destroy() } catch {}
  }
}

function testReviewClearPrevious (Candidate) {
  const nsA = nextNamespace('clearprev-a')
  const nsB = nextNamespace('clearprev-b')
  const created = []
  const make = (namespace) => {
    const instance = new Candidate({ namespace, options: { copyBuffers: true } })
    created.push(instance)
    return instance
  }
  const context = 'feature=reviewClearPrevious'
  const core = Core.createInstance()
  try {
    const frameA = make(nsA).serializeWithDictionary({ aa: 1, bb: 2 })
    const frameB = make(nsB).serializeWithDictionary({ cc: 11, dd: 12 })
    const frameC = created[1].serializeWithDictionary({ ee: 21, ff: 22 })
    const frameBC = created[1].serializeWithDictionary([{ ee: 21, ff: 22 }, { cc: 11, dd: 12 }])
    if ([frameA, frameB, frameC, frameBC].some((frame) => frame instanceof Error || !frame)) {
      fail(context, 'dictionary serialization failed')
      return
    }
    const pathA = structuresFilePath(nsA)
    const pathB = structuresFilePath(nsB)
    if (!pathA || !pathB) {
      fail(context, 'missing SharedStructures.data')
      return
    }
    const rawA = fs.readFileSync(pathA)
    const rawB = fs.readFileSync(pathB)
    check(`${context} loadA`, core.dictLoad(rawA) === 0, 'dictLoad A failed')
    const first = core.decodeValue(Buffer.from(frameA), true, 'dict')
    check(`${context} first`, first.status === 0 && !compareValues(first.value, { aa: 1, bb: 2 }),
      first.status !== 0 ? `status ${first.status}` : compareValues(first.value, { aa: 1, bb: 2 }))
    check(`${context} loadB`, core.dictLoad(rawB) === 0, 'dictLoad B failed')
    const got = core.decodeValue(Buffer.from(frameBC), true, 'dict', true)
    const expected = [{ ee: 21, ff: 22 }, { aa: 11, bb: 12 }]
    check(`${context} reloaded`,
      got.status === 0 && !compareValues(got.value, expected),
      got.status !== 0 ? `status ${got.status}` : compareValues(got.value, expected))
  } catch (err) {
    fail(context, `${err.name}: ${err.message}`)
  } finally {
    Core.releaseInstance(core)
    for (const instance of created) { try { instance.destroy && instance.destroy() } catch {} }
    cleanupNamespace(nsA)
    cleanupNamespace(nsB)
  }
}

// ---- core wide/extension fast paths ----

function syncOutcome (fn) {
  try {
    return { stage: 'value', value: fn() }
  } catch (err) {
    return { stage: 'throw', error: err }
  }
}

function dictionaryOutcome (WriterLib, ReaderLib, namespace, value) {
  const options = { namespace, options: { copyBuffers: true } }
  let frame
  try {
    frame = new WriterLib(options).serializeWithDictionary(value)
  } catch (err) {
    return { stage: 'serialize-throw', error: err }
  }
  if (frame instanceof Error) return { stage: 'serialize-return-error', error: frame }
  try {
    const got = new ReaderLib(options).deserializeWithDictionary(frame)
    if (got instanceof Error) return { stage: 'deserialize-return-error', error: got }
    return { stage: 'value', value: got }
  } catch (err) {
    return { stage: 'deserialize-throw', error: err }
  }
}

async function frameOutcome (WriterLib, ReaderLib, value, context) {
  let wire
  try {
    wire = await writeFrameValue(WriterLib, value, context)
  } catch (err) {
    return { stage: 'write-throw', error: err }
  }
  try {
    return { stage: 'value', value: await readFrameValue(ReaderLib, wire, context) }
  } catch (err) {
    return { stage: 'read-throw', error: err }
  }
}

async function blockOutcome (WriterLib, ReaderLib, value) {
  let wire
  try {
    wire = await writeBlockWithOptions(WriterLib, {}, value)
  } catch (err) {
    return { stage: 'write-throw', error: err }
  }
  const read = await readBlockWithOptions(ReaderLib, {}, wire)
  if (read.error) return { stage: 'read-throw', error: read.error }
  if (read.value instanceof Error) return { stage: 'read-return-error', error: read.value }
  return { stage: 'value', value: read.value }
}

async function rawFrameOutcome (Lib, wire) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  let sourceError = null
  receive.on('error', (err) => { if (!sourceError) sourceError = err })
  const serializer = new Lib()
  const stream = Lib.createFrameStream(serializer, receive)
  try {
    receive.write(wire)
    if (sourceError) return { stage: 'throw', error: sourceError }
    try {
      const value = await withTimeout(stream.read(), 5000, 'raw FrameStream read')
      if (sourceError) return { stage: 'throw', error: sourceError }
      if (value instanceof Error) return { stage: 'throw', error: value }
      return { stage: 'value', value }
    } catch (err) {
      return { stage: 'throw', error: sourceError || err }
    }
  } finally {
    try { stream.destroy && stream.destroy() } catch {}
    try { serializer.destroy && serializer.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

async function rawBlockOutcome (Lib, payload) {
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  const sourceErrors = []
  receive.on('error', (err) => sourceErrors.push(err))
  const stream = Lib.createBlockFrameStream(receive, { blockSize: 1 << 20, flushInterval: 0 })
  try {
    receive.write(makeRawBlock(payload))
    await new Promise((resolve) => setImmediate(resolve))
    receive.write(makeRawBlock([0xa1, 0x62]))
    try {
      const value = await withTimeout(stream.read(), 5000, 'raw BlockFrameStream read')
      if (value instanceof Error) return { stage: 'value', value: [`returned-error:${value.name}`, sourceErrors.length] }
      return { stage: 'value', value: [value, sourceErrors.length] }
    } catch (err) {
      return { stage: 'value', value: [`rejected:${err.name}`, sourceErrors.length] }
    }
  } finally {
    try { stream.destroy && stream.destroy() } catch {}
    try { receive.destroy() } catch {}
  }
}

function structuresFilePath (namespace) {
  for (const root of STORAGE_ROOTS) {
    const file = path.join(root, namespace, 'SharedStructures.data')
    if (fs.existsSync(file)) return file
  }
  return null
}

function copyStructuresFile (fromNamespace, toNamespace) {
  const source = structuresFilePath(fromNamespace)
  if (!source) throw new Error(`missing SharedStructures.data for ${fromNamespace}`)
  const root = path.dirname(path.dirname(source))
  const target = path.join(root, toNamespace, 'SharedStructures.data')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(source, target)
}

function readDictionaryOutcome (out, name, reader, frame) {
  const outcome = syncOutcome(() => reader.deserializeWithDictionary(frame))
  if (outcome.stage === 'value' && outcome.value instanceof Error) {
    out.push({ name, outcome: { stage: 'return-error', error: outcome.value } })
  } else {
    out.push({ name, outcome })
  }
}

function wideScenarioKeys () {
  return ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => c.repeat(70000))
}

function compareDictionaryScenarios (context, expected, actual) {
  checks++
  if (expected.stage !== 'values' || actual.stage !== 'values') {
    fail(context, `expected stage values (${expected.stage}${expected.error ? `: ${valueText(expected.error)}` : ''}), got ${actual.stage}${actual.error ? `: ${valueText(actual.error)}` : ''}`)
    return
  }
  if (expected.reads.length !== actual.reads.length) {
    fail(context, `read count expected ${expected.reads.length}, got ${actual.reads.length}`)
    return
  }
  for (let i = 0; i < expected.reads.length; i++) {
    checks++
    const expectedRead = expected.reads[i]
    const actualRead = actual.reads[i]
    if (expectedRead.name !== actualRead.name) {
      fail(`${context} name[${i}]`, `expected ${expectedRead.name}, got ${actualRead.name}`)
      continue
    }
    const issue = outcomeDiff(actualRead.outcome, expectedRead.outcome)
    if (issue) fail(`${context} ${expectedRead.name}`, issue)
  }
}

function wideDictionaryReloadScenario (Lib, prefix) {
  const [keyA, keyB, keyC, keyD, keyE, keyF] = wideScenarioKeys()
  const valueA = { [keyA]: 1, [keyB]: 2 }
  const valueB = { [keyC]: 11, [keyD]: 12 }
  const valueC = { [keyE]: 21, [keyF]: 22 }
  const nsA = nextNamespace(`${prefix}-a`)
  const nsB = nextNamespace(`${prefix}-b`)
  const nsN = nextNamespace(`${prefix}-n`)
  const created = []
  const make = (options) => {
    const instance = new Lib(options)
    created.push(instance)
    return instance
  }
  try {
    const options = (namespace) => ({ namespace, options: { copyBuffers: true } })
    const writerA = make(options(nsA))
    const frameA = writerA.serializeWithDictionary(valueA)
    if (frameA instanceof Error) return { stage: 'serialize-error', error: frameA }
    copyStructuresFile(nsA, nsN)
    const live = make(options(nsN))
    const reads = []
    readDictionaryOutcome(reads, 'readA-live', live, frameA)
    const writerB = make(options(nsB))
    const frameB = writerB.serializeWithDictionary(valueB)
    const frameC = writerB.serializeWithDictionary(valueC)
    const frameBC = writerB.serializeWithDictionary([valueB, valueC])
    for (const frame of [frameB, frameC, frameBC]) {
      if (frame instanceof Error) return { stage: 'serialize-error', error: frame }
    }
    copyStructuresFile(nsB, nsN)
    readDictionaryOutcome(reads, 'readBC-live', live, frameBC)
    readDictionaryOutcome(reads, 'readB-live', live, frameB)
    copyStructuresFile(nsA, nsN)
    const fresh = make(options(nsN))
    readDictionaryOutcome(reads, 'readA-fresh', fresh, frameA)
    copyStructuresFile(nsB, nsN)
    readDictionaryOutcome(reads, 'readBC-fresh', fresh, frameBC)
    readDictionaryOutcome(reads, 'readB-fresh', fresh, frameB)
    return { stage: 'values', reads }
  } catch (err) {
    return { stage: 'throw', error: err }
  } finally {
    for (const instance of created) {
      try { if (typeof instance.destroy === 'function') instance.destroy() } catch {}
    }
    cleanupNamespace(nsA)
    cleanupNamespace(nsB)
    cleanupNamespace(nsN)
  }
}

function testWideDictionaryReload (Old, Candidate) {
  const expected = wideDictionaryReloadScenario(Old, 'dict-reload-old')
  const actual = wideDictionaryReloadScenario(Candidate, 'dict-reload-new')
  compareDictionaryScenarios('feature=wideDictionaryReload', expected, actual)
}

function sameInstanceDictionaryScenario (Lib, prefix) {
  const [keyA, keyB, keyC, keyD, keyE, keyF] = wideScenarioKeys()
  const values = [
    ['A', { [keyA]: 1, [keyB]: 2 }],
    ['B', { [keyC]: 3, [keyD]: 4 }],
    ['C', { [keyE]: 5, [keyF]: 6 }],
  ]
  const namespace = nextNamespace(`${prefix}-same`)
  const created = []
  const make = (options) => {
    const instance = new Lib(options)
    created.push(instance)
    return instance
  }
  try {
    const options = { namespace, options: { copyBuffers: true } }
    const instance = make(options)
    const reads = []
    const frames = []
    for (const [name, value] of values) {
      const frame = instance.serializeWithDictionary(value)
      if (frame instanceof Error) return { stage: 'serialize-error', error: frame }
      const copy = Buffer.from(frame)
      frames.push({ name, frame: copy })
      readDictionaryOutcome(reads, `live-${name}`, instance, copy)
    }
    for (const entry of frames) {
      readDictionaryOutcome(reads, `again-${entry.name}`, instance, entry.frame)
    }
    const combined = instance.serializeWithDictionary(values.map((entry) => entry[1]))
    if (combined instanceof Error) return { stage: 'serialize-error', error: combined }
    const combinedCopy = Buffer.from(combined)
    readDictionaryOutcome(reads, 'live-combined', instance, combinedCopy)
    const fresh = make(options)
    for (const entry of frames) {
      readDictionaryOutcome(reads, `fresh-${entry.name}`, fresh, entry.frame)
    }
    readDictionaryOutcome(reads, 'fresh-combined', fresh, combinedCopy)
    return { stage: 'values', reads }
  } catch (err) {
    return { stage: 'throw', error: err }
  } finally {
    for (const instance of created) {
      try { if (typeof instance.destroy === 'function') instance.destroy() } catch {}
    }
    cleanupNamespace(namespace)
  }
}

function testDictionarySameInstance (Old, Candidate) {
  const expected = sameInstanceDictionaryScenario(Old, 'dict-same-old')
  const actual = sameInstanceDictionaryScenario(Candidate, 'dict-same-new')
  compareDictionaryScenarios('feature=dictionarySameInstance', expected, actual)
}

// `failNext()` leaves the core no free memory for the next dictionary write.
// Callers first warm up with a plain string so `mp` already has capacity: the
// write then adds its structures and fails only when allocating the
// compressed frame's output buffer. Keeping that full core in use is
// essential: its full memory would otherwise make the serializer drop the
// core and hide a missing rollback.
function withFailingDictionaryWrite (run) {
  const savedCreate = Core.createInstance
  const savedIsSpent = Core.isSpent
  Core.isSpent = Core.isTrapped
  let armed = false
  Core.createInstance = function (...args) {
    const core = savedCreate.apply(this, args)
    const original = core.exp
    core.exp = {
      ...original,
      js_encode_with_dict (...callArgs) {
        if (armed) {
          armed = false
          let pages = 65536 - original.memory.buffer.byteLength / 65536
          while (pages >= 1) {
            try {
              original.memory.grow(pages)
              pages = 65536 - original.memory.buffer.byteLength / 65536
            } catch {
              pages = pages >>> 1
            }
          }
        }
        return original.js_encode_with_dict(...callArgs)
      },
    }
    return core
  }
  try {
    return run(() => { armed = true })
  } finally {
    Core.createInstance = savedCreate
    Core.isSpent = savedIsSpent
  }
}

function testDictionaryFailedWriteFreshReaders (Old, Candidate) {
  withFailingDictionaryWrite((failNext) => runDictionaryFailedWrite(Old, Candidate, failNext))
}

function runDictionaryFailedWrite (Old, Candidate, failNext) {
  const context = 'feature=dictionaryFailedWrite'
  const namespace = nextNamespace('dict-failed-write')
  const created = []
  try {
    const make = (Lib) => {
      const instance = new Lib({ namespace, options: { copyBuffers: true } })
      created.push(instance)
      return instance
    }
    const writer = make(Candidate)
    const seed = writer.serializeWithDictionary({ id: 1, name: 'x' })
    checks++
    if (seed instanceof Error) {
      fail(`${context} seed`, seed.message)
      return
    }
    const warm = writer.serializeWithDictionary('x'.repeat(4096))
    checks++
    if (warm instanceof Error) {
      fail(`${context} warmup`, warm.message)
      return
    }
    failNext()
    let failed
    try {
      failed = writer.serializeWithDictionary({ title: 't', blob: Buffer.alloc(1 << 20) })
    } catch (err) {
      failed = err
    }
    checks++
    if (!(failed instanceof Error)) {
      fail(`${context} failed-write`, `expected an Error, got ${valueText(failed)}`)
      return
    }
    if (failed.message !== 'Serialization failed') {
      fail(`${context} failed-write-clean`, `expected clean Serialization failed, got ${failed.name}: ${failed.message}`)
      return
    }
    const next = writer.serializeWithDictionary({ title: 'small', blob: 7 })
    checks++
    if (next instanceof Error) {
      fail(`${context} small-write`, next.message)
      return
    }
    const frame = Buffer.from(next)
    for (const [label, Lib] of [['new', Candidate], ['old', Old]]) {
      const reader = make(Lib)
      checks++
      try {
        const got = reader.deserializeWithDictionary(frame)
        if (got instanceof Error) {
          fail(`${context} fresh-${label}`, got.message)
          continue
        }
        const issue = compareValues(got, { title: 'small', blob: 7 })
        if (issue) fail(`${context} fresh-${label}`, issue)
      } catch (err) {
        fail(`${context} fresh-${label}`, `${err.name}: ${err.message}`)
      }
    }
  } finally {
    for (const instance of created) {
      try { if (typeof instance.destroy === 'function') instance.destroy() } catch {}
    }
    cleanupNamespace(namespace)
  }
}

function testDictionaryFullStructures (Old, Candidate) {
  withFailingDictionaryWrite((failNext) => runDictionaryFullStructures(Old, Candidate, failNext))
}

function runDictionaryFullStructures (Old, Candidate, failNext) {
  const mk = (i) => {
    const o = {}
    o['k' + i] = i
    o.b = 'x'
    return o
  }
  const created = []
  const namespaces = []
  const make = (Lib, namespace) => {
    const instance = new Lib({ namespace, options: { copyBuffers: true } })
    created.push(instance)
    return instance
  }
  const readFresh = (Lib, namespace, frame, expected, context) => {
    if (frame instanceof Error) {
      fail(context, `serialize returned ${frame.name}: ${frame.message}`)
      return
    }
    try {
      const reader = make(Lib, namespace)
      const got = reader.deserializeWithDictionary(frame)
      checks++
      if (got instanceof Error) {
        fail(context, `deserialize returned ${got.name}: ${got.message}`)
        return
      }
      const issue = compareValues(got, expected)
      if (issue) fail(context, issue)
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
    }
  }
  const serializeExpected = (writer, value, context) => {
    try {
      const frame = writer.serializeWithDictionary(value)
      if (frame instanceof Error) {
        fail(context, `serialize returned ${frame.name}: ${frame.message}`)
        return null
      }
      return Buffer.from(frame)
    } catch (err) {
      fail(context, `serialize threw ${err && err.name}: ${err && err.message}`)
      return null
    }
  }
  try {
    // A full 32-structure dictionary, then a fresh writer and a writer whose
    // host shape trie was cleared by shape-pressure: both must emit the shared
    // id and consume the record's values.
    const namespace = nextNamespace('dict-full')
    namespaces.push(namespace)
    const writerA = make(Candidate, namespace)
    for (let i = 0; i < 32; i++) {
      const frame = serializeExpected(writerA, mk(i), `feature=dictionaryFull seed=${i}`)
      if (frame === null) return
    }
    const writerB = make(Candidate, namespace)
    const freshFrame = serializeExpected(writerB, mk(5), 'feature=dictionaryFull fresh-writer')
    if (freshFrame === null) return
    readFresh(Candidate, namespace, freshFrame, mk(5), 'feature=dictionaryFull fresh-writer candidate-reader')
    readFresh(Old, namespace, freshFrame, mk(5), 'feature=dictionaryFull fresh-writer old-reader')
    for (let i = 0; i < 240; i++) {
      const frame = serializeExpected(writerA, { ['clear_' + i]: i }, `feature=dictionaryFull clear-shapes seed=${i}`)
      if (frame === null) return
    }
    const clearedFrame = serializeExpected(writerA, mk(5), 'feature=dictionaryFull cleared-writer')
    if (clearedFrame === null) return
    readFresh(Candidate, namespace, clearedFrame, mk(5), 'feature=dictionaryFull cleared-writer candidate-reader')
    readFresh(Old, namespace, clearedFrame, mk(5), 'feature=dictionaryFull cleared-writer old-reader')

    // Adding two structures and writing an already-known one in one failed
    // value must not leave unsaved ids behind for the next successful write.
    const mixedNamespace = nextNamespace('dict-full-mixed')
    namespaces.push(mixedNamespace)
    const seedWriter = make(Candidate, mixedNamespace)
    for (let i = 0; i < 30; i++) {
      const frame = serializeExpected(seedWriter, mk(i), `feature=dictionaryFull mixed-seed=${i}`)
      if (frame === null) return
    }
    const mixedWriter = make(Candidate, mixedNamespace)
    const mixedValue = [{ a: 1, b: 2 }, { c: 1 }, mk(5)]
    const mixedFrame = serializeExpected(mixedWriter, mixedValue, 'feature=dictionaryFull mixed-value')
    if (mixedFrame === null) return
    readFresh(Candidate, mixedNamespace, mixedFrame, mixedValue, 'feature=dictionaryFull mixed-value candidate-reader')
    readFresh(Old, mixedNamespace, mixedFrame, mixedValue, 'feature=dictionaryFull mixed-value old-reader')
    const knownValue = { a: 7, b: 8 }
    const knownFrame = serializeExpected(mixedWriter, knownValue, 'feature=dictionaryFull known-after-mixed')
    if (knownFrame === null) return
    readFresh(Candidate, mixedNamespace, knownFrame, knownValue, 'feature=dictionaryFull known-after-mixed candidate-reader')
    readFresh(Old, mixedNamespace, knownFrame, knownValue, 'feature=dictionaryFull known-after-mixed old-reader')

    // A value that adds new structures and then fails must not poison the next
    // value for fresh readers.
    const failedNamespace = nextNamespace('dict-full-failed')
    namespaces.push(failedNamespace)
    const failedSeed = make(Candidate, failedNamespace)
    for (let i = 0; i < 30; i++) {
      const frame = serializeExpected(failedSeed, mk(i), `feature=dictionaryFull failed-seed=${i}`)
      if (frame === null) return
    }
    const failedWriter = make(Candidate, failedNamespace)
    const warmFrame = serializeExpected(failedWriter, 'x'.repeat(4096), 'feature=dictionaryFull warmup')
    if (warmFrame === null) return
    failNext()
    let failMessage = ''
    try {
      const result = failedWriter.serializeWithDictionary({ fresh1: 1, fresh2: 2, bin: Buffer.alloc(1 << 20, 5) })
      if (result instanceof Error) failMessage = result.message
    } catch (err) {
      if (err instanceof Error) failMessage = err.message
    }
    checks++
    if (failMessage !== 'Serialization failed') {
      fail('feature=dictionaryFull failed-value', failMessage ? `expected clean Serialization failed, got ${failMessage}` : 'expected serializeWithDictionary to fail')
      return
    }
    const recovered = { fresh1: 7, fresh2: 8, bin: 7 }
    const recoveredFrame = serializeExpected(failedWriter, recovered, 'feature=dictionaryFull recovered-value')
    if (recoveredFrame === null) return
    readFresh(Candidate, failedNamespace, recoveredFrame, recovered, 'feature=dictionaryFull recovered-value candidate-reader')
    readFresh(Old, failedNamespace, recoveredFrame, recovered, 'feature=dictionaryFull recovered-value old-reader')
  } finally {
    for (const instance of created) {
      try { if (typeof instance.destroy === 'function') instance.destroy() } catch {}
    }
    for (const namespace of namespaces) cleanupNamespace(namespace)
  }
}

async function testCoreSlotNamespaces () {
  const keyA = 'a'.repeat(70000)
  const keyB = 'b'.repeat(70000)
  const keyC = 'c'.repeat(70000)
  const keyD = 'd'.repeat(70000)
  const dictValue = { [keyA]: 11, [keyB]: 22 }
  const seqValue = { [keyC]: 33, [keyD]: 44 }
  const core = Core.createInstance()
  try {
    const built = core.encodeValue(dictValue, 'dict')
    check('feature=coreSlotNamespaces dictEncode', built.status === 0,
      `encode status ${built.status}`)
    if (built.status !== 0) return
    const dictFrame = Buffer.from(core.outView())
    const dictRead = core.decodeValue(dictFrame, true, 'dict')
    check('feature=coreSlotNamespaces dictRead',
      dictRead.status === 0 && !compareValues(dictRead.value, dictValue),
      dictRead.status !== 0 ? `decode status ${dictRead.status}` : compareValues(dictRead.value, dictValue))
    const chunks = await writeSequentialBlocks(Candidate, [seqValue])
    let feedOk = true
    for (const chunk of chunks) {
      if (core.blockFeed(chunk) !== 0) feedOk = false
    }
    check('feature=coreSlotNamespaces blockFeed', feedOk, 'blockFeed failed')
    const sink = []
    let failed = false
    for (let guard = 0; guard < 10 && sink.length < 1; guard++) {
      const next = core.blockNextBatch(true, sink)
      if (next.status !== 0 || next.failed) {
        failed = true
        fail('feature=coreSlotNamespaces blockRead', `status=${next.status} failed=${next.failed} error=${valueText(next.error)}`)
        break
      }
      if (next.needMore) break
    }
    check('feature=coreSlotNamespaces seqValue', !failed && sink.length === 1 && !compareValues(sink[0], seqValue),
      failed ? 'block read failed' : sink.length !== 1 ? `expected 1 value, got ${sink.length}` : compareValues(sink[0], seqValue))
    const dictAgain = core.decodeValue(dictFrame, true, 'dict')
    check('feature=coreSlotNamespaces dictAgain',
      dictAgain.status === 0 && !compareValues(dictAgain.value, dictValue),
      dictAgain.status !== 0 ? `decode status ${dictAgain.status}` : compareValues(dictAgain.value, dictValue))
  } catch (err) {
    fail('feature=coreSlotNamespaces', `${err.name}: ${err.message}`)
  } finally {
    Core.releaseInstance(core)
  }
}

class SequenceThrowExt {
  constructor (value) {
    this.value = value
  }
}

function registerSequenceThrowExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') return
  Lib.addExtension({
    Class: SequenceThrowExt,
    type: 50,
    write (value) {
      return value.value
    },
    read (value) {
      if (value === 1) throw new Error('boom sequence ext')
      return new SequenceThrowExt(value)
    },
  })
}

async function rawBlockSequenceOutcome (Lib, payloads, perBlock, context) {
  const transport = new EventEmitter()
  transport.write = () => true
  const errors = []
  transport.on('error', (err) => errors.push(err && err.message ? err.message : String(err)))
  const reader = Lib.createBlockFrameStream(transport, { blockSize: 1 << 20, flushInterval: 0 })
  const values = []
  try {
    for (let i = 0; i < payloads.length; i++) {
      transport.emit('data', makeRawBlock(payloads[i]))
      await new Promise((resolve) => setTimeout(resolve, 30))
      for (let j = 0; j < perBlock[i]; j++) {
        const value = await withTimeout(reader.read(), 2000, `${context} block ${i} read ${j}`)
        values.push(value)
      }
    }
    return { stage: 'value', value: { values, errors } }
  } catch (err) {
    return { stage: 'throw', error: err }
  } finally {
    try { reader.destroy() } catch {}
  }
}

function sequentialSlotFixture () {
  const keyA = Buffer.alloc(70000, 0x61)
  const keyB = Buffer.alloc(70000, 0x62)
  const keyC = Buffer.alloc(70000, 0x63)
  const keyD = Buffer.alloc(70000, 0x64)
  const def = (slot, first, second, value1, value2) => Buffer.concat([
    Buffer.from([0xd4, 0x72, 0x40 | slot, 0x92]),
    msgpackStr32(first),
    msgpackStr32(second),
    Buffer.from([value1, value2]),
  ])
  const ref = (slot, value1, value2) => Buffer.from([0x40 | slot, value1, value2])
  return { keyA, keyB, keyC, keyD, def, ref }
}

async function testWideSequentialReload (Old, Candidate) {
  registerSequenceThrowExtension(Old)
  registerSequenceThrowExtension(Candidate)
  const { keyA, keyB, keyC, keyD, def, ref } = sequentialSlotFixture()
  const throwExt = Buffer.from([0xd4, 0x32, 0x00, 0x01])
  const cases = [
    {
      name: 'unread-def',
      payloads: [Buffer.concat([throwExt, def(0, keyA, keyB, 1, 2)]), ref(0, 3, 4)],
      perBlock: [0, 3],
    },
    {
      name: 'redefine-unread',
      payloads: [
        Buffer.concat([throwExt, def(0, keyA, keyB, 1, 2)]),
        Buffer.concat([throwExt, def(0, keyC, keyD, 5, 6)]),
        ref(0, 7, 8),
      ],
      perBlock: [0, 0, 3],
    },
    {
      name: 'def-then-throw',
      payloads: [Buffer.concat([def(0, keyA, keyB, 1, 2), throwExt]), ref(0, 3, 4)],
      perBlock: [1, 1],
    },
    {
      name: 'rust-fail-def',
      payloads: [
        Buffer.concat([def(0, keyA, keyB, 1, 2), Buffer.from([0xde, 0x00, 0x01])]),
        ref(0, 3, 4),
      ],
      perBlock: [1, 1],
    },
    {
      name: 'rust-fail-redefine',
      payloads: [
        def(0, keyA, keyB, 1, 2),
        Buffer.concat([def(0, keyC, keyD, 5, 6), Buffer.from([0xde, 0x00, 0x01])]),
        ref(0, 7, 8),
      ],
      perBlock: [1, 1, 1],
    },
  ]
  for (const testCase of cases) {
    const context = `feature=wideSequentialReload case=${testCase.name}`
    const expected = await rawBlockSequenceOutcome(Old, testCase.payloads, testCase.perBlock, `${context} version=old`)
    const actual = await rawBlockSequenceOutcome(Candidate, testCase.payloads, testCase.perBlock, `${context} version=new`)
    checks++
    const issue = outcomeDiff(actual, expected)
    if (issue) fail(context, issue)
  }
}

async function testWideSequentialSlots (Old, Candidate) {
  const { keyA, keyB, keyC, keyD, def, ref } = sequentialSlotFixture()
  const wideSlots = Buffer.concat([
    Buffer.from([0x94]),
    def(0, keyA, keyB, 1, 2),
    def(63, keyC, keyD, 5, 6),
    ref(0, 3, 4),
    ref(63, 7, 8),
  ])
  const slots64 = (() => {
    const parts = [0xdc, 0x00, 0x80]
    for (let i = 0; i < 64; i++) {
      const c1 = 0x41 + ((i >> 4) & 3)
      const c2 = 0x41 + (i & 15)
      parts.push(0xd4, 0x72, 0x40 | i, 0x91, 0xa2, c1, c2, 1)
    }
    for (let i = 0; i < 64; i++) parts.push(0x40 | i, 2)
    return Buffer.from(parts)
  })()
  const cases = [
    { name: 'slots-64', payload: slots64 },
    { name: 'wide-slots-0-and-63', payload: wideSlots },
  ]
  for (const testCase of cases) {
    const context = `feature=sequentialWideSlots case=${testCase.name}`
    const frame = makeFrame(testCase.payload)
    checks++
    let expected = syncOutcome(() => new Old({ options: { copyBuffers: true } }).deserialize(frame))
    let actual = syncOutcome(() => new Candidate({ options: { copyBuffers: true } }).deserialize(frame))
    let issue = outcomeDiff(actual, expected)
    if (issue) fail(`${context} surface=normal`, issue)
    checks++
    expected = await rawBlockOutcome(Old, testCase.payload)
    actual = await rawBlockOutcome(Candidate, testCase.payload)
    issue = outcomeDiff(actual, expected)
    if (issue) fail(`${context} surface=BlockFrameStream`, issue)
  }
}

function wideIntegrationRecord (keys, salt) {
  const value = {}
  for (let i = 0; i < keys.length; i++) value[keys[i]] = salt + i
  return value
}

async function wideDictionaryIntegrationPair (FirstLib, SecondLib, FreshLibs, shapes, context) {
  const namespace = nextNamespace('wide-integration-dict')
  const created = []
  try {
    const options = { namespace, options: { copyBuffers: true } }
    const first = new FirstLib(options)
    const second = new SecondLib(options)
    created.push(first, second)
    const pair = [first, second]
    const order = []
    for (let i = 0; i < 36; i++) order.push(i)
    for (let i = 32; i < 36; i++) order.push(i)
    const frames = []
    for (let step = 0; step < order.length; step++) {
      const shape = order[step]
      const keys = shapes[shape]
      const salt = step * 100 + 1
      const value = [wideIntegrationRecord(keys, salt), wideIntegrationRecord(keys, salt + 1)]
      const writer = pair[step % 2]
      const reader = pair[(step + 1) % 2]
      const stepContext = `${context} step=${step} shape=${shape}`
      let frame
      try {
        frame = writer.serializeWithDictionary(value)
        if (frame instanceof Error) throw frame
        frame = Buffer.from(frame)
      } catch (err) {
        fail(`${stepContext} write`, err)
        continue
      }
      frames.push({ frame, value, name: `step-${step}` })
      try {
        const got = reader.deserializeWithDictionary(frame)
        if (got instanceof Error) throw got
        const issue = compareValues(got, value)
        check(`${stepContext} read`, !issue, issue || '')
      } catch (err) {
        fail(`${stepContext} read`, err)
      }
    }
    for (const [label, Lib] of FreshLibs) {
      let fresh
      try {
        fresh = new Lib(options)
        created.push(fresh)
      } catch (err) {
        fail(`${context} fresh-${label} create`, err)
        continue
      }
      for (const entry of frames) {
        const readContext = `${context} fresh-${label} ${entry.name}`
        try {
          const got = fresh.deserializeWithDictionary(entry.frame)
          if (got instanceof Error) throw got
          const issue = compareValues(got, entry.value)
          check(readContext, !issue, issue || '')
        } catch (err) {
          fail(readContext, err)
        }
      }
    }
  } catch (err) {
    fail(context, err)
  } finally {
    for (const instance of created) {
      try { if (typeof instance.destroy === 'function') instance.destroy() } catch {}
    }
    cleanupNamespace(namespace)
  }
}

async function wideSequentialIntegrationPair (WriterLib, ReaderLib, wideKeys, context) {
  const values = [
    [
      { [wideKeys[0]]: 1, [wideKeys[1]]: 2 },
      { [wideKeys[2]]: 3, [wideKeys[3]]: 4 },
      { [wideKeys[0]]: 5, [wideKeys[1]]: 6 },
    ],
    Array.from({ length: 270 }, (_, i) => ({ [`seq_${i}_a`]: i, [`seq_${i}_b`]: i % 7 })),
    Array.from({ length: 36 }, (_, i) => ({ [`slot_${i}_a`]: i, [`slot_${i}_b`]: -(i + 1), [`slot_${i}_c`]: `v${i}` })),
    [
      { slot_0_a: 10, slot_0_b: -10, slot_0_c: 'v10' },
      { slot_1_a: 11, slot_1_b: -11, slot_1_c: 'v11' },
      { [wideKeys[0]]: 7, [wideKeys[1]]: 8 },
      { [wideKeys[2]]: 9, [wideKeys[3]]: 10 },
    ],
  ]
  let chunks
  try {
    chunks = await writeSequentialBlocks(WriterLib, values)
  } catch (err) {
    fail(`${context} write`, err)
    return
  }
  let actual
  try {
    actual = await feedChunksAndRead(ReaderLib, chunks, values.length, context)
  } catch (err) {
    fail(`${context} read`, err)
    return
  }
  checks++
  if (actual.errors.length > 0) {
    fail(`${context} errors`, actual.errors.map((e) => e && e.message ? e.message : String(e)).join('; '))
    return
  }
  checks++
  if (actual.values.length !== values.length) {
    fail(`${context} count`, `expected ${values.length}, got ${actual.values.length}`)
    return
  }
  for (let i = 0; i < values.length; i++) {
    const issue = compareValues(actual.values[i], values[i])
    check(`${context} block=${i}`, !issue, issue || '')
  }
}

async function testWideReadWriteIntegration (Old, Candidate) {
  const pad = 'p'.repeat(8)
  const wideKeys = Array.from({ length: 8 }, (_, i) => String.fromCharCode(97 + i).repeat(70000))
  const shapes = []
  for (let i = 0; i < 32; i++) {
    shapes.push(Array.from({ length: 40 }, (_, j) => `sh_${i}_field_${j}_${pad}`))
  }
  for (let i = 0; i < 4; i++) shapes.push([wideKeys[i * 2], wideKeys[i * 2 + 1]])
  const freshLibs = [['old', Old], ['new', Candidate]]
  await wideDictionaryIntegrationPair(Old, Candidate, freshLibs, shapes, 'feature=wideIntegration surface=dictionary pair=old-candidate')
  await wideDictionaryIntegrationPair(Candidate, Candidate, freshLibs, shapes, 'feature=wideIntegration surface=dictionary pair=candidate-candidate')
  for (const [label, WriterLib, ReaderLib] of [
    ['old-old', Old, Old],
    ['old-new', Old, Candidate],
    ['new-old', Candidate, Old],
    ['new-new', Candidate, Candidate],
  ]) {
    await wideSequentialIntegrationPair(WriterLib, ReaderLib, wideKeys, `feature=wideIntegration surface=sequential pair=${label}`)
  }
}

function testDictionaryLiveInstances (Old, Candidate) {
  const wideKeyA = 'w'.repeat(70000)
  const wideKeyB = 'x'.repeat(70000)
  const wideKeyC = 'y'.repeat(70000)
  const wideKeyD = 'z'.repeat(70000)
  const entries = [
    { name: 'first', value: { a: 1 } },
    { name: 'repeat-first', value: { a: 9 } },
    { name: 'second', value: { b: 2 } },
    { name: 'new-and-old', value: [{ b: 3 }, { a: 10 }] },
    { name: 'third', value: { c: 3, d: 'x' } },
    { name: 'repeat-third', value: { c: 8, d: 'y' } },
    { name: 'nested', value: { e: { f: 1 } } },
    { name: 'mixed', value: [{ a: 11 }, { b: 7 }, { c: 9, d: 'z' }, { e: { f: 2 } }] },
    { name: 'wide-first', value: { [wideKeyA]: 1, [wideKeyB]: 2 } },
    { name: 'wide-repeat', value: { [wideKeyA]: 3, [wideKeyB]: 4 } },
    { name: 'wide-second', value: { [wideKeyC]: 5, [wideKeyD]: 6 } },
  ]
  const pairs = [
    ['old->old', Old, Old],
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
  ]
  const readCase = (reader, entry, context) => {
    checks++
    try {
      const got = reader.deserializeWithDictionary(entry.frame)
      if (got instanceof Error) throw got
      const issue = compareValues(got, entry.value)
      if (issue) fail(context, issue)
    } catch (err) {
      fail(context, `${err.name}: ${err.message}`)
    }
  }
  for (const [pair, Writer, Reader] of pairs) {
    let namespace = nextNamespace('dict-live')
    let context = `feature=dictionaryLive surface=liveReader pair=${pair}`
    try {
      const options = { namespace, options: { copyBuffers: true } }
      const writer = new Writer(options)
      const reader = new Reader(options)
      const frames = []
      for (const entry of entries) {
        checks++
        let frame
        try {
          frame = writer.serializeWithDictionary(entry.value)
          if (frame instanceof Error) throw frame
          frame = Buffer.from(frame)
        } catch (err) {
          fail(`${context} case=${entry.name}`, `${err.name}: ${err.message}`)
          continue
        }
        frames.push({ frame, value: entry.value, name: entry.name })
        let got
        try {
          got = reader.deserializeWithDictionary(frame)
        } catch (err) {
          fail(`${context} case=${entry.name}`, `${err.name}: ${err.message}`)
          continue
        }
        if (got instanceof Error) {
          fail(`${context} case=${entry.name}`, valueText(got))
          continue
        }
        const issue = compareValues(got, entry.value)
        if (issue) fail(`${context} case=${entry.name}`, issue)
      }
      const fresh = new Reader(options)
      for (const entry of frames) readCase(fresh, entry, `${context} fresh case=${entry.name}`)
    } finally {
      cleanupNamespace(namespace)
    }
    namespace = nextNamespace('dict-two-way')
    context = `feature=dictionaryLive surface=twoWay pair=${pair}`
    try {
      const options = { namespace, options: { copyBuffers: true } }
      const first = new Writer(options)
      const second = new Reader(options)
      const frames = []
      for (let i = 0; i < entries.length; i++) {
        checks++
        const [writer, reader, direction] = i % 2 === 0 ? [first, second, 'a->b'] : [second, first, 'b->a']
        let frame
        try {
          frame = writer.serializeWithDictionary(entries[i].value)
          if (frame instanceof Error) throw frame
          frame = Buffer.from(frame)
        } catch (err) {
          fail(`${context} case=${entries[i].name} direction=${direction}`, `${err.name}: ${err.message}`)
          continue
        }
        frames.push({ frame, value: entries[i].value, name: entries[i].name })
        let got
        try {
          got = reader.deserializeWithDictionary(frame)
        } catch (err) {
          fail(`${context} case=${entries[i].name} direction=${direction}`, `${err.name}: ${err.message}`)
          continue
        }
        if (got instanceof Error) {
          fail(`${context} case=${entries[i].name} direction=${direction}`, valueText(got))
          continue
        }
        const issue = compareValues(got, entries[i].value)
        if (issue) fail(`${context} case=${entries[i].name} direction=${direction}`, issue)
      }
      for (const [label, Lib] of [['writer', Writer], ['reader', Reader]]) {
        const fresh = new Lib(options)
        for (const entry of frames) readCase(fresh, entry, `${context} fresh-${label} case=${entry.name}`)
      }
    } finally {
      cleanupNamespace(namespace)
    }
  }
}

function makeWideCases () {
  const intMap = (n, start = 0) => new Map(Array.from({ length: n }, (_, i) => [start + i, i]))
  const stringMap = (n) => new Map(Array.from({ length: n }, (_, i) => ['k' + i, i]))
  const extMap = intMap(32)
  extMap.set(20, new SimpleExt(7))
  const boolFirstMap = new Map([[true, 0], ...Array.from({ length: 31 }, (_, i) => [i, i])])
  const twoKeys = (len) => ({ ['a'.repeat(len)]: 1, b: 2 })
  const keyA = 'a'.repeat(70000)
  const keyB = 'b'.repeat(70000)
  const wideOne = (i) => ({ [keyA]: i, [keyB]: i + 1 })
  const wideTwo = (i) => ({ ['c'.repeat(70000)]: i, ['d'.repeat(70000)]: i + 1 })
  const mixedFields = (i) => ({
    when: new Date(1790000000123 + i),
    undef: undefined,
    set: new Set([1, 'two', i]),
    big: 2n ** 62n + BigInt(i),
    re: /ab/gi,
    err: new TypeError('boom ' + i),
  })
  const wideExt = () => ({
    ['w'.repeat(140000)]: new Date(1790000000123),
    undef: undefined,
    set: new Set([1, 2]),
    big: 12345678901234567890n,
    re: /x/g,
    err: new RangeError('wide ext'),
  })
  const backing = Buffer.alloc(12000, 0)
  for (let i = 0; i < backing.length; i++) backing[i] = (i * 29 + 7) & 0xff
  const offset = backing.subarray(17, 17 + 4097)
  const scalarRec = (breakAt = -1, breakValue = 0) => {
    const obj = {}
    const values = [0, 200, 70000, -5]
    for (let i = 0; i < 16; i++) obj['f' + i] = i === breakAt ? breakValue : values[i % values.length]
    return obj
  }
  const intMapBreak = (at, key) => {
    const map = new Map()
    for (let i = 0; i < 32; i++) map.set(i === at ? key : i, i)
    return map
  }
  const writeRunVariants = (values, other) => {
    const mid = Math.max(1, values.length >> 1)
    const split = (at) => [...values.slice(0, at), other, ...values.slice(at), 'tail', 41 + at]
    return {
      arrays: [
        [other, ...values, 'tail', 31],
        split(1),
        split(mid),
        [...values.slice(0, -1), other, 'tail', 32],
        [...values, other, 'tail', 33],
      ],
      sets: [
        new Set([other, ...values, 'tail', 31]),
        new Set(split(1)),
        new Set(split(mid)),
        new Set([...values.slice(0, -1), other, 'tail', 32]),
        new Set([...values, other, 'tail', 33]),
      ],
    }
  }
  return [
    { name: 'map-int-31', value: intMap(31) },
    { name: 'map-int-32', value: intMap(32) },
    { name: 'map-int-65', value: intMap(65) },
    { name: 'map-neg-int-32', value: intMap(32, -16) },
    { name: 'map-large-int-32', value: intMap(32, 134217728) },
    { name: 'map-string-8191', value: stringMap(8191) },
    { name: 'map-string-8192', value: stringMap(8192) },
    { name: 'map-string-8193', value: stringMap(8193) },
    { name: 'map-bool-first-32', value: boolFirstMap },
    { name: 'map-ext-value-32', value: extMap },
    { name: 'record-at-limit', value: twoKeys(131064) },
    { name: 'record-over-limit', value: twoKeys(131065) },
    { name: 'record-repeated', value: [wideOne(1), wideOne(2), wideOne(3)] },
    { name: 'record-two-shapes', value: [wideOne(1), wideTwo(2), wideOne(3), wideTwo(4)] },
    { name: 'record-two-fallback', value: [wideOne(1), wideTwo(2), new SimpleExt(5), wideOne(3), wideTwo(4)] },
    { name: 'record-inline-fallback', value: [{ a: 1, b: 2 }, new SimpleExt(5), { a: 3, b: 4 }] },
    { name: 'record-extensions', value: [mixedFields(1), mixedFields(2)] },
    { name: 'wide-record-extensions', value: [wideExt(), wideExt()] },
    { name: 'fast-array', value: [true, null, undefined, false, new Date(1234567890123), 7, 'tail'] },
    {
      name: 'fast-date-array',
      value: [new Date(4294967295000), new Date(4294967296000), new Date(-1), new Date('invalid'), { when: new Date(1) }],
    },
    { name: 'fast-set', value: new Set([...Array.from({ length: 300 }, (_, i) => i), true, null, undefined, 's', { x: 1 }]) },
    {
      name: 'fast-array-error',
      value: [true, false, null, undefined, new Date(0), { get bad () { throw new Error('wide fast boom') } }, 1],
    },
    {
      name: 'long-array',
      value: ['x'.repeat(255) + '\ud83d', '\ude00' + 'y'.repeat(255), '한글'.repeat(300), 'abcdefgh '.repeat(300)],
    },
    {
      name: 'long-array-error',
      value: ['x'.repeat(300), '가'.repeat(300), { get bad () { throw new Error('wide long boom') } }, 'y'.repeat(300)],
    },
    {
      name: 'record-first-second-nth',
      value: Array.from({ length: 60 }, (_, i) => ({ firstKey: i, secondKey: 's' + i, thirdKey: true })),
    },
    {
      name: 'record-nested-new-shapes',
      value: {
        outerKey: 1,
        child: { childKey: 2, grand: { grandKey: 3, deepList: [{ deepA: 1 }, { deepB: 2 }] } },
        list: [{ listA: 1 }, { listB: 2 }, { listA: 3 }],
        map: new Map([['mapA', { mapValA: 1 }], ['mapB', { mapValB: 2 }], ['list', [{ mapListA: 1 }]]]),
      },
    },
    {
      name: 'record-special-keys',
      value: Object.fromEntries([
        ['한글', 1],
        ['café', 2],
        ['😀', 3],
        ['__proto__', { nested: 1 }],
        ['\ud800', 4],
        ['\udfff', 5],
        ['line\nbreak', 6],
        ['', 7],
        ['k'.repeat(300), 8],
      ]),
    },
    {
      name: 'record-many-new-shapes',
      value: Array.from({ length: 300 }, (_, i) => ({ [`single_shape_${i}`]: i, common: i % 7 })),
    },
    {
      name: 'binary-threshold',
      dictionary: false,
      value: {
        empty: Buffer.alloc(0),
        one: Buffer.alloc(1, 0x01),
        below: Buffer.alloc(4095, 0x02),
        at: Buffer.alloc(4096, 0x03),
        above: Buffer.alloc(4097, 0x04),
        offset,
        nested: { list: [offset, 'x', Buffer.alloc(4095, 0x05), Buffer.alloc(4096, 0x06)] },
      },
    },
    {
      name: 'binary-many',
      dictionary: false,
      value: Array.from({ length: 64 }, (_, i) => Buffer.alloc(4095 + (i % 3), i)),
    },
    {
      name: 'binary-map',
      dictionary: false,
      value: new Map([
        ['short', Buffer.alloc(4097, 0x11)],
        ['long', Buffer.alloc(5000, 0x22)],
        ['offset', { b: offset }],
      ]),
    },
    {
      name: 'binary-array-error',
      dictionary: false,
      value: [
        Buffer.alloc(4097, 0x44),
        Buffer.alloc(4095, 0x55),
        { get bad () { throw new Error('wide binary boom') } },
        Buffer.alloc(4096, 0x66),
      ],
    },
    {
      name: 'binary-object-error',
      dictionary: false,
      value: {
        head: Buffer.alloc(5000, 0x77),
        get bad () { throw new Error('wide binary object boom') },
        tail: Buffer.alloc(4097, 0x88),
      },
    },
    {
      name: 'bin-array-mixed-runs',
      value: [
        [100000, new Uint8Array([0x61]), new Uint8Array([0x62, 0x62]), 'tail', null, 7],
        [new Uint8Array([0x61]), 100000, new Uint8Array([0x62, 0x62]), 'x'.repeat(70000), null, 7],
        [new Uint8Array([0x61]), new Uint8Array([0x62, 0x62]), null, 'tail', 7],
        [new Uint8Array([0x61]), null, 0, 0, 0, 1, 7, 'tail'],
        'outer-tail', 9, null,
      ],
    },
    { name: 'bin-array-bug-a', value: [new Uint8Array([0x61]), 100000, new Uint8Array(200000)] },
    { name: 'bin-array-bug-b', value: [[new Uint8Array([0x61]), 65536], 'x'.repeat(65533) + '*'] },
    {
      name: 'bin-array-bug-c',
      value: { id: new Uint8Array([0x6b, 0x31]), parts: [new Uint8Array([0x61]), 70000], note: 'n'.repeat(70000 - 3) + '\x05' },
    },
    {
      name: 'bin-ref-mixed',
      value: [new Uint8Array(5000).fill(1), 'tail', 7, new Uint8Array(4096).fill(2), null, new Uint8Array(4097).fill(3)],
    },
    {
      name: 'bigint-mixed-runs',
      value: [
        ['first', 9007199254740993n, -9007199254740993n, 'tail', null],
        [9007199254740993n, 1, -9007199254740993n, 9007199254740995n, 'tail', 7],
        [9007199254740993n, -9007199254740993n, 'x', 'tail', 7],
        [9007199254740993n, -9007199254740993n, 7, 'trailing', null],
        'outer-tail', 7, null,
      ],
    },
    {
      name: 'float-mixed-runs',
      value: [
        [1, 1.5, 2.25, 'tail', null],
        [1.5, 2, 2.25, 3.5, 'tail', 7],
        [1.5, 2.25, 3.5, 3, 'tail', null],
        [1.5, 2.25, 3.5, 'x', 'trailing', 7],
        'outer-tail', 7, null,
      ],
    },
    {
      name: 'scalar-record-mixed',
      value: [
        scalarRec(), scalarRec(), scalarRec(0, 'x'), scalarRec(8, 'x'), scalarRec(15, 'x'),
        scalarRec(), 'tail', 7, null,
      ],
    },
    {
      name: 'wide-map-mixed',
      value: [
        intMapBreak(0, 'k'), intMapBreak(15, 'k'), intMapBreak(31, 'k'), intMap(32),
        'tail', 7, null,
      ],
    },
    {
      name: 'wide-record-mixed',
      value: [{ plain: 1 }, wideOne(1), { plain: 2 }, wideOne(2), { plain: 3 }, wideOne(3), 'tail', 7, null],
    },
    {
      name: 'long-string-mixed',
      value: ['x'.repeat(300), 'short', 7, 'y'.repeat(300), null, 'z'.repeat(300), 'tail', 1.5],
    },
    {
      name: 'write-runs-date',
      value: writeRunVariants([
        new Date(1700000000000),
        new Date(1700000000500),
        new Date(1700000001000),
        new Date(1700000001500),
        new Date(1700000002000),
        new Date(1700000002500),
      ], 'date-break'),
    },
    {
      name: 'write-runs-boolean',
      value: writeRunVariants([true, false, true, false, true, false], 'boolean-break'),
    },
    {
      name: 'write-runs-null',
      value: writeRunVariants([null, null, null, null, null, null], 'null-break'),
    },
    {
      name: 'write-runs-undefined',
      value: writeRunVariants([undefined, undefined, undefined, undefined, undefined, undefined], 'undefined-break'),
    },
    {
      name: 'write-runs-number',
      value: writeRunVariants([1, 2.5, 3, 4.5, 5, 6.5], 'number-break'),
    },
    {
      name: 'write-run-date-invalid',
      value: {
        arrays: [
          [new Date(1), new Date(2), new Date(NaN), new Date(3), 'tail', 1],
          [new Date(1), new Date(NaN), new Date(2), new Date(3), 'tail', 2],
          [new Date(NaN), new Date(1), new Date(2), 'tail', 3],
        ],
        sets: [
          new Set([new Date(1), new Date(2), new Date(NaN), new Date(3), 'tail', 4]),
        ],
      },
    },
    {
      name: 'write-large-binary-mixed',
      value: [
        new Uint8Array(4097).fill(0x11), 7, 'tail', null,
        { head: new Uint8Array(5000).fill(0x22), mid: 'm', tail: new Uint8Array(8192).fill(0x33) },
        new Map([['big', new Uint8Array(4098).fill(0x44)], ['n', 9], ['small', new Uint8Array([1, 2, 3])]]),
        'outer-tail',
      ],
    },
    {
      name: 'surrogate-keys-and-strings',
      value: [
        ...Array.from({ length: 16 }, () => 'p'.repeat(255)),
        { joinKeyOne: 1, joinKeyTwo: 'v', '': 2 },
        '\ud800', '\udc00',
        {
          ['\ud800start']: '\ud800',
          ['end\udc00']: '\udc00',
          ['\ud800']: 1,
          ['\udc00']: 2,
          ['😀']: 3,
          '': 4,
        },
        'a'.repeat(255) + '\ud800', '\udc00' + 'b'.repeat(255),
        'c'.repeat(256) + '\ud800', '\udc00' + 'd'.repeat(256),
        'e'.repeat(257) + '\ud800', '\udc00' + 'f'.repeat(257),
        { ['q'.repeat(255)]: '\ud800', ['r'.repeat(256)]: '\udc00', ['s'.repeat(257)]: '\ud800\udc00' },
        '\ud800', { safeBetween: 1, '': 2 }, '\udc00',
        '\ud800', { ['\udc00lowKey']: 1, ['high\ud800key']: 2 }, '\udc00',
        { ['\ud800']: '\udc00' }, { ['\udc00']: '\ud800' },
        ...Array.from({ length: 16 }, () => 'q'.repeat(255)),
        { joinAfterShort: 1 },
        ...Array.from({ length: 17 }, () => 'r'.repeat(255)),
        { afterJoinLimit: 1 },
        '\ud800', 'x'.repeat(254) + '\udc00', 'y'.repeat(255) + '\udc00', 'z'.repeat(256) + '\udc00',
      ],
    },
    {
      name: 'record-recurring-key-sets',
      value: (() => {
        const kinds = 260
        const values = []
        for (let i = 0; i < kinds; i++) values.push({ ['a' + i]: i, ['b' + i]: i % 7 })
        for (let i = 0; i < kinds; i++) {
          for (let r = 0; r < 4; r++) values.push({ ['a' + i]: i + r, ['b' + i]: r })
        }
        for (let i = 0; i < kinds; i++) {
          for (let r = 0; r < 10; r++) values.push({ ['a' + i]: 100 + r, ['b' + i]: r })
        }
        return values
      })(),
    },
  ]
}

async function testWideThresholds (Old, Candidate) {
  for (const testCase of makeWideCases()) {
    const base = `feature=wide case=${testCase.name}`
    const options = { options: { copyBuffers: true } }
    const expectedNormal = runPair(new Old(options), new Old(options), testCase.value)
    const expectedFrame = await frameOutcome(Old, Old, testCase.value, `${base} direction=old->old surface=FrameStream`)
    const expectedBlock = await blockOutcome(Old, Old, testCase.value)
    const checkDictionary = testCase.dictionary !== false
    let expectedDictionary
    if (checkDictionary) {
      const baseNamespace = nextNamespace('wide-dict')
      try {
        expectedDictionary = dictionaryOutcome(Old, Old, baseNamespace, testCase.value)
      } finally {
        cleanupNamespace(baseNamespace)
      }
    }
    for (const [direction, WriterLib, ReaderLib] of [
      ['old->new', Old, Candidate],
      ['new->old', Candidate, Old],
      ['new->new', Candidate, Candidate],
    ]) {
      const context = `${base} direction=${direction}`
      checks++
      const actualNormal = runPair(new WriterLib(options), new ReaderLib(options), testCase.value)
      let issue = outcomeDiff(actualNormal, expectedNormal)
      if (issue) fail(`${context} surface=normal`, issue)
      checks++
      const actualFrame = await frameOutcome(WriterLib, ReaderLib, testCase.value, `${context} surface=FrameStream`)
      issue = outcomeDiff(actualFrame, expectedFrame)
      if (issue) fail(`${context} surface=FrameStream`, issue)
      checks++
      const actualBlock = await blockOutcome(WriterLib, ReaderLib, testCase.value)
      issue = outcomeDiff(actualBlock, expectedBlock)
      if (issue) fail(`${context} surface=BlockFrameStream`, issue)
      if (!checkDictionary) continue
      const namespace = nextNamespace('wide-dict')
      let actualDictionary
      try {
        actualDictionary = dictionaryOutcome(WriterLib, ReaderLib, namespace, testCase.value)
      } finally {
        cleanupNamespace(namespace)
      }
      checks++
      issue = outcomeDiff(actualDictionary, expectedDictionary)
      if (issue) fail(`${context} surface=dictionary`, issue)
    }
  }
}

function findStoredDictionary (namespace) {
  for (const root of STORAGE_ROOTS) {
    const file = path.join(root, namespace, 'SharedStructures.data')
    if (fs.existsSync(file)) return fs.readFileSync(file)
  }
  return null
}

async function testWideDictionaryMatchesOld (Old, Candidate) {
  const values = [
    { first: 1, second: 2 },
    { first: 3, second: 4 },
    ...Array.from({ length: 40 }, (_, i) => ({ [`many_key_${i}`]: i, shared: 'v' + i })),
    {
      outerKey: 1,
      child: { childKey: 2, grand: { grandKey: 3 } },
      list: [{ listA: 1 }, { listB: 2 }, { listA: 3 }],
      nestedMap: { mapVal: 1, secondVal: 2 },
    },
    Object.fromEntries([['한글', 1], ['__proto__', 2], ['k'.repeat(300), 3]]),
  ]
  const expectedValues = values.slice()
  expectedValues[expectedValues.length - 1] = Object.fromEntries([
    ['한글', 1],
    ['__proto_', 2],
    ['k'.repeat(300), 3],
  ])
  const writeAll = (Lib, namespace, context) => {
    const serializer = new Lib({ namespace, options: { copyBuffers: true } })
    const frames = []
    try {
      for (let i = 0; i < values.length; i++) {
        const frame = serializer.serializeWithDictionary(values[i])
        if (frame instanceof Error) throw frame
        frames.push(Buffer.from(frame))
      }
      return { frames, dict: findStoredDictionary(namespace) }
    } catch (err) {
      fail(context, `${err && err.name}: ${err && err.message}`)
      return null
    } finally {
      try { serializer.destroy && serializer.destroy() } catch {}
    }
  }
  const oldNamespace = nextNamespace('wide-dict-old')
  const newNamespace = nextNamespace('wide-dict-new')
  try {
    const oldWritten = writeAll(Old, oldNamespace, 'feature=wideDictionaryMatch direction=old-write')
    const newWritten = writeAll(Candidate, newNamespace, 'feature=wideDictionaryMatch direction=new-write')
    if (!oldWritten || !newWritten) return
    checks++
    if (!oldWritten.dict || !newWritten.dict) {
      fail('feature=wideDictionaryMatch stored-file', 'missing SharedStructures.data')
    } else if (!oldWritten.dict.equals(newWritten.dict)) {
      fail('feature=wideDictionaryMatch stored-file', 'SharedStructures.data differs from 0.2.8')
    }
    for (let i = 0; i < values.length; i++) {
      checks++
      const oldPayload = decompressFramePayload(oldWritten.frames[i], `wide-dict old frame ${i}`)
      const newPayload = decompressFramePayload(newWritten.frames[i], `wide-dict new frame ${i}`)
      if (!oldPayload.equals(newPayload)) {
        fail(`feature=wideDictionaryMatch frame=${i}`, 'decompressed frame/shared ids differ from 0.2.8')
      }
    }
    const oldReader = new Old({ namespace: newNamespace, options: { copyBuffers: true } })
    const newReader = new Candidate({ namespace: oldNamespace, options: { copyBuffers: true } })
    try {
      for (let i = 0; i < values.length; i++) {
        checks++
        const fromNew = oldReader.deserializeWithDictionary(newWritten.frames[i])
        if (fromNew instanceof Error) throw fromNew
        let issue = compareValues(fromNew, expectedValues[i])
        if (issue) fail(`feature=wideDictionaryMatch direction=new-to-old case=${i}`, issue)
        checks++
        const fromOld = newReader.deserializeWithDictionary(oldWritten.frames[i])
        if (fromOld instanceof Error) throw fromOld
        issue = compareValues(fromOld, expectedValues[i])
        if (issue) fail(`feature=wideDictionaryMatch direction=old-to-new case=${i}`, issue)
      }
    } catch (err) {
      checks++
      fail('feature=wideDictionaryMatch cross-read', `${err && err.name}: ${err && err.message}`)
    } finally {
      try { oldReader.destroy && oldReader.destroy() } catch {}
      try { newReader.destroy && newReader.destroy() } catch {}
    }
  } finally {
    cleanupNamespace(oldNamespace)
    cleanupNamespace(newNamespace)
  }
}

async function testWideFirstSeenRecovery (Old, Candidate) {
  const bad = {
    freshHead: 'a',
    freshLong: '가'.repeat(300),
    child: { childKey: 1 },
    get boom () { throw new Error('wide first-seen boom') },
    freshTail: 'z',
  }
  const good = {
    freshHead: 'after',
    freshTail: 'tail',
    child: { childKey: [1, { nestedDeep: 2 }] },
    unicode: '한글',
  }
  const repeated = { freshHead: 'again', freshTail: 'tail', child: { childKey: [3, { nestedDeep: 4 }] }, unicode: '끝' }
  const verifyGood = (label, got) => {
    const issue = compareValues(got, good)
    if (issue) fail(label, issue)
  }
  {
    const serializer = new Candidate({ options: { copyBuffers: true } })
    try {
      let failed = false
      try { serializer.serialize(bad) } catch { failed = true }
      checks++
      if (!failed) fail('feature=wideRecovery surface=normal', 'bad value did not throw')
      const frame = serializer.serialize(good)
      if (frame instanceof Error) throw frame
      verifyGood('feature=wideRecovery surface=normal value', serializer.deserialize(frame))
      const oldGot = new Old({ options: { copyBuffers: true } }).deserialize(frame)
      verifyGood('feature=wideRecovery surface=normal old', oldGot)
      const frame2 = serializer.serialize(repeated)
      if (frame2 instanceof Error) throw frame2
      const issue = compareValues(serializer.deserialize(frame2), repeated)
      if (issue) fail('feature=wideRecovery surface=normal repeated', issue)
    } catch (err) {
      checks++
      fail('feature=wideRecovery surface=normal', `${err && err.name}: ${err && err.message}`)
    }
  }
  for (const surface of ['dictionary', 'frame']) {
    const context = `feature=wideRecovery surface=${surface}`
    const { sink, chunks } = makeChunkSink()
    sink.on('error', () => {})
    const namespace = nextNamespace('wide-recover')
    let serializer = null
    let stream = null
    try {
      let failed = false
      let wire
      if (surface === 'dictionary') {
        serializer = new Candidate({ namespace, options: { copyBuffers: true } })
        try { serializer.serializeWithDictionary(bad) } catch { failed = true }
        checks++
        if (!failed) fail(context, 'bad value did not throw')
        const frame = serializer.serializeWithDictionary(good)
        if (frame instanceof Error) throw frame
        wire = Buffer.from(frame)
      } else {
        serializer = new Candidate({ options: { copyBuffers: true } })
        stream = Candidate.createFrameStream(serializer, sink)
        try { await withTimeout(stream.write(bad), 5000, `${context} bad write`) } catch { failed = true }
        checks++
        if (!failed) fail(context, 'bad value did not throw')
        await withTimeout(stream.write(good), 5000, `${context} good write`)
        wire = Buffer.concat(chunks)
      }
      if (surface === 'dictionary') {
        const oldReader = new Old({ namespace, options: { copyBuffers: true } })
        try {
          verifyGood(`${context} value`, serializer.deserializeWithDictionary(wire))
          verifyGood(`${context} old`, oldReader.deserializeWithDictionary(wire))
        } finally {
          try { oldReader.destroy && oldReader.destroy() } catch {}
        }
      } else {
        verifyGood(`${context} value`, await readFrameValue(Candidate, wire, context))
        verifyGood(`${context} old`, await readFrameValue(Old, wire, context))
      }
    } catch (err) {
      checks++
      fail(context, `${err && err.name}: ${err && err.message}`)
    } finally {
      try { stream && stream.destroy && stream.destroy() } catch {}
      try { serializer && serializer.destroy && serializer.destroy() } catch {}
      try { sink.destroy() } catch {}
      cleanupNamespace(namespace)
    }
  }
  {
    const context = 'feature=wideRecovery surface=block'
    const { sink, chunks } = makeChunkSink()
    sink.on('error', () => {})
    const writer = Candidate.createBlockFrameStream(sink, { blockSize: 1 << 20, flushInterval: 0 })
    const first = { beforeKey: 'before', beforeLong: '가'.repeat(300) }
    try {
      await withTimeout(writer.write(first), 5000, `${context} first write`)
      let failed = false
      try {
        await withTimeout(writer.write(bad), 5000, `${context} bad write`)
      } catch { failed = true }
      checks++
      if (!failed) fail(context, 'bad value did not throw')
      await withTimeout(writer.write(good), 5000, `${context} good write`)
      await withTimeout(writer.write(repeated), 5000, `${context} repeated write`)
      await withTimeout(writer.flush(), 5000, `${context} flush`)
      const expected = [first, good, repeated]
      for (const [label, Lib] of [['candidate', Candidate], ['old', Old]]) {
        const read = await readBlockSequenceWithOptions(Lib, {}, chunks, [expected], `${context} read=${label}`)
        checks++
        if (read.error) fail(`${context} read=${label}`, read.error.message)
      }
    } catch (err) {
      checks++
      fail(context, `${err && err.name}: ${err && err.message}`)
    } finally {
      try { writer.destroy() } catch {}
      try { sink.destroy() } catch {}
    }
  }
}

function testDamagedExtensionData () {
  const cases = [
    ['undefined-len0', [0xc7, 0x00, 0x00]],
    ['undefined-len2', [0xd5, 0x00, 1, 2]],
    ['date-len0', [0xc7, 0x00, 0xff]],
    ['date-len1', [0xd4, 0xff, 0x05]],
    ['date-len2', [0xd5, 0xff, 1, 2]],
    ['date-len3', [0xc7, 3, 0xff, 1, 2, 3]],
    ['date-len4', [0xd6, 0xff, 0, 0, 0, 0]],
    ['date-len5', [0xc7, 5, 0xff, 1, 2, 3, 4, 5]],
    ['date-len8', [0xd7, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]],
    ['date-len12', [0xc8, 0, 12, 0xff, ...Array(12).fill(0)]],
    ['date-len16', [0xd8, 0xff, ...Array(16).fill(7)]],
    ['bigint-len0', [0xc7, 0x00, 0x42]],
    ['bigint-len1', [0xd4, 0x42, 0x80]],
    ['bigint-len8', [0xd7, 0x42, 0, 0, 0, 0, 0, 0, 0, 1]],
    ['typed-len0', [0xc7, 0x00, 0x74]],
    ['typed-len1', [0xd4, 0x74, 1]],
    ['typed-u16', [0xc7, 3, 0x74, 4, 2, 3]],
    ['set-non-array', [0xd4, 0x73, 0, 0x02]],
    ['set-empty', [0xd4, 0x73, 0, 0x90]],
    ['set-array2', [0xd4, 0x73, 0, 0x92, 5, 6]],
    ['set-array16', [0xd5, 0x73, 0, 0, 0xdc, 0, 2, 5, 6]],
    ['set-truncated', [0xd4, 0x73, 0, 0x92, 1]],
    ['set-mismatch', [0xd4, 0x73, 0, 0xdc, 0, 2, 3]],
    ['unknown-type', [0xd4, 0x99, 0]],
    ['error-truncated', [0xd4, 0x65, 0]],
    ['error-int-child', [0xd4, 0x65, 0, 5]],
    ['regexp-truncated', [0xd4, 0x78, 0]],
    ['regexp-int-child', [0xd4, 0x78, 0, 5]],
  ]
  const marker = [0xd4, 0x21, 0x00, 0x01]
  const reader = new Candidate({ options: { copyBuffers: true } })
  try {
    for (const [name, ext] of cases) {
      const fastFrame = makeFrame(ext)
      const generalFrame = makeFrame([0x92, ...marker, ...ext])
      const fast = syncOutcome(() => reader.deserialize(fastFrame))
      const general = syncOutcome(() => reader.deserialize(generalFrame))
      checks++
      const context = `feature=extensionData case=${name}`
      if (fast.stage !== general.stage) {
        fail(context, `stage fast=${fast.stage} general=${general.stage}`)
        continue
      }
      if (fast.stage === 'value') {
        if (!Array.isArray(general.value) || general.value.length !== 2) {
          fail(context, `general decoder result shape expected array[2], got ${valueText(general.value)}`)
          continue
        }
        const issue = compareValues(fast.value, general.value[1])
        if (issue) fail(context, issue)
      } else {
        const issue = compareErrors(fast.error, general.error)
        if (issue) fail(context, issue)
      }
    }
  } finally {
    try { reader.destroy && reader.destroy() } catch {}
  }
}

function msgpackU32 (n) {
  return Buffer.from([n >>> 24, n >>> 16, n >>> 8, n])
}

function msgpackStr32 (bytes) {
  return Buffer.concat([Buffer.from([0xdb]), msgpackU32(bytes.length), bytes])
}

function makeWideRawCases () {
  const map32 = (keyAt, valueAt) => {
    const parts = [0xde, 0, 32]
    for (let i = 0; i < 32; i++) {
      if (i === keyAt) parts.push(0xa1, 0xff)
      else parts.push(i)
      if (i === valueAt) parts.push(0xa1, 0xff)
      else parts.push(i)
    }
    return Buffer.from(parts)
  }
  const stringFirst = (() => {
    const parts = [0xde, 0x20, 0x00]
    for (let i = 0; i < 8192; i++) {
      if (i === 0) parts.push(0xa1, 0xff)
      else parts.push(i & 63)
      parts.push(i & 63)
    }
    return Buffer.from(parts)
  })()
  const longKey = Buffer.alloc(131065, 0x61)
  const badLongKey = Buffer.alloc(131065, 0x61)
  badLongKey[131064] = 0xff
  const recordDef = (keyBytes) => Buffer.concat([
    Buffer.from([0x92, 0xd4, 0x72, 0x40, 0x92]),
    msgpackStr32(keyBytes),
    Buffer.from([0xa1, 0x62]),
  ])
  const unknownIdMap = (keyAt, valueAt) => {
    const parts = [0xde, 0, 32]
    for (let i = 0; i < 32; i++) {
      parts.push(i === keyAt ? 0x40 : i)
      parts.push(i === valueAt ? 0x40 : i)
    }
    return Buffer.from(parts)
  }
  const fallbackMap = (() => {
    const parts = [0xde, 0, 32]
    for (let i = 0; i < 32; i++) {
      parts.push(i)
      if (i === 20) parts.push(0xd4, 0x21, 0x00, 0x01)
      else parts.push(i)
    }
    return Buffer.from(parts)
  })()
  const newRecordDef = Buffer.from([
    0xd4, 0x72, 0x40, 0x92,
    0xa1, 0x61, 0xa1, 0x62,
    1, 2,
  ])
  return [
    { name: 'wide-map-unknown-id-key', payload: unknownIdMap(0, -1) },
    { name: 'wide-map-unknown-id-value', payload: unknownIdMap(-1, 0) },
    { name: 'wide-map-fallback-ext', payload: fallbackMap },
    {
      name: 'wide-map-before-record-def',
      payload: Buffer.concat([Buffer.from([0x92]), unknownIdMap(-1, -1), newRecordDef]),
    },
    { name: 'wide-map-invalid-key', payload: map32(20, -1) },
    { name: 'wide-map-invalid-value', payload: map32(-1, 20) },
    { name: 'wide-map-invalid-string-first', payload: stringFirst },
    { name: 'wide-map-truncated-key', payload: Buffer.from([0xde, 0, 32, 0, 1, 1, 2, 0xa5, 0x61]) },
    { name: 'wide-map-truncated-value', payload: Buffer.from([0xde, 0, 32, 0, 1, 1, 2, 2, 3]) },
    { name: 'wide-record-invalid-key', payload: Buffer.concat([recordDef(badLongKey), Buffer.from([1, 2, 0x40, 3, 4])]) },
    {
      name: 'wide-record-truncated-keys',
      payload: Buffer.concat([
        Buffer.from([0x92, 0xd4, 0x72, 0x40, 0x92, 0xdb]),
        msgpackU32(131065),
        Buffer.alloc(70000, 0x61),
      ]),
    },
    { name: 'wide-record-truncated-value', payload: Buffer.concat([recordDef(longKey), Buffer.from([1])]) },
  ]
}

function mpArrayHeader (n) {
  if (n < 16) return Buffer.from([0x90 | n])
  if (n < 0x10000) return Buffer.from([0xdc, n >>> 8, n & 0xff])
  return Buffer.from([0xdd, n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
}

function mpString (text) {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length < 32) return Buffer.concat([Buffer.from([0xa0 | bytes.length]), bytes])
  if (bytes.length < 0x100) return Buffer.concat([Buffer.from([0xd9, bytes.length]), bytes])
  if (bytes.length < 0x10000) return Buffer.concat([Buffer.from([0xda, bytes.length >>> 8, bytes.length & 0xff]), bytes])
  return Buffer.concat([Buffer.from([0xdb]), msgpackU32(bytes.length), bytes])
}

function mpRecordDefinition (keys, values) {
  return Buffer.concat([
    Buffer.from([0xd4, 0x72, 0x40]),
    mpArrayHeader(keys.length),
    ...keys.map(mpString),
    ...values,
  ])
}

function rawRepeatedValues (keyCount, salt) {
  const out = Buffer.alloc(keyCount + 1)
  out[0] = 0xa1
  out[1] = 0x76
  for (let j = 1; j < keyCount; j++) {
    out[1 + j] = j === keyCount - 1 ? (salt % 31) + 1 : ((j - 1) % 31) + 1
  }
  return out
}

function rawRepeatedPayload (keys, refs) {
  const values = new Array(31)
  const valuesFor = (salt) => {
    const s = salt % 31
    if (values[s] === undefined) values[s] = rawRepeatedValues(keys.length, s)
    return values[s]
  }
  const parts = [
    Buffer.concat([
      mpArrayHeader(refs + 1),
      Buffer.from([0xd4, 0x72, 0x40]),
      mpArrayHeader(keys.length),
      ...keys.map(mpString),
    ]),
    valuesFor(0),
  ]
  const refToken = Buffer.from([0x40])
  for (let i = 0; i < refs; i++) parts.push(refToken, valuesFor(i + 1))
  return Buffer.concat(parts)
}

function checkRawRepeatedRecords (actual, keys, refs, context) {
  checks++
  if (!Array.isArray(actual) || actual.length !== refs + 1) {
    fail(context, `expected array of ${refs + 1}, got ${Array.isArray(actual) ? actual.length : valueText(actual)}`)
    return
  }
  const sanitized = keys.map((key) => key === '__proto__' ? '__proto_' : key)
  const count = keys.length
  for (let i = 0; i < actual.length; i++) {
    const obj = actual[i]
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      fail(`${context} item=${i}`, `expected object, got ${valueText(obj)}`)
      return
    }
    if (Object.getPrototypeOf(obj) !== Object.prototype) {
      fail(`${context} item=${i}`, 'unexpected prototype')
      return
    }
    const own = Object.keys(obj)
    if (own.length !== count) {
      fail(`${context} item=${i}`, `expected ${count} keys, got ${own.length}`)
      return
    }
    for (let j = 0; j < count; j++) {
      if (own[j] !== sanitized[j]) {
        fail(`${context} item=${i} key=${j}`, `expected key length ${sanitized[j].length}, got length ${own[j].length}`)
        return
      }
      const expected = j === 0 ? 'v' : j === count - 1 ? (i % 31) + 1 : ((j - 1) % 31) + 1
      if (obj[sanitized[j]] !== expected) {
        fail(`${context} item=${i} key=${j}`, `expected value ${expected}, got ${valueText(obj[sanitized[j]])}`)
        return
      }
    }
  }
}

function checkHugeRecord (actual, keys, values, context) {
  checks++
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
    fail(context, `expected object, got ${valueText(actual)}`)
    return
  }
  const own = Object.keys(actual)
  if (own.length !== keys.length) {
    fail(context, `expected ${keys.length} keys, got ${own.length}`)
    return
  }
  for (let i = 0; i < keys.length; i++) {
    if (own[i] !== keys[i]) {
      fail(context, `key ${i} length expected ${keys[i].length}, got ${own[i].length}`)
      return
    }
    if (actual[keys[i]] !== values[i]) {
      fail(context, `key ${i} expected ${valueText(values[i])}, got ${valueText(actual[keys[i]])}`)
      return
    }
  }
}

async function testConstructorTiers (Old, Candidate) {
  const keys17 = ['__proto__', ...Array.from({ length: 16 }, (_, i) => 'k' + i)]
  const keys257 = ['__proto__', ...Array.from({ length: 256 }, (_, i) => 'k' + i)]
  const keyA = 'a'.repeat(70000)
  const keyB = 'b'.repeat(70000)
  const wideKeys = ['__proto__', keyA, keyB]
  const wideKeys17 = ['__proto__', 'g'.repeat(140000), ...Array.from({ length: 15 }, (_, i) => 'w' + i)]
  const wideKeys257 = ['__proto__', ...Array.from({ length: 255 }, (_, i) => 'k' + i), 'L'.repeat(131073)]
  const decodeFrame = (Lib, frame) => {
    const serializer = new Lib({ options: { copyBuffers: true } })
    try {
      return syncOutcome(() => serializer.deserialize(frame))
    } finally {
      try { serializer.destroy() } catch {}
    }
  }
  for (const testCase of [
    { name: 'shape-below16', keys: keys17, refs: 10 },
    { name: 'shape-between', keys: keys17, refs: 100 },
    { name: 'shape-above', keys: keys17, refs: 8300 },
    { name: 'shape-keys257-below16', keys: keys257, refs: 10 },
    { name: 'shape-keys257-between', keys: keys257, refs: 100 },
    { name: 'wide-below16', keys: wideKeys, refs: 9 },
    { name: 'wide-between', keys: wideKeys, refs: 99 },
    { name: 'wide-above', keys: wideKeys, refs: 8300 },
    { name: 'wide-keys17', keys: wideKeys17, refs: 100 },
    { name: 'wide-keys257', keys: wideKeys257, refs: 20 },
  ]) {
    const frame = makeFrame(rawRepeatedPayload(testCase.keys, testCase.refs))
    for (const [label, Lib] of [['old', Old], ['new', Candidate]]) {
      const context = `feature=constructorTier case=${testCase.name} surface=normal version=${label}`
      const outcome = decodeFrame(Lib, frame)
      checks++
      if (outcome.stage !== 'value') {
        fail(context, `${outcome.error && outcome.error.name}: ${outcome.error && outcome.error.message}`)
      } else {
        checkRawRepeatedRecords(outcome.value, testCase.keys, testCase.refs, context)
      }
    }
  }
  for (const testCase of [
    { name: 'slot-below16', keys: wideKeys, refs: 9 },
    { name: 'slot-between', keys: wideKeys, refs: 99 },
    { name: 'slot-above', keys: wideKeys, refs: 8300 },
    { name: 'slot-keys17', keys: wideKeys17, refs: 100 },
    { name: 'slot-keys257', keys: wideKeys257, refs: 20 },
  ]) {
    const payload = rawRepeatedPayload(testCase.keys, testCase.refs)
    for (const [label, Lib] of [['old', Old], ['new', Candidate]]) {
      const context = `feature=constructorTier case=${testCase.name} surface=slots version=${label}`
      const outcome = await rawBlockOutcome(Lib, payload)
      checks++
      if (outcome.stage !== 'value' || !Array.isArray(outcome.value) || outcome.value[1] !== 0) {
        fail(context, outcome.stage === 'value'
          ? `unexpected block outcome ${outcome.value && outcome.value[1]}`
          : `${outcome.error && outcome.error.name}: ${outcome.error && outcome.error.message}`)
      } else {
        checkRawRepeatedRecords(outcome.value[0], testCase.keys, testCase.refs, context)
      }
    }
  }

  const keyC = 'c'.repeat(70000)
  const keyD = 'd'.repeat(70000)
  const nestedCD = mpRecordDefinition([keyC, keyD], [Buffer.from([5, 6])])
  const outerAB = mpRecordDefinition([keyA, keyB], [nestedCD, Buffer.from([20])])
  const nestedAB = mpRecordDefinition([keyA, keyB], [Buffer.from([12, 13])])
  const outerCD = mpRecordDefinition([keyC, keyD], [nestedAB, Buffer.from([30])])
  const parts = [mpArrayHeader(24), mpRecordDefinition([keyA, keyB], [Buffer.from([1, 2])])]
  for (let i = 0; i < 17; i++) parts.push(Buffer.from([0x40, 3 + (i & 3), 7]))
  parts.push(outerAB, Buffer.from([0x40, 7, 9]), Buffer.from([0x40, 10, 11]))
  parts.push(outerCD, Buffer.from([0x40, 14, 15]), Buffer.from([0x40, 16, 17]))
  const redefinitionPayload = Buffer.concat(parts)
  for (const [label, Lib] of [['old', Old], ['new', Candidate]]) {
    const context = `feature=constructorTier case=slot-nested-redefinition version=${label}`
    const outcome = await rawBlockOutcome(Lib, redefinitionPayload)
    checks++
    if (outcome.stage !== 'value' || !Array.isArray(outcome.value) || outcome.value[1] !== 0) {
      fail(context, outcome.stage === 'value'
        ? `unexpected block outcome ${outcome.value && outcome.value[1]}`
        : `${outcome.error && outcome.error.name}: ${outcome.error && outcome.error.message}`)
      continue
    }
    const actual = outcome.value[0]
    if (!Array.isArray(actual) || actual.length !== 24) {
      fail(context, `expected array of 24, got ${Array.isArray(actual) ? actual.length : valueText(actual)}`)
      continue
    }
    checkHugeRecord(actual[0], [keyA, keyB], [1, 2], `${context} item=0`)
    for (let i = 0; i < 17; i++) {
      checkHugeRecord(actual[1 + i], [keyA, keyB], [3 + (i & 3), 7], `${context} item=${1 + i}`)
    }
    const outerOne = actual[18]
    checks++
    if (!outerOne || !outerOne[keyA] || !outerOne[keyB]) {
      fail(`${context} item=18`, 'missing outer values')
    } else {
      checkHugeRecord(outerOne[keyA], [keyC, keyD], [5, 6], `${context} item=18 nested`)
      checkHugeRecord(outerOne, [keyA, keyB], [outerOne[keyA], 20], `${context} item=18`)
    }
    checkHugeRecord(actual[19], [keyC, keyD], [7, 9], `${context} item=19`)
    checkHugeRecord(actual[20], [keyC, keyD], [10, 11], `${context} item=20`)
    const outerTwo = actual[21]
    checks++
    if (!outerTwo || !outerTwo[keyC] || !outerTwo[keyD]) {
      fail(`${context} item=21`, 'missing outer values')
    } else {
      checkHugeRecord(outerTwo[keyC], [keyA, keyB], [12, 13], `${context} item=21 nested`)
      checkHugeRecord(outerTwo, [keyC, keyD], [outerTwo[keyC], 30], `${context} item=21`)
    }
    checkHugeRecord(actual[22], [keyA, keyB], [14, 15], `${context} item=22`)
    checkHugeRecord(actual[23], [keyA, keyB], [16, 17], `${context} item=23`)
  }
}

async function testWideRawFrames (Old, Candidate) {
  for (const testCase of makeWideRawCases()) {
    const frame = makeFrame(testCase.payload)
    const context = `feature=wideRaw case=${testCase.name}`
    checks++
    let issue = (() => {
      const expected = syncOutcome(() => new Old({ options: { copyBuffers: true } }).deserialize(frame))
      const actual = syncOutcome(() => new Candidate({ options: { copyBuffers: true } }).deserialize(frame))
      return outcomeDiff(actual, expected)
    })()
    if (issue) fail(`${context} surface=normal`, issue)
    checks++
    const expectedFrame = await rawFrameOutcome(Old, frame)
    const actualFrame = await rawFrameOutcome(Candidate, frame)
    issue = outcomeDiff(actualFrame, expectedFrame)
    if (issue) fail(`${context} surface=FrameStream`, issue)
    checks++
    const expectedBlock = await rawBlockOutcome(Old, testCase.payload)
    const actualBlock = await rawBlockOutcome(Candidate, testCase.payload)
    issue = outcomeDiff(actualBlock, expectedBlock)
    if (issue) fail(`${context} surface=BlockFrameStream`, issue)
    const oldNamespace = nextNamespace('wide-raw')
    const newNamespace = nextNamespace('wide-raw')
    try {
      checks++
      const expectedDictionary = syncOutcome(() => new Old({ namespace: oldNamespace }).deserializeWithDictionary(frame))
      const actualDictionary = syncOutcome(() => new Candidate({ namespace: newNamespace }).deserializeWithDictionary(frame))
      issue = outcomeDiff(actualDictionary, expectedDictionary)
      if (issue) fail(`${context} surface=dictionary`, issue)
    } finally {
      cleanupNamespace(oldNamespace)
      cleanupNamespace(newNamespace)
    }
  }
}

// ---- values of 2**28 bytes/units and repeated 250 MB values ----

const LARGE_BYTES = 1 << 28
// Node 20 cannot decode more than 0x1fffffe8 UTF-8 bytes into one string (0.2.8 fails there too).
const LARGE_KOREAN_UNITS = Number(process.versions.node.split('.')[0]) === 20 ? 1 << 27 : LARGE_BYTES
const REPEATED_BYTES = 250 * 1024 * 1024
const LARGE_SMALL_VALUE = { ok: 1, s: 'small', list: [20, 21] }
const LARGE_KINDS = ['bin', 'f64', 'ascii', 'korean', 'json']
const LARGE_PAIRS = [
  ['old->new', 'old', 'new'], ['new->old', 'new', 'old'],
  ['new->new', 'new', 'new'], ['old->old', 'old', 'old'],
]
const MIB = 1024 * 1024
const LARGE_PARTS = {
  a: [['f64', 490 * MIB]],
  b1: [['f64', 250 * MIB], ['f64', 250 * MIB], ['f64', 250 * MIB], ['bin', 8192]],
  b2: [['f64', 200 * MIB], ['f64', 200 * MIB], ['f64', 200 * MIB], ['nums', 20000000]],
  c: [['ascii', 200 * MIB], ['ascii', 200 * MIB], ['ascii', 200 * MIB]],
  d: [['small', 600 * MIB]],
}

class LargeToJSON {
  constructor (bytes) { this.bytes = bytes }
  toJSON () { return this.bytes }
}

function makeLargeValue (kind, size) {
  if (kind === 'json') return new LargeToJSON(makeLargeValue('bin', size))
  if (kind === 'bin') {
    const b = Buffer.alloc(size, 3)
    b[0] = 1; b[size >> 1] = 7; b[size - 1] = 9
    return b
  }
  if (kind === 'f64') {
    const f = new Float64Array(size / 8)
    f[0] = 1.5; f[f.length >> 1] = -3.5; f[f.length - 1] = 2.5
    return f
  }
  if (kind === 'ascii') return 'a'.repeat(size - 1) + 'z'
  if (kind === 'korean') return '가'.repeat(size - 1) + '나'
  if (kind === 'nums') return Array.from({ length: size }, (_, i) => i + 0.5)
  if (kind === 'small') return Array.from({ length: Math.floor(size / 102) }, (_, i) => String(i).padStart(100, 'x'))
  throw new Error(`unknown large kind ${kind}`)
}

function checkLargeValue (kind, got, size = LARGE_BYTES) {
  if (!got || typeof got !== 'object' || got.after !== 'tail') throw new Error('bad object')
  const v = got.v
  if (kind === 'nums' || kind === 'small') {
    const count = kind === 'nums' ? size : Math.floor(size / 102)
    const make = kind === 'nums' ? (i) => i + 0.5 : (i) => String(i).padStart(100, 'x')
    const step = Math.max(1, Math.floor(count / 4096))
    if (!Array.isArray(v) || v.length !== count || v[0] !== make(0) ||
      v[count >> 1] !== make(count >> 1) || v[count - 1] !== make(count - 1)) throw new Error(`bad ${kind}`)
    for (let i = 0; i < count; i += step) if (v[i] !== make(i)) throw new Error(`bad ${kind} at ${i}`)
    return
  }
  if (kind === 'ascii' || kind === 'korean') {
    const first = kind === 'ascii' ? 0x61 : 0xac00
    const last = kind === 'ascii' ? 0x7a : 0xb098
    if (typeof v !== 'string' || v.length !== size || v.charCodeAt(0) !== first ||
      v.charCodeAt(size >> 1) !== first || v.charCodeAt(size - 1) !== last) {
      throw new Error(`bad ${kind} string`)
    }
  } else if (kind === 'f64') {
    const n = size / 8
    if (!(v instanceof Float64Array) || v.length !== n || v[0] !== 1.5 ||
      v[n >> 1] !== -3.5 || v[n - 1] !== 2.5) throw new Error('bad Float64Array')
  } else if (!ArrayBuffer.isView(v) || v.byteLength !== size || v[0] !== 1 ||
    v[size >> 1] !== 7 || v[size - 1] !== 9) {
    throw new Error('bad binary')
  }
}

const largeChildLoad = (name) => name === 'old' ? require(path.resolve(process.env.JSERIAL_OLD)) : Candidate

function largeResult (label, result) {
  if (result instanceof Error) throw new Error(`${label}: ${result.message}`)
  return result
}

function checkLargeSmall (got) {
  const issue = compareValues(got, LARGE_SMALL_VALUE)
  if (issue) throw new Error(`small value: ${issue}`)
}

async function largeChildPlain (payload) {
  const Writer = largeChildLoad(payload.writer)
  const Reader = largeChildLoad(payload.reader)
  const dictionary = payload.mode === 'dict'
  const namespace = dictionary ? nextNamespace('lv-dict') : null
  const options = { ...(namespace && { namespace }), options: { copyBuffers: true } }
  let writer = new Writer(options)
  const write = (v) => dictionary ? writer.serializeWithDictionary(v) : writer.serialize(v)
  const parts = payload.parts || [[payload.kind, payload.kind === 'korean' ? LARGE_KOREAN_UNITS : LARGE_BYTES]]
  let value = { after: 'tail' }
  for (let i = 0; i < parts.length; i++) value['v' + i] = makeLargeValue(parts[i][0], parts[i][1])
  const frame = largeResult('write large', write(value))
  const smallFrame = largeResult('write small', write(LARGE_SMALL_VALUE))
  value = null
  writer = null
  if (global.gc) global.gc()
  const reader = new Reader(options)
  const read = (f) => dictionary ? reader.deserializeWithDictionary(f) : reader.deserialize(f)
  const got = largeResult('read large', read(frame))
  if (!got || typeof got !== 'object' || got.after !== 'tail') throw new Error('bad object')
  for (let i = 0; i < parts.length; i++) checkLargeValue(parts[i][0], { v: got['v' + i], after: 'tail' }, parts[i][1])
  checkLargeSmall(largeResult('read small', read(smallFrame)))
  if (namespace) cleanupNamespace(namespace)
}

async function largeChildFrameStream (payload) {
  const Writer = largeChildLoad(payload.writer)
  const Reader = largeChildLoad(payload.reader)
  const { sink, chunks } = makeChunkSink()
  const writeStream = Writer.createFrameStream(new Writer(), sink)
  let value = { v: makeLargeValue(payload.kind, LARGE_BYTES), after: 'tail' }
  await withTimeout(writeStream.write(value), 180000, 'large write')
  const largeWire = Buffer.concat(chunks)
  chunks.length = 0
  await withTimeout(writeStream.write(LARGE_SMALL_VALUE), 180000, 'small write')
  const smallWire = Buffer.concat(chunks)
  value = null
  const receive = new PassThrough({ highWaterMark: 1 << 20 })
  const readStream = Reader.createFrameStream(new Reader(), receive)
  receive.write(largeWire)
  checkLargeValue(payload.kind, await withTimeout(readStream.read(), 180000, 'large read'))
  receive.write(smallWire)
  checkLargeSmall(await withTimeout(readStream.read(), 180000, 'small read'))
}

function largeChildStringFlush () {
  const isDeepStrictEqual = require('node:util').isDeepStrictEqual
  const Old = largeChildLoad('old')
  const New = largeChildLoad('new')
  const O = new Old({ options: { copyBuffers: true } })
  const N = new New({ options: { copyBuffers: true } })
  const many = (n) => Array.from({ length: n }, (_, i) => 'abcdefgh'.repeat(25) + i)
  const big = many(90000)
  const cases = {
    arr: () => many(200000),
    rec: () => ({ a: 'x', b: big, c: '\ud83d', d: '\ude00', e: big, ['k\ud83d']: 'z', f: '한글' }),
    nest: () => Array.from({ length: 300 }, (_, i) => ({
      ['u' + i]: 'v' + i, list: big.slice(0, 900), ['w' + i]: '가' + i,
    })),
    map: () => new Map([['a', big], ['b\ud83d', '\ude00x'], [1, big.slice(5)]]),
    deep: () => ({ q: { w: { e: big, r: '1' }, t: big }, y: '2' }),
    sur: () => many(90000).map((s, i) => i % 7 ? s : s + '\ud83d').concat('\ude00'),
  }
  for (const name of Object.keys(cases)) {
    let value = cases[name]()
    const expected = O.deserialize(O.serialize(value))
    for (const [Writer, Reader, label] of [[N, N, 'new>new'], [N, O, 'new>old'], [O, N, 'old>new']]) {
      const got = Reader.deserialize(Writer.serialize(value))
      if (!isDeepStrictEqual(got, expected)) throw new Error(`${name} ${label}: mismatch`)
    }
    value = null
    if (global.gc) global.gc()
  }
}

function largeChildFailcompress (payload) {
  const dictionary = payload.dictionary === true
  const namespace = dictionary ? nextNamespace('lv-fail') : null
  const options = { ...(namespace && { namespace }), options: { copyBuffers: true } }
  const serializer = new Candidate(options)
  try {
    const write = (v) => dictionary ? serializer.serializeWithDictionary(v) : serializer.serialize(v)
    const read = (f) => dictionary ? serializer.deserializeWithDictionary(f) : serializer.deserialize(f)
    let a = Buffer.alloc(975 * MIB)
    let b = Buffer.alloc(975 * MIB)
    if (!(write({ a, b }) instanceof Error)) throw new Error('1950 MB write did not fail')
    a = null
    b = null
    if (global.gc) global.gc()
    const frame = largeResult('write small after failure', write(LARGE_SMALL_VALUE))
    const got = largeResult('read small after failure', read(frame))
    const issue = compareValues(got, LARGE_SMALL_VALUE)
    if (issue) throw new Error(`small after failure: ${issue}`)
  } finally {
    serializer.destroy()
    if (namespace) cleanupNamespace(namespace)
  }
}

function largeChildRepeated () {
  const serializer = new Candidate()
  for (let round = 0; round < 2; round++) {
    for (const kind of ['ascii', 'f64', 'bin']) {
      const label = `round ${round} ${kind}`
      let value = { v: makeLargeValue(kind, REPEATED_BYTES), after: 'tail' }
      const frame = largeResult(`${label} write`, serializer.serialize(value))
      value = null
      const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
      const got = largeResult(`${label} read`, serializer.deserialize(bytes))
      checkLargeValue(kind, got, REPEATED_BYTES)
    }
  }
}

async function largeChildMain () {
  const payload = JSON.parse(process.argv[3])
  if (payload.mode === 'repeated') return largeChildRepeated()
  if (payload.mode === 'frame') return largeChildFrameStream(payload)
  if (payload.mode === 'flush') return largeChildStringFlush()
  if (payload.mode === 'failcompress') return largeChildFailcompress(payload)
  return largeChildPlain(payload)
}

function checkLargeChild (context, payload) {
  const args = []
  if (payload.maxOldSpace) args.push(`--max-old-space-size=${payload.maxOldSpace}`)
  if (payload.exposeGC) args.push('--expose-gc')
  args.push(__filename, '--large-child', JSON.stringify(payload))
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8', env: process.env, maxBuffer: 1 << 20, timeout: 300000,
  })
  if (result.error) return check(context, false, result.error.message)
  if (result.status === 0) return check(context, true)
  const lines = `${result.stderr || ''}\n${result.stdout || ''}`.trim().split('\n')
  check(context, false, `exit ${result.status}: ${(lines[lines.length - 1] || '').slice(0, 300)}`)
}

function testLargeCases () {
  for (const [pair, writer, reader] of LARGE_PAIRS) {
    for (const kind of LARGE_KINDS) {
      checkLargeChild(`feature=largeValues pair=${pair} kind=${kind}`, { mode: 'normal', kind, writer, reader })
    }
    checkLargeChild(`feature=largeDictionary pair=${pair} kind=bin`, { mode: 'dict', kind: 'bin', writer, reader })
    checkLargeChild(`feature=largeFrameStream pair=${pair} kind=bin`, { mode: 'frame', kind: 'bin', writer, reader })
  }
  checkLargeChild('feature=repeatedLargeValues', { mode: 'repeated' })
  for (const [label, feature, writer, reader] of [
    ['feature=largeA pair=old->new', 'a', 'old', 'new'],
    ['feature=largeB f64x3+bin pair=new->old', 'b1', 'new', 'old'],
    ['feature=largeB f64x3+nums pair=new->new', 'b2', 'new', 'new'],
    ['feature=largeC strings pair=old->new', 'c', 'old', 'new'],
    ['feature=largeD shortStrings pair=old->new', 'd', 'old', 'new'],
    ['feature=largeD shortStrings pair=new->old', 'd', 'new', 'old'],
    ['feature=largeD shortStrings pair=new->new', 'd', 'new', 'new'],
  ]) {
    checkLargeChild(label, {
      mode: 'normal', parts: LARGE_PARTS[feature], writer, reader, exposeGC: true,
      // Node 20's default heap cannot build the 6M-string value.
      ...(feature === 'd' && { maxOldSpace: 4096 }),
    })
  }
  checkLargeChild('feature=largeStringFlush', { mode: 'flush', exposeGC: true })
  checkLargeChild('feature=largeFailedCompression mode=normal', { mode: 'failcompress', dictionary: false, exposeGC: true })
  checkLargeChild('feature=largeFailedCompression mode=dict', { mode: 'failcompress', dictionary: true, exposeGC: true })
}

async function main () {
  process.exitCode = 1
  if (!process.env.JSERIAL_OLD) {
    console.error('FAIL JSERIAL_OLD must point to the 0.2.8 lib/jserial.js')
    process.exitCode = 1
    return
  }
  let Old
  try {
    Old = require(path.resolve(process.env.JSERIAL_OLD))
  } catch (err) {
    console.error(`FAIL cannot load JSERIAL_OLD: ${err && err.message}`)
    process.exitCode = 1
    return
  }
  registerSimpleExtension(Candidate)
  registerSimpleExtension(Old)
  testValues(Old, Candidate)
  testManyShapes(Old, Candidate)
  testInvalidFrames(Old, Candidate)
  runNested(Candidate)
  testDictionaryInProcess(Old, Candidate)
  testDictionaryAcrossProcesses(Old, Candidate)
  testDictionaryLiveInstances(Old, Candidate)
  testJsonSerializerOptions(Old, Candidate)
  testCopyBuffersAlias(Old, Candidate)
  await testCopyBuffersExactMemory(Old, Candidate)
  await testBlockStreams(Old, Candidate)
  await testWideRecordSlotWrapAndHostHoles(Old, Candidate)
  await testBlockPackrOptions(Old, Candidate)
  await testBlockCopyBuffersMulti(Old, Candidate)
  testExtensionPackers()
  testMsgpackrNotLoaded()
  testNoCodegenChild()
  testNativeAccelerationStates()
  await testBlockFrameStreamEdgeCases(Old, Candidate)
  await testBlockFrameStreamRejectedWrite(Old, Candidate)
  await testSendFailureRecovery(Old, Candidate)
  await testReviewCoreFixes(Old, Candidate)
  testFloatRuns(Old, Candidate)
  await testReviewBlockMixedFastPaths(Old, Candidate)
  await testReviewSlotGeneration(Candidate)
  testReviewClearPrevious(Candidate)
  await testWideThresholds(Old, Candidate)
  await testWideDictionaryMatchesOld(Old, Candidate)
  await testWideFirstSeenRecovery(Old, Candidate)
  testWideDictionaryReload(Old, Candidate)
  testDictionarySameInstance(Old, Candidate)
  testDictionaryFailedWriteFreshReaders(Old, Candidate)
  testDictionaryFullStructures(Old, Candidate)
  await testCoreSlotNamespaces()
  await testWideSequentialReload(Old, Candidate)
  await testWideSequentialSlots(Old, Candidate)
  await testWideReadWriteIntegration(Old, Candidate)
  await testHostBinaryWriteSources(Candidate, Old)
  await testHostBinaryDeferredCopies(Old, Candidate)
  await testRefilledBuffers(Old, Candidate)
  testWriteBackOwnViews(Old, Candidate)
  testReadsKeepOwnMemory(Old, Candidate)
  testViewInputsAndDecodedBinaries(Old, Candidate)
  testRandomRecordsMatchOldBytes(Old, Candidate)
  testDamagedExtensionData()
  await testConstructorTiers(Old, Candidate)
  await testWideRawFrames(Old, Candidate)
  testBigIntBoundaries(Old, Candidate)
  await testBigIntBoundaryBlockStreams(Old, Candidate)
  testBinaryReferences(Old, Candidate)
  await testBinaryReferenceBlockStreams(Old, Candidate)
  await testBinaryViewLifetime(Candidate)
  await testBlockCopyBuffersFragments(Old, Candidate)
  testOneByteIntegerDeserialize(Old, Candidate)
  await testOneByteIntegerFrameStreams(Old, Candidate)
  await testOneByteIntegerBlockStreams(Old, Candidate)
  testNumericMapKeysAndBundledLengths(Old, Candidate)
  testIntegerMapKeysAndTruncations(Old, Candidate)
  testLargeCases()
  if (failures.length > 0) {
    console.error(`FAIL ${failures.length} check(s) failed:`)
    for (const failure of failures) console.error(`- ${failure}`)
    process.exitCode = 1
  } else {
    console.log(`PASS core compatibility (${checks} checks)`)
    process.exitCode = 0
  }
}

if (require.main === module) {
  const mode = process.argv[2]
  const run = mode === '--dict-child'
    ? async () => dictChildMain()
    : mode === '--large-child'
      ? largeChildMain
      : mode === '--no-msgpackr-child'
        ? noMsgpackrChildMain
        : mode === '--codegen-child'
          ? codegenChildMain
          : mode === '--native-child'
            ? nativeChildMain
            : main
  Promise.resolve().then(run).catch((err) => {
    if (mode === '--large-child') console.error(err && err.message ? err.message : String(err))
    else console.error(err && err.stack ? err.stack : String(err))
    process.exit(1)
  })
}
