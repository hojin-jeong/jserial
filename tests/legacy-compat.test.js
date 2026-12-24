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

const stats = {
  default: {},
  bundled: {},
  dictionary: {},
  frameStream: {},
  blockFrameStream: {},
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
    fail(context, err)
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

function compareProto (actual, expected, at) {
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
    return `${at}: prototype ${protoName(actual)} !== ${protoName(expected)}`
  }
  return null
}

function compareValues (actual, expected, at = '$') {
  if (expected === null) return actual === null ? null : `${at}: expected null, got ${describe(actual)}`
  if (expected === undefined) return actual === undefined ? null : `${at}: expected undefined, got ${describe(actual)}`
  const te = typeof expected
  if (te === 'number') return typeof actual === 'number' && Object.is(actual, expected) ? null : `${at}: expected ${String(expected)}, got ${describe(actual)}`
  if (te === 'string' || te === 'boolean' || te === 'bigint') {
    return typeof actual === te && actual === expected ? null : `${at}: expected ${describe(expected)}, got ${describe(actual)}`
  }
  if (te !== 'object') return `${at}: unsupported expected type ${te}`

  if (expected instanceof Date) {
    if (!(actual instanceof Date)) return `${at}: expected Date, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (!Object.is(actual.getTime(), expected.getTime())) return `${at}: Date time ${actual.getTime()} !== ${expected.getTime()}`
    return null
  }
  if (expected instanceof RegExp) {
    if (!(actual instanceof RegExp)) return `${at}: expected RegExp, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (actual.source !== expected.source || actual.flags !== expected.flags || actual.lastIndex !== expected.lastIndex) {
      return `${at}: RegExp ${actual} (lastIndex ${actual.lastIndex}) !== ${expected} (lastIndex ${expected.lastIndex})`
    }
    return null
  }
  if (expected instanceof Error) {
    if (!(actual instanceof Error)) return `${at}: expected Error, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (actual.name !== expected.name) return `${at}: Error name ${actual.name} !== ${expected.name}`
    if (actual.message !== expected.message) return `${at}: Error message ${JSON.stringify(actual.message)} !== ${JSON.stringify(expected.message)}`
    return compareValues(actual.cause, expected.cause, `${at}.cause`)
  }
  if (expected instanceof Set) {
    if (!(actual instanceof Set)) return `${at}: expected Set, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (actual.size !== expected.size) return `${at}: Set size ${actual.size} !== ${expected.size}`
    const a = [...actual]
    const e = [...expected]
    for (let i = 0; i < e.length; i++) {
      const err = compareValues(a[i], e[i], `${at}<Set:${i}>`)
      if (err) return err
    }
    return null
  }
  if (expected instanceof Map) {
    if (!(actual instanceof Map)) return `${at}: expected Map, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (actual.size !== expected.size) return `${at}: Map size ${actual.size} !== ${expected.size}`
    const a = [...actual.entries()]
    const e = [...expected.entries()]
    for (let i = 0; i < e.length; i++) {
      let err = compareValues(a[i][0], e[i][0], `${at}<MapKey:${i}>`)
      if (err) return err
      err = compareValues(a[i][1], e[i][1], `${at}<MapValue:${i}>`)
      if (err) return err
    }
    return null
  }
  if (Buffer.isBuffer(expected)) {
    if (!Buffer.isBuffer(actual)) return `${at}: expected Buffer, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (actual.length !== expected.length) return `${at}: Buffer length ${actual.length} !== ${expected.length}`
    for (let i = 0; i < expected.length; i++) {
      if (actual[i] !== expected[i]) return `${at}: Buffer byte ${i} is ${actual[i]}, expected ${expected[i]}`
    }
    return null
  }
  if (ArrayBuffer.isView(expected)) {
    if (!ArrayBuffer.isView(actual) || actual instanceof DataView) return `${at}: expected ${expected.constructor.name}, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (actual.byteLength !== expected.byteLength) return `${at}: ${expected.constructor.name} byteLength ${actual.byteLength} !== ${expected.byteLength}`
    if (actual.length !== expected.length) return `${at}: ${expected.constructor.name} length ${actual.length} !== ${expected.length}`
    for (let i = 0; i < expected.length; i++) {
      if (!Object.is(actual[i], expected[i])) return `${at}[${i}]: ${String(actual[i])} !== ${String(expected[i])}`
    }
    return null
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${at}: expected Array, got ${describe(actual)}`
    const p = compareProto(actual, expected, at)
    if (p) return p
    if (actual.length !== expected.length) return `${at}: Array length ${actual.length} !== ${expected.length}`
    for (let i = 0; i < expected.length; i++) {
      const err = compareValues(actual[i], expected[i], `${at}[${i}]`)
      if (err) return err
    }
    return null
  }
  if (actual === null || typeof actual !== 'object') return `${at}: expected object, got ${describe(actual)}`
  const p = compareProto(actual, expected, at)
  if (p) return p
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
  while (ip < src.length) {
    const token = src[ip++]
    let literalLength = token >> 4
    if (literalLength === 15) {
      let b
      do {
        b = src[ip++]
        literalLength += b
      } while (b === 255)
    }
    if (ip + literalLength > src.length || op + literalLength > size) throw new Error('LZ4 literal out of bounds')
    out.set(src.subarray(ip, ip + literalLength), op)
    ip += literalLength
    op += literalLength
    if (ip >= src.length) break
    if (ip + 2 > src.length) throw new Error('LZ4 offset out of bounds')
    const offset = src[ip] | (src[ip + 1] << 8)
    ip += 2
    if (offset === 0 || offset > op) throw new Error('LZ4 invalid offset')
    let matchLength = (token & 15) + 4
    if ((token & 15) === 15) {
      let b
      do {
        b = src[ip++]
        matchLength += b
      } while (b === 255)
    }
    if (op + matchLength > size) throw new Error('LZ4 match out of bounds')
    let ref = op - offset
    for (let i = 0; i < matchLength; i++) out[op++] = out[ref++]
  }
  if (op !== size) throw new Error(`LZ4 size mismatch ${op} !== ${size}`)
  return Buffer.from(out)
}

function decodeFrame (frame) {
  const b = Buffer.from(frame)
  if (b.length < 2) throw new Error('frame too short')
  const n0 = b[0]
  const n1 = b[1]
  let idx = 2
  let packedSize = 0
  for (let i = 0; i < n0; i++) {
    if (idx >= b.length) throw new Error('truncated frame header')
    packedSize = packedSize * 256 + b[idx++]
  }
  let compressedSize = 0
  for (let i = 0; i < n1; i++) {
    if (idx >= b.length) throw new Error('truncated frame header')
    compressedSize = compressedSize * 256 + b[idx++]
  }
  if (b.length !== idx + compressedSize) {
    throw new Error(`frame size ${b.length} !== header ${idx} + compressed ${compressedSize}`)
  }
  return lz4Decompress(b.subarray(idx), packedSize)
}

function readMsgpackString (payload, pos) {
  const tag = payload[pos]
  let length
  let header
  if (tag >= 0xa0 && tag <= 0xbf) {
    length = tag & 0x1f
    header = 1
  } else if (tag === 0xd9) {
    length = payload[pos + 1]
    header = 2
  } else if (tag === 0xda) {
    length = payload.readUInt16BE(pos + 1)
    header = 3
  } else if (tag === 0xdb) {
    length = payload.readUInt32BE(pos + 1)
    header = 5
  } else {
    return null
  }
  const start = pos + header
  const end = start + length
  if (end > payload.length) return null
  return { bytes: payload.subarray(start, end), end }
}

// Bundle headers are fixext4/ext16 type 0x62 ('b') followed by a u32 offset
// to the two bundle strings. Only msgpackr's bundled-string writer emits them.
function inspectBundles (payload) {
  const bundles = []
  for (let i = 0; i + 6 <= payload.length; i++) {
    if (payload[i] === 0xd6 && payload[i + 1] === 0x62) {
      const target = i + 2 + payload.readUInt32BE(i + 2)
      if (target <= i + 6 || target >= payload.length) continue
      const first = readMsgpackString(payload, target)
      if (!first) continue
      const second = readMsgpackString(payload, first.end)
      if (!second) continue
      bundles.push({ kind: 'd6', at: i, target, nonLatin: first.bytes, latin: second.bytes })
    } else if (i + 8 <= payload.length && payload[i] === 0xc8 && payload[i + 3] === 0x62) {
      const target = i + 4 + payload.readUInt32BE(i + 4)
      if (target <= i + 8 || target >= payload.length) continue
      const first = readMsgpackString(payload, target)
      if (!first) continue
      const second = readMsgpackString(payload, first.end)
      if (!second) continue
      bundles.push({ kind: 'c8', at: i, target, nonLatin: first.bytes, latin: second.bytes })
    }
  }
  return bundles
}

function assertNoBundles (frame, context) {
  let payload
  try {
    payload = decodeFrame(frame)
  } catch (err) {
    fail(context, `cannot decode candidate frame: ${err.message}`)
  }
  const bundles = inspectBundles(payload)
  if (bundles.length > 0) fail(context, `candidate wrote ${bundles.length} bundle header(s) at ${bundles.map(b => b.at).join(',')}`)
}

function assertOldBundles (writer, frame, context, { several = false, requireBoth = false } = {}) {
  let payload
  try {
    payload = decodeFrame(frame)
  } catch (err) {
    fail(context, `cannot decode ${writer} frame: ${err.message}`)
  }
  const bundles = inspectBundles(payload)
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
  if (requireBoth && !bundles.some(b => b.kind === 'd6' && b.nonLatin.length > 0 && b.latin.length > 0)) {
    fail(context, `${writer} bundle header does not point to both non-Latin and Latin strings`)
  }
  return bundles
}

// --- test values (shared with worker processes) ----------------------------

function makeBytes (length, seed) {
  const palette = [0, 1, 2, 3, 0x7f, 0x80, 0x81, 0xaa, 0x55, 0xfe, 0xff]
  return Buffer.from(Array.from({ length }, (_, i) => palette[(i * 7 + seed) % palette.length]))
}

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

function makeAsciiString (length, seed) {
  const bytes = makePseudoRandomBytes(length, seed)
  for (let i = 0; i < length; i++) bytes[i] = 32 + (bytes[i] % 95)
  return bytes.toString('latin1')
}

function makeDefaultCases () {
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
    { name: 'bytes', value: { full: makeBytes(512, 3), empty: Buffer.alloc(0), nested: [Buffer.from([0, 1, 2, 0xff])] } },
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
    error: new TypeError('bundle boom', { cause: new RangeError('bundle cause') }),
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
    { name: 'specials', value: specialsValue, expected: { ...specialsValue, negZero: 0, error: new TypeError('dict boom') } },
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
    { name: 'rich', value: richValue, expected: { ...richValue, map: { a: 1, b: 2 }, error: new TypeError('stream boom', { cause: new RangeError('stream cause') }) } },
    { name: 'long', value: { id: 3, text: longLatin, korean: longKorean, invalidDate: new Date('invalid'), negZero: -0 }, expected: { id: 3, text: longLatin, korean: longKorean, invalidDate: new Date('invalid'), negZero: 0 } },
    { name: 'nested', value: { id: 4, nested: { a: [1, { b: 'nested value', c: [new Date(0), true, null] }] }, empty: {}, list: [] } },
    // Binary is last because 0.2.6's FrameStream reader reuses its decode buffer between frames.
    { name: 'binary', value: { id: 5, data: makePseudoRandomBytes(70000, 11), empty: Buffer.alloc(0), label: '마지막' } },
  ]
}

function makeBlockValues () {
  const shape = (i) => ({ ['shape' + i]: i, id: i, label: 'value-' + i, meta: { kind: 'row', index: i } })
  const values = []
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
  values.push({ name: 'large', value: { id: 'large', text: makeAsciiString(70000, 17) } })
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
        const bundles = assertOldBundles(version, frame, oldToCandidate, { several: testCase.name === 'bundleMany', requireBoth: true })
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

// --- FrameStream -----------------------------------------------------------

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

async function writeFrameStreamFrames (Writer, version, values, context) {
  const { stream, chunks } = makeSink()
  try {
    if (version === '0.1.16') {
      // 0.1.16 has no stream API; write plain frames.
      const serializer = new Writer()
      for (const item of values) chunks.push(serializeFrame(serializer, item.value, context))
    } else {
      const serializer = new Writer()
      const writer = Writer.createFrameStream(serializer, stream)
      await withTimeout(writer.write(values[0].value), STREAM_TIMEOUT_MS, 'FrameStream write')
      if (values.length > 1) {
        const rest = values.slice(1).map(item => item.value)
        if (typeof writer.writeV === 'function') {
          await withTimeout(writer.writeV(rest), STREAM_TIMEOUT_MS, 'FrameStream writeV')
        } else {
          for (const value of rest) await withTimeout(writer.write(value), STREAM_TIMEOUT_MS, 'FrameStream write')
        }
      }
    }
    return Buffer.concat(chunks)
  } finally {
    destroyStream(stream)
  }
}

async function testFrameStreams (Candidate, oldClasses) {
  const classes = { ...oldClasses, [CANDIDATE]: Candidate }
  const values = makeStreamValues()
  const pairs = []
  for (const writer of ['0.1.16', '0.1.17', '0.2.6', CANDIDATE]) {
    for (const reader of ['0.1.17', '0.2.6', CANDIDATE]) pairs.push({ writer, reader })
  }
  for (const { writer, reader } of pairs) {
    for (const chunkSize of [7, 65536]) {
      const version = reader === CANDIDATE ? writer : reader
      const baseContext = `feature=FrameStream version=${version} direction=${writer}->${reader} writer=${writer} reader=${reader} chunk=${chunkSize}`
      await withContext(baseContext, async () => {
        const Writer = classes[writer]
        const Reader = classes[reader]
        const wire = await writeFrameStreamFrames(Writer, writer, values, baseContext)
        if (chunkSize === 65536 && wire.length <= 65536) {
          fail(`${baseContext} case=feed`, `wire length ${wire.length} does not cross a 64 KiB chunk boundary`)
        }
        const src = new PassThrough()
        let streamError = null
        src.on('error', (err) => { streamError = err })
        let readerStream
        try {
          const readerSerializer = new Reader()
          readerStream = Reader.createFrameStream(readerSerializer, src)
          activeContext = `${baseContext} case=feed`
          for (let i = 0; i < wire.length; i += chunkSize) {
            src.write(wire.subarray(i, Math.min(i + chunkSize, wire.length)))
          }
          src.end()
          for (const testCase of values) {
            const context = `${baseContext} case=${testCase.name}`
            activeContext = context
            let got
            try {
              got = await withTimeout(readerStream.read(), STREAM_TIMEOUT_MS, 'FrameStream read')
            } catch (err) {
              if (streamError) throw new Error(`${err.message}; stream error: ${streamError.message}`)
              throw err
            }
            if (got === null && streamError) throw streamError
            assertValues(got, expectedOf(testCase), context)
            count('frameStream', `${writer}->${reader}@${chunkSize}`)
          }
          activeContext = null
        } finally {
          destroyStream(src)
          destroyStream(readerStream)
        }
      })
    }
  }
}

// --- BlockFrameStream ------------------------------------------------------

function decodeBlockWire (wire) {
  const payloads = []
  let offset = 0
  while (offset + 8 <= wire.length) {
    const decompressedLength = wire.readUInt32LE(offset)
    const compressedLength = wire.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + compressedLength
    if (end > wire.length) throw new Error(`truncated block header at ${offset}`)
    payloads.push(lz4Decompress(wire.subarray(start, end), decompressedLength))
    offset = end
  }
  if (offset !== wire.length) throw new Error(`trailing ${wire.length - offset} bytes after blocks`)
  return Buffer.concat(payloads)
}

function inspectBlockRecords (wire) {
  const payload = decodeBlockWire(wire)
  const ids = new Set()
  let definitions = 0
  for (let i = 0; i + 3 <= payload.length; i++) {
    if (payload[i] === 0xd4 && payload[i + 1] === 0x72) {
      definitions++
      ids.add(payload[i + 2])
    }
  }
  return { definitions, ids }
}

async function testBlockFrameStreams (Candidate, oldClasses) {
  const classes = { ...oldClasses, [CANDIDATE]: Candidate }
  const values = makeBlockValues()
  const pairs = [
    { writer: CANDIDATE, reader: '0.2.6' },
    { writer: '0.2.6', reader: CANDIDATE },
  ]
  for (const { writer, reader } of pairs) {
    for (const chunkSize of [7, 1000, 65536]) {
      const baseContext = `feature=BlockFrameStream version=0.2.6 direction=${writer}->${reader} writer=${writer} reader=${reader} chunk=${chunkSize}`
      await withContext(baseContext, async () => {
        const Writer = classes[writer]
        const Reader = classes[reader]
        const { stream: sink, chunks } = makeSink()
        let blockWriter
        let readerStream
        const src = new PassThrough()
        let streamError = null
        src.on('error', (err) => { streamError = err })
        try {
          blockWriter = Writer.createBlockFrameStream(sink, { blockSize: 512, flushInterval: 0 })
          for (const testCase of values) {
            activeContext = `${baseContext} case=${testCase.name}`
            await withTimeout(blockWriter.write(testCase.value), STREAM_TIMEOUT_MS, 'BlockFrameStream write')
          }
          await withTimeout(blockWriter.flush(), STREAM_TIMEOUT_MS, 'BlockFrameStream flush')
          const wire = Buffer.concat(chunks)
          if (chunkSize === 65536 && wire.length <= 65536) {
            fail(`${baseContext} case=feed`, `wire length ${wire.length} does not cross a 64 KiB chunk boundary`)
          }
          const records = inspectBlockRecords(wire)
          if (records.definitions < 120) fail(`${baseContext} case=structures`, `wire has only ${records.definitions} record definitions`)
          if (records.ids.size > 64 || records.definitions <= records.ids.size) {
            fail(`${baseContext} case=structures`, `record ids did not wrap: ${records.definitions} definitions, ${records.ids.size} ids`)
          }
          readerStream = Reader.createBlockFrameStream(src, { flushInterval: 0 })
          activeContext = `${baseContext} case=feed`
          for (let i = 0; i < wire.length; i += chunkSize) {
            src.write(wire.subarray(i, Math.min(i + chunkSize, wire.length)))
          }
          src.end()
          for (const testCase of values) {
            const context = `${baseContext} case=${testCase.name}`
            activeContext = context
            let got
            try {
              got = await withTimeout(readerStream.read(), STREAM_TIMEOUT_MS, 'BlockFrameStream read')
            } catch (err) {
              if (streamError) throw new Error(`${err.message}; stream error: ${streamError.message}`)
              throw err
            }
            if (got === null && streamError) throw streamError
            assertValues(got, expectedOf(testCase), context)
            count('blockFrameStream', `${writer}->${reader}@${chunkSize}`)
          }
          activeContext = null
        } finally {
          destroyStream(src)
          destroyStream(blockWriter)
          destroyStream(sink)
          destroyStream(readerStream)
        }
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

function dictionaryPath (storageRoot, namespace) {
  return path.join(storageRoot, 'jserial', namespace, 'SharedStructures.data')
}

function assertDictionaryFile (storageRoot, namespace, context) {
  const file = dictionaryPath(storageRoot, namespace)
  if (!fs.existsSync(file)) fail(context, `dictionary file not saved: ${file}`)
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size === 0) fail(context, `dictionary file is empty: ${file}`)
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
  const readers = [CANDIDATE, '0.1.16', '0.1.17', '0.2.6']
  for (const writer of writers) {
    for (const reader of readers) {
      const namespace = nextNamespace('dict')
      const context = `feature=dictionary version=${writer === CANDIDATE ? reader : writer} writer=${writer} reader=${reader} direction=${writer}->${reader}`
      createdNamespaces.add(namespace)
      try {
        const writeResult = runWorker(['dict-write', writer, namespace], undefined, context)
        if (!writeResult || !Array.isArray(writeResult.frames) || writeResult.frames.length !== dictionaryCases.length) {
          fail(context, 'writer returned unexpected frame list')
        }
        const frames = writeResult.frames.map(b64 => Buffer.from(b64, 'base64'))
        assertDictionaryFile(storageRoot, namespace, context)
        checkWriterBundles(writer, frames, caseNames, context, ['manyBundles'])
        const readResult = runWorker(['dict-read', reader, namespace], { frames: writeResult.frames }, context)
        if (readResult.failures && readResult.failures.length > 0) {
          const first = readResult.failures[0]
          fail(`${context} case=${first.case}`, first.message)
        }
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
      const firstResult = runWorker(['mixed-write', first, namespace, 'A'], undefined, context)
      assertDictionaryFile(storageRoot, namespace, context)
      const firstFrames = firstResult.frames.map(b64 => Buffer.from(b64, 'base64'))
      checkWriterBundles(first, firstFrames, mixedSets.A.map(c => `A:${c.name}`), context)
      const secondResult = runWorker(['mixed-write', second, namespace, 'B'], undefined, context)
      assertDictionaryFile(storageRoot, namespace, context)
      const secondFrames = secondResult.frames.map(b64 => Buffer.from(b64, 'base64'))
      checkWriterBundles(second, secondFrames, mixedSets.B.map(c => `B:${c.name}`), context)
      const readResult = runWorker(['mixed-read', reader, namespace], {
        sets: [
          { name: 'A', frames: firstResult.frames },
          { name: 'B', frames: secondResult.frames },
        ],
      }, context)
      if (readResult.failures && readResult.failures.length > 0) {
        const failure = readResult.failures[0]
        fail(`${context} case=${failure.case}`, failure.message)
      }
      count('dictionary', `${first}+${second}->${reader}`, firstFrames.length + secondFrames.length)
    } finally {
      cleanupNamespace(storageRoot, namespace, createdNamespaces)
    }
  }
}

// --- dictionary storage cleanup -------------------------------------------

function removeDirRecursive (dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) removeDirRecursive(full)
    else fs.unlinkSync(full)
  }
  fs.rmdirSync(dir)
}

function cleanupNamespace (storageRoot, namespace, createdNamespaces) {
  const dir = path.join(storageRoot, 'jserial', namespace)
  removeDirRecursive(dir)
  createdNamespaces.delete(namespace)
}

let activeContext = null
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

// --- worker process mode ---------------------------------------------------

function workerMain () {
  const [, , , mode, which, namespace, setName] = process.argv
  const C = loadSerializerClass(which)
  if (mode === 'dict-write') {
    const serializer = new C(namespace)
    const cases = makeDictionaryCases()
    const frames = cases.map((testCase) => {
      const frame = serializer.serializeWithDictionary(testCase.value)
      if (!(frame instanceof Uint8Array)) throw new Error(`serializeWithDictionary failed for ${testCase.name}: ${frame && frame.message ? frame.message : String(frame)}`)
      return Buffer.from(frame).toString('base64')
    })
    process.stdout.write(JSON.stringify({ frames }))
    return
  }
  if (mode === 'dict-read') {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'))
    const serializer = new C(namespace)
    const cases = makeDictionaryCases()
    const failures = []
    for (let i = 0; i < input.frames.length; i++) {
      const testCase = cases[i]
      try {
        const got = serializer.deserializeWithDictionary(Buffer.from(input.frames[i], 'base64'))
        const err = compareValues(got, expectedOf(testCase))
        if (err) failures.push({ case: testCase.name, message: err })
      } catch (err) {
        failures.push({ case: testCase.name, message: err.message })
      }
    }
    process.stdout.write(JSON.stringify({ failures }))
    return
  }
  if (mode === 'mixed-write') {
    const serializer = new C(namespace)
    const cases = makeMixedSets()[setName]
    const frames = cases.map((testCase) => {
      const frame = serializer.serializeWithDictionary(testCase.value)
      if (!(frame instanceof Uint8Array)) throw new Error(`serializeWithDictionary failed for ${testCase.name}: ${frame && frame.message ? frame.message : String(frame)}`)
      return Buffer.from(frame).toString('base64')
    })
    process.stdout.write(JSON.stringify({ frames }))
    return
  }
  if (mode === 'mixed-read') {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'))
    const serializer = new C(namespace)
    const allSets = makeMixedSets()
    const failures = []
    for (const set of input.sets) {
      const cases = allSets[set.name]
      for (let i = 0; i < set.frames.length; i++) {
        const testCase = cases[i]
        const caseName = `${set.name}:${testCase.name}`
        try {
          const got = serializer.deserializeWithDictionary(Buffer.from(set.frames[i], 'base64'))
          const err = compareValues(got, expectedOf(testCase))
          if (err) failures.push({ case: caseName, message: err })
        } catch (err) {
          failures.push({ case: caseName, message: err.message })
        }
      }
    }
    process.stdout.write(JSON.stringify({ failures }))
    return
  }
  throw new Error(`unknown worker mode: ${mode}`)
}

// --- main ------------------------------------------------------------------

async function main () {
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
    await testDictionary(storageRoot, createdNamespaces, nextNamespace)
  } finally {
    cleanupAllSync()
  }

  console.log('legacy-compat: all checks passed')
  for (const [feature, bucket] of Object.entries(stats)) {
    const entries = Object.entries(bucket).map(([key, value]) => `${key}=${value}`).join(', ')
    console.log(`  ${feature}: ${entries}`)
  }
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
