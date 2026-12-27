# jserial

[![GitHub](https://img.shields.io/github/license/hojin-jeong/jserial)](https://github.com/hojin-jeong/jserial/blob/master/license.md)
[![npm](https://img.shields.io/npm/v/jserial)](https://badge.fury.io/js/jserial)

> Compressed JSON Serializer

Serialize a value to a compressed frame and read it back in Node.js, Bun, a browser, Go, or Rust. The JavaScript API still includes dictionaries, streams, and raw LZ4 via `jserial/lz4`, and reads and writes data compatible with jserial 0.2.8. For Go and Rust, exchange plain frames using the [common types](#types-across-languages). Compressed bytes can differ between environments and versions; compare the decoded values, not the bytes.

- [JavaScript quick start](#quick-start)
- [Go](#go)
- [Rust](#rust)
- [Types across languages](#types-across-languages)

### Using Libraries

> [lz4_flex](https://github.com/PSeitz/lz4_flex) - LZ4 compression in the Rust core  
> [msgpackr](https://github.com/kriszyp/msgpackr) - loaded on demand for [msgpackr-specific APIs](#when-msgpackr-loads)  
> [zstd](https://github.com/gyscos/zstd-rs) (Rust -> WASM, optional `jserial/zstd` subpath) - Zstd compression  
> *WASM memory layout inspired by [@evan/wasm](https://github.com/evanwashere/wasm)*

# Quick Start

## Installation

Use Node.js 20 or later, or Bun. The WASM core requires fixed-width WebAssembly SIMD (`simd128`). There is no fallback. If the core cannot load, jserial reports an error whose message starts with `jserial requires WebAssembly SIMD (simd128)`.

To use the npm release in an application:

```shell
npm install jserial --save
# or
yarn add jserial
```

To use this checkout instead of the registry release, run `npm install /path/to/jserial --install-links` from your application directory. This installs the checkout as a package rather than linking to it.

## Browser Support

The minimum browser versions for fixed-width WASM SIMD are Chrome 91, Edge 91, Firefox 89, and Safari 16.4 (including iOS Safari 16.4), according to [MDN browser compatibility data for fixed-width SIMD](https://github.com/mdn/browser-compat-data/blob/main/webassembly/fixed-width-SIMD.json). Use a bundler that honors the package's `browser` field. No Node.js `Buffer` polyfill is required for the default API; jserial uses `Uint8Array` when `Buffer` is unavailable.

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

`serialize()` and `deserialize()` return an `Error` for some failures instead of throwing it, so check the result as the examples do. `deserialize()` returns an `Error` for a buffer that is not a `Uint8Array` of at least two bytes, a frame with a bad header, or failed decompression. It throws when the frame needs shared structures that are not loaded, and when the MessagePack data is malformed.

## Zero-Copy API

`serialize()` returns an independent `Buffer` (or `Uint8Array` when `Buffer` is unavailable). To avoid copying the output, use `serializeView()`:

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

> **Lifetime**: Treat a `serializeView()` result as valid only until the next `serialize*()` or `deserialize*()` call on the same serializer. Copy it first if you need to keep it. `copyBuffers` does not change the lifetime of this view.
>
> **Binary fields (`copyBuffers`)**: `deserializeView()` behaves like `deserialize()`. Treat decoded binary fields (`Buffer`/`Uint8Array`) as valid only until the next `serialize*()` or `deserialize*()` call on the same serializer, even with options that select msgpackr. This is the same limit as in 0.2.8. To keep the bytes, copy the fields before the next call or pass `new JsonSerializer({ options: { copyBuffers: true } })`. Both stream APIs copy decoded binary fields by default; see [Stream Framing](#stream-framing) and [BlockFrameStream](#blockframestream) for their rules.

## Msgpack Custom Extension

Use `write` and `read` to round-trip a custom class:

```javascript
const JSONSerializer = require("jserial");
class CustomClass {}
JSONSerializer.addExtension({
    Class: CustomClass,
    type: 1,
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

Register the same extension on both sides. `write` returns a value for jserial to serialize, and `read` receives that value. Use `pack` and `unpack` instead to work with a custom byte payload. On the default path, `unpack` receives the payload bytes as its first argument; its second argument, `readAt`, throws if called.

Copies of this version loaded in the same JavaScript realm (for example, two module paths in one Node.js process) share one extension list, including through their own msgpackr dependencies. Registering an extension on one copy makes it available to the other copies, and registering the same extension again on another copy is harmless. Separate workers or worker threads have their own realm and need their own registration. A 0.2.8 copy in the same realm does not share this registry.

### When msgpackr loads

The default serializer, dictionaries, and streams don't load `msgpackr`. It loads when you:

- Access `defaultPacker`, `dictionaryPacker`, or `JsonSerializer.isNativeAccelerationEnabled`. Accessing `defaultPacker` switches that serializer to msgpackr. Accessing `dictionaryPacker` switches its dictionary methods to the same packer so they share its structures.
- Set a `JsonSerializer` constructor `options` key other than `copyBuffers`, `mapsAsObjects`, `variableMapSize`, `moreTypes`, or `bundleStrings`, or set one of the last four to a non-default value. The defaults for those four are `mapsAsObjects: true`, `variableMapSize: false`, `moreTypes: true`, and `bundleStrings: false`. An explicit `useRecords` option selects msgpackr whether it is `true` or `false`, as in 0.2.8. For `BlockFrameStream`, any `packrOptions` key other than `copyBuffers` still selects msgpackr.
- Encode with a `pack` extension. Registering an extension, or encoding one with a `write` callback, does not load msgpackr.

`serializeTo(packer, value)` and `deserializeTo(packer, bytes)` use your supplied msgpackr packer. Pass `undefined` to use the serializer's regular path instead.

## Using a Dictionary

Use the same namespace and shared structures to encode and decode dictionary frames. The namespace identifies a local cache, not a copy of the dictionary carried in every frame. Node.js stores the structures in a local file; browsers keep them in memory. Use `serialize()` for self-contained frames that don't need a shared dictionary. The constructor also accepts an object with a `namespace` field.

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

For TCP sockets, WebSockets, or other stream-based communication, use `FrameStream` to handle message framing automatically. `FrameStream` copies decoded binary fields by default. As soon as the serializer uses msgpackr, whether by its options or because `defaultPacker` was read, before or after the stream is created, the stream copies decoded binary fields, even with `options.copyBuffers: false`.

Only a serializer on the default path with `options.copyBuffers: false` can still return a view. That happens only when a chunk is exactly one complete frame and no partial frame is buffered. A later decode can overwrite or detach the view. Copy fields you need before more data is decoded. Don't rely on these views in a `readV()` batch, which can span several chunks. Leave copying enabled if you need binary fields to remain valid across chunks.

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
| `frame.close()` | Release the reader and writer locks (**Browser only**) |
| `serializeView(data)` | Return a `Uint8Array` view into WASM memory without copying the output |
| `deserializeView(buffer)` | Decode a `Uint8Array`, with the same behavior as `deserialize()` |
| `serializer.destroy()` | Release the serializer's WASM resources |
| `JsonSerializer.isNativeAccelerationEnabled` | Whether `msgpackr-extract` native acceleration is active for msgpackr, not for the WASM core |

### Size limit

Each frame's payload, the bytes after its header, can be at most 64 MiB (67,108,864 bytes). The limit counts the compressed payload, so highly repetitive data can be larger than 64 MiB before compression and still be accepted. The writer does not check the limit, so `write()` and `writeV()` report success for a larger value. `writeV()` sends each value as its own frame, so the limit applies to each value.

When the reader receives a frame over the limit, it discards the bytes it has buffered. In Node.js, the underlying stream then emits `'error'` with `Frame payload too large`. If the rest of the oversized frame arrives in pieces, as it does from a socket, the reader treats those bytes as frame headers, which can cause more errors, and the frames after it can be lost. In browsers, the error is caught and not reported: pending `read()` calls resolve with `null`, reading stops, and later `read()` calls never resolve. Keep each message well below 64 MiB, or split larger data into several messages.

## BlockFrameStream

On Node.js streams, `BlockFrameStream` batches messages into LZ4-compressed blocks and shares MessagePack structures across blocks. `write()` serializes the value when called; awaiting it does not guarantee that the block has been sent. Use `flush()` to send any buffered messages now.

If a received block decompresses but contains invalid MessagePack, the underlying stream emits `'error'`, and pending reads are filled with `null` for messages still missing. A block that fails LZ4 decompression is skipped without an error, and reads waiting for its messages stay pending. After a lost or corrupt block, later blocks can decode to wrong values because they may use structures defined in that block. Discard the stream and start a new one on both sides.

A block is skipped without an error when its decompressed length or its compressed length is above 64 MiB (67,108,864 bytes). The writer does not check this and reports success. A block is sent once it reaches `blockSize`, but one `write()` value, and all the values of one `writeV()` call, always go into the same block, even when they are larger than `blockSize`. Two 40 MB values sent with one `writeV()` therefore form one 80 MB block, which the reader skips. The reader then looks for the next block header inside the skipped data, so the messages in that block and the messages after it can be lost. Keep each value, and each `writeV()` call in total, well below 64 MiB. jserial 0.2.8 has the same limit.

If an automatic flush (see `flushInterval`) fails while encoding or compressing a block, the error is not thrown from the timer, and the messages buffered in that block are discarded. The next `write()`, `writeV()`, or `flush()` rejects with the error once. For `write()` and `writeV()`, the value was not buffered, so send it again. Later calls continue normally.

If serializing a value fails, for example because a getter throws, the returned Promise rejects with that error. `write()` does not queue the failed value, and messages already queued keep their order. `writeV()` stops at the failing element: values before it stay queued, the failing value and later values in that call are not queued, and later writes follow the queued values in order.

**Wire format**: `[4B decompressed_len (LE)][4B compressed_len (LE)][LZ4(sequential msgpack...)]`

```javascript
import JsonSerializer from "jserial";
import { PassThrough } from "node:stream";

const stream = new PassThrough();
const frame = JsonSerializer.createBlockFrameStream(stream, {
  blockSize: 64 * 1024,  // flush threshold in bytes (default: 64 KiB)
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
| `blockSize` | `number` | `65536` | Flush threshold in bytes. |
| `flushInterval` | `number` | `10` | Auto-flush idle timeout (ms). `0` disables timer flushing. |
| `packrOptions` | `object` | `{}` | `copyBuffers` defaults to `true`. The core handles `copyBuffers`; any other key selects the msgpackr-backed stream and forwards the options to `Packr`/`Unpackr`. |

> **Tip**: Use `readV(count)` with `BlockFrameStream` when reading batches to avoid creating `count` individual `Promise`s. Individual `read()` still waits for the entire block to arrive and decompress before returning the first message. With `packrOptions: { copyBuffers: false }`, copy binary fields before the next block is decoded if you need to retain them.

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

Use Go 1.24 or later and a local checkout of this repository. In your application directory, run `go mod init example.com/app` if you don't have a `go.mod` yet. Then add the dependency and point it to the checkout's `go/` directory:

```sh
go mod edit -require=github.com/hojin-jeong/jserial/go@v0.0.0
go mod edit -replace=github.com/hojin-jeong/jserial/go=/path/to/jserial/go
```

Save this as `main.go` and run `go mod tidy`, then `go run .` from your application directory. The Go module embeds the WASM file and runs it with [wazero](https://github.com/tetratelabs/wazero). You do not need Node.js or a Rust build to use it.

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

`EncodeJSON` rejects JSON nested more than 512 levels, the same limit as Rust's `encode_from`.

## Rust

Use Rust 1.97.1, the repository's pinned toolchain. If you're starting a new application, run `cargo +1.97.1 new my-app` and enter its directory. Add the crate from a local checkout to your `Cargo.toml`. The example also uses `serde_json` for the JSON round trip. This uses the native core and does not require WASM.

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

`encode_from` and `decode_to` work with Serde types through JSON. Use `Codec::encode` and `Codec::decode` when you need to preserve types such as Date or Set. `Codec::encode` and `Codec::decode` reject values nested more than 1,024 levels deep. A frame that JavaScript can read may be too deeply nested for Rust. The JSON path has lower limits: `encode_from` rejects JSON nested more than 512 levels, and `decode_to` fails on frames nested 128 or more levels because serde_json limits recursion to 128. A frame with duplicate keys, such as a JavaScript `Map` with keys `1` and `'1'`, decodes to both entries with `Codec::decode`, and encoding that value again fails with a duplicate-key error; `decode_to` into `serde_json::Value`, Go `Decode`, and JavaScript keep only the last entry.

## Types Across Languages

Exchange plain frames using JavaScript `serialize()` and `deserialize()`, Go `Encode` and `Decode`, or Rust `Codec::encode` and `Codec::decode`. Use plain objects with string keys rather than `Map` for interoperability. Here is what the Go and Rust value APIs return when they decode a frame:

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

- **Integers:** Go `Encode` sends integer types as numbers within the inclusive range `[-2^53, 2^53]` and as BigInt outside it. Go `EncodeJSON` and Rust `encode_from` apply the same rule to integer literals in their JSON input. To send BigInt explicitly, use JavaScript `bigint` (for example, `9007199254740993n`), Go `*big.Int`, or Rust `Value::BigInt`. A JavaScript `number`, Go `float64`, or Rust `Value::Number` cannot recover precision already lost in floating-point conversion.
- **JSON text:** On decode, valid dates become ISO strings, BigInt becomes an integer literal, Set becomes an array, and binary becomes a base64 string. Invalid dates and non-finite numbers become `null`. `undefined` is omitted from objects and becomes `null` in arrays or at the root. Re-encoding the text does not restore these types; for example, an ISO string is encoded as a string, not a Date. Use the value APIs if your JSON parser would round a large integer.
- **JS-only types:** When decoding a frame, Go and Rust report an error naming the type for `RegExp`, `Error`, typed arrays other than `Uint8Array`, `ArrayBuffer`, `DataView`, and custom class extensions. Go `Decode` rejects invalid dates with an error, while Rust keeps them as `Date(NaN)`. Use valid dates for interoperability.
- **Object keys:** Go `Encode` returns an error if replacing invalid UTF-8 makes two map keys equal. `__proto__` is outside the cross-language guarantee. Go and Rust keep it in both the value and JSON APIs. JavaScript decodes it as `__proto_`, as 0.2.8 does. If both keys are in one object, JavaScript keeps the entry written last, without an error.
- **Large values:** Go and Rust return an error when encoding or decoding a single string of `2^28` UTF-16 code units or more. The limit counts UTF-16 code units, not UTF-8 bytes. They also reject a byte slice of 256 MiB (`2^28` bytes) or more on encode and a JavaScript `Buffer` of that size on decode. The JavaScript package can handle values at these sizes. Go and Rust can still decode a `Uint8Array` of 256 MiB written by Node.js or Bun. In a browser without a `Buffer` polyfill, jserial writes a `Uint8Array` the same way as a `Buffer`, so the limit applies there too.

## Benchmark

From the repository, run the following with Node.js 26 and the project's dependencies installed, including `msgpackr-extract` for the native-on run. It prints the Node version and JSON input size, serialization tables for 2,450 English-language records, and a 1,000-message `BlockFrameStream` vs `FrameStream` comparison. Both sets of tables run with `msgpackr-extract` enabled and disabled; this setting affects msgpackr, not jserial's WASM core.

```sh
node bench/readme.mjs
```

To compare with an installed copy of 0.2.8, point the same script at that copy's `lib/jserial.js`. The copy's directory must also contain `lz4.js`. The check alternates versions in both native modes. Its 46 cases cover English and Korean records, a small object, raw LZ4, `FrameStream` and `BlockFrameStream`, reads and writes with `useRecords: true` and `useRecords: false`, reads that cycle through many key sets, dictionary writes with unique keys, float-array reads, and single TCP writes.

Five cases allow up to 1.15 times the 0.2.8 time: `floats-deserialize`, `floats-deserialize-int-first`, `tcp-write-8k`, `tcp-write-64k`, and `tcp-write-1m`. The other cases allow up to 1/0.97 (about 1.031) times the 0.2.8 time. These limits apply only to the measured inputs and operations. Run with `--help` to list the case IDs. Use `--cases` with a comma-separated list to check a subset in both native modes.

```sh
node bench/readme.mjs --check --baseline /path/to/jserial-0.2.8/lib/jserial.js
```

Results from one run of `node bench/readme.mjs` on Node.js v26.15.0:

- Node Version: v26.15.0
- Benchmark JSON Size: 441,753 bytes (2,450 structured records)

Ratio is the encoded size as a share of the `JSON.stringify` size.

### Node.js (`msgpackr-extract` enabled, `isNativeAccelerationEnabled: true`)

| Library              |      Size |   Ratio |  Serialize | Deserialize |
| :------------------- | --------: | ------: | ---------: | ----------: |
| JSON.stringify       |  441,753 B | 100.00% |    0.59 ms |     1.51 ms |
| Msgpackr             |  179,234 B |  40.57% |    0.89 ms |     0.45 ms |
| JSON + Gzip          |   40,986 B |   9.28% |    2.68 ms |     1.86 ms |
| JSON + Brotli        |   15,154 B |   3.43% |  706.94 ms |     1.94 ms |
| JSON + Zstd (Native) |   19,170 B |   4.34% |    0.94 ms |     1.74 ms |
| JSON + Inflate       |   40,974 B |   9.28% |    2.61 ms |     1.79 ms |
| **jserial**          |   64,422 B |  14.58% |    0.89 ms |     0.41 ms |
| **jserial (view)**   |   64,422 B |  14.58% |    0.87 ms |     0.44 ms |

### Node.js (`msgpackr-extract` disabled, `isNativeAccelerationEnabled: false`)

| Library              |      Size |   Ratio |  Serialize | Deserialize |
| :------------------- | --------: | ------: | ---------: | ----------: |
| Msgpackr             |  179,234 B |  40.57% |    0.89 ms |     0.79 ms |
| **jserial**          |   64,422 B |  14.58% |    0.88 ms |     0.42 ms |
| **jserial (view)**   |   64,422 B |  14.58% |    0.88 ms |     0.45 ms |

### BlockFrameStream vs FrameStream (1000 msgs)

Measured on Node v26.15.0 (`native=true`):

| Metric | FrameStream | BlockFrameStream |
| :--- | ---: | ---: |
| Write (1000 msgs) | 1.08 ms | **0.37 ms** (2.94x faster) |
| `readV(1000)` | 0.70 ms | **0.23 ms** (3.09x faster) |
| `read()` × 1000 | 0.74 ms | **0.28 ms** (2.66x faster) |
| Wire size per message | 141.6 B | **26.3 B** (81.4% smaller) |

Measured on Node v26.15.0 (`native=false`):

| Metric | FrameStream | BlockFrameStream |
| :--- | ---: | ---: |
| Write (1000 msgs) | 1.08 ms | **0.37 ms** (2.95x faster) |
| `readV(1000)` | 0.69 ms | **0.29 ms** (2.37x faster) |
| `read()` × 1000 | 0.76 ms | **0.27 ms** (2.77x faster) |
| Wire size per message | 141.6 B | **26.3 B** (81.4% smaller) |

### Data that is slower than 0.2.8

These cases took longer than in 0.2.8 in at least some measurements on Node.js v26.15.0 on one machine shared with other projects. The ratios compare median times with 0.2.8.

- **Single small values:** Reading one `null`, number, short string, empty array, or small binary took about 1.4 to 2.4 times as long, or 0.04 to 0.26 microseconds more in separate processes. Reading one small object written with a dictionary took about 2.2 to 2.4 times as long, or about 0.2 microseconds more per call.
- **Many short arrays:** For arrays of `[x, y]` pairs (including rows of pairs) or rows of eight floats, measured writes took 1.06 to 1.24 times as long and reads took 1.09 to 1.33 times as long.
- **Long arrays with mixed values:** Reading an array with a string followed by 100,000 floats took 1.04 to 1.24 times as long. Alternating floats and integers took 1.07 to 1.08 times as long to read. Writing arrays of repeated strings or mixed types took 1.15 to 1.18 times as long in separate processes.
- **Long strings:** Writing 20 strings of about 4,000 characters each, made from repeated text, took 1.09 to 1.11 times as long with plain serialization, 1.02 to 1.03 with dictionary serialization, and 1.04 to 1.09 with `FrameStream.writeV()`. `BlockFrameStream.writeV()` took 0.95 to 0.96 times as long for the same input.
- **Reading dates with msgpackr options:** Reading an object with one `Date`, 50 records with a `Date` in each, or an array of 200 dates took about 1.00 to 1.17 times as long as in 0.2.8, comparing median times. This range covers `useRecords: true` and `useRecords: false`, with or without `copyBuffers: true` and with native acceleration on or off. The records without dates took about the same time. jserial copies each date's bytes before msgpackr decodes it. This extra copy does not apply with default options.

Awaiting a single `FrameStream.write()` at a time with a binary that does not compress gave these results:

| Binary | Loopback TCP | In-memory stream |
| :--- | :--- | :--- |
| 8 KB | 0.95 to 1.03 times | 1.35 to 1.37 times |
| 64 KB | 0.98 to 1.01 times (separate processes); 1.06 to 1.15 times (speed check) | 2.5 to 2.9 times |
| 1 MB | About the same to about 1.1 times | 2.0 to 2.1 times |

For 64 KB over loopback TCP, writes took about the same time as in 0.2.8 when each version ran in its own process, as it would in an application loading one version. Writes took longer in the speed check, which alternates the two versions in one process. Protecting the frame from later calls on the same serializer until the socket has taken it accounts for part of the extra time. 0.2.8 does not protect the frame this way. The rest of the extra time in the shared process is unexplained.

`FrameStream.write()` can avoid copying the frame on a plain, connected Node.js TCP socket with nothing queued. It copies if four writes on the same serializer still need their frames, or when writing to other streams, including TLS sockets and streams on Bun. No change to your code is needed.

We measured reads and writes for 56 kinds of data with default options. With each operation and version in a separate process, 23 of the 112 operations took at least 1.03 times as long as in 0.2.8. With all 56 kinds measured in turn in one process per version, 20 more operations reached that threshold: 15 writes (10 of them writing arrays of records) and 5 reads. Record writes took up to about 1.6 times as long for records of floats. Those record-writing cases took 0.70 to 0.99 times as long in separate processes. A process that serializes many different kinds of data can see these slowdowns. We did not investigate the cause.

Other data can be slower too. To measure your own data, load the versions in separate processes, run your workload in each, alternate between versions, and compare the median times.

## Optional Zstd API

Wrap one pre-serialized MessagePack value in a jserial frame and compress it with Zstd. If the value is split into several `Uint8Array` parts, pass them in order; don't pass separately serialized values or output from `serialize()` as the parts. `encodePackedParts()` returns an independent `Uint8Array`, or `undefined` if the input is outside the supported size range or doesn't compress enough.

In this Node.js 26 example, decompress the outer Zstd frame before calling `deserialize()`:

```javascript
const JsonSerializer = require("jserial");
const { encodePackedParts } = require("jserial/zstd");
const { zstdDecompressSync } = require("node:zlib");

const serializer = new JsonSerializer();
const value = { data: Buffer.alloc(256 * 1024, 65) };
const packed = serializer.defaultPacker.pack(value);
const zstdFrame = encodePackedParts([packed]);
const frame = zstdFrame ? zstdDecompressSync(zstdFrame) : serializer.serialize(value);
if (frame instanceof Error) throw frame;
const decoded = serializer.deserialize(frame);
if (decoded instanceof Error) throw decoded;
console.log(decoded.data.length); // 262144
```
