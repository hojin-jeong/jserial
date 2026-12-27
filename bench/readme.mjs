#!/usr/bin/env node
'use strict'

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'

const require = createRequire(import.meta.url)
const scriptPath = fileURLToPath(import.meta.url)
const scriptDir = dirname(scriptPath)
const candidateJserialPath = resolve(scriptDir, '../lib/jserial.js')
const candidateLz4Path = resolve(scriptDir, '../lib/lz4.js')
const { createDictionaryNamespace, cleanupDictionaryNamespace } = require(resolve(scriptDir, '../tests/dictionary-cleanup.js'))

const RECORD_COUNT = 2450
const STREAM_MESSAGE_COUNT = 1000
const PACKER_OPTIONS = {
    mapsAsObjects: true,
    variableMapSize: false,
    moreTypes: true,
    bundleStrings: false
}

// Speeds below 97% of 0.2.8 fail the check (time ratio above 1 / 0.97).
const MAX_TIME_RATIO = 1 / 0.97

const SYNC_BENCH = { targetBlockMs: 0.5, warmupRounds: 400, measureRounds: 1001 }
const STREAM_BENCH = { warmupRounds: 300, measureRounds: 1201 }
// Short block-stream operations are sensitive to per-process JIT layout when
// baseline and candidate are loaded as separate module copies, so they take the
// median of several isolated child runs.
const BLOCK_BENCH = { warmupRounds: 1000, measureRounds: 801 }
const BLOCK_TRIALS = 5
const TABLE_BENCH = { targetBlockMs: 20, warmupRounds: 2, measureRounds: 9 }
const TABLE_STREAM_BENCH = { warmupRounds: 20, measureRounds: 61 }
// Kept-open stream cases warm their streams adaptively before the measured
// rounds, so measure() runs only the recorded rounds for them. Each trial uses
// fresh streams in an isolated child process so per-process JIT layout noise
// does not bias the baseline/candidate ratio.
const KEPT_TRIALS = 3
const KEPT_BENCH = { warmupRounds: 0, measureRounds: 501 }
const KEPT_WARMUP = {
    windowRounds: 100,
    minRounds: 200,
    maxRounds: 1200,
    tolerance: 0.05,
    stableWindows: 2
}

const ROLES_EN = ['admin', 'editor', 'viewer']
const CITIES_EN = ['Seoul', 'Busan', 'Daegu', 'Incheon']
const ROLES_KO = ['관리자', '편집자', '뷰어']
const CITIES_KO = ['서울', '부산', '대구', '인천']

let sink

function makeRecord(i, korean) {
    return {
        id: i,
        name: korean ? `사용자 ${i}` : `User ${i}`,
        email: `user${i}@example.com`,
        active: i % 2 === 0,
        role: korean ? ROLES_KO[i % 3] : ROLES_EN[i % 3],
        tags: korean ? ['알파', '베타'] : ['alpha', 'beta'],
        address: {
            city: korean ? CITIES_KO[i % 4] : CITIES_EN[i % 4],
            zip: 10000 + i
        },
        createdAt: 1790000000000 + i * 1000
    }
}

function buildData() {
    const en = new Array(RECORD_COUNT)
    const ko = new Array(RECORD_COUNT)
    for (let i = 0; i < RECORD_COUNT; i++) {
        en[i] = makeRecord(i, false)
        ko[i] = makeRecord(i, true)
    }
    return { en, ko, small: en[0] }
}

function median(samples) {
    const sorted = [...samples].sort((a, b) => a - b)
    return sorted[sorted.length >> 1]
}

function formatBytes(bytes) {
    return String(bytes).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function assertReadableFile(filePath, label) {
    try {
        if (!statSync(filePath).isFile()) throw new Error('not a file')
        accessSync(filePath, fsConstants.R_OK)
    } catch (err) {
        throw new Error(`${label} is not readable: ${filePath} (${err.code || err.message})`)
    }
}

function resolveBaseline(baselineArg) {
    if (!baselineArg) {
        throw new Error('--baseline <path to 0.2.8 lib/jserial.js> is required with --check')
    }
    const baselinePath = resolve(baselineArg)
    assertReadableFile(baselinePath, 'Baseline jserial.js')
    return baselinePath
}

function parseNative(value) {
    if (value === 'on') return true
    if (value === 'off') return false
    throw new Error(`--native must be "on" or "off" (received ${value === undefined ? 'nothing' : JSON.stringify(value)})`)
}

function parseCaseList(value) {
    const ids = value.split(',').map((id) => id.trim()).filter(Boolean)
    if (ids.length === 0) {
        throw new Error(`--cases must name at least one case. Valid cases: ${CASE_IDS.join(', ')}`)
    }
    const unknown = ids.find((id) => !CASE_IDS.includes(id))
    if (unknown) throw new Error(`Unknown case "${unknown}". Valid cases: ${CASE_IDS.join(', ')}`)
    const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
    if (duplicate) throw new Error(`Duplicate case "${duplicate}" in --cases`)
    return ids
}

function usage() {
    return [
        'Usage:',
        '  node bench/readme.mjs',
        '  node bench/readme.mjs --check --baseline <path to 0.2.8 lib/jserial.js> [--cases id1,id2,...]',
        '',
        '--cases restricts --check to the named cases (both native modes still run).',
        'Case ids:',
        `  ${CASE_IDS.join(', ')}`
    ].join('\n')
}

function parseArgs(argv) {
    const opts = {
        check: false, baseline: null, cases: null, help: false,
        child: null, native: null, caseId: null
    }
    const valueOptions = {
        '--baseline': 'baseline',
        '--cases': 'cases',
        '--case': 'caseId',
        '--native': 'native'
    }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--check') opts.check = true
        else if (arg === '--help' || arg === '-h') opts.help = true
        else if (arg.startsWith('--child-')) opts.child = arg.slice('--child-'.length)
        else {
            const eq = arg.indexOf('=')
            const name = eq === -1 ? arg : arg.slice(0, eq)
            if (!valueOptions[name]) throw new Error(`Unknown argument: ${arg}\n\n${usage()}`)
            const value = eq === -1 ? argv[++i] : arg.slice(eq + 1)
            if (value === undefined) throw new Error(`${name} requires a value`)
            opts[valueOptions[name]] = value
        }
    }
    return opts
}

// One timing helper for sync and async cases; child processes isolate each case,
// so the call inside the loop sees only that case's operations. Async operations
// return { run, done }, with setup before the clock starts and done after it stops.
function makeTimer(operation, async = false) {
    if (!async) {
        return function timeSync(iters) {
            const start = performance.now()
            for (let i = 0; i < iters; i++) sink = operation()
            return (performance.now() - start) / iters
        }
    }
    return async function timeAsync() {
        const { run, done } = operation()
        const start = performance.now()
        await run()
        const ms = performance.now() - start
        if (done) done()
        return ms
    }
}

// Measures one timer (table rows) or a baseline/candidate pair (check), alternating
// order every round and taking medians. The pair ratio is the median of per-round
// paired ratios, which cancels slow drift on a shared machine.
async function measure({ base, cand = null, async = false, targetBlockMs, warmupRounds, measureRounds }) {
    let iters = 1
    if (!async) {
        if (cand) {
            base(2)
            cand(2)
        }
        const first = Math.max(base(1), cand ? cand(1) : 0)
        if (first >= 50) {
            iters = 1
            warmupRounds = 1
            measureRounds = 3
        } else {
            const warmIters = first < 0.1 ? 1000 : first < 5 ? 20 : 2
            base(warmIters)
            if (cand) cand(warmIters)
            const perCall = Math.max(base(20), cand ? cand(20) : 0, 1e-6)
            iters = Math.max(1, Math.min(100000, Math.floor(targetBlockMs / perCall)))
        }
    }
    const call = async (timer) => async ? await timer() : timer(iters)
    const baseSamples = []
    const candSamples = []
    const pairRatios = []
    const totalRounds = warmupRounds + measureRounds
    for (let r = 0; r < totalRounds; r++) {
        const record = r >= warmupRounds
        if (!cand) {
            const b = await call(base)
            if (record) baseSamples.push(b)
            continue
        }
        let b
        let c
        if (r % 2 === 1) {
            c = await call(cand)
            b = await call(base)
        } else {
            b = await call(base)
            c = await call(cand)
        }
        if (record) {
            baseSamples.push(b)
            candSamples.push(c)
            pairRatios.push(c / b)
        }
    }
    if (!cand) return { ms: median(baseSamples) }
    return {
        baseMs: median(baseSamples),
        candMs: median(candSamples),
        ratio: median(pairRatios)
    }
}

// In-memory stream: writes are acknowledged immediately without sockets or timers.
// Wire bytes are copied only for validation/preparation runs; timed runs just count them.
class MemoryStream extends EventEmitter {
    constructor(capture) {
        super()
        this.capture = capture
        this.chunks = []
        this.bytes = 0
    }

    write(chunk, callback) {
        this.bytes += chunk.length
        if (this.capture) this.chunks.push(Buffer.from(chunk))
        if (callback) callback()
        return true
    }
}

function openStream(JsonSerializer, kind, capture, serializer = kind === 'frame' ? new JsonSerializer() : null) {
    const stream = new MemoryStream(capture)
    const frame = kind === 'block'
        ? JsonSerializer.createBlockFrameStream(stream, { flushInterval: 0 })
        : JsonSerializer.createFrameStream(serializer, stream)
    return { stream, frame, serializer }
}

async function captureWire(JsonSerializer, kind, msgs, perBlock = false) {
    const { stream, frame, serializer } = openStream(JsonSerializer, kind, true)
    if (perBlock) {
        for (let i = 0; i < msgs.length; i++) {
            await frame.write(msgs[i])
            await frame.flush()
        }
    } else {
        await frame.writeV(msgs)
        if (kind === 'block') await frame.flush()
    }
    if (serializer) serializer.destroy()
    else frame.destroy()
    return { chunks: stream.chunks, bytes: stream.bytes }
}

async function readWire(JsonSerializer, kind, chunks, count) {
    const { stream, frame, serializer } = openStream(JsonSerializer, kind, false)
    const read = frame.readV(count)
    for (let i = 0; i < chunks.length; i++) stream.emit('data', chunks[i])
    stream.emit('end')
    const got = await read
    if (serializer) serializer.destroy()
    else frame.destroy()
    return got
}

function jserialPair(ctx, operation, value, makeSerializer) {
    const baseSerializer = makeSerializer ? makeSerializer(ctx.Base) : new ctx.Base()
    const candSerializer = makeSerializer ? makeSerializer(ctx.Cand) : new ctx.Cand()
    const baseFrame = Buffer.from(baseSerializer.serialize(value))
    const candFrame = Buffer.from(candSerializer.serialize(value))
    assert.deepStrictEqual(baseSerializer.deserialize(baseFrame), value)
    assert.deepStrictEqual(candSerializer.deserialize(candFrame), value)
    const makeOperation = (serializer) => operation === 'serialize'
        ? () => serializer.serialize(value)
        : () => serializer.deserialize(baseFrame)
    return {
        base: makeTimer(makeOperation(baseSerializer)),
        cand: makeTimer(makeOperation(candSerializer)),
        cleanup() {
            baseSerializer.destroy()
            candSerializer.destroy()
        }
    }
}

function allocateLz4(lz4, size) {
    const ptr = lz4.Alloc(size)
    if (!ptr) throw new Error(`LZ4 Alloc(${size}) failed`)
    return ptr
}

function allocLz4Bytes(lz4, bytes) {
    const ptr = allocateLz4(lz4, bytes.length)
    lz4.U8(ptr, bytes.length).set(bytes)
    return ptr
}

function decodeLz4ForCheck(lz4, compressed, rawLength) {
    const srcPtr = allocLz4Bytes(lz4, compressed)
    const dstPtr = allocateLz4(lz4, rawLength)
    try {
        const written = lz4.DecompressRawInto(srcPtr, compressed.length, dstPtr, rawLength)
        if (written !== rawLength) throw new Error(`LZ4 check length ${written}, expected ${rawLength}`)
        return Buffer.from(lz4.U8(dstPtr, rawLength))
    } finally {
        lz4.Free(srcPtr, compressed.length)
        lz4.Free(dstPtr, rawLength)
    }
}

function lz4Pair(ctx, raw, compress) {
    const rawLength = raw.length
    const dstCap = 20 + rawLength + Math.floor(rawLength / 10)
    let srcData = raw

    if (!compress) {
        const encoder = ctx.BaseLZ4.createInstance()
        const encSrc = allocLz4Bytes(encoder, raw)
        const encDst = allocateLz4(encoder, dstCap)
        const written = encoder.CompressRawInto(encSrc, rawLength, encDst, dstCap)
        if (!written || written > dstCap) throw new Error(`Baseline LZ4 compression failed (${written})`)
        srcData = Buffer.from(encoder.U8(encDst, written))
        encoder.Free(encSrc, rawLength)
        encoder.Free(encDst, dstCap)
    }

    const srcLength = srcData.length
    const dstLength = compress ? dstCap : rawLength
    const baseLz4 = ctx.BaseLZ4.createInstance()
    const candLz4 = ctx.CandLZ4.createInstance()
    const checkLz4 = compress ? ctx.BaseLZ4.createInstance() : null
    const baseSrc = allocLz4Bytes(baseLz4, srcData)
    const baseDst = allocateLz4(baseLz4, dstLength)
    const candSrc = allocLz4Bytes(candLz4, srcData)
    const candDst = allocateLz4(candLz4, dstLength)

    for (const [label, lz4, src, dst] of [
        ['Baseline', baseLz4, baseSrc, baseDst],
        ['Candidate', candLz4, candSrc, candDst]
    ]) {
        const written = compress
            ? lz4.CompressRawInto(src, srcLength, dst, dstCap)
            : lz4.DecompressRawInto(src, srcLength, dst, rawLength)
        const valid = compress ? written > 0 && written <= dstCap : written === rawLength
        if (!valid) throw new Error(`${label} LZ4 ${compress ? 'compression' : 'decompression'} failed (${written})`)
        const output = Buffer.from(lz4.U8(dst, written))
        const decoded = compress ? decodeLz4ForCheck(checkLz4, output, rawLength) : output
        assert.ok(decoded.equals(raw), `${label} LZ4 ${compress ? 'round-trip' : 'decompression'} mismatch`)
    }

    const makeLz4Timer = (lz4, src, dst) => makeTimer(() => compress
        ? lz4.CompressRawInto(src, srcLength, dst, dstCap)
        : lz4.DecompressRawInto(src, srcLength, dst, rawLength))

    return {
        base: makeLz4Timer(baseLz4, baseSrc, baseDst),
        cand: makeLz4Timer(candLz4, candSrc, candDst),
        cleanup() {
            baseLz4.Free(baseSrc, srcLength)
            baseLz4.Free(baseDst, dstLength)
            candLz4.Free(candSrc, srcLength)
            candLz4.Free(candDst, dstLength)
        }
    }
}

function streamOperation(JsonSerializer, kind, action, payload, count = 0) {
    const serializer = kind === 'frame' ? new JsonSerializer() : null
    const operation = () => {
        const { stream, frame } = openStream(JsonSerializer, kind, false, serializer)
        const done = kind === 'block' ? () => frame.destroy() : null
        const emit = () => {
            for (let i = 0; i < payload.length; i++) stream.emit('data', payload[i])
        }
        if (action === 'write') {
            const run = kind === 'block'
                ? async () => {
                    await frame.writeV(payload)
                    await frame.flush()
                }
                : () => frame.writeV(payload)
            return { run, done }
        }
        if (action === 'readV') {
            const read = frame.readV(count)
            return {
                run: async () => {
                    emit()
                    await read
                },
                done
            }
        }
        return {
            run: async () => {
                emit()
                for (let i = 0; i < count; i++) await frame.read()
            },
            done
        }
    }
    return { operation, cleanup: () => serializer && serializer.destroy() }
}

async function streamPair(ctx, kind, action) {
    const msgs = ctx.data.en.slice(0, STREAM_MESSAGE_COUNT)
    let payload = msgs
    if (action === 'write') {
        for (const side of [ctx.Base, ctx.Cand]) {
            const wire = await captureWire(side, kind, msgs)
            assert.deepStrictEqual(await readWire(side, kind, wire.chunks, msgs.length), msgs)
        }
    } else {
        const wire = await captureWire(ctx.Base, kind, msgs)
        for (const side of [ctx.Base, ctx.Cand]) {
            assert.deepStrictEqual(await readWire(side, kind, wire.chunks, msgs.length), msgs)
        }
        payload = wire.chunks
    }
    const base = streamOperation(ctx.Base, kind, action, payload, msgs.length)
    const cand = streamOperation(ctx.Cand, kind, action, payload, msgs.length)
    return {
        base: makeTimer(base.operation, true),
        cand: makeTimer(cand.operation, true),
        cleanup() {
            base.cleanup()
            cand.cleanup()
        }
    }
}

function feedChunks(stream, chunks) {
    for (let i = 0; i < chunks.length; i++) stream.emit('data', chunks[i])
}

function destroyStreamSide(side) {
    if (side.serializer) side.serializer.destroy()
    else side.frame.destroy()
}

function makeKeptWriteRun(kind, action, msgs) {
    if (action === 'write') {
        return async (frame) => {
            for (let i = 0; i < msgs.length; i++) await frame.write(msgs[i])
            if (kind === 'block') await frame.flush()
        }
    }
    return async (frame) => {
        await frame.writeV(msgs)
        if (kind === 'block') await frame.flush()
    }
}

function keptWriteTimer(side, writeRun) {
    return makeTimer(() => ({
        run: () => writeRun(side.frame),
        done: () => { side.stream.bytes = 0 }
    }), true)
}

function keptReadTimer(side, chunks, count, action) {
    if (action === 'readV') {
        return makeTimer(() => {
            const read = side.frame.readV(count)
            return {
                run: async () => {
                    feedChunks(side.stream, chunks)
                    await read
                }
            }
        }, true)
    }
    return makeTimer(() => ({
        run: async () => {
            feedChunks(side.stream, chunks)
            for (let i = 0; i < count; i++) await side.frame.read()
        }
    }), true)
}

async function readKeptSide(side, chunks, count, action) {
    if (action === 'readV') {
        const read = side.frame.readV(count)
        feedChunks(side.stream, chunks)
        return read
    }
    feedChunks(side.stream, chunks)
    const values = new Array(count)
    for (let i = 0; i < count; i++) values[i] = await side.frame.read()
    return values
}

async function validateKeptWriteSide(side, reader, writeRun, count, msgs) {
    assert.equal(side.stream.chunks.length, 0, 'kept write sink retained chunks')
    assert.equal(side.stream.bytes, 0, 'kept write sink retained bytes')
    side.stream.capture = true
    side.stream.chunks = []
    side.stream.bytes = 0
    await writeRun(side.frame)
    const chunks = side.stream.chunks
    side.stream.capture = false
    side.stream.chunks = []
    side.stream.bytes = 0
    const read = reader.frame.readV(count)
    feedChunks(reader.stream, chunks)
    assert.deepStrictEqual(await read, msgs)
}

function windowIsStable(samples, end, window, tolerance) {
    const previous = median(samples.slice(end - 2 * window, end - window))
    const current = median(samples.slice(end - window, end))
    return Math.abs(current - previous) <= previous * tolerance
}

async function warmKeptTimers(base, cand) {
    const baseSamples = []
    const candSamples = []
    let stableWindows = 0
    let rounds = 0
    while (rounds < KEPT_WARMUP.maxRounds) {
        if (rounds % 2 === 1) {
            candSamples.push(await cand())
            baseSamples.push(await base())
        } else {
            baseSamples.push(await base())
            candSamples.push(await cand())
        }
        rounds++
        if (rounds < KEPT_WARMUP.minRounds || rounds % KEPT_WARMUP.windowRounds !== 0) continue
        const stable = windowIsStable(baseSamples, rounds, KEPT_WARMUP.windowRounds, KEPT_WARMUP.tolerance) &&
            windowIsStable(candSamples, rounds, KEPT_WARMUP.windowRounds, KEPT_WARMUP.tolerance)
        stableWindows = stable ? stableWindows + 1 : 0
        if (stableWindows >= KEPT_WARMUP.stableWindows) break
    }
    return rounds
}

async function keptStreamPair(ctx, kind, action) {
    const msgs = ctx.data.en.slice(0, STREAM_MESSAGE_COUNT)
    const count = msgs.length
    const sides = {
        base: openStream(ctx.Base, kind, false),
        cand: openStream(ctx.Cand, kind, false)
    }
    const extraSides = []
    let timers
    let validate

    if (action === 'readV' || action === 'read' || action === 'readBlock') {
        const wire = await captureWire(ctx.Base, kind, msgs, action === 'readBlock')
        timers = {
            base: keptReadTimer(sides.base, wire.chunks, count, action),
            cand: keptReadTimer(sides.cand, wire.chunks, count, action)
        }
        validate = async () => {
            for (const side of [sides.base, sides.cand]) {
                assert.equal(side.stream.chunks.length, 0, 'kept read source retained chunks')
                assert.equal(side.stream.bytes, 0, 'kept read source retained bytes')
                assert.deepStrictEqual(await readKeptSide(side, wire.chunks, count, action), msgs)
            }
        }
        await validate()
    } else {
        const writeRun = makeKeptWriteRun(kind, action, msgs)
        const readers = {
            base: openStream(ctx.Base, kind, false),
            cand: openStream(ctx.Cand, kind, false)
        }
        extraSides.push(readers.base, readers.cand)
        timers = {
            base: keptWriteTimer(sides.base, writeRun),
            cand: keptWriteTimer(sides.cand, writeRun)
        }
        validate = async () => {
            await validateKeptWriteSide(sides.base, readers.base, writeRun, count, msgs)
            await validateKeptWriteSide(sides.cand, readers.cand, writeRun, count, msgs)
        }
        // Two consecutive writes on the kept streams: the first defines block
        // structures, the second reuses them.
        await validate()
        await validate()
    }

    const warmup = await warmKeptTimers(timers.base, timers.cand)
    return {
        base: timers.base,
        cand: timers.cand,
        warmup,
        validate,
        cleanup() {
            for (const side of [...Object.values(sides), ...extraSides]) destroyStreamSide(side)
        }
    }
}

function recordsPair(ctx, operation, value, options = { useRecords: true }) {
    return jserialPair(ctx, operation, value, (Cls) => new Cls({
        namespace: `bench-records-${process.pid}`,
        options: { ...options }
    }))
}

function keysetsReadPair(ctx, keyCount, perFrame) {
    const makeFrames = (Cls) => {
        const writer = new Cls()
        const frames = new Array(keyCount)
        for (let i = 0; i < keyCount; i++) {
            const records = new Array(perFrame)
            for (let j = 0; j < perFrame; j++) {
                records[j] = { ['a' + i]: j, ['b' + i]: j, name: 'n' + j, ok: true }
            }
            frames[i] = { frame: Buffer.from(writer.serialize(records)), records }
        }
        writer.destroy()
        return frames
    }
    const baseFrames = makeFrames(ctx.Base)
    const candFrames = makeFrames(ctx.Cand)
    const baseReader = new ctx.Base()
    const candReader = new ctx.Cand()
    for (const { frame, records } of baseFrames) {
        assert.deepStrictEqual(baseReader.deserialize(frame), records)
    }
    for (const { frame, records } of candFrames) {
        assert.deepStrictEqual(candReader.deserialize(frame), records)
        assert.deepStrictEqual(baseReader.deserialize(frame), records)
    }
    const makeOperation = (reader, frames) => {
        let index = 0
        return () => reader.deserialize(frames[index++ % frames.length].frame)
    }
    return {
        base: makeTimer(makeOperation(baseReader, baseFrames)),
        cand: makeTimer(makeOperation(candReader, candFrames)),
        cleanup() {
            baseReader.destroy()
            candReader.destroy()
        }
    }
}

function dictionaryUniquePair(ctx) {
    const value = new Array(300)
    for (let i = 0; i < 300; i++) value[i] = { ['only' + i]: i, b: 1 }
    const baseNamespace = createDictionaryNamespace('bench-dict-base')
    const candNamespace = createDictionaryNamespace('bench-dict-cand')
    let baseSerializer = null
    let candSerializer = null
    let crossReader = null
    const cleanup = () => {
        try {
            if (baseSerializer) baseSerializer.destroy()
            if (candSerializer) candSerializer.destroy()
            if (crossReader) crossReader.destroy()
        } finally {
            baseSerializer = candSerializer = crossReader = null
            cleanupDictionaryNamespace(baseNamespace)
            cleanupDictionaryNamespace(candNamespace)
        }
    }
    try {
        baseSerializer = new ctx.Base({ namespace: baseNamespace })
        candSerializer = new ctx.Cand({ namespace: candNamespace })
        const baseFrame = Buffer.from(baseSerializer.serializeWithDictionary(value))
        const candFrame = Buffer.from(candSerializer.serializeWithDictionary(value))
        assert.deepStrictEqual(baseSerializer.deserializeWithDictionary(baseFrame), value)
        assert.deepStrictEqual(candSerializer.deserializeWithDictionary(candFrame), value)
        crossReader = new ctx.Base({ namespace: candNamespace })
        assert.deepStrictEqual(crossReader.deserializeWithDictionary(candFrame), value)
        crossReader.destroy()
        crossReader = null
        const makeOperation = (serializer) => () => serializer.serializeWithDictionary(value)
        return {
            base: makeTimer(makeOperation(baseSerializer)),
            cand: makeTimer(makeOperation(candSerializer)),
            cleanup
        }
    } catch (err) {
        cleanup()
        throw err
    }
}

function floatsPair(ctx, intFirst) {
    const value = new Array(100000)
    for (let i = 0; i < 100000; i++) value[i] = Math.sin(i) * 1000 + (intFirst ? 0 : 0.5)
    return jserialPair(ctx, 'deserialize', value)
}

async function recordsFrameReadPair(ctx, options = { useRecords: true }) {
    const msgs = ctx.data.en.slice(0, 8)
    const makeSide = async (Cls) => {
        const writer = new Cls({ options: { ...options } })
        const captureStream = new MemoryStream(true)
        const writeFrame = Cls.createFrameStream(writer, captureStream)
        await writeFrame.writeV(msgs)
        const chunk = Buffer.concat(captureStream.chunks)
        writer.destroy()
        const serializer = new Cls({ options: { ...options } })
        const stream = new MemoryStream(false)
        const frame = Cls.createFrameStream(serializer, stream)
        return { serializer, stream, frame, chunk }
    }
    const base = await makeSide(ctx.Base)
    const cand = await makeSide(ctx.Cand)
    for (const side of [base, cand]) {
        const read = side.frame.readV(msgs.length)
        side.stream.emit('data', side.chunk)
        assert.deepStrictEqual(await read, msgs)
    }
    const makeTimerFor = (side) => makeTimer(() => ({
        run: async () => {
            const read = side.frame.readV(msgs.length)
            side.stream.emit('data', side.chunk)
            await read
        }
    }), true)
    return {
        base: makeTimerFor(base),
        cand: makeTimerFor(cand),
        cleanup() {
            base.serializer.destroy()
            cand.serializer.destroy()
        }
    }
}

async function tcpWritePair(ctx, size, writesPerRound) {
    const value = { d: randomBytes(size) }
    // Each round uses a fresh connection. On a persistent connection the
    // send-buffer autotuning outcome depends on which side burst first
    // during warmup (the first burster wins buffer growth and the other
    // side stays paced several times slower for the life of the process,
    // with identical code on both sides), which would measure warmup
    // order instead of write cost. A fresh connection gives both sides
    // identical initial TCP state every round.
    const makeSide = async (Cls, label) => {
        const serializer = new Cls({ namespace: `bench-tcp-${label}-${size}-${process.pid}` })
        const chunks = []
        const live = new Set()
        const server = net.createServer((sock) => {
            live.add(sock)
            sock.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
            sock.on('error', () => {})
            sock.on('close', () => live.delete(sock))
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        const connect = async () => {
            const socket = net.connect(server.address().port, '127.0.0.1')
            await new Promise((resolve) => socket.once('connect', resolve))
            socket.setNoDelay(true)
            live.add(socket)
            socket.on('close', () => live.delete(socket))
            return { socket, frame: Cls.createFrameStream(serializer, socket) }
        }
        return { Cls, serializer, server, chunks, live, connect }
    }
    const sides = [await makeSide(ctx.Base, 'base'), await makeSide(ctx.Cand, 'cand')]
    for (const side of sides) {
        const expected = side.serializer.serialize(value).length
        const before = side.chunks.reduce((sum, chunk) => sum + chunk.length, 0)
        const { socket, frame } = await side.connect()
        await frame.write(value)
        socket.destroy()
        const deadline = Date.now() + 5000
        while (side.chunks.reduce((sum, chunk) => sum + chunk.length, 0) < before + expected) {
            if (Date.now() > deadline) throw new Error('TCP validation timed out')
            await new Promise((resolve) => setImmediate(resolve))
        }
        const bytes = Buffer.concat(side.chunks).subarray(before, before + expected)
        side.chunks.length = 0
        const readerStream = new MemoryStream(false)
        const readerSerializer = new side.Cls()
        const reader = side.Cls.createFrameStream(readerSerializer, readerStream)
        const read = reader.readV(1)
        readerStream.emit('data', bytes)
        assert.deepStrictEqual(await read, [value])
        readerSerializer.destroy()
    }
    // Connecting and destroying the socket happen outside the measured span:
    // only the writes themselves are timed, on a freshly connected socket.
    const makeTimerFor = (side) => async () => {
        const { socket, frame } = await side.connect()
        const start = performance.now()
        let ms
        try {
            for (let i = 0; i < writesPerRound; i++) await frame.write(value)
        } finally {
            ms = performance.now() - start
            socket.destroy()
            side.chunks.length = 0
        }
        return ms
    }
    return {
        base: makeTimerFor(sides[0]),
        cand: makeTimerFor(sides[1]),
        cleanup() {
            for (const side of sides) {
                for (const sock of side.live) sock.destroy()
                side.server.close()
                side.serializer.destroy()
            }
        }
    }
}

function buildMsgpackBytes(Msgpackr, value) {
    const packer = new Msgpackr.Packr(PACKER_OPTIONS)
    return Buffer.from(packer.pack(value))
}

const CHECK_CASES = [
    { id: 'serialize-en', setup: (ctx) => jserialPair(ctx, 'serialize', ctx.data.en) },
    { id: 'deserialize-en', setup: (ctx) => jserialPair(ctx, 'deserialize', ctx.data.en) },
    { id: 'serialize-ko', setup: (ctx) => jserialPair(ctx, 'serialize', ctx.data.ko) },
    { id: 'deserialize-ko', setup: (ctx) => jserialPair(ctx, 'deserialize', ctx.data.ko) },
    { id: 'serialize-small', setup: (ctx) => jserialPair(ctx, 'serialize', ctx.data.small) },
    { id: 'deserialize-small', setup: (ctx) => jserialPair(ctx, 'deserialize', ctx.data.small) },
    { id: 'lz4-compress-en', setup: (ctx) => lz4Pair(ctx, buildMsgpackBytes(ctx.Msgpackr, ctx.data.en), true) },
    { id: 'lz4-decompress-en', setup: (ctx) => lz4Pair(ctx, buildMsgpackBytes(ctx.Msgpackr, ctx.data.en), false) },
    { id: 'lz4-compress-ko', setup: (ctx) => lz4Pair(ctx, buildMsgpackBytes(ctx.Msgpackr, ctx.data.ko), true) },
    { id: 'lz4-decompress-ko', setup: (ctx) => lz4Pair(ctx, buildMsgpackBytes(ctx.Msgpackr, ctx.data.ko), false) },
    { id: 'frame-write', async: true, setup: (ctx) => streamPair(ctx, 'frame', 'write') },
    { id: 'frame-read', async: true, setup: (ctx) => streamPair(ctx, 'frame', 'readV') },
    { id: 'block-write', async: true, trials: BLOCK_TRIALS, bench: BLOCK_BENCH, setup: (ctx) => streamPair(ctx, 'block', 'write') },
    { id: 'block-read', async: true, trials: BLOCK_TRIALS, bench: BLOCK_BENCH, setup: (ctx) => streamPair(ctx, 'block', 'readV') },
    { id: 'frame-kept-write', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'frame', 'write') },
    { id: 'frame-kept-writeV', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'frame', 'writeV') },
    { id: 'frame-kept-read', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'frame', 'read') },
    { id: 'frame-kept-readV', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'frame', 'readV') },
    { id: 'block-kept-write', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'block', 'write') },
    { id: 'block-kept-writeV', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'block', 'writeV') },
    { id: 'block-kept-read', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'block', 'read') },
    { id: 'block-kept-readV', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'block', 'readV') },
    { id: 'block-kept-read-per-block', async: true, trials: KEPT_TRIALS, bench: KEPT_BENCH, setup: (ctx) => keptStreamPair(ctx, 'block', 'readBlock') },
    { id: 'records-serialize-small', trials: 5, setup: (ctx) => recordsPair(ctx, 'serialize', ctx.data.small) },
    { id: 'records-deserialize-small', trials: 5, setup: (ctx) => recordsPair(ctx, 'deserialize', ctx.data.small) },
    { id: 'records-serialize-50', trials: 5, setup: (ctx) => recordsPair(ctx, 'serialize', ctx.data.en.slice(0, 50)) },
    { id: 'records-deserialize-50', trials: 5, setup: (ctx) => recordsPair(ctx, 'deserialize', ctx.data.en.slice(0, 50)) },
    { id: 'records-serialize-binary', trials: 5, setup: (ctx) => recordsPair(ctx, 'serialize', { d: randomBytes(65536) }) },
    { id: 'records-deserialize-binary', trials: 5, setup: (ctx) => recordsPair(ctx, 'deserialize', { d: randomBytes(65536) }) },
    { id: 'records-frame-read', async: true, trials: 5, setup: (ctx) => recordsFrameReadPair(ctx) },
    { id: 'msgpackr-serialize-small', trials: 5, setup: (ctx) => recordsPair(ctx, 'serialize', ctx.data.small, { useRecords: false }) },
    { id: 'msgpackr-deserialize-small', trials: 5, setup: (ctx) => recordsPair(ctx, 'deserialize', ctx.data.small, { useRecords: false }) },
    { id: 'msgpackr-serialize-50', trials: 5, setup: (ctx) => recordsPair(ctx, 'serialize', ctx.data.en.slice(0, 50), { useRecords: false }) },
    { id: 'msgpackr-deserialize-50', trials: 5, setup: (ctx) => recordsPair(ctx, 'deserialize', ctx.data.en.slice(0, 50), { useRecords: false }) },
    { id: 'msgpackr-serialize-binary', trials: 5, setup: (ctx) => recordsPair(ctx, 'serialize', { d: randomBytes(65536) }, { useRecords: false }) },
    { id: 'msgpackr-deserialize-binary', trials: 5, setup: (ctx) => recordsPair(ctx, 'deserialize', { d: randomBytes(65536) }, { useRecords: false }) },
    { id: 'msgpackr-frame-read', async: true, trials: 5, setup: (ctx) => recordsFrameReadPair(ctx, { useRecords: false }) },
    { id: 'keysets-read-300x2', setup: (ctx) => keysetsReadPair(ctx, 300, 2) },
    { id: 'keysets-read-1000x2', setup: (ctx) => keysetsReadPair(ctx, 1000, 2) },
    { id: 'keysets-read-1000x20', setup: (ctx) => keysetsReadPair(ctx, 1000, 20) },
    { id: 'dictionary-serialize-unique-keys', setup: (ctx) => dictionaryUniquePair(ctx) },
    { id: 'floats-deserialize', limit: 1.15, setup: (ctx) => floatsPair(ctx, false) },
    { id: 'floats-deserialize-int-first', limit: 1.15, setup: (ctx) => floatsPair(ctx, true) },
    { id: 'tcp-write-8k', async: true, limit: 1.15, trials: 3, bench: { warmupRounds: 8, measureRounds: 21 }, setup: (ctx) => tcpWritePair(ctx, 8192, 200) },
    { id: 'tcp-write-64k', async: true, limit: 1.15, trials: 3, bench: { warmupRounds: 8, measureRounds: 21 }, setup: (ctx) => tcpWritePair(ctx, 65536, 60) },
    { id: 'tcp-write-1m', async: true, limit: 1.15, trials: 3, bench: { warmupRounds: 8, measureRounds: 21 }, setup: (ctx) => tcpWritePair(ctx, 1048576, 12) }
]

const CASE_IDS = CHECK_CASES.map((entry) => entry.id)

function assertNativeState(expected, entries) {
    for (const [label, mod] of entries) {
        const actual = mod.isNativeAccelerationEnabled
        if (actual !== expected) {
            const detail = expected
                ? 'native acceleration is required but isNativeAccelerationEnabled is false; install msgpackr-extract or unset MSGPACKR_NATIVE_ACCELERATION_DISABLED'
                : 'pure-JS mode requires isNativeAccelerationEnabled to be false'
            throw new Error(`${label}.isNativeAccelerationEnabled is ${actual}, expected ${expected}: ${detail}`)
        }
    }
}

function loadChecked(opts, withBaseline) {
    const native = parseNative(opts.native)
    const baselinePath = withBaseline ? resolveBaseline(opts.baseline) : null
    const Msgpackr = require('msgpackr')
    const Cand = require(candidateJserialPath)
    const Base = withBaseline ? require(baselinePath) : null
    const entries = [['candidate', Cand], ['msgpackr', Msgpackr]]
    if (withBaseline) entries.push(['baseline', Base])
    assertNativeState(native, entries)
    return { native, baselinePath, Msgpackr, Cand, Base }
}

function runChildProbe(opts) {
    loadChecked(opts, true)
}

async function runChildCheck(opts) {
    const { native, baselinePath, Msgpackr, Cand, Base } = loadChecked(opts, true)
    const caseDef = CHECK_CASES.find((entry) => entry.id === opts.caseId)
    if (!caseDef) throw new Error(`Child check requires --case with one of: ${CASE_IDS.join(', ')}`)
    const ctx = { Base, Cand, Msgpackr, data: buildData() }
    if (opts.caseId.startsWith('lz4-')) {
        const baselineLz4Path = join(dirname(baselinePath), 'lz4.js')
        assertReadableFile(baselineLz4Path, 'Baseline lz4.js')
        ctx.BaseLZ4 = require(baselineLz4Path)
        ctx.CandLZ4 = require(candidateLz4Path)
    }
    const pair = await caseDef.setup(ctx)
    try {
        const result = await measure({
            base: pair.base,
            cand: pair.cand,
            async: Boolean(caseDef.async),
            ...(caseDef.bench || (caseDef.async ? STREAM_BENCH : SYNC_BENCH))
        })
        if (pair.validate) await pair.validate()
        console.log(JSON.stringify(pair.warmup === undefined ? result : { ...result, warmup: pair.warmup }))
    } finally {
        if (pair.cleanup) await pair.cleanup()
    }
}

async function measureTableStreams(JsonSerializer, msgs) {
    const measureAction = async (kind, action, payload) => {
        const op = streamOperation(JsonSerializer, kind, action, payload, msgs.length)
        try {
            const result = await measure({
                base: makeTimer(op.operation, true),
                async: true,
                ...TABLE_STREAM_BENCH
            })
            return result.ms
        } finally {
            op.cleanup()
        }
    }
    const measureKind = async (kind) => {
        const wire = await captureWire(JsonSerializer, kind, msgs)
        assert.deepStrictEqual(await readWire(JsonSerializer, kind, wire.chunks, msgs.length), msgs)
        return {
            writeMs: await measureAction(kind, 'write', msgs),
            readVMs: await measureAction(kind, 'readV', wire.chunks),
            readEachMs: await measureAction(kind, 'readEach', wire.chunks),
            wireBytesPerMsg: wire.bytes / msgs.length
        }
    }
    return { frame: await measureKind('frame'), block: await measureKind('block') }
}

async function runChildTable(opts) {
    const { native, Msgpackr, Cand: JsonSerializer } = loadChecked(opts, false)

    const data = buildData()
    const value = data.en
    const jsonText = JSON.stringify(value)
    const jsonSize = Buffer.byteLength(jsonText)
    const rows = []

    const measureSync = async (operation) => (await measure({
        base: makeTimer(operation),
        async: false,
        ...TABLE_BENCH
    })).ms
    const addRow = async (label, frame, serializeOperation, deserializeOperation) => {
        assert.deepStrictEqual(deserializeOperation(), value)
        rows.push({
            label,
            size: Buffer.isBuffer(frame) ? frame.length : Buffer.byteLength(frame),
            serializeMs: await measureSync(serializeOperation),
            deserializeMs: await measureSync(deserializeOperation)
        })
    }

    if (native) {
        await addRow(
            'JSON.stringify', jsonText,
            () => JSON.stringify(value),
            () => JSON.parse(jsonText)
        )
    }

    const packer = new Msgpackr.Packr(PACKER_OPTIONS)
    const unpacker = new Msgpackr.Unpackr(PACKER_OPTIONS)
    const msgpackFrame = Buffer.from(packer.pack(value))
    await addRow(
        'Msgpackr', msgpackFrame,
        () => packer.pack(value),
        () => unpacker.unpack(msgpackFrame)
    )

    if (native) {
        const codecs = [
            ['JSON + Gzip', zlib.gzipSync, zlib.gunzipSync],
            ['JSON + Brotli', zlib.brotliCompressSync, zlib.brotliDecompressSync],
            ['JSON + Zstd (Native)', zlib.zstdCompressSync, zlib.zstdDecompressSync],
            ['JSON + Inflate', zlib.deflateSync, zlib.inflateSync]
        ]
        for (const [label, compress, decompress] of codecs) {
            if (typeof compress !== 'function' || typeof decompress !== 'function') continue
            const frame = compress(jsonText)
            await addRow(
                label, frame,
                () => compress(JSON.stringify(value)),
                () => JSON.parse(decompress(frame).toString())
            )
        }
    }

    const addSerializerRow = async (label, serialize, deserialize) => {
        const serializer = new JsonSerializer()
        try {
            const frame = Buffer.from(serialize(serializer, value))
            await addRow(
                label, frame,
                () => serialize(serializer, value),
                () => deserialize(serializer, frame)
            )
        } finally {
            serializer.destroy()
        }
    }
    await addSerializerRow('**jserial**', (s, v) => s.serialize(v), (s, f) => s.deserialize(f))
    await addSerializerRow('**jserial (view)**', (s, v) => s.serializeView(v), (s, f) => s.deserializeView(f))

    const msgs = data.en.slice(0, STREAM_MESSAGE_COUNT)
    const streams = await measureTableStreams(JsonSerializer, msgs)
    console.log(JSON.stringify({
        nodeVersion: process.version,
        native,
        jsonSize,
        rows,
        streams
    }))
}

function renderBenchTable(rows, jsonSize) {
    const header = [
        '| Library              |      Size |   Ratio |  Serialize | Deserialize |',
        '| :------------------- | --------: | ------: | ---------: | ----------: |'
    ]
    const body = rows.map((row) => [
        row.label.padEnd(20),
        `${formatBytes(row.size)} B`.padStart(10),
        `${(row.size / jsonSize * 100).toFixed(2)}%`.padStart(7),
        `${row.serializeMs.toFixed(2)} ms`.padStart(10),
        `${row.deserializeMs.toFixed(2)} ms`.padStart(11)
    ]).map((cells) => `| ${cells.join(' | ')} |`)
    return [...header, ...body].join('\n')
}

function renderBlockTable(streams) {
    const { frame, block } = streams
    const faster = (base, next) => next <= base ? ` (${(base / next).toFixed(2)}x faster)` : ''
    const smaller = block.wireBytesPerMsg <= frame.wireBytesPerMsg
        ? ` (${((1 - block.wireBytesPerMsg / frame.wireBytesPerMsg) * 100).toFixed(1)}% smaller)`
        : ''
    return [
        '| Metric | FrameStream | BlockFrameStream |',
        '| :--- | ---: | ---: |',
        `| Write (1000 msgs) | ${frame.writeMs.toFixed(2)} ms | **${block.writeMs.toFixed(2)} ms**${faster(frame.writeMs, block.writeMs)} |`,
        `| \`readV(1000)\` | ${frame.readVMs.toFixed(2)} ms | **${block.readVMs.toFixed(2)} ms**${faster(frame.readVMs, block.readVMs)} |`,
        `| \`read()\` × 1000 | ${frame.readEachMs.toFixed(2)} ms | **${block.readEachMs.toFixed(2)} ms**${faster(frame.readEachMs, block.readEachMs)} |`,
        `| Wire size per message | ${frame.wireBytesPerMsg.toFixed(1)} B | **${block.wireBytesPerMsg.toFixed(1)} B**${smaller} |`
    ].join('\n')
}

function childEnv(native) {
    const env = { ...process.env }
    if (native) delete env.MSGPACKR_NATIVE_ACCELERATION_DISABLED
    else env.MSGPACKR_NATIVE_ACCELERATION_DISABLED = 'true'
    return env
}

function spawnChild(args, env, capture = false) {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, [scriptPath, ...args], {
            env,
            stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit']
        })
        let stdout = ''
        let stderr = ''
        if (capture) {
            child.stdout.on('data', (chunk) => { stdout += chunk })
            child.stderr.on('data', (chunk) => { stderr += chunk })
        }
        child.on('error', reject)
        child.on('close', (code, signal) => resolvePromise({ code, signal, stdout, stderr }))
    })
}

async function runCheckParent(opts) {
    const baselinePath = resolveBaseline(opts.baseline)
    const baselineLz4Path = join(dirname(baselinePath), 'lz4.js')
    assertReadableFile(baselineLz4Path, 'Baseline lz4.js')

    const cases = opts.cases === null ? [...CASE_IDS] : parseCaseList(opts.cases)
    if (opts.cases === null) console.log(`Full run: ${cases.length} cases`)
    else console.log(`Restricted run: ${cases.length} of ${CASE_IDS.length} cases (${cases.join(', ')})`)

    let failed = false
    for (const native of [true, false]) {
        const mode = native ? 'on' : 'off'
        const probe = await spawnChild(
            ['--child-probe', `--native=${mode}`, '--baseline', baselinePath],
            childEnv(native), true
        )
        if (probe.code !== 0) {
            if (probe.stderr) process.stderr.write(probe.stderr)
            if (probe.stdout) process.stderr.write(probe.stdout)
            console.error(`Native acceleration ${mode} preflight failed.`)
            process.exitCode = 1
            return
        }
        console.log(`Native acceleration: ${mode}`)
        for (const caseId of cases) {
            const caseDef = CHECK_CASES.find((entry) => entry.id === caseId)
            const results = []
            for (let trial = 0; trial < (caseDef.trials || 1); trial++) {
                const child = await spawnChild(
                    ['--child-check', `--native=${mode}`, '--baseline', baselinePath, '--case', caseId],
                    childEnv(native), true
                )
                if (child.code !== 0) {
                    if (child.stderr) process.stderr.write(child.stderr)
                    if (child.stdout) process.stderr.write(child.stdout)
                    failed = true
                    results.length = 0
                    break
                }
                try {
                    const lines = child.stdout.trim().split('\n')
                    const entry = JSON.parse(lines[lines.length - 1])
                    const invalid = ['baseMs', 'candMs', 'ratio'].find(key => !Number.isFinite(entry[key]) || entry[key] <= 0)
                    if (invalid) throw new Error(`${invalid} must be finite and positive (got ${entry[invalid]})`)
                    results.push(entry)
                } catch (err) {
                    if (child.stderr) process.stderr.write(child.stderr)
                    process.stderr.write(`Invalid result from ${caseId} (native=${mode}): ${err.message}\n`)
                    failed = true
                    results.length = 0
                    break
                }
            }
            if (results.length === 0) continue
            const baseMs = median(results.map((entry) => entry.baseMs))
            const candMs = median(results.map((entry) => entry.candMs))
            const ratio = median(results.map((entry) => entry.ratio))
            const speed = 100 / ratio
            const limit = caseDef.limit ?? MAX_TIME_RATIO
            const passed = ratio <= limit
            if (!passed) failed = true
            const warmup = results.every((entry) => Number.isInteger(entry.warmup)) ? median(results.map((entry) => entry.warmup)) : null
            const warmupText = warmup === null ? '' : `, warmup ${warmup} samples/side`
            console.log(`[native=${mode}] ${caseId}: baseline ${baseMs.toFixed(4)} ms, candidate ${candMs.toFixed(4)} ms, ratio ${ratio.toFixed(3)}, speed ${speed.toFixed(1)}% of baseline, limit ${limit.toFixed(4)} -> ${passed ? 'PASS' : 'FAIL'}${warmupText}`)
        }
    }
    if (failed) process.exitCode = 1
}

async function runTableParent() {
    const runChild = async (native) => {
        const mode = native ? 'on' : 'off'
        const result = await spawnChild(['--child-table', `--native=${mode}`], childEnv(native), true)
        if (result.stderr) process.stderr.write(result.stderr)
        if (result.code !== 0) {
            throw new Error(`Table benchmark (native acceleration ${mode}) failed with exit code ${result.code}`)
        }
        try {
            return JSON.parse(result.stdout)
        } catch (err) {
            throw new Error(`Table benchmark (native acceleration ${mode}) returned invalid JSON: ${err.message}`)
        }
    }

    const on = await runChild(true)
    const off = await runChild(false)

    console.log([
        `Node Version: ${on.nodeVersion}`,
        `Benchmark JSON Size: ${formatBytes(on.jsonSize)} bytes (${formatBytes(RECORD_COUNT)} structured records)`,
        '',
        '### Node.js (`msgpackr-extract` enabled, `isNativeAccelerationEnabled: true`)',
        '',
        renderBenchTable(on.rows, on.jsonSize),
        '',
        '### Node.js (`msgpackr-extract` disabled, `isNativeAccelerationEnabled: false`)',
        '',
        renderBenchTable(off.rows, off.jsonSize),
        '',
        '### BlockFrameStream vs FrameStream (1000 msgs)',
        '',
        `Measured on Node ${on.nodeVersion} (\`native=true\`):`,
        '',
        renderBlockTable(on.streams),
        '',
        `Measured on Node ${off.nodeVersion} (\`native=false\`):`,
        '',
        renderBlockTable(off.streams)
    ].join('\n'))
}

async function main() {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
        console.log(usage())
        return
    }
    if (opts.child === 'table') return runChildTable(opts)
    if (opts.child === 'probe') return runChildProbe(opts)
    if (opts.child === 'check') return runChildCheck(opts)
    if (opts.child !== null) throw new Error(`Unknown child mode: ${opts.child}`)
    if (opts.check) return runCheckParent(opts)
    if (opts.baseline !== null) throw new Error('--baseline is only used with --check')
    if (opts.cases !== null) throw new Error('--cases is only used with --check')
    return runTableParent()
}

main().catch((err) => {
    console.error(err && err.message ? err.message : String(err))
    process.exitCode = 1
})
