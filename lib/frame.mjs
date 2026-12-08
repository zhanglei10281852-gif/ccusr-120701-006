import {HEIGHT,WIDTH,parsePacket} from './raw.mjs';

const IDENTITY_FIELDS=[
  ['boot','启动号'],['epoch','装配代次'],['frame','帧号'],['slot','槽号'],
  ['trigger_us','触发时标'],['bits','位宽'],['stride','行跨距'],
  ['orientation','排向'],['mode','模式'],['integration_us','积分'],['row_us','行时钟'],
];

// Merge row pieces into one frame only when they provably come from the same
// hardware generation. A frame number that repeats across a restart is not an
// identity: boot/epoch differences are reported as a late old-generation piece
// and the merge is refused outright.
export function assembleParts(inputs,{height=HEIGHT,width=WIDTH}={}){
  const parts=inputs.map(item=>{
    if(item?.ok!==undefined&&item.header&&item.storedRows)return item;
    if(Buffer.isBuffer(item)||typeof item==='string')return parsePacket(item);
    return item;
  });
  if(!parts.length)return {ok:false,error:'没有行片',complete:false,parts};
  const bad=parts.find(part=>!part.ok);
  if(bad)return {ok:false,error:`行片不可用：${bad.error}`,complete:false,parts};

  const base=parts[0].header;
  const mismatch=[];
  for(const part of parts.slice(1)){
    for(const [field,label] of IDENTITY_FIELDS){
      if(part.header[field]!==base[field])mismatch.push(`${label}(${field}) ${base[field]}≠${part.header[field]}`);
    }
  }
  if(mismatch.length){
    const generationChanged=parts.some(part=>part.header.boot!==base.boot||part.header.epoch!==base.epoch);
    return {
      ok:false,complete:false,parts,
      lateOldVersion:generationChanged,
      reason:generationChanged?'跨重启/换代的旧行片混入，拒绝拼成完整原件':'行片身份不一致，拒绝拼接',
      mismatch,
      headers:parts.map(part=>part.header),
    };
  }

  const slots=Array.from({length:height},()=>null);
  const storedRows=Array.from({length:height},()=>null);
  const logicalRows=Array.from({length:height},()=>null);
  const saturatedRows=Array.from({length:height},()=>null);
  const conflicts=[];
  for(const part of parts){
    for(let r=0;r<part.header.n_rows;r++){
      const row=part.header.first_row+r;
      if(row<0||row>=height){conflicts.push(`行 ${row} 越界`);continue;}
      if(slots[row]!==null){conflicts.push(`行 ${row} 被两片同时声明`);continue;}
      slots[row]=part;
      storedRows[row]=part.storedRows[r];
      logicalRows[row]=part.logicalRows[r];
      saturatedRows[row]=part.saturatedRows[r];
    }
  }
  const missingRows=[];
  for(let r=0;r<height;r++)if(slots[r]===null)missingRows.push(r);
  const complete=missingRows.length===0&&conflicts.length===0;
  return {
    ok:true,complete,conflicts,missingRows,
    header:base,headers:parts.map(part=>part.header),
    rows:{stored:storedRows,logical:logicalRows,saturated:saturatedRows,present:slots.map(Boolean)},
    width,height,nativeMax:parts[0].nativeMax,
    rowCount:height-missingRows.length,
    bytes:Buffer.concat(parts.map(part=>part.bytes)),
    parts,
  };
}

// Coverage is stated in rows, not "the frame was read".
export function coverageOf(assembled){
  const present=assembled?.rows?.present?.map(Boolean)??[];
  const firsts=[];let current=null;
  present.forEach((yes,row)=>{
    if(yes){if(current===null)current={first:row,count:0};current.count++;}
    else if(current){firsts.push(current);current=null;}
  });
  if(current)firsts.push(current);
  return {segments:firsts,missingRows:assembled?.missingRows??[],complete:!!assembled?.complete};
}

export function frameIdentity(header){
  return {
    boot:header.boot,epoch:header.epoch,frame:header.frame,slot:header.slot,
    trigger_us:header.trigger_us,mode:header.mode,integration_us:header.integration_us,
  };
}
