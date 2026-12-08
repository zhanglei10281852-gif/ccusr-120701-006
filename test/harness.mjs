import {spawn} from 'node:child_process';
import {once} from 'node:events';

const CHILD_TIMEOUT_MS=8000;

export async function rpc(port,message,{timeoutMs=5000}={}){
  const {default:net}=await import('node:net');
  return new Promise((resolve,reject)=>{
    let settled=false;
    const socket=net.connect(Number(port),'127.0.0.1',()=>socket.end(JSON.stringify(message)+'\n'));
    let text='';
    socket.setEncoding('utf8');
    const timer=setTimeout(()=>{if(!settled){settled=true;socket.destroy();reject(new Error('本机设备响应超时'));}},timeoutMs);
    socket.on('data',chunk=>{text+=chunk;});
    socket.on('end',()=>{
      if(settled)return;settled=true;clearTimeout(timer);
      try{resolve(text?JSON.parse(text):{});}catch{reject(new Error(`本机设备返回不是 JSON: ${text}`));}
    });
    socket.on('error',error=>{if(!settled){settled=true;clearTimeout(timer);reject(error);}});
  });
}

export async function httpJson(port,path,{method='GET',body=null}={}){
  const response=await fetch(`http://127.0.0.1:${port}${path}`,{
    method,headers:{'content-type':'application/json'},
    body:body===null?undefined:JSON.stringify(body),
  });
  const text=await response.text();
  let parsed;try{parsed=JSON.parse(text);}catch{parsed={raw:text};}
  return {status:response.status,body:parsed};
}

export function startChild(file,args,{ready=true}={}){
  const child=spawn(process.execPath,[file,...args],{stdio:['ignore','pipe','pipe']});
  const handle={
    child,
    port:null,
    async ready(){
      let timer;
      const data=await Promise.race([
        once(child.stdout,'data').then(([chunk])=>chunk),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`${file} 启动超时`)),CHILD_TIMEOUT_MS);}),
      ]).finally(()=>clearTimeout(timer));
      handle.port=Number(data.toString().trim());
      if(!Number.isInteger(handle.port))throw new Error(`${file} 未报告端口：${data}`);
      return handle;
    },
    async stop(){
      if(child.exitCode!==null||child.signalCode!==null)return;
      const exited=once(child,'exit');child.kill();await exited;
    },
  };
  return ready?handle.ready():handle;
}
