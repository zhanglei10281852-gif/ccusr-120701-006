#!/usr/bin/env node
// Local acceptance runner: boots the full two-bench workflow on loopback using
// the repository simulators, performs real captures, real display scan-out and
// real vault readback, then prints the evidence a teacher checks. No real
// microscope optics are involved.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {BenchSession,previewBytes} from './lib/session.mjs';
import {registerRegion,requestRows} from './lib/mapping.mjs';
import {compareChoices,galleryIssuance} from './lib/schedule.mjs';

const cards=JSON.parse(readFileSync('fixtures/calibration.json','utf8'));
const shared=JSON.parse(readFileSync('fixtures/shared-plate.json','utf8'));
const followup=shared.capture_followup;

async function start(file,...args){
  const child=spawn(process.execPath,[file,...args],{stdio:['ignore','pipe','inherit']});
  const [data]=await once(child.stdout,'data');
  const port=Number(data.toString());
  return {child,port,async stop(){if(child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}}};
}

async function runBench(bench,choice){
  const dir=await mkdtemp(join(tmpdir(),`accept-${bench}-`));
  const screen=join(dir,'screen');
  const devices=[];
  const startOne=async(file,...args)=>{const handle=await start(file,...args);devices.push(handle);return handle;};
  const camera=await startOne('sensor.mjs',bench,'0',join(dir,'camera'));
  const lamp=await startOne('lamp.mjs','0',join(dir,'lamp'),bench);
  const display=await startOne('display.mjs',bench,'0',screen);
  const optical=await startOne('optical.mjs','0',join(dir,'optical'),screen);
  const vault=await startOne('raw-vault.mjs','0',join(dir,'vault'));
  const desk=await startOne('print-desk.mjs','drawer','0',join(dir,'desk'));
  const session=await BenchSession.connect({bench,cameraPort:camera.port,lampPort:lamp.port,
    displayPort:display.port,opticalPort:optical.port,vaultPort:vault.port});
  try{
    const mount=bench==='left'?'guide-A2':'guide-D5';
    const temp=bench==='left'?[19,23]:[18,25];
    await session.assemble({epoch:bench==='left'?7:13,orientation:bench==='left'?'normal':'mirror',
      integration_us:400,row_us:120,mount});
    await session.thermometer(temp);
    const live=await session.calibrateLive({integration_us:400,gain_q8:256,trigger_us:1000,
      chunks:[12],mount,defaults:{pixel_mask:cards[bench].pixel_mask,
        denominatorMin:cards.constraints.pixel_denominator_min,black_range:cards[bench].black_range}});
    const sample=await session.captureFrame({mode:'scene',seed:bench==='left'?11:21,
      trigger_us:2500,capture:`${bench}-sample`,chunks:[12]});
    const preview=previewBytes(sample.frame.frame);
    const shown=await session.showFrame({card:`${bench}-card`,frame:`${bench}-sample`,
      map:mount,bytes:preview.bytes,blank:3});
    const opticalRead=await session.readOptical();
    const verify=session.verifyOptical({transmitted:shown,optical:opticalRead});
    const epoch=live.validForAssembly?.epoch;
    const held=await session.hold({write:sample.trigger.write,epoch,claim:`${bench}-raw`});
    const archived=await session.archiveHold({claim:`${bench}-raw`,card:`${bench}-original`});
    const handoff=await session.registerHandoff({site:'drawer',sitePort:desk.port,
      card:`${bench}-card`,frame:`${bench}-sample`,receipt:`${bench}-receipt`,
      calibration:`${mount}-epoch-${epoch}`,scope:[0,11],kind:'accept'});
    return {
      bench,choice,mount,epoch,
      liveCalibration:{available:live.correction.available,badPoints:live.correction.badPoints},
      sample:{boot:sample.frame.identity.boot,epoch:sample.frame.identity.epoch,
        complete:sample.frame.coverage.complete,rows:sample.frame.coverage.segments},
      display:{card:shown.card,map:shown.visible?.map,scannedOut:shown.scannedOut},
      optical:{ok:verify.ok,card:verify.optical?.card,frame:verify.optical?.frame},
      original:{held:held.accepted,archived:archived.ok,sha256:archived.record?.sha256?.slice(0,16),
        bytes:archived.record?.bytes,independentReadback:archived.record?.independentReadback},
      handoff:{ok:handoff.ok,site:handoff.site,digest:handoff.reply?.digest?.slice(0,16)},
    };
  }finally{
    for(const device of devices)await device.stop();
    await rm(dir,{recursive:true,force:true});
  }
}

const choice=process.env.CHOICE??'left-first';
const results=[];
results.push(await runBench('left',choice));
results.push(await runBench('right',choice));
const schedule=compareChoices(shared).find(entry=>entry.choice===choice);
const registration=registerRegion({polygon:[[8,6],[14,6],[14,11],[8,11]],
  originPoints:followup.origin_points,measuredPoints:followup.measured_new_points,
  orientation:'mirror',landmarkErrorPx:followup.landmark_error_px,
  expectedWidth:followup.expected_render_width});
console.log(JSON.stringify({
  choice,benches:results,
  referenceShare:{completeCalibration:schedule.completeCalibration,
    keptForPreviewThisBorrow:schedule.keptForPreviewThisBorrow,
    nextFullSample:schedule.issuance.nextFullSample.card,
    otherBenchPreview:schedule.issuance.otherBenchPreview.card},
  followupMap:{acceptable:registration.acceptable,reverseInstallation:registration.reverseInstallation,
    requestedRows:registration.acceptable?requestRows(registration):[]},
  note:'两台各读自己的真实行片；完整校准只做一台，另一台从内置低档灯出真实预览',
},null,2));
process.exit(0);
