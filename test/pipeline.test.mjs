import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {parsePacket,splitPackets,encodePacket,nativeMax} from '../lib/raw.mjs';
import {assembleParts,coverageOf} from '../lib/frame.mjs';
import {effectiveInterval,perRowLightCoverage} from '../lib/timing.mjs';
import {correctionFrom,measurePolygon,greyMap,validateCard} from '../lib/calibration.mjs';
import {registerRegion,requestRows,signedArea} from '../lib/mapping.mjs';
import {planNextShot,measureTargets} from '../lib/exposure.mjs';
import {compareChoices} from '../lib/schedule.mjs';
import {previewBytes} from '../lib/session.mjs';

const cards=JSON.parse(readFileSync('fixtures/calibration.json','utf8'));
const events=JSON.parse(readFileSync('fixtures/frame-events.json','utf8'));
const shared=JSON.parse(readFileSync('fixtures/shared-plate.json','utf8'));
const requests=JSON.parse(readFileSync('fixtures/exposure-requests.json','utf8'));
const bin=name=>readFileSync(`fixtures/${name}`);

test('RAW10/RAW12 行片按片头解包，CRC 与身份字段可核对',()=>{
  for(const [file,bits,stride,orientation] of [
    ['left-dark.bin',10,20,0],['right-dark.bin',12,24,1],
  ]){
    const packet=parsePacket(bin(file));
    assert.equal(packet.ok,true,file);
    assert.equal(packet.header.bits,bits);
    assert.equal(packet.header.stride,stride);
    assert.equal(packet.header.orientation,orientation);
    assert.equal(packet.header.n_rows,12);
    assert.deepEqual(packet.storedRows[0].length,16);
  }
  const right=parsePacket(bin('right-dark.bin'));
  // Right board physically reads mirrored: the stored row is the reverse of the
  // logical image row. Decoding must keep both so a preview never flips silently.
  assert.deepEqual(right.logicalRows[0],[...right.storedRows[0]].reverse());
  assert.ok(isDeepStrictEqual(right.storedRows[0],[...right.logicalRows[0]].reverse()));
});

test('相同帧槽在两次启动之间的行片不能拼成一个完整原件',()=>{
  const head=parsePacket(bin('right-image-head.bin'));
  const stale=parsePacket(bin('right-image-stale.bin'));
  const tail=parsePacket(bin('right-image-tail.bin'));
  assert.equal(assembleParts([head,tail]).complete,true,'同代两片应能拼合');
  const merged=assembleParts([head,stale,tail]);
  assert.equal(merged.ok,false);
  assert.equal(merged.lateOldVersion,true);
  assert.match(merged.reason,/旧行片/);
  assert.ok(merged.mismatch.some(reason=>reason.includes('boot')));
  assert.ok(merged.mismatch.some(reason=>reason.includes('epoch')));
  // The old piece is not silently dropped into a "complete" frame either.
  assert.equal(merged.complete,false);
});

test('缺行如实报出缺失范围，带宽窗口和坏点不进入可比较值',()=>{
  const parts=[parsePacket(bin('left-image-head.bin'))]; // rows 0..5 only
  const assembled=assembleParts(parts);
  assert.equal(assembled.ok,true);
  assert.equal(assembled.complete,false);
  assert.deepEqual(assembled.missingRows,[6,7,8,9,10,11]);
  assert.deepEqual(coverageOf(assembled).segments,[{first:0,count:6}]);
  assert.equal(assembled.rows.present[6],false);
  const dark=assembleParts([parsePacket(bin('left-dark.bin'))]);
  const flat=assembleParts([parsePacket(bin('left-flat.bin'))]);
  const correction=correctionFrom({dark,flat,maskPoints:cards.left.pixel_mask,
    denominatorMin:cards.constraints.pixel_denominator_min});
  assert.ok(correction.badPoints.has('0,0'));
  assert.ok(correction.badPoints.has('0,10'));
  const map=greyMap(assembled,correction);
  assert.equal(map.cells[0][0].state,'bad-pixel');
  assert.equal(map.cells[6][0].state,'missing');
  assert.equal(map.cells[0][1].state,'ok');
});

test('滚动曝光按行各自积分；灯档切换只把跨档行标为不确定',()=>{
  const left=parsePacket(bin('left-image-head.bin'));
  const offset=Math.round((events.early_sources[0].edge_common_bound_us[0]+
    events.early_sources[0].edge_common_bound_us[1])/2)-events.early_sources[0].trigger_local_us;
  const interval=effectiveInterval(left.header,offset);
  const coverage=perRowLightCoverage(events.light_actual,interval,{bench:'left'});
  assert.deepEqual(coverage.usableRows,[0,1,2,3,8,9,10,11]);
  assert.deepEqual(coverage.modeChangeRows,[4,5,6,7]);
  assert.equal(coverage.allRowsUsable,false);
  assert.ok(coverage.bands.includes('490-510'));
  assert.ok(coverage.bands.includes('195-205'));
  // A row ending before the switch keeps a definite band; a straddling row has two.
  assert.equal(coverage.rows[2].definiteIntensity,true);
  assert.equal(coverage.rows[5].definiteIntensity,false);
});

test('暗电平、非均匀与饱和量程按同一次装配校正，饱和像素不当可恢复',()=>{
  const dark=assembleParts([parsePacket(bin('left-dark.bin'))]);
  const flat=assembleParts([parsePacket(bin('left-flat.bin'))]);
  const correction=correctionFrom({dark,flat,maskPoints:cards.left.pixel_mask,
    denominatorMin:cards.constraints.pixel_denominator_min});
  assert.equal(correction.available,true);
  const frame=assembleParts([parsePacket(bin('left-image-head.bin')),parsePacket(bin('left-image-tail.bin'))]);
  const target={name:'reflective-edge',map:'guide-A2',polygon:[[0,1],[6,1],[6,4],[0,4]],
    quantile:0.9,accepted_native_fraction:[0.55,0.82]};
  const measured=measurePolygon(frame,correction,target.polygon,{map:target.map,quantile:target.quantile});
  assert.equal(measured.usableCount,28);
  assert.ok(measured.fraction>=0.55&&measured.fraction<=0.82);
  // A right-board pixel near full scale is flagged saturated, not "darken and reuse".
  const darkFrames=assembleParts([parsePacket(bin('right-image-stale.bin'))]);
  assert.equal(darkFrames.nativeMax,nativeMax(12));
  const synthetic=assembleParts([parsePacket(encodePacket({boot:10,epoch:13,frame:30,slot:95,
    trigger_us:40000,rows:Array.from({length:12},(_,r)=>Array.from({length:16},(_,c)=>c===3?4095:2000)),
    bits:12,orientation:0,mode:3}))]);
  const grey=greyMap(synthetic,null);
  assert.equal(grey.cells[0][3].state,'saturated');
  assert.equal(synthetic.missingRows.length,0);
});

test('旧校准片的启动、代次、装夹、温度带不再匹配时整张失效',()=>{
  const stale=validateCard({card:cards.left,status:{boot:5,epoch:8,mount:'guide-A2',
    temperature_c:[20,22]},assembly:{mount:'guide-A2'},packets:{},
    constraints:cards.constraints});
  assert.equal(stale.valid,false);
  assert.ok(stale.reasons.some(r=>r.includes('启动')));
  assert.ok(stale.reasons.some(r=>r.includes('代次')));
  const wrongMount=validateCard({card:cards.left,status:{boot:4,epoch:7,mount:'guide-D5',
    temperature_c:[20,22]},assembly:{mount:'guide-D5'},packets:{},constraints:cards.constraints});
  assert.ok(wrongMount.reasons.some(r=>r.includes('装夹')));
  const cold=validateCard({card:cards.left,status:{boot:4,epoch:7,mount:'guide-A2',
    temperature_c:[15,17]},assembly:{mount:'guide-A2'},packets:{},constraints:cards.constraints});
  assert.ok(cold.reasons.some(r=>r.includes('温度')));
  const good=validateCard({card:cards.left,status:{boot:4,epoch:7,mount:'guide-A2',
    temperature_c:[21,22]},assembly:{mount:'guide-A2'},packets:{},constraints:cards.constraints});
  assert.equal(good.valid,true);
});

test('有界地标定出透视拉伸和反向装配，并把区域落到设备列',()=>{
  const followup=shared.capture_followup;
  const registration=registerRegion({polygon:[[8,6],[14,6],[14,11],[8,11]],
    originPoints:followup.origin_points,measuredPoints:followup.measured_new_points,
    orientation:'mirror',landmarkErrorPx:followup.landmark_error_px,
    expectedWidth:followup.expected_render_width});
  assert.equal(registration.acceptable,true);
  assert.ok(registration.maxLandmarkError<1e-9);
  assert.equal(registration.reverseInstallation,true);
  assert.ok(Math.abs(signedArea(registration.imageCorners))>0);
  assert.ok(registration.areaScale<1,'透视后区域应收缩');
  // The mirror readout swaps logical column to stored column for the right board.
  for(const corner of registration.deviceCorners){
    assert.equal(corner.storedCol,15-corner.logicalCol);
  }
  const rows=requestRows(registration);
  assert.deepEqual(rows,[{first:5,last:10}]);
});

test('映射误差超过容许时不受理，也不生成相机行请求',()=>{
  const followup=shared.capture_followup;
  // Fit a clean homography from the real four landmarks, then pass an extra
  // consistency landmark that the true map does not reproduce.
  const registration=registerRegion({polygon:[[8,6],[14,6],[14,11],[8,11]],
    originPoints:followup.origin_points,measuredPoints:followup.measured_new_points,
    orientation:'mirror',landmarkErrorPx:0.15,expectedWidth:16,
    consistencyPoints:[[7,7,14.5,6.0]]});
  assert.equal(registration.acceptable,false);
  assert.ok(registration.issues.some(issue=>issue.includes('补充地标残差')));
  assert.throws(()=>requestRows(registration),/映射未受理/);
});

test('目标各自按实际试拍与采用的档位决定下一次照测',()=>{
  const frame=assembleParts([parsePacket(bin('left-image-head.bin')),parsePacket(bin('left-image-tail.bin'))]);
  const trials=[{frame,capture:'trial-1',integration_us:400,gain_q8:256,correction:null}];
  const targets=requests.teacher_targets;
  const bright=measureTargets(trials[0],[targets[0]])[0];
  const dark=measureTargets(trials[0],[targets[1]])[0];
  assert.equal(bright.inBand,true,'亮边在带内');
  assert.equal(dark.inBand,false,'暗纹低于带内');
  const plan=planNextShot({bench:'left',targets,trials,currentCommonUs:1659000,
    deadlineCommonUs:1659000,
    lightSegments:[{bench:'left',from_common_us:0,until_common_us:1700000,lux:[490,510]}]});
  const brightPlan=plan.perTarget.find(p=>p.name==='reflective-edge');
  const darkPlan=plan.perTarget.find(p=>p.name==='dark-engraving');
  assert.equal(brightPlan.status,'converged');
  // Bright edge: the last real trial already passed; no new shot is required.
  assert.equal(brightPlan.verifiedBy,'trial-1');
  // Dark engraving is low at 400us/1x. Its next shot is a *new* trial because a
  // larger allowed exposure can still bring it into band.
  assert.equal(darkPlan.status,'needs-new-trial');
  assert.ok(darkPlan.nextRequest.integration_us>=400);
  assert.ok(darkPlan.nextRequest.gain_q8>=256);
  assert.equal(darkPlan.nextRequest.changesLatch,true,'新档要等新帧触发装载');
  assert.equal(plan.status,'needs-new-trial');
});

test('收敛、相邻档失效与时间不够分别给出可核对证据',()=>{
  const frame=assembleParts([parsePacket(bin('left-image-head.bin')),parsePacket(bin('left-image-tail.bin'))]);
  const trial={frame,capture:'c',integration_us:400,gain_q8:256,correction:null};
  // 1) Converged: one target within band; its own trial is the evidence.
  const converged=planNextShot({bench:'left',targets:[{name:'both',polygon:[[0,1],[6,1],[6,4],[0,4]],
    quantile:0.5,accepted_native_fraction:[0.6,0.9]}],trials:[trial],
    currentCommonUs:0,deadlineCommonUs:10000,
    lightSegments:[{bench:'left',from_common_us:0,until_common_us:10000,lux:[490,510]}]});
  assert.equal(converged.status,'converged');
  assert.equal(converged.allConverged,true);
  // 2) A target whose required factor exceeds every allowed exposure is
  //    adjacent-steps-failed, with the neighbouring predictions shown.
  const saturatedTarget={name:'too-bright',polygon:[[0,1],[6,1],[6,4],[0,4]],quantile:0.9,
    accepted_native_fraction:[0.02,0.03]};
  const failed=planNextShot({bench:'left',targets:[saturatedTarget],trials:[trial],
    currentCommonUs:0,deadlineCommonUs:100000,
    lightSegments:[{bench:'left',from_common_us:0,until_common_us:100000,lux:[490,510]}]});
  assert.equal(failed.status,'adjacent-steps-failed');
  assert.match(failed.perTarget[0].reason,/高于亮度带/);
  // 3) No light window left before the deadline: time-or-light-lost, not a pass.
  const blocked=planNextShot({bench:'left',targets:requests.teacher_targets,trials:[trial],
    currentCommonUs:1659000,deadlineCommonUs:1659000,lightSegments:[]});
  assert.equal(blocked.schedule.blocked,true);
  assert.equal(blocked.status,'time-or-light-lost');
  // 4) Light only covers a short window, shorter than the integration+readout.
  const short=planNextShot({bench:'right',trials:[trial],currentCommonUs:0,deadlineCommonUs:5000,
    lightSegments:[{bench:'right',from_common_us:0,until_common_us:700,lux:[490,510]}],
    settleUs:1440,
    targets:[{name:'needs-more',polygon:[[8,6],[14,6],[14,11],[8,11]],accepted_native_fraction:[0.6,0.9],quantile:0.25}]});
  assert.equal(short.schedule.blocked,true);
  assert.match(short.schedule.reason,/时间不够|没有足够长/);
});

test('两台共用参考只有一台能在有效期内完成完整校准',()=>{
  const choices=compareChoices(shared);
  assert.equal(choices.length,2);
  const left=choices.find(c=>c.choice==='left-first');
  const right=choices.find(c=>c.choice==='right-first');
  assert.equal(left.completeCalibration,'left');
  assert.equal(left.keptForPreviewThisBorrow,'right');
  assert.equal(right.completeCalibration,'right');
  assert.equal(right.keptForPreviewThisBorrow,'left');
  // Each branch's gallery issuance and unchanged other-bench preview are explicit.
  assert.equal(left.issuance.nextFullSample.card,'tile-new-L');
  assert.equal(left.issuance.otherBenchPreview.card,'tile-new-R');
  assert.equal(right.issuance.nextFullSample.card,'tile-new-R');
  assert.equal(right.issuance.otherBenchPreview.card,'tile-new-L');
  // Prior course material remains, not lost, on either bench.
  assert.ok(left.plan.plan.every(p=>p.keepsPriorMaterial===null||p.keepsPriorMaterial));
});

test('显示屏只在真实垂直空白采用，预览映射是可逆性记录而非强度',()=>{
  const frame=assembleParts([parsePacket(bin('right-image-head.bin')),parsePacket(bin('right-image-tail.bin'))]);
  const preview=previewBytes(frame);
  assert.equal(preview.bytes.length,192);
  assert.equal(preview.map.kind,'qualitative-preview');
  assert.notEqual(preview.map.low,preview.map.high);
  // The mapping is lossy: 12-bit values collapsed into 8-bit display codes.
  const raw=frame.rows.logical[3][5],shown=preview.bytes[3*16+5];
  const recovered=preview.map.low+(shown/255)*(preview.map.high-preview.map.low);
  assert.ok(Math.abs(recovered-raw)>0.5,'不得由可见灰度精确反推 RAW');
});

test('编码回放与解包对称，拆分多片封存可还原',()=>{
  const packet=encodePacket({boot:10,epoch:13,frame:30,slot:95,trigger_us:40000,
    rows:Array.from({length:8},(_,r)=>Array.from({length:16},(_,c)=>(r*16+c)%256*4)),bits:12,orientation:1,mode:3});
  const parsed=parsePacket(packet);
  assert.equal(parsed.ok,true);
  assert.equal(parsed.header.first_row,0);
  assert.equal(parsed.header.n_rows,8);
  const second=encodePacket({boot:10,epoch:13,frame:30,slot:95,trigger_us:40000,first_row:8,
    rows:Array.from({length:4},(_,r)=>Array.from({length:16},(_,c)=>(r*16+c)%256*4)),bits:12,orientation:1,mode:3});
  const merged=assembleParts([parsed,parsePacket(second)]);
  assert.equal(merged.complete,true);
});
