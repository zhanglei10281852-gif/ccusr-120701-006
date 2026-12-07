import {createServer} from 'node:http';
import {readFileSync,appendFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const [port='0',disk,display]=process.argv.slice(2);if(!disk||!display)throw Error('需光学读头日志和独立屏体盘');
const srv=createServer(async(req,res)=>{
  try{
    if(req.url!=='/actual'||req.method!=='GET')throw Error('只读实际画面');
    const {unit,visible,boot}=JSON.parse(readFileSync(display,'utf8'));
    if(!visible){res.statusCode=409;res.end('{}');return;}
    const bytes=Buffer.from(visible.bytes,'base64');const record={unit,boot,frame:visible.frame,card:visible.card,map:visible.map,blank:visible.actual_blank,physical_sha256:createHash('sha256').update(bytes).digest('hex'),pixels:visible.bytes};
    appendFileSync(disk,JSON.stringify(record)+'\n');res.setHeader('content-type','application/json');res.end(JSON.stringify(record));
  }catch{res.statusCode=422;res.end('{}');}
});srv.listen(Number(port),'127.0.0.1',()=>console.log(srv.address().port));
