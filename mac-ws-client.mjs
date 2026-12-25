import fs from 'node:fs';
import WebSocket from './vendor/ws/wrapper.mjs';
import {randomBytes} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {createAgentDeliveryState} from './mac-ws-client-state.mjs';

export async function runWebSocketAgent({url,key,execute,log=console.log,statePath}){
 const endpoint=new URL('/agent/ws',url);endpoint.protocol=endpoint.protocol==='https:'?'wss:':'ws:';
 const trace=(event,fields={})=>log('MCP_TRACE',JSON.stringify({side:'mac',event,time:new Date().toISOString(),...fields}));
 const elapsed=start=>Math.round((performance.now()-start)*100)/100;
 const idPath=path.join(path.dirname(statePath||process.env.PRIVATE_MCP_WS_STATE_PATH||path.join(os.tmpdir(),'private-mcp-ws-state.json')),'ws-instance-id');
 let instanceId=null;try{const s=fs.readFileSync(idPath,'utf8').trim();if(/^[a-f0-9]{32}$/.test(s))instanceId=s;}catch{}
 if(!instanceId){instanceId=randomBytes(16).toString('hex');try{fs.mkdirSync(path.dirname(idPath),{recursive:true});fs.writeFileSync(idPath,instanceId,{mode:0o600});}catch{}}
 const delivery=createAgentDeliveryState({path:statePath||process.env.PRIVATE_MCP_WS_STATE_PATH||path.join(os.tmpdir(),'private-mcp-ws-state-'+process.pid+'.json')});
 const interrupted=await delivery.recoverInterrupted();
 if(interrupted.length)trace('interrupted_results_recovered',{count:interrupted.length});
 let retry=250,chain=Promise.resolve(),connection=null,pendingCount=interrupted.length;
 const startedWaiters=new Map();
 const send=(id,entry)=>{if(connection?.readyState===WebSocket.OPEN){const payload=JSON.stringify({type:'result',id,result:entry.result,metrics:entry.metrics});entry.sentAt=performance.now();connection.send(payload);trace('result_sent',{connectionId:connection.diagnosticId,taskId:id,frameBytes:Buffer.byteLength(payload)});}};
 const confirmStarted=id=>new Promise(resolve=>{
  const waiter={resolve,timer:setTimeout(()=>{if(startedWaiters.get(id)===waiter)startedWaiters.delete(id);resolve({status:408});},5000)};
  startedWaiters.set(id,waiter);
 });
 while(true){
  await new Promise(resolve=>{
   const attemptId=randomBytes(8).toString('hex'),attemptStart=performance.now();
   trace('connect_attempt',{attemptId,pendingResults:pendingCount});
   const socket=new WebSocket(endpoint,{headers:{Authorization:'Bearer '+key,'X-Private-Mcp-Attempt':attemptId,'X-Private-Mcp-Instance':instanceId},perMessageDeflate:false,maxPayload:24*1024*1024,handshakeTimeout:10000});
   connection=socket;
   let lastActivity=Date.now();
   const touch=()=>{lastActivity=Date.now();};
   socket.on('open',touch);
   socket.on('ping',touch);
   socket.on('pong',touch);
   const heartbeatTimer=setInterval(()=>{
    const idleMs=Date.now()-lastActivity;
    if(idleMs>25000){
     trace('heartbeat_timeout',{attemptId,connectionId:socket.diagnosticId,idleMs});
     log('Private MCP WebSocket heartbeat timeout ('+idleMs+'ms); reconnecting.');
     clearInterval(heartbeatTimer);
     try{socket.terminate();}catch{}
    }else if(socket.readyState===WebSocket.OPEN&&idleMs>10000){
     try{socket.ping();}catch{}
    }
   },5000);
   heartbeatTimer.unref?.();
   socket.on('message',async bytes=>{
    touch();
    let message;try{message=JSON.parse(bytes.toString());}catch{socket.close(1008,'invalid_json');return;}
    if(message.type==='ready'){socket.diagnosticId=message.connectionId;retry=250;log('Private MCP WebSocket connected.');trace('ws_ready',{attemptId,connectionId:message.connectionId,handshakeMs:elapsed(attemptStart)});const entries=await delivery.pendingEntries();pendingCount=entries.length;for(const[id,entry]of entries)send(id,entry);return;}
    if(message.type==='ack'){
     const entry=await delivery.pending(message.id);trace('ack_received',{connectionId:socket.diagnosticId,taskId:message.id,status:message.status,sinceSendMs:entry?.sentAt?elapsed(entry.sentAt):null});
     if(message.status===200||message.status===410){await delivery.ack(message.id);pendingCount=(await delivery.pendingEntries()).length;}
     else if(message.status>=500)socket.close(1011,'result_delivery_retry');
     else{await delivery.ack(message.id);pendingCount=(await delivery.pendingEntries()).length;log('Private MCP result rejected: HTTP '+message.status);}
     return;
    }
    if(message.type==='started_ack'){const waiter=startedWaiters.get(message.id);if(waiter){startedWaiters.delete(message.id);clearTimeout(waiter.timer);waiter.resolve({status:message.status});}trace('started_ack_received',{connectionId:socket.diagnosticId,taskId:message.id,status:message.status});return;}
    if(message.type!=='task'||!message.task?.id||!message.task.args){socket.close(1008,'invalid_task');return;}
    const task=message.task;
    const receivedAt=performance.now();trace('task_received',{connectionId:socket.diagnosticId,taskId:task.id,requestId:task.requestId,tool:task.tool});
    let begun;
    try{begun=await delivery.begin(task.id);}catch(e){trace('delivery_state_rejected',{connectionId:socket.diagnosticId,taskId:task.id,error:e.message});socket.close(1011,'delivery_state_unavailable');return;}
    if(!begun.execute){if(begun.pending)send(task.id,begun.pending);else trace('duplicate_task_ignored',{connectionId:socket.diagnosticId,taskId:task.id,status:begun.seen?.status||null});return;}
    chain=chain.then(async()=>{
     const localQueueMs=elapsed(receivedAt),executeStart=performance.now();
     trace('execute_start',{connectionId:socket.diagnosticId,taskId:task.id,requestId:task.requestId,tool:task.tool,localQueueMs});
     let result;
     if(task.deadline<Date.now()||socket.readyState!==WebSocket.OPEN)result={isError:true,content:[{type:'text',text:'Task expired or transport disconnected before execution; no operation was dispatched.'}]};
     else{
      socket.send(JSON.stringify({type:'started',id:task.id}));
      const started=await confirmStarted(task.id);
      trace('started_confirmation',{connectionId:socket.diagnosticId,taskId:task.id,status:started.status});
      if(started.status!==200)result={isError:true,content:[{type:'text',text:'Gateway did not confirm execution start; no operation was dispatched.'}]};
      else try{result=await execute(task.tool,task.args,{sessionId:task.sessionId});}catch(e){result={isError:true,content:[{type:'text',text:e.message}]};}
     }
     const metrics={executeMs:elapsed(executeStart),localQueueMs};
     trace('execute_complete',{connectionId:socket.diagnosticId,taskId:task.id,requestId:task.requestId,tool:task.tool,...metrics,isError:result.isError===true});
     let entry;
     try{entry=await delivery.complete(task.id,result,metrics);pendingCount=(await delivery.pendingEntries()).length;}catch(e){trace('result_persistence_failed',{connectionId:socket.diagnosticId,taskId:task.id,error:e.message});entry={result,metrics};}
     send(task.id,entry);log(new Date().toISOString(),task.tool,result.isError?'error':'completed');
    }).catch(e=>log('Private MCP task failure: '+e.message));
   });
   socket.on('error',e=>{trace('connection_error',{attemptId,connectionId:socket.diagnosticId,httpStatus:Number(e.message.match(/server response: (\d+)/)?.[1])||null,errorCode:e.code||null,elapsedMs:elapsed(attemptStart)});log('Private MCP WebSocket: '+e.message);});
   socket.on('close',code=>{clearInterval(heartbeatTimer);trace('connection_closed',{attemptId,connectionId:socket.diagnosticId,code,ageMs:elapsed(attemptStart),pendingResults:pendingCount});resolve();});
  });
  await new Promise(resolve=>setTimeout(resolve,retry+Math.random()*200));retry=Math.min(retry*2,3000);
 }
}
