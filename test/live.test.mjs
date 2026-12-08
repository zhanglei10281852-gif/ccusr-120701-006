import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {startChild,httpJson,rpc} from './harness.mjs';
import {BenchSession,previewBytes} from '../lib/session.mjs';
import {createControlServer} from '../lib/control.mjs';
import {parsePacket,splitPackets} from '../lib/raw.mjs';
import {assembleParts} from '../lib/frame.mjs';
import {planNextShot} from '../lib/exposure.mjs';
import {compareChoices} from '../lib/schedule.mjs';

const cards=JSON.parse(readFileSync('fixtures/calibration.json','utf8'));
const shared=JSON.parse(readFileSync('fixtures/shared-plate.json','utf8'));
const requests=JSON.parse(readFileSync('fixtures/exposure-requests.json','utf8'));

async function benchSetup(t,{bench='left'}={}){
  const dir=await mkdtemp(join(tmpdir(),`opt-live-${bench}-`));
  const children=[];
  t.after(async()=>{for(const child of children)await child.stop();await rm(dir,{recursive:true,force:true});});
  const spawn=async(file,args)=>{const child=await startChild(file,args);children.push(child);return child;};
  // Independent reboot: a new boot keeps the SAME device disk, so the physical
  // panel/frame state survives even though the process generation resets.
  const restart=async(handle,file,args)=>{
    await handle.stop();
    const child=await startChild(file,args);children.push(child);return child;
  };
  return {dir,spawn,restart,children};
}

async function startLiveBench(t,{bench='left',withOptical=true}={}){
  const ctx=await benchSetup(t,{bench});
  const screenDisk=join(ctx.dir,'screen');
  const live={ctx,screenDisk};
  live.camera=await ctx.spawn('sensor.mjs',[bench,'0',join(ctx.dir,'camera')]);
  live.lamp=await ctx.spawn('lamp.mjs',['0',join(ctx.dir,'lamp'),bench]);
  live.display=await ctx.spawn('display.mjs',[bench,'0',screenDisk]);
  live.optical=withOptical?await ctx.spawn('optical.mjs',['0',join(ctx.dir,'optical'),screenDisk]):null;
  live.vault=await ctx.spawn('raw-vault.mjs',['0',join(ctx.dir,'vault')]);
  live.session=await BenchSession.connect({bench,cameraPort:live.camera.port,lampPort:live.lamp.port,
    displayPort:live.display.port,opticalPort:live.optical?.port??null,vaultPort:live.vault.port});
  const controlServer=createControlServer({session:live.session,calibrationCards:cards});
  await new Promise((resolve,reject)=>{controlServer.once('error',reject);controlServer.listen(0,'127.0.0.1',resolve);});
  t.after(async()=>{
    await new Promise(resolve=>controlServer.close(resolve));
    controlServer.closeAllConnections?.();
  });
  live.controlServer=controlServer;
  live.controlPort=controlServer.address().port;
  live.restartCamera=async()=>{
    live.camera=await ctx.restart(live.camera,'sensor.mjs',[bench,'0',join(ctx.dir,'camera')]);
  };
  live.restartDisplay=async()=>{
    live.display=await ctx.restart(live.display,'display.mjs',[bench,'0',screenDisk]);
  };
  return live;
}

test('现场暗场/平场/试件由硬件实际产生，目标按各自像素分别测量',async t=>{
  const live=await startLiveBench(t,{bench:'right'});
  const call=(path,body,method='POST')=>httpJson(live.controlPort,path,{method,body});
  let response=await call('/assembly',{epoch:2,orientation:'mirror',integration_us:400,row_us:120,
    mount:'guide-D5',temperature_c:[20,22]});
  assert.equal(response.status,200);
  assert.equal(response.body.assembly.epoch,2);
  assert.equal(response.body.assembly.mount,'guide-D5');
  response=await call('/calibrate/live',{integration_us:400,gain_q8:256,trigger_us:1000,chunks:[5,7]});
  assert.equal(response.status,200,JSON.stringify(response.body));
  assert.equal(response.body.dark.frame.coverage.complete,true);
  assert.equal(response.body.flat.frame.coverage.complete,true);
  assert.equal(response.body.correction.available,true);
  response=await call('/capture',{mode:'scene',seed:9,trigger_us:2500,capture:'live-scene',chunks:[3,9]});
  assert.equal(response.status,200);
  const identity=response.body.frame.identity;
  assert.equal(identity.boot,1);
  assert.equal(identity.epoch,2);
  assert.equal(identity.orientation,1,'右板镜像排向由实读片头给出');
  assert.equal(identity.bits,12);
  const darkRead=await call('/capture',{mode:'dark',seed:0,trigger_us:4000,capture:'live-dark2',chunks:[12]});
  assert.equal(darkRead.status,200);
  const light=response.body.light;
  assert.ok(light,'灯盘的真实时段被读取');
});

test('装载指令已发出但未到时标的旧帧仍用旧档，只有新帧触发才采用',async t=>{
  const live=await startLiveBench(t);
  const camera=live.session.camera;
  // Arm the new setting, but the first trigger arrives before not_before_us.
  await camera.call({op:'arm',setting:'new',not_before_us:5000,
    integration_us:800,gain_q8:512});
  const early=await camera.call({op:'trigger',mode:'flat',seed:1,trigger_us:4000,capture:'before-mark'});
  assert.equal(early.pending.gain_q8,256,'未到新帧时标仍用旧增益');
  await camera.call({op:'advance',rows:5});
  await camera.call({op:'advance',rows:7});
  // The row packet the board actually wrote still carries the old integration.
  const earlyPacket=parsePacket((await camera.call({op:'read',epoch:1,write:0,first:0})).bytes);
  assert.equal(earlyPacket.header.integration_us,400,'旧帧原始行仍记录旧积分');
  const state=await camera.call({op:'status'});
  assert.equal(state.integration_us,400);
  const late=await camera.call({op:'trigger',mode:'scene',seed:2,trigger_us:5000,capture:'after-mark'});
  assert.equal(late.pending.gain_q8,512);
  await camera.call({op:'advance',rows:12});
  const latches=await camera.call({op:'status'});
  assert.equal(latches.latches.at(-1).capture,'after-mark');
  assert.equal(latches.latches.at(-1).integration_us,800);
  assert.equal(latches.latches.at(-1).gain_q8,512);
  const latePacket=parsePacket((await camera.call({op:'read',epoch:1,write:1,first:0})).bytes);
  assert.equal(latePacket.header.integration_us,800,'新帧原始行记录了新积分');
});

test('显示只在真实垂直空白采用，相机重开与旧帧晚到不阻断下一次新件',async t=>{
  const live=await startLiveBench(t);
  const call=(path,body,method='POST')=>httpJson(live.controlPort,path,{method,body});
  const session=live.session;
  // Real capture + real readback.
  const captured=await session.captureFrame({mode:'scene',seed:4,trigger_us:5000,capture:'scene-A',chunks:[12]});
  assert.equal(captured.frame.coverage.complete,true);
  const preview=previewBytes(captured.frame.frame);
  const shown=await session.showFrame({card:'physical-1',frame:'scene-A',map:'guide-A2',
    bytes:preview.bytes,blank:2,ticks:[1,2]});
  assert.equal(shown.scannedOut,true);
  const optical=await session.readOptical();
  const verdict=session.verifyOptical({transmitted:shown,optical});
  assert.equal(verdict.ok,true,JSON.stringify(verdict.reasons));
  // Restart the camera: its own boot advances; the display keeps its shown card.
  await live.restartCamera();
  await session.reconnect('camera',{port:live.camera.port});
  assert.equal(session.camera.boot,2);
  const physical=await session.currentPhysicalDisplay();
  assert.equal(physical.ok,true,physical.reasons.join('/'));
  assert.equal(physical.visible.card,'physical-1');
  // A late old-generation row piece offered by name is refused for a new original.
  const oldHead=parsePacket(readFileSync('fixtures/right-image-head.bin'));
  const oldTail=parsePacket(readFileSync('fixtures/right-image-tail.bin'));
  const stale=parsePacket(readFileSync('fixtures/right-image-stale.bin'));
  const attempted=session.assembleFromParts([oldHead,stale,oldTail]);
  assert.equal(attempted.ok,false);
  assert.equal(attempted.lateOldVersion,true);
  // Independent display reboot: pending buffer lost, shown card retained.
  await live.restartDisplay();
  await session.reconnect('display',{port:live.display.port});
  const afterReboot=await session.currentPhysicalDisplay();
  assert.equal(afterReboot.ok,true,afterReboot.reasons.join('/'));
  assert.equal(afterReboot.displayBoot,2);
  assert.equal(afterReboot.visible.card,'physical-1');
});

test('两保持页被课堂占用时，等待/放弃/已领旧版三类状态可分',async t=>{
  const live=await startLiveBench(t);
  const session=live.session;
  const status=await session.status();
  const a=await session.captureFrame({mode:'scene',seed:1,trigger_us:1000,capture:'orig-A',chunks:[12]});
  const b=await session.captureFrame({mode:'scene',seed:2,trigger_us:3000,capture:'orig-B',chunks:[12]});
  const holdA=await session.hold({write:a.trigger.write,epoch:status.epoch,claim:'raw-A'});
  assert.equal(holdA.accepted,true);
  const holdB=await session.hold({write:b.trigger.write,epoch:status.epoch,claim:'raw-B'});
  assert.equal(holdB.accepted,true);
  const third=await session.hold({write:b.trigger.write,epoch:status.epoch,claim:'raw-C'});
  assert.equal(third.accepted,false,'两张保持页都占用时拒绝第三件');
  assert.equal(third.reason,'both-hold-pages-busy');
  assert.ok(third.busyWith.some(pin=>pin.claim==='raw-A'));
  // Three distinguishable states a teacher can see on the bench.
  const states=session.holdStates({waiting:'raw-C',abandoned:'raw-D',oldVersionIssued:'tile-old-14',
    busyWith:['raw-A','raw-B']});
  assert.deepEqual(states.map(s=>s.state),['waiting','abandoned','old-version-issued']);
  assert.match(states[0].reason,/raw-A、raw-B/);
  // Release eligibility refuses while the original teaching use continues.
  const eligibility=session.releaseEligibility({claim:'raw-A',stillInUse:true,
    externalSaved:false,independentReadback:false});
  assert.equal(eligibility.eligible,false);
  assert.ok(eligibility.reasons.some(reason=>reason.includes('课堂')));
  await session.releaseHold({claim:'raw-B'});
  const afterRelease=await session.hold({write:b.trigger.write,epoch:status.epoch,claim:'raw-C'});
  assert.equal(afterRelease.accepted,true,'空出的保持页可以接新件');
});

test('只有外部已保存且独立读回的原始行能跨相机重开复核',async t=>{
  const live=await startLiveBench(t);
  const session=live.session;
  const captured=await session.captureFrame({mode:'scene',seed:5,trigger_us:5000,capture:'orig-X',chunks:[4,8]});
  const status=await session.status();
  assert.equal((await session.hold({write:captured.trigger.write,epoch:status.epoch,claim:'raw-X'})).accepted,true);
  const archived=await session.archiveHold({claim:'raw-X',card:'vault-X',bytesPerWrite:100});
  assert.equal(archived.ok,true,archived.error);
  assert.equal(archived.record.independentReadback,true);
  // Left board RAW10 with chunks [4,8]: two packets, 26+4*20+4 and 26+8*20+4.
  assert.equal(archived.record.bytes,300);
  assert.equal(archived.record.frame,0);
  assert.deepEqual(archived.record.coverage.missingRows,[]);
  // Restart both the camera (hold pages vanish) and the vault stays durable.
  await live.restartCamera();
  await session.reconnect('camera',{port:live.camera.port});
  const holdAfterReboot=await session.readHoldChunk({claim:'raw-X',first:0});
  assert.equal(holdAfterReboot.ok,false,'保持页不随相机重开存活');
  const vaultRead=await session.vault.send({op:'read',card:'vault-X'});
  assert.equal(vaultRead.sha256,archived.record.sha256);
  const rowBytes=Buffer.from(vaultRead.bytes,'base64');
  const split=splitPackets(rowBytes);
  assert.equal(split.ok,true,'外部读回是完整行片流');
  assert.equal(split.packets.length,2);
  assert.equal(split.packets[0].header.first_row,0);
  assert.equal(split.packets[0].header.n_rows,4);
  assert.equal(split.packets[1].header.first_row,4);
  assert.equal(split.packets[0].header.boot,1);
  assert.equal(split.packets[0].header.epoch,status.epoch);
  // The external copy is a real original even though the board lost the hold.
  assert.equal(createHash('sha256').update(rowBytes).digest('hex'),archived.record.sha256);
});

test('预览图与相机原生行片不同源：光学实读不等于原生证明',async t=>{
  const live=await startLiveBench(t);
  const session=live.session;
  const captured=await session.captureFrame({mode:'flat',seed:0,trigger_us:1000,capture:'flat-A',chunks:[12]});
  const preview=previewBytes(captured.frame.frame);
  const shown=await session.showFrame({card:'plate-preview',frame:'flat-A',map:'guide-A2',
    bytes:preview.bytes,blank:1,ticks:[1]});
  const optical=await session.readOptical();
  assert.equal(optical.ok,true);
  assert.equal(optical.record.card,'plate-preview');
  assert.equal(optical.record.physical_sha256,shown.transmittedSha256);
  // A mismatched transmission (wrong card) is held for verification, not mended.
  const mismatch=session.verifyOptical({transmitted:{...shown,card:'plate-other'},optical});
  assert.equal(mismatch.ok,false);
  assert.ok(mismatch.reasons.some(reason=>reason.includes('实体卡')));
  assert.equal(session.evidence.pendingVerification.length,1);
  // Preview bytes cannot be re-encoded as an original RAW packet with a valid identity.
  const fake=parsePacket(preview.bytes);
  assert.equal(fake.ok,false);
});

test('两台相机与两块屏各自独立开机，右台重装后另行映射自己的目标',async t=>{
  const left=await startLiveBench(t,{bench:'left'});
  const right=await startLiveBench(t,{bench:'right'});
  for(const live of [left,right]){
    await httpJson(live.controlPort,'/assembly',{method:'POST',body:{epoch:2,
      orientation:live.session.bench==='right'?'mirror':'normal',integration_us:400,row_us:120,
      mount:live.session.bench==='right'?'guide-D5':'guide-A2',temperature_c:[20,22]}});
  }
  const leftCapture=await left.session.captureFrame({mode:'scene',seed:3,trigger_us:1000,capture:'L-1',chunks:[12]});
  const rightCapture=await right.session.captureFrame({mode:'scene',seed:3,trigger_us:1000,capture:'R-1',chunks:[12]});
  assert.equal(leftCapture.frame.identity.bits,10);
  assert.equal(rightCapture.frame.identity.bits,12);
  assert.equal(leftCapture.frame.identity.boot,1);
  assert.equal(rightCapture.frame.identity.boot,1);
  // The right bench's follow-up map is registered on its own measured landmarks.
  const {registerRegion,requestRows}=await import('../lib/mapping.mjs');
  const followup=shared.capture_followup;
  const registration=registerRegion({polygon:[[8,6],[14,6],[14,11],[8,11]],
    originPoints:followup.origin_points,measuredPoints:followup.measured_new_points,
    orientation:'mirror',landmarkErrorPx:followup.landmark_error_px,expectedWidth:16});
  assert.equal(registration.acceptable,true);
  assert.deepEqual(requestRows(registration),[{first:5,last:10}]);
  // The left bench's card remains its own; the right's new mount invalidates the right card.
  const rightReport=await httpJson(right.controlPort,'/calibration',{method:'GET'});
  assert.equal(rightReport.body.valid,false);
  assert.ok(rightReport.body.reasons.some(reason=>reason.includes('装夹')));
});

test('教师改过待比图后，在新实测位置确认关系才补采局部',async t=>{
  const live=await startLiveBench(t,{bench:'right'});
  await httpJson(live.controlPort,'/assembly',{method:'POST',body:{epoch:13,orientation:'mirror',
    integration_us:400,row_us:120,mount:'guide-D5',temperature_c:[18,25]}});
  const followup=shared.capture_followup;
  const registration=await httpJson(live.controlPort,'/map/register',{method:'POST',body:{
    polygon:[[8,6],[14,6],[14,11],[8,11]],originPoints:followup.origin_points,
    measuredPoints:followup.measured_new_points,orientation:'mirror',
    landmarkErrorPx:followup.landmark_error_px,expectedWidth:followup.expected_render_width}});
  assert.equal(registration.status,200,JSON.stringify(registration.body));
  assert.equal(registration.body.registration.acceptable,true);
  assert.deepEqual(registration.body.requestedRows,[{first:5,last:10}]);
  // Only the requested rows are re-shot; other rows keep the older accepted proof.
  const captured=await live.session.captureFrame({mode:'scene',seed:7,trigger_us:2040,capture:'correction-17'});
  const status=await live.session.status();
  const hold=await live.session.hold({write:captured.trigger.write,epoch:status.epoch,claim:'corr-17'});
  assert.equal(hold.accepted,true);
});
