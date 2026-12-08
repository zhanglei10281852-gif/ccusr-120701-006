// Two-bench scheduling for one shared reference photodiode. The diode can serve
// one complete calibration at a time and cannot be swapped mid-validity to
// "finish" both. Each bench keeps its own low built-in lamp preview and its own
// prior course material even while the other bench borrows the reference.
export function planReferenceShare({resource,benches,choice='left-first',now=0}){
  const [start,end]=resource.available_ms;
  const transfer=resource.transfer_ms??0;
  const order=choice==='right-first'?['right','left']:choice==='left-first'?['left','right']:null;
  if(!order)throw new Error(`教师选择 ${choice} 不在可执行的先后顺序里`);
  const plan=[];
  let cursor=Math.max(now,start);
  for(const index of [0,1]){
    const bench=order[index];
    const minimum=resource.minimum_cal_ms[bench];
    const first=index===0;
    const windowStart=first?cursor+transfer:cursor+transfer;
    const windowEnd=windowStart+minimum;
    const benchSample=benches.find(b=>b.bench===bench);
    plan.push({bench,position:first?'first':'second',referenceFrom_ms:windowStart,
      referenceUntil_ms:windowEnd,minimumCalibration_ms:minimum,
      localPreview:{available:true,since_ms:benchSample?.preview_slot?.[0]??null,
        scope:benchSample?.preview_scope??null,lamp:'built-in-dim',
        note:'借用参考期间仍以本台低档内置灯独立供预览'},
      keepsPriorMaterial:benchSample?.prior??null,
      fullCalibration:{possible:true,window:[windowStart,windowEnd],
        coversDeadline:windowEnd<=(benchSample?.deadline_ms??Infinity)},
      deadline_ms:benchSample?.deadline_ms??null});
    cursor=windowEnd+transfer;
  }
  const fits=cursor-transfer<=end;
  return {choice,available_ms:[start,end],transfer_ms:transfer,
    plan,feasible:fits&&plan.every(p=>p.fullCalibration.coversDeadline),
    reason:fits?'可在借期内依次完成一台完整校准，另一台继续本地预览'
      :'借期不足以在有效期内完成两台；不得中途换片凑第二台',
    note:'独立参考只有一套；一台完整校准期间另一台不丢原课件与出图承诺'};
}

// Under each accepted choice, say which full sample the gallery can issue next.
export function galleryIssuance({conditional,choice}){
  const branch=conditional[choice];
  if(!branch)throw new Error(`未知选择 ${choice}`);
  return {choice,nextFullSample:{card:branch.local_receipt.card,site:branch.local_receipt.site,
    type:branch.local_receipt.type,physical_at:branch.local_receipt.physical_at},
    otherBenchPreview:{site:branch.other_preview.site,card:branch.other_preview.card,
      physical_at:branch.other_preview.physical_at},
    note:'未取得完整校准的另一台只交出现场真实预览的基本材料，不冒充完整样图'};
}

export function compareChoices(shared){
  const choices=['left-first','right-first'];
  // The contract allows exactly one complete calibration during a single borrow.
  // The second bench keeps its live preview but is not promised a full calibrated
  // sample this borrow; it must not get the diode swapped in mid-validity.
  return choices.map(choice=>{
    const plan=planReferenceShare({resource:shared.reference_resource,benches:benchList(shared),choice});
    const first=plan.plan.find(p=>p.position==='first');
    const second=plan.plan.find(p=>p.position==='second');
    const feasible=first?.fullCalibration.coversDeadline??false;
    const issuance=galleryIssuance({conditional:shared.conditional,choice});
    return {choice,feasible,plan,issuance,
      completeCalibration:feasible?first.bench:null,
      keptForPreviewThisBorrow:feasible?second.bench:null,
      note:'一次借期只承诺一台完整校准；另一台用自己的内置低档灯出预览，保留原课件'};
  });
}

function benchList(shared){
  return Object.entries(shared.current_samples).map(([bench,sample])=>({
    bench,card:sample.card,stage:sample.stage,preview_slot:sample.preview_slot,
    preview_scope:sample.preview_scope,deadline_ms:sample.deadline_ms,
    prior:shared.prior_commits?.[bench]??null,
  }));
}
