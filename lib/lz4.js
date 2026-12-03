// WASM Module 캐시 (base64 디코딩 + 컴파일 비용 제거)
let _cachedGenericModule = null
let _cachedSimdModule = null
let _simdCheckFailed = false
let _simdVerified = false

class LZ4Wasm {
  #wasm
  #memBuf = null
  #memView = null

  constructor (wasmModule) {
    const instance = new WebAssembly.Instance(wasmModule)
    this.#wasm = instance.exports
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

  // Packed return: headerStart = rv & 0x1F, totalSize = rv >>> 5 (0 on failure)
  CompressWithHeader (srcPtr, srcLen, dstPtr, dstLen) {
    return this.#wasm.compress_with_header(srcPtr, srcLen, dstPtr, dstLen)
  }

  CompressRawInto (srcPtr, srcLen, dstPtr, dstLen) {
    return this.#wasm.compress_raw_into(srcPtr, srcLen, dstPtr, dstLen)
  }
}

class LZ4 {
  static createInstance () {
    if (_simdVerified && _cachedSimdModule) {
      return new LZ4Wasm(_cachedSimdModule)
    }

    if (!_cachedSimdModule && !_simdCheckFailed) {
      try {
        const simdBase64 = require('./lz4.wasm.simd')
        _cachedSimdModule = new WebAssembly.Module(
          typeof Buffer !== 'undefined'
            ? Buffer.from(simdBase64, 'base64')
            : Uint8Array.from(atob(simdBase64), (m) => m.charCodeAt(0))
        )
      } catch (e) {
        _simdCheckFailed = true
      }
    }
    if (_cachedSimdModule) {
      try {
        const inst = new LZ4Wasm(_cachedSimdModule)
        if (inst.Test()) {
          _simdVerified = true
          return inst
        }
      } catch (e) {
        // SIMD instantiation or execution unsupported
      }
      _simdCheckFailed = true
      _cachedSimdModule = null
    }

    if (!_cachedGenericModule) {
      const genericBase64 = require('./lz4.wasm')
      _cachedGenericModule = new WebAssembly.Module(
        typeof Buffer !== 'undefined'
          ? Buffer.from(genericBase64, 'base64')
          : Uint8Array.from(atob(genericBase64), (m) => m.charCodeAt(0))
      )
    }
    return new LZ4Wasm(_cachedGenericModule)
  }
}

module.exports = LZ4
