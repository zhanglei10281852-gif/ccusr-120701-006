#!/usr/bin/env node
// Camera-board driver CLI for the teaching bench. It speaks the board's own
// JSON-line protocol and never fabricates RAW bytes: previews go through an
// explicitly lossy display map, originals stay in the board/vault RAW pipeline.
import {rpc} from './lib/rpc.mjs';
import {parsePacket,MODE,ORIENTATION} from './lib/raw.mjs';
import {readFileSync} from 'node:fs';

const usage=`用法：
  camera-driver.mjs status <端口>
  camera-driver.mjs configure <端口> --boot B --epoch E [--orientation normal|mirror]
      [--integration 400|800] [--row 120|200] [--mount 名称]
  camera-driver.mjs trigger <端口> --boot B --mode dark|flat|scene --trigger-us N [--seed N]
      [--capture 名称] [--offset N]
  camera-driver.mjs advance <端口> --boot B --rows N
  camera-driver.mjs read <端口> --boot B --epoch E --write W --first R
  camera-driver.mjs read-frame <端口> --boot B --epoch E --write W
  camera-driver.mjs arm <端口> --boot B --setting S --not-before-us N --integration 200|400|800|1600 --gain 256|384|512|768
  camera-driver.mjs hold <端口> --boot B --epoch E --write W --claim C
  camera-driver.mjs read-hold <端口> --boot B --claim C --first R
  camera-driver.mjs release-hold <端口> --boot B --claim C
  camera-driver.mjs inspect <文件>       解析已落盘的原生行片并逐行列可用性`;

function parseArgs(argv){
  const args={_:[]};
  for(let i=0;i<argv.length;i++){
    const item=argv[i];
    if(item.startsWith('--')){
      const key=item.slice(2).replace(/-([a-z])/g,(_,c)=>c.toUpperCase());
      const next=argv[i+1];
      if(next===undefined||next.startsWith('--'))args[key]=true;
      else{args[key]=next;i++;}
    }else args._.push(item);
  }
  return args;
}

const args=parseArgs(process.argv.slice(2));
const [command,first]=args._;
if(!command){console.error(usage);process.exit(2);}

function need(key){if(args[key]===undefined)throw Error(`缺少 --${key}`);return args[key];}
function int(key){return Number.parseInt(need(key),10);}

try{
  switch(command){
    case 'status':{
      const state=await rpc(first,{op:'status'});
      if(state.error)throw Error(state.error);
      console.log(JSON.stringify(compactStatus(state),null,2));break;
    }
    case 'configure':{
      const reply=await rpc(first,{boot:int('boot'),op:'configure',epoch:int('epoch'),
        orientation:args.orientation??'normal',integration_us:int('integration'),
        row_us:int('row'),...(args.mount!==undefined?{mount:args.mount}:{})});
      report(reply);break;
    }
    case 'trigger':{
      const reply=await rpc(first,{boot:int('boot'),op:'trigger',mode:need('mode'),
        seed:int('seed'),trigger_us:int('triggerUs'),capture:need('capture'),
        ...(args.offset!==undefined?{common_offset:int('offset')}:{})});
      report(reply);break;
    }
    case 'advance':{
      const reply=await rpc(first,{boot:int('boot'),op:'advance',rows:int('rows')});
      report(reply);break;
    }
    case 'read':{
      const reply=await rpc(first,{boot:int('boot'),op:'read',epoch:int('epoch'),
        write:int('write'),first:int('first')});
      if(reply.error){console.log(JSON.stringify(reply));break;}
      const packet=parsePacket(reply.bytes);
      console.log(JSON.stringify({encoding:'base64',bytes:reply.bytes,
        header:packet.header,modeName:MODE[packet.header.mode],
        orientationName:ORIENTATION[packet.header.orientation],
        valid:packet.ok,reason:packet.ok?null:packet.error,
        rows:packet.ok?{first:packet.header.first_row,count:packet.header.n_rows}:null,
        nativeRows:packet.ok?packet.storedRows:null,
        logicalRows:packet.ok?packet.logicalRows:null},null,2));
      break;
    }
    case 'read-frame':{
      const port=Number(first),boot=int('boot'),epoch=int('epoch'),write=int('write');
      const chunks=[];
      let firstRow=0;const seen=new Set();
      while(firstRow<12&&!seen.has(firstRow)){
        seen.add(firstRow);
        const reply=await rpc(port,{boot,op:'read',epoch,write,first:firstRow});
        if(reply.error){chunks.push({first:firstRow,error:reply.error});firstRow+=1;continue;}
        const packet=parsePacket(reply.bytes);
        if(!packet.ok){chunks.push({first:firstRow,error:packet.error});firstRow+=1;continue;}
        chunks.push({first:firstRow,header:packet.header,valid:true,
          natural:{first:packet.header.first_row,count:packet.header.n_rows}});
        firstRow=packet.header.first_row+packet.header.n_rows;
      }
      const present=Array.from({length:12},()=>false);
      for(const chunk of chunks)if(chunk.valid)for(let r=0;r<chunk.natural.count;r++)present[chunk.natural.first+r]=true;
      console.log(JSON.stringify({write,epoch,chunks,missingRows:present.map((yes,r)=>yes?null:r).filter(r=>r!==null),
        complete:present.every(Boolean)},null,2));
      break;
    }
    case 'arm':{
      const reply=await rpc(first,{boot:int('boot'),op:'arm',setting:need('setting'),
        not_before_us:int('notBeforeUs'),integration_us:int('integration'),gain_q8:int('gain')});
      report(reply);break;
    }
    case 'hold':{
      report(await rpc(first,{boot:int('boot'),op:'hold',epoch:int('epoch'),
        write:int('write'),claim:need('claim')}));break;
    }
    case 'read-hold':{
      const reply=await rpc(first,{boot:int('boot'),op:'read-hold',claim:need('claim'),first:int('first')});
      if(reply.error){console.log(JSON.stringify(reply));break;}
      const packet=parsePacket(reply.bytes);
      console.log(JSON.stringify({bytes:reply.bytes,header:packet.header,valid:packet.ok,
        reason:packet.ok?null:packet.error},null,2));break;
    }
    case 'release-hold':{
      report(await rpc(first,{boot:int('boot'),op:'release-hold',claim:need('claim')}));break;
    }
    case 'inspect':{
      const {parsePacket}=await import('./lib/raw.mjs');
      const bytes=readFileSync(first);
      const packet=parsePacket(bytes);
      console.log(JSON.stringify({file:first,valid:packet.ok,reason:packet.ok?null:packet.error,
        header:packet.header,storedRows:packet.storedRows??null,logicalRows:packet.logicalRows??null},null,2));
      break;
    }
    default:console.error(usage);process.exit(2);
  }
}catch(error){console.error(JSON.stringify({error:error.message}));process.exit(1);}

function report(reply){
  if(reply.error){console.log(JSON.stringify({ok:false,error:reply.error}));process.exitCode=1;return;}
  console.log(JSON.stringify({ok:true,...sanitise(reply)},null,2));
}
function sanitise(value){
  if(!value||typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(sanitise);
  const out={};
  for(const [key,item] of Object.entries(value)){
    if(key==='chunks'&&Array.isArray(item))out.chunks=item.map(c=>({first:c.first,count:c.count}));
    else out[key]=sanitise(item);
  }
  return out;
}
function compactStatus(state){
  return {boot:state.boot,epoch:state.epoch,mount:state.mount,orientation:state.orientation,
    integration_us:state.integration_us,row_us:state.row_us,bits:state.bits,width:state.width,height:state.height,
    temperature_c:state.temperature_c,pending:state.pending?{
      write:state.pending.write,frame:state.pending.frame,rows:state.pending.rows,
      trigger_us:state.pending.trigger_us,mode:state.pending.mode,capture:state.pending.capture}:null,
    armed:state.armed,pins:state.pins,ring:state.ring,latches:state.latches};
}
