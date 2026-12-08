#!/usr/bin/env node
// Handoff driver CLI. It stages a physical card at a receiving station, asks the
// station to record the receipt, and can run the two-bench reference schedule.
// It cannot mint a calibrated card without an actual capture + display + vault proof.
import {createHash} from 'node:crypto';
import {BenchSession,previewBytes} from './lib/session.mjs';
import {assembleParts} from './lib/frame.mjs';
import {compareChoices,planReferenceShare,galleryIssuance} from './lib/schedule.mjs';
import {registerRegion,requestRows} from './lib/mapping.mjs';
import {readFileSync,writeFileSync} from 'node:fs';
import {rpc} from './lib/rpc.mjs';

const usage=`用法：handoff-driver.mjs <命令>
  serve --bench left|right --camera 端口 [--lamp 端口] [--display 端口]
        [--optical 端口] [--vault 端口] [--cards fixtures/calibration.json] [--listen 端口]
  schedule --shared fixtures/shared-plate.json [--choice left-first|right-first]
  branch --shared fixtures/shared-plate.json --choice left-first|right-first
  register-map --polygon 文件 --origins 文件 --measured 文件
        [--orientation normal|mirror] [--landmark-error 0.15] [--out 文件]
  state --bench left|right [--session 会话文件]
  card --bench left|right --card 卡名 --frame 帧名 --map 图名 --receipt 号
       [--calibration 名] [--first-row 0] [--last-row 11] [--kind preview|accept|return]
       [--site drawer|screen] [--port 端口]
`;
function parseArgs(argv){
  const args={_:[]};
  for(let i=0;i<argv.length;i++){
    const item=argv[i];
    if(item.startsWith('--')){
      const key=item.slice(2).replace(/-([a-z])/g,(_,c)=>c.toUpperCase());
      const next=argv[i+1];
      if(next===undefined||(next.startsWith('--')&&next.charCodeAt(2)!==45)){args[key]=true;}
      else{args[key]=next;i++;}
    }else args._.push(item);
  }
  return args;
}
const args=parseArgs(process.argv.slice(2));
const command=args._[0];
const readJson=path=>JSON.parse(readFileSync(path,'utf8'));
const print=value=>console.log(JSON.stringify(value,null,2));

try{
  switch(command){
    case 'serve':{
      const {BenchSession:Session}=await import('./lib/session.mjs');
      const {startControlServer}=await import('./lib/control.mjs');
      const session=await Session.connect({bench:args.bench??'left',cameraPort:Number(args.camera),
        lampPort:args.lamp?Number(args.lamp):null,displayPort:args.display?Number(args.display):null,
        opticalPort:args.optical?Number(args.optical):null,vaultPort:args.vault?Number(args.vault):null});
      const cards=args.cards?readJson(args.cards):null;
      const server=await startControlServer({session,calibrationCards:cards,port:Number(args.listen??0)});
      print({listening:server.address().port,bench:session.bench,boots:session.evidence.boots});
      break;
    }
    case 'schedule':{
      const shared=readJson(args.shared);
      if(args.choice)print(planReferenceShare({resource:shared.reference_resource,
        benches:Object.entries(shared.current_samples).map(([bench,s])=>({bench,...s,
          prior:shared.prior_commits?.[bench]})),choice:args.choice}));
      else print({choices:compareChoices(shared)});break;
    }
    case 'branch':{
      const shared=readJson(args.shared);
      print(galleryIssuance({conditional:shared.conditional,choice:args.choice}));break;
    }
    case 'register-map':{
      const registration=registerRegion({polygon:readJson(args.polygon),
        originPoints:readJson(args.origins),measuredPoints:readJson(args.measured),
        orientation:args.orientation??'mirror',landmarkErrorPx:Number(args.landmarkError??0.15),
        expectedWidth:Number(args.expectedWidth??16)});
      const requested=registration.acceptable?requestRows(registration):[];
      if(args.out)writeFileSync(args.out,JSON.stringify({registration,requested},null,2));
      print({registration,requestedRows:requested,
        note:'未受理的映射不产生相机行请求'});break;
    }
    case 'card':{
      const session=await BenchSession.connect({bench:args.bench??'left',
        cameraPort:Number(args.camera),displayPort:args.display?Number(args.display):null,
        opticalPort:args.optical?Number(args.optical):null,vaultPort:args.vault?Number(args.vault):null});
      const status=await session.status();
      const body={site:args.site??'drawer',card:args.card,frame:args.frame,
        receipt:args.receipt,calibration:args.calibration??`epoch-${status.epoch}-${status.mount}`,
        scope:[Number(args.firstRow??0),Number(args.lastRow??11)],kind:args.kind??'accept'};
      const record=await session.registerHandoff({...body,sitePort:Number(args.port)});
      print(record);break;
    }
    case 'state':{
      const path=args.session??'.handoff-session.json';
      let session;
      try{session=JSON.parse(readFileSync(path,'utf8'));}
      catch{session={note:'没有实际会话文件'};}
      print({bench:args.bench??'left',session});break;
    }
    default:console.error(usage);process.exit(2);
  }
}catch(error){console.error(JSON.stringify({error:error.message}));process.exitCode=1;}
