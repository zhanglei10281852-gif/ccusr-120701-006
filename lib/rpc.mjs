import {connect} from 'node:net';

// The local device simulators speak one UTF-8 JSON line in, one JSON line out.
// Every request is a fresh connection; this client keeps the device boot epoch.
export function rpc(port,message,{timeoutMs=5000}={}){
  return new Promise((resolve,reject)=>{
    let settled=false;
    const socket=connect(Number(port),'127.0.0.1',()=>socket.end(JSON.stringify(message)+'\n'));
    let text='';
    socket.setEncoding('utf8');
    const timer=setTimeout(()=>{if(!settled){settled=true;socket.destroy();reject(new Error('本机设备响应超时'));}},timeoutMs);
    socket.on('data',chunk=>{text+=chunk;});
    socket.on('end',()=>{
      if(settled)return;settled=true;clearTimeout(timer);
      try{resolve(text?JSON.parse(text):{});}catch{reject(new Error('本机设备返回不是 JSON'));}
    });
    socket.on('error',error=>{if(!settled){settled=true;clearTimeout(timer);reject(error);}});
  });
}

export class DeviceError extends Error{
  constructor(message,reply){super(message);this.name='DeviceError';this.reply=reply;}
}

// A device client refuses to talk to a generation other than the one it opened.
export class DeviceClient{
  constructor(port,boot,opts={}){
    this.port=Number(port);this.boot=boot;this.label=opts.label??'device';
    this.raw=[]; // request/response tape, useful in evidence output
  }
  async send(message){
    const reply=await rpc(this.port,{boot:this.boot,...message});
    this.raw.push({request:{boot:this.boot,...message},reply});
    return reply;
  }
  async call(message){
    const reply=await this.send(message);
    if(reply&&reply.error)throw new DeviceError(`${this.label}: ${reply.error}`,reply);
    return reply;
  }
  async tryCall(message){return this.send(message);}
}

export async function openClient(port,{label='device',probe={op:'status'}}={}){
  const reply=await rpc(port,probe);
  if(reply?.error)throw new DeviceError(`${label}: ${reply.error}`,reply);
  if(!Number.isInteger(reply?.boot))throw new Error(`${label}: 设备没有可核对的启动号`);
  return new DeviceClient(port,reply.boot,{label});
}
