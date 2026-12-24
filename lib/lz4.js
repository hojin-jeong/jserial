'use strict'

const Core = require('./core')

class LZ4Wasm {
  #wasm
  #memBuf = null
  #memView = null

  constructor (wasmModule) {
    this.#wasm = new WebAssembly.Instance(wasmModule, {}).exports
  }

  Test () {
    const ptr = this.Alloc(1)
    if (ptr === 0) return false
    this.Free(ptr, 1)
    return true
  }

  Alloc (size) { return size > 0 ? this.#wasm.walloc(size) : 0 }
  Free (ptr, size) { return this.#wasm.wfree(ptr, size) }

  U8 (ptr, size) {
    const buf = this.#wasm.memory.buffer
    if (buf !== this.#memBuf) {
      this.#memBuf = buf
      this.#memView = new Uint8Array(buf)
    }
    return this.#memView.subarray(ptr, ptr + size)
  }

  DecompressRawInto (srcPtr, srcLen, dstPtr, dstLen) {
    return this.#wasm.decompress_raw_into(srcPtr, srcLen, dstPtr, dstLen)
  }

  DecompressWithHeader (srcPtr, srcLen, dstPtr, dstLen) {
    return this.#wasm.decompress_with_header(srcPtr, srcLen, dstPtr, dstLen)
  }

  GetDecompressedSize (srcPtr, srcLen) {
    return this.#wasm.get_decompressed_size(srcPtr, srcLen)
  }

  CompressWithHeader (srcPtr, srcLen, dstPtr, dstLen) {
    return this.#wasm.compress_with_header(srcPtr, srcLen, dstPtr, dstLen)
  }

  CompressRawInto (srcPtr, srcLen, dstPtr, dstLen) {
    return this.#wasm.compress_raw_into(srcPtr, srcLen, dstPtr, dstLen)
  }
}

class LZ4 {
  static createInstance () {
    return new LZ4Wasm(Core.getCoreModule())
  }
}

module.exports = LZ4
