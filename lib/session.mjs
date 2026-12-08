import {openClient,DeviceError} from './rpc.mjs';
import {assembleParts,coverageOf} from './frame.mjs';
import {parsePacket,HEIGHT,WIDTH} from './raw.mjs';
import {correctionFrom} from './calibration.mjs';
import {effectiveInterval,perRowLightCoverage} from './timing.mjs';
import {createHash} from 'node:crypto';

const sha256=b=>createHash('sha256').update(b).digest('hex');

// One teaching bench: a camera board, its lamp connection, one physical display,
// the optical head looking at that panel, and the independent original vault.
export class BenchSession{
  static async connect({bench,cameraPort,lampPort=null,displayPort=null,opticalPort=null,vaultPort=null}){
    if(!['left','right'].includes(bench))throw new Error(`未知台架 ${bench}`);
    const camera=await openClient(cameraPort,{label:`${bench}-camera`});
    const lamp=lampPort?await openClient(lampPort,{label:`${bench}-lamp`,probe:{op:'status'}}):null;
    const display=displayPort?await openClient(displayPort,{label:`${bench}-display`,probe:{op:'read'}}):null;
    const vault=vaultPort?await openClient(vaultPort,{label:`${bench}-vault`,probe:{op:'status'}}):null;
    return new BenchSession({bench,camera,lamp,display,opticalPort,vault});
  }

  constructor({bench,camera,lamp,display,opticalPort,vault}){
    this.bench=bench;this.camera=camera;this.lamp=lamp;this.display=display;
    this.opticalPort=opticalPort?Number(opticalPort):null;this.vault=vault;
    this.evidence={
      bench,connectedAt:new Date().toISOString(),
      boots:{camera:camera.boot,lamp:lamp?.boot??null,display:display?.boot??null,vault:vault?.boot??null},
      assemblies:[],trials:[],displayOffers:[],displayScans:[],holds:[],
      archives:[],handoffs:[],pendingVerification:[],lampPulses:[],
    };
    this.chunkLedger=new Map();
    this.trialSeq=0;
    this.correction=null;
    this.lastFrame=null;
    this.displayObligations=[];
  }

  async status(){return this.camera.call({op:'status'});}

  // Explicitly merge row pieces supplied by a caller (e.g. archived fixtures).
  // A same-named slot from another boot is refused, never silently completed.
  assembleFromParts(parts,options={}){return assembleParts(parts,options);}

  // Reboot a child device and reopen its client. Each device's boot is its own:
  // the camera, the display, the lamp and the vault may restart independently.
  // The display client points at the SAME disk file the optical head reads, so a
  // reopened panel still exposes what was physically put on it.
  async reconnect(part,{port=null,displayDisk=null}={}){
    if(part==='camera'){
      if(port!==null)this.camera.port=Number(port);
      this.camera=await openClient(this.camera.port,{label:`${this.bench}-camera`});
    }
    else if(part==='display'){
      if(port!==null)this.display.port=Number(port);
      this.display=await openClient(this.display.port,{label:`${this.bench}-display`,probe:{op:'read'}});
    }
    else if(part==='lamp'){
      if(port!==null)this.lamp.port=Number(port);
      this.lamp=await openClient(this.lamp.port,{label:`${this.bench}-lamp`,probe:{op:'status'}});
    }
    else if(part==='vault'){
      if(port!==null)this.vault.port=Number(port);
      this.vault=await openClient(this.vault.port,{label:`${this.bench}-vault`,probe:{op:'status'}});
    }
    else throw new Error(`未知部件 ${part}`);
    this.evidence.boots[part]=this[part].boot;
    this.chunkLedger.clear();
    return {part,boot:this[part].boot};
  }

  // configure() requires no in-flight frame; every accept makes prior calibration
  // cards stale by construction (new epoch, possibly new mount).
  async assemble({epoch,orientation='normal',integration_us=400,row_us=120,mount}){
    const before=await this.camera.call({op:'status'});
    if(before.pending)throw new DeviceError('台架仍在曝光，不能重新配置装配');
    const reply=await this.camera.call({op:'configure',epoch,orientation,integration_us,row_us,...(mount?{mount}:{})});
    const assembly={bench:this.bench,boot:this.camera.boot,epoch,orientation,integration_us,row_us,
      mount:mount??before.mount,at:new Date().toISOString(),supersededEpoch:before.epoch,
      note:'换夹/换装配后旧校准报告不能追认为本代'};
    this.evidence.assemblies.push(assembly);
    this.correction=null;
    return assembly;
  }

  async thermometer(bounds){return this.camera.call({op:'thermometer',bounds});}

  async lampState(){
    if(!this.lamp)return null;
    const state=await this.lamp.send({op:'status'});
    if(state?.error)throw new DeviceError(`灯盘：${state.error}`,state);
    return state;
  }

  // The independent light's own recorded history. Field names are its pulse
  // record (at_us/until_us), not a rewritten camera intent.
  async lampHistory({bench=null}={}){
    const state=await this.lampState();
    if(!state)return {available:false,segments:[]};
    const segments=(state.history??[]).map(s=>({bench:s.bench,from_common_us:s.at_us,
      until_common_us:s.until_us,until_us:s.until_us,lux:s.lux,reference:s.reference,actualMode:s.mode}));
    return {available:true,boot:state.boot,holder:state.holder,segments,
      bench:bench??state.holder?.bench??this.bench};
  }

  async lampPulse({mode,at_us,until_us,reference='local'}){
    if(!this.lamp)throw new Error('本台没有接独立灯盘');
    const pulse={op:'pulse',bench:this.bench,mode,at_us,until_us,reference};
    const reply=await this.lamp.call(pulse);
    this.evidence.lampPulses.push({...pulse,boot:this.lamp.boot,at:new Date().toISOString()});
    return reply;
  }

  async lampInsert(bench,at_us,witness='detent'){
    if(!this.lamp)throw new Error('本机没有可插接的参考灯');
    const reply=await this.lamp.call({op:'insert',bench,at_us,witness});
    this.evidence.lampPulses.push({op:'insert',bench,at_us,witness,boot:this.lamp.boot,at:new Date().toISOString()});
    return reply;
  }

  async lampWithdraw(bench,at_us,witness='free'){
    if(!this.lamp)throw new Error('本机没有可插接的参考灯');
    const reply=await this.lamp.call({op:'withdraw',bench,at_us,witness});
    this.evidence.lampPulses.push({op:'withdraw',bench,at_us,witness,boot:this.lamp.boot,at:new Date().toISOString()});
    return reply;
  }

  arm({setting,not_before_us,integration_us,gain_q8}){
    return this.camera.call({op:'arm',setting,not_before_us,integration_us,gain_q8});
  }

  async trigger({mode,seed,trigger_us,common_offset=0,capture}){
    const reply=await this.camera.call({op:'trigger',mode,seed,trigger_us,common_offset,capture});
    const frame=reply.pending;
    const record={bench:this.bench,boot:reply.boot,epoch:reply.epoch,capture,
      frame:frame?.frame,write:frame?.write,trigger_us,common_offset,mode,seed,
      integration_us:frame?.integration_us,gain_q8:frame?.gain_q8,mount:frame?.mount,
      temperature_c:frame?.temperature_c,at:new Date().toISOString()};
    this.evidence.trials.push(record);
    return record;
  }

  // Advance in the sizes actually taken. Each advance becomes one readable chunk
  // starting at the next physical row; this ledger is not a claim of durability.
  async advance({rows}){
    const before=await this.camera.call({op:'status'});
    const pending=before.pending;
    if(!pending)throw new DeviceError('没有正在曝光的帧可推进');
    const first=pending.rows??0;
    const reply=await this.camera.call({op:'advance',rows});
    this.chunkLedger.set(`${pending.write}:${first}`,{
      write:pending.write,first,count:rows,boot:pending.boot,epoch:pending.epoch,
      frame:pending.frame,trigger_us:pending.trigger_us,mode:pending.mode,capture:pending.capture,
    });
    return {first,count:rows,...reply};
  }

  // Walk the chunks this session actually delivered for one write. Missing reads
  // stay unobservable; they are never zero-filled.
  async readFrame({write,epoch,capture=null}){
    const expected=[...this.chunkLedger.values()].filter(c=>c.write===write&&c.epoch===epoch)
      .sort((a,b)=>a.first-b.first);
    const chunks=[];
    for(const ledger of expected){
      const reply=await this.camera.send({op:'read',write,epoch,first:ledger.first});
      if(reply.error){chunks.push({first:ledger.first,error:reply.error,readable:false});continue;}
      const packet=parsePacket(reply.bytes);
      if(!packet.ok){chunks.push({first:ledger.first,error:packet.error,readable:false});continue;}
      chunks.push({first:ledger.first,packet,readable:true,bytes:reply.bytes});
    }
    const assembled=assembleParts(chunks.filter(c=>c.readable).map(c=>c.packet));
    const coverage=coverageOf(assembled);
    const identity=assembled.ok?assembled.header:null;
    const result={
      bench:this.bench,boot:this.camera.boot,epoch,capture,write,
      readable:assembled.ok,frame:assembled,
      coverage,missingRows:assembled.missingRows??coverage.missingRows,
      unreadable:chunks.filter(c=>!c.readable),
      identity:identity&&{boot:identity.boot,epoch:identity.epoch,frame:identity.frame,
        slot:identity.slot,trigger_us:identity.trigger_us,mode:identity.mode,bits:identity.bits,
        integration_us:identity.integration_us,row_us:identity.row_us,
        orientation:identity.orientation,orientationName:identity.orientationName},
      note:'只有实读回来的行片可作交接；板卡回执仅证明某些行已产生',
    };
    this.lastFrame=result;
    const trial=this.evidence.trials.find(t=>t.write===write&&t.boot===this.camera.boot&&t.capture===capture);
    if(trial)trial.readback={missingRows:result.missingRows,readable:result.readable,
      frame:result.identity?.frame??null,coverage};
    return result;
  }

  // Full live acquisition: real trigger, real row delivery, real read-back.
  async captureFrame({mode='scene',seed=0,trigger_us=0,common_offset=0,capture=null,chunks=[12],
    settleUs=0,lightBench=null}={}){
    const captureName=capture??`${mode}-${this.trialSeq++}`;
    const trigger=await this.trigger({mode,seed,trigger_us,common_offset,capture:captureName});
    let delivered=0;
    for(const rows of chunks){
      if(delivered>=HEIGHT)break;
      const take=Math.min(rows,HEIGHT-delivered);
      await this.advance({rows:take});
      delivered+=take;
    }
    const frame=await this.readFrame({write:trigger.write,epoch:trigger.epoch,capture:captureName});
    let light=null;
    if(frame.frame?.header){
      const interval=effectiveInterval(frame.frame.header,common_offset);
      const history=await this.lampHistory({bench:lightBench??this.bench});
      light=perRowLightCoverage(history.segments,interval,{bench:lightBench??this.bench});
      frame.light=light;
    }
    return {trigger,frame,light,settledAtCommon_us:trigger_us+common_offset+settleUs};
  }

  // Live dark and flat on the current calibration plate. These are the board's
  // own rows for this assembly; a partial read cannot calibrate a full frame.
  async calibrateLive({integration_us,gain_q8,trigger_us=0,common_offset=0,chunks=[12],
    mount=null,defaults=null}={}){
    const results={};
    if(defaults?.darkRows!==undefined&&defaults?.flatRows!==undefined)
      throw new Error('默认静态字节不能替代现场暗/平场采集');
    results.dark=await this.captureFrame({mode:'dark',seed:0,trigger_us,
      common_offset,capture:`live-dark-${this.trialSeq++}`,chunks});
    const dark=results.dark.frame.frame;
    if(!dark?.complete)results.darkFrameIncomplete=dark?.missingRows??'unreadable';
    results.flat=await this.captureFrame({mode:'flat',seed:0,
      trigger_us:trigger_us+Math.max(600,integration_us),common_offset,
      capture:`live-flat-${this.trialSeq++}`,chunks});
    const flat=results.flat.frame.frame;
    if(!flat?.complete)results.flatFrameIncomplete=flat?.missingRows??'unreadable';
    if(dark?.complete&&flat?.complete){
      const correction=correctionFrom({dark,flat,maskPoints:defaults?.pixel_mask??[],
        denominatorMin:defaults?.denominatorMin??120});
      correction.black_range=defaults?.black_range??null;
      correction.nativeMax=dark.nativeMax;
      this.correction=correction;
      results.correction={available:correction.available,badPoints:[...correction.badPoints],
        denominatorMin:correction.denominatorMin,nativeMax:correction.nativeMax};
      results.validForAssembly={boot:dark.header.boot,epoch:dark.header.epoch,mount:mount};
    }else{
      this.correction=null;
      results.correction={available:false,reason:'现场暗/平场行片不完整，不能校正整帧'};
    }
    return results;
  }

  setCorrection(correction){this.correction=correction;return correction;}

  // Bring up (or confirm) a physical display frame. The offer is not a scanout:
  // only a real vertical blank makes it visible, and a reboot in between loses
  // the pending buffer without erasing what was already on the panel.
  async showFrame({card,frame,map,bytes,blank,ticks=null,declare='preview'}){
    const before=await this.display.send({op:'read'});
    if(before.error)throw new DeviceError(`屏体：${before.error}`,before);
    if(!(blank>before.vblank))throw new Error(`目标垂直空白 ${blank} 必须晚于屏上已有的 ${before.vblank}`);
    const reply=await this.display.call({op:'allocate',card,frame,map});
    const buffer=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
    if(buffer.length!==WIDTH*HEIGHT)throw new Error(`屏内存需 ${WIDTH*HEIGHT} 字节灰度，实得 ${buffer.length}`);
    for(let first=0;first<buffer.length;first+=WIDTH){
      await this.display.call({op:'write',frame,first,bytes:buffer.subarray(first,first+WIDTH).toString('base64')});
    }
    const armed=await this.display.call({op:'arm',blank});
    const ticksList=ticks??tickSequence(before.vblank+1,blank);
    let last=null;
    for(const tick of ticksList)last=await this.display.call({op:'tick',blank:tick});
    const record={bench:this.bench,boot:this.display.boot,card,frame,map,blank,
      requestedMap:map,declare,transmittedSha256:sha256(buffer),
      at:new Date().toISOString(),visible:last?.visible??null,ticks:ticksList,
      preparedAfter:last?.prepared??null,
      scannedOut:!!(last?.visible&&last.visible.frame===frame&&last.visible.card===card)};
    this.evidence.displayOffers.push({card,frame,map,blank,boot:this.display.boot,
      scannedOut:record.scannedOut,at:record.at});
    if(record.scannedOut){
      this.evidence.displayScans.push({...record,map:record.visible.map});
      const existing=this.displayObligations.find(o=>o.card===card&&o.frame===frame);
      if(existing)existing.boot=this.display.boot;
      else this.displayObligations.push({card,frame,map:record.visible.map,boot:this.display.boot,
        transaction:map,declared:declare});
    }
    return record;
  }

  async tickDisplay(blank){return this.display.call({op:'tick',blank});}
  async displayState(){const reply=await this.display.send({op:'read'});return reply.error?reply:{...reply,boot:this.display.boot};}

  // Optical head reads the physically displayed card right now. It is not an
  // image-qualification service and does not fill in bytes from expectations.
  async readOptical(){
    if(!this.opticalPort)throw new Error('本台没有光学读头');
    const response=await fetch(`http://127.0.0.1:${this.opticalPort}/actual`);
    if(response.status!==200)return {ok:false,status:response.status,reason:'光学端没有实际画面'};
    return {ok:true,record:await response.json()};
  }

  verifyOptical({transmitted,optical}){
    const reasons=[];
    if(!optical?.ok)reasons.push(optical?.reason??'光学读取失败');
    else{
      const r=optical.record;
      if(transmitted.card!==r.card)reasons.push(`实体卡 ${r.card} 与期望 ${transmitted.card} 不符`);
      if(transmitted.frame!==r.frame)reasons.push(`帧 ${r.frame} 与期望 ${transmitted.frame} 不符`);
      if(transmitted.map!==r.map)reasons.push(`映射 ${r.map} 与期望 ${transmitted.map} 不符`);
      if(transmitted.transmittedSha256!==r.physical_sha256)reasons.push('光学读回像素摘要与传来字节不符');
      if(r.boot!==this.display.boot)reasons.push(`光学记录的屏启动 ${r.boot} 与当前 ${this.display.boot} 不符`);
    }
    const verdict={bench:this.bench,ok:reasons.length===0,reasons,at:new Date().toISOString(),
      transmitted:{card:transmitted.card,frame:transmitted.frame,map:transmitted.map,
        sha256:transmitted.transmittedSha256},
      optical:optical?.ok?{card:optical.record.card,frame:optical.record.frame,
        map:optical.record.map,sha256:optical.record.physical_sha256,boot:optical.record.boot}:null,
      note:'光学端确认当前实体显示帧，不等于相机原生测量'};
    if(!verdict.ok)this.evidence.pendingVerification.push(verdict);
    return verdict;
  }

  // Read what is actually on the panel despite a rebooted display or dropped
  // pending buffer: the panel's retained visible state is authoritative.
  async currentPhysicalDisplay(){
    const state=await this.displayState();
    if(state.error)return {ok:false,reason:state.error};
    const optical=await this.readOptical();
    const reasons=[];
    if(!state.visible)reasons.push('屏上没有实际已显示的帧');
    else if(!optical.ok)reasons.push(optical.reason??'光学读取失败');
    else{
      const v=state.visible,o=optical.record;
      if(v.card!==o.card||v.frame!==o.frame||v.map!==o.map)reasons.push('屏状态与光学读回的实体卡/帧/映射不一致');
      if(sha256(Buffer.from(v.bytes,'base64'))!==o.physical_sha256)reasons.push('屏上像素与光学摘要不一致');
    }
    return {ok:reasons.length===0,reasons,displayBoot:state.boot,
      visible:state.visible&&{card:state.visible.card,frame:state.visible.frame,map:state.visible.map,
        actual_blank:state.visible.actual_blank,boot:state.visible.boot},
      pending:state.prepared??null,optical:optical.ok?optical.record:null,
      note:'重开丢待切缓冲但已显示帧仍在；取图须读真正显示的实体卡与本次映射'};
  }

  async hold({write,epoch,claim}){
    const before=await this.camera.call({op:'status'});
    if((before.pins??[]).length>=2){
      const busy={claim,write,epoch,accepted:false,
        error:`两页保持页都被占用（${before.pins.map(p=>p.claim).join('、')}），新件只能等待或放弃`,
        reason:'both-hold-pages-busy',busyWith:before.pins.map(p=>({claim:p.claim,write:p.write})),
        boot:this.camera.boot,at:new Date().toISOString()};
      this.evidence.holds.push(busy);
      return busy;
    }
    const reply=await this.camera.send({op:'hold',epoch,write,claim});
    const ok=!reply.error;
    this.evidence.holds.push({claim,write,epoch,accepted:ok,error:reply.error??null,
      boot:this.camera.boot,at:new Date().toISOString()});
    return {accepted:ok,error:reply.error??null};
  }

  // Three states a classroom can be in when hold pages are scarce: waiting for
  // a free page, the teacher abandons an unfinished piece, or an old version was
  // already handed out and the current work is still held.
  holdStates({waiting=null,abandoned=null,oldVersionIssued=null,busyWith=[]}={}){
    const states=[];
    if(waiting)states.push({state:'waiting',claim:waiting,reason:`两页被 ${busyWith.join('、')} 占用`});
    if(abandoned)states.push({state:'abandoned',claim:abandoned,reason:'教师放弃未完成份，不冒充原件'});
    if(oldVersionIssued)states.push({state:'old-version-issued',card:oldVersionIssued,
      reason:'已领旧版仍在上课使用，不能当新原件'});
    return states;
  }

  async readHoldChunk({claim,first}){
    const reply=await this.camera.send({op:'read-hold',claim,first});
    if(reply.error)return {ok:false,error:reply.error};
    const packet=parsePacket(reply.bytes);
    return {ok:packet.ok,packet,bytes:reply.bytes,error:packet.error};
  }

  async releaseHold({claim}){
    const reply=await this.camera.send({op:'release-hold',claim});
    if(reply.error)return {accepted:false,error:reply.error};
    const record=this.evidence.holds.find(h=>h.claim===claim&&h.accepted&&!h.releasedAt);
    if(record)record.releasedAt=new Date().toISOString();
    return {accepted:true,claim};
  }

  // Walk held chunks by their own packet headers: what the board actually holds,
  // not a remembered chunk list alone.
  async holdChunks({claim}){
    const chunks=[];
    const known=this.chunkLedger;
    const candidates=[...new Set([...known.values()].map(c=>c.first))].sort((a,b)=>a-b);
    for(const first of candidates){
      if(first>=HEIGHT)continue;
      const got=await this.readHoldChunk({claim,first});
      if(!got.ok){chunks.push({first,ok:false,error:got.error});continue;}
      chunks.push({first,ok:true,packet:got.packet,bytes:got.bytes});
    }
    const assembled=assembleParts(chunks.filter(c=>c.ok).map(c=>c.packet));
    return {chunks,assembled,coverage:coverageOf(assembled)};
  }

  // Archive held raw packets into the independent vault, then read them back from
  // the vault itself. Only a successful independent readback earns a receipt.
  async archiveHold({claim,card,bytesPerWrite=4096}){
    if(!this.vault)throw new Error('本台没有连接封存盘');
    const hold=await this.holdChunks({claim});
    const good=hold.chunks.filter(c=>c.ok);
    if(!good.length)return {ok:false,error:'保持页没有可读回的行片',hold};
    if(!hold.assembled.ok)return {ok:false,error:hold.assembled.reason??'行片身份不一致',hold};
    const payload=Buffer.concat(good.map(c=>Buffer.from(c.bytes,'base64')));
    const opened=await this.vault.send({op:'open',card,source:claim});
    if(opened.error)return {ok:false,error:`封存开卡：${opened.error}`,hold};
    for(let at=0;at<payload.length;at+=bytesPerWrite){
      const piece=payload.subarray(at,Math.min(at+bytesPerWrite,payload.length));
      const wrote=await this.vault.send({op:'write',card,first:at,bytes:piece.toString('base64')});
      if(wrote.error)return {ok:false,error:`封存写入：${wrote.error}`,at,hold};
    }
    const digest=sha256(payload);
    const flushed=await this.vault.send({op:'flush',card,sha256:digest});
    if(flushed.error)return {ok:false,error:`封存落盘：${flushed.error}`,hold};
    const readback=await this.vault.send({op:'read',card});
    if(readback.error)return {ok:false,error:`独立读回：${readback.error}`,hold};
    const readBytes=Buffer.from(readback.bytes,'base64');
    const readSha=sha256(readBytes);
    const header=hold.assembled.header;
    const record={bench:this.bench,claim,card,source:claim,boot:header?.boot??null,
      epoch:header?.epoch??null,frame:header?.frame??null,slot:header?.slot??null,
      trigger_us:header?.trigger_us??null,mode:header?.mode??null,
      bytes:payload.length,sha256:digest,readbackSha256:readSha,
      independentReadback:readSha===digest,coverage:hold.coverage,
      vaultBoot:this.vault.boot,chunkStarts:good.map(c=>c.first),at:new Date().toISOString()};
    this.evidence.archives.push(record);
    return {ok:record.independentReadback,record,hold};
  }

  // A held original may be released only after its rows are physically persisted
  // outside the board and read back independently, or when the teaching use truly
  // ended. New display cards and re-shoots do not replace that original duty.
  releaseEligibility({claim,stillInUse=false,externalSaved=false,independentReadback=false}){
    const reasons=[];
    if(stillInUse)reasons.push('该原始图仍在课堂被使用');
    if(!externalSaved)reasons.push('外部尚未实际保存原始行');
    if(externalSaved&&!independentReadback)reasons.push('独立收件端尚未读回');
    return {claim,eligible:reasons.length===0,reasons,
      note:'保持页被课堂待交件占用时不释放；新显示卡不等于原始测量已保住'};
  }

  // Register a physical handoff at a receiving site. The receiving desk only
  // records what actually arrives at that site; the driver does not invent it.
  async registerHandoff({site,sitePort=null,cardsPath='/cards',card,frame,receipt,calibration,scope,kind}){
    if(!cardsPath)throw new Error('受理端路径必须由实际站点给出');
    const body={site,card,frame,receipt,calibration,scope,kind};
    const port=sitePort??site;
    let response,text;
    try{
      response=await fetch(`http://127.0.0.1:${port}${cardsPath}`,{method:'POST',body:JSON.stringify(body)});
      text=await response.text();
    }catch(error){return {ok:false,...body,error:error.message,at:new Date().toISOString()};}
    let parsed=null;try{parsed=JSON.parse(text);}catch{}
    const record={...body,ok:response.status===200,status:response.status,reply:parsed,
      at:new Date().toISOString()};
    this.evidence.handoffs.push(record);
    return record;
  }

  async listHandoffs({sitePort,cardsPath='/cards'}){
    const response=await fetch(`http://127.0.0.1:${sitePort}${cardsPath}`);
    return response.json();
  }

  evidenceSummary(){
    return {...this.evidence,
      currentBoots:{camera:this.camera.boot,lamp:this.lamp?.boot??null,
        display:this.display?.boot??null,vault:this.vault?.boot??null},
      correction:{available:!!this.correction?.available,
        badPoints:this.correction?[...(this.correction.badPoints??[])]:[]}};
  }
}

// Scan out by the display's own rising vertical-blank count. We only advance to
// the target blank; we never claim a frame that the panel did not scan.
function tickSequence(fromBlank,targetBlank){
  const sequence=[];for(let blank=fromBlank;blank<=targetBlank;blank++)sequence.push(blank);
  return sequence;
}

// Qualitative display mapping. Deliberately lossy; parameters are recorded and
// no one may invert this back into native RAW.
export function previewBytes(frame,{low=null,high=null,stretch='raw-range'}={}){
  if(!frame?.rows)throw new Error('预览需要已读回的行片');
  const values=[];
  for(let row=0;row<HEIGHT;row++)if(frame.rows.present[row])for(let col=0;col<WIDTH;col++)values.push(frame.rows.logical[row][col]);
  if(!values.length)throw new Error('帧没有可预览的行');
  const lo=low??Math.min(...values);const hi=high??Math.max(...values);
  const span=Math.max(1,hi-lo);
  const buffer=Buffer.alloc(WIDTH*HEIGHT);
  for(let row=0;row<HEIGHT;row++)for(let col=0;col<WIDTH;col++){
    const at=row*WIDTH+col;
    if(!frame.rows.present[row]){buffer[at]=0;continue;}
    const raw=frame.rows.logical[row][col];
    buffer[at]=frame.rows.saturated[row][col]?255:Math.max(0,Math.min(255,Math.round((raw-lo)/span*255)));
  }
  return {bytes:buffer,map:{kind:'qualitative-preview',stretch,low:lo,high:hi,
    note:'显示灰度是定性图，不是标定强度；不得由可见颜色反推准确 RAW'}};
}
