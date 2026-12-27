'use strict'

// Test-only helper: reserve one fresh dictionary namespace atomically and remove
// only the serializer file owned by that namespace.

const Fs = require('node:fs')
const Os = require('node:os')
const Path = require('node:path')

const STRUCTURES_FILE = 'SharedStructures.data'
const STORAGE_CANDIDATES = ['/dev/shm', '/run/shm', Os.tmpdir()]
const ownedNamespaces = new Map()
let exitHookInstalled = false

function storageRoot() {
  for (const dir of STORAGE_CANDIDATES) {
    if (Fs.existsSync(dir)) return dir
  }
  return Os.tmpdir()
}

function installExitHook() {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const namespace of [...ownedNamespaces.keys()]) {
      try {
        cleanupDictionaryNamespace(namespace)
      } catch (err) {
        process.exitCode = 1
        process.stderr.write(`jserial dictionary cleanup failed for ${namespace}: ${err && err.message ? err.message : err}\n`)
      }
    }
  })
}

function createDictionaryNamespace(prefix = 'test') {
  installExitHook()
  const safePrefix = String(prefix || 'test')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'test'
  const root = Path.join(storageRoot(), 'jserial')
  Fs.mkdirSync(root, { recursive: true })
  const dir = Fs.mkdtempSync(Path.join(root, `jserial-${safePrefix}-${process.pid}-`))
  const namespace = Path.basename(dir)
  ownedNamespaces.set(namespace, { dir, file: Path.join(dir, STRUCTURES_FILE) })
  return namespace
}

function cleanupDictionaryNamespace(namespace) {
  const entry = ownedNamespaces.get(namespace)
  if (!entry) return false
  ownedNamespaces.delete(namespace)
  try {
    try {
      Fs.unlinkSync(entry.file)
    } catch (err) {
      // No structures file means the serializer never wrote one.
      if (!err || err.code !== 'ENOENT') throw err
    }
    try {
      Fs.rmdirSync(entry.dir)
    } catch (err) {
      // Leave unrelated entries intact instead of deleting recursively.
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST')) throw err
    }
  } catch (err) {
    ownedNamespaces.set(namespace, entry)
    throw err
  }
  return true
}

module.exports = {
  createDictionaryNamespace,
  cleanupDictionaryNamespace
}
