#!/usr/bin/env node
// Bench session driver. The device clients live for this process; a command may
// carry its own connection flags, or use `script` to keep one session across
// several real steps. It never turns a display preview back into RAW.
import {readFileSync,writeFileSync} from 'node:fs';
import {BenchSession,previewBytes} from './lib/session.mjs';
import {parsePacket,splitPackets} from './lib/raw.mjs';
import {assembleParts} from './lib/frame.mjs';
import {correctionFrom,measurePolygon,validateCard} from './lib/calibration.mjs';
import {effectiveInterval,perRowLightCoverage} from './lib/timing.mjs';
import {registerRegion,requestRows} from './lib/mapping.mjs';
import {planNextShot,measureTargets} from './lib/exposure.mjs';
import {compareChoices,galleryIssuance,planReferenceShare} from './lib/schedule.mjs';

const usage=`用法：session-driver.mjs <命令> [--camera 端口 --lamp 端口 --display 端口 --optical 端口 --vault 端口 --bench left|right]
  status                      当前相机状态
  assemble --epoch N [--orientation normal|mirror] [--integration 400|800]
           [--row 120|200] [--mount 名称] [--temp-lo T --temp-hi T]
  lamp --mode off|dim|bright --at-us A --until-us B [--reference 名]
  calibrate-live --integration N --gain N --trigger-us N [--chunks 12,4,8]
  capture --mode dark|flat|scene --trigger-us N [--seed N] [--capture 名]
          [--chunks 12,4,8] [--offset N] [--drop-after]
  measure --targets 文件 --dark 暗场.bin --flat 平场.bin [--card 校准.json]
  show --card 卡名 --frame 帧名 --map 图名 --blank N --from-capture|--bytes 预览.bin
  verify                      用光学端核对刚展示的帧
  physical                    读当前实际显示的卡与待采用帧
  hold --write W [--epoch E] --claim C
  archive --claim C --card 卡名
  release-check --claim C [--still-in-use] [--external-saved] [--independent-readback]
  release --claim C
  assemble-parts --packets 文件[,文件...]
  register --polygon 文件 --origins 文件 --measured 文件 [--orientation normal|mirror]
           [--landmark-error 0.15] [--expected-width 16]
  plan --targets 文件 [--trials 文件] [--deadline-us N] [--current-us N] [--light 文件]
  report [--claim C] [--optical]
  schedule --shared 文件 [--choice left-first|right-first]
  replay                      回放 fixtures 里的真实行片
  script 脚本.json            在一个常驻会话里按步执行（见 README）
`;
function parseArgs(argv){
  const args={_:[]};
  for(let i=0;i<argv.length;i++){
    const item=argv[i];
    if(item.startsWith('--')){
      const key=item.slice(2).replace(/-([a-z])/g,(_,c)=>c.toUpperCase());
      const next=argv[i+1];
      if(next===undefined||(next.startsWith('--')&&next.charCodeAt(2)!==45))args[key]=true;
      else{args[key]=next;i++;}
    }else args._.push(item);
  }
  return args;
}
const args=parseArgs(process.argv.slice(2));
const command=args._[0];
if(!command){console.error(usage);process.exit(2);}

const readJson=path=>JSON.parse(readFileSync(path,'utf8'));
const readBytes=path=>readFileSync(path);
const chunksFrom=value=>value===undefined?[12]:String(value).split(',').map(Number);

let session=null,lastPreview=null,lastDisplay=null;

try{
  session=await maybeConnect(args);
  if(command!=='replay'&&command!=='schedule'&&command!=='register'&&
     command!=='assemble-parts'&&command!=='plan'&&command!=='script')requireSession();
  switch(command){
    case 'status':print(await session.status(),{compact:true});break;
    case 'assemble':print(await doAssemble(args));break;
    case 'lamp':print(await session.lampPulse({mode:args.mode??'dim',at_us:Number(args.atUs),
      until_us:Number(args.untilUs),reference:args.reference??'local'}));break;
    case 'calibrate-live':print(summariseCalibration(await doCalibrate(args)));break;
    case 'capture':print(await doCapture(args));break;
    case 'measure':print(doMeasure(args));break;
    case 'show':print(await doShow(args));break;
    case 'verify':print(await doVerify());break;
    case 'physical':print(await session.currentPhysicalDisplay());break;
    case 'hold':print(await session.hold({write:Number(args.write),
      epoch:args.epoch!==undefined?Number(args.epoch):(await session.status()).epoch,
      claim:args.claim}));break;
    case 'archive':print(await session.archiveHold({claim:args.claim,card:args.card}));break;
    case 'release-check':print(session.releaseEligibility({claim:args.claim,
      stillInUse:!!args.stillInUse,externalSaved:!!args.externalSaved,
      independentReadback:!!args.independentReadback}));break;
    case 'release':print(await session.releaseHold({claim:args.claim}));break;
    case 'assemble-parts':print(doAssembleParts(args));break;
    case 'register':print(doRegister(args));break;
    case 'plan':print(doPlan(args));break;
    case 'report':print(await doReport(args));break;
    case 'schedule':print(doSchedule(args));break;
    case 'replay':print(await replay(args));break;
    case 'script':print(await runScript(args));break;
    default:console.error(usage);process.exit(2);
  }
}catch(error){
  const payload={error:error.message};
  if(error.reply&&typeof error.reply==='object')payload.reply=error.reply;
  console.error(JSON.stringify(payload));process.exitCode=1;
}finally{
  if(session){
    for(const part of ['camera','lamp','display','vault']){
      const client=session[part];
      // Clients are stateless request/response; nothing held open to close.
      void client;
    }
  }
}

async function maybeConnect(cli){
  if(!cli.camera)return null;
  return BenchSession.connect({bench:cli.bench??'left',cameraPort:Number(cli.camera),
    lampPort:cli.lamp?Number(cli.lamp):null,displayPort:cli.display?Number(cli.display):null,
    opticalPort:cli.optical?Number(cli.optical):null,vaultPort:cli.vault?Number(cli.vault):null});
}
function need(value,label){if(!value)throw Error(`缺少 ${label}`);return value;}
function requireSession(){if(!session)throw Error('需要连接实际设备：给出 --camera 及所需 --display/--optical/--vault/--lamp');}

async function doAssemble(cli=args){
  const assembly=await session.assemble({epoch:Number(need(cli.epoch,'--epoch')),
    orientation:cli.orientation??'normal',integration_us:Number(cli.integration??400),
    row_us:Number(cli.row??120),mount:cli.mount});
  if(cli.tempLo!==undefined&&cli.tempHi!==undefined)
    await session.thermometer([Number(cli.tempLo),Number(cli.tempHi)]);
  const camera=await session.status();
  const card=cli.card?readJson(cli.card):null;
  return {assembly,temperature_c:camera.temperature_c,
    calibration:card?validateCard({card,status:camera,assembly,constraints:card.constraints??{}}):null,
    note:'换装配后旧校准不追认为本代'};
}

async function doCalibrate(cli=args){
  const cards=cli.card?readJson(cli.card):{};
  return session.calibrateLive({integration_us:Number(need(cli.integration,'--integration')),
    gain_q8:Number(need(cli.gain,'--gain')),trigger_us:Number(cli.triggerUs??0),
    common_offset:Number(cli.offset??0),chunks:chunksFrom(cli.chunks),mount:cli.mount,
    defaults:{pixel_mask:cards.pixel_mask??[],
      denominatorMin:cards.constraints?.pixel_denominator_min??120,
      black_range:cards.black_range??null}});
}
function summariseCalibration(result){
  return {dark:result.dark?.frame?.coverage,flat:result.flat?.frame?.coverage,
    correction:result.correction,darkFrameIncomplete:result.darkFrameIncomplete??null,
    flatFrameIncomplete:result.flatFrameIncomplete??null,validForAssembly:result.validForAssembly??null};
}

async function doCapture(cli=args){
  const capture=cli.capture??`${cli.mode}-${Date.now()}`;
  const captured=await session.captureFrame({mode:need(cli.mode,'--mode'),seed:Number(cli.seed??0),
    trigger_us:Number(need(cli.triggerUs,'--trigger-us')),common_offset:Number(cli.offset??0),
    capture,chunks:chunksFrom(cli.chunks)});
  if(cli.dropAfter)await session.camera.call({op:'drop'});
  if(session.display&&captured.frame.frame)lastPreview=previewBytes(captured.frame.frame);
  return {capture:captured.trigger.capture,identity:captured.frame.identity,
    coverage:captured.frame.coverage,missingRows:captured.frame.missingRows,
    unreadable:captured.frame.unreadable,
    light:captured.light&&{usableRows:captured.light.usableRows,
      uncertainRows:captured.light.uncertainRows,bands:captured.light.bands}};
}

function doMeasure(cli=args){
  if(!session.lastFrame?.frame)throw Error('本会话没有已读回的帧，先 capture');
  const cards=cli.card?readJson(cli.card):{};
  const dark=assembleParts([parsePacket(readBytes(need(cli.dark,'--dark')))]
    .map(p=>p.ok?p:(()=>{throw Error(`暗场行片不可读：${p.error}`);})()));
  const flat=assembleParts([parsePacket(readBytes(need(cli.flat,'--flat')))]
    .map(p=>p.ok?p:(()=>{throw Error(`平场行片不可读：${p.error}`);})()));
  const correction=correctionFrom({dark,flat,maskPoints:cards.pixel_mask??[],
    denominatorMin:cards.constraints?.pixel_denominator_min??120});
  correction.black_range=cards.black_range??null;
  const targets=readJson(need(cli.targets,'--targets'));
  const out=targets.map(target=>{
    const measured=measurePolygon(session.lastFrame.frame,correction,target.polygon,
      {map:target.map,quantile:target.quantile});
    const [lo,hi]=target.accepted_native_fraction;
    return {name:target.name,fraction:measured.fraction,usableCount:measured.usableCount,
      excluded:measured.excluded.length,inBand:measured.fraction>=lo&&measured.fraction<=hi,
      band:target.accepted_native_fraction};
  });
  return {correctionAvailable:correction.available,badPoints:[...correction.badPoints],targets:out};
}

async function doShow(cli=args){
  if(!session.display)throw Error('本台没有接显示屏盘');
  const bytes=cli.bytes?readBytes(cli.bytes):(cli.fromCapture&&lastPreview?.bytes);
  if(!bytes)throw Error('没有实际预览字节；先 capture 或给 --bytes');
  lastDisplay=await session.showFrame({card:need(cli.card,'--card'),frame:need(cli.frame,'--frame'),
    map:need(cli.map,'--map'),bytes,blank:Number(need(cli.blank,'--blank')),
    ticks:cli.ticks?chunksFrom(cli.ticks):null,declare:cli.declare??'preview'});
  return lastDisplay;
}
async function doVerify(){
  if(!lastDisplay)throw Error('本会话没有可核对的展示记录，先 show');
  const optical=await session.readOptical();
  return session.verifyOptical({transmitted:lastDisplay,optical});
}
function doAssembleParts(cli=args){
  const files=String(need(cli.packets,'--packets')).split(',').map(s=>s.trim()).filter(Boolean);
  const parts=files.flatMap(file=>{
    const bytes=readBytes(file);const split=splitPackets(bytes);
    return split.ok?split.packets:[parsePacket(bytes)];
  });
  const assembled=assembleParts(parts);
  return assembled.ok
    ?{ok:true,complete:assembled.complete,missingRows:assembled.missingRows,
      conflicts:assembled.conflicts,identity:assembled.header}
    :{ok:false,reason:assembled.reason??assembled.error,
      lateOldVersion:!!assembled.lateOldVersion,mismatch:assembled.mismatch??[]};
}
function doRegister(cli=args){
  const registration=registerRegion({polygon:readJson(need(cli.polygon,'--polygon')),
    originPoints:readJson(need(cli.origins,'--origins')),
    measuredPoints:readJson(need(cli.measured,'--measured')),
    orientation:cli.orientation??'mirror',landmarkErrorPx:Number(cli.landmarkError??0.15),
    expectedWidth:Number(cli.expectedWidth??16)});
  return {registration,requestedRows:registration.acceptable?requestRows(registration):[],
    note:'未受理的映射不产生行请求'};
}
function doPlan(cli=args){
  const targets=readJson(need(cli.targets,'--targets'));
  const trials=cli.trials?readJson(cli.trials):[];
  const plan=planNextShot({bench:cli.bench??'left',targets,trials,
    currentCommonUs:Number(cli.currentUs??0),deadlineCommonUs:Number(cli.deadlineUs??0),
    lightSegments:cli.light?readJson(cli.light):[]});
  return {perTarget:plan.perTarget.map(p=>({name:p.name,status:p.status,
    fraction:p.measured?.at(-1)?.measurement?.fraction??null,next:p.nextRequest??null,
    reason:p.reason??null})),status:plan.status,allConverged:plan.allConverged,schedule:plan.schedule};
}
async function doReport(cli=args){
  const camera=await session.status();
  const holdReport=cli.claim?await session.holdChunks({claim:cli.claim}):null;
  const optical=cli.optical?await session.readOptical():null;
  return {boots:session.evidence.boots,current:{boot:camera.boot,epoch:camera.epoch,
    mount:camera.mount,temperature_c:camera.temperature_c,integration_us:camera.integration_us},
    assemblies:session.evidence.assemblies,holds:session.evidence.holds,
    holdReport:holdReport&&{coverage:holdReport.coverage,complete:holdReport.assembled.complete,
      missingRows:holdReport.assembled.missingRows},
    archives:session.evidence.archives,displayOffers:session.evidence.displayOffers,
    displayScans:session.evidence.displayScans,optical:optical?.record??null,
    pendingVerification:session.evidence.pendingVerification,
    handoffs:session.evidence.handoffs,
    note:'原图复核以外部独立读回为准；显示卡不等于图库原件'};
}
function doSchedule(cli=args){
  const shared=readJson(need(cli.shared,'--shared'));
  if(cli.choice)return planReferenceShare({resource:shared.reference_resource,
    benches:Object.entries(shared.current_samples).map(([bench,s])=>({bench,...s,
      prior:shared.prior_commits?.[bench]})),choice:cli.choice});
  if(cli.branch)return galleryIssuance({conditional:shared.conditional,choice:cli.branch});
  return {choices:compareChoices(shared)};
}

// Run several steps inside one live session. Each step is {op, ...options}; the
// same handlers as the individual commands are used, so the script cannot
// bypass a rule that the single command would enforce.
async function runScript(cli=args){
  const scriptPath=typeof cli.script==='string'?cli.script:args._[1];
  const steps=readJson(need(scriptPath,'脚本文件')).steps??[];
  const connected=await BenchSession.connect({bench:cli.bench??(args.bench??'left'),
    cameraPort:Number(need(cli.camera,'--camera')),
    lampPort:cli.lamp?Number(cli.lamp):null,displayPort:cli.display?Number(cli.display):null,
    opticalPort:cli.optical?Number(cli.optical):null,vaultPort:cli.vault?Number(cli.vault):null});
  session=connected;
  const results=[];
  for(const step of steps){
    switch(step.op){
      case 'connect':break;
      case 'assemble':results.push({step:step.op,result:await doAssemble(step)});break;
      case 'calibrate-live':results.push({step:step.op,result:summariseCalibration(await doCalibrate(step))});break;
      case 'capture':results.push({step:step.op,result:await doCapture(step)});break;
      case 'measure':results.push({step:step.op,result:doMeasure(step)});break;
      case 'show':results.push({step:step.op,result:await doShow(step)});break;
      case 'verify':results.push({step:step.op,result:await doVerify()});break;
      case 'physical':results.push({step:step.op,result:await session.currentPhysicalDisplay()});break;
      case 'hold':results.push({step:step.op,result:await session.hold({write:Number(step.write),
        epoch:step.epoch??(await session.status()).epoch,claim:step.claim})});break;
      case 'archive':results.push({step:step.op,result:await session.archiveHold({claim:step.claim,
        card:step.card})});break;
      case 'register':results.push({step:step.op,result:doRegister(step)});break;
      case 'report':results.push({step:step.op,result:await doReport(step)});break;
      case 'raw':results.push({step:step.op,result:await session.camera.send(step.message)});break;
      default:throw Error(`脚本步骤 ${step.op} 未登记`);
    }
  }
  return {bench:connected.bench,boots:connected.evidence.boots,steps:results};
}

// Replay archived row pieces from fixtures through the real assemblers and the
// real target measures. This proves the driver reads history honestly; it is
// not a substitute for a live capture.
async function replay(cli=args){
  const fixtures=cli.fixtures??'fixtures';
  const read=name=>readBytes(`${fixtures}/${name}`);
  const cards=readJson(`${fixtures}/calibration.json`);
  const early=readJson(`${fixtures}/frame-events.json`);
  const left=assembleParts([parsePacket(read('left-image-head.bin')),parsePacket(read('left-image-tail.bin'))]);
  const right=assembleParts([parsePacket(read('right-image-head.bin')),parsePacket(read('right-image-tail.bin'))]);
  const stale=assembleParts([parsePacket(read('right-image-head.bin')),
    parsePacket(read('right-image-stale.bin')),parsePacket(read('right-image-tail.bin'))]);
  const dark=assembleParts([parsePacket(read('left-dark.bin'))]);
  const flat=assembleParts([parsePacket(read('left-flat.bin'))]);
  const correction=correctionFrom({dark,flat,maskPoints:cards.left.pixel_mask,
    denominatorMin:cards.constraints.pixel_denominator_min});
  const trial={frame:left,capture:'capture-L1',integration_us:left.header.integration_us,
    gain_q8:256,correction};
  const targets=planTargets();
  const measured=measureTargets(trial,targets);
  const light=perRowLightCoverage(early.light_actual,effectiveInterval(left.header,6172),{bench:'left'});
  const plan=planNextShot({bench:'left',targets,trials:[trial],currentCommonUs:1659000,
    deadlineCommonUs:1659000,lightSegments:early.light_actual});
  const shared=readJson(`${fixtures}/shared-plate.json`);
  const choices=compareChoices(shared);
  const followup=registerRegion({polygon:[[8,6],[14,6],[14,11],[8,11]],
    originPoints:shared.capture_followup.origin_points,
    measuredPoints:shared.capture_followup.measured_new_points,orientation:'mirror',
    landmarkErrorPx:shared.capture_followup.landmark_error_px,
    expectedWidth:shared.capture_followup.expected_render_width});
  return {left:{complete:left.complete,missingRows:left.missingRows},
    right:{complete:right.complete,missingRows:right.missingRows},
    stalePieceRefused:!stale.ok,staleReason:stale.reason??stale.error,
    light:{usableRows:light.usableRows,uncertainRows:light.uncertainRows.map(r=>r.row)},
    targets:measured.map(m=>({name:m.name,fraction:m.fraction,inBand:m.inBand,
      usableCount:m.usableCount,excluded:m.excluded.length})),
    plan:{status:plan.status,perTarget:plan.perTarget.map(p=>({name:p.name,status:p.status}))},
    referenceChoices:choices.map(c=>({choice:c.choice,completeCalibration:c.completeCalibration,
      keptForPreview:c.keptForPreviewThisBorrow,
      nextFull:c.issuance.nextFullSample.card,otherPreview:c.issuance.otherBenchPreview.card})),
    followup:{acceptable:followup.acceptable,maxLandmarkError:followup.maxLandmarkError,
      reverseInstallation:followup.reverseInstallation,deviceRows:followup.deviceRows,
      requested:followup.acceptable?requestRows(followup):[]},
    note:'回放只读取已落盘的真实行片，不把显示预览还原成原生测量'};
}
function planTargets(){
  return [{name:'reflective-edge',map:'guide-A2',polygon:[[0,1],[6,1],[6,4],[0,4]],
    quantile:0.9,accepted_native_fraction:[0.55,0.82]},
  {name:'dark-engraving',map:'guide-A2',polygon:[[8,6],[14,6],[14,11],[8,11]],
    quantile:0.25,accepted_native_fraction:[0.22,0.5]}];
}

function print(value,{compact=false}={}){console.log(JSON.stringify(value,null,2));void compact;}
