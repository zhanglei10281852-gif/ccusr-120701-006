import {WIDTH,HEIGHT} from './raw.mjs';

// Fit a projective (homography) map from the accepting desk's image/map plane to
// the measured device plane. The four bounded landmarks are used exactly: a
// stretch/skew appears in the off-diagonal terms, and a reverse installation
// appears as a negative signed area of the mapped quad.
export function fitHomography(points){
  if(points.length<4)throw new Error('至少需要四点才能定出透视拉伸');
  const A=[];const b=[];
  for(const {source:[x,y],target:[X,Y]} of points){
    A.push([x,y,1,0,0,0,-X*x,-X*y]);b.push(X);
    A.push([0,0,0,x,y,1,-Y*x,-Y*y]);b.push(Y);
  }
  const h=solve8(A,b);
  return {h:[...h,1],sourcePoints:points};
}

export function applyHomography(model,point){
  const [x,y]=point;const h=model.h;
  const denominator=h[6]*x+h[7]*y+h[8];
  if(Math.abs(denominator)<1e-9)throw new Error('投影分母退化');
  return [(h[0]*x+h[1]*y+h[2])/denominator,(h[3]*x+h[4]*y+h[5])/denominator];
}

export function signedArea(polygon){
  let area=0;
  for(let i=0;i<polygon.length;i++){
    const [x1,y1]=polygon[i],[x2,y2]=polygon[(i+1)%polygon.length];
    area+=x1*y2-x2*y1;
  }
  return area/2;
}

// Map the accepting desk region onto logs of the device. The stored column is the
// logical column reversed only when the read-back packet actually says mirror.
export function registerRegion({polygon,originPoints,measuredPoints,orientation='normal',
  landmarkErrorPx=0.25,expectedWidth=WIDTH,consistencyPoints=null}){
  if(!originPoints?.length||!measuredPoints?.length)throw new Error('缺少实际落点的有界地标');
  if(originPoints.length!==measuredPoints.length)throw new Error('地标点数不一致');
  const points=originPoints.map((source,i)=>({source:[source[0],source[1]],
    target:[measuredPoints[i][0],measuredPoints[i][1]]}));
  const model=fitHomography(points);
  const mappedLandmarks=points.map(p=>applyHomography(model,p.source));
  const residuals=points.map((p,i)=>{const got=mappedLandmarks[i];return {landmark:p.target,
    dx:got[0]-p.target[0],dy:got[1]-p.target[1],error:Math.hypot(got[0]-p.target[0],got[1]-p.target[1])};});
  const maxLandmarkError=Math.max(...residuals.map(r=>r.error));
  const issues=[];
  if(maxLandmarkError>landmarkErrorPx)issues.push(`地标残差 ${maxLandmarkError.toFixed(3)} 超过容许 ${landmarkErrorPx}`);
  if(consistencyPoints){
    const extra=consistencyPoints.map((source,i)=>({source:[source[0],source[1]],target:[source[2],source[3]]}));
    const extraResiduals=extra.map(p=>{
      const got=applyHomography(model,p.source);
      return {landmark:p.target,error:Math.hypot(got[0]-p.target[0],got[1]-p.target[1])};
    });
    const maxExtra=Math.max(...extraResiduals.map(r=>r.error));
    if(maxExtra>landmarkErrorPx)issues.push(`补充地标残差 ${maxExtra.toFixed(3)} 超过容许 ${landmarkErrorPx}`);
  }
  const corners=polygon.map(p=>applyHomography(model,p));
  const reverseInstallation=signedArea(corners)<0;
  const sourceArea=signedArea(polygon);
  const areaScale=sourceArea?Math.abs(signedArea(corners)/sourceArea):1;
  if(expectedWidth!==WIDTH)issues.push(`期望显示宽 ${expectedWidth} 与设备 ${WIDTH} 不符`);
  const deviceCorners=corners.map(([x,y])=>{
    const row=Math.round(y),logicalCol=Math.round(x);
    if(row<0||row>=HEIGHT||logicalCol<0||logicalCol>=WIDTH){
      issues.push(`落点 (${x.toFixed(2)},${y.toFixed(2)}) 越界`);return null;
    }
    const storedCol=orientation==='mirror'?WIDTH-1-logicalCol:logicalCol;
    return {row,logicalCol,storedCol};
  });
  const clamped=clampRange(corners);
  return {
    model,residuals,maxLandmarkError,reverseInstallation,areaScale,
    orientation,imageCorners:corners,deviceCorners,deviceRows:clamped.rows,deviceCols:clamped.cols,
    issues,acceptable:issues.length===0,
    note:'受理端区域以有界地标做透视映射，反向装配与拉伸分开记录；方向依实读行片排向而非预览颜色',
  };
}

// Follow-up row requests come only from the mapped region, merged into contiguous
// segments. A refused registration yields no row request at all.
export function requestRows(registration,{segments=null}={}){
  if(!registration.acceptable)throw new Error(`映射未受理：${registration.issues.join('；')}`);
  if(segments)return mergeRanges(segments.map(([first,last],i)=>({first,last,index:i}))).map(({first,last})=>({first,last}));
  return mergeRanges(registration.deviceRows.map(row=>({first:row,last:row})));
}
function mergeRanges(ranges){
  const sorted=[...ranges].sort((a,b)=>a.first-b.first);const merged=[];
  for(const item of sorted){
    const last=merged.at(-1);
    if(last&&item.first<=last.last+1)last.last=Math.max(last.last,item.last);
    else merged.push({first:item.first,last:item.last});
  }
  return merged;
}
function clampRange(corners){
  const rows=[],cols=[];
  for(let r=Math.max(0,Math.floor(Math.min(...corners.map(p=>p[1]))));r<=Math.min(HEIGHT-1,Math.ceil(Math.max(...corners.map(p=>p[1]))));r++)rows.push(r);
  for(let c=Math.max(0,Math.floor(Math.min(...corners.map(p=>p[0]))));c<=Math.min(WIDTH-1,Math.ceil(Math.max(...corners.map(p=>p[0]))));c++)cols.push(c);
  return {rows,cols};
}

function solve8(A,b){
  const n=8;const M=A.map((row,i)=>[...row,b[i]]);
  for(let col=0;col<n;col++){
    let pivot=col;
    for(let row=col+1;row<n;row++)if(Math.abs(M[row][col])>Math.abs(M[pivot][col]))pivot=row;
    if(Math.abs(M[pivot][col])<1e-12)throw new Error('地标分布退化，无法定出透视拉伸');
    [M[col],M[pivot]]=[M[pivot],M[col]];
    const scale=M[col][col];
    for(let k=col;k<=n;k++)M[col][k]/=scale;
    for(let row=0;row<n;row++){
      if(row===col)continue;
      const factor=M[row][col];
      for(let k=col;k<=n;k++)M[row][k]-=factor*M[col][k];
    }
  }
  return M.map(row=>row[n]);
}

// Backwards-compatible affine helpers still used for simple one-scale checks.
export function fitAffine(points){
  if(points.length<3)throw new Error('至少需要三点才能拟合有界地标');
  const rows=points.map(p=>[p.source[0],p.source[1],1]);
  const coefX=solve3(rows,points.map(p=>p.target[0]));
  const coefY=solve3(rows,points.map(p=>p.target[1]));
  return {a:coefX[0],b:coefX[1],c:coefX[2],d:coefY[0],e:coefY[1],f:coefY[2],
    determinant:coefX[0]*coefY[1]-coefX[1]*coefY[0]};
}
export function applyAffine(t,point){return [t.a*point[0]+t.b*point[1]+t.c,t.d*point[0]+t.e*point[1]+t.f];}
function solve3(matrix,values){
  const n=3;const A=Array.from({length:n},()=>Array(n).fill(0));const b=Array(n).fill(0);
  for(let i=0;i<matrix.length;i++)for(let r=0;r<n;r++){
    b[r]+=matrix[i][r]*values[i];
    for(let c=0;c<n;c++)A[r][c]+=matrix[i][r]*matrix[i][c];
  }
  const aug=A.map((row,i)=>[...row,b[i]]);
  for(let col=0;col<n;col++){
    let pivot=col;for(let r=col+1;r<n;r++)if(Math.abs(aug[r][col])>Math.abs(aug[pivot][col]))pivot=r;
    if(Math.abs(aug[pivot][col])<1e-12)throw new Error('地标分布退化');
    [aug[col],aug[pivot]]=[aug[pivot],aug[col]];
    for(let r=0;r<n;r++){if(r===col)continue;const f=aug[r][col]/aug[col][col];for(let c=col;c<=n;c++)aug[r][c]-=f*aug[col][c];}
  }
  return [0,1,2].map(i=>aug[i][n]/aug[i][i]);
}
