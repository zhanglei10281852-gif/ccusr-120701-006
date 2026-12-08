import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startChild,httpJson,rpc} from './harness.mjs';
import {BenchSession,previewBytes} from '../lib/session.mjs';
import {parsePacket,splitPackets} from '../lib/raw.mjs';
import {assembleParts} from '../lib/frame.mjs';
const cards=JSON.parse(readFileSync('fixtures/calibration.json','utf8'));

function run(args,{cwd='/workspace'}={}){
  const result=spawnSync(process.execPath,args,{cwd,encoding:'utf8'});
  return {status:result.status,stdout:result.stdout,stderr:result.stderr};
}

test('驱动器回放真实行片：拒绝跨代拼接，逐行灯覆盖，分别量目标',()=>{
  const replay=run(['session-driver.mjs','replay']);
  assert.equal(replay.status,0,replay.stderr);
  const report=JSON.parse(replay.stdout);
  assert.equal(report.left.complete,true);
  assert.equal(report.right.complete,true);
  assert.equal(report.stalePieceRefused,true);
  assert.match(report.staleReason,/旧行片/);
  assert.deepEqual(report.light.usableRows,[0,1,2,3,8,9,10,11]);
  assert.deepEqual(report.light.uncertainRows,[4,5,6,7]);
  const bright=report.targets.find(t=>t.name==='reflective-edge');
  const dark=report.targets.find(t=>t.name==='dark-engraving');
  assert.equal(bright.inBand,true);
  assert.equal(dark.inBand,false);
  assert.equal(bright.usableCount,28);
  assert.equal(dark.usableCount,42);
});

test('驱动器 register 只按实读行片排向与地标生成行请求',()=>{
  const dir=mkdtempSync(join(tmpdir(),'drv-'));
  try{
    const write=(name,value)=>{const path=join(dir,name);writeFileSync(path,JSON.stringify(value));return path;};
    const followup=JSON.parse(readFileSync('fixtures/shared-plate.json','utf8')).capture_followup;
    const result=run(['session-driver.mjs','register',
      '--polygon',write('poly.json',[[8,6],[14,6],[14,11],[8,11]]),
      '--origins',write('origins.json',followup.origin_points),
      '--measured',write('measured.json',followup.measured_new_points),
      '--landmark-error','0.15','--expected-width','16']);
    assert.equal(result.status,0,result.stderr);
    const body=JSON.parse(result.stdout);
    assert.equal(body.registration.acceptable,true);
    assert.equal(body.registration.reverseInstallation,true);
    assert.deepEqual(body.requestedRows,[{first:5,last:10}]);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('相机驱动器实际读片并核对身份与 CRC',()=>{
  const dir=mkdtempSync(join(tmpdir(),'drv-'));
  return startChild('sensor.mjs',['left','0',join(dir,'cam')]).then(async camera=>{
    try{
      const cam=x=>rpc(camera.port,{boot:1,...x});
      await cam({op:'trigger',mode:'scene',seed:3,trigger_us:1000,capture:'c1'});
      await cam({op:'advance',rows:6});
      const read=run(['camera-driver.mjs','read',String(camera.port),'--boot','1','--epoch','1',
        '--write','0','--first','0']);
      assert.equal(read.status,0,read.stderr);
      const body=JSON.parse(read.stdout);
      assert.equal(body.valid,true);
      assert.equal(body.header.bits,10);
      assert.equal(body.header.orientationName,'normal');
      assert.equal(body.rows.count,6);
      const frame=run(['camera-driver.mjs','read-frame',String(camera.port),'--boot','1',
        '--epoch','1','--write','0']);
      assert.equal(frame.status,0,frame.stderr);
      const summary=JSON.parse(frame.stdout);
      assert.deepEqual(summary.missingRows,[6,7,8,9,10,11]);
      assert.equal(summary.complete,false);
    }finally{await camera.stop();rmSync(dir,{recursive:true,force:true});}
  });
});

test('现场采集与显示交接在真实设备上跑通并记录证据',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'accept-'));
  const children=[];
  const spawnOne=async(file,args)=>{const child=await startChild(file,args);children.push(child);return child;};
  t.after(async()=>{for(const child of children)await child.stop();rmSync(dir,{recursive:true,force:true});});
  const camera=await spawnOne('sensor.mjs',['left','0',join(dir,'camera')]);
  const display=await spawnOne('display.mjs',['left','0',join(dir,'screen')]);
  const optical=await spawnOne('optical.mjs',['0',join(dir,'optical'),join(dir,'screen')]);
  const vault=await spawnOne('raw-vault.mjs',['0',join(dir,'vault')]);
  const desk=await spawnOne('print-desk.mjs',['drawer','0',join(dir,'desk')]);
  const session=await BenchSession.connect({bench:'left',cameraPort:camera.port,
    displayPort:display.port,opticalPort:optical.port,vaultPort:vault.port});
  const status=await session.status();
  // Real lossy preview on the physical panel, verified by the optical head.
  const captured=await session.captureFrame({mode:'scene',seed:11,trigger_us:1000,capture:'accept-1',chunks:[12]});
  const preview=previewBytes(captured.frame.frame);
  const shown=await session.showFrame({card:'desk-card-L',frame:'accept-1',map:'guide-A2',
    bytes:preview.bytes,blank:2,ticks:[1,2]});
  assert.equal(shown.scannedOut,true);
  const opticalRead=await session.readOptical();
  const verified=session.verifyOptical({transmitted:shown,optical:opticalRead});
  assert.equal(verified.ok,true,verified.reasons.join('/'));
  // Original rows preserved in the independent vault with real readback.
  await session.hold({write:captured.trigger.write,epoch:status.epoch,claim:'raw-accept-1'});
  const archived=await session.archiveHold({claim:'raw-accept-1',card:'vault-accept-1'});
  assert.equal(archived.ok,true,archived.error);
  assert.equal(archived.record.independentReadback,true);
  // Handoff registered at the accepting drawer, not at the display.
  const handoff=await session.registerHandoff({site:'drawer',sitePort:desk.port,
    card:'desk-card-L',frame:'accept-1',receipt:'accept-receipt-1',
    calibration:'current-assembly',scope:[0,11],kind:'preview'});
  assert.equal(handoff.ok,true,JSON.stringify(handoff.reply));
  const drawer=await session.listHandoffs({sitePort:desk.port});
  assert.equal(drawer.length,1);
  assert.equal(drawer[0].site,'drawer');
  const summary=session.evidenceSummary();
  assert.equal(summary.displayScans.length,1);
  assert.equal(summary.archives.length,1);
  assert.equal(summary.pendingVerification.length,0);
});

test('旧版 PGM 图柜只按原行和原摘要核对，不能拿现拍预览补字节',()=>{
  const legacy=run(['legacy-pgm.mjs','fixtures/old-preview.pgm','fixtures/old-preview.json']);
  assert.equal(legacy.status,0,legacy.stderr);
  const body=JSON.parse(legacy.stdout);
  assert.equal(body.card,'archive-card-12');
  assert.deepEqual(body.preview_rows,[0,1,2,3,4,5]);
  // The archived preview bytes are only 6 valid rows of the 12-row grid; the
  // remaining rows were never adopted and are not filled from a new capture.
  const pgm=readFileSync('fixtures/old-preview.pgm');
  assert.equal(pgm.length,13+192);
  const card=JSON.parse(readFileSync('fixtures/old-preview.json','utf8'));
  assert.equal(card.calibration,'left-old-2');
});
