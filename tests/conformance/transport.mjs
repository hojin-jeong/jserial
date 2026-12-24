// Request handling shared by the Node, Bun and browser runtimes.
import { buildValue, decodeBase64, describeValue, encodeBase64 } from './neutral.mjs';

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function packFrame(serializer, label, value) {
  let frame;
  try {
    frame = serializer.serialize(value);
  } catch (err) {
    throw new Error(`encode ${label}: ${errorMessage(err)}`);
  }
  if (frame instanceof Error) throw new Error(`encode ${label}: ${frame.message}`);
  if (!(frame instanceof Uint8Array)) {
    throw new Error(`encode ${label}: expected bytes, got ${typeof frame}`);
  }
  return encodeBase64(frame);
}

function unpackFrame(serializer, label, b64) {
  let value;
  try {
    value = serializer.deserialize(decodeBase64(b64));
  } catch (err) {
    throw new Error(`decode ${label}: ${errorMessage(err)}`);
  }
  if (value instanceof Error) throw new Error(`decode ${label}: ${value.message}`);
  return value;
}

function encodeJsOnly(JsonSerializer, serializer) {
  class CustomClass {
    constructor() {
      this.value = 42;
    }
  }
  JsonSerializer.addExtension({
    Class: CustomClass,
    type: 1,
    write: (instance) => ({ value: instance.value }),
    read: (data) => data,
  });
  const values = {
    RegExp: /ab+c/gi,
    Error: new Error('boom'),
    Float32Array: new Float32Array([1.5, -2]),
    custom: new CustomClass(),
  };
  const frames = {};
  for (const [name, value] of Object.entries(values)) {
    frames[name] = packFrame(serializer, `JS-only ${name}`, value);
  }
  return frames;
}

export function runRequest(JsonSerializer, request) {
  const serializer = new JsonSerializer();
  if (request.mode === 'encode') {
    const frames = {};
    for (const [name, spec] of Object.entries(request.values || {})) {
      frames[name] = packFrame(serializer, name, buildValue(spec));
    }
    const out = { frames };
    if (request.encodeJsOnly) out.jsOnlyFrames = encodeJsOnly(JsonSerializer, serializer);
    return out;
  }
  if (request.mode === 'decode') {
    const frames = {};
    for (const [key, b64] of Object.entries(request.frames || {})) {
      frames[key] = describeValue(unpackFrame(serializer, key, b64));
    }
    const out = { frames };
    if (request.jsOnlyFrames) {
      out.jsOnly = {};
      for (const [name, b64] of Object.entries(request.jsOnlyFrames)) {
        try {
          const value = unpackFrame(serializer, `JS-only ${name}`, b64);
          let decoded;
          try {
            decoded = describeValue(value);
          } catch {
            decoded = String(value);
          }
          out.jsOnly[name] = { decoded };
        } catch (err) {
          out.jsOnly[name] = { error: err.message };
        }
      }
    }
    return out;
  }
  throw new Error(`unknown mode: ${request.mode}`);
}
