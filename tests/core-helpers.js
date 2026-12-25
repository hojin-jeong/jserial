'use strict'

function withTimeout (promise, ms, label) {
  let timer
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    }),
  ])
}

function protoName (value) {
  if (value === null) return 'null'
  const proto = Object.getPrototypeOf(value)
  const ctor = proto && proto.constructor
  return ctor && ctor.name ? ctor.name : '(unknown)'
}

function valueText (value) {
  if (typeof value === 'string') {
    const text = value.length > 60 ? `${value.slice(0, 60)}...(${value.length})` : value
    return `string(${JSON.stringify(text)})`
  }
  if (typeof value === 'number' && Object.is(value, -0)) return '-0'
  if (value === null || typeof value !== 'object') return `${typeof value} ${String(value)}`
  if (value instanceof Error) return `${protoName(value)}(${JSON.stringify(value.message)})`
  if (value instanceof Date) return `Date(${String(value.getTime())})`
  return `${protoName(value)}`
}

function compareValues (actual, expected, at = '$', seen = new Map()) {
  if (Object.is(actual, expected)) return null
  if (actual === null || expected === null || typeof actual !== 'object' || typeof expected !== 'object') {
    return `${at}: expected ${valueText(expected)}, got ${valueText(actual)}`
  }
  const actualProto = Object.getPrototypeOf(actual)
  const expectedProto = Object.getPrototypeOf(expected)
  if (actualProto !== expectedProto) {
    return `${at}: prototype expected ${protoName(expected)}, got ${protoName(actual)}`
  }
  const previous = seen.get(expected)
  if (previous) return previous === actual ? null : `${at}: reference identity expected same earlier object, got a different object`
  seen.set(expected, actual)
  if (Array.isArray(actual) && actual.length !== expected.length) {
    return `${at}: array length expected ${expected.length}, got ${actual.length}`
  }
  if (actual instanceof Date) {
    if (!Object.is(actual.getTime(), expected.getTime())) {
      return `${at}: Date expected ${String(expected.getTime())}, got ${String(actual.getTime())}`
    }
  } else if (actual instanceof RegExp) {
    if (actual.source !== expected.source || actual.flags !== expected.flags || !Object.is(actual.lastIndex, expected.lastIndex)) {
      return `${at}: RegExp expected ${String(expected)}@${expected.lastIndex}, got ${String(actual)}@${actual.lastIndex}`
    }
  } else if (actual instanceof Error) {
    if (actual.name !== expected.name || actual.message !== expected.message) {
      return `${at}: error expected ${expected.name}(${JSON.stringify(expected.message)}), got ${actual.name}(${JSON.stringify(actual.message)})`
    }
    if (('cause' in actual) !== ('cause' in expected)) {
      return `${at}: error cause presence expected ${'cause' in expected}, got ${'cause' in actual}`
    }
    if ('cause' in actual) {
      const causeIssue = compareValues(actual.cause, expected.cause, `${at}.cause`)
      if (causeIssue) return causeIssue
    }
    if (actual instanceof AggregateError || expected instanceof AggregateError) {
      if (!(actual instanceof AggregateError) || !(expected instanceof AggregateError)) {
        return `${at}: AggregateError expected ${expected instanceof AggregateError}, got ${actual instanceof AggregateError}`
      }
      const errorsIssue = compareValues(actual.errors, expected.errors, `${at}.errors`)
      if (errorsIssue) return errorsIssue
    }
    return null
  } else if (actual instanceof Set) {
    if (actual.size !== expected.size) return `${at}: Set size expected ${expected.size}, got ${actual.size}`
    return compareValues([...actual], [...expected], `${at}<Set>`)
  } else if (actual instanceof Map) {
    if (actual.size !== expected.size) return `${at}: Map size expected ${expected.size}, got ${actual.size}`
    return compareValues([...actual.entries()], [...expected.entries()], `${at}<Map>`)
  } else if (actual instanceof ArrayBuffer) {
    const a = Buffer.from(actual)
    const e = Buffer.from(expected)
    if (a.length !== e.length || !a.equals(e)) return `${at}: ArrayBuffer bytes expected ${e.toString('hex')}, got ${a.toString('hex')}`
    return null
  } else if (ArrayBuffer.isView(actual)) {
    if (actual.byteLength !== expected.byteLength) {
      return `${at}: ${protoName(actual)} byteLength expected ${expected.byteLength}, got ${actual.byteLength}`
    }
    const a = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength)
    const e = Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength)
    if (!a.equals(e)) return `${at}: ${protoName(actual)} bytes expected ${e.toString('hex')}, got ${a.toString('hex')}`
    return null
  }
  const actualKeys = Object.keys(actual)
  const expectedKeys = Object.keys(expected)
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, i) => key !== expectedKeys[i])) {
    return `${at}: keys expected [${expectedKeys.join(',')}], got [${actualKeys.join(',')}]`
  }
  for (const key of expectedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(actual, key)
    const expectedDescriptor = Object.getOwnPropertyDescriptor(expected, key)
    if (!descriptor || !expectedDescriptor) return `${at}[${JSON.stringify(key)}]: missing own property`
    const issue = compareValues(descriptor.value, expectedDescriptor.value, `${at}[${JSON.stringify(key)}]`, seen)
    if (issue) return issue
  }
  return null
}

function expectedDecodedError (Ctor, message, causeMessage) {
  const error = new Ctor(message)
  const cause = new Error(causeMessage)
  cause.cause = undefined
  error.cause = cause
  return error
}

function compareErrors (actual, expected) {
  if (!(actual instanceof Error) || !(expected instanceof Error)) {
    return `expected ${valueText(expected)}, got ${valueText(actual)}`
  }
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
    return `error prototype expected ${protoName(expected)}, got ${protoName(actual)}`
  }
  if (actual.name !== expected.name || actual.message !== expected.message) {
    return `error expected ${expected.name}(${JSON.stringify(expected.message)}), got ${actual.name}(${JSON.stringify(actual.message)})`
  }
  return null
}

async function expectStreamEnd (reader, source, getSourceError, context) {
  const pending = reader.read()
  source.end()
  let end
  try {
    end = await withTimeout(pending, 5000, `${context} eof`)
  } catch (err) {
    return `${context}: eof read failed: ${err.name}: ${err.message}`
  }
  const sourceError = typeof getSourceError === 'function' ? getSourceError() : getSourceError
  if (sourceError) return `${context}: source error: ${sourceError.message}`
  if (end !== null && end !== undefined) return `${context}: expected clean end, got ${valueText(end)}`
  return null
}

function installExportTrap (Core, exportName, message) {
  const savedCreate = Core.createInstance
  const savedRelease = Core.releaseInstance
  const byCore = new WeakMap()
  const records = []
  let armed = false
  let fired = false
  let reuses = 0
  let releasedDead = 0
  let restored = false
  let fireResolve
  const firePromise = new Promise((resolve) => { fireResolve = resolve })

  function wrapCore (core) {
    if (byCore.has(core)) return
    const original = core.exp
    if (typeof original[exportName] !== 'function') {
      throw new Error(`missing core export ${exportName}`)
    }
    const state = { dead: false }
    const exp = {}
    for (const key of Object.keys(original)) {
      const value = original[key]
      if (typeof value !== 'function') {
        exp[key] = value
        continue
      }
      exp[key] = function (...args) {
        if (state.dead) {
          if (key === 'js_shapes_clear' || key === 'js_free') return value(...args)
          reuses++
          throw new WebAssembly.RuntimeError(`trapped core reused via ${key}`)
        }
        if (armed && key === exportName) {
          armed = false
          fired = true
          state.dead = true
          if (fireResolve) {
            const resolve = fireResolve
            fireResolve = null
            resolve()
          }
          throw new WebAssembly.RuntimeError(message)
        }
        return value(...args)
      }
    }
    core.exp = exp
    const record = { core, original, state }
    byCore.set(core, record)
    records.push(record)
  }

  Core.createInstance = function (...args) {
    const core = savedCreate.apply(this, args)
    wrapCore(core)
    return core
  }
  if (typeof savedRelease === 'function') {
    Core.releaseInstance = function (core) {
      const record = byCore.get(core)
      if (record && record.state.dead) releasedDead++
      return savedRelease.apply(this, arguments)
    }
  }

  return {
    arm () {
      armed = true
    },
    whenFired () {
      return firePromise
    },
    restore () {
      if (restored) return
      restored = true
      Core.createInstance = savedCreate
      Core.releaseInstance = savedRelease
      for (const record of records) {
        record.core.exp = record.original
      }
      records.length = 0
    },
    get fired () { return fired },
    get reuses () { return reuses },
    get releasedDead () { return releasedDead },
  }
}

function createReporter () {
  const failures = []
  let checks = 0
  return {
    failures,
    get checks () { return checks },
    fail (label, issue) {
      failures.push(`${label} :: ${issue && issue.message ? issue.message : String(issue)}`)
    },
    check (label, condition, issue) {
      checks++
      if (!condition) this.fail(label, issue || 'check failed')
    },
    count () {
      checks++
    },
  }
}

module.exports = {
  withTimeout,
  protoName,
  valueText,
  compareValues,
  expectedDecodedError,
  compareErrors,
  expectStreamEnd,
  installExportTrap,
  createReporter,
}
