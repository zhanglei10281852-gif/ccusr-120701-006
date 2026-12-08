import {HEIGHT} from './raw.mjs';

// A rolling frame's real integration interval is per row, not "the trigger".
// Row 0 starts at trigger_us; every row starts row_us later and integrates for
// integration_us. This is a local camera clock unless a common offset is given.
export function effectiveInterval(header,commonOffset=0){
  const origin=header.trigger_us+commonOffset;
  const lastRowStart=origin+(HEIGHT-1)*header.row_us;
  return {
    firstRowStartCommon_us:origin,
    lastRowStartCommon_us:lastRowStart,
    endCommon_us:lastRowStart+header.integration_us,
    perRowStartCommon_us:Array.from({length:HEIGHT},(_,row)=>origin+row*header.row_us),
    integration_us:header.integration_us,row_us:header.row_us,commonOffset,
    note:'每行自己在 row_us 后开始积分；整帧触发时标只是第一行起点',
  };
}

// What the independent light actually recorded during this integration. Light is
// never inferred from the camera request. A gap makes the intensity uncertain;
// a mode change inside one integration makes it a two-band uncertainty and it
// must not be collapsed into one definite grey value.
export function lightCoverage(segments,interval,{bench}={}){
  const start=interval.firstRowStartCommon_us,end=interval.endCommon_us;
  const relevant=(segments??[]).filter(s=>bench===undefined||s.bench===bench);
  const pieces=[];
  let covered=0;
  for(const seg of relevant){
    const from=Math.max(start,seg.from_common_us),until=Math.min(end,seg.until_common_us??seg.until_us);
    if(until<=from)continue;
    const lux=[seg.lux?.[0]??null,seg.lux?.[1]??null];
    covered+=until-from;
    pieces.push({from_common_us:from,until_common_us:until,duration_us:until-from,lux,
      reference:seg.reference??null,bench:seg.bench??null});
  }
  const total=end-start;
  const modeChanged=pieces.length>1&&pieces.some(p=>
    String(p.lux[0])!==String(pieces[0].lux[0])||String(p.lux[1])!==String(pieces[0].lux[1]));
  const modes=[...new Set(pieces.map(p=>p.lux[0]===p.lux[1]?String(p.lux[0]):`${p.lux[0]}-${p.lux[1]}`))];
  const fullyCovered=total>0&&covered>=total;
  return {bench,startCommon_us:start,endCommon_us:end,covered_us:Math.min(covered,total),total_us:total,
    coverageFraction:total>0?Math.min(1,covered/total):0,modes,pieces,modeChanged,
    definiteIntensity:fullyCovered&&!modeChanged,
    uncertainty:fullyCovered
      ?(modeChanged?'积分跨越灯档切换：只能交付可观察范围与不确定区，不得由颜色反推强度':'')
      :`积分有 ${Math.max(0,total-covered)} 微秒没有实际灯记录，亮度不可定`};
}

// Observable rows are those the board actually returned; a dark tail is not proof
// that a row is black.
export function observableRows(rowsPresent,total=HEIGHT){
  const present=Array.from({length:total},(_,i)=>rowsPresent?.[i]??false);
  return {count:present.filter(Boolean).length,rows:present.map((yes,i)=>({row:i,present:yes}))};
}

// Every row integrates independently. A light-mode change can land between rows
// even though the whole trigger happened while "the lamp was on". Rows whose
// integration crosses a mode change or a gap are uncertain; other rows stay usable.
export function perRowLightCoverage(segments,interval,{bench}={}){
  const rows=[];
  for(let row=0;row<HEIGHT;row++){
    const start=interval.firstRowStartCommon_us+row*interval.row_us;
    const end=start+interval.integration_us;
    const segment={...interval,firstRowStartCommon_us:start,lastRowStartCommon_us:start,endCommon_us:end};
    rows.push({row,startCommon_us:start,endCommon_us:end,...lightCoverage(segments,segment,{bench})});
  }
  const usable=rows.filter(r=>r.definiteIntensity);
  const uncertain=rows.filter(r=>!r.definiteIntensity);
  return {
    rows,usableRows:usable.map(r=>r.row),uncertainRows:uncertain.map(r=>({row:r.row,reason:r.uncertainty})),
    allRowsUsable:rows.every(r=>r.definiteIntensity),
    modeChangeRows:rows.filter(r=>r.modeChanged).map(r=>r.row),
    gapRows:rows.filter(r=>r.coverageFraction<1).map(r=>r.row),
    bands:[...new Set(rows.flatMap(r=>r.modes))],
    note:'逐行判断真实积分区间；跨灯档的行只保留可观察范围与不确定区',
  };
}

