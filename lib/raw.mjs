import {crc32} from 'node:zlib';

export const HEADER_BYTES=26;
export const MAGIC=0x734d;
export const WIDTH=16;
export const HEIGHT=12;
export const ORIENTATION={0:'normal',1:'mirror'};
export const MODE={1:'dark',2:'flat',3:'scene'};

export function nativeMax(bits){return (1<<bits)-1;}

export function readHeader(buffer){
  if(buffer.length<HEADER_BYTES)throw new Error(`原生片头不足 26 字节（实得 ${buffer.length}）`);
  const header={
    magic:buffer.readUInt16LE(0),boot:buffer.readUInt16LE(2),epoch:buffer.readUInt16LE(4),
    frame:buffer.readUInt16LE(6),slot:buffer.readUInt16LE(8),trigger_us:buffer.readUInt32LE(10),
    first_row:buffer.readUInt16LE(14),n_rows:buffer.readUInt16LE(16),
    integration_us:buffer.readUInt16LE(18),row_us:buffer.readUInt16LE(20),
    bits:buffer[22],stride:buffer[23],orientation:buffer[24],mode:buffer[25],
  };
  header.orientationName=ORIENTATION[header.orientation]??`未知(${header.orientation})`;
  header.modeName=MODE[header.mode]??`未知(${header.mode})`;
  return header;
}

function decodeRow(row,bits){
  if(bits===10){
    const values=[];
    for(let group=0;group<4;group++){
      const at=group*5,low=row[at+4];
      for(let j=0;j<4;j++)values.push((row[at+j]<<2)|((low>>(2*j))&3));
    }
    return values;
  }
  if(bits===12){
    const values=[];
    for(let group=0;group<8;group++){
      const at=group*3;
      values.push((row[at]<<4)|(row[at+2]&15));
      values.push((row[at+1]<<4)|((row[at+2]>>4)&15));
    }
    return values;
  }
  throw new Error(`未知 RAW 位宽 ${bits}`);
}

function encodeRow(values,bits){
  if(bits===10){
    const row=Buffer.alloc(20);
    for(let group=0;group<4;group++){
      const at=group*5;let low=0;
      for(let j=0;j<4;j++){const v=values[group*4+j]&1023;row[at+j]=v>>2;low|=(v&3)<<(2*j);}
      row[at+4]=low;
    }
    return row;
  }
  if(bits===12){
    const row=Buffer.alloc(24);
    for(let group=0;group<8;group++){
      const at=group*3,a=values[group*2]&4095,b=values[group*2+1]&4095;
      row[at]=a>>4;row[at+1]=b>>4;row[at+2]=(a&15)|((b&15)<<4);
    }
    return row;
  }
  throw new Error(`未知 RAW 位宽 ${bits}`);
}

// Parse one self-contained row packet as the board actually returned it.
// The header identity is kept separate from pixel values: a caller must never
// merge rows from different boot/epoch generations just because frame names match.
export function parsePacket(input){
  const bytes=Buffer.isBuffer(input)?input:Buffer.from(input,'base64');
  let header;
  try{header=readHeader(bytes);}catch(error){return {ok:false,error:error.message,bytes};}
  const reasons=[];
  if(header.magic!==MAGIC)reasons.push(`片头标识 0x${header.magic.toString(16)} 不是 0x734d`);
  if(![10,12].includes(header.bits))reasons.push(`位宽 ${header.bits} 不是 10/12`);
  const expectedStride=header.bits===10?20:24;
  if(header.stride!==expectedStride)reasons.push(`行跨距 ${header.stride} 与 RAW${header.bits} 不符`);
  if(header.orientation!==0&&header.orientation!==1)reasons.push(`排向 ${header.orientation} 未登记`);
  if(![1,2,3].includes(header.mode))reasons.push(`模式 ${header.mode} 未登记`);
  if(header.first_row+header.n_rows>HEIGHT)reasons.push('行片越过 12 行底边');
  if(header.n_rows===0)reasons.push('空行片');
  const expected=HEADER_BYTES+header.n_rows*header.stride+4;
  if(bytes.length!==expected)reasons.push(`行片长度 ${bytes.length}，按片头应为 ${expected}`);
  let crcOk=false;
  if(bytes.length>=4){crcOk=crc32(bytes.subarray(0,bytes.length-4))===bytes.readUInt32LE(bytes.length-4);}
  if(!crcOk)reasons.push('CRC32 与行片内容不符');
  if(!crcOk||reasons.length)return {ok:false,error:reasons.join('；'),reasons,header,bytes};

  const storedRows=[];const logicalRows=[];const saturatedRows=[];
  const max=nativeMax(header.bits);
  for(let r=0;r<header.n_rows;r++){
    const at=HEADER_BYTES+r*header.stride;
    const stored=decodeRow(bytes.subarray(at,at+header.stride),header.bits);
    const logical=header.orientation===1?[...stored].reverse():[...stored];
    storedRows.push(stored);logicalRows.push(logical);
    saturatedRows.push(stored.map(v=>v>=max));
  }
  return {
    ok:true,bytes,header,storedRows,logicalRows,saturatedRows,
    rows:{first:header.first_row,count:header.n_rows},
    width:WIDTH,nativeMax:max,
  };
}

// Build a packet with the same on-wire format as sensor.mjs. Used for playback
// and for explicitly crafted trial images; never for pretending a display frame
// is an original RAW measurement.
export function encodePacket({
  boot,epoch,frame,slot,trigger_us,first_row=0,rows,bits=10,
  orientation=0,integration_us=400,row_us=120,mode=3,
}){
  if(rows.length===0||first_row+rows.length>HEIGHT)throw new Error('编码行数越界');
  const stride=bits===10?20:24;
  const header=Buffer.alloc(HEADER_BYTES);
  header.writeUInt16LE(MAGIC);header.writeUInt16LE(boot,2);header.writeUInt16LE(epoch,4);
  header.writeUInt16LE(frame,6);header.writeUInt16LE(slot,8);header.writeUInt32LE(trigger_us,10);
  header.writeUInt16LE(first_row,14);header.writeUInt16LE(rows.length,16);
  header.writeUInt16LE(integration_us,18);header.writeUInt16LE(row_us,20);
  header[22]=bits;header[23]=stride;header[24]=orientation;header[25]=mode;
  const payload=Buffer.concat([header,...rows.map(r=>encodeRow(r,bits))]);
  const tail=Buffer.alloc(4);tail.writeUInt32LE(crc32(payload));
  return Buffer.concat([payload,tail]);
}

// Split a concatenation of packets (a vault card holds exactly such a stream).
export function splitPackets(bytes){
  const out=[];let at=0;
  while(at<bytes.length){
    if(at+HEADER_BYTES>bytes.length)return {ok:false,error:'尾部有残片',packets:out};
    const header=readHeader(bytes.subarray(at));
    if(header.magic!==MAGIC)return {ok:false,error:'残片没有原生片头',packets:out};
    const length=HEADER_BYTES+header.n_rows*header.stride+4;
    if(at+length>bytes.length)return {ok:false,error:'行片长度越界',packets:out};
    out.push(parsePacket(bytes.subarray(at,at+length)));at+=length;
  }
  return {ok:out.every(p=>p.ok),packets:out};
}
