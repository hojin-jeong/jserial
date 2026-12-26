'use strict'

// Cross-version compatibility test for the 0.2.8 public API.
// Run as JSERIAL_LEGACY=<dir> node tests/legacy-compat.test.js, where
// <dir>/<version>/node_modules/jserial contains the legacy releases.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { Duplex, PassThrough } = require('node:stream')
const { inspect } = require('node:util')

const CANDIDATE = 'candidate'
const CANDIDATE_PATH = path.join(__dirname, '..', 'lib', 'jserial')
const LEGACY_VERSIONS = ['0.1.16', '0.1.17', '0.2.6']
const STREAM_TIMEOUT_MS = 5000
const WORKER_TIMEOUT_MS = 20000
let activeContext = null

const stats = {
  default: {},
  bundled: {},
  dictionary: {},
  frameStream: {},
  blockFrameStream: {},
  oneByteInteger: {},
}

function count (feature, key, n = 1) {
  stats[feature][key] = (stats[feature][key] || 0) + n
}

function fail (context, error) {
  const message = error && error.message ? error.message : String(error)
  throw new Error(`FAIL ${context} :: ${message}`)
}

async function withContext (context, fn) {
  try {
    return await fn()
  } catch (err) {
    if (err && typeof err.message === 'string' && err.message.startsWith('FAIL ')) throw err
    fail(activeContext && activeContext.startsWith(context) ? activeContext : context, err)
  }
}

function withTimeout (promise, ms, label) {
  let timer
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms (${label})`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

function destroyStream (stream) {
  if (stream && typeof stream.destroy === 'function') stream.destroy()
}

function loadSerializerClass (which) {
  if (which === CANDIDATE) {
    const mod = require(CANDIDATE_PATH)
    const C = mod && mod.default ? mod.default : mod
    if (typeof C !== 'function') throw new Error('candidate lib/jserial does not export a constructor')
    return C
  }
  const legacyDir = process.env.JSERIAL_LEGACY
  if (!legacyDir) throw new Error('JSERIAL_LEGACY is not set')
  const moduleDir = path.join(legacyDir, which, 'node_modules', 'jserial')
  const packagePath = path.join(moduleDir, 'package.json')
  if (!fs.existsSync(packagePath)) throw new Error(`missing old version ${which}: ${packagePath}`)
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'))
  } catch (err) {
    throw new Error(`cannot read package.json for old version ${which}: ${err.message}`)
  }
  if (pkg.version !== which) {
    throw new Error(`old version mismatch: expected ${which}, package.json says ${pkg.version} at ${moduleDir}`)
  }
  let mod
  try {
    mod = require(moduleDir)
  } catch (err) {
    throw new Error(`failed to load old version ${which} from ${moduleDir}: ${err.message}`)
  }
  const C = mod && mod.default ? mod.default : mod
  if (typeof C !== 'function') throw new Error(`old version ${which} does not export a constructor`)
  return C
}

// --- value comparison ------------------------------------------------------

function protoName (value) {
  if (value === null || typeof value !== 'object') return typeof value
  const proto = Object.getPrototypeOf(value)
  if (proto === null) return 'null-prototype'
  return (proto.constructor && proto.constructor.name) || 'Object'
}

function describe (value) {
  if (typeof value === 'string') return `string(${JSON.stringify(value.length > 40 ? value.slice(0, 40) + '...' : value)})`
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || value === undefined || value === null) {
    return `${typeof value} ${String(value)}`
  }
  if (Buffer.isBuffer(value)) return `Buffer(${value.length})`
  if (ArrayBuffer.isView(value)) return `${value.constructor.name}(${value.length})`
  if (Array.isArray(value)) return `Array(${value.length})`
  if (value instanceof Date) return `Date(${String(value.getTime())})`
  if (value instanceof RegExp) return `RegExp(${String(value)})`
  if (value instanceof Error) return `${value.constructor.name}(${JSON.stringify(value.message)})`
  if (value instanceof Set) return `Set(${value.size})`
  if (value instanceof Map) return `Map(${value.size})`
  return `Object(${protoName(value)}) ${inspect(value, { depth: 1, breakLength: Infinity, maxStringLength: 40, maxArrayLength: 4 })}`
}

function compareValues (actual, expected, at = '$') {
  if (Object.is(actual, expected)) return null
  if (typeof expected === 'number' && typeof actual === 'number' && Number.isNaN(actual) && Number.isNaN(expected)) return null
  if (expected === null || typeof expected !== 'object') return `${at}: expected ${describe(expected)}, got ${describe(actual)}`
  if (actual === null || typeof actual !== 'object') return `${at}: expected ${describe(expected)}, got ${describe(actual)}`
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return `${at}: expected ${protoName(expected)}, got ${describe(actual)}`

  if (expected instanceof Date) {
    return Object.is(actual.getTime(), expected.getTime()) ? null : `${at}: Date time ${actual.getTime()} !== ${expected.getTime()}`
  }
  if (expected instanceof RegExp) {
    if (actual.source !== expected.source || actual.flags !== expected.flags || actual.lastIndex !== expected.lastIndex) {
      return `${at}: RegExp ${actual} (lastIndex ${actual.lastIndex}) !== ${expected} (lastIndex ${expected.lastIndex})`
    }
    return null
  }
  if (expected instanceof Error) {
    if (actual.name !== expected.name) return `${at}: Error name ${actual.name} !== ${expected.name}`
    if (actual.message !== expected.message) return `${at}: Error message ${JSON.stringify(actual.message)} !== ${JSON.stringify(expected.message)}`
    return compareValues(actual.cause, expected.cause, `${at}.cause`)
  }
  if (expected instanceof Set) {
    if (actual.size !== expected.size) return `${at}: Set size ${actual.size} !== ${expected.size}`
    return compareValues([...actual], [...expected], `${at}<Set>`)
  }
  if (expected instanceof Map) {
    if (actual.size !== expected.size) return `${at}: Map size ${actual.size} !== ${expected.size}`
    return compareValues([...actual.entries()], [...expected.entries()], `${at}<Map>`)
  }
  if (Array.isArray(expected) || ArrayBuffer.isView(expected)) {
    const name = protoName(expected)
    if (actual.length !== expected.length) return `${at}: ${name} length ${actual.length} !== ${expected.length}`
    for (let i = 0; i < expected.length; i++) {
      const err = compareValues(actual[i], expected[i], `${at}[${i}]`)
      if (err) return err
    }
    return null
  }
  const actualKeys = Object.keys(actual)
  const expectedKeys = Object.keys(expected)
  if (actualKeys.length !== expectedKeys.length) {
    return `${at}: object keys ${JSON.stringify(actualKeys)} !== ${JSON.stringify(expectedKeys)}`
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return `${at}: missing key ${JSON.stringify(key)}`
    const err = compareValues(actual[key], expected[key], `${at}.${key}`)
    if (err) return err
  }
  return null
}

function assertValues (actual, expected, context) {
  const err = compareValues(actual, expected)
  if (err) fail(context, err)
}

// --- frame inspection ------------------------------------------------------

function lz4Decompress (src, size) {
  const out = new Uint8Array(size)
  let ip = 0
  let op = 0
  const readLength = (base, threshold) => {
    if (base !== threshold) return base
    let total = base
    let b
    do {
      b = src[ip++]
      total += b
    } while (b === 255)
    return total
  }
  while (ip < src.length) {
    const token = src[ip++]
    const literalLength = readLength(token >> 4, 15)
    if (ip + literalLength > src.length || op + literalLength > size) throw new Error('LZ4 literal out of bounds')
    out.set(src.subarray(ip, ip + literalLength), op)
    ip += literalLength
    op += literalLength
    if (ip >= src.length) break
    if (ip + 2 > src.length) throw new Error('LZ4 offset out of bounds')
    const offset = src[ip] | (src[ip + 1] << 8)
    ip += 2
    if (offset === 0 || offset > op) throw new Error('LZ4 invalid offset')
    const matchLength = readLength((token & 15) + 4, 19)
    if (op + matchLength > size) throw new Error('LZ4 match out of bounds')
    let ref = op - offset
    for (let i = 0; i < matchLength; i++) out[op++] = out[ref++]
  }
  if (op !== size) throw new Error(`LZ4 size mismatch ${op} !== ${size}`)
  return Buffer.from(out)
}

function readStringAt (payload, start, length) {
  const end = start + length
  if (end > payload.length) return null
  return { bytes: payload.subarray(start, end), end }
}

function readMsgpackString (payload, pos) {
  const tag = payload[pos]
  if (tag >= 0xa0 && tag <= 0xbf) return readStringAt(payload, pos + 1, tag & 0x1f)
  if (tag === 0xd9) return readStringAt(payload, pos + 2, payload[pos + 1])
  if (tag === 0xda) return readStringAt(payload, pos + 3, payload.readUInt16BE(pos + 1))
  if (tag === 0xdb) return readStringAt(payload, pos + 5, payload.readUInt32BE(pos + 1))
  return null
}

// Bundle headers are fixext4/ext16 type 0x62 ('b') followed by a u32 offset
// to the two bundle strings. Only msgpackr's bundled-string writer emits them.
function frameBundles (frame, writer, context) {
  const b = Buffer.from(frame)
  const bad = (message) => fail(context, `cannot decode ${writer} frame: ${message}`)
  if (b.length < 2) bad('frame too short')
  let idx = 2
  let packedSize = 0
  for (let i = 0; i < b[0]; i++) {
    if (idx >= b.length) bad('truncated frame header')
    packedSize = packedSize * 256 + b[idx++]
  }
  let compressedSize = 0
  for (let i = 0; i < b[1]; i++) {
    if (idx >= b.length) bad('truncated frame header')
    compressedSize = compressedSize * 256 + b[idx++]
  }
  if (b.length !== idx + compressedSize) bad(`frame size ${b.length} !== header ${idx} + compressed ${compressedSize}`)
  let payload
  try {
    payload = lz4Decompress(b.subarray(idx), packedSize)
  } catch (err) {
    bad(err.message)
  }
  const bundles = []
  for (let i = 0; i + 6 <= payload.length; i++) {
    let kind = null
    let offsetPos = 0
    if (payload[i] === 0xd6 && payload[i + 1] === 0x62) {
      kind = 'd6'
      offsetPos = i + 2
    } else if (i + 8 <= payload.length && payload[i] === 0xc8 && payload[i + 3] === 0x62) {
      kind = 'c8'
      offsetPos = i + 4
    }
    if (!kind) continue
    const target = offsetPos + payload.readUInt32BE(offsetPos)
    if (target <= offsetPos + 4 || target >= payload.length) continue
    const first = readMsgpackString(payload, target)
    if (!first) continue
    const second = readMsgpackString(payload, first.end)
    if (!second) continue
    bundles.push({ kind, at: i, target, nonLatin: first.bytes, latin: second.bytes })
  }
  return bundles
}

function assertNoBundles (frame, context) {
  const bundles = frameBundles(frame, CANDIDATE, context)
  if (bundles.length > 0) fail(context, `candidate wrote ${bundles.length} bundle header(s) at ${bundles.map(b => b.at).join(',')}`)
}

function assertOldBundles (writer, frame, context, { several = false } = {}) {
  const bundles = frameBundles(frame, writer, context)
  if (bundles.length === 0) fail(context, `${writer} frame has no bundled strings`)
  if (several) {
    const starts = bundles.filter(b => b.kind === 'd6').length
    const continuations = bundles.filter(b => b.kind === 'c8').length
    if (starts !== 1 || continuations < 2) {
      fail(context, `${writer} frame has ${starts} start and ${continuations} continuation bundle header(s), expected several bundles`)
    }
  }
  if (!bundles.some(b => b.kind === 'd6' && (b.nonLatin.length > 0 || b.latin.length > 0))) {
    fail(context, `${writer} bundle header does not point to bundle strings`)
  }
  return bundles
}

// --- test values (shared with worker processes) ----------------------------

function makePseudoRandomBytes (length, seed) {
  const out = Buffer.allocUnsafe(length)
  let x = (seed >>> 0) || 0x9e3779b9
  for (let i = 0; i < length; i++) {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    out[i] = x & 0xff
  }
  return out
}

function makeDefaultCases () {
  const bytePalette = [0, 1, 2, 3, 0x7f, 0x80, 0x81, 0xaa, 0x55, 0xfe, 0xff]
  const fullBytes = Buffer.from(Array.from({ length: 512 }, (_, i) => bytePalette[(i * 7 + 3) % bytePalette.length]))
  const integerEdges = [
    -Number.MAX_SAFE_INTEGER, -4294967297, -4294967296, -2147483649, -2147483648, -32769, -32768,
    -129, -128, -33, -32, -1, 0, 1, 127, 128, 255, 256, 65535, 65536, 2147483647, 2147483648,
    4294967295, 4294967296, Number.MAX_SAFE_INTEGER,
  ]
  const errorValue = [new Error('plain'), new TypeError('boom', { cause: new RangeError('inner') })]
  const mapValue = {
    strings: new Map([['a', 1], ['b', { x: 2 }]]),
    numbers: new Map([[1, 'one'], [2, 'two']]),
  }
  return [
    { name: 'json', value: { nil: null, yes: true, no: false, zero: 0, negative: -12.5, text: 'hello', list: [1, 'two', false, null], nested: { a: { b: { c: [1, 2, 3] } } } } },
    { name: 'date', value: [new Date(0), new Date(1790000000123), new Date(-86400000), new Date('invalid')] },
    { name: 'undefined', value: { top: undefined, obj: { keep: 1, drop: undefined }, list: [undefined, 2] } },
    { name: 'undefinedTop', value: undefined },
    { name: 'bytes', value: { full: fullBytes, empty: Buffer.alloc(0), nested: [Buffer.from([0, 1, 2, 0xff])] } },
    { name: 'bigint', value: { small: 1n, negative: -(2n ** 62n), signedMax: 2n ** 63n - 1n, unsigned: 2n ** 63n, huge: 2n ** 100n, negativeHuge: -(2n ** 100n) } },
    { name: 'set', value: new Set([1, 'alpha', { k: true }, 2n ** 62n]) },
    { name: 'map', value: mapValue, expected: { strings: { a: 1, b: { x: 2 } }, numbers: { 1: 'one', 2: 'two' } } },
    { name: 'regexp', value: /a.b/gi },
    { name: 'float32', value: [new Float32Array([1.5, -2.25, 0]), new Float32Array(0)] },
    { name: 'error', value: errorValue, expected: [new Error('plain'), new TypeError('boom', { cause: new RangeError('inner') })] },
    { name: 'specialNumbers', value: { nan: NaN, posInf: Infinity, negInf: -Infinity, negZero: -0 }, expected: { nan: NaN, posInf: Infinity, negInf: -Infinity, negZero: 0 } },
    { name: 'integerEdges', value: integerEdges },
    {
      name: 'strings',
      value: {
        latin: 'plain text',
        korean: '한글 테스트 값',
        emoji: '😀🧪🎉',
        bom: '\uFEFFbom-prefixed',
        control: 'a\u0000b\n\tc',
        longLatin: 'long text '.repeat(2000),
        longKorean: '가나다라마 '.repeat(1000),
      },
    },
    { name: 'nestedRecords', value: { a: { b: { c: { d: { value: 1, flag: true } } } }, list: [{ id: 1, tags: [] }, { id: 2, tags: ['x', 'y'] }], empty: {}, emptyList: [] } },
    { name: 'manyShapes', value: Array.from({ length: 96 }, (_, i) => ({ ['shape' + i]: i, value: 'v' + i, nested: { ['inner' + i]: i } })) },
  ]
}

function makeBundleCases () {
  const latin1 = 'latin-bundle-alpha-' + 'abcdefghij'.repeat(110)
  const latin2 = 'latin-bundle-beta-' + 'klmnopqrst'.repeat(110)
  const korean1 = '한글 묶음 하나 ' + '가나다라마'.repeat(80)
  const korean2 = '한글 묶음 둘 ' + '바사아자차'.repeat(80)
  const emoji = '😀🧪🎉'.repeat(40)
  const longRaw = 'long raw string '.repeat(300)
  const mixedValue = {
    latin1,
    latin2,
    korean1,
    korean2,
    emoji,
    longRaw,
    date: new Date(1790000000123),
    invalidDate: new Date('invalid'),
    undef: undefined,
    bytes: Buffer.from([1, 2, 3]),
    bigint: 2n ** 62n,
    set: new Set(['set-alpha', 'set-beta']),
    map: new Map([['map-a', 1], ['map-b', 2]]),
    regexp: /ab+/gi,
    float32: new Float32Array([1.5, 2]),
    error: new TypeError('bundle boom', { cause: new RangeError('bundle cause') }),
    nan: NaN,
    posInf: Infinity,
    negInf: -Infinity,
    negZero: -0,
    integerEdges: [0, 1, -1, 127, 128, -32, 65536, 2147483648, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
  }
  const mixedExpected = {
    ...mixedValue,
    map: { 'map-a': 1, 'map-b': 2 },
    negZero: 0,
  }
  const latinParts = Array.from({ length: 70 }, (_, i) => 'latin-' + i + '-' + 'abcdefghij'.repeat(190))
  const koreanParts = Array.from({ length: 40 }, (_, i) => '한글-' + i + '-' + '가나다라마'.repeat(40))
  const rows = []
  for (let i = 0; i < latinParts.length; i++) rows.push({ latin: latinParts[i], korean: koreanParts[i % koreanParts.length] })
  return [
    { name: 'bundleMixed', value: mixedValue, expected: mixedExpected },
    { name: 'bundleMany', value: rows, expected: rows },
  ]
}

function makeDictionaryCases () {
  const nestedValue = {
    user: { id: 3, mail: 'a@example.com', description: 'y'.repeat(2000) },
    list: ['aaaa', 'bbbb', 'cccc'],
    regex: /ab/gi,
    f32: new Float32Array([1.5, 2]),
    map: new Map([['a', 1], ['b', 2]]),
  }
  const specialsValue = {
    id: 5,
    undef: undefined,
    nan: NaN,
    pos: Infinity,
    neg: -Infinity,
    negZero: -0,
    error: new TypeError('dict boom'),
    invalidDate: new Date('invalid'),
  }
  return [
    { name: 'profile', value: { id: 1, name: 'alpha one', tag: 'beta two', note: 'dictionary latin note '.repeat(80) } },
    { name: 'koreanSet', value: { id: 2, name: '한글 이름 '.repeat(50), tag: 'gamma', extra: new Set([1, 2]), when: new Date(1790000000123), bin: Buffer.from([1, 2, 3]), big: 2n ** 62n } },
    { name: 'nested', value: nestedValue, expected: { ...nestedValue, map: { a: 1, b: 2 } } },
    { name: 'manyBundles', value: { id: 4, chunks: Array.from({ length: 60 }, (_, i) => 'dict-bundle-' + i + '-' + 'abcdefghij'.repeat(180)) } },
    { name: 'specials', value: specialsValue, expected: { ...specialsValue, negZero: 0 } },
  ]
}

function makeMixedSets () {
  const aUserValue = {
    user: { id: 1, mail: 'a@example.com', note: 'note A '.repeat(100) },
    tags: ['alpha', 'beta'],
    map: new Map([['a', 1]]),
  }
  return {
    A: [
      { name: 'user', value: aUserValue, expected: { ...aUserValue, map: { a: 1 } } },
      { name: 'order', value: { order: { id: 10, total: 99.5, paid: true }, items: [{ sku: 'sku-a', qty: 2 }, { sku: 'sku-b', qty: 1 }] } },
    ],
    B: [
      { name: 'device', value: { device: { name: 'sensor-1', location: 'seoul', active: true }, readings: [1, 2, 3], set: new Set(['x', 'y']) } },
      { name: 'event', value: { event: { type: 'click', at: '2026-12-24', payload: { x: 1, y: 2, label: '한글 이벤트' } }, seen: false, when: new Date(1790000000123) } },
    ],
  }
}

function makeStreamValues () {
  const longLatin = 'stream long text '.repeat(200)
  const longKorean = '가나다라마 '.repeat(100)
  const richValue = {
    id: 2,
    korean: '한글 테스트',
    emoji: '😀🧪🎉',
    set: new Set([1, 'a']),
    map: new Map([['a', 1], ['b', 2]]),
    regex: /ab/gi,
    f32: new Float32Array([1.5, 2]),
    error: new TypeError('stream boom', { cause: new RangeError('stream cause') }),
    undef: undefined,
    nan: NaN,
    posInf: Infinity,
  }
  return [
    { name: 'json', value: { id: 1, name: 'alpha one', tags: ['x', 'y'], ok: true, nil: null, when: new Date(1790000000123), big: 2n ** 62n } },
    { name: 'rich', value: richValue, expected: { ...richValue, map: { a: 1, b: 2 } } },
    { name: 'long', value: { id: 3, text: longLatin, korean: longKorean, invalidDate: new Date('invalid'), negZero: -0 }, expected: { id: 3, text: longLatin, korean: longKorean, invalidDate: new Date('invalid'), negZero: 0 } },
    { name: 'nested', value: { id: 4, nested: { a: [1, { b: 'nested value', c: [new Date(0), true, null] }] }, empty: {}, list: [] } },
    // Binary is last because 0.2.6's FrameStream reader reuses its decode buffer between frames.
    { name: 'binary', value: { id: 5, data: makePseudoRandomBytes(70000, 11), empty: Buffer.alloc(0), label: '마지막' } },
  ]
}

function makeBlockValues (writer) {
  const shape = (i) => ({ ['shape' + i]: i, id: i, label: 'value-' + i, meta: { kind: 'row', index: i } })
  const values = []
  const float32 = {
    name: 'float32',
    value: { id: 'float32', f32: new Float32Array([1.5, 2]) },
    // 0.2.6 packs Float32Array as bin(byteLength) via target.set(typedArray), writing only
    // element bytes. 0.2.6 writes this first while its fresh WASM buffer is zeroed, so
    // 0.2.8 decodes Buffer [1, 2, 0, 0, 0, 0, 0, 0]. 0.2.8 writes the native bytes, which
    // 0.2.6 decodes as the Uint8Array below.
    expectedByReader: {
      [CANDIDATE]: { id: 'float32', f32: Buffer.from([1, 2, 0, 0, 0, 0, 0, 0]) },
      '0.2.6': { id: 'float32', f32: new Uint8Array([0, 0, 192, 63, 0, 0, 0, 64]) },
    },
  }
  if (writer === '0.2.6') values.push(float32)
  for (let i = 0; i < 120; i++) values.push({ name: 'shape' + i, value: shape(i) })
  const richValue = {
    when: new Date(1790000000123),
    invalidDate: new Date('invalid'),
    big: 2n ** 62n,
    negBig: -(2n ** 62n),
    map: new Map([['a', 1], ['b', { x: 2 }]]),
    undef: undefined,
    nan: NaN,
    posInf: Infinity,
    negInf: -Infinity,
    negZero: -0,
    korean: '한글 블록 데이터',
    emoji: '😀🧪🎉',
    long: 'block long text '.repeat(100),
  }
  values.push({ name: 'rich', value: richValue, expected: { ...richValue, negZero: 0 } })
  // BlockFrameStream uses msgpackr without moreTypes, so Set/RegExp/Error encode as arrays.
  values.push({
    name: 'transformed',
    value: { set: new Set([1, 'a']), re: /ab/gi, err: new TypeError('boom'), negZero: -0 },
    expected: { set: [1, 'a'], re: ['ab', 'gi'], err: ['TypeError', 'boom', undefined], negZero: 0 },
  })
  values.push({ name: 'shapeRepeat', value: shape(0) })
  const asciiBytes = makePseudoRandomBytes(70000, 17)
  for (let i = 0; i < asciiBytes.length; i++) asciiBytes[i] = 32 + (asciiBytes[i] % 95)
  values.push({ name: 'large', value: { id: 'large', text: asciiBytes.toString('latin1') } })
  if (writer === CANDIDATE) values.push({ ...float32, isolated: true })
  const binaryCase = (name, fill, bytes) => ({
    name,
    binary: true,
    isolated: true,
    value: { id: name, buf: Buffer.alloc(300, fill), u8: new Uint8Array(bytes) },
    expectedByReader: {
      [CANDIDATE]: { id: name, buf: Buffer.alloc(300, fill), u8: Buffer.from(bytes) },
      '0.2.6': { id: name, buf: new Uint8Array(300).fill(fill), u8: new Uint8Array(bytes) },
    },
  })
  values.push(binaryCase('binary1', 0x11, [1, 2, 3]))
  values.push(binaryCase('binary2', 0x22, [4, 5, 6]))
  values.push(binaryCase('binary3', 0x33, [7, 8, 9]))
  return values
}

function expectedOf (testCase) {
  return Object.prototype.hasOwnProperty.call(testCase, 'expected') ? testCase.expected : testCase.value
}

function serializeFrame (serializer, value, context) {
  let frame
  try {
    frame = serializer.serialize(value)
  } catch (err) {
    fail(context, `serialize threw: ${err.message}`)
  }
  if (!(frame instanceof Uint8Array)) {
    fail(context, `serialize did not return bytes: ${frame && frame.message ? frame.message : String(frame)}`)
  }
  return Buffer.from(frame)
}

// --- default serialize/deserialize ----------------------------------------

async function testDefaultFrames (Candidate, oldClasses) {
  const cases = makeDefaultCases()
  for (const version of LEGACY_VERSIONS) {
    const Old = oldClasses[version]
    const oldSerializer = new Old()
    const candidateSerializer = new Candidate()
    for (const testCase of cases) {
      const expected = expectedOf(testCase)
      const forward = `feature=default version=${version} direction=candidate->${version} writer=${CANDIDATE} reader=${version} case=${testCase.name}`
      await withContext(forward, () => {
        const frame = serializeFrame(candidateSerializer, testCase.value, forward)
        assertNoBundles(frame, forward)
        const got = oldSerializer.deserialize(frame)
        assertValues(got, expected, forward)
        count('default', version)
      })
      const backward = `feature=default version=${version} direction=${version}->candidate writer=${version} reader=${CANDIDATE} case=${testCase.name}`
      await withContext(backward, () => {
        const frame = serializeFrame(oldSerializer, testCase.value, backward)
        const got = candidateSerializer.deserialize(frame)
        assertValues(got, expected, backward)
        count('default', version)
      })
    }
  }
}

// --- bundled strings (0.1.x writes bundles, candidate reads) --------------

async function testBundledStrings (Candidate, oldClasses) {
  const cases = makeBundleCases()
  for (const version of ['0.1.16', '0.1.17']) {
    const Old = oldClasses[version]
    const oldSerializer = new Old()
    const candidateSerializer = new Candidate()
    for (const testCase of cases) {
      const expected = expectedOf(testCase)
      const oldToCandidate = `feature=bundled version=${version} direction=${version}->${CANDIDATE} writer=${version} reader=${CANDIDATE} case=${testCase.name}`
      await withContext(oldToCandidate, () => {
        const frame = serializeFrame(oldSerializer, testCase.value, oldToCandidate)
        const bundles = assertOldBundles(version, frame, oldToCandidate, { several: testCase.name === 'bundleMany' })
        const nonLatinBytes = Buffer.concat(bundles.map(b => b.nonLatin))
        const latinBytes = Buffer.concat(bundles.map(b => b.latin))
        const latinMarker = Buffer.from(testCase.name === 'bundleMixed' ? 'latin-bundle-alpha' : 'latin-0-')
        const nonLatinMarker = Buffer.from(testCase.name === 'bundleMixed' ? '한글' : '한글-0-')
        if (latinBytes.indexOf(latinMarker) === -1 || nonLatinBytes.indexOf(nonLatinMarker) === -1) {
          fail(oldToCandidate, 'bundle strings do not contain the expected Latin and non-Latin markers')
        }
        const got = candidateSerializer.deserialize(frame)
        assertValues(got, expected, oldToCandidate)
        count('bundled', version)
      })
      const candidateToOld = `feature=bundled version=${version} direction=${CANDIDATE}->${version} writer=${CANDIDATE} reader=${version} case=${testCase.name}`
      await withContext(candidateToOld, () => {
        const frame = serializeFrame(candidateSerializer, testCase.value, candidateToOld)
        assertNoBundles(frame, candidateToOld)
        const got = oldSerializer.deserialize(frame)
        assertValues(got, expected, candidateToOld)
        count('bundled', version)
      })
    }
  }
}

// --- streams ---------------------------------------------------------------

function makeSink () {
  const chunks = []
  const stream = new Duplex({
    // Large frames must not trigger backpressure in this in-memory sink.
    highWaterMark: 1 << 20,
    read () {},
    write (chunk, encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  return { stream, chunks }
}

function feedChunks (stream, buffer, chunkSize) {
  for (let i = 0; i < buffer.length; i += chunkSize) {
    stream.write(buffer.subarray(i, Math.min(i + chunkSize, buffer.length)))
  }
}

async function readCases (readerStream, source, baseContext, cases, expectedFor, label, feature, key) {
  for (const testCase of cases) {
    const context = `${baseContext} case=${testCase.name}`
    activeContext = context
    let got
    try {
      got = await withTimeout(readerStream.read(), STREAM_TIMEOUT_MS, label)
    } catch (err) {
      if (source.state.error) fail(context, new Error(`${err.message}; stream error: ${source.state.error.message}`))
      fail(context, err)
    }
    if (got === null && source.state.error) fail(context, source.state.error)
    assertValues(got, expectedFor(testCase), context)
    count(feature, key)
  }
}

async function expectCleanEnd (readerStream, source, baseContext, label, checkRead = true) {
  const context = `${baseContext} case=eof`
  activeContext = context
  if (source.state.error) fail(context, source.state.error)
  if (!checkRead) {
    // 0.1.17 FrameStream has no end handling, so its read() would never settle.
    source.stream.end()
    await new Promise(resolve => setImmediate(resolve))
    if (source.state.error) fail(context, source.state.error)
    return
  }
  const pending = readerStream.read()
  source.stream.end()
  let got
  try {
    got = await withTimeout(pending, STREAM_TIMEOUT_MS, label)
  } catch (err) {
    if (source.state.error) fail(context, new Error(`${err.message}; stream error: ${source.state.error.message}`))
    fail(context, err)
  }
  if (source.state.error) fail(context, source.state.error)
  if (got !== null) fail(context, `expected clean end of stream, got ${describe(got)}`)
}

async function withReader (Reader, create, test) {
  const stream = new PassThrough()
  const source = { stream, state: { error: null } }
  stream.on('error', (err) => { source.state.error = err })
  let readerStream
  try {
    readerStream = create(Reader, stream)
    return await test(readerStream, source)
  } finally {
    destroyStream(stream)
    destroyStream(readerStream)
  }
}

// --- FrameStream -----------------------------------------------------------

async function testFrameStreams (Candidate, oldClasses) {
  const classes = { ...oldClasses, [CANDIDATE]: Candidate }
  const values = makeStreamValues()
  for (const writer of ['0.1.16', '0.1.17', '0.2.6', CANDIDATE]) {
    for (const reader of ['0.1.17', '0.2.6', CANDIDATE]) {
      for (const chunkSize of [7, 65536]) {
        const version = reader === CANDIDATE ? writer : reader
        const baseContext = `feature=FrameStream version=${version} direction=${writer}->${reader} writer=${writer} reader=${reader} chunk=${chunkSize}`
        await withContext(baseContext, async () => {
          const Writer = classes[writer]
          const Reader = classes[reader]
          const { stream: sink, chunks } = makeSink()
          let writerStream
          try {
            if (writer === '0.1.16') {
              // 0.1.16 has no stream API; write plain frames.
              const serializer = new Writer()
              for (const item of values) {
                const context = `${baseContext} case=${item.name}`
                chunks.push(serializeFrame(serializer, item.value, context))
              }
            } else {
              const serializer = new Writer()
              writerStream = Writer.createFrameStream(serializer, sink)
              const first = values[0]
              activeContext = `${baseContext} case=${first.name}`
              await withTimeout(writerStream.write(first.value), STREAM_TIMEOUT_MS, 'FrameStream write')
              const rest = values.slice(1)
              if (typeof writerStream.writeV === 'function') {
                const restValues = rest.map(item => item.value)
                activeContext = `${baseContext} case=writeV`
                await withTimeout(writerStream.writeV(restValues), STREAM_TIMEOUT_MS, 'FrameStream writeV')
              } else {
                for (const item of rest) {
                  activeContext = `${baseContext} case=${item.name}`
                  await withTimeout(writerStream.write(item.value), STREAM_TIMEOUT_MS, 'FrameStream write')
                }
              }
            }
          } finally {
            destroyStream(writerStream)
            destroyStream(sink)
          }
          const wire = Buffer.concat(chunks)
          if (chunkSize === 65536 && wire.length <= 65536) {
            fail(`${baseContext} case=feed`, `wire length ${wire.length} does not cross a 64 KiB chunk boundary`)
          }
          await withReader(Reader, (R, stream) => R.createFrameStream(new R(), stream), async (readerStream, source) => {
            activeContext = `${baseContext} case=feed`
            feedChunks(source.stream, wire, chunkSize)
            await readCases(readerStream, source, baseContext, values, expectedOf, 'FrameStream read', 'frameStream', `${writer}->${reader}@${chunkSize}`)
            await expectCleanEnd(readerStream, source, baseContext, 'FrameStream eof', reader !== '0.1.17')
            activeContext = null
          })
        })
      }
    }
  }
}

// --- BlockFrameStream ------------------------------------------------------

async function testBlockFrameStreams (Candidate, oldClasses) {
  const classes = { ...oldClasses, [CANDIDATE]: Candidate }
  for (const [writer, reader] of [[CANDIDATE, '0.2.6'], ['0.2.6', CANDIDATE]]) {
    const values = makeBlockValues(writer)
    const binaryCases = values.filter(c => c.binary)
    const prefixValues = values.slice(0, -binaryCases.length)
    for (const chunkSize of [7, 1000, 65536]) {
      const baseContext = `feature=BlockFrameStream version=0.2.6 direction=${writer}->${reader} writer=${writer} reader=${reader} chunk=${chunkSize}`
      await withContext(baseContext, async () => {
        const Writer = classes[writer]
        const Reader = classes[reader]
        const { stream: sink, chunks } = makeSink()
        let blockWriter
        try {
          // 0.2.6's msgpackr only keeps its zeroed WASM target when >= 0x800 bytes
          // remain; blockSize 4096 keeps Float32Array's untouched tail deterministic.
          blockWriter = Writer.createBlockFrameStream(sink, { blockSize: 4096, flushInterval: 0 })
          for (const testCase of values) {
            activeContext = `${baseContext} case=${testCase.name}`
            if (testCase.isolated) await withTimeout(blockWriter.flush(), STREAM_TIMEOUT_MS, 'BlockFrameStream flush')
            await withTimeout(blockWriter.write(testCase.value), STREAM_TIMEOUT_MS, 'BlockFrameStream write')
            if (testCase.isolated) await withTimeout(blockWriter.flush(), STREAM_TIMEOUT_MS, 'BlockFrameStream flush')
          }
          activeContext = `${baseContext} case=flush`
          await withTimeout(blockWriter.flush(), STREAM_TIMEOUT_MS, 'BlockFrameStream flush')
        } finally {
          destroyStream(blockWriter)
          destroyStream(sink)
        }
        const wire = Buffer.concat(chunks)
        activeContext = `${baseContext} case=feed`
        if (chunkSize === 65536 && wire.length <= 65536) {
          fail(`${baseContext} case=feed`, `wire length ${wire.length} does not cross a 64 KiB chunk boundary`)
        }
        const blocks = []
        let offset = 0
        while (offset < wire.length) {
          if (offset + 8 > wire.length) fail(`${baseContext} case=feed`, `truncated block header at ${offset}`)
          const decompressedLength = wire.readUInt32LE(offset)
          const compressedLength = wire.readUInt32LE(offset + 4)
          const end = offset + 8 + compressedLength
          if (end > wire.length) fail(`${baseContext} case=feed`, `truncated block at ${offset}`)
          blocks.push({
            wire: wire.subarray(offset, end),
            payload: lz4Decompress(wire.subarray(offset + 8, end), decompressedLength),
          })
          offset = end
        }
        const binaryCount = binaryCases.length
        for (let i = 0; i < binaryCount; i++) {
          const index = blocks.length - binaryCount + i
          if (index < 0 || blocks[index].payload.indexOf(binaryCases[i].value.buf) === -1) {
            fail(`${baseContext} case=${binaryCases[i].name}`, `binary value is not isolated in block ${index} of ${blocks.length}`)
          }
        }
        const payload = Buffer.concat(blocks.map(b => b.payload))
        const recordMarker = Buffer.from([0xd4, 0x72])
        const ids = new Set()
        let definitions = 0
        let at = 0
        while ((at = payload.indexOf(recordMarker, at)) !== -1) {
          definitions++
          ids.add(payload[at + 2])
          at += 2
        }
        if (definitions < 120) fail(`${baseContext} case=structures`, `wire has only ${definitions} record definitions`)
        if (ids.size > 64 || definitions <= ids.size) {
          fail(`${baseContext} case=structures`, `record ids did not wrap: ${definitions} definitions, ${ids.size} ids`)
        }
        await withReader(Reader, (R, stream) => R.createBlockFrameStream(stream, { flushInterval: 0 }), async (readerStream, source) => {
          const expectedFor = (testCase) => testCase.expectedByReader ? testCase.expectedByReader[reader] : expectedOf(testCase)
          const countKey = `${writer}->${reader}@${chunkSize}`
          if (reader === CANDIDATE) {
            // 0.2.6 -> candidate: all blocks arrive before values are checked.
            feedChunks(source.stream, wire, chunkSize)
            await readCases(readerStream, source, baseContext, values, expectedFor, 'BlockFrameStream read', 'blockFrameStream', countKey)
          } else {
            // candidate -> 0.2.6: 0.2.6 returns views into a reused receive buffer,
            // so compare each isolated tail value before feeding the next block.
            const prefixBlocks = blocks.slice(0, -binaryCount)
            feedChunks(source.stream, Buffer.concat(prefixBlocks.map(b => b.wire)), chunkSize)
            await readCases(readerStream, source, baseContext, prefixValues, expectedFor, 'BlockFrameStream read', 'blockFrameStream', countKey)
            for (let i = 0; i < binaryCount; i++) {
              feedChunks(source.stream, blocks[blocks.length - binaryCount + i].wire, chunkSize)
              const testCase = values[prefixValues.length + i]
              await readCases(readerStream, source, baseContext, [testCase], expectedFor, 'BlockFrameStream read', 'blockFrameStream', countKey)
            }
          }
          await expectCleanEnd(readerStream, source, baseContext, 'BlockFrameStream eof')
          activeContext = null
        })
      })
    }
  }
}

// --- one-byte integers with writer options -------------------------------

const ONE_BYTE_INT_OPTIONS = [
  { name: 'useRecordsFalse', options: { useRecords: false } },
  { name: 'useRecordsFalseMapsAsObjectsFalse', options: { useRecords: false, mapsAsObjects: false } },
  { name: 'useRecordsFalseUseFloat32', options: { useRecords: false, useFloat32: 3 } },
]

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
  if (surface === 'BlockFrameStream' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return new Map(Object.entries(value))
  }
  return value
}

async function testOneByteIntegerFrames (Candidate, oldClasses) {
  const classes = { ...oldClasses, [CANDIDATE]: Candidate }
  const cases = makeOneByteIntegerCases()
  for (const version of ['0.1.16', '0.1.17', '0.2.6']) {
    const Old = classes[version]
    for (const optionCase of ONE_BYTE_INT_OPTIONS) {
      for (const [writer, reader, Writer, Reader] of [
        [version, CANDIDATE, Old, Candidate],
        [CANDIDATE, version, Candidate, Old],
      ]) {
        const baseContext = `feature=oneByteInteger surface=deserialize version=${version} direction=${writer}->${reader} writer=${writer} reader=${reader} option=${optionCase.name}`
        await withContext(baseContext, async () => {
          let writerSerializer = null
          let readerSerializer = null
          try {
            writerSerializer = new Writer({ options: optionCase.options })
            readerSerializer = new Reader()
            for (const testCase of cases) {
              const context = `${baseContext} case=${testCase.name}`
              activeContext = context
              const frame = serializeFrame(writerSerializer, testCase.value, context)
              let got
              try {
                got = readerSerializer.deserialize(Buffer.from(frame))
              } catch (err) {
                fail(context, err)
              }
              assertValues(got, oneByteExpected('deserialize', testCase.value), context)
              count('oneByteInteger', `deserialize:${writer}->${reader}`)
            }
          } finally {
            destroyStream(writerSerializer)
            destroyStream(readerSerializer)
          }
        })
      }
    }
  }

  for (const version of ['0.1.17', '0.2.6']) {
    const Old = classes[version]
    for (const optionCase of ONE_BYTE_INT_OPTIONS) {
      for (const [writer, reader, Writer, Reader] of [
        [version, CANDIDATE, Old, Candidate],
        [CANDIDATE, version, Candidate, Old],
      ]) {
        const baseContext = `feature=oneByteInteger surface=FrameStream version=${version} direction=${writer}->${reader} writer=${writer} reader=${reader} option=${optionCase.name}`
        await withContext(baseContext, async () => {
          const { stream: sink, chunks } = makeSink()
          let writerSerializer = null
          let writerStream = null
          try {
            writerSerializer = new Writer({ options: optionCase.options })
            writerStream = Writer.createFrameStream(writerSerializer, sink)
            for (const testCase of cases) {
              activeContext = `${baseContext} case=${testCase.name}`
              await withTimeout(writerStream.write(testCase.value), STREAM_TIMEOUT_MS, 'FrameStream write')
            }
          } finally {
            destroyStream(writerStream)
            destroyStream(sink)
            destroyStream(writerSerializer)
          }
          const wire = Buffer.concat(chunks)
          await withReader(Reader, (R, stream) => R.createFrameStream(new R(), stream), async (readerStream, source) => {
            activeContext = `${baseContext} case=feed`
            feedChunks(source.stream, wire, 37)
            await readCases(readerStream, source, baseContext, cases,
              (testCase) => oneByteExpected('FrameStream', testCase.value),
              'FrameStream read', 'oneByteInteger', `FrameStream:${writer}->${reader}`)
            await expectCleanEnd(readerStream, source, baseContext, 'FrameStream eof', reader !== '0.1.17')
            activeContext = null
          })
        })
      }
    }
  }

  for (const optionCase of ONE_BYTE_INT_OPTIONS) {
    for (const [writer, reader, Writer, Reader] of [
      ['0.2.6', CANDIDATE, classes['0.2.6'], Candidate],
      [CANDIDATE, '0.2.6', Candidate, classes['0.2.6']],
    ]) {
      const baseContext = `feature=oneByteInteger surface=BlockFrameStream version=0.2.6 direction=${writer}->${reader} writer=${writer} reader=${reader} option=${optionCase.name}`
      await withContext(baseContext, async () => {
        const { stream: sink, chunks } = makeSink()
        let blockWriter = null
        try {
          blockWriter = Writer.createBlockFrameStream(sink, {
            flushInterval: 0,
            packrOptions: optionCase.options,
          })
          for (const testCase of cases) {
            activeContext = `${baseContext} case=${testCase.name}`
            await withTimeout(blockWriter.write(testCase.value), STREAM_TIMEOUT_MS, 'BlockFrameStream write')
          }
          activeContext = `${baseContext} case=flush`
          await withTimeout(blockWriter.flush(), STREAM_TIMEOUT_MS, 'BlockFrameStream flush')
        } finally {
          destroyStream(blockWriter)
          destroyStream(sink)
        }
        const wire = Buffer.concat(chunks)
        await withReader(Reader, (R, stream) => R.createBlockFrameStream(stream, { flushInterval: 0 }), async (readerStream, source) => {
          activeContext = `${baseContext} case=feed`
          feedChunks(source.stream, wire, 41)
          await readCases(readerStream, source, baseContext, cases,
            (testCase) => oneByteExpected('BlockFrameStream', testCase.value),
            'BlockFrameStream read', 'oneByteInteger', `BlockFrameStream:${writer}->${reader}`)
          await expectCleanEnd(readerStream, source, baseContext, 'BlockFrameStream eof')
          activeContext = null
        })
      })
    }
  }
}

// --- dictionary (separate processes) --------------------------------------

function runWorker (args, input, context) {
  const result = spawnSync(process.execPath, [__filename, '--legacy-worker', ...args], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: 'utf8',
    timeout: WORKER_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  })
  if (result.error) fail(context, `worker ${args.slice(0, 2).join(' ')} failed: ${result.error.message}`)
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n').slice(0, 12).join(' | ')
    fail(context, `worker ${args.slice(0, 2).join(' ')} exited ${result.status}${result.signal ? ` signal ${result.signal}` : ''}: ${detail}`)
  }
  try {
    return JSON.parse(result.stdout)
  } catch (err) {
    fail(context, `worker produced invalid JSON: ${result.stdout.slice(0, 200)}`)
  }
}

function assertDictionaryFile (storageRoot, namespace, context) {
  const file = path.join(storageRoot, 'jserial', namespace, 'SharedStructures.data')
  if (!fs.existsSync(file)) fail(context, `dictionary file not saved: ${file}`)
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size === 0) fail(context, `dictionary file is empty: ${file}`)
}

function writeWithDictionary (which, namespace, setName, expectedCount, context) {
  const args = setName ? ['mixed-write', which, namespace, setName] : ['dict-write', which, namespace]
  const result = runWorker(args, undefined, context)
  if (result && result.failures && result.failures.length > 0) {
    const failure = result.failures[0]
    fail(`${context} case=${failure.case}`, failure.message)
  }
  if (!result || !Array.isArray(result.frames) || result.frames.length !== expectedCount) {
    fail(context, 'writer returned unexpected frame list')
  }
  return result
}

function readWithDictionaryResult (which, namespace, mode, input, context) {
  const result = runWorker([mode, which, namespace], input, context)
  if (!result || !Array.isArray(result.failures)) fail(context, 'reader returned unexpected result')
  return result
}

function readWithDictionary (which, namespace, mode, input, context) {
  const result = readWithDictionaryResult(which, namespace, mode, input, context)
  if (result.failures.length > 0) {
    const failure = result.failures[0]
    fail(`${context} case=${failure.case}`, failure.message)
  }
}

function checkWriterBundles (writer, frames, caseNames, context, severalCases = []) {
  for (let i = 0; i < frames.length; i++) {
    const caseContext = `${context} case=${caseNames[i]}`
    if (writer === CANDIDATE) {
      assertNoBundles(frames[i], caseContext)
    } else if (writer === '0.1.16' || writer === '0.1.17') {
      assertOldBundles(writer, frames[i], caseContext, { several: severalCases.includes(caseNames[i]) })
    }
  }
}

async function testDictionary (storageRoot, createdNamespaces, nextNamespace) {
  const dictionaryCases = makeDictionaryCases()
  const caseNames = dictionaryCases.map(c => c.name)
  // 0.2.6 is excluded as a dictionary writer: not even 0.2.6 can read a frame that introduces a new structure.
  const writers = ['0.1.16', '0.1.17', CANDIDATE]
  const readers = ['0.1.16', '0.1.17', '0.2.6', CANDIDATE]
  const profileIndex = caseNames.indexOf('profile')
  for (const writer of writers) {
    for (const reader of readers) {
      const namespace = nextNamespace('dict')
      const context = `feature=dictionary version=${writer === CANDIDATE ? reader : writer} writer=${writer} reader=${reader} direction=${writer}->${reader}`
      createdNamespaces.add(namespace)
      try {
        const writeResult = writeWithDictionary(writer, namespace, null, dictionaryCases.length, context)
        const frames = writeResult.frames.map(b64 => Buffer.from(b64, 'base64'))
        assertDictionaryFile(storageRoot, namespace, context)
        checkWriterBundles(writer, frames, caseNames, context, ['manyBundles'])
        if (writer === CANDIDATE && reader !== CANDIDATE) {
          const emptyNamespace = nextNamespace('empty')
          createdNamespaces.add(emptyNamespace)
          const probeContext = `${context} case=profile`
          try {
            const probe = readWithDictionaryResult(reader, emptyNamespace, 'dict-read', { frames: [writeResult.frames[profileIndex]] }, probeContext)
            if (probe.failures.length === 0) {
              fail(probeContext, `reader ${reader} recovered the profile without the dictionary namespace`)
            }
          } finally {
            cleanupNamespace(storageRoot, emptyNamespace, createdNamespaces)
          }
        }
        readWithDictionary(reader, namespace, 'dict-read', { frames: writeResult.frames }, context)
        count('dictionary', `${writer}->${reader}`, frames.length)
      } finally {
        cleanupNamespace(storageRoot, namespace, createdNamespaces)
      }
    }
  }

  const mixedSets = makeMixedSets()
  const chains = [
    { first: '0.1.16', second: CANDIDATE, reader: CANDIDATE },
    { first: CANDIDATE, second: '0.1.16', reader: '0.1.16' },
    { first: '0.1.17', second: CANDIDATE, reader: CANDIDATE },
    { first: CANDIDATE, second: '0.1.17', reader: '0.1.17' },
    { first: '0.1.16', second: CANDIDATE, reader: '0.2.6' },
    { first: CANDIDATE, second: '0.1.16', reader: '0.1.17' },
  ]
  for (const { first, second, reader } of chains) {
    const namespace = nextNamespace('mixed')
    const context = `feature=dictionary version=${first}+${second}->${reader} writer=${first}+${second} reader=${reader} direction=mixed`
    createdNamespaces.add(namespace)
    try {
      const firstResult = writeWithDictionary(first, namespace, 'A', mixedSets.A.length, context)
      assertDictionaryFile(storageRoot, namespace, context)
      const firstFrames = firstResult.frames.map(b64 => Buffer.from(b64, 'base64'))
      checkWriterBundles(first, firstFrames, mixedSets.A.map(c => `A:${c.name}`), context)
      const secondResult = writeWithDictionary(second, namespace, 'B', mixedSets.B.length, context)
      assertDictionaryFile(storageRoot, namespace, context)
      const secondFrames = secondResult.frames.map(b64 => Buffer.from(b64, 'base64'))
      checkWriterBundles(second, secondFrames, mixedSets.B.map(c => `B:${c.name}`), context)
      readWithDictionary(reader, namespace, 'mixed-read', {
        sets: [
          { name: 'A', frames: firstResult.frames },
          { name: 'B', frames: secondResult.frames },
        ],
      }, context)
      count('dictionary', `${first}+${second}->${reader}`, firstFrames.length + secondFrames.length)
    } finally {
      cleanupNamespace(storageRoot, namespace, createdNamespaces)
    }
  }
}

// --- dictionary storage cleanup -------------------------------------------

function cleanupNamespace (storageRoot, namespace, createdNamespaces) {
  const remove = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) remove(full)
      else fs.unlinkSync(full)
    }
    fs.rmdirSync(dir)
  }
  remove(path.join(storageRoot, 'jserial', namespace))
  createdNamespaces.delete(namespace)
}

let cleanupState = null

function cleanupAllSync () {
  if (!cleanupState) return
  const { storageRoot, createdNamespaces } = cleanupState
  for (const namespace of [...createdNamespaces]) {
    try {
      cleanupNamespace(storageRoot, namespace, createdNamespaces)
    } catch (err) {
      process.stderr.write(`warning: cleanup failed for ${namespace}: ${err.message}\n`)
    }
  }
  if (cleanupState.createdRoot) {
    const rootDir = path.join(storageRoot, 'jserial')
    try {
      if (fs.existsSync(rootDir) && fs.readdirSync(rootDir).length === 0) fs.rmdirSync(rootDir)
    } catch (err) {
      process.stderr.write(`warning: cleanup failed for ${rootDir}: ${err.message}\n`)
    }
  }
}

function testDictionaryLiveReader (Candidate, oldClasses, createdNamespaces, nextNamespace) {
  const values = [
    { name: 'first', value: { a: 1 } },
    { name: 'second', value: { b: 2 } },
    { name: 'third', value: { c: 3, d: 'x' } },
    { name: 'repeat-first', value: { a: 9 } },
    { name: 'nested', value: { e: { f: 1 } } },
    { name: 'repeat-second', value: { b: 7 } },
    { name: 'mixed', value: { a: 10, c: 11, d: 'y', e: { f: 2 } } },
  ]
  for (const version of ['0.1.16', '0.1.17']) {
    const Writer = oldClasses[version]
    const namespace = nextNamespace('dict-live')
    createdNamespaces.add(namespace)
    const context = `feature=dictionary version=${version} direction=${version}->${CANDIDATE} writer=${version} reader=${CANDIDATE} surface=liveReader`
    try {
      const writer = new Writer({ namespace })
      const reader = new Candidate({ namespace })
      for (const entry of values) {
        const caseContext = `${context} case=${entry.name}`
        let frame
        try {
          frame = writer.serializeWithDictionary(entry.value)
        } catch (err) {
          fail(caseContext, err)
        }
        if (!(frame instanceof Uint8Array)) {
          fail(caseContext, `serializeWithDictionary failed: ${frame && frame.message ? frame.message : String(frame)}`)
        }
        const got = reader.deserializeWithDictionary(frame)
        assertValues(got, entry.value, caseContext)
        count('dictionary', `${version}->live-${CANDIDATE}`, 1)
      }
    } finally {
      cleanupNamespace(cleanupState.storageRoot, namespace, createdNamespaces)
    }
  }
}

// --- worker process mode ---------------------------------------------------

function checkDictionaryFrames (serializer, frames, cases, prefix, failures) {
  for (let i = 0; i < frames.length; i++) {
    const testCase = cases[i]
    const caseName = prefix + testCase.name
    try {
      const got = serializer.deserializeWithDictionary(Buffer.from(frames[i], 'base64'))
      const err = compareValues(got, expectedOf(testCase))
      if (err) failures.push({ case: caseName, message: err })
    } catch (err) {
      failures.push({ case: caseName, message: err.message })
    }
  }
}

function workerMain () {
  const [, , , mode, which, namespace, setName] = process.argv
  const C = loadSerializerClass(which)
  if (mode === 'dict-write' || mode === 'mixed-write') {
    const serializer = new C(namespace)
    const cases = mode === 'dict-write' ? makeDictionaryCases() : makeMixedSets()[setName]
    const frames = []
    const failures = []
    for (const testCase of cases) {
      const caseName = (mode === 'mixed-write' ? `${setName}:` : '') + testCase.name
      try {
        const frame = serializer.serializeWithDictionary(testCase.value)
        if (!(frame instanceof Uint8Array)) {
          throw new Error(`serializeWithDictionary failed: ${frame && frame.message ? frame.message : String(frame)}`)
        }
        frames.push(Buffer.from(frame).toString('base64'))
      } catch (err) {
        failures.push({ case: caseName, message: err && err.message ? err.message : String(err) })
        break
      }
    }
    process.stdout.write(JSON.stringify({ frames, failures }))
    return
  }
  if (mode === 'dict-read' || mode === 'mixed-read') {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'))
    const serializer = new C(namespace)
    const failures = []
    if (mode === 'dict-read') {
      checkDictionaryFrames(serializer, input.frames, makeDictionaryCases(), '', failures)
    } else {
      const allSets = makeMixedSets()
      for (const set of input.sets) {
        checkDictionaryFrames(serializer, set.frames, allSets[set.name], `${set.name}:`, failures)
      }
    }
    process.stdout.write(JSON.stringify({ failures }))
    return
  }
  throw new Error(`unknown worker mode: ${mode}`)
}

// --- main ------------------------------------------------------------------

async function main () {
  // A promise that never settles ends the process early, without an error.
  process.exitCode = 1
  if (!process.env.JSERIAL_LEGACY) throw new Error('JSERIAL_LEGACY is not set')
  const oldClasses = {}
  for (const version of LEGACY_VERSIONS) oldClasses[version] = loadSerializerClass(version)
  const Candidate = loadSerializerClass(CANDIDATE)

  const storageRoot = ['/dev/shm', '/run/shm', os.tmpdir()].find(dir => fs.existsSync(dir)) || os.tmpdir()
  const jserialRoot = path.join(storageRoot, 'jserial')
  const createdRoot = !fs.existsSync(jserialRoot)
  const createdNamespaces = new Set()
  cleanupState = { storageRoot, createdNamespaces, createdRoot }
  let namespaceCounter = 0
  const runId = `${process.pid}-${Date.now().toString(36)}`
  const nextNamespace = (kind) => `jsl-legacy-${runId}-${kind}-${++namespaceCounter}`

  process.on('uncaughtException', (err) => {
    const prefix = activeContext ? `FAIL ${activeContext} :: ` : 'FAIL uncaught :: '
    process.stderr.write(prefix + (err && err.stack ? err.stack : String(err)) + '\n')
    cleanupAllSync()
    process.exit(1)
  })

  try {
    await testDefaultFrames(Candidate, oldClasses)
    await testBundledStrings(Candidate, oldClasses)
    await testFrameStreams(Candidate, oldClasses)
    await testBlockFrameStreams(Candidate, oldClasses)
    await testOneByteIntegerFrames(Candidate, oldClasses)
    await testDictionary(storageRoot, createdNamespaces, nextNamespace)
    testDictionaryLiveReader(Candidate, oldClasses, createdNamespaces, nextNamespace)
  } finally {
    cleanupAllSync()
  }

  console.log('legacy-compat: all checks passed')
  for (const [feature, bucket] of Object.entries(stats)) {
    const entries = Object.entries(bucket).map(([key, value]) => `${key}=${value}`).join(', ')
    console.log(`  ${feature}: ${entries}`)
  }
  process.exitCode = 0
}

if (process.argv[2] === '--legacy-worker') {
  try {
    workerMain()
  } catch (err) {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + '\n')
    process.exitCode = 1
  }
} else {
  main().catch((err) => {
    process.stderr.write((err && err.message ? err.message : String(err)) + '\n')
    cleanupAllSync()
    process.exitCode = 1
  })
}
