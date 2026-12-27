const HAS_BUFFER = typeof Buffer !== 'undefined' && typeof Buffer.from === 'function'

class Utility {
  // Copy into a Buffer that owns its whole ArrayBuffer, without clearing it first.
  static copyToBuffer (uint8Array) {
    if (HAS_BUFFER) {
      const out = Buffer.allocUnsafeSlow(uint8Array.length)
      out.set(uint8Array)
      return out
    }
    return uint8Array.slice()
  }

  static toBuffer (uint8Array) {
    if (HAS_BUFFER) {
      return Buffer.from(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength)
    }
    return uint8Array
  }
}

module.exports = Utility