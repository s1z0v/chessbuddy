import {instructionsFor} from './language.mjs';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {realtimeTools} from './realtime-tools.mjs';
const instructions=readFileSync(new URL('../prompts/realtime.md',import.meta.url),'utf8');
export function continuousRelay(ws,audio,onClose,onUnavailable,language='ru'){
 const c={replyId:randomUUID(),fragmentSequence:0,epoch:0,generation:0,pending:new Map(),backend:new Map(),abort:new AbortController(),started:Date.now(),lastInput:Date.now(),retries:0};
 const send=e=>{if(!c.closed&&ws.readyState===1)ws.send(JSON.stringify(e));};
 const clear=()=>{if(c.outputText?.trim()){send({type:'assistant',id:c.replyId,fragment:++c.fragmentSequence,text:c.outputText,interrupted:true,epoch:c.epoch-1});c.outputText='';}c.replyId=randomUUID();clearTimeout(c.endTimer);c.speech=null;c.suppressed=true;send({type:'clear'});};
 const settle=()=>{for(const p of c.pending.values()){clearTimeout(p.timer);p.resolve({status:'cancelled',message:'Request cancelled; do not speak obsolete facts.'});}c.pending.clear();};
 const close=async()=>{if(c.closed)return;c.closed=true;c.generation++;clearInterval(c.watchdog);clearTimeout(c.endTimer);clearTimeout(c.recoveryTimer);c.abort.abort();settle();await c.session?.close();onClose();};
 const fail=e=>{if(c.closed||c.failing)return;c.failing=true;if(onUnavailable){clear();void close().then(()=>onUnavailable(e));return;}send({type:'error',message:'Realtime прервался. Партия сохранена; восстанови звук или выбери «Базовый».',error:{message:e?.message}});void close().finally(()=>ws.close(1011));};
 const contextItems=()=>{
  const position={...c.context.position};if(position.history?.length>120){position.totalPlies=position.history.length;position.history=position.history.slice(-120);}
  const board={role:'developer',text:'CURRENT_POSITION and runtime facts, not a new user request: '+JSON.stringify(position)};let budget=Math.max(0,20000-Buffer.byteLength(board.text));const history=[];
  for(const m of (c.context.history||[]).slice(-20).reverse()){
   const text=((m.delivery&&m.delivery!=='completed')?'[Previous delivery '+m.delivery+'] ':'')+m.text.slice(0,1800);const size=Buffer.byteLength(text);if(size>budget)break;budget-=size;history.unshift({role:m.role==='user'?'user':'assistant',text});
  }return [board,...history];
 };

 const open=async(recovering=false)=>{
  const generation=++c.generation;settle();clear();
  try{
   await c.session?.close();if(c.closed)return;
   c.session=await audio.connect({mode:'conversation',language,signal:c.abort.signal,instructions:instructionsFor(instructions,language),initialItems:contextItems(),dynamicTools:realtimeTools,
    onTool:p=>{
     const epoch=c.backend.get(p.turnId);
     if(c.closed||generation!==c.generation||epoch!==c.epoch)return {status:'cancelled',message:'This request belongs to an interrupted turn. Read fresh position for the new request.'};
     if(c.pending.size>=4||(c.toolCalls=(c.toolCalls||0)+1)>150)return {status:'error',message:'Too many pending tools'};
     const id=p.callId;if(typeof id!=='string'||id.length>160)return {status:'error'};
     send({type:'tool',id,name:p.tool,args:p.arguments,epoch});
     return new Promise(resolve=>{const timer=setTimeout(()=>{c.pending.delete(id);resolve({status:'error',message:'Tool timed out. No success may be assumed.'});},15000);c.pending.set(id,{resolve,timer,epoch});});
    },
    onTranscript:t=>{if(generation===c.generation){c.lastUser=Date.now();c.awaitingAudio=c.answeredEpoch===c.epoch?0:Date.now();send({type:'transcript',...t});}},
    onSpeechStart:()=>{
     if(generation!==c.generation)return;c.awaitUser=false;c.epoch++;c.awaitingAudio=0;c.lastVoice=Date.now();clear();
     for(const [turn,epoch] of c.backend)if(epoch<c.epoch)void audio.native.rpc('turn/interrupt',{threadId:c.session?.threadId,turnId:turn},3000).catch(()=>{});
     send({type:'speech_started',epoch:c.epoch});
    },
    onAudio:s=>{
     if(c.closed||generation!==c.generation||c.suppressed)return;
     const audible=s.some(v=>Math.abs(v)>80);if(audible){c.awaitingAudio=0;c.answeredEpoch=c.epoch;}if(!c.speech&&!audible)return;
     if(!c.speech){c.speech={id:c.replyId,samples:0};send({type:'speaking',id:c.speech.id,epoch:c.epoch});}
     c.speech.samples+=s.length;c.lastAudio=Date.now();if(ws.bufferedAmount>512000)return fail(Error('Audio backpressure'));
     if(ws.readyState===1)ws.send(Buffer.from(s.buffer,s.byteOffset,s.byteLength));
    },
    onDone:text=>{if(c.replaying&&generation===c.generation){send({type:'assistant',id:c.replyId,fragment:++c.fragmentSequence,text,epoch:c.epoch});c.replaying=false;c.endTimer=setTimeout(()=>{if(c.speech){send({type:'speech_done',id:c.speech.id,samples:c.speech.samples,epoch:c.epoch});c.speech=null;}},900);}},
    onEvent:({method,params:p})=>{
     if(c.closed||generation!==c.generation)return;
     if(method==='transport/ready'||method==='transport/data'||method==='transport/session')send({type:'transport_state',source:method,connectionState:p.connectionState,reason:JSON.stringify(p)});
     if(method==='turn/started'){c.backend.set(p.turn.id,c.epoch);send({type:'status',phase:'thinking',epoch:c.epoch});}
     if(method==='turn/completed')c.backend.delete(p.turn.id);
     if(method==='data/turn.created'){c.turnId=p.turn?.id||randomUUID();c.outputText='';c.suppressed=!!c.awaitUser;clearTimeout(c.endTimer);}
     if(method==='data/input_transcript.added')send({type:'input_delta',text:p.item?.text||'',epoch:c.epoch});
     if(method==='data/output_transcript.added')c.outputText=(c.outputText||'')+(p.item?.text||'');
     if(method==='data/turn.done'&&(!p.turn?.id||p.turn.id===c.turnId)){
      // An empty completion is not evidence that the user received a reply.
      // The native protocol gives no explicit intentional-silence marker, so
      // retain the bounded recovery deadline until audible output arrives.
      if(c.outputText?.trim()&&!c.suppressed){c.lastAnswer=c.outputText;send({type:'assistant',id:c.replyId,fragment:++c.fragmentSequence,text:c.lastAnswer,epoch:c.epoch});c.outputText='';}
      const id=c.speech?.id;c.endTimer=setTimeout(()=>{if(c.speech?.id===id&&id){send({type:'speech_done',id,samples:c.speech.samples,epoch:c.epoch});c.speech=null;}},900);
     }
     if(method==='thread/realtime/started')send({type:'runtime',auth:'oauth',protocol:p.version,voice:'juniper',model:null,backendModel:'gpt-6-astra',tools:'delegated-codex'});
    },
    onFailure:e=>{if(c.closed||generation!==c.generation||c.recovering)return;if(e?.code==='VOICE_INPUT_STALLED'||c.retries++>=2)return fail(e);c.recovering=true;c.epoch++;clear();settle();c.recoveryId=randomUUID();send({type:'reconnecting',epoch:c.epoch,request:c.recoveryId,reason:e?.message});c.recoveryTimer=setTimeout(()=>fail(Error('Fresh reconnect context unavailable')),3000);}
   });
   if(c.closed||generation!==c.generation)return c.session.close();c.recovering=false;send({type:recovering?'reconnected':'ready',auth:'oauth',sampleRate:24000,mode:'realtime'});
  }catch(e){if(!c.closed)fail(e);}
 };
 c.watchdog=setInterval(()=>{if(c.awaitingAudio&&Date.now()-c.awaitingAudio>35000&&!c.recovering){c.awaitingAudio=0;fail(Error('Continuous voice response stalled'));return;}if(Date.now()-c.lastInput>30000||Date.now()-c.started>20*60000)void close().finally(()=>ws.close());},5000);
 ws.on('message',(data,binary)=>{
  if(c.closed)return;
  if(binary){if(data.length%2||data.length>9600)return fail(Error('Invalid PCM'));c.lastInput=Date.now();c.session?.write(new Int16Array(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength)));return;}
  let e;try{e=JSON.parse(data.toString());}catch{return fail(Error('Invalid control'));}
  if(e.type==='init'&&!c.context&&e.context&&JSON.stringify(e.context).length<=45000){c.context=e.context;void open();return;}
  if(e.type==='tool_result'){const p=c.pending.get(e.id);if(p){clearTimeout(p.timer);c.pending.delete(e.id);p.resolve(p.epoch===c.epoch?e.result:{status:'cancelled',message:'New user input supersedes this result.'});}return;}
  if(['context','context_snapshot'].includes(e.type)&&e.context&&JSON.stringify(e.context).length<=45000){
   c.context=e.context;
   if(e.type==='context_snapshot'&&c.recoveryId&&e.request===c.recoveryId){clearTimeout(c.recoveryTimer);c.recoveryId=null;void open(true);return;}
   if(e.type==='context'&&!c.recovering){
    c.epoch=Math.max(c.epoch+1,e.epoch||0);c.awaitUser=true;clear();settle();
    for(const [turn] of c.backend)void audio.native.rpc('turn/interrupt',{threadId:c.session?.threadId,turnId:turn},3000).catch(()=>{});
    void c.session?.context('BACKGROUND BOARD UPDATE. Supersedes all previous board facts. Not a new user request; do not speak. Wait for the user. CURRENT_POSITION='+JSON.stringify(c.context.position)).catch(fail);
   }return;
  }
  if(e.type==='replay'&&typeof e.text==='string'&&e.text.length<=4000){clear();c.replaying=true;c.suppressed=false;c.turnId=randomUUID();void c.session?.say(e.text).catch(fail);return;}
  if(e.type==='cancel'){clear();return;}
  if(e.type==='stop')void close().finally(()=>ws.close(1000));
 });
 ws.on('error',()=>void close());ws.on('close',()=>void close());
 return {close};
}
