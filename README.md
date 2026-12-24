# jserial

[![GitHub](https://img.shields.io/github/license/hojin-jeong/jserial)](https://github.com/hojin-jeong/jserial/blob/master/license.md)
[![npm](https://img.shields.io/npm/v/jserial)](https://badge.fury.io/js/jserial)

> Compressed JSON Serializer

Node.js, Bun, browsers, and Go use the same Rust core as WebAssembly. Go runs the WASM with [wazero](https://github.com/tetratelabs/wazero); Rust uses the core directly. The JavaScript API is unchanged, including dictionaries, streams, and `jserial/lz4`. It reads and writes data compatible with jserial 0.2.8. Compressed bytes can differ between environments and versions; compare the decoded values, not the bytes.

- [JavaScript quick start](#quick-start)
- [Go](#go)
- [Rust](#rust)
- [Types across languages](#types-across-languages)

### Using Libraries

> [lz4_flex](https://github.com/PSeitz/lz4_flex) - LZ4 compression in the Rust core  
> [msgpackr](https://github.com/kriszyp/msgpackr) - loaded on demand for [msgpackr-specific APIs](#msgpack-custom-extension)  
> [zstd](https://github.com/gyscos/zstd-rs) (Rust -> WASM, optional `jserial/zstd` subpath) - Zstd compression  
> *WASM memory layout inspired by [@evan/wasm](https://github.com/evanwashere/wasm)*

# Quick Start

## Installation

Use Node.js 20 or later, or Bun. The WASM core requires fixed-width WebAssembly SIMD (`simd128`). There is no fallback. If the core cannot load, jserial reports `jserial requires WebAssembly SIMD (simd128)`.

```shell
npm install jserial --save
# or
yarn add jserial
```

## Browser Support

The minimum browser versions for fixed-width WASM SIMD are Chrome 91, Edge 91, Firefox 89, and Safari 16.4 (including iOS Safari 16.4), according to [MDN browser compatibility data for fixed-width SIMD](https://github.com/mdn/browser-compat-data/blob/main/webassembly/fixed-width-SIMD.json). Bundle the package for the browser with a module bundler such as Webpack, Rspack, or Vite. No Node.js `Buffer` polyfill is required; jserial uses `Uint8Array` when `Buffer` is unavailable.

```javascript
import JsonSerializer from 'jserial';

const serializer = new JsonSerializer();
console.log(serializer.deserialize(serializer.serialize({ hello: 'world' })));
```

## Basic Usage

```javascript
const JSONSerializer = require("jserial");
const serializer = new JSONSerializer();

const json = {
  hello: "world",
};
const serialized = serializer.serialize(json);
if (serialized instanceof Error) throw serialized;
const deserialized = serializer.deserialize(serialized);
if (deserialized instanceof Error) throw deserialized;
console.log(deserialized); // { hello: 'world' }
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
> **Binary fields (`copyBuffers`)**: By default, decoded binary fields (`Buffer`/`Uint8Array`) from `deserialize()` or `deserializeView()` can share WASM memory until the next call. Pass `new JsonSerializer({ options: { copyBuffers: true } })` if you retain decoded binary fields across calls. `FrameStream` and `BlockFrameStream` default to `copyBuffers: true`.

## Msgpack Custom Extension

Use `write` and `read` to round-trip a custom class:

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

const serializer = new JSONSerializer();
const value = new CustomClass();
value.customData = { hello: 'world' };
const result = serializer.deserialize(serializer.serialize(value));
console.log(result instanceof CustomClass, result.customData); // true { hello: 'world' }
```

The `unpack` extension callback receives the extension's payload. Its `readAt` argument is not available; calling it throws an error.

jserial loads `msgpackr` only when you use a msgpackr-specific API: `defaultPacker`, `dictionaryPacker`, `serializeTo` or `deserializeTo` with a caller-supplied packer, `isNativeAccelerationEnabled`, options that only msgpackr implements, or extension features that use the msgpackr packing API. The default serializer, dictionaries, and streams do not load it.

## Using a Dictionary

Use the same namespace to encode and decode dictionary frames. The constructor also accepts an options object with a `namespace` field.

```javascript
const JSONSerializer = require("jserial");
const serializer = new JSONSerializer("namespace");

const json = {
  hello: "world",
};
const serialized = serializer.serializeWithDictionary(json);
if (serialized instanceof Error) throw serialized;
const deserialized = serializer.deserializeWithDictionary(serialized);
if (deserialized instanceof Error) throw deserialized;
console.log(deserialized); // { hello: 'world' }
```

## Stream Framing

For TCP sockets, WebSockets, or other stream-based communication, use `FrameStream` to handle message framing automatically. `FrameStream` defaults to `copyBuffers: true` for decoded binary fields unless `options.copyBuffers` is explicitly set on the `JsonSerializer` instance.

### Node.js (Native Streams)

This example loops frames back through a `PassThrough`. For a network connection, pass your socket instead.

```javascript
import JsonSerializer from "jserial";
import { PassThrough } from "node:stream";

const serializer = new JsonSerializer();
const stream = new PassThrough();
const frame = JsonSerializer.createFrameStream(serializer, stream);

await frame.write({ hello: "world" });
console.log(await frame.read()); // { hello: 'world' }
await frame.writeV([{ id: 1 }, { id: 2 }]);
console.log(await frame.readV(2)); // [{ id: 1 }, { id: 2 }]
stream.destroy();
```

### Browser (WHATWG Streams)

Pass the readable and writable ends of your transport. This example loops frames back through a `TransformStream`:

```javascript
import JsonSerializer from "jserial";

const serializer = new JsonSerializer();
const { readable, writable } = new TransformStream();
const frame = JsonSerializer.createFrameStream(serializer, readable, writable);

await frame.write({ hello: "world" });
console.log(await frame.read()); // { hello: 'world' }
await frame.writeV([{ id: 1 }, { id: 2 }]);
console.log(await frame.read(), await frame.read()); // { id: 1 } { id: 2 }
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
| `deserializeView(buffer)` | Deserialize directly from a Uint8Array |
| `serializer.destroy()` | Free WASM buffers owned by the `JsonSerializer` instance |
| `JsonSerializer.isNativeAccelerationEnabled` | Whether `msgpackr-extract` native acceleration is active for msgpackr, not for the WASM core |

## BlockFrameStream

On Node.js streams, `BlockFrameStream` batches multiple messages into a single LZ4-compressed block. It shares MessagePack structures across blocks and may wait for the next flush before sending buffered messages.

**Wire format**: `[4B decompressed_len][4B compressed_len][LZ4(sequential msgpack...)]`

```javascript
import JsonSerializer from "jserial";
import { PassThrough } from "node:stream";

const stream = new PassThrough();
const frame = JsonSerializer.createBlockFrameStream(stream, {
  blockSize: 64 * 1024,  // flush threshold in bytes (default: 64KB)
  flushInterval: 10,     // idle flush timeout in ms (0 disables)
});

await frame.write({ id: 1, action: "update" });
await frame.writeV([{ id: 2 }, { id: 3 }]);
await frame.flush();

console.log(await frame.readV(3)); // [{ id: 1, action: 'update' }, { id: 2 }, { id: 3 }]
frame.destroy();
```

### Configuration

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `blockSize` | `number` | `65536` | Flush threshold in bytes. Smaller = lower latency, less compression. |
| `flushInterval` | `number` | `10` | Auto-flush idle timeout (ms). `0` disables timer flushing. |
| `packrOptions` | `object` | `{}` | `copyBuffers` defaults to `true`. The core handles `copyBuffers`; any other key selects the msgpackr-backed stream and forwards the options to `Packr`/`Unpackr`. |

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

## Go

Use Go 1.24 or later and a local checkout of this repository. In your application's Go module, add the dependency and point it to the checkout's `go/` directory. This is a local module, not a published Go package.

```sh
go mod edit -require=github.com/hojin-jeong/jserial/go@v0.0.0
go mod edit -replace=github.com/hojin-jeong/jserial/go=/path/to/jserial/go
```

Save this as `main.go` and run `go mod tidy`, then `go run .` from your application directory. The Go module embeds the WASM file; you do not need Node.js or a Rust build to use it.

```go
package main

import (
    "fmt"
    "log"

    "github.com/hojin-jeong/jserial/go"
)

func main() {
    codec, err := jserial.New()
    if err != nil {
        log.Fatal(err)
    }
    defer codec.Close()

    frame, err := codec.Encode(map[string]any{"hello": "world"})
    if err != nil {
        log.Fatal(err)
    }
    value, err := codec.Decode(frame)
    if err != nil {
        log.Fatal(err)
    }
    fmt.Println(value) // map[hello:world]

    frame, err = codec.EncodeJSON([]byte(`{"hello":"world"}`))
    if err != nil {
        log.Fatal(err)
    }
    text, err := codec.DecodeJSON(frame)
    if err != nil {
        log.Fatal(err)
    }
    fmt.Println(string(text)) // {"hello":"world"}
}
```

Use `codec.Marshal(value)` and `codec.Unmarshal(frame, &value)` to work with structs through `encoding/json`.

## Rust

Add the crate from a local checkout to your application's `Cargo.toml`. The crate is not published on crates.io. Use Rust 1.97.1, the repository's pinned toolchain. The example uses `serde_json` for the JSON text round trip.

```toml
[dependencies]
jserial = { path = "/path/to/jserial/src/core" }
serde_json = "1"
```

Save this as `src/main.rs` and run `cargo +1.97.1 run`:

```rust
use jserial::{Codec, Value};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut codec = Codec::new();
    let value = Value::String("hello".into());
    let frame = codec.encode(&value)?;
    assert_eq!(codec.decode(&frame)?, value);

    let json: serde_json::Value = serde_json::from_str(r#"{"hello":"world"}"#)?;
    let frame = codec.encode_from(&json)?;
    let decoded: serde_json::Value = codec.decode_to(&frame)?;
    println!("{}", serde_json::to_string(&decoded)?); // {"hello":"world"}
    Ok(())
}
```

`encode_from` and `decode_to` use JSON text and also work with Serde types. Use `Codec::encode` and `Codec::decode` when you need to preserve types such as Date or Set. The Rust value API rejects more than 1,024 levels of nesting on encode or decode. JavaScript does not have this limit.

## Types Across Languages

Plain frames from JavaScript, Go, and Rust can carry JSON values, dates, BigInt, Set, and binary. Use string keys for objects. Here is what the Go and Rust value APIs return when they decode a frame:

| JavaScript | Go | Rust (`Value`) |
| :--- | :--- | :--- |
| `null` | `nil` | `Null` |
| `boolean` | `bool` | `Bool(bool)` |
| `number` | `float64` | `Number(f64)` |
| `string` | `string` | `String(String)` |
| Array | `[]any` | `Array(Vec<Value>)` |
| Object | `map[string]any` | `Object(Vec<(String, Value)>)` |
| `Date` | `time.Time` (UTC, millisecond precision) | `Date(f64)` (Unix milliseconds) |
| `BigInt` | `*big.Int` | `BigInt(jserial::BigInt)` |
| `Set` | `jserial.Set` | `Set(Vec<Value>)` |
| `Buffer` / `Uint8Array` | `[]byte` | `Bytes(Vec<u8>)` |
| `undefined` | `jserial.Undefined{}` | `Undefined` |

- **Integers:** Go `Encode` sends integers outside `[-2^53, 2^53]` as BigInt. Go `EncodeJSON` and Rust `encode_from` do the same for JSON integer literals. In the Rust value API, use `Value::BigInt` for large integers: `Value::Number` already holds an `f64` and cannot recover lost precision.
- **JSON text:** On decode, dates become ISO strings, BigInt becomes an integer literal, Set becomes an array, and binary becomes a base64 string. `undefined` is omitted from objects and becomes `null` in arrays or at the root. Non-finite numbers become `null`. JSON text does not carry the original types; for example, re-encoding an ISO string encodes a string, not a Date. Use the value APIs when your JSON parser would round a large integer.
- **JS-only types:** Go and Rust report errors for `RegExp`, `Error`, typed arrays other than `Uint8Array`, `ArrayBuffer`, `DataView`, and custom class extensions. The common date type is a valid Date; Go's value API rejects invalid dates.
- **Object keys:** Go `Encode` returns an error if replacing invalid UTF-8 makes two map keys equal. `__proto__` is outside the cross-language guarantee. Go and Rust keep it; JavaScript decodes it as `__proto_`, as 0.2.8 does. If both keys are in one object, JavaScript keeps the entry written last, without an error.

## Benchmark

From the repository, run the following with Node.js 26 and the project's dependencies installed. It prints the Node version and JSON input size, serialization tables for 2,450 structured records, and a 1,000-message `BlockFrameStream` vs `FrameStream` comparison. Both sets of tables cover `msgpackr-extract` enabled and disabled.

```sh
node bench/readme.mjs
```

BENCHMARK_TABLES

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
