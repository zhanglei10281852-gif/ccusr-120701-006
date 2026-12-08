import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {startChild} from './harness.mjs';
import {BenchSession,previewBytes} from '../lib/session.mjs';
import {parsePacket,splitPackets} from '../lib/raw.mjs';
import {assembleParts} from '../lib/frame.mjs';
import {planNextShot} from '../lib/exposure.mjs';

const events=JSON.parse(readFileSync('fixtures/frame-events.json','utf8'));
const shared=JSON.parse(readFileSync('fixtures/shared-plate.json','utf8'));

async function liveBench(t,{bench='left'}={}){
  const dir=await mkdtemp(join(tmpdir(),`opt-hand-${bench}-`));
  const children=[];
  const spawn=async(file,args)=>{const child=await startChild(file,args);children.push(child);return child;};
  t.after(async()=>{for(const child of children)await child.stop();await rm(dir,{recursive:true,force:true});});
  const screenDisk=join(dir,'screen');
  const camera=await spawn('sensor.mjs',[bench,'0',join(dir,'camera')]);
  const display=await spawn('display.mjs',[bench,'0',screenDisk]);
  const optical=await spawn('optical.mjs',['0',join(dir,'optical'),screenDisk]);
  const vault=await spawn('raw-vault.mjs',['0',join(dir,'vault')]);
  const desk=await spawn('print-desk.mjs',['drawer','0',join(dir,'desk')]);
  const session=await BenchSession.connect({bench,cameraPort:camera.port,displayPort:display.port,
    opticalPort:optical.port,vaultPort:vault.port});
  const restart=async(handle,file,args)=>{await handle.stop();const child=await startChild(file,args);children.push(child);return child;};
  return {dir,children,screenDisk,camera,display,optical,vault,desk,session,spawn,restart};
}

test('相机与显示供电独立：屏重开丢待切缓冲，但已展示帧仍可由光学端读出',async t=>{
  const live=await liveBench(t);
  const session=live.session;
  const first=await session.captureFrame({mode:'scene',seed:2,trigger_us:1000,capture:'frame-A',chunks:[12]});
  const preview=previewBytes(first.frame.frame);
  const scanA=await session.showFrame({card:'card-A',frame:'frame-A',map:'guide-A2',
    bytes:preview.bytes,blank:1,ticks:[1]});
  assert.equal(scanA.scannedOut,true);
  // Offer a new frame to the pending buffer but do not let it scan out, then
  // reboot the display: the pending buffer is gone, the shown frame A remains.
  const second=await session.captureFrame({mode:'flat',seed:2,trigger_us:2000,capture:'frame-B',chunks:[12]});
  const previewB=previewBytes(second.frame.frame);
  await session.display.call({op:'allocate',card:'card-B',frame:'frame-B',map:'guide-A2'});
  for(let first=0;first<192;first+=16){
    await session.display.call({op:'write',frame:'frame-B',first,
      bytes:previewB.bytes.subarray(first,first+16).toString('base64')});
  }
  await session.display.call({op:'arm',blank:2});
  await session.display.call({op:'tick',blank:1}); // still not visible
  // Independent reboot of the display only.
  await live.display.stop();
  live.display=await live.restart(live.display,'display.mjs',['left','0',live.screenDisk]);
  await session.reconnect('display',{port:live.display.port});
  const physical=await session.currentPhysicalDisplay();
  assert.equal(physical.ok,true,physical.reasons.join('/'));
  assert.equal(physical.visible.card,'card-A');
  assert.equal(physical.visible.frame,'frame-A');
  assert.equal(physical.pending, null,'重开丢掉待采用帧');
  const optical=await session.readOptical();
  assert.equal(optical.record.card,'card-A');
  // Optical output is the actually displayed card, not the newly offered one.
  assert.equal(optical.record.frame,'frame-A');
});

test('待比图局部更正后，已领旧材料仍按原内容可查清',async t=>{
  const live=await liveBench(t);
  const session=live.session;
  const original=await session.captureFrame({mode:'scene',seed:6,trigger_us:1000,capture:'tile-old',chunks:[12]});
  const status=await session.status();
  await session.hold({write:original.trigger.write,epoch:status.epoch,claim:'old-claim'});
  const archived=await session.archiveHold({claim:'old-claim',card:'tile-old-vault'});
  assert.equal(archived.ok,true);
  const originalSha=archived.record.sha256;
  // Correction happens later on a new assembly/epoch.
  await session.assemble({epoch:2,orientation:'normal',integration_us:400,row_us:120,mount:'guide-A2'});
  const correction=await session.captureFrame({mode:'scene',seed:7,trigger_us:5000,capture:'tile-corrected',chunks:[12]});
  assert.equal(correction.frame.identity.epoch,2);
  assert.notEqual(correction.trigger.write,original.trigger.write);
  // The old vault card still returns its original bytes, unchanged.
  const reread=await session.vault.send({op:'read',card:'tile-old-vault'});
  assert.equal(reread.sha256,originalSha,'旧材料按原内容仍可查');
  const rereadSplit=splitPackets(Buffer.from(reread.bytes,'base64'));
  assert.equal(rereadSplit.ok,true);
  assert.equal(rereadSplit.packets[0].header.epoch,original.frame.identity.epoch);
});

test('另一次独立签件在补采之后才能领新材料',async t=>{
  const live=await liveBench(t,{bench:'right'});
  const session=live.session;
  await session.assemble({epoch:13,orientation:'mirror',integration_us:400,row_us:120,
    mount:'guide-D5'});
  await session.thermometer([18,25]);
  const followup=shared.capture_followup;
  const {registerRegion,requestRows}=await import('../lib/mapping.mjs');
  const registration=registerRegion({polygon:[[8,6],[14,6],[14,11],[8,11]],
    originPoints:followup.origin_points,measuredPoints:followup.measured_new_points,
    orientation:'mirror',landmarkErrorPx:followup.landmark_error_px,expectedWidth:16});
  assert.equal(registration.acceptable,true);
  const requested=requestRows(registration);
  assert.deepEqual(requested,[{first:5,last:10}]);
  // Actually re-shoot the requested rows on the board.
  const reShot=await session.captureFrame({mode:'scene',seed:17,trigger_us:2040,capture:'correction-17',chunks:[5,7]});
  // Note: the board delivers rows from row 0; the accepted row range is 5..10 and
  // the original older rows 0..4 remain an older accepted proof, not a re-shot one.
  const coverage={requested,actual:{first:0,count:12},missing:reShot.frame.missingRows,
    adoptedRows:requested};
  const receipt=await session.registerHandoff({site:'drawer',sitePort:live.desk.port,
    card:'tile-correction-17',frame:reShot.trigger.capture,receipt:'new-receipt-17',
    calibration:'epoch-13-guide-D5',scope:[5,10],kind:'accept'});
  assert.equal(receipt.ok,true,JSON.stringify(receipt.reply));
  assert.equal(receipt.reply.digest.length,64);
  assert.equal(receipt.site,'drawer');
  // The display acceptance and original preservation are separate claims.
  assert.equal(session.evidence.displayScans.length,0,'尚未实际展示，图柜不能据此收件');
});

test('曝光排期只按实际灯时段与截止时间，不会凭预算表判定命中',()=>{
  const trials=[{frame:assembleParts([parsePacket(readFileSync('fixtures/left-image-head.bin')),
    parsePacket(readFileSync('fixtures/left-image-tail.bin'))]),capture:'t1',integration_us:400,gain_q8:256}];
  // Target sits above what the trial saw, so a new trial is required.
  const light=events.light_actual.filter(s=>s.bench==='left').map(s=>({bench:s.bench,
    from_common_us:s.from_common_us,until_us:s.until_common_us,lux:s.lux}));
  const planned=planNextShot({bench:'left',trials,currentCommonUs:31940,
    deadlineCommonUs:33000,lightSegments:light,settleUs:1440,
    targets:[{name:'edge',polygon:[[0,1],[6,1],[6,4],[0,4]],quantile:0.9,
      accepted_native_fraction:[0.4,0.5]}]});
  assert.equal(planned.trialCount,1);
  assert.equal(planned.perTarget[0].status,'needs-new-trial');
  // The real light window left (32101..33000) cannot fit the requested integration
  // plus readout; this is time/light lost, not a pass.
  assert.equal(planned.schedule.blocked,true);
  assert.ok(planned.schedule.reason.length>0);
  assert.equal(planned.status,'time-or-light-lost');
});

test('同一台在两次启动之间把同名槽位拼成原件会被拒绝',async t=>{
  const live=await liveBench(t,{bench:'right'});
  const session=live.session;
  // New assembly epoch 12 on this boot.
  await session.assemble({epoch:12,orientation:'normal',integration_us:400,row_us:120,mount:'guide-B3'});
  const fresh=await session.captureFrame({mode:'scene',seed:3,trigger_us:25120,capture:'now-12',chunks:[12]});
  assert.equal(fresh.frame.identity.epoch,12);
  // Old archived piece from a different boot/epoch is offered by name.
  const stale=parsePacket(readFileSync('fixtures/right-image-stale.bin'));
  assert.equal(stale.header.boot,8);
  assert.equal(stale.header.epoch,11);
  const parts=[fresh.frame.frame.parts[0],stale,...fresh.frame.frame.parts.slice(1)];
  const merged=session.assembleFromParts(parts);
  assert.equal(merged.ok,false);
  assert.equal(merged.lateOldVersion,true);
});

test('图柜两份保持页都占满时新件有反馈、可等待，不丢失旧承诺',async t=>{
  const live=await liveBench(t);
  const session=live.session;
  const status=await session.status();
  const first=await session.captureFrame({mode:'scene',seed:1,trigger_us:1000,capture:'hold-A',chunks:[12]});
  const second=await session.captureFrame({mode:'scene',seed:2,trigger_us:3000,capture:'hold-B',chunks:[12]});
  await session.hold({write:first.trigger.write,epoch:status.epoch,claim:'A'});
  await session.hold({write:second.trigger.write,epoch:status.epoch,claim:'B'});
  const third=await session.captureFrame({mode:'scene',seed:3,trigger_us:5000,capture:'hold-C',chunks:[12]});
  const request=await session.hold({write:third.trigger.write,epoch:status.epoch,claim:'C'});
  assert.equal(request.reason,'both-hold-pages-busy');
  const states=session.holdStates({waiting:'C',abandoned:'D',oldVersionIssued:'tile-old-14',
    busyWith:['A','B']});
  assert.deepEqual(states.map(s=>s.state),['waiting','abandoned','old-version-issued']);
});
