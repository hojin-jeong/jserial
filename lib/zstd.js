'use strict'
let instance;
function load(){
 if(instance)return instance;
 const b64=require('./zstd.wasm');
 const bytes=typeof Buffer!=='undefined'?Buffer.from(b64,'base64'):Uint8Array.from(atob(b64),x=>x.charCodeAt(0));
 instance=new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
 return instance;
}
/** Encode already serialized data as one compatible Zstd frame. Undefined means use ordinary serialization. */
function encodePackedParts(parts){
 if(!Array.isArray(parts)||parts.length===0)return undefined;
 let n=0;for(let i=0;i<parts.length;i++){const p=parts[i];if(!(p instanceof Uint8Array))return undefined;n+=p.byteLength;}
 if(n<262144||n>8389120)return undefined;
 const wasm=load(),ptr=wasm.reserve_packed(n)>>>0;if(!ptr)return undefined;
 if(ptr+n>wasm.memory.buffer.byteLength)throw new Error('JSerial codec scratch outside memory');
 const dst=new Uint8Array(wasm.memory.buffer,ptr,n);let off=0;for(const p of parts){dst.set(p,off);off+=p.byteLength;}
 if(!wasm.finish_packed())return undefined;
 const size=wasm.output_len()>>>0,out=wasm.output_ptr()>>>0;if(!out||!size||out+size>wasm.memory.buffer.byteLength)throw new Error('JSerial codec output outside memory');
 return new Uint8Array(wasm.memory.buffer,out,size).slice();
}
module.exports={encodePackedParts};
