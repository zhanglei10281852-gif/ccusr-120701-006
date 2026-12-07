import {createServer} from 'node:http';
import {readFileSync,appendFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const [name,port='0',disk]=process.argv.slice(2);if(!['drawer','screen'].includes(name)||!disk)throw Error('需当地收件台');
let rows=[];try{rows=readFileSync(disk,'utf8').split('\n').filter(Boolean).map(JSON.parse);}catch(e){if(e.code!=='ENOENT')throw e;}
const server=createServer(async(req,res)=>{
 let data={};try{
  if(req.url!=='/cards')res.statusCode=404;
  else if(req.method==='GET')data=rows;
  else if(req.method==='POST'){
    const parts=[];for await(const p of req)parts.push(p);const x=JSON.parse(Buffer.concat(parts));
    if(typeof x.card!=='string'||typeof x.frame!=='string'||typeof x.receipt!=='string'||typeof x.calibration!=='string'||!Array.isArray(x.scope)||!x.scope.length||!['preview','accept','return'].includes(x.kind)||x.site!==name)throw Error('本端来件字段无效');
    const old=rows.find(r=>r.receipt===x.receipt),previous=rows.filter(r=>r.card===x.card).at(-1);const digest=createHash('sha256').update(JSON.stringify(x)).digest('hex');
    if(old){data=old;if(old.digest!==digest)res.statusCode=409;}
    else if((x.kind==='return'&&previous?.kind!=='accept')||(x.kind==='accept'&&previous?.kind==='accept'))res.statusCode=409;
    else{data={...x,digest,site:name};rows.push(data);appendFileSync(disk,JSON.stringify(data)+'\n');}
  }else res.statusCode=405;
 }catch{res.statusCode=422;}
 res.setHeader('content-type','application/json');res.end(JSON.stringify(data));
});server.listen(Number(port),'127.0.0.1',()=>console.log(server.address().port));
