import {HEIGHT,WIDTH} from './raw.mjs';
import {colRange,quantile,rowRange} from './calibration.mjs';

export const ALLOWED_INTEGRATIONS=[200,400,800,1600];
export const ALLOWED_GAINS=[256,384,512,768];
export function exposureProduct(integration_us,gain_q8){return integration_us*gain_q8;}

// A trial is what the board and light actually did, not what was asked.
export function trialRecord({bench,boot,epoch,capture,trigger_us,common_offset=0,mode,integration_us,gain_q8,latch,light,frame,correction=null}){
  return {bench,boot,epoch,capture,trigger_us,common_offset,mode,integration_us,gain_q8,
    latch:latch??null,light:light??null,frame,correction,
    exposureProduct:exposureProduct(integration_us,gain_q8),
    note:latch?'积分与增益为此新帧触发时实际装载的档位':'本次试拍未装载回执，只可作参考'};
}

export function measureTarget(trial,target){
  const rows=rowRange(target.polygon),cols=colRange(target.polygon);
  const values=[],excluded=[];
  const frame=trial.frame;
  for(const row of rows)for(const col of cols){
    if(!frame.rows.present[row]){excluded.push({row,col,reason:'该行未实际产生'});continue;}
    const raw=frame.rows.logical[row][col];
    if(frame.rows.saturated[row][col]){excluded.push({row,col,reason:'原生满量程饱和',raw});continue;}
    if(trial.correction?.available){
      const denom=trial.correction.rowDenominator[row][col];
      if(trial.correction.badPoints.has(`${row},${col}`)||!denom){excluded.push({row,col,reason:'校准失效像素',raw});continue;}
    }
    values.push(raw/frame.nativeMax);
  }
  const fraction=values.length?quantile(values,target.quantile??0.5):null;
  const [lo,hi]=target.accepted_native_fraction;
  return {name:target.name,map:target.map??null,fraction,quantile:target.quantile??0.5,
    accepted:[lo,hi],usableCount:values.length,pixels:values.length,excluded,
    inBand:fraction!==null&&fraction>=lo&&fraction<=hi,
    usable:values.length>0&&fraction!==null,
    evidence:{capture:trial.capture,integration_us:trial.integration_us,gain_q8:trial.gain_q8,
      nativeMax:frame.nativeMax,lightModes:trial.light?.modes??null}};
}

export function measureTargets(trial,targets){return targets.map(t=>measureTarget(trial,t));}

// Decide the next shot from actually-used settings and measured pixels.
// Bright and dark targets are never averaged into one passing grey value.
export function planNextShot({bench,targets,trials,currentCommonUs=0,deadlineCommonUs=null,
  lightSegments=[],allowedIntegrations=ALLOWED_INTEGRATIONS,allowedGains=ALLOWED_GAINS,
  rowUs=120,settleUs=null,armLeadUs=600,maxTrialCount=5,toleratedBands=null}){
  if(!trials.length)return {bench,status:'no-trial',perTarget:[],schedule:{blocked:true,reason:'尚未有实际试拍'}};
  const perTarget=targets.map(target=>analyseTarget({target,trials,toleratedBands,allowedIntegrations,allowedGains}));
  const pending=perTarget.filter(p=>p.status!=='converged');
  const allConverged=pending.length===0;
  const schedule=allConverged?{blocked:false,windows:[],reason:'全部目标已在各自实际试拍中命中'}
    :scheduleWithinLight({bench,pending,currentCommonUs,deadlineCommonUs,lightSegments,rowUs,
      settleUs:settleUs??HEIGHT*rowUs,armLeadUs});
  const budgetExceeded=trials.length>=maxTrialCount&&!allConverged;
  const status=allConverged?'converged'
    :schedule.blocked?'time-or-light-lost'
    :perTarget.some(p=>p.status==='adjacent-steps-failed')?'adjacent-steps-failed'
    :'needs-new-trial';
  return {bench,currentCommonUs,deadlineCommonUs,trialCount:trials.length,maxTrialCount,
    perTarget,allConverged,pending,schedule,status,trialBudgetExceeded:budgetExceeded,
    note:'每一目标按已实际采用过的积分/增益和实测像素决定下一次照测；下次只在新帧触发装载'};
}

function analyseTarget({target,trials,toleratedBands,allowedIntegrations,allowedGains}){
  const measured=trials.map(trial=>({trial,measurement:measureTarget(trial,{...target,quantile:target.quantile})}));
  const last=measured.at(-1);
  const [lo,hi]=target.accepted_native_fraction;
  if(!last||!last.measurement.usable){
    return {name:target.name,target,measured,status:'no-usable-trial'};
  }
  const lastFraction=last.measurement.fraction;
  const currentWidth=last.trial.integration_us;
  const currentGain=last.trial.gain_q8;
  const lastProduct=last.trial.exposureProduct??exposureProduct(currentWidth,currentGain);
  const candidates=allowedIntegrations.flatMap(integration_us=>allowedGains.map(gain_q8=>({
    integration_us,gain_q8,product:exposureProduct(integration_us,gain_q8),
    predictedFraction:lastFraction*(exposureProduct(integration_us,gain_q8)/lastProduct),
  })));
  if(last.measurement.inBand){
    const best=bestInBand(candidates,lo,hi)
      ??{integration_us:currentWidth,gain_q8:currentGain,product:last.trial.exposureProduct,predictedFraction:lastFraction};
    return {name:target.name,target,measured,status:'converged',verifiedInBand:true,
      currentSetting:{integration_us:currentWidth,gain_q8:currentGain},
      verifiedBy:last.trial.capture,
      nextRequest:requestFrom(best,currentWidth,currentGain),
      margin:marginOf(best,lo,hi)};
  }
  const inBand=sortedByMargin(candidates.filter(c=>c.predictedFraction>=lo&&c.predictedFraction<=hi),lo,hi);
  if(inBand.length){
    return {name:target.name,target,measured,status:'needs-new-trial',
      currentSetting:{integration_us:currentWidth,gain_q8:currentGain},
      nextRequest:requestFrom(inBand[0],currentWidth,currentGain),margin:marginOf(inBand[0],lo,hi)};
  }
  const lowest=minBy(candidates,c=>c.product),highest=maxBy(candidates,c=>c.product);
  const reason=lastFraction>hi
    ?(lowest.predictedFraction>hi?'即使最小可用曝光仍高于亮度带上限':'最近的可用档仍高于亮度带')
    :(highest.predictedFraction<lo?'即使最大可用曝光仍低于亮度带下限':'最近的可用档仍低于亮度带');
  return {name:target.name,target,measured,status:'adjacent-steps-failed',
    currentSetting:{integration_us:currentWidth,gain_q8:currentGain},
    currentFraction:lastFraction,band:[lo,hi],reason,
    adjacent:{low:lowest,high:highest},
    tried:sortedByMargin(candidates.filter(c=>isAdjacent(c,currentWidth,currentGain)),lo,hi).map(c=>({
      integration_us:c.integration_us,gain_q8:c.gain_q8,predictedFraction:c.predictedFraction,
      result:c.predictedFraction<lo?'低于下限':c.predictedFraction>hi?'高于上限':'在带内'}))};
}

function requestFrom(candidate,currentWidth,currentGain){
  const changed=candidate.integration_us!==currentWidth||candidate.gain_q8!==currentGain;
  return {op:'arm',setting:`${candidate.integration_us}-${candidate.gain_q8}`,
    integration_us:candidate.integration_us,gain_q8:candidate.gain_q8,
    predictedFraction:candidate.predictedFraction,changesLatch:changed};
}
function marginOf(candidate,lo,hi){return Math.min(candidate.predictedFraction-lo,hi-candidate.predictedFraction);}
function sortedByMargin(list,lo,hi){return [...list].sort((a,b)=>marginOf(b,lo,hi)-marginOf(a,lo,hi));}
function bestInBand(list,lo,hi){const inside=sortedByMargin(list.filter(c=>c.predictedFraction>=lo&&c.predictedFraction<=hi),lo,hi);return inside[0]??null;}
function isAdjacent(c,width,gain){
  if(c.integration_us===width)return Math.abs(ALLOWED_GAINS.indexOf(c.gain_q8)-ALLOWED_GAINS.indexOf(gain))===1;
  if(c.gain_q8===gain)return Math.abs(ALLOWED_INTEGRATIONS.indexOf(c.integration_us)-ALLOWED_INTEGRATIONS.indexOf(width))===1;
  return false;
}
function minBy(list,f){return list.reduce((x,y)=>f(y)<f(x)?y:x);}
function maxBy(list,f){return list.reduce((x,y)=>f(y)>f(x)?y:x);}

function scheduleWithinLight({bench,pending,currentCommonUs,deadlineCommonUs,lightSegments,rowUs,settleUs,armLeadUs}){
  const need=pending.filter(p=>p.nextRequest);
  if(!need.length)return {blocked:false,windows:[],reason:'没有下一步需要排期'};
  const unique=[];
  for(const p of need)if(!unique.some(r=>r.integration_us===p.nextRequest.integration_us&&r.gain_q8===p.nextRequest.gain_q8))unique.push(p.nextRequest);
  // Duration each shot needs: its own integration plus one frame readout.
  const readout=settleUs??HEIGHT*rowUs;
  const durations=unique.map(r=>({...r,shotUs:r.integration_us+readout}));
  const longest=Math.max(...durations.map(r=>r.shotUs));
  const startAt=currentCommonUs+armLeadUs;
  const segments=(lightSegments??[]).filter(s=>bench===undefined||s.bench===bench);
  const windows=segments.map(seg=>({from_common_us:seg.from_common_us,until_common_us:seg.until_us??seg.until_common_us,
    mode:seg.lux?.[0]===seg.lux?.[1]?String(seg.lux[0]):`${seg.lux?.[0]}-${seg.lux?.[1]}`,lux:seg.lux}))
    .filter(w=>w.until_common_us-w.from_common_us>=longest)
    .filter(w=>w.from_common_us>=startAt||w.until_common_us>=startAt);
  const deadlineOk=deadlineCommonUs===null||deadlineCommonUs===undefined
    ?w=>true:w=>w.from_common_us<=deadlineCommonUs&&(w.from_common_us+longest)<=deadlineCommonUs;
  const viable=windows.filter(deadlineOk);
  if(!viable.length){
    const windowsExist=windows.length>0;
    const reason=!segments.length?'现场灯记录中没有可覆盖下一次积分的时段'
      :!windowsExist?'没有足够长的单一实际灯时段容纳下一次积分与读回'
      :'时间不够：截止前无法完成下一次积分、装载与读回';
    return {blocked:true,reason,requested:durations,earliestStartCommon_us:startAt,
      needed_us:longest,deadlineCommonUs};
  }
  const window=viable[0];
  const plannedStart=Math.max(startAt,window.from_common_us);
  return {blocked:false,requested:durations,window,plannedStartCommon_us:plannedStart,
    plannedEndCommon_us:plannedStart+longest,slack_us:window.until_common_us-(plannedStart+longest),
    note:'下一次照测按实际灯时段与剩余时间排定；只在达到时标的新帧触发才装载'};
}
