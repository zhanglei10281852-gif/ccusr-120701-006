import {HEIGHT,WIDTH,splitPackets,nativeMax} from './raw.mjs';
import {assembleParts} from './frame.mjs';

// Load the known calibration-card fixtures plus the raw reference packets
// actually returned by the board (or replayed from disk).
export function loadCard(raw){
  return {
    left:raw.left,right:raw.right,constraints:raw.constraints,
  };
}

export function cardFor(cards,bench){return cards?.[bench]??null;}

// The card is valid only for the exact physical assembly it describes: same
// board generation, same mount, and a temperature inside the calibrated band.
// A partially failed card is reported with reasons; it is never "mostly valid".
export function validateCard({card,status,assembly={},packets={},constraints={}}){
  const reasons=[];
  if(!card)return {valid:false,reasons:['没有该台的校准片']};
  if(status?.boot!==undefined&&card.boot!==status.boot)reasons.push(`校准片启动 ${card.boot} 与现场 ${status.boot} 不符`);
  if(status?.epoch!==undefined&&card.epoch!==status.epoch)reasons.push(`校准片代次 ${card.epoch} 与现场 ${status.epoch} 不符`);
  if(assembly.mount!==undefined&&card.mount!==assembly.mount)reasons.push(`校准片装夹 ${card.mount} 与现场 ${assembly.mount} 不符`);
  else if(status?.mount!==undefined&&card.mount!==status.mount)reasons.push(`校准片装夹 ${card.mount} 与现场 ${status.mount} 不符`);
  const temp=assembly.temperature_c??status?.temperature_c;
  if(!Array.isArray(temp)||temp.length!==2||!temp.every(Number.isFinite))reasons.push('温度有效带未知，不能校正');
  else if(!(temp[0]>=card.temp_c[0]&&temp[1]<=card.temp_c[1]))reasons.push(`温度带 [${temp[0]},${temp[1]}] 不在校准有效带 [${card.temp_c[0]},${card.temp_c[1]}] 内`);
  if(constraints.integration_us!==undefined&&status?.integration_us!==undefined&&status.integration_us!==constraints.integration_us)
    reasons.push(`现场积分 ${status.integration_us} 与校准约束 ${constraints.integration_us} 不同`);
  for(const [kind,expected] of [['dark',1],['flat',2]]){
    const packet=packets[kind];
    if(!packet)continue;
    if(!packet.ok)reasons.push(`${kind==='dark'?'暗场':'平场'}参考不可读：${packet.error}`);
    else{
      if(packet.header.mode!==expected)reasons.push(`${kind==='dark'?'暗场':'平场'}参考模式不符`);
      const assembled=assembleParts([packet]);
      if(!assembled.complete)reasons.push(`${kind==='dark'?'暗场':'平场'}参考行片不完整`);
      if(packet.header.boot!==card.boot||packet.header.epoch!==card.epoch)reasons.push(`${kind==='dark'?'暗场':'平场'}参考来自别的代次`);
    }
  }
  return {valid:reasons.length===0,reasons,card};
}

// Decode all packets in one calibration fixture (e.g. a full 12-row dark frame).
export function fixturePackets(bytes){
  return splitPackets(bytes);
}

// The dark/flat reference of the *current* assembly: only frames whose boot,
// epoch and mount match the live board may correct anything.
export function sameAssembly({packet,boot,epoch,mount=undefined}){
  if(!packet?.ok)return false;
  if(packet.header.boot!==boot||packet.header.epoch!==epoch)return false;
  return true;
}

// Effective per-pixel black level and response denominator from this assembly's
// own dark and flat frames, with fragmented rows honestly unavailable.
export function correctionFrom({dark,flat,maskPoints=[],denominatorMin=120}){
  const reasons=[];
  if(!dark?.complete)reasons.push('暗场行片不完整');
  if(!flat?.complete)reasons.push('平场行片不完整');
  if(!dark||!flat)return {available:false,reasons:reasons.length?reasons:['缺暗场或平场参考'],blackRange:null};
  const nativeMaxValue=nativeMax(dark.header.bits);
  const badPoints=new Set((maskPoints??[]).map(([r,c])=>`${r},${c}`));
  const darkMap=[],denominatorMap=[];
  for(let row=0;row<HEIGHT;row++){
    darkMap.push([]);denominatorMap.push([]);
    for(let col=0;col<WIDTH;col++){
      const darkValue=dark.rows.logical[row][col];
      const flatValue=flat.rows.logical[row][col];
      const denominator=flatValue-darkValue;
      if(denominator<denominatorMin)badPoints.add(`${row},${col}`);
      darkMap[row].push(darkValue);
      denominatorMap[row].push(denominator);
    }
  }
  return {
    available:true,boot:dark.header.boot,epoch:dark.header.epoch,nativeMax:nativeMaxValue,
    darkRows:darkMap,rowDenominator:denominatorMap,badPoints,denominatorMin,reasons:[],
  };
}

// Grey map in *native fraction* terms. Saturated pixels stay flagged; a display
// may darken them, but darkening is not recovery.
export function greyMap(frame,correction){
  const fullScale=frame?.nativeMax??nativeMax(frame?.header?.bits??10);
  const cells=[];
  for(let row=0;row<HEIGHT;row++){
    const line=[];
    for(let col=0;col<WIDTH;col++){
      if(!frame.rows.present[row]){line.push({row,col,state:'missing',nativeFraction:null});continue;}
      const raw=frame.rows.logical[row][col];
      const nativeFraction=raw/fullScale;
      if(frame.rows.saturated[row][col]){line.push({row,col,state:'saturated',raw,nativeFraction,
        reason:'原生满量程，缩暗后不可当可恢复像素'});continue;}
      if(!correction?.available){line.push({row,col,state:'uncorrected',raw,nativeFraction});continue;}
      const key=`${row},${col}`;
      if(correction.badPoints.has(key)||!correction.rowDenominator[row][col]){line.push({row,col,state:'bad-pixel',raw,nativeFraction});continue;}
      line.push({row,col,state:'ok',raw,nativeFraction,
        corrected:(raw-correction.darkRows[row][col])/correction.rowDenominator[row][col]});
    }
    cells.push(line);
  }
  return {cells,fullScale,correctionApplied:!!correction?.available};
}

export function median(values){
  const sorted=[...values].sort((a,b)=>a-b);
  if(!sorted.length)return 0;
  const mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
}

export function quantile(values,q){
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  const pos=(sorted.length-1)*q,lo=Math.floor(pos),hi=Math.ceil(pos);
  return sorted[lo]+(sorted[hi]-sorted[lo])*(pos-lo);
}

export function rowRange(polygon,height=HEIGHT){
  const ys=polygon.map(p=>p[1]);
  const out=[];for(let r=Math.max(0,Math.floor(Math.min(...ys)));r<=Math.min(height-1,Math.ceil(Math.max(...ys)));r++)out.push(r);
  return out;
}

export function colRange(polygon,width=WIDTH){
  const xs=polygon.map(p=>p[0]);
  const out=[];for(let c=Math.max(0,Math.floor(Math.min(...xs)));c<=Math.min(width-1,Math.ceil(Math.max(...xs)));c++)out.push(c);
  return out;
}

// Evaluate a teacher polygon using native fractions. Excluded pixels keep their
// reason and are never quietly folded into the quantile.
export function measurePolygon(frame,correction,polygon,{map=null,quantile:q=0.5}={}){
  const rows=rowRange(polygon),cols=colRange(polygon);
  const pixels=[],excluded=[];
  for(const row of rows)for(const col of cols){
    if(!frame.rows.present[row]){excluded.push({row,col,reason:'该行未实际产生'});continue;}
    const raw=frame.rows.logical[row][col];
    if(frame.rows.saturated[row][col]){excluded.push({row,col,reason:'原生饱和，不可恢复',raw});continue;}
    if(correction?.available){
      const denom=correction.rowDenominator[row][col];
      if(correction.badPoints.has(`${row},${col}`)||!denom){excluded.push({row,col,reason:'校准失效像素',raw});continue;}
    }
    pixels.push({row,col,raw,nativeFraction:raw/frame.nativeMax});
  }
  return {map,quantile:q,polygon,rows,cols,usableCount:pixels.length,excluded,
    pixels, fraction:quantile(pixels.map(p=>p.nativeFraction),q), usable:pixels.length>0};
}
