import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

test('两台本地验收：各台真实采集、展示、封存与收件，只做一台完整校准',()=>{
  for(const choice of ['left-first','right-first']){
    const run=spawnSync(process.execPath,['acceptance-run.mjs'],{encoding:'utf8',timeout:60000,
      env:{...process.env,CHOICE:choice}});
    assert.equal(run.status,0,run.stderr);
    const report=JSON.parse(run.stdout);
    assert.equal(report.choice,choice);
    assert.equal(report.referenceShare.completeCalibration,choice==='left-first'?'left':'right');
    const other=choice==='left-first'?'right':'left';
    assert.equal(report.referenceShare.keptForPreviewThisBorrow,other);
    for(const bench of report.benches){
      assert.equal(bench.sample.complete,true,`${bench.bench} 行片完整`);
      assert.equal(bench.display.scannedOut,true,`${bench.bench} 实际屏扫描`);
      assert.equal(bench.optical.ok,true,`${bench.bench} 光学读回实际卡`);
      assert.equal(bench.optical.card,bench.display.card);
      assert.equal(bench.original.independentReadback,true,`${bench.bench} 原件独立读回`);
      assert.equal(bench.handoff.ok,true,`${bench.bench} 收件台实际登记`);
      assert.ok(bench.liveCalibration.available,`${bench.bench} 现场暗/平场可用`);
    }
    assert.equal(report.followupMap.acceptable,true);
    assert.equal(report.followupMap.reverseInstallation,true);
    assert.deepEqual(report.followupMap.requestedRows,[{first:5,last:10}]);
  }
});
