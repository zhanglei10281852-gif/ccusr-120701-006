import {serve,readState,save} from './wire.mjs';
const [port='0',disk,localBench]=process.argv.slice(2);if(!disk||(localBench&&!['left','right'].includes(localBench)))throw Error('需光源独立盘');
let s=readState(disk,{boot:0,holder:localBench?{bench:localBench,at_us:0}:null,mode:'off',history:[],source:localBench??'reference'});if(s.source!==(localBench??'reference'))throw Error('光源盘身份不符');s.boot++;save(disk,s);
serve(port,x=>{
 if(x.op==='status')return s;if(x.boot!==s.boot||!Number.isInteger(x.at_us))return {error:'灯端旧世代'};
 if(x.op==='insert'&&!localBench&&s.holder===null&&['left','right'].includes(x.bench)&&x.witness==='detent')s.holder={bench:x.bench,at_us:x.at_us};
 else if(x.op==='pulse'&&s.holder?.bench===x.bench&&(localBench?['off','dim']:['off','dim','bright']).includes(x.mode)&&Number.isInteger(x.until_us)&&x.until_us>x.at_us&&typeof x.reference==='string'){
   if(s.history.some(y=>y.bench===x.bench&&y.until_us>x.at_us&&y.at_us<x.until_us))return {error:'灯时段重叠'};
   const observations={off:[0,3],dim:[195,205],bright:[490,510]};
   s.mode=x.mode;s.history.push({...x,lux:observations[x.mode]});
 }else if(x.op==='withdraw'&&!localBench&&s.holder?.bench===x.bench&&x.witness==='free') {s.holder=null;s.mode='off';}
 else return {error:'参考光源未就位'};
 save(disk,s);return s;
});
