//! Generic optional single-compression encoder for packed JSerial data.
use std::sync::{Mutex,OnceLock};
use zstd::{bulk::Compressor,zstd_safe};
struct Workspace { frame:Vec<u8>, frame_len:usize, output:Vec<u8>, output_len:usize, pending:Option<usize>, compressor:Option<Compressor<'static>> }
static WORK:OnceLock<Mutex<Workspace>>=OnceLock::new();
fn work()->&'static Mutex<Workspace>{WORK.get_or_init(||Mutex::new(Workspace{frame:Vec::new(),frame_len:0,output:Vec::new(),output_len:0,pending:None,compressor:None}))}
fn resize(v:&mut Vec<u8>,n:usize)->bool { if n>v.len(){if v.try_reserve_exact(n-v.len()).is_err(){return false}v.resize(n,0);}true }
impl Workspace {
 fn reserve(&mut self,len:usize)->Option<usize>{
  self.pending=None;self.frame_len=0;self.output_len=0;if !(262_144..=8_389_120).contains(&len){return None}
  let extra=(len-15)/255+1;let stored=1+extra+len;let width=|n:usize|(usize::BITS-n.leading_zeros()).div_ceil(8) as usize;
  let (a,b)=(width(len),width(stored));let h=2+a+b;let needed=h+stored;if !resize(&mut self.frame,needed){return None}
  let f=&mut self.frame[..needed];f[0]=a as u8;f[1]=b as u8;f[2..2+a].copy_from_slice(&len.to_be_bytes()[size_of::<usize>()-a..]);f[2+a..h].copy_from_slice(&stored.to_be_bytes()[size_of::<usize>()-b..]);f[h]=0xf0;f[h+1..h+extra].fill(255);f[h+extra]=((len-15)%255) as u8;
  let off=h+1+extra;self.frame_len=needed;self.pending=Some(len);Some(off)
 }
 fn finish(&mut self)->bool{
  self.output_len=0;let Some(len)=self.pending.take() else{return false};let src=&self.frame[..self.frame_len];let cap=zstd_safe::compress_bound(src.len());if !resize(&mut self.output,cap){return false}
  if self.compressor.is_none(){self.compressor=Compressor::new(1).ok()}
  let n=self.compressor.as_mut().and_then(|c|c.compress_to_buffer(src,&mut self.output[..cap]).ok());match n{Some(n) if n<=cap&&n<=len/8=>{self.output_len=n;true},_=>false}
 }
}
#[unsafe(no_mangle)] pub extern "C" fn reserve_packed(n:u32)->u32{let Ok(mut w)=work().lock() else{return 0};let Some(off)=w.reserve(n as usize) else{return 0};#[cfg(target_arch="wasm32")]{(w.frame.as_ptr() as usize+off) as u32}#[cfg(not(target_arch="wasm32"))]{let _=off;w.pending=None;0}}
#[unsafe(no_mangle)] pub extern "C" fn finish_packed()->u32{work().lock().map_or(0,|mut w|u32::from(w.finish()))}
#[unsafe(no_mangle)] pub extern "C" fn output_len()->u32{work().lock().map_or(0,|w|w.output_len as u32)}
#[unsafe(no_mangle)] pub extern "C" fn output_ptr()->u32{work().lock().map_or(0,|w|if w.output_len==0{0}else{w.output.as_ptr() as usize as u32})}
