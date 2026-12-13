import WebSocket from 'ws';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {AppError,boardFor} from './chess.mjs';
import {RealtimeActions,realtimeContext} from './realtime-tools.mjs';
import {spokenChess} from './spoken-chess.mjs';
import {errorDetails,tracePosition} from './trace.mjs';
export class Voice {
  constructor({games,store,publish,socket=process.env.VOICE_SOCKET||'/run/chessbuddy-voice/voice.sock',available,apiOnly=process.env.CHESSBUDDY_API_ONLY==='1'}={}){
    Object.assign(this,{games,store,publish,socket,enabled:available,apiOnly});this.calls=new Map();this.starting=new Set();this.limit=20*60000;this.model='oauth-with-api-reserve';this.realtimeActions=new RealtimeActions(games);
    store.db.exec('CREATE TABLE IF NOT EXISTS voice_calls(id TEXT PRIMARY KEY,device TEXT NOT NULL,provider TEXT,day TEXT NOT NULL,started INTEGER NOT NULL,deadline INTEGER NOT NULL,state TEXT NOT NULL)');
  }
  get available(){return this.enabled??existsSync(this.socket);}
  record(c,kind,data={}){this.store.trace(kind,{game:c.game,session:c.id,revision:c.revision,...data});}
  phase(c,phase,notice){this.publish(c.game,'voice',{phase,notice,auth:c.auth||'oauth',deadline:c.deadline,session:c.id});}
  send(c,v){if(c.ws?.readyState===1)c.ws.send(JSON.stringify(v));}
  client(c,v){if(c.client?.readyState===1)c.client.send(JSON.stringify(v));}
  async start(game,owner,device,language='ru'){
    this.games.get(game,owner);if(!this.available)throw new AppError('Голос пока не настроен.',503);
    if(this.calls.size||this.starting.size)throw new AppError('Голос уже открыт на одном из устройств. Заверши тот разговор.',409);
    const {day,ms:reserved}=this.store.reserveVoiceUpTo(this.limit,60*60000),id=randomUUID(),started=Date.now();this.starting.add(device);
    const c={id,day,game,owner,device,language,mode:this.apiOnly?'baseline':(this.games.get(game,owner).voiceMode||'realtime'),played:new Set(),messages:new Map(),revision:this.games.get(game,owner).revision,moveCount:this.games.get(game,owner).moves.length,started,deadline:started+reserved,epoch:0,lastPing:Date.now(),abort:new AbortController(),turns:0};
    this.calls.set(device,c);this.store.db.prepare('INSERT INTO voice_calls VALUES(?,?,?,?,?,?,?)').run(id,device,'audio:'+id,day,started,c.deadline,'starting');
    this.record(c,'voice.starting',{auth:c.auth||'oauth',mode:c.mode,model:c.mode==='realtime'?'native-v3-server-selected':this.model,position:tracePosition(this.games.get(game,owner))});
    try{
      c.ws=new WebSocket('ws+unix://'+this.socket+(c.mode==='realtime'?':/continuous':':/audio'),{headers:{'X-ChessBuddy-Language':language==='en'?'en':'ru'},handshakeTimeout:20000,maxPayload:1048576,perMessageDeflate:false});
      if(c.mode==='realtime')c.ws.once('open',()=>this.send(c,{type:'init',context:this.liveContext(c)}));
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('Voice startup timeout')),30000);
        const fail=()=>{clearTimeout(timer);reject(Error('Voice transport unavailable'));};
        c.ws.once('error',fail);c.ws.once('close',fail);
        c.ws.on('message',(data,binary)=>{
          if(c.closing)return;
          if(binary){if(c.speakingEpoch===c.epoch&&c.client?.readyState===1){if(c.client.bufferedAmount>512000)return void this.stop(device,'Связь слишком медленная.');c.client.send(data);}return;}
          let e;try{e=JSON.parse(data.toString());}catch{return void this.stop(device);}
          if(e.type==='ready'){clearTimeout(timer);const recovering=c.ready;c.ready=true;c.auth=e.auth||'oauth';if(recovering)this.phase(c,'listening','Резервный API подключён. Повтори последнюю незавершённую фразу.');resolve();return;}
          void this.event(c,e).catch(error=>{this.record(c,'voice.handler_failed',{error:errorDetails(error)});return this.stop(device,'Голосовое соединение потеряно.');});
        });
      });
      if(c.closing)throw Error('Voice start cancelled');
      c.ws.on('error',()=>void this.stop(device,'Голосовое соединение потеряно.'));
      c.ws.on('close',()=>{if(!c.closing)void this.stop(device,'Голосовое соединение закрыто.');});
      this.store.db.prepare("UPDATE voice_calls SET state='active' WHERE id=?").run(id);
      c.timer=setInterval(()=>{if(Date.now()>c.deadline||Date.now()-c.lastPing>45000||(!c.client&&Date.now()-started>45000))void this.stop(device,'Сеанс завершён. Можно начать новый.');},5000);c.timer.unref();
      this.record(c,'voice.connected',{auth:c.auth||'oauth'});return {id,deadline:c.deadline,mode:c.mode,model:c.mode==='realtime'?'server-selected-native-realtime':this.model,auth:c.auth||'oauth',transport:'pcm-wss',sampleRate:24000};
    }catch(e){this.record(c,'voice.start_failed',{error:errorDetails(e)});await this.stop(device);throw new AppError('Не удалось подключить голос. Можно продолжить текстом.',503);}
    finally{this.starting.delete(device);}
  }
  attach(device,game,client){
    const c=this.calls.get(device);if(!c||c.game!==game||!c.ready||c.closing||c.client){client.close(1008);return;}
    c.client=client;c.inputAt=Date.now();c.inputBytes=0;this.client(c,{type:'ready',auth:c.auth||'oauth',sampleRate:24000});this.phase(c,'listening');
    client.on('message',(data,binary)=>{
      if(c.closing)return;
      if(!binary){let e;try{e=JSON.parse(data.toString());}catch{return void this.stop(device);}if(e.type==='microphone'&&typeof e.enabled==='boolean'){c.muted=!e.enabled;this.phase(c,e.enabled?'listening':'muted');return;}if(e.type==='playback_started'&&e.id===c.speechId){this.record(c,'voice.playback_started',{id:e.id,clientAt:e.clientAt,contextTime:e.contextTime});this.phase(c,'speaking');return;}if(e.type==='playback_done'&&e.id===c.speechId&&Number.isSafeInteger(e.samples)&&e.samples>0&&e.samples<=24000*65){c.played.add(e.id);this.games.conversation.delivery(c.game,c.owner,c.messageId,'completed',{playedSamples:e.samples});c.messageId=null;this.phase(c,'listening');this.snapshot(c);return;}if(e.type==='playback_blocked'&&e.id===c.speechId){this.games.conversation.delivery(c.game,c.owner,c.messageId,'interrupted');return;}return;}
      if(data.length%2||data.length>9600)return void this.stop(device,'Неверный формат аудио.');
      if(Date.now()-c.inputAt>1000){c.inputAt=Date.now();c.inputBytes=0;}c.inputBytes+=data.length;
      if(c.inputBytes>120000)return void this.stop(device,'Слишком много аудиоданных.');
      c.lastPing=Date.now();if(c.ws?.readyState===1){if(c.ws.bufferedAmount>256000)return void this.stop(device,'Связь слишком медленная.');c.ws.send(data);}
    });
    client.on('close',()=>void this.stop(device));client.on('error',()=>void this.stop(device));
  }
  ping(device){const c=this.calls.get(device);if(c)c.lastPing=Date.now();return {active:!!c&&!c.closing,deadline:c?.deadline,auth:c?.auth||'oauth'};}
  interrupt(c){if(c.messageId)this.games.conversation.delivery(c.game,c.owner,c.messageId,'interrupted');c.messageId=null;c.epoch++;c.pendingAbort?.abort();c.speakingEpoch=null;c.speechId=null;this.send(c,{type:'cancel'});this.client(c,{type:'clear'});}
  async event(c,e){
    if(c.closing)return;
    this.record(c,'voice.event',{auth:e.auth,mode:e.mode,reason:e.reason,type:e.type,source:e.source,id:e.id,itemIds:e.itemIds,text:e.text,ms:e.ms,samples:e.samples,error:e.error,queueDepth:e.queueDepth,connectionState:e.connectionState});
    if(e.type==='mode_fallback'){if(c.messageId)this.games.conversation.delivery(c.game,c.owner,c.messageId,'interrupted');c.messageId=null;c.mode='baseline';c.auth='api-fallback';c.epoch++;c.speakingEpoch=null;c.positionToken=null;this.client(c,{type:'clear'});this.record(c,'voice.mode_fallback',{reason:e.message});this.phase(c,'connecting',e.message);return;}
    if(c.mode==='realtime')return this.realtimeEvent(c,e);
    if(e.auth==='api'||e.auth==='api-fallback')c.auth='api-fallback';else c.auth??='oauth';
    if(e.type==='fallback'){c.auth='api-fallback';this.store.db.prepare('UPDATE voice_calls SET provider=? WHERE id=?').run('api-fallback:'+c.id,c.id);this.phase(c,'connecting','Переключаю звук на резервный API. Партия и разговор сохранены.');return;}
    if(e.type==='speech_retry'&&e.id===c.speechId){this.client(c,{type:'clear'});c.speakingEpoch=null;this.phase(c,'connecting','Повторяю ответ через резервный голос.');return;}
    if(e.type==='reconnecting'){this.phase(c,'connecting','Восстанавливаю микрофон. Партия и разговор сохранены.');return;}
    if(e.type==='reconnected'){this.phase(c,'listening','Связь восстановлена. Если последняя фраза не появилась в чате, повтори её.');return;}
    if(e.type==='speech_started'){this.interrupt(c);this.phase(c,'listening');return;}
    if(e.type==='transcript'){
      if(typeof e.text!=='string'||!e.text.trim())return;
      if(e.id&&this.games.conversation.row(c.game,c.id+':'+e.id)){this.record(c,'voice.duplicate_transcript',{id:e.id});return;}
      if(e.text.length>4000)return this.say(c,c.language==='en'?'Let’s take one question at a time.':'Реплика получилась длинной. Давай разберём по одному вопросу.',c.epoch);
      if(++c.turns>150)return this.stop(c.device,'Сеанс завершён. Можно начать новый.');
      this.interrupt(c);const epoch=c.epoch,request=e.id?c.id+':'+e.id:randomUUID(),started=Date.now();c.pendingAbort=new AbortController();
      const signal=AbortSignal.any([c.abort.signal,c.pendingAbort.signal]);
      this.publish(c.game,'transcript',{role:'user',text:e.text});this.record(c,'voice.transcript',{role:'user',text:e.text,request});
      try{
        this.phase(c,'thinking','Обдумываю…');
        const result=await this.games.conversation.turn(c.game,c.owner,e.text,{id:request,signal,channel:'voice',language:c.language,session:c.id,onAction:value=>{c.moving=value;if(!value)c.revision=this.games.get(c.game,c.owner).revision;}});
        if(signal.aborted||c.epoch!==epoch||c.closing)return;
        if(!result.reply){this.phase(c,'listening');return;}
        this.record(c,'voice.reply',{request,text:result.reply,ms:Date.now()-started,position:tracePosition(this.games.get(c.game,c.owner))});
        this.say(c,result.reply,epoch,result);
      }catch(error){const cancelled=signal.aborted||c.epoch!==epoch;this.record(c,cancelled?'voice.turn_cancelled':'voice.turn_failed',{request,ms:Date.now()-started,error:errorDetails(error)});if(!cancelled&&!c.closing){const reply=c.language==='en'?'I couldn’t respond. Check the board and try again.':error instanceof AppError&&error.status<500?error.message:'Не получилось ответить. Попробуй ещё раз — партия на месте.';const result=this.games.conversation.saveAnswer(c.game,c.owner,request,{reply,speech:reply},'voice','error');this.say(c,reply,epoch,result);}}
      return;
    }
    if(e.type==='speaking'&&e.id===c.speechId){this.client(c,{type:'speech_start',id:c.speechId});c.speakingEpoch=c.epoch;this.phase(c,'preparing');}
    if(e.type==='spoken'&&e.id===c.speechId){this.record(c,'voice.spoken',{text:e.text,auth:c.auth||'oauth'});this.games.conversation.delivery(c.game,c.owner,c.messageId,'streaming',{spokenTranscript:e.text});}
    if(e.type==='speech_done'&&e.id===c.speechId){this.record(c,'voice.audio_completed',{samples:e.samples,ms:e.ms,auth:c.auth||'oauth'});this.client(c,{type:'speech_end',id:c.speechId});}
    if(e.type==='speech_failed'&&e.id===c.speechId){this.games.conversation.delivery(c.game,c.owner,c.messageId,'interrupted');this.client(c,{type:'clear'});this.phase(c,'listening','Ответ есть в чате, но озвучить его не удалось. Можно продолжить разговор.');}
    if(e.type==='error')await this.stop(c.device,e.message||'Голосовое соединение потеряно.');
  }
  say(c,text,epoch,{speech,message}={}){if(c.closing||c.epoch!==epoch)return;c.speechId=randomUUID();c.messageId=message||null;c.speakingEpoch=null;this.publish(c.game,'transcript',{role:'assistant',text});this.phase(c,'preparing','Готовлю голосовой ответ…');const spoken=speech||spokenChess(text,c.language);this.record(c,'voice.speech_requested',{text:spoken,sourceText:text,message});this.send(c,{type:'say',id:c.speechId,text:spoken});}
  invalidate(game){for(const c of this.calls.values()){if(c.game!==game||c.closing)continue;const g=this.games.get(game,c.owner);if(c.mode==='realtime')this.snapshot(c);if(c.revision===g.revision)continue;if(c.mode==='realtime'){c.revision=g.revision;c.moveCount=g.moves.length;if(!c.moving){c.epoch++;c.positionToken=null;this.client(c,{type:'clear'});this.send(c,{type:'context',epoch:c.epoch,context:this.liveContext(c)});}continue;}const oldCount=c.moveCount;c.moveCount=g.moves.length;c.revision=g.revision;if(c.moving)continue;this.interrupt(c);this.phase(c,'listening');if(g.moves.length>oldCount&&boardFor(g).turn()===g.color&&(g.commentary||'brief')!=='quiet')void this.commentMove(c);}}
  async commentMove(c){
    const epoch=c.epoch;c.pendingAbort=new AbortController();const signal=AbortSignal.any([c.abort.signal,c.pendingAbort.signal]);
    try{this.phase(c,'thinking','Обдумываю свой ход…');const result=await this.games.conversation.announce(c.game,c.owner,signal,{language:c.language,session:c.id,request:randomUUID()});if(result&&!signal.aborted)this.say(c,result.reply,epoch,result);}
    catch(error){if(!signal.aborted){this.record(c,'voice.move_comment_failed',{error:errorDetails(error)});this.phase(c,'listening');}}
  }
  replay(device){const c=this.calls.get(device);if(!c||c.closing)throw new AppError('Сначала включи разговор.',409);const reply=[...this.games.get(c.game,c.owner).chat].reverse().find(m=>m.role==='assistant');if(!reply)throw new AppError('Пока нет ответа для повтора.',409);if(c.mode==='realtime'){this.record(c,'voice.replay');this.send(c,{type:'replay',text:reply.speech||reply.text});return;}this.interrupt(c);this.record(c,'voice.replay');this.games.conversation.delivery(c.game,c.owner,reply.id,'prepared');this.say(c,reply.text,c.epoch,{speech:reply.speech,message:reply.id});}
  snapshot(c,request){if(c.mode==='realtime')this.send(c,{type:'context_snapshot',request,context:this.liveContext(c)});}
  liveContext(c){const g=this.games.get(c.game,c.owner);return {position:realtimeContext(this.games.coach,g),history:g.chat.slice(-20).map(m=>({role:m.role,text:m.text,delivery:m.delivery}))};}
  async realtimeEvent(c,e){
    if(e.type==='speech_started'){if(c.messageId)this.games.conversation.delivery(c.game,c.owner,c.messageId,'interrupted');c.messageId=null;c.epoch=e.epoch;c.transcriptAnchor=null;c.positionToken=null;c.speechId=null;c.speakingEpoch=null;this.client(c,{type:'clear'});this.phase(c,'listening');return;}
    if(e.type==='clear'){this.client(c,{type:'clear'});c.speakingEpoch=null;return;}
    if(e.type==='input_delta'){this.publish(c.game,'transcript_delta',{role:'user',text:e.text});return;}
    if(e.type==='transcript'){
      if(typeof e.text!=='string'||!e.text.trim()||e.text.length>4000)return;
      // Native speech can finish before local input settling. Insert only this
      // turn's user text before its first saved answer; never sort old history.
      const epoch=Number.isInteger(e.epoch)?e.epoch:c.epoch,beforeMessage=epoch===c.epoch&&c.transcriptAnchor?.epoch===epoch?c.transcriptAnchor.message:undefined;
      this.games.remember(c.game,c.owner,'user',e.text,{id:c.id+':'+e.id,kind:'realtime',at:Date.now()},{beforeMessage});this.publish(c.game,'transcript',{role:'user',text:e.text});this.record(c,'voice.transcript',{role:'user',text:e.text});this.snapshot(c);return;
    }
    if(e.type==='tool'){
      this.phase(c,['play_move','play_buddy','human_moves'].includes(e.name)?'choosing':'checking');
      let result;try{result=await this.realtimeActions.execute(c,e);}catch(error){result={status:'error',message:error.message,revision:this.games.get(c.game,c.owner).revision};}
      this.record(c,'realtime.tool',{id:e.id,name:e.name,args:e.args,epoch:e.epoch,result});if(c.mode==='realtime'&&!c.closing){this.snapshot(c);this.send(c,{type:'tool_result',id:e.id,result});}return;
    }
    if(e.type==='speaking'){if(e.epoch!==c.epoch)return;c.speechId=e.id;c.speakingEpoch=c.epoch;this.client(c,{type:'speech_start',id:e.id});this.phase(c,'preparing');return;}
    if(e.type==='assistant'){
      if(typeof e.text!=='string'||!e.text.trim())return;
      let entry=c.messages.get(e.id);const fragment=e.fragment||e.text;
      if(entry?.fragments.has(fragment))return;
      if(entry){
        entry.fragments.add(fragment);entry.text+=e.text;
        const g=this.games.get(c.game,c.owner),message=g.chat.find(m=>m.id===entry.message);if(message){message.text=entry.text;message.speech=entry.text;this.games.save(g,c.owner);}
      }else{const value=this.games.conversation.saveAnswer(c.game,c.owner,c.id+':'+e.id,{reply:e.text,speech:e.text},'voice','realtime');entry={message:value.message,text:e.text,fragments:new Set([fragment])};c.messages.set(e.id,entry);}
      const value={message:entry.message};if(e.epoch===c.epoch&&!e.interrupted){c.messageId=value.message;if(c.transcriptAnchor?.epoch!==c.epoch)c.transcriptAnchor={epoch:c.epoch,message:value.message};}
      if(e.interrupted||e.epoch!==c.epoch)this.games.conversation.delivery(c.game,c.owner,value.message,'interrupted');
      else if(c.played.has(e.id))this.games.conversation.delivery(c.game,c.owner,value.message,'completed');
      this.publish(c.game,'transcript',{role:'assistant',text:entry.text});this.record(c,'voice.reply',{text:entry.text});this.snapshot(c);return;
    }
    if(e.type==='speech_done'&&e.id===c.speechId){this.client(c,{type:'speech_end',id:e.id});return;}
    if(e.type==='status'&&e.epoch===c.epoch){this.phase(c,e.phase);return;}
    if(e.type==='runtime'){this.record(c,'realtime.runtime',e);return;}
    if(e.type==='reconnecting'){if(Number.isInteger(e.epoch))c.epoch=e.epoch;c.positionToken=null;this.snapshot(c,e.request);this.phase(c,'connecting','Восстанавливаю Realtime. Партия и разговор сохранены.');return;}
    if(e.type==='reconnected'){this.phase(c,'listening','Продолжаем ту же партию.');return;}
    if(e.type==='error')return this.stop(c.device,e.message);
  }
  async reset(game,owner){this.games.get(game,owner);await Promise.allSettled([...this.calls.values()].filter(c=>c.owner===owner).map(c=>this.stop(c.device,'Звук перезапущен. Партия и разговор сохранены.')));this.store.trace('voice.reset',{game,position:tracePosition(this.games.get(game,owner))});}
  async stop(device,notice='Голос отключён.'){
    const c=this.calls.get(device);if(!c)return;if(c.closing)return c.closing;
    if(c.messageId)this.games.conversation.delivery(c.game,c.owner,c.messageId,'interrupted');c.abort.abort();clearInterval(c.timer);this.record(c,'voice.stopping',{notice,ms:Date.now()-c.started});
    // Mark closing before any synchronous socket event can re-enter stop().
    c.closing=Promise.resolve();c.closing=(async()=>{
      c.client?.close(1000);if(c.ws){const ws=c.ws;await new Promise(resolve=>{if(ws.readyState===3)return resolve();const timer=setTimeout(()=>{ws.terminate();resolve();},8000);ws.once('close',()=>{clearTimeout(timer);resolve();});if(ws.readyState===1)ws.send(JSON.stringify({type:'stop'}));else ws.close();});}
      this.store.db.prepare("UPDATE voice_calls SET state='closed' WHERE id=?").run(c.id);this.store.refundVoice(c.day,Math.max(0,c.deadline-Date.now()));
      this.calls.delete(device);this.phase(c,'off',notice);this.record(c,'voice.stopped',{state:'closed',auth:c.auth||'oauth'});
    })();return c.closing;
  }
  async recover(){
    // Private broker sessions stop when their Unix connection closes; its
    // watchdog also bounds abandoned sessions, including API connections.
    for(const row of this.store.db.prepare("SELECT * FROM voice_calls WHERE state!='closed'").all()){
      this.store.db.prepare("UPDATE voice_calls SET state='closed' WHERE id=?").run(row.id);
      if(['oauth:','audio:','api-fallback:'].some(prefix=>row.provider?.startsWith(prefix)))this.store.refundVoice(row.day,Math.max(0,row.deadline-Date.now()));
    }
  }
}
