const Utility = require('./utility')
const STREAM_UNPACKER = Symbol.for('jserial.streamUnpacker')

class BaseFrameProcessor {
    #chunks = []
    #totalLen = 0
    #expectedSize = 0
    #ownedSingle = false
    #serializer
    #unpacker = null
    #minHeaderSize = 2

    /** Maximum allowed frame payload size (64MB) */
    static MAX_FRAME_SIZE = 64 * 1024 * 1024

    constructor(serializer) {
        this.#serializer = serializer
        if (serializer && typeof serializer[STREAM_UNPACKER] === 'function' && typeof serializer.deserializeTo === 'function') {
            this.#unpacker = serializer[STREAM_UNPACKER]()
        }
    }

    /**
     * Parse jserial header: [n0][n1][s0...][s1...][data]
     * Returns totalSize or null if incomplete
     */
    parseHeader(buffer, offset = 0) {
        const avail = buffer.length - offset
        if (avail < this.#minHeaderSize) {
            return null
        }

        // n0 = size of s0 (unused), n1 = size of s1 (data size)
        const n0 = buffer[offset]
        const n1 = buffer[offset + 1]

        // Check if we have enough bytes for the size headers
        if (avail < 2 + n0 + n1) {
            return null
        }

        // Skip s0, read s1 (data size)
        const s1Idx = offset + 2 + n0
        const dataSize = Utility.readUIntBE(buffer, s1Idx, n1)
        const MAX_FRAME_SIZE = BaseFrameProcessor.MAX_FRAME_SIZE
        if (dataSize > MAX_FRAME_SIZE) {
            throw new RangeError(`Frame payload too large: ${dataSize} bytes (max ${MAX_FRAME_SIZE})`)
        }

        return 2 + n0 + n1 + dataSize
    }

    #_byteAt(idx) {
        let pos = 0
        for (let i = 0; i < this.#chunks.length; i++) {
            const c = this.#chunks[i]
            if (idx < pos + c.length) return c[idx - pos]
            pos += c.length
        }
        return 0
    }

    #_peekHeaderSize() {
        if (this.#totalLen < this.#minHeaderSize) return 0
        const c0 = this.#chunks[0]
        if (c0.length >= 2) {
            const n0 = c0[0]
            const n1 = c0[1]
            const hdrLen = 2 + n0 + n1
            if (this.#totalLen < hdrLen) return 0
            if (c0.length >= hdrLen) {
                return this.parseHeader(c0, 0)
            }
        }
        const n0 = this.#_byteAt(0)
        const n1 = this.#_byteAt(1)
        const hdrLen = 2 + n0 + n1
        if (this.#totalLen < hdrLen) return 0
        let dataSize = 0
        const s1Idx = 2 + n0
        for (let i = 0; i < n1; i++) {
            dataSize = (dataSize * 256) + this.#_byteAt(s1Idx + i)
        }
        const MAX_FRAME_SIZE = BaseFrameProcessor.MAX_FRAME_SIZE
        if (dataSize > MAX_FRAME_SIZE) {
            throw new RangeError(`Frame payload too large: ${dataSize} bytes (max ${MAX_FRAME_SIZE})`)
        }
        return hdrLen + dataSize
    }

    /**
     * Flatten chunks into a single buffer
     * Returns the flattened buffer
     */
    #_flatten() {
        if (this.#chunks.length === 0) {
            return new Uint8Array(0)
        }
        if (this.#chunks.length === 1) {
            return this.#chunks[0]
        }
        const result = Utility.concat(this.#chunks)
        this.#chunks = [result]
        this.#ownedSingle = true
        return result
    }

    /**
     * Process incoming chunk, extract complete frames
     * Returns array of deserialized objects
     */
    processChunk(chunk) {
        // Fast-path: if chunks is empty and new chunk alone contains all data, use directly
        if (chunk && this.#chunks.length === 0) {
            const frames = []
            let offset = 0

            while (offset + this.#minHeaderSize <= chunk.length) {
                const totalSize = this.parseHeader(chunk, offset)

                if (!totalSize) {
                    // Incomplete header, wait for more data
                    break
                }

                if (offset + totalSize > chunk.length) {
                    // Incomplete frame, wait for more data
                    break
                }

                // Extract complete frame
                const frameBuffer = chunk.subarray(offset, offset + totalSize)
                const deserialized = this.#unpacker
                    ? this.#serializer.deserializeTo(this.#unpacker, frameBuffer)
                    : this.#serializer.deserializeView(frameBuffer)

                if (deserialized instanceof Error) {
                    throw deserialized
                }
                frames.push(deserialized)

                offset += totalSize
            }

            // If there's leftover, store it
            if (offset < chunk.length) {
                const remainLen = chunk.length - offset
                const leftover = new Uint8Array(remainLen)
                leftover.set(chunk.subarray(offset))
                this.#chunks = [leftover]
                this.#totalLen = remainLen
                this.#ownedSingle = true
                this.#expectedSize = 0
            }

            return frames
        }

        // Normal path: accumulate chunks without flattening until a full frame is available
        if (chunk && chunk.length > 0) {
            this.#chunks.push(chunk)
            this.#totalLen += chunk.length
        }

        if (this.#expectedSize === 0) {
            this.#expectedSize = this.#_peekHeaderSize()
        }
        if (this.#expectedSize === 0 || this.#totalLen < this.#expectedSize) {
            return []
        }

        const frames = []
        const isOwned = this.#chunks.length > 1 || this.#ownedSingle
        const buffer = this.#_flatten()
        let offset = 0

        while (offset + this.#minHeaderSize <= buffer.length) {
            const totalSize = this.parseHeader(buffer, offset)

            if (!totalSize) {
                // Incomplete header, wait for more data
                break
            }

            if (offset + totalSize > buffer.length) {
                // Incomplete frame, wait for more data
                break
            }

            // Extract complete frame
            const frameBuffer = buffer.subarray(offset, offset + totalSize)
            const deserialized = this.#unpacker
                ? this.#serializer.deserializeTo(this.#unpacker, frameBuffer)
                : this.#serializer.deserializeView(frameBuffer)

            if (deserialized instanceof Error) {
                throw deserialized
            }
            frames.push(deserialized)

            offset += totalSize
        }

        // Handle remaining data - copy into fresh Uint8Array to break slab reference unless already owned at offset 0
        if (offset < buffer.length) {
            if (offset === 0 && isOwned) {
                this.#chunks = [buffer]
                this.#totalLen = buffer.length
                this.#ownedSingle = true
            } else {
                const remainLen = buffer.length - offset
                const leftover = new Uint8Array(remainLen)
                leftover.set(buffer.subarray(offset))
                this.#chunks = [leftover]
                this.#totalLen = remainLen
                this.#ownedSingle = true
            }
            this.#expectedSize = 0
        } else {
            this.#chunks = []
            this.#totalLen = 0
            this.#ownedSingle = false
            this.#expectedSize = 0
        }

        return frames
    }
}

module.exports = BaseFrameProcessor
