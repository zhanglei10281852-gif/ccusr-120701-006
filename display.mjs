import {serve,readState,save} from './wire.mjs';
import {createHash} from 'node:crypto';
const [unit,port='0',disk]=process.argv.slice(2);if(!['left','right'].includes(unit)||!disk)throw Error('需屏体独立盘');
let s=readState(disk,{unit,boot:0,vblank:0,visible:null,history:[]});s.boot++;let prepared=null;let buffer=Buffer.alloc(0);save(disk,s);
const sha=b=>createHash('sha256').update(b).digest('hex');
serve(port,x=>{
 if(x.op==='read')return {...s,prepared,buffer_bytes:buffer.length};if(x.boot!==s.boot)return {error:'屏启动号失配'};
 if(x.op==='allocate'&&!prepared&&typeof x.card==='string'&&typeof x.frame==='string'&&typeof x.map==='string'){
   prepared={card:x.card,frame:x.frame,map:x.map,next:0};buffer=Buffer.alloc(16*12);
 }else if(x.op==='write'&&prepared&&x.frame===prepared.frame&&x.first===prepared.next&&typeof x.bytes==='string'){
   const bytes=Buffer.from(x.bytes,'base64');if(bytes.length===0||bytes.length%16||prepared.next+bytes.length>buffer.length)return {error:'镜面内存行越界'};
   bytes.copy(buffer,prepared.next);prepared.next+=bytes.length;
 }else if(x.op==='arm'&&prepared&&prepared.next===buffer.length&&Number.isInteger(x.blank)&&x.blank>s.vblank){prepared.blank=x.blank;}
 else if(x.op==='tick'&&Number.isInteger(x.blank)&&x.blank>=s.vblank){
   s.vblank=x.blank;if(prepared?.blank&&prepared.blank<=s.vblank){s.visible={frame:prepared.frame,card:prepared.card,map:prepared.map,actual_blank:s.vblank,boot:s.boot,sha256:sha(buffer),bytes:buffer.toString('base64')};s.history.push(s.visible);prepared=null;buffer=Buffer.alloc(0);}
 }else return {error:'扫描缓冲或帧不匹配'};
 save(disk,s);return {unit,boot:s.boot,visible:s.visible,prepared,buffer_bytes:buffer.length};
});
