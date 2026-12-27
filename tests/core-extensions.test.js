'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Duplex, PassThrough, Writable } = require('node:stream')
const { spawnSync } = require('node:child_process')
const {
  withTimeout,
  valueText,
  compareValues,
  expectStreamEnd,
  createReporter,
} = require('./core-helpers')

const CANDIDATE_PATH = path.resolve(__dirname, '../lib/jserial.js')
const EXT_TYPE = 31
const PAYLOAD_SIZES = [0, 1, 2, 3, 4, 8, 16, 17, 255, 256, 65535, 65536]
const PACK_EXT_SIZES = [1, 2, 4, 5, 8, 16, 17, 300]
const BLOCK_OPTIONS = { blockSize: 1 << 20, flushInterval: 0 }
const CANDIDATE_TIMEOUT = 3000

function createCapture () {
  const chunks = []
  const sink = new Writable({
    highWaterMark: 4 << 20,
    write (chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  return {
    sink,
    take () {
      const result = chunks.slice()
      chunks.length = 0
      return result
    },
  }
}

function createBlockWriter (Lib, context) {
  const capture = createCapture()
  const writer = Lib.createBlockFrameStream(capture.sink, BLOCK_OPTIONS)
  return {
    writer,
    capture,
    destroy () {
      try { writer.destroy() } catch {}
      try { capture.sink.destroy() } catch {}
    },
  }
}

function createBlockReader (Lib, context) {
  const input = new PassThrough({ highWaterMark: 4 << 20 })
  const errors = []
  input.on('error', (err) => errors.push(err))
  const reader = Lib.createBlockFrameStream(input, BLOCK_OPTIONS)
  return {
    reader,
    input,
    errors,
    destroy () {
      try { reader.destroy() } catch {}
      try { input.destroy() } catch {}
    },
  }
}

function feed (source, chunks) {
  for (const chunk of chunks) source.write(chunk)
}

function hasMsgpackrLoaded () {
  return Object.keys(require.cache).some((key) => /msgpackr/.test(key))
}

function makeMessages (def, ExtValue, caseIndex, caseData) {
  const makeValue = def.makeValue || ((ClassValue, x) => new ClassValue({ x }))
  return [
    { id: caseIndex * 3 + 1, field: makeValue(ExtValue, 7, caseData) },
    { id: caseIndex * 3 + 2, list: [makeValue(ExtValue, 8, caseData), 'tail'] },
    { id: caseIndex * 3 + 3, after: true },
  ]
}

function checkDecodedValue (def, got, x, caseData, ExtValue, report, label) {
  const isInstance = got !== null && typeof got === 'object' && got instanceof ExtValue &&
    Object.getPrototypeOf(got) === ExtValue.prototype
  report.check(`${label} class`, isInstance, `expected ${ExtValue.name} instance with prototype, got ${valueText(got)}`)
  if (!isInstance) return
  if (typeof def.decoded === 'function') {
    const expected = new ExtValue(def.decoded(x, caseData))
    const issue = compareValues(got, expected)
    report.check(`${label} value`, !issue, issue || '')
  } else if (typeof def.checkDecoded === 'function') {
    const issue = def.checkDecoded(got, x, caseData)
    report.check(`${label} value`, !issue, issue || '')
  }
}

function sameKeys (value, keys) {
  if (value === null || typeof value !== 'object') return false
  const actual = Object.keys(value).sort().join(',')
  const expected = keys.slice().sort().join(',')
  return actual === expected
}

function verifyBaseline (def, ctx, results, context) {
  const { ExtValue, report } = ctx
  const cases = def.cases || [{}]
  for (let i = 0; i < cases.length; i++) {
    const base = i * 3
    const fieldMsg = results[base]
    const listMsg = results[base + 1]
    const afterMsg = results[base + 2]
    const label = `${context} case=${i}`
    const id1 = i * 3 + 1
    const id2 = i * 3 + 2
    const id3 = i * 3 + 3
    const caseData = cases[i]
    if (fieldMsg) {
      report.check(`${label} field-message`, fieldMsg.id === id1 && sameKeys(fieldMsg, ['id', 'field']), `got ${valueText(fieldMsg)}`)
      checkDecodedValue(def, fieldMsg.field, 7, caseData, ExtValue, report, `${label} field`)
    } else {
      report.fail(`${label} field-message`, 'missing result')
    }
    if (listMsg) {
      const list = listMsg.list
      const listOk = listMsg.id === id2 && sameKeys(listMsg, ['id', 'list']) && Array.isArray(list) && list.length === 2 && list[1] === 'tail'
      report.check(`${label} list-message`, listOk, `expected list field followed by tail, got ${valueText(listMsg)}`)
      if (Array.isArray(list) && list.length > 0) {
        checkDecodedValue(def, list[0], 8, caseData, ExtValue, report, `${label} list[0]`)
      }
    } else {
      report.fail(`${label} list-message`, 'missing result')
    }
    const afterIssue = compareValues(afterMsg, { id: id3, after: true })
    report.check(`${label} after-message`, !afterIssue, afterIssue || '')
  }
}

function compareResultSets (report, baseline, actual, context) {
  report.check(`${context} result-count`, actual.length === baseline.length, `expected ${baseline.length} results, got ${actual.length}`)
  const count = Math.min(actual.length, baseline.length)
  for (let i = 0; i < count; i++) {
    const issue = compareValues(actual[i], baseline[i], `$[${i}]`)
    report.check(`${context} result[${i}]`, !issue, issue || '')
  }
}

async function runBlockDirection (def, ctx, WLib, RLib, context) {
  const { ExtValue, active } = ctx
  const writer = createBlockWriter(WLib, context)
  const reader = createBlockReader(RLib, context)
  const results = []
  const cases = def.cases || [{}]
  active.writer = WLib
  active.reader = RLib
  try {
    for (let i = 0; i < cases.length; i++) {
      const messages = makeMessages(def, ExtValue, i, cases[i])
      for (let j = 0; j < messages.length; j++) {
        await withTimeout(writer.writer.write(messages[j]), 5000, `${context} case=${i} write[${j}]`)
      }
      await withTimeout(writer.writer.flush(), 5000, `${context} case=${i} flush`)
      feed(reader.input, writer.capture.take())
      if (reader.errors.length > 0) {
        throw new Error(`stream error: ${reader.errors[0].message}`)
      }
      for (let j = 0; j < messages.length; j++) {
        results.push(await withTimeout(reader.reader.read(), 5000, `${context} case=${i} read[${j}]`))
      }
    }
    const endIssue = await expectStreamEnd(reader.reader, reader.input, () => reader.errors[0], `${context} eof`)
    if (endIssue) throw new Error(endIssue)
    return { results, error: null }
  } catch (err) {
    return { results, error: `${err.name}: ${err.message}` }
  } finally {
    writer.destroy()
    reader.destroy()
  }
}

function directionsFor (Old, Candidate) {
  return [
    ['old->old', Old, Old],
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
    ['new->new', Candidate, Candidate],
  ]
}

async function compareDirections (def, ctx, label, runDirection) {
  let baseline = null
  for (const [dirLabel, WLib, RLib] of directionsFor(ctx.Old, ctx.Candidate)) {
    const context = `${def.id} ${label} direction=${dirLabel}`
    let outcome
    try {
      outcome = await runDirection(WLib, RLib, context)
    } catch (err) {
      outcome = { results: [], error: `${err.name}: ${err.message}` }
    }
    if (outcome.error) {
      ctx.report.fail(context, outcome.error)
      continue
    }
    if (dirLabel === 'old->old') {
      baseline = outcome.results
      verifyBaseline(def, ctx, baseline, context)
    } else if (!baseline) {
      ctx.report.fail(`${context} baseline`, 'old->old direction did not produce a baseline')
    } else {
      compareResultSets(ctx.report, baseline, outcome.results, context)
    }
  }
}

function makeBlockExtension (def, ctx) {
  const extension = def.makeExtension(ctx.ExtValue, ctx.active)
  if (!extension) throw new Error(`no extension for ${def.id}`)
  return { Class: ctx.ExtValue, type: EXT_TYPE, ...extension }
}

function registerBlockExtension (def, ctx) {
  const extension = makeBlockExtension(def, ctx)
  ctx.Old.addExtension(extension)
  ctx.Candidate.addExtension(extension)
}

async function runBlockDefinition (def, ctx) {
  registerBlockExtension(def, ctx)
  await compareDirections(def, ctx, 'block', (WLib, RLib, context) => runBlockDirection(def, ctx, WLib, RLib, context))
}

const sharedPackedDecoded = (x) => ({ x })

function payloadFor (x, size) {
  const payload = Buffer.allocUnsafe(size)
  for (let i = 0; i < size; i++) payload[i] = (i * 37 + x * 11) & 0xff
  return payload
}

function defineBlockDefinitions () {
  const payloadDecoded = (x, c) => {
    const payload = payloadFor(x, c.size)
    return {
      len: c.size,
      payload,
      first: payload.length > 0 ? payload[0] : null,
      last: payload.length > 0 ? payload[payload.length - 1] : null,
      isBuffer: true,
    }
  }
  const payloadExtension = (ExtValue, asUint8Array) => ({
    pack (value) {
      return asUint8Array ? Uint8Array.from(value.payload) : Buffer.from(value.payload)
    },
    unpack (data) {
      return new ExtValue({
        len: data.length,
        payload: Buffer.from(data),
        first: data.length > 0 ? data[0] : null,
        last: data.length > 0 ? data[data.length - 1] : null,
        isBuffer: Buffer.isBuffer(data),
      })
    },
  })
  return [
    {
      id: 'payload-buffer',
      kind: 'block',
      cases: PAYLOAD_SIZES.map((size) => ({ size })),
      makeValue: (ExtValue, x, c) => new ExtValue({ payload: payloadFor(x, c.size) }),
      makeExtension: (ExtValue) => payloadExtension(ExtValue, false),
      decoded: payloadDecoded,
    },
    {
      id: 'payload-u8',
      kind: 'block',
      cases: PAYLOAD_SIZES.map((size) => ({ size })),
      makeValue: (ExtValue, x, c) => new ExtValue({ payload: payloadFor(x, c.size) }),
      makeExtension: (ExtValue) => payloadExtension(ExtValue, true),
      decoded: payloadDecoded,
    },
    {
      id: 'allocpack',
      kind: 'block',
      makeExtension: (ExtValue) => ({
        pack (value, allocate, pack) {
          const { target, position } = allocate(3)
          target[position] = 0xc7
          target[position + 1] = 1
          target[position + 2] = EXT_TYPE
          pack(value.x)
        },
        unpack (data) {
          return new ExtValue({ len: data.length, value: data[0], isBuffer: Buffer.isBuffer(data) })
        },
      }),
      decoded: (x) => ({ len: 1, value: x, isBuffer: true }),
    },
    {
      id: 'allocfill',
      kind: 'block',
      makeExtension: (ExtValue) => ({
        pack (value, allocate) {
          const { target, targetView, position } = allocate(5)
          target[position] = 0xc7
          target[position + 1] = 2
          target[position + 2] = EXT_TYPE
          targetView.setUint16(position + 3, value.x)
        },
        unpack (data) {
          return new ExtValue({ len: data.length, value: data.readUInt16BE(0), isBuffer: Buffer.isBuffer(data) })
        },
      }),
      decoded: (x) => ({ len: 2, value: x, isBuffer: true }),
    },
    {
      id: 'thispack',
      kind: 'block',
      makeExtension: (ExtValue) => ({
        pack (value) {
          return this.pack({ x: value.x })
        },
        unpack (data) {
          return new ExtValue({ len: data.length, hex: Buffer.from(data).toString('hex'), isBuffer: Buffer.isBuffer(data) })
        },
      }),
      checkDecoded (got) {
        if (got.len <= 0) return 'expected a non-empty this.pack payload'
        if (!got.isBuffer) return 'expected Buffer payload'
        if (got.hex.length !== got.len * 2) return 'invalid payload hex'
        return null
      },
    },
    {
      id: 'nestedjs',
      kind: 'block',
      makeExtension: (ExtValue, active) => ({
        pack (value) {
          const serializer = new active.writer({ options: { copyBuffers: true } })
          try {
            const frame = serializer.serialize({ x: value.x })
            if (frame instanceof Error) throw frame
            return Buffer.from(frame)
          } finally {
            if (typeof serializer.destroy === 'function') serializer.destroy()
          }
        },
        unpack (data) {
          const serializer = new active.reader({ options: { copyBuffers: true } })
          try {
            const decoded = serializer.deserialize(Buffer.from(data))
            if (decoded instanceof Error) throw decoded
            return new ExtValue({ x: decoded && decoded.x })
          } finally {
            if (typeof serializer.destroy === 'function') serializer.destroy()
          }
        },
      }),
      decoded: sharedPackedDecoded,
    },
  ]
}

function makeExtValueClass () {
  return class ExtValue {
    constructor (fields) {
      if (fields && typeof fields === 'object') Object.assign(this, fields)
    }
  }
}

function loadAnotherCandidateCopy () {
  const dir = path.dirname(CANDIDATE_PATH) + path.sep
  const cached = Object.entries(require.cache).filter(([key]) => key.startsWith(dir))
  for (const [key] of cached) delete require.cache[key]
  try {
    return require(CANDIDATE_PATH)
  } finally {
    for (const [key, module] of cached) require.cache[key] = module
  }
}

function createIsolatedCandidateCopy () {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jserial-copy-'))
  try {
    const repo = path.resolve(__dirname, '..')
    fs.cpSync(path.join(repo, 'lib'), path.join(root, 'lib'), { recursive: true })
    const msgpackr = path.join(root, 'node_modules', 'msgpackr')
    fs.mkdirSync(path.join(msgpackr, 'dist'), { recursive: true })
    fs.copyFileSync(path.join(repo, 'node_modules', 'msgpackr', 'package.json'), path.join(msgpackr, 'package.json'))
    fs.copyFileSync(path.join(repo, 'node_modules', 'msgpackr', 'dist', 'node.cjs'), path.join(msgpackr, 'dist', 'node.cjs'))
    const file = path.join(root, 'lib', 'jserial.js')
    return {
      load () { return require(file) },
      cleanup () {
        for (const key of Object.keys(require.cache)) {
          if (key.startsWith(root + path.sep)) delete require.cache[key]
        }
        fs.rmSync(root, { recursive: true, force: true })
      },
    }
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true })
    throw err
  }
}

async function exerciseCopyExtension (LibA, LibB, Part, modes = ['core', 'records']) {
  const pairs = [[LibA, LibB], [LibB, LibA]]
  const optionList = []
  if (modes.includes('core')) optionList.push({})
  if (modes.includes('records')) optionList.push({ useRecords: true })
  for (const options of optionList) {
    for (const [WLib, RLib] of pairs) {
      const writerSer = new WLib({ options })
      const readerSer = new RLib({ options })
      const capture = createCapture()
      const input = new PassThrough({ highWaterMark: 1 << 20 })
      try {
        const value = { id: 1, part: new Part('value') }
        const frame = writerSer.serialize(value)
        assert.ok(!(frame instanceof Error), frame && frame.message)
        assert.deepStrictEqual(readerSer.deserialize(frame), value)
        const writer = WLib.createFrameStream(writerSer, capture.sink)
        const reader = RLib.createFrameStream(readerSer, input)
        const pending = reader.read()
        await withTimeout(writer.write(value), CANDIDATE_TIMEOUT, 'FrameStream write')
        feed(input, capture.take())
        assert.deepStrictEqual(await withTimeout(pending, CANDIDATE_TIMEOUT, 'FrameStream read'), value)
      } finally {
        writerSer.destroy()
        readerSer.destroy()
        capture.sink.destroy()
        input.destroy()
      }
    }
  }
  const blockOptionsList = []
  if (modes.includes('core')) blockOptionsList.push(BLOCK_OPTIONS)
  if (modes.includes('records')) blockOptionsList.push({ ...BLOCK_OPTIONS, packrOptions: { useRecords: true } })
  for (const blockOptions of blockOptionsList) {
    for (const [WLib, RLib] of pairs) {
      const capture = createCapture()
      const input = new PassThrough({ highWaterMark: 1 << 20 })
      const writer = WLib.createBlockFrameStream(capture.sink, blockOptions)
      const reader = RLib.createBlockFrameStream(input, blockOptions)
      try {
        const value = { id: 2, part: new Part('block') }
        const pending = reader.read()
        await withTimeout(writer.write(value), CANDIDATE_TIMEOUT, 'BlockFrameStream write')
        await withTimeout(writer.flush(), CANDIDATE_TIMEOUT, 'BlockFrameStream flush')
        feed(input, capture.take())
        assert.deepStrictEqual(await withTimeout(pending, CANDIDATE_TIMEOUT, 'BlockFrameStream read'), value)
      } finally {
        writer.destroy()
        reader.destroy()
        capture.sink.destroy()
        input.destroy()
      }
    }
  }
}

async function exerciseSeededDuplexCopy (LibA, LibB, Part) {
  const options = {
    blockSize: 1 << 20,
    flushInterval: 0,
    packrOptions: {
      useRecords: true,
      structures: [['id']],
      maxSharedStructures: 1,
    },
  }
  let a
  let b
  const open = (Lib, getPeer) => {
    const stream = new Duplex({
      read () {},
      write (chunk, _encoding, callback) {
        getPeer().stream.push(chunk)
        callback()
      },
    })
    const errors = []
    stream.on('error', (err) => errors.push(err))
    const bfs = Lib.createBlockFrameStream(stream, options)
    return { stream, bfs, errors }
  }
  a = open(LibA, () => b)
  b = open(LibB, () => a)
  const send = async (from, to, value) => {
    await withTimeout(from.bfs.write(value), CANDIDATE_TIMEOUT, 'seeded duplex write')
    await withTimeout(from.bfs.flush(), CANDIDATE_TIMEOUT, 'seeded duplex flush')
    assert.deepStrictEqual(
      await withTimeout(to.bfs.read(), CANDIDATE_TIMEOUT, 'seeded duplex read'),
      value,
    )
  }
  try {
    await send(a, b, { id: 1 })
    await send(b, a, { id: new Part('reply') })
    const failure = new Error('seeded duplex getter')
    await assert.rejects(
      b.bfs.write({ get id () { throw failure } }),
      (err) => err === failure,
      'seeded duplex rejection',
    )
    await send(a, b, { id: new Part('after rejection') })
    await send(b, a, { id: 2 })
    assert.deepStrictEqual(a.errors, [], 'seeded duplex A errors')
    assert.deepStrictEqual(b.errors, [], 'seeded duplex B errors')
  } finally {
    a.bfs.destroy()
    b.bfs.destroy()
    a.stream.destroy()
    b.stream.destroy()
  }
}

async function runDuplicateCopyExtension (def, ctx) {
  const { New, report } = ctx
  let isolated = null
  try {
    class LazyPart { constructor (text) { this.text = text } }
    assert.equal(hasMsgpackrLoaded(), false, 'msgpackr loaded before registering')
    New.addExtension({
      Class: LazyPart,
      type: 55,
      write: (value) => value.text,
      read: (text) => new LazyPart(text),
    })
    assert.equal(hasMsgpackrLoaded(), false, 'addExtension loaded msgpackr')
    const CopyB = loadAnotherCandidateCopy()
    assert.notEqual(CopyB, New, 'second copy returned the same constructor')
    assert.equal(hasMsgpackrLoaded(), false, 'loading a copy loaded msgpackr')
    await exerciseCopyExtension(New, CopyB, LazyPart, ['core'])
    assert.equal(hasMsgpackrLoaded(), false, 'core paths loaded msgpackr')

    class LoadedPart { constructor (text) { this.text = text } }
    const seed = new CopyB({ options: { useRecords: true } })
    try {
      const frame = seed.serialize({ seed: 1 })
      assert.ok(!(frame instanceof Error), frame && frame.message)
    } finally {
      seed.destroy()
    }
    assert.equal(hasMsgpackrLoaded(), true, 'msgpackr was not loaded')
    New.addExtension({
      Class: LoadedPart,
      type: 56,
      write: (value) => value.text,
      read: (text) => new LoadedPart(text),
    })
    const writerB = new CopyB({ options: { useRecords: true } })
    const readerB = new CopyB({ options: { useRecords: true } })
    try {
      const value = { id: 1, part: new LoadedPart('late') }
      assert.deepStrictEqual(readerB.deserialize(writerB.serialize(value)), value)
    } finally {
      writerB.destroy()
      readerB.destroy()
    }
    await exerciseCopyExtension(New, CopyB, LoadedPart)
    await exerciseCopyExtension(New, CopyB, LazyPart, ['records'])

    class SeparatePart { constructor (text) { this.text = text } }
    isolated = createIsolatedCandidateCopy()
    const Isolated = isolated.load()
    assert.notEqual(Isolated, New, 'isolated copy returned the same constructor')
    assert.notEqual(Isolated, CopyB, 'isolated copy returned the other copy')
    const seedIsolated = new Isolated({ options: { useRecords: true } })
    try {
      const frame = seedIsolated.serialize({ seed: 2 })
      assert.ok(!(frame instanceof Error), frame && frame.message)
    } finally {
      seedIsolated.destroy()
    }
    New.addExtension({
      Class: SeparatePart,
      type: 57,
      write: (value) => value.text,
      read: (text) => new SeparatePart(text),
    })
    await exerciseCopyExtension(New, Isolated, SeparatePart)
    await exerciseSeededDuplexCopy(New, Isolated, SeparatePart)
    report.check(`${def.id} both copies`, true, '')
  } catch (err) {
    report.fail(def.id, `${err && err.name ? err.name : 'Error'}: ${err && err.message ? err.message : String(err)}`)
  } finally {
    if (isolated) isolated.cleanup()
  }
}

function makeTimingExtension () {
  return {
    Class: PackExt,
    type: 35,
    pack (value) {
      return Buffer.from(value.payload)
    },
    unpack (data) {
      return new PackExt(Buffer.from(data))
    },
  }
}

let PackExt = null

function registerPackExtension (Lib) {
  if (typeof Lib.addExtension !== 'function') throw new Error('addExtension is unavailable')
  Lib.addExtension(makeTimingExtension())
}

function assertPackExt (got, expected, context) {
  if (got instanceof Error && !(got instanceof PackExt)) {
    throw new Error(`${context}: ${got.name}: ${got.message}`)
  }
  if (!(got instanceof PackExt)) throw new Error(`${context}: expected PackExt, got ${valueText(got)}`)
  if (Object.getPrototypeOf(got) !== PackExt.prototype) throw new Error(`${context}: wrong PackExt prototype`)
  if (!Buffer.from(got.payload).equals(Buffer.from(expected.payload))) {
    throw new Error(`${context}: payload expected ${expected.payload.length} bytes, got ${got.payload.length}`)
  }
}

function makeTimingPair (Writer, Reader, context) {
  const writer = createBlockWriter(Writer, context)
  const reader = createBlockReader(Reader, context)
  return {
    context,
    writer: writer.writer,
    capture: writer.capture,
    reader: reader.reader,
    input: reader.input,
    errors: reader.errors,
    destroy () {
      writer.destroy()
      reader.destroy()
    },
  }
}

async function sendTimingBlockValue (pair, value, context) {
  await withTimeout(pair.writer.write(value), 5000, `${context} write`)
  await withTimeout(pair.writer.flush(), 5000, `${context} flush`)
  feed(pair.input, pair.capture.take())
  const got = await withTimeout(pair.reader.read(), 5000, `${context} read`)
  if (pair.errors.length > 0) throw new Error(`${context}: stream error ${pair.errors[0].message}`)
  const issue = compareValues(got, value)
  if (issue) throw new Error(`${context} value: ${issue}`)
  return got
}

async function sendTimingPackValues (pair, values, context) {
  for (let i = 0; i < values.length; i++) {
    await withTimeout(pair.writer.write(values[i]), 5000, `${context} write[${i}]`)
  }
  await withTimeout(pair.writer.flush(), 5000, `${context} flush`)
  feed(pair.input, pair.capture.take())
  for (let i = 0; i < values.length; i++) {
    const got = await withTimeout(pair.reader.read(), 5000, `${context} read[${i}]`)
    if (pair.errors.length > 0) throw new Error(`${context}: stream error ${pair.errors[0].message}`)
    try {
      assertPackExt(got, values[i], `${context} item=${i} size=${values[i].payload.length}`)
    } catch (err) {
      throw new Error(`${context} item=${i} size=${values[i].payload.length}: ${err.message}`)
    }
  }
}

async function runTiming (def, ctx) {
  const { Old, Candidate, report } = ctx
  const caseName = def.timingCase
  const values = PACK_EXT_SIZES.map((size, index) =>
    new PackExt(Buffer.from(Array.from({ length: size }, (_, j) => (j + index * 17) & 0xff))))
  if (caseName === 'before-stream') {
    registerPackExtension(Old)
    registerPackExtension(Candidate)
  }
  const directions = [
    ['old->new', Old, Candidate],
    ['new->old', Candidate, Old],
  ]
  const pairs = directions.map(([label, Writer, Reader]) => {
    try {
      return makeTimingPair(Writer, Reader, `${caseName} direction=${label}`)
    } catch (err) {
      report.fail(`${caseName} direction=${label} create`, `${err.name}: ${err.message}`)
      return null
    }
  })
  try {
    if (caseName === 'after-stream') {
      try {
        registerPackExtension(Old)
        registerPackExtension(Candidate)
      } catch (err) {
        report.fail(`${caseName} register`, `${err.name}: ${err.message}`)
      }
    }
    if (caseName === 'after-messages') {
      const before = { shapeKey: 'before', id: 1, nested: { flag: true } }
      for (const pair of pairs) {
        if (!pair) continue
        try {
          await sendTimingBlockValue(pair, before, `${pair.context} before-registration`)
          report.count()
        } catch (err) {
          report.fail(`${pair.context} before-registration`, err.message)
        }
      }
      try {
        registerPackExtension(Old)
        registerPackExtension(Candidate)
      } catch (err) {
        report.fail(`${caseName} register`, `${err.name}: ${err.message}`)
      }
    }
    for (const pair of pairs) {
      if (!pair) continue
      try {
        await sendTimingPackValues(pair, values, `${pair.context} block`)
        if (caseName === 'after-messages') {
          const after = { shapeKey: 'before', id: 2, nested: { flag: false } }
          await sendTimingBlockValue(pair, after, `${pair.context} after-registration`)
        }
        const endIssue = await expectStreamEnd(pair.reader, pair.input, () => pair.errors[0], `${pair.context} eof`)
        if (endIssue) throw new Error(endIssue)
        report.count()
      } catch (err) {
        report.fail(`${pair.context}`, err.message)
      }
    }
  } finally {
    for (const pair of pairs) if (pair) pair.destroy()
  }
  for (const [label, Writer, Reader] of directions) {
    let serializer, reader
    try {
      serializer = new Writer({ options: { copyBuffers: true } })
      reader = new Reader({ options: { copyBuffers: true } })
      for (let i = 0; i < values.length; i++) {
        const frame = serializer.serialize(values[i])
        if (frame instanceof Error) throw frame
        const got = reader.deserialize(frame)
        assertPackExt(got, values[i], `${caseName} ordinary direction=${label} item=${i} size=${values[i].payload.length}`)
        report.count()
      }
    } catch (err) {
      report.fail(`${caseName} ordinary direction=${label}`, `${err.name}: ${err.message}`)
    } finally {
      try { serializer && serializer.destroy && serializer.destroy() } catch {}
      try { reader && reader.destroy && reader.destroy() } catch {}
    }
  }
}

async function runPackThrows (def, ctx) {
  const { Old, Candidate, ExtValue, report } = ctx
  let thrown = null
  const extension = {
    Class: ExtValue,
    type: EXT_TYPE,
    pack () {
      thrown = new Error('user pack error')
      throw thrown
    },
    unpack () {
      return new ExtValue({ unexpected: true })
    },
  }
  Old.addExtension(extension)
  Candidate.addExtension(extension)
  for (const [dirLabel, WLib, RLib] of directionsFor(Old, Candidate)) {
    const context = `${def.id} direction=${dirLabel}`
    const writer = createBlockWriter(WLib, context)
    const reader = createBlockReader(RLib, context)
    try {
      const rejectedMessages = [
        { id: 1, field: new ExtValue({ x: 7 }) },
        { id: 2, list: [new ExtValue({ x: 8 }), 'tail'] },
      ]
      for (let i = 0; i < rejectedMessages.length; i++) {
        let rejected = null
        try {
          await withTimeout(writer.writer.write(rejectedMessages[i]), 5000, `${context} write[${i}]`)
        } catch (err) {
          rejected = err
        }
        report.check(`${context} write[${i}] rejects`, rejected === thrown && rejected instanceof Error && rejected.message === 'user pack error',
          rejected ? `got ${rejected.name}: ${rejected.message}${rejected === thrown ? '' : ' (not the thrown error)'}` : 'write resolved without error')
      }
      const marker = { id: 3, after: true }
      await withTimeout(writer.writer.write(marker), 5000, `${context} marker write`)
      await withTimeout(writer.writer.flush(), 5000, `${context} marker flush`)
      feed(reader.input, writer.capture.take())
      const got = await withTimeout(reader.reader.read(), 5000, `${context} marker read`)
      const markerIssue = compareValues(got, marker)
      report.check(`${context} next message`, !markerIssue, markerIssue || `got ${valueText(got)}`)
      const endIssue = await expectStreamEnd(reader.reader, reader.input, () => reader.errors[0], `${context} eof`)
      report.check(`${context} eof`, !endIssue, endIssue || '')
    } catch (err) {
      report.fail(context, `${err.name}: ${err.message}`)
    } finally {
      writer.destroy()
      reader.destroy()
    }
  }
}

async function runUnpackThrows (def, ctx) {
  const { Old, Candidate, ExtValue, report } = ctx
  const extension = {
    Class: ExtValue,
    type: EXT_TYPE,
    pack (value) {
      return Buffer.from([value.x])
    },
    unpack () {
      throw new Error('user unpack error')
    },
  }
  Old.addExtension(extension)
  Candidate.addExtension(extension)
  for (const [dirLabel, WLib, RLib] of directionsFor(Old, Candidate)) {
    const context = `${def.id} direction=${dirLabel}`
    const writer = createBlockWriter(WLib, context)
    const reader = createBlockReader(RLib, context)
    try {
      await withTimeout(writer.writer.write({ id: 1, field: new ExtValue({ x: 7 }) }), 5000, `${context} bad write[0]`)
      await withTimeout(writer.writer.write({ id: 2, list: [new ExtValue({ x: 8 }), 'tail'] }), 5000, `${context} bad write[1]`)
      await withTimeout(writer.writer.flush(), 5000, `${context} bad flush`)
      const badChunks = writer.capture.take()
      const marker = { id: 3, after: true }
      await withTimeout(writer.writer.write(marker), 5000, `${context} good write`)
      await withTimeout(writer.writer.flush(), 5000, `${context} good flush`)
      const goodChunks = writer.capture.take()
      feed(reader.input, badChunks)
      await new Promise((resolve) => setImmediate(resolve))
      const errorCount = reader.errors.length
      const firstError = reader.errors[0]
      report.check(`${context} one error`, errorCount === 1 && firstError instanceof Error && firstError.message === 'user unpack error',
        `expected one user unpack error, got ${errorCount}: ${firstError ? `${firstError.name}: ${firstError.message}` : 'none'}`)
      feed(reader.input, goodChunks)
      const got = await withTimeout(reader.reader.read(), 5000, `${context} good read`)
      const markerIssue = compareValues(got, marker)
      report.check(`${context} later block`, !markerIssue, markerIssue || `got ${valueText(got)}`)
      report.check(`${context} still one error`, reader.errors.length === 1, `got ${reader.errors.length} errors`)
      const endIssue = await expectStreamEnd(reader.reader, reader.input,
        () => reader.errors.find((err) => err.message !== 'user unpack error'), `${context} eof`)
      report.check(`${context} eof`, !endIssue, endIssue || '')
    } catch (err) {
      report.fail(context, `${err.name}: ${err.message}`)
    } finally {
      writer.destroy()
      reader.destroy()
    }
  }
}

function makeWriteSurfaceExtension (ExtValue) {
  return {
    write (value) {
      return Buffer.from(this.pack({ x: value.x }))
    },
    read (data) {
      return new ExtValue({
        len: data.length,
        hex: Buffer.from(data).toString('hex'),
        isBuffer: Buffer.isBuffer(data),
      })
    },
  }
}

function checkWriteDecoded (got) {
  if (got.len <= 0) return 'expected non-empty this.pack payload'
  if (!got.isBuffer) return 'expected Buffer payload'
  if (got.hex.length !== got.len * 2) return 'invalid payload hex'
  return null
}

async function runSerializeDirection (def, ctx, WLib, RLib, context) {
  const { ExtValue, active } = ctx
  const writer = new WLib({ options: { copyBuffers: true } })
  const reader = new RLib({ options: { copyBuffers: true } })
  const results = []
  active.writer = WLib
  active.reader = RLib
  try {
    const messages = makeMessages(def, ExtValue, 0, {})
    for (let i = 0; i < messages.length; i++) {
      const frame = writer.serialize(messages[i])
      if (frame instanceof Error) throw frame
      const got = reader.deserialize(frame)
      if (got instanceof Error) throw got
      results.push(got)
    }
    return { results, error: null }
  } catch (err) {
    return { results, error: `${err.name}: ${err.message}` }
  } finally {
    try { writer.destroy && writer.destroy() } catch {}
    try { reader.destroy && reader.destroy() } catch {}
  }
}

async function runFrameDirection (def, ctx, WLib, RLib, context) {
  const { ExtValue, active } = ctx
  const writer = new WLib({ options: { copyBuffers: true } })
  const reader = new RLib({ options: { copyBuffers: true } })
  const capture = createCapture()
  const input = new PassThrough({ highWaterMark: 4 << 20 })
  const errors = []
  input.on('error', (err) => errors.push(err))
  let writerStream = null
  let readerStream = null
  active.writer = WLib
  active.reader = RLib
  const results = []
  try {
    writerStream = WLib.createFrameStream(writer, capture.sink)
    readerStream = RLib.createFrameStream(reader, input)
    const messages = makeMessages(def, ExtValue, 0, {})
    for (let i = 0; i < messages.length; i++) {
      await withTimeout(writerStream.write(messages[i]), 5000, `${context} write[${i}]`)
    }
    feed(input, capture.take())
    for (let i = 0; i < messages.length; i++) {
      results.push(await withTimeout(readerStream.read(), 5000, `${context} read[${i}]`))
    }
    const endIssue = await expectStreamEnd(readerStream, input, () => errors[0], `${context} eof`)
    if (endIssue) throw new Error(endIssue)
    return { results, error: null }
  } catch (err) {
    return { results, error: `${err.name}: ${err.message}` }
  } finally {
    try { writerStream && writerStream.destroy && writerStream.destroy() } catch {}
    try { capture.sink.destroy() } catch {}
    try { writer.destroy && writer.destroy() } catch {}
    try { readerStream && readerStream.destroy && readerStream.destroy() } catch {}
    try { input.destroy() } catch {}
    try { reader.destroy && reader.destroy() } catch {}
  }
}

async function runWriteSurfaces (def, ctx) {
  const { Old, Candidate, ExtValue, report } = ctx
  const extension = { Class: ExtValue, type: EXT_TYPE, ...def.makeExtension(ExtValue, ctx.active) }
  Old.addExtension(extension)
  Candidate.addExtension(extension)
  const surfaces = [
    ['serialize', (ctxForRun, WLib, RLib, context) => runSerializeDirection(def, ctxForRun, WLib, RLib, context)],
    ['frame', (ctxForRun, WLib, RLib, context) => runFrameDirection(def, ctxForRun, WLib, RLib, context)],
    ['block', (ctxForRun, WLib, RLib, context) => runBlockDirection(def, ctxForRun, WLib, RLib, context)],
  ]
  for (const [surfaceName, runSurface] of surfaces) {
    await compareDirections(def, ctx, surfaceName, (WLib, RLib, context) => runSurface(ctx, WLib, RLib, context))
  }
}

function checkNoMsgpackr (report, label, detail) {
  const loaded = hasMsgpackrLoaded()
  report.check(`${label} no msgpackr`, !loaded, `${detail} loaded msgpackr${loaded ? ' into require.cache' : ''}`)
}

async function runNewWriteNoPackNoMsgpackr (def, ctx) {
  const { New, ExtValue, report } = ctx
  const extension = {
    Class: ExtValue,
    type: EXT_TYPE,
    write (value) {
      return { x: value.x }
    },
    read (value) {
      return new ExtValue({ x: value && value.x })
    },
  }
  New.addExtension(extension)
  checkNoMsgpackr(report, def.id, 'after loading and registering extension')
  let serializer = null
  try {
    serializer = new New({ options: { copyBuffers: true } })
    const frame = serializer.serialize(new ExtValue({ x: 7 }))
    if (frame instanceof Error) throw frame
    const got = serializer.deserialize(frame)
    if (got instanceof Error) throw got
    const issue = compareValues(got, new ExtValue({ x: 7 }))
    report.check(`${def.id} serialize roundtrip`, !issue && got instanceof ExtValue && Object.getPrototypeOf(got) === ExtValue.prototype,
      issue || `got ${valueText(got)}`)
  } catch (err) {
    report.fail(`${def.id} serialize`, `${err.name}: ${err.message}`)
  } finally {
    try { serializer && serializer.destroy && serializer.destroy() } catch {}
  }
  checkNoMsgpackr(report, def.id, 'after ordinary serialize/deserialize')
  const writer = createBlockWriter(New, def.id)
  const reader = createBlockReader(New, def.id)
  try {
    const value = { id: 1, field: new ExtValue({ x: 7 }) }
    const tail = { id: 2, after: true }
    await withTimeout(writer.writer.write(value), 5000, `${def.id} block write[0]`)
    await withTimeout(writer.writer.write(tail), 5000, `${def.id} block write[1]`)
    await withTimeout(writer.writer.flush(), 5000, `${def.id} block flush`)
    feed(reader.input, writer.capture.take())
    const gotValue = await withTimeout(reader.reader.read(), 5000, `${def.id} block read[0]`)
    const gotTail = await withTimeout(reader.reader.read(), 5000, `${def.id} block read[1]`)
    const firstIssue = compareValues(gotValue, value)
    const secondIssue = compareValues(gotTail, tail)
    report.check(`${def.id} block field`, !firstIssue && gotValue && gotValue.field instanceof ExtValue &&
      Object.getPrototypeOf(gotValue.field) === ExtValue.prototype, firstIssue || `got ${valueText(gotValue)}`)
    report.check(`${def.id} block next message`, !secondIssue, secondIssue || `got ${valueText(gotTail)}`)
    const endIssue = await expectStreamEnd(reader.reader, reader.input, () => reader.errors[0], `${def.id} eof`)
    report.check(`${def.id} block eof`, !endIssue, endIssue || '')
  } catch (err) {
    report.fail(`${def.id} block`, `${err.name}: ${err.message}`)
  } finally {
    writer.destroy()
    reader.destroy()
  }
  checkNoMsgpackr(report, def.id, 'after BlockFrameStream')
}

async function runNewPackUndefined (def, ctx) {
  const { New, ExtValue, report } = ctx
  const extension = {
    Class: ExtValue,
    type: EXT_TYPE,
    pack () {
      return undefined
    },
    unpack () {
      return new ExtValue({ unexpected: true })
    },
  }
  New.addExtension(extension)
  const writer = createBlockWriter(New, def.id)
  try {
    let rejected = null
    let timedOut = null
    try {
      const attempt = await withTimeout(
        Promise.resolve().then(() => writer.writer.write(new ExtValue({ x: 7 }))).then(() => ({ error: null }), (error) => ({ error })),
        CANDIDATE_TIMEOUT, `${def.id} write`)
      rejected = attempt.error
    } catch (err) {
      timedOut = err
    }
    if (timedOut) {
      report.fail(`${def.id} write`, `timed out: ${timedOut.message}`)
      return
    }
    if (!rejected) {
      try {
        const attempt = await withTimeout(
          Promise.resolve().then(() => writer.writer.flush()).then(() => ({ error: null }), (error) => ({ error })),
          CANDIDATE_TIMEOUT, `${def.id} flush`)
        rejected = attempt.error
      } catch (err) {
        report.fail(`${def.id} flush`, `timed out: ${err.message}`)
        return
      }
    }
    report.check(`${def.id} rejects`, rejected instanceof Error, rejected ? `got ${rejected.name}: ${rejected.message}` : 'pack undefined was accepted')
    if (rejected instanceof Error) {
      const clear = /(pack|extension)/i.test(rejected.message) &&
        !/(Cannot read properties|Maximum call stack|RuntimeError|unreachable|out of bounds|is not a function)/i.test(rejected.message)
      report.check(`${def.id} clear error`, clear, `unclear error: ${rejected.name}: ${rejected.message}`)
    }
  } catch (err) {
    report.fail(def.id, `${err.name}: ${err.message}`)
  } finally {
    writer.destroy()
  }
}

async function runNewUnpackReadAt (def, ctx) {
  const { New, ExtValue, report } = ctx
  const extension = {
    Class: ExtValue,
    type: EXT_TYPE,
    pack (value) {
      return Buffer.from([value.x])
    },
    unpack (_data, readAt) {
      const value = readAt(0)
      return new ExtValue({ x: value })
    },
  }
  New.addExtension(extension)
  const writer = createBlockWriter(New, def.id)
  const reader = createBlockReader(New, def.id)
  try {
    await withTimeout(writer.writer.write(new ExtValue({ x: 7 })), CANDIDATE_TIMEOUT, `${def.id} bad write`)
    await withTimeout(writer.writer.flush(), CANDIDATE_TIMEOUT, `${def.id} bad flush`)
    const badChunks = writer.capture.take()
    const marker = { id: 3, after: true }
    await withTimeout(writer.writer.write(marker), CANDIDATE_TIMEOUT, `${def.id} good write`)
    await withTimeout(writer.writer.flush(), CANDIDATE_TIMEOUT, `${def.id} good flush`)
    const goodChunks = writer.capture.take()
    feed(reader.input, badChunks)
    await new Promise((resolve) => setImmediate(resolve))
    const firstError = reader.errors[0]
    report.check(`${def.id} one error`, reader.errors.length === 1 && firstError instanceof Error,
      `expected one error, got ${reader.errors.length}${firstError ? ` (${firstError.name}: ${firstError.message})` : ''}`)
    if (firstError instanceof Error) {
      const clear = /(readAt|second argument|unsupported|not supported|not available)/i.test(firstError.message) &&
        !/(is not a function|Maximum call stack|RuntimeError|unreachable|out of bounds)/i.test(firstError.message)
      report.check(`${def.id} clear error`, clear, `unclear error: ${firstError.name}: ${firstError.message}`)
    }
    feed(reader.input, goodChunks)
    const got = await withTimeout(reader.reader.read(), CANDIDATE_TIMEOUT, `${def.id} later read`)
    const markerIssue = compareValues(got, marker)
    report.check(`${def.id} later block`, !markerIssue, markerIssue || `got ${valueText(got)}`)
    report.check(`${def.id} still one error`, reader.errors.length === 1, `got ${reader.errors.length} errors`)
    const endIssue = await expectStreamEnd(reader.reader, reader.input,
      () => reader.errors.find((err) => !/(readAt|second argument|position|unsupported|not supported|not available|not a function)/i.test(err.message)),
      `${def.id} eof`)
    report.check(`${def.id} eof`, !endIssue, endIssue || '')
  } catch (err) {
    report.fail(def.id, `${err.name}: ${err.message}`)
  } finally {
    writer.destroy()
    reader.destroy()
  }
}

const DEFINITIONS = [
  ...defineBlockDefinitions(),
  { id: 'pack-throws', kind: 'pack-throws' },
  { id: 'unpack-throws', kind: 'unpack-throws' },
  { id: 'write-thispack', kind: 'write-surfaces', cases: [{}], makeExtension: makeWriteSurfaceExtension, checkDecoded: checkWriteDecoded },
  { id: 'before-stream', kind: 'timing', timingCase: 'before-stream' },
  { id: 'after-stream', kind: 'timing', timingCase: 'after-stream' },
  { id: 'after-messages', kind: 'timing', timingCase: 'after-messages' },
  { id: 'new-pack-undefined', kind: 'new-pack-undefined', candidateOnly: true },
  { id: 'new-unpack-readat', kind: 'new-unpack-readat', candidateOnly: true },
  { id: 'new-write-no-pack-no-msgpackr', kind: 'new-write-no-pack-no-msgpackr', candidateOnly: true },
  { id: 'duplicate-copy-extension', kind: 'duplicate-copy', candidateOnly: true },
  { id: 'date-extension', kind: 'date-extension' },
]

async function runDateExtension (def, ctx) {
  const { Old, Candidate, report } = ctx
  const register = (Lib) => Lib.addExtension({
    Class: Date,
    type: 40,
    write: (d) => d.toISOString(),
    read: (s) => ({ isoDate: s }),
  })
  register(Old)
  register(Candidate)
  const fixtures = [
    {
      name: 'single',
      value: { d: new Date(0) },
      expected: { d: { isoDate: '1970-01-01T00:00:00.000Z' } },
    },
    {
      name: 'containers',
      value: {
        list: [new Date(0), new Date(1000)],
        mixed: [1, new Date(0), new Date(5)],
        set: new Set([new Date(0)]),
      },
      expected: {
        list: [{ isoDate: '1970-01-01T00:00:00.000Z' }, { isoDate: '1970-01-01T00:00:01.000Z' }],
        mixed: [1, { isoDate: '1970-01-01T00:00:00.000Z' }, { isoDate: '1970-01-01T00:00:00.005Z' }],
        set: new Set([{ isoDate: '1970-01-01T00:00:00.000Z' }]),
      },
    },
  ]
  for (const fixture of fixtures) {
    const frames = {}
    for (const [label, Lib] of [['old', Old], ['candidate', Candidate]]) {
      const writer = new Lib()
      try {
        const frame = writer.serialize(fixture.value)
        report.check(`${def.id} ${fixture.name} ${label}-write`,
          frame instanceof Uint8Array && !(frame instanceof Error),
          `got ${valueText(frame)}`)
        if (frame instanceof Uint8Array) frames[label] = Buffer.from(frame)
      } catch (err) {
        report.fail(`${def.id} ${fixture.name} ${label}-write`, `${err.name}: ${err.message}`)
      } finally {
        try { writer.destroy() } catch {}
      }
    }
    for (const [frameLabel, frame] of Object.entries(frames)) {
      for (const [readerLabel, Lib] of [['old', Old], ['candidate', Candidate]]) {
        const reader = new Lib()
        try {
          const got = reader.deserialize(frame)
          const issue = compareValues(got, fixture.expected)
          report.check(`${def.id} ${fixture.name} ${frameLabel}->${readerLabel}`, !issue, issue || '')
        } catch (err) {
          report.fail(`${def.id} ${fixture.name} ${frameLabel}->${readerLabel}`, `${err.name}: ${err.message}`)
        } finally {
          try { reader.destroy() } catch {}
        }
      }
    }
  }
}

async function childMain (definitionId) {
  const def = DEFINITIONS.find((entry) => entry.id === definitionId)
  if (!def) throw new Error(`unknown extension definition: ${definitionId}`)
  let Old = null
  let Candidate
  if (def.candidateOnly) {
    Candidate = require(CANDIDATE_PATH)
  } else {
    if (!process.env.JSERIAL_OLD) throw new Error('JSERIAL_OLD required for extension child')
    Old = require(path.resolve(process.env.JSERIAL_OLD))
    Candidate = require(CANDIDATE_PATH)
  }
  PackExt = class PackExt {
    constructor (payload) {
      this.payload = Buffer.from(payload)
    }
  }
  const ExtValue = makeExtValueClass()
  const report = createReporter()
  const active = { writer: null, reader: null }
  const ctx = { Old, Candidate, New: Candidate, ExtValue, active, report }
  try {
    if (def.kind === 'block') {
      await runBlockDefinition(def, ctx)
    } else if (def.kind === 'timing') {
      await runTiming(def, ctx)
    } else if (def.kind === 'pack-throws') {
      await runPackThrows(def, ctx)
    } else if (def.kind === 'unpack-throws') {
      await runUnpackThrows(def, ctx)
    } else if (def.kind === 'write-surfaces') {
      await runWriteSurfaces(def, ctx)
    } else if (def.kind === 'new-pack-undefined') {
      await runNewPackUndefined(def, ctx)
    } else if (def.kind === 'new-unpack-readat') {
      await runNewUnpackReadAt(def, ctx)
    } else if (def.kind === 'new-write-no-pack-no-msgpackr') {
      await runNewWriteNoPackNoMsgpackr(def, ctx)
    } else if (def.kind === 'duplicate-copy') {
      await runDuplicateCopyExtension(def, ctx)
    } else if (def.kind === 'date-extension') {
      await runDateExtension(def, ctx)
    } else {
      throw new Error(`unknown definition kind: ${def.kind}`)
    }
  } catch (err) {
    report.fail(definitionId, `${err && err.name ? err.name : 'Error'}: ${err && err.message ? err.message : String(err)}`)
  }
  if (report.failures.length > 0) {
    for (const failure of report.failures) console.error(`FAIL ${definitionId} :: ${failure}`)
    console.error(`FAILURES ${report.checks} checks=${report.checks}`)
    process.exitCode = 1
  } else {
    console.log(`PASS ${definitionId} checks=${report.checks}`)
  }
}

function main () {
  if (!process.env.JSERIAL_OLD) {
    console.error('FAIL JSERIAL_OLD must point to the 0.2.8 lib/jserial.js')
    process.exitCode = 1
    return
  }
  try {
    require(path.resolve(process.env.JSERIAL_OLD))
  } catch (err) {
    console.error(`FAIL cannot load JSERIAL_OLD: ${err && err.message}`)
    process.exitCode = 1
    return
  }
  let checks = 0
  const failures = []
  for (const def of DEFINITIONS) {
    const result = spawnSync(process.execPath, [__filename, '--definition', def.id], {
      encoding: 'utf8',
      env: { ...process.env, JSERIAL_OLD: process.env.JSERIAL_OLD || '' },
      timeout: def.kind === 'block' || def.kind === 'write-surfaces' || def.kind === 'timing' ? 120000 : 30000,
    })
    const stdout = result.stdout || ''
    const stderr = result.stderr || ''
    const checkMatch = /checks=(\d+)/.exec(`${stdout}\n${stderr}`)
    if (checkMatch) checks += Number(checkMatch[1])
    if (result.status !== 0) {
      const lines = `${stderr}\n${stdout}`.trim().split('\n').map((line) => line.trim()).filter(Boolean)
      const failureLines = lines.filter((line) => line.startsWith('FAIL '))
      if (failureLines.length > 0) {
        failures.push(...failureLines)
      } else {
        failures.push(`FAIL ${def.id} :: ${lines.slice(-4).join(' | ') || `child exited ${result.status}${result.signal ? ` signal=${result.signal}` : ''}`}`)
      }
    }
  }
  if (failures.length > 0) {
    console.error(`FAIL core extensions (${failures.length} failure(s), ${checks} checks):`)
    for (const failure of failures) console.error(`- ${failure}`)
    process.exitCode = 1
  } else {
    console.log(`PASS core extensions (${checks} checks)`)
  }
}

if (require.main === module) {
  const mode = process.argv[2]
  const run = mode === '--definition'
    ? () => childMain(process.argv[3])
    : () => Promise.resolve().then(main)
  Promise.resolve().then(run).catch((err) => {
    console.error(err && err.stack ? err.stack : String(err))
    process.exit(1)
  })
}
