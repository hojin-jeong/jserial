const storage = new Map()
const BaseFrameProcessor = require('../stream')

const loadStructures = (namespace) => {
  return storage.get(namespace) || null
}

const saveStructures = (namespace, data) => {
  storage.set(namespace, data)
}

class FrameStream {
  #processor
  #serializer
  #reader
  #writer
  #readBuffer = []
  #readBufferHead = 0
  #readResolvers = []
  #readResolversHead = 0
  #reading = false

  constructor(serializer, readable, writable) {
    this.#serializer = serializer
    this.#processor = new BaseFrameProcessor(serializer)
    this.#reader = readable.getReader()
    this.#writer = writable.getWriter()

    this.#startReading()
  }

  #_drainResolvers(value) {
    while (this.#readResolvers.length > this.#readResolversHead) {
      const resolve = this.#readResolvers[this.#readResolversHead]
      this.#readResolvers[this.#readResolversHead++] = undefined
      resolve(value)
    }
    this.#readResolvers.length = 0
    this.#readResolversHead = 0
  }

  async #startReading() {
    this.#reading = true
    try {
      while (this.#reading) {
        const { value, done } = await this.#reader.read()
        if (done) {
          this.#_drainResolvers(null)
          break
        }

        const frames = this.#processor.processChunk(value)
        for (let i = 0; i < frames.length; i++) {
          const frame = frames[i]
          if (this.#readResolvers.length > this.#readResolversHead) {
            const resolve = this.#readResolvers[this.#readResolversHead]
            this.#readResolvers[this.#readResolversHead++] = undefined
            if (this.#readResolversHead === this.#readResolvers.length) {
              this.#readResolvers.length = 0
              this.#readResolversHead = 0
            } else if (this.#readResolversHead > 1000) {
              this.#readResolvers = this.#readResolvers.slice(this.#readResolversHead)
              this.#readResolversHead = 0
            }
            resolve(frame)
          } else {
            this.#readBuffer.push(frame)
          }
        }
      }
    } catch (err) {
      // Handle stream errors
      this.#_drainResolvers(null)
    }
  }

  async read() {
    if (this.#readBuffer.length > this.#readBufferHead) {
      const frame = this.#readBuffer[this.#readBufferHead]
      this.#readBuffer[this.#readBufferHead++] = undefined
      if (this.#readBufferHead === this.#readBuffer.length) {
        this.#readBuffer.length = 0
        this.#readBufferHead = 0
      } else if (this.#readBufferHead > 1000) {
        this.#readBuffer = this.#readBuffer.slice(this.#readBufferHead)
        this.#readBufferHead = 0
      }
      return frame
    }
    return new Promise(resolve => {
      this.#readResolvers.push(resolve)
    })
  }

  async write(data) {
    const encoded = this.#serializer.serialize(data)
    await this.#writer.write(encoded)
  }

  /**
   * Write multiple messages as frames in batch (more efficient than multiple write() calls)
   * @param {Array} dataArray - Array of data objects to write
   * @returns {Promise<void>}
   */
  async writeV(dataArray) {
    if (!dataArray || dataArray.length === 0) return
    if (dataArray.length === 1) return this.write(dataArray[0])

    const BATCH_SIZE = 65536
    let batch = new Uint8Array(BATCH_SIZE)
    let pos = 0

    for (let i = 0; i < dataArray.length; i++) {
      const encoded = this.#serializer.serializeView(dataArray[i])
      if (encoded instanceof Error) throw encoded
      const len = encoded.length

      if (pos + len > batch.length) {
        if (len > BATCH_SIZE) {
          const owned = encoded.slice()
          if (pos > 0) {
            const flushBuf = batch.subarray(0, pos)
            batch = new Uint8Array(BATCH_SIZE)
            pos = 0
            await this.#writer.write(flushBuf)
          }
          await this.#writer.write(owned)
          continue
        }
        const nextBatch = new Uint8Array(BATCH_SIZE)
        nextBatch.set(encoded, 0)
        const flushBuf = pos > 0 ? batch.subarray(0, pos) : null
        batch = nextBatch
        pos = len
        if (flushBuf) {
          await this.#writer.write(flushBuf)
        }
        continue
      }

      batch.set(encoded, pos)
      pos += len
    }

    if (pos > 0) {
      await this.#writer.write(batch.subarray(0, pos))
    }
  }

  close() {
    this.#reading = false
    this.#reader.releaseLock()
    this.#writer.releaseLock()
  }
}

module.exports = {
  loadStructures,
  saveStructures,
  FrameStream
}
