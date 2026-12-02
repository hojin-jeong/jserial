'use strict'
const assert=require('node:assert/strict'),zlib=require('node:zlib'),{randomFillSync}=require('node:crypto')
const JSerial=require('../lib/jserial')
const codec=require('../lib/zstd')
const j=new JSerial({options:{copyBuffers:true}})
const obj={data:Buffer.alloc(262144,71),text:'한글-🧪'}
const packed=j.defaultPacker.pack(obj)
const out=codec.encodePackedParts([packed.subarray(0,17),packed.subarray(17)])
assert.ok(out instanceof Uint8Array)
assert.deepEqual(j.deserialize(zlib.zstdDecompressSync(out)),obj)
const saved=Buffer.from(out)
assert.equal(codec.encodePackedParts([Buffer.alloc(32)]),undefined)
assert.equal(codec.encodePackedParts([randomFillSync(Buffer.alloc(262144))]),undefined)
assert.ok(codec.encodePackedParts([j.defaultPacker.pack({data:Buffer.alloc(262144,72)})]))
assert.deepEqual(Buffer.from(out),saved)
console.log('SUCCESS')
if(process.env.JSERIAL_OLD){const Old=require(process.env.JSERIAL_OLD),old=new Old({options:{copyBuffers:true}});assert.deepEqual(old.deserialize(zlib.zstdDecompressSync(out)),obj)}
const modulePath=require.resolve('../lib/zstd');delete require.cache[modulePath];const originalBuffer=globalThis.Buffer;
try{globalThis.Buffer=undefined;const browser=require('../lib/zstd');assert.ok(browser.encodePackedParts([new Uint8Array(packed)]))}finally{globalThis.Buffer=originalBuffer}
