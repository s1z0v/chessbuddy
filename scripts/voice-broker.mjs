// Private Unix audio relay. Credentials and provider connections stay here;
// Astra and the durable game controller own every conversational decision.
import http from 'node:http';
import {existsSync,unlinkSync,chmodSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {WebSocketServer} from 'ws';
import {continuousRelay} from '../lib/continuous-relay.mjs';
import {CodexAudio} from '../lib/codex-audio.mjs';
import {ApiAudio} from '../lib/api-audio.mjs';
import {AudioFallback} from '../lib/audio-fallback.mjs';
import {errorDetails} from '../lib/trace.mjs';

export function createVoiceBroker({audio=new CodexAudio(),api=new ApiAudio(),connectMs=14000,speechIdleMs=18000,speechEndMs=1800,apiOnly=false}={}){
  let active;const cooldown={};
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url!=='/health'){res.writeHead(404);return res.end('{}');}
    if(apiOnly){res.writeHead(api.available?200:503);return res.end(JSON.stringify({ready:api.available,auth:'api'}));}
    try{const status=await audio.native.ready();res.end(JSON.stringify({ready:true,...status,apiFallbackConfigured:api.available}));}
    catch{res.writeHead(api.available?200:503);res.end(JSON.stringify({ready:api.available,auth:'api',oauthReady:false,apiFallbackConfigured:api.available}));}
  });
  const wss=new WebSocketServer({noServer:true,maxPayload:65536,perMessageDeflate:false});
  server.on('upgrade',(req,socket,head)=>{
    if(!['/audio','/continuous'].includes(req.url)||(apiOnly&&req.url!=='/audio')||active){socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');return;}
    wss.handleUpgrade(req,socket,head,ws=>wss.emit('connection',ws,req));
  });
  wss.on('connection',(ws,req)=>{
    const language=req.headers?.['x-chessbuddy-language']==='en'?'en':'ru';
    if(req.url==='/continuous'){
      const owned={ws};active=owned;
      continuousRelay(ws,audio,()=>{if(active===owned)active=null;},api.available?async error=>{
        if(ws.readyState!==1)return;
        ws.removeAllListeners('message');ws.removeAllListeners('close');ws.removeAllListeners('error');
        ws.send(JSON.stringify({type:'mode_fallback',mode:'baseline',auth:'api-fallback',reason:error?.message,message:'Realtime недоступен. Продолжаем через резервный API в базовом режиме. Повтори последнюю незавершённую фразу; партия и история сохранены.'}));
        wss.emit('connection',ws,{url:'/audio',forceApi:true,headers:req.headers});
      }:undefined,language);return;
    }
    const c={ws,abort:new AbortController(),epoch:0,lastInput:Date.now(),bytes:0,at:Date.now(),listenEpoch:0};active=c;
    const send=v=>{if(!c.closed&&ws.readyState===1)ws.send(JSON.stringify(v));};
    const transport=new AudioFallback({oauth:audio,api,cooldown,connectMs,onFallback:e=>send({type:'fallback',...e})});
    if(apiOnly)transport.providers={listen:'api',speak:'api'};
    else if(req.forceApi){transport.fallback('listen',Error('Continuous OAuth unavailable'));transport.fallback('speak',Error('Continuous OAuth unavailable'));}
    const auth=()=>Object.values(transport.providers).includes('api')?'api-fallback':'oauth';
    const fail=error=>{send({type:'error',message:'Голосовое соединение потеряно. Подключись ещё раз.',error:errorDetails(error)});ws.close(1011);};
    const cancel=async()=>{c.epoch++;c.speechAbort?.abort();c.speechAbort=null;const speaker=c.speaker;c.speaker=null;await speaker?.close();};
    const cleanup=async()=>{if(c.closed)return;c.closed=true;clearInterval(c.watchdog);clearTimeout(c.recoveryTimer);c.abort.abort();await cancel();await c.listener?.close();if(active===c)active=null;};
    c.watchdog=setInterval(()=>{if(Date.now()-c.lastInput>30000||Date.now()-c.started>20*60000)ws.close(1000);},5000);c.started=Date.now();
    ws.on('error',()=>void cleanup());ws.on('close',()=>void cleanup());
    const say=async v=>{
      const epoch=c.epoch+1;await cancel();if(c.closed||c.epoch!==epoch)return;
      const abort=c.speechAbort=new AbortController(),signal=AbortSignal.any([c.abort.signal,abort.signal]);
      const current=()=>!c.closed&&!signal.aborted&&c.epoch===epoch;
      for(let attempt=0;attempt<2&&current();attempt++){
        let speaker,timer,attemptLive=true,armed=false,spoken=[],samples=0,lastSound=Date.now(),heard=false,doneAt=0;
        const started=Date.now();
        try{
          let resolveDone,rejectDone;
          const finished=new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;});finished.catch(()=>{});
          const onAbort=()=>rejectDone(Error('Speech cancelled'));signal.addEventListener('abort',onAbort,{once:true});
          try{
            speaker=await transport.connect({language,mode:'speak',signal,
              onAudio:s=>{if(!armed||!attemptLive||!current())return;samples+=s.length;if(samples>24000*60)return rejectDone(Error('Speech duration limit'));if(s.some(x=>Math.abs(x)>80)){lastSound=Date.now();heard=true;}if(ws.bufferedAmount>512000)return rejectDone(Error('Slow audio connection'));if(ws.readyState===1)ws.send(Buffer.from(s.buffer,s.byteOffset,s.byteLength));},
              onDone:text=>{if(armed&&attemptLive&&current()){doneAt=Date.now();if(text?.trim())spoken.push(text.trim());send({type:'spoken',id:v.id,text:spoken.join(' '),auth:transport.provider('speak')});}},
              onFailure:e=>rejectDone(e)
            });
            if(!current())return;c.speaker=speaker;send({type:'speaking',id:v.id,auth:transport.provider('speak')});armed=true;
            timer=setInterval(()=>{
              if(doneAt&&Date.now()-lastSound>speechEndMs&&Date.now()-doneAt>Math.min(speechEndMs,1500)&&heard)resolveDone();
              else if((Date.now()-lastSound>speechIdleMs)||Date.now()-started>65000)rejectDone(Error('Speech stalled'));
            },100);
            void speaker.say(v.text).catch(rejectDone);await finished;
            if(current())send({type:'speech_done',id:v.id,samples,ms:Date.now()-started,auth:transport.provider('speak')});return;
          }finally{signal.removeEventListener('abort',onAbort);}
        }catch(error){
          if(!current())return;
          if(attempt===0&&transport.fallback('speak',error)){send({type:'speech_retry',id:v.id,auth:'api'});}
          else{send({type:'speech_failed',id:v.id,error:errorDetails(error)});return;}
        }finally{attemptLive=false;clearInterval(timer);if(c.speaker===speaker)c.speaker=null;await speaker?.close();}
      }
    };
    ws.on('message',(data,binary)=>{
      if(c.closed)return;
      if(binary){
        if(data.length%2||data.length>9600)return ws.close(1008);
        if(Date.now()-c.at>1000){c.at=Date.now();c.bytes=0;}c.bytes+=data.length;if(c.bytes>120000)return ws.close(1008);
        c.lastInput=Date.now();c.listener?.write(new Int16Array(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength)));return;
      }
      let v;try{v=JSON.parse(data.toString());}catch{return ws.close(1008);}
      if(v.type==='stop'){void cleanup().finally(()=>ws.close(1000));return;}
      if(v.type==='cancel'){void cancel();return;}
      if(v.type!=='say'||typeof v.text!=='string'||!v.text.trim()||v.text.length>4000||typeof v.id!=='string'||v.id.length>80)return ws.close(1008);
      void say(v).catch(fail);
    });
    const listen=async(recovering=false)=>{
      const generation=++c.listenEpoch;
      try{
        const old=c.listener;c.listener=null;await old?.close();
        const listener=await transport.connect({language,signal:c.abort.signal,
          onEvent:({method,params})=>{if(generation===c.listenEpoch&&!c.closed&&(method==='transport/ready'||method==='transport/data'||method==='transport/session'))send({type:'transport_state',source:method,connectionState:params.connectionState,reason:JSON.stringify(params)});},
          onTranscript:turn=>{if(generation===c.listenEpoch&&!c.closed)send({type:'transcript',...turn});},
          onSpeechStart:()=>{if(generation===c.listenEpoch&&!c.closed)send({type:'speech_started'});},
          onFailure:error=>{
            if(c.closed||c.recovering||generation!==c.listenEpoch)return;
            send({type:'transport_failed',error:errorDetails(error)});
            const switched=transport.fallback('listen',error);
            if(!switched&&(c.recoveries||0)>=2)return fail(error);
            c.recoveries=(c.recoveries||0)+1;c.recovering=true;c.listenEpoch++;
            send({type:'reconnecting',auth:auth()});c.recoveryTimer=setTimeout(()=>void listen(true),250);
          }
        });
        if(c.closed||generation!==c.listenEpoch)return listener.close();
        c.listener=listener;c.recovering=false;send({type:recovering?'reconnected':'ready',auth:auth(),providers:{...transport.providers},sampleRate:24000});
      }catch(error){if(!c.closed)fail(error);}
    };
    void listen();
  });
  return {server,async close(){active?.ws.close(1001);await Promise.allSettled([audio.close(),api.close()]);wss.close();server.close();}};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const socket=process.env.VOICE_SOCKET||'/run/chessbuddy-voice/voice.sock';if(existsSync(socket))unlinkSync(socket);
  const apiOnly=process.env.CHESSBUDDY_API_ONLY==='1';
  if(apiOnly&&!process.env.OPENAI_API_KEY)throw Error('OPENAI_API_KEY is required for API voice');
  const broker=createVoiceBroker({apiOnly});
  broker.server.listen(socket,()=>{chmodSync(socket,0o660);console.log(apiOnly?'ChessBuddy audio relay ready (OpenAI API)':'ChessBuddy audio relay ready (OAuth preferred, API reserve)');});
  for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{void broker.close().finally(()=>process.exit(0));setTimeout(()=>process.exit(0),7000).unref();});
}
