import {serve,readState,save} from './wire.mjs';
import {crc32} from 'node:zlib';
const [unit,port='0',disk,lampDisk,extraLampDisk]=process.argv.slice(2);if(!['left','right'].includes(unit)||!disk)throw Error('需相机板和独立盘');
const bits=unit==='left'?10:12,width=16,height=12,stride=unit==='left'?20:24;
let s=readState(disk,{unit,boot:0,epoch:1,frame:0,write:0,orientation:'normal',mount:'factory',temperature_c:[20,22],integration_us:400,row_us:120,gain_q8:256,started:[],lost:[],latches:[]});
if(s.unit!==unit)throw Error('相机板错误');s.boot++;let pending=null,armed=null;let ring=[],pins=[];save(disk,s);
function packed(values){
 const b=Buffer.alloc(stride);
 if(bits===10){for(let i=0;i<16;i+=4){const k=i/4*5;for(let j=0;j<4;j++)b[k+j]=values[i+j]>>2;b[k+4]=values[i]&3|(values[i+1]&3)<<2|(values[i+2]&3)<<4|(values[i+3]&3)<<6;}}
 else{for(let i=0;i<16;i+=2){const k=i/2*3;b[k]=values[i]>>4;b[k+1]=values[i+1]>>4;b[k+2]=values[i]&15|(values[i+1]&15)<<4;}}
 return b;
}
function line(row,shot){const {mode,seed}=shot,max=(1<<bits)-1,black=unit==='left'?40:180;
 let exposure=1;
 if(lampDisk){
   const history=[...readState(lampDisk,{history:[]}).history,...(extraLampDisk?readState(extraLampDisk,{history:[]}).history:[])];
   const start=shot.trigger_us+shot.common_offset+row*s.row_us,end=start+s.integration_us;
   const dose=history.filter(a=>a.bench===unit).reduce((total,a)=>total+Math.max(0,Math.min(a.until_us,end)-Math.max(a.at_us,start))*(a.lux[0]+a.lux[1])/2,0);
   exposure=dose/200000*s.gain_q8/256;
 }
 let v=Array.from({length:width},(_,i)=>{
   const c=s.orientation==='mirror'?width-1-i:i;
   if(mode==='dark')return black+(c%3)+(row%3);
   if(mode==='flat')return Math.min(max,black+Math.floor((max*.6+c*2-row)*exposure));
   return Math.min(max,black+Math.floor(((seed*31+row*79+c*47)%Math.floor(max*.82))*exposure));
 });return packed(v);}
function packet(shot,row,n){const header=Buffer.alloc(26);header.writeUInt16LE(0x734d);header.writeUInt16LE(s.boot,2);header.writeUInt16LE(s.epoch,4);header.writeUInt16LE(shot.frame,6);header.writeUInt16LE(shot.write%65536,8);header.writeUInt32LE(shot.trigger_us,10);header.writeUInt16LE(row,14);header.writeUInt16LE(n,16);header.writeUInt16LE(s.integration_us,18);header.writeUInt16LE(s.row_us,20);header[22]=bits;header[23]=stride;header[24]=s.orientation==='mirror'?1:0;header[25]=shot.mode==='dark'?1:shot.mode==='flat'?2:3;
 const payload=Buffer.concat([header,...Array.from({length:n},(_,i)=>line(row+i,shot))]);const tail=Buffer.alloc(4);tail.writeUInt32LE(crc32(payload));return Buffer.concat([payload,tail]).toString('base64');}
function act(x){
 if(x.op==='status')return {...s,bits,width,height,stride,pending,armed,pins:pins.map(({chunks,...m})=>m),ring:ring.map(({chunks,...m})=>m)};
 if(x.boot!==s.boot)return {error:'旧启动号'};
 if(x.op==='configure'&&!pending&&Number.isInteger(x.epoch)&&x.epoch>s.epoch&&['normal','mirror'].includes(x.orientation)&&[400,800].includes(x.integration_us)&&[120,200].includes(x.row_us)&&(x.mount===undefined||typeof x.mount==='string'&&x.mount.length>0)){
   s.epoch=x.epoch;s.orientation=x.orientation;s.mount=x.mount??s.mount;s.integration_us=x.integration_us;s.row_us=x.row_us;s.gain_q8=256;s.frame=0;armed=null;ring=[];
 }else if(x.op==='arm'&&!pending&&!armed&&typeof x.setting==='string'&&Number.isSafeInteger(x.not_before_us)&&[200,400,800,1600].includes(x.integration_us)&&[256,384,512,768].includes(x.gain_q8)){
   armed={setting:x.setting,not_before_us:x.not_before_us,integration_us:x.integration_us,gain_q8:x.gain_q8};
 }else if(x.op==='thermometer'&&(x.bounds===null||(Array.isArray(x.bounds)&&x.bounds.length===2&&x.bounds.every(Number.isFinite)&&x.bounds[0]<=x.bounds[1]))){s.temperature_c=x.bounds;
 }else if(x.op==='trigger'&&!pending&&['dark','flat','scene'].includes(x.mode)&&Number.isInteger(x.seed)&&Number.isInteger(x.trigger_us)&&x.trigger_us>=0&&x.trigger_us<=4294967295&&typeof x.capture==='string'){
   if(armed&&x.trigger_us>=armed.not_before_us){s.integration_us=armed.integration_us;s.gain_q8=armed.gain_q8;s.latches.push({...armed,at_us:x.trigger_us,capture:x.capture,boot:s.boot,epoch:s.epoch});armed=null;}
   pending={boot:s.boot,epoch:s.epoch,frame:s.frame++%65536,write:s.write++,trigger_us:x.trigger_us,mode:x.mode,seed:x.seed,capture:x.capture,mount:s.mount,temperature_c:s.temperature_c,gain_q8:s.gain_q8,common_offset:Number.isSafeInteger(x.common_offset)?x.common_offset:0,rows:0};s.started.push({...pending});
 }else if(x.op==='advance'&&pending&&Number.isInteger(x.rows)&&x.rows>0&&x.rows<=height-pending.rows){
   if(!ring.some(r=>r.write===pending.write)){ring.push({...pending,chunks:[]});if(ring.length>3)ring.shift();}
   const stored=ring.find(r=>r.write===pending.write);stored.chunks.push({first:pending.rows,count:x.rows,bytes:packet(pending,pending.rows,x.rows)});pending.rows+=x.rows;stored.rows=pending.rows;
   if(pending.rows===height){stored.complete=true;pending=null;}
 }else if(x.op==='hold'&&pins.length<2&&typeof x.claim==='string'&&!pins.some(p=>p.claim===x.claim)){
   const f=ring.find(r=>r.write===x.write&&r.epoch===x.epoch&&r.complete);if(!f)return {error:'原始行尚未完整或已覆盖'};
   pins.push({...f,claim:x.claim});
 }else if(x.op==='release-hold'&&pins.some(p=>p.claim===x.claim)){pins=pins.filter(p=>p.claim!==x.claim);
 }else if(x.op==='read-hold'&&Number.isInteger(x.first)){
   return pins.find(p=>p.claim===x.claim)?.chunks.find(c=>c.first===x.first)??{error:'本启动代无保持页'};
 }else if(x.op==='drop'&&pending){s.lost.push({...pending});pending=null;}
 else if(x.op==='read'&&Number.isInteger(x.write)&&Number.isInteger(x.first)){
   const f=ring.find(r=>r.write===x.write&&r.epoch===x.epoch);return f?.chunks.find(c=>c.first===x.first)??{error:'帧槽已覆盖或该行未完成'};
 }else return {error:'状态不允许'};
 save(disk,s);return {boot:s.boot,epoch:s.epoch,pending};
}
serve(port,act);
