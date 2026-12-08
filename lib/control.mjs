import {createServer} from 'node:http';
import {assembleParts} from './frame.mjs';
import {perRowLightCoverage} from './timing.mjs';
import {registerRegion,requestRows} from './mapping.mjs';
import {planNextShot,measureTargets,exposureProduct} from './exposure.mjs';
import {validateCard} from './calibration.mjs';
import {HEIGHT,WIDTH} from './raw.mjs';

// Local HTTP control plane around one BenchSession. Every action returns JSON
// and appends evidence; nothing here invents bytes the hardware did not produce.
export function createControlServer({session,calibrationCards,cardsForTargets=null}){
  const bench=session.bench;
  const cards=calibrationCards;
  let lastOptical=null,lastDisplay=null,lastAssembly=null,lastPlan=null,lastCapture=null;

  const readJson=async req=>{
    const parts=[];for await(const part of req)parts.push(part);
    return JSON.parse(Buffer.concat(parts).toString('utf8')||'{}');
  };
  const reply=(res,status,body)=>{res.statusCode=status;res.setHeader('content-type','application/json');res.end(JSON.stringify(body));};

  const server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,'http://127.0.0.1');
      const route=routeKey(req.method,url.pathname);
      if(route==='status')return reply(res,200,await status());
      if(route==='evidence')return reply(res,200,session.evidenceSummary());
      if(route==='optical')return reply(res,200,(lastOptical=await session.readOptical()));
      if(route==='calibration')return reply(res,200,await calibrationReport());
      if(route==='assembly')return reply(res,200,await doAssembly(await readJson(req)));
      if(route==='thermometer')return reply(res,200,await session.thermometer((await readJson(req)).bounds??null));
      if(route==='arm')return reply(res,200,await doArm(await readJson(req)));
      if(route==='capture')return reply(res,200,await doCapture(await readJson(req)));
      if(route==='plan')return reply(res,200,doPlan(await readJson(req)));
      if(route==='run')return reply(res,200,await doRun(await readJson(req)));
      if(route==='display')return reply(res,200,await doShow(await readJson(req)));
      if(route==='verify')return reply(res,200,verifyNow());
      if(route==='physical')return reply(res,200,await session.currentPhysicalDisplay());
      if(route==='hold')return reply(res,200,await doHold(await readJson(req)));
      if(route==='archive')return reply(res,200,await doArchive(await readJson(req)));
      if(route==='release')return reply(res,200,doRelease(await readJson(req)));
      if(route==='assemble')return reply(res,200,doAssemble(await readJson(req)));
      if(route==='register')return reply(res,200,doRegister(await readJson(req)));
      if(route==='handoff')return reply(res,200,await doHandoff(await readJson(req)));
      if(route==='report')return reply(res,200,await fullReport(await readJson(req)));
      if(route==='calibrate-live')return reply(res,200,await doCalibrateLive(await readJson(req)));
      reply(res,404,{error:'控制面没有这个动作',path:url.pathname});
    }catch(error){reply(res,422,{error:error.message,reply:error.reply??null});}
  });

  async function status(){
    const camera=await session.camera.call({op:'status'});
    const lamp=await session.lampState();
    const display=await session.displayState();
    return {bench,boots:session.evidenceSummary().currentBoots,
      camera,lamp:lamp&&{boot:lamp.boot,holder:lamp.holder,history:lamp.history},
      display,lastDisplay,lastOptical,
      assembly:lastAssembly,lastCapture:lastCapture&&{capture:lastCapture.trigger.capture,
        coverage:lastCapture.frame.coverage,missingRows:lastCapture.frame.missingRows},
      pendingVerification:session.evidence.pendingVerification};
  }

  async function doAssembly(body){
    const assembly=await session.assemble({epoch:body.epoch,orientation:body.orientation??'normal',
      integration_us:body.integration_us??cards?.constraints?.integration_us??400,
      row_us:body.row_us??cards?.constraints?.row_clock_us??120,mount:body.mount});
    if(body.temperature_c!==undefined)await session.thermometer(body.temperature_c);
    lastAssembly={...assembly,temperature_c:body.temperature_c??null};
    return {assembly:lastAssembly,calibration:await calibrationReport()};
  }

  // Card validity is stated against the assembly that is live right now. A card
  // from the previous mount/epoch is stale, not "mostly valid".
  async function calibrationReport(){
    const card=cards?.[bench];
    const camera=await session.camera.call({op:'status'});
    const result=validateCard({card,status:{...camera,mount:lastAssembly?.mount??camera.mount},
      assembly:lastAssembly??{mount:camera.mount},packets:{},constraints:cards?.constraints??{}});
    return {bench,card:card&&{sensor:card.sensor,mount:card.mount,boot:card.boot,epoch:card.epoch,
      temp_c:card.temp_c,black_range:card.black_range,pixel_mask:card.pixel_mask},
      valid:result.valid,reasons:result.reasons,currentAssembly:lastAssembly,
      live:{boot:camera.boot,epoch:camera.epoch,mount:lastAssembly?.mount??camera.mount,
        temperature_c:camera.temperature_c},
      note:'旧报告不随换片追认为新版；只能用同一次装配、温度带与灯输出校正'};
  }

  async function doArm(body){
    if(!body.setting||!body.integration_us||!body.gain_q8)throw new Error('装载需要 setting、integration_us、gain_q8');
    const statusNow=await session.camera.call({op:'status'});
    const reply=await session.arm(body);
    return {armed:reply.armed,prior:{pending:statusNow.pending,armed:statusNow.armed,latches:statusNow.latches},
      note:'已发出的半帧仍沿用旧档；只有达到时标的新帧触发才装载新档'};
  }

  async function doCapture(body){
    if(!body.capture||!body.mode)throw new Error('采集需要 capture 与 mode');
    const chunks=body.chunks??[12];
    const captured=await session.captureFrame({mode:body.mode,seed:body.seed??0,
      trigger_us:body.trigger_us??0,common_offset:body.common_offset??0,capture:body.capture,chunks});
    // Drop-in: a real interruption keeps rows already made in this boot, but the
    // in-flight frame cannot later be claimed complete.
    if(body.dropAfterChunks){
      await session.camera.call({op:'drop'});
      lastCapture=captured;captured.dropped=true;
      return {trigger:captured.trigger,dropped:true,chunks:captured.chunks??null,
        frame:captured.frame,note:'实际中断；已产生行仍在当地盘，未完成帧不得当完整原件'};
    }
    lastCapture=captured;
    const measurement=body.targets?measureOn(captured,targetsFor(body.targets),captured.light):null;
    return {trigger:captured.trigger,frame:captured.frame,light:captured.light,measurement,
      note:'逐行真实积分区间；未读回的行不是零，也不补字节'};
  }

  function targetsFor(targets){return targets;}

  function measureOn(captured,targets,light){
    if(!captured.frame.frame)return null;
    const trial={frame:captured.frame.frame,capture:captured.trigger.capture,
      integration_us:captured.trigger.integration_us,gain_q8:captured.trigger.gain_q8,
      latch:null,light:light??null,correction:session.correction};
    return {targets:measureTargets(trial,targets),trial:{capture:trial.capture,
      integration_us:trial.integration_us,gain_q8:trial.gain_q8}};
  }

  function doPlan(body){
    const targets=body.targets??cardsForTargets??[];
    if(!targets?.length)throw new Error('没有教师给的目标多边形与容许亮度带');
    lastPlan=planNextShot({bench,targets,trials:body.trials??[],
      currentCommonUs:body.currentCommonUs??0,deadlineCommonUs:body.deadlineCommonUs??null,
      lightSegments:body.lightSegments??[],rowUs:body.rowUs??cards?.constraints?.row_clock_us??120,
      settleUs:body.settleUs??null,armLeadUs:body.armLeadUs??600,maxTrialCount:body.maxTrialCount??5});
    return lastPlan;
  }

  // A real trial: arm, wait for the next trigger, advance real rows, read them
  // back, then measure each target on the pixels the board actually produced.
  async function doRun(body){
    if(!body.targets?.length||!body.integration_us||!body.gain_q8||body.trigger_us===undefined)
      throw new Error('实际照测需要目标、积分、增益与触发时标');
    const statusBefore=await session.camera.call({op:'status'});
    if(statusBefore.pending)throw new Error('上一帧未结束，不能装载新的曝光');
    if(statusBefore.armed)throw new Error('板上已有未采用的待装载档位');
    await session.arm({setting:body.setting??`${body.integration_us}-${body.gain_q8}`,
      not_before_us:body.not_before_us??body.trigger_us,integration_us:body.integration_us,gain_q8:body.gain_q8});
    const captured=await session.captureFrame({mode:body.mode??'scene',seed:body.seed??0,
      trigger_us:body.trigger_us,common_offset:body.common_offset??0,capture:body.capture,chunks:body.chunks??[12]});
    const after=await session.camera.call({op:'status'});
    const latch=after.latches.find(l=>l.capture===captured.trigger.capture)??null;
    const trial={frame:captured.frame.frame,capture:captured.trigger.capture,
      bench,trigger_us:body.trigger_us,common_offset:body.common_offset??0,
      integration_us:captured.frame.identity?.integration_us??body.integration_us,
      gain_q8:latch?.gain_q8??body.gain_q8,latch,light:captured.light,correction:session.correction};
    const measurement=captured.frame.frame?measureTargets(trial,body.targets):[];
    const inBand=measurement.filter(m=>m.inBand);
    const lightSegments=body.lightSegments??(await session.lampHistory()).segments??[];
    lastPlan=planNextShot({bench,targets:body.targets,trials:[...(body.priorTrials??[]),trial],
      currentCommonUs:body.trigger_us+(body.common_offset??0)+
        (captured.frame.identity?.integration_us??body.integration_us)+(body.settleUs??HEIGHT*(captured.frame.identity?.row_us??120)),
      deadlineCommonUs:body.deadlineCommonUs??null,lightSegments,
      rowUs:captured.frame.identity?.row_us??120,maxTrialCount:body.maxTrialCount??5});
    return {trial:{capture:trial.capture,integration_us:trial.integration_us,
      gain_q8:trial.gain_q8,latch:latch&&{at_us:latch.at_us,integration_us:latch.integration_us,gain_q8:latch.gain_q8},
      exposureProduct:exposureProduct(trial.integration_us,trial.gain_q8)},
      measurement,frame:{missingRows:captured.frame.missingRows,coverage:captured.frame.coverage,
        identity:captured.frame.identity},
      light:captured.light,nextPlan:lastPlan,
      verdict:inBand.length===body.targets.length?'both-targets-in-band'
        :inBand.length?'partial-targets-in-band':'no-target-in-band'};
  }

  async function doShow(body){
    const bytes=body.bytes?Buffer.from(body.bytes,'base64'):null;
    if(!bytes)throw new Error('显示需要实际 192 字节灰度（定性预览映射）');
    const record=await session.showFrame({card:body.card,frame:body.frame,map:body.map,
      bytes,blank:body.blank,ticks:body.ticks??null,declare:body.declare??'preview'});
    lastDisplay=record;
    return {display:record,note:'只有达到实际垂直空白的帧才算已展示；重开丢待采用内存但保留已显示实体卡'};
  }

  async function verifyNow(){
    if(!lastDisplay)throw new Error('没有可核对的展示记录');
    lastOptical=await session.readOptical();
    return session.verifyOptical({transmitted:lastDisplay,optical:lastOptical});
  }

  async function doHold(body){
    if(!body.claim)throw new Error('保持页需要 claim');
    const epoch=body.epoch??(await session.camera.call({op:'status'})).epoch;
    return {hold:await session.hold({write:body.write,epoch,claim:body.claim}),
      note:'只对实存且完整的原始环帧；未锁定槽位不是交接原件'};
  }

  async function doArchive(body){
    if(!body.claim||!body.card)throw new Error('封存需要 claim 与 card');
    return session.archiveHold({claim:body.claim,card:body.card,bytesPerWrite:body.bytesPerWrite??4096});
  }

  function doRelease(body){
    if(!body.claim)throw new Error('释放需要 claim');
    if(body.dryRun||body.externalSaved!==undefined||body.stillInUse||body.independentReadback!==undefined)
      return session.releaseEligibility({claim:body.claim,stillInUse:body.stillInUse??false,
        externalSaved:body.externalSaved??false,independentReadback:body.independentReadback??false});
    return session.releaseHold({claim:body.claim});
  }

  function doAssemble(body){
    const parts=body.packets??[];
    const assembled=assembleParts(parts);
    return assembled.ok
      ?{ok:true,complete:assembled.complete,missingRows:assembled.missingRows,conflicts:assembled.conflicts,
        identity:assembled.header,coverage:assembled.missingRows}
      :{ok:false,reason:assembled.reason??assembled.error,lateOldVersion:assembled.lateOldVersion??false,
        mismatch:assembled.mismatch??[]};
  }

  function doRegister(body){
    const registration=registerRegion({polygon:body.polygon,originPoints:body.originPoints,
      measuredPoints:body.measuredPoints,orientation:body.orientation??'normal',
      landmarkErrorPx:body.landmarkErrorPx??0.25,expectedWidth:body.expectedWidth??WIDTH});
    const rows=registration.acceptable?requestRows(registration,{segments:body.segments??null}):[];
    return {registration,requestedRows:rows,
      note:'受理端区域按实际地标、拉伸与反向装配落到设备列；未受理不动相机行请求'};
  }

  async function doHandoff(body){return session.registerHandoff(body);}

  async function doCalibrateLive(body){
    if(!body.integration_us||!body.gain_q8)throw new Error('现场暗/平场需要积分与增益');
    const result=await session.calibrateLive({integration_us:body.integration_us,gain_q8:body.gain_q8,
      trigger_us:body.trigger_us??0,common_offset:body.common_offset??0,chunks:body.chunks??[12],
      mount:lastAssembly?.mount??body.mount,
      defaults:{pixel_mask:cards?.[bench]?.pixel_mask??[],denominatorMin:cards?.constraints?.pixel_denominator_min??120,
        black_range:cards?.[bench]?.black_range??null}});
    return {...result,calibration:await calibrationReport()};
  }

  // Full-picture report: current assembly, calibration validity, observable and
  // uncertain rows, hold state, optical physical readback, vault proof.
  async function fullReport(body={}){
    const camera=await session.camera.call({op:'status'});
    const holdReport=body.claim?await session.holdChunks({claim:body.claim}):null;
    const optical=body.readOptical?await session.readOptical():lastOptical;
    return {bench,generatedAt:new Date().toISOString(),
      current:{boot:camera.boot,epoch:camera.epoch,mount:lastAssembly?.mount??camera.mount,
        integration_us:camera.integration_us,temperature_c:camera.temperature_c,orientation:camera.orientation},
      calibration:await calibrationReport(),
      assemblyHistory:session.evidence.assemblies,
      holds:session.evidence.holds,
      holdReport:holdReport&&{coverage:holdReport.coverage,complete:holdReport.assembled.complete,
        missingRows:holdReport.assembled.missingRows},
      archives:session.evidence.archives,
      optical:optical&&{ok:optical.ok,record:optical.record??null},
      pendingVerification:session.evidence.pendingVerification,
      handoffs:session.evidence.handoffs,
      note:'原图复核只有在外部已实际保存且独立收件端能读回时才成立；新显示卡不等于图柜已保住原始测量'};
  }

  server.session=session;
  return server;
}

function routeKey(method,path){
  if(method==='GET'){
    if(path==='/status')return 'status';
    if(path==='/evidence')return 'evidence';
    if(path==='/optical')return 'optical';
    if(path==='/calibration')return 'calibration';
    if(path==='/physical')return 'physical';
    if(path==='/report')return 'report';
  }
  if(method!=='POST')return null;
  return {
    '/assembly':'assembly','/thermometer':'thermometer','/arm':'arm','/capture':'capture',
    '/trials/plan':'plan','/trials/run':'run','/display/show':'display','/display/verify':'verify',
    '/hold':'hold','/hold/archive':'archive','/hold/release':'release','/assemble':'assemble',
    '/map/register':'register','/handoff':'handoff','/calibrate/live':'calibrate-live',
    '/report':'report',
  }[path]??null;
}

export function startControlServer(options){
  const server=createControlServer(options);
  return new Promise(resolve=>{
    server.listen(Number(options.port??0),options.host??'127.0.0.1',()=>resolve(server));
  });
}
