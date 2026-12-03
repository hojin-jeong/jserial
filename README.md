# jserial

[![GitHub](https://img.shields.io/github/license/hojin-jeong/jserial)](https://github.com/hojin-jeong/jserial/blob/master/license.md)
[![npm](https://img.shields.io/npm/v/jserial)](https://badge.fury.io/js/jserial)

> Compressed and Fast JSON Serializer

### Using Libraries

> [msgpackr](https://github.com/kriszyp/msgpackr) - MessagePack serialization  
> [lz4_flex](https://github.com/PSeitz/lz4_flex) (Rust -> WASM, SIMD with generic fallback) - LZ4 compression  
> [zstd](https://github.com/gyscos/zstd-rs) (Rust -> WASM, optional `jserial/zstd` subpath) - Zstd compression  
> *WASM memory layout inspired by [@evan/wasm](https://github.com/evanwashere/wasm)*

# Quick Start

## Installation

```shell
npm install jserial --save
# or
yarn add jserial
```

## Browser Support

This library is compatible with modern browsers and module bundlers (Webpack, Rspack, Vite, etc.).
It handles platform-specific dependencies internally and automatically falls back to `Uint8Array` when `Buffer` is unavailable, so no Node.js `Buffer` polyfill is required.

Simply import and use it in your project:

```javascript
import JsonSerializer from 'jserial';

const serializer = new JsonSerializer();
// ...
```

## Basic Usage

```javascript
const JSONSerializer = require("jserial");
const serializer = new JSONSerializer();

const json = {
  hello: "world",
};
const serialized = serializer.serialize(json);
const deserialized = serializer.deserialize(serialized);
if (deserialized instanceof Error) {
  // Deserialize Error
}
```

## Zero-Copy API

Use the view variants to avoid extra buffer copies:

```javascript
const JsonSerializer = require("jserial")
const serializer = new JsonSerializer()

const data = { hello: "world", numbers: [1, 2, 3] }

// Returns a Uint8Array view into WASM memory; copy before the next serialize*()/deserialize*() call.
const view = serializer.serializeView(data)
// const copy = Buffer.from(view) // or new Uint8Array(view) in browsers

const result = serializer.deserializeView(view)
console.log(result) // { hello: "world", numbers: [1, 2, 3] }
```

> **Lifetime**: `serializeView()` shares WASM memory and is overwritten on the next `serialize*()` or `deserialize*()` call.
>
> **Binary fields (`copyBuffers`)**: By default `JsonSerializer` leaves msgpackr's `copyBuffers` unset (`false`), so decoded binary fields (`Buffer`/`Uint8Array`) inside `deserialize()`/`deserializeView()` results alias WASM memory until the next call. Pass `new JsonSerializer({ options: { copyBuffers: true } })` if you retain decoded binary fields across calls. `FrameStream` and `BlockFrameStream` default to `copyBuffers: true`.

## Msgpack Custom Extension
```javascript
const JSONSerializer = require("jserial");
class CustomClass {}
JSONSerializer.addExtension({
    Class: CustomClass,
    type: 1, // 1 ~ 100
    write(instance) {
        return instance.customData;
    },
    read(data) {
        const customClass = new CustomClass();
        customClass.customData = data;
        return customClass;
    }
});
```

## Using Msgpackr Dictionary

```javascript
const JSONSerializer = require("jserial");
const serializer = new JSONSerializer("namespace");
// or
const serializer = new JSONSerializer({ namespace: "namespace" });

const json = {
  hello: "world",
};
const serialized = serializer.serializeWithDictionary(json);
const deserialized = serializer.deserializeWithDictionary(serialized);
```

## Stream Framing

For TCP sockets, WebSockets, or other stream-based communication, use `FrameStream` to handle message framing automatically. `FrameStream` defaults to `copyBuffers: true` for decoded binary fields unless `options.copyBuffers` is explicitly set on the `JsonSerializer` instance.

### Node.js (Native Streams)

```javascript
const JsonSerializer = require("jserial");
const net = require("net");

const serializer = new JsonSerializer();
const socket = net.connect({ port: 8080 });

const frame = JsonSerializer.createFrameStream(serializer, socket);

const message = await frame.read();
await frame.write({ hello: "world" });
await frame.writeV([
  { id: 1, data: "first" },
  { id: 2, data: "second" },
  { id: 3, data: "third" },
]);
```

### Browser (WhatWG Streams)

```javascript
import JsonSerializer from "jserial";

const serializer = new JsonSerializer();
const frame = JsonSerializer.createFrameStream(serializer, readable, writable);

const message = await frame.read();
await frame.write({ hello: "world" });
await frame.writeV([obj1, obj2, obj3]);

frame.close();
```

### API Reference

| Method | Description |
| :--- | :--- |
| `JsonSerializer.createFrameStream(serializer, stream)` | Create FrameStream for Node.js duplex stream |
| `JsonSerializer.createFrameStream(serializer, readable, writable)` | Create FrameStream for Browser streams |
| `frame.read()` | Read next deserialized message (Promise) |
| `frame.readV(count)` | Read multiple messages in batch (`Promise<Array>`, **Node.js only**) |
| `frame.write(data)` | Write single message (Promise) |
| `frame.writeV(dataArray)` | Write multiple messages in batch (Promise) |
| `frame.unwrap()` | Get underlying stream (**Node.js only**) |
| `frame.close()` | Release stream resources (**Browser only**) |
| `serializeView(data)` | Return Uint8Array view into WASM memory without copying |
| `deserializeView(buffer)` | Deserialize from Uint8Array directly (same fast path as `deserialize`) |
| `serializer.destroy()` | Free WASM buffers owned by the `JsonSerializer` instance |
| `JsonSerializer.isNativeAccelerationEnabled` | Whether `msgpackr-extract` native acceleration is active |

## Benchmark

```bash
Node Version: v24.20.0
Benchmark JSON Size: 438,376 bytes (2,450 structured records)
```

### Node.js (`msgpackr-extract` enabled, `isNativeAccelerationEnabled: true`)

| Library              |      Size |   Ratio |  Serialize | Deserialize |
| :------------------- | --------: | ------: | ---------: | ----------: |
| JSON.stringify       | 438,376 B | 100.00% |    1.15 ms |     2.09 ms |
| Msgpackr             | 201,677 B |  46.01% |    1.11 ms |     0.54 ms |
| JSON + Gzip          |  24,424 B |   5.57% |    3.30 ms |     2.43 ms |
| JSON + Brotli        |  11,542 B |   2.63% |  689.50 ms |     2.47 ms |
| JSON + Zstd (Native) |  24,938 B |   5.69% |    1.65 ms |     2.29 ms |
| JSON + Inflate       |  24,412 B |   5.57% |    3.25 ms |     2.45 ms |
| **jserial**          |  49,712 B |  11.34% |    1.28 ms | **0.60 ms** |
| **jserial (view)**   |  49,712 B |  11.34% |    1.20 ms | **0.60 ms** |

### Pure-JS Mode (`isNativeAccelerationEnabled: false`, Browser / no native addon)

| Library            |      Size |   Ratio | Serialize | Deserialize |
| :----------------- | --------: | ------: | --------: | ----------: |
| Msgpackr           | 201,677 B |  46.01% |   1.14 ms |     0.95 ms |
| **jserial**        |  49,712 B |  11.34% |   1.22 ms | **0.96 ms** |
| **jserial (view)** |  49,712 B |  11.34% |   1.22 ms | **0.96 ms** |

### Summary
* **Compression**: `jserial` compresses to 11.34% of raw JSON (4x smaller than Msgpackr) without Brotli/Gzip encode cost.
* **Deserialization**: 3.5x faster than `JSON.parse` with `msgpackr-extract` (0.60 ms vs 2.09 ms) and ~2.0x faster in pure-JS mode (0.96 ms vs 1.95 ms).
* **Serialization**: `jserial (view)` matches `JSON.stringify` (1.20 ms vs 1.15 ms) while outperforming `JSON + Zstd` (1.65 ms) and `JSON + Gzip` (3.30 ms).

## BlockFrameStream

`BlockFrameStream` batches multiple messages into a single LZ4-compressed block using msgpackr sequential structures, reducing wire size at the cost of a buffering interval.

**Wire format**: `[4B decompressed_len][4B compressed_len][LZ4(sequential msgpack...)]`

```javascript
const JsonSerializer = require("jserial");
const net = require("net");

const socket = net.connect({ port: 8080 });

const frame = JsonSerializer.createBlockFrameStream(socket, {
  blockSize: 64 * 1024,  // flush threshold in bytes (default: 64KB)
  flushInterval: 10,     // idle flush timeout in ms (0 disables)
  packrOptions: {},      // forwarded to msgpackr Packr/Unpackr
});

await frame.write({ id: 1, action: "update" });
await frame.writeV([{ id: 2 }, { id: 3 }]);
await frame.flush();

const messages = await frame.readV(100);
frame.destroy();
```

### Configuration

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `blockSize` | `number` | `65536` | Flush threshold in bytes. Smaller = lower latency, less compression. |
| `flushInterval` | `number` | `10` | Auto-flush idle timeout (ms). `0` disables timer flushing. |
| `packrOptions` | `object` | `{}` | Options forwarded to msgpackr `Packr`/`Unpackr` (`Unpackr` defaults to `copyBuffers: true`; pass `{ copyBuffers: false }` to override). |

### BlockFrameStream vs FrameStream (1000 msgs)

Measured on Node v24.20.0 (`native=true`; pure-JS mode shows `FrameStream` write `3.31 ms` / readV `1.56 ms` vs `BlockFrameStream` write `1.17 ms` / readV `0.53 ms`):

| Metric | FrameStream | BlockFrameStream |
| :--- | :--- | :--- |
| Write (1000 msgs) | 3.38 ms | **1.18 ms** (2.86x faster) |
| `readV(1000)` | 1.48 ms | **0.50 ms** (2.96x faster) |
| `read()` × 1000 | 1.57 ms | **0.59 ms** (2.66x faster) |
| Wire size per message | 121.3 B | **19.4 B** (84.0% smaller) |

> **Tip**: Use `readV(count)` with `BlockFrameStream` when reading batches to avoid creating `count` individual `Promise`s. Individual `read()` still waits for the entire block to arrive and decompress before returning the first message.

### BlockFrameStream API

| Method | Description |
| :--- | :--- |
| `JsonSerializer.createBlockFrameStream(stream, options)` | Create a BlockFrameStream |
| `frame.write(data)` | Write one message to buffer (Promise) |
| `frame.writeV(dataArray)` | Write multiple messages in batch (Promise) |
| `frame.read()` | Read next message (Promise) |
| `frame.readV(count)` | Read `count` messages in one batch with a single Promise (`Promise<Array>`) |
| `frame.flush()` | Force compress and send buffered messages (Promise) |
| `frame.destroy()` | Release WASM buffers and stream resources |
| `frame.unwrap()` | Return underlying Node.js stream |

## Optional Zstd API

Assemble pre-serialized MessagePack `Uint8Array` parts into a single standard JSerial frame and compress it once with Zstd:

```javascript
const { encodePackedParts } = require("jserial/zstd");

// Returns an independent Uint8Array, or undefined if out of supported size range / ratio
const zstdFrame = encodePackedParts(msgpackParts);
if (!zstdFrame) {
  // Fall back to regular serialization
}
```

> **Decoding**: The format of `serialize()` and `deserialize()` is unchanged. Decompress the outer Zstd frame first, then pass the result to `deserialize()`.
