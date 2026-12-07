import {serve,readState,save} from './wire.mjs';
import {createHash} from 'node:crypto';
const [port='0',disk]=process.argv.slice(2);
if(!disk)throw Error('需图件封存盘');
const s=readState(disk,{boot:0,cards:[]});s.boot++;save(disk,s);
let preparing=null;
serve(port,x=>{
 if(x.op==='status')return {boot:s.boot,preparing:preparing&&{card:preparing.card,bytes:preparing.bytes.length},cards:s.cards.map(({bytes,...meta})=>meta)};
 if(x.op==='read')return s.cards.find(y=>y.card===x.card)??{error:'原始行尚未落盘'};
 if(x.boot!==s.boot)return {error:'封存器已重启'};
 if(x.op==='open'&&!preparing&&typeof x.card==='string'&&x.card&&!s.cards.some(y=>y.card===x.card)&&typeof x.source==='string'){
   preparing={card:x.card,source:x.source,bytes:Buffer.alloc(0)};
 }else if(x.op==='write'&&preparing&&x.card===preparing.card&&x.first===preparing.bytes.length&&typeof x.bytes==='string'){
   const append=Buffer.from(x.bytes,'base64');
   if(!append.length||append.length+preparing.bytes.length>8192)return {error:'封存容量溢出'};
   preparing.bytes=Buffer.concat([preparing.bytes,append]);
 }else if(x.op==='flush'&&preparing&&x.card===preparing.card&&preparing.bytes.length){
   const sha256=createHash('sha256').update(preparing.bytes).digest('hex');
   if(x.sha256!==sha256)return {error:'物理写入摘要不同'};
   s.cards.push({...preparing,bytes:preparing.bytes.toString('base64'),sha256});preparing=null;save(disk,s);
 }else if(x.op==='drop'&&preparing&&x.card===preparing.card){preparing=null;}
 else return {error:'封存接点或状态不符'};
 return {boot:s.boot,preparing:preparing&&{card:preparing.card,bytes:preparing.bytes.length}};
});
