// Shared neutral value description and builders for all JS runtimes.
// This module must stay environment-agnostic (no Node built-ins).

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_LOOKUP[B64.charCodeAt(i)] = i;

export function encodeBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | (b1 >> 4)];
    out += has1 ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += has2 ? B64[b2 & 63] : '=';
  }
  return out;
}

function b64Value(ch) {
  const code = ch.charCodeAt(0);
  if (code >= 128) throw new Error(`invalid base64 character: ${ch}`);
  const v = B64_LOOKUP[code];
  if (v < 0) throw new Error(`invalid base64 character: ${ch}`);
  return v;
}

export function decodeBase64(text) {
  if (typeof text !== 'string' || text.length % 4 !== 0) {
    throw new Error('invalid base64 input');
  }
  if (text.length === 0) return new Uint8Array(0);
  let padding = 0;
  if (text.endsWith('==')) padding = 2;
  else if (text.endsWith('=')) padding = 1;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let oi = 0;
  for (let i = 0; i < text.length; i += 4) {
    const last = i + 4 === text.length;
    const c0 = b64Value(text[i]);
    const c1 = b64Value(text[i + 1]);
    const p2 = text[i + 2] === '=';
    const p3 = text[i + 3] === '=';
    if ((p2 || p3) && !last) throw new Error('invalid base64 padding');
    if (p2 && !p3) throw new Error('invalid base64 padding');
    const c2 = p2 ? 0 : b64Value(text[i + 2]);
    const c3 = p3 ? 0 : b64Value(text[i + 3]);
    out[oi++] = (c0 << 2) | (c1 >> 4);
    if (!p2) out[oi++] = ((c1 & 15) << 4) | (c2 >> 2);
    if (!p3) out[oi++] = ((c2 & 3) << 6) | c3;
  }
  if (oi !== out.length) throw new Error('invalid base64 length');
  return out;
}

export function f64Bits(value) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, value, false);
  return (
    dv.getUint32(0, false).toString(16).padStart(8, '0') +
    dv.getUint32(4, false).toString(16).padStart(8, '0')
  );
}

export function buildBytes(spec) {
  if (typeof spec.v === 'string') return decodeBase64(spec.v);
  if (spec.pattern === 'seq31' && Number.isInteger(spec.size) && spec.size >= 0) {
    const out = new Uint8Array(spec.size);
    for (let i = 0; i < out.length; i++) out[i] = (i * 31 + 7) & 0xff;
    return out;
  }
  throw new Error(`unknown bytes description: ${JSON.stringify(spec)}`);
}

export function buildValue(spec) {
  switch (spec.$) {
    case 'null':
      return null;
    case 'undefined':
      return undefined;
    case 'bool':
      return spec.v;
    case 'number':
      return Number(spec.v);
    case 'string':
      return spec.v;
    case 'utf16': {
      let text = '';
      for (const unit of spec.units) {
        if (!Number.isInteger(unit) || unit < 0 || unit > 0xffff) {
          throw new Error(`invalid UTF-16 code unit: ${unit}`);
        }
        text += String.fromCharCode(unit);
      }
      return text;
    }
    case 'bigint':
      return BigInt(spec.v);
    case 'date':
      return new Date(Number(spec.ms));
    case 'bytes':
      return buildBytes(spec);
    case 'array':
      return spec.v.map(buildValue);
    case 'set':
      return new Set(spec.v.map(buildValue));
    case 'object':
      return Object.fromEntries(spec.v.map(([key, value]) => [key, buildValue(value)]));
    default:
      throw new Error(`unknown value tag: ${spec.$}`);
  }
}

export function describeValue(value) {
  if (value === null) return { $: 'null' };
  if (value === undefined) return { $: 'undefined' };
  const type = typeof value;
  if (type === 'boolean') return { $: 'bool', v: value };
  if (type === 'number') return { $: 'number', bits: f64Bits(value) };
  if (type === 'bigint') return { $: 'bigint', v: value.toString() };
  if (type === 'string') return { $: 'string', v: value };
  if (value instanceof Date) return { $: 'date', ms: String(value.getTime()) };
  if (value instanceof Set) return { $: 'set', v: Array.from(value, describeValue) };
  if (value instanceof Uint8Array) return { $: 'bytes', v: encodeBase64(value) };
  if (Array.isArray(value)) return { $: 'array', v: value.map(describeValue) };
  if (type === 'object') {
    return {
      $: 'object',
      v: Object.keys(value).map((key) => [key, describeValue(value[key])]),
    };
  }
  throw new Error(`cannot describe decoded value of type ${type}`);
}

// Go sorts map keys when encoding; UTF-8 byte order is Unicode scalar order.
export function compareObjectKeys(a, b) {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const x = left.next();
    const y = right.next();
    if (x.done || y.done) return x.done ? (y.done ? 0 : -1) : 1;
    const xc = x.value.codePointAt(0);
    const yc = y.value.codePointAt(0);
    if (xc !== yc) return xc < yc ? -1 : 1;
  }
}

export function expectedDescription(spec, options = {}) {
  switch (spec.$) {
    case 'null':
      return { $: 'null' };
    case 'undefined':
      return { $: 'undefined' };
    case 'bool':
      return { $: 'bool', v: spec.v };
    case 'number': {
      let n = Number(spec.v);
      // The wire format stores -0 as integer 0, matching 0.2.8.
      if (Object.is(n, -0)) n = 0;
      return { $: 'number', bits: f64Bits(n) };
    }
    case 'string':
      return { $: 'string', v: spec.v };
    case 'utf16':
      if (typeof spec.expected !== 'string') {
        throw new Error('utf16 spec missing expected string');
      }
      return { $: 'string', v: spec.expected };
    case 'bigint':
      return { $: 'bigint', v: BigInt(spec.v).toString() };
    case 'date':
      return { $: 'date', ms: String(Number(spec.ms)) };
    case 'bytes':
      return { $: 'bytes', v: encodeBase64(buildBytes(spec)) };
    case 'array':
      return { $: 'array', v: spec.v.map((item) => expectedDescription(item, options)) };
    case 'set':
      return { $: 'set', v: spec.v.map((item) => expectedDescription(item, options)) };
    case 'object': {
      const entries = spec.v.map(([key, value]) => [
        key,
        expectedDescription(value, options),
      ]);
      if (options.sortObjectKeys) entries.sort((a, b) => compareObjectKeys(a[0], b[0]));
      return { $: 'object', v: entries };
    }
    default:
      throw new Error(`unknown value tag: ${spec.$}`);
  }
}
