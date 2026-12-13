import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from '../lib/store.mjs';
import {Games} from '../lib/games.mjs';
import {Coach} from '../lib/coach.mjs';
import {RealtimeActions} from '../lib/realtime-tools.mjs';
import {continuousRelay} from '../lib/continuous-relay.mjs';
import {boardFor,uci} from '../lib/chess.mjs';
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(t){
 const store=new Store(mkdtempSync(tmpdir()+'/buddy-realtime-')+'/db');
 const games=new Games({store,coach:new Coach(),engine:{run:async b=>({bestmove:uci(b.moves({verbose:true})[0]),lines:[],testedFen:b.fen()})},explorer:{moves:async()=>({moves:[]})},maia:{available:()=>true,choose:async()=> 'c8g4'}});
 const g=games.create('owner');g.moves=['f2f4','d7d5','g1f3','b8c6','g2g3','g8f6'];g.revision=6;store.save(g,'owner');
 const actions=new RealtimeActions(games),c={id:'session',game:g.id,owner:'owner',epoch:0,abort:new AbortController()};
 const call=(name,args={},id='call')=>actions.execute(c,{id,name,args,epoch:c.epoch});const pos=actions.position(c);const proof={revision:6,token:pos.token};
 t.after(()=>store.db.close());return {games,store,g,c,call,actions,proof};
}
test('Realtime hypothetical exact move is analyzed on a legal copy, current board remains unchanged',async t=>{
 const {call,proof,games,g}=fixture(t);const before=boardFor(g).fen();const answer=await call('analyze_position',{...proof,line:['f1g2','c8g4']});
 assert.equal(answer.hypothetical,true);assert.equal(answer.baseFen,before);assert.notEqual(answer.fen,before);assert.equal(answer.engine.testedFen,answer.fen);assert.deepEqual(answer.line.map(m=>m.san),['Bg2','Bg4']);assert.equal(games.get(g.id,'owner').revision,6);
 await assert.rejects(call('analyze_position',{...proof,line:['f1g3']}));assert.equal(boardFor(games.get(g.id,'owner')).fen(),before);
});
test('Realtime runtime describes continuous voice and delegated tools without baseline contradiction',t=>{
 const {actions,c}=fixture(t);const position=actions.position(c);assert.match(position.runtime.voice,/continuous/);assert.doesNotMatch(position.runtime.voice,/carries no decisions/);assert.match(position.runtime.reasoning,/delegated/);assert.equal(position.sideToMove,'Player');
});
test('Realtime action receipt is durable and duplicate call cannot execute a second move',async t=>{
 const {call,proof,games,g}=fixture(t);const args={...proof,move:'f1g2',userRequest:'Слон на g2'};
 const r=await call('play_move',args);assert.equal(r.status,'completed');assert.equal(games.get(g.id,'owner').revision,8);assert.deepEqual(games.get(g.id,'owner').moves.slice(-2),['f1g2','c8g4']);
 assert.equal((await call('play_move',args)).duplicate,true);assert.equal(games.get(g.id,'owner').revision,8);await assert.rejects(call('play_move',{...args,move:'f1h3'}));
});
test('Realtime owner, epoch, token, exact schema and revision fence every operation',async t=>{
 const {call,proof,c,actions,games,g}=fixture(t);
 for(const args of [{...proof,line:[],extra:1},{...proof,line:'f1g2'},{...proof,revision:6.5,line:[]},{...proof,token:'wrong',line:[]}])await assert.rejects(call('analyze_position',args));
 c.epoch++;await assert.rejects(call('analyze_position',{...proof,line:[]}));await assert.rejects(actions.execute(c,{id:'old',name:'get_position',args:{},epoch:0}));
 c.owner='foreign';await assert.rejects(call('get_position'));assert.equal(games.get(g.id,'owner').revision,6);
});
test('Realtime late analysis after speech or external move cannot return obsolete facts',async t=>{
 const {call,proof,c,games,g}=fixture(t);let release;games.engine.run=()=>new Promise(r=>release=r);
 const pending=call('analyze_position',{...proof,line:['f1g2']});await tick();c.epoch++;release({lines:[]});await assert.rejects(pending);
 const current={revision:6,token:(await call('get_position')).token};const again=call('analyze_position',{...current,line:['f1g2']});await tick();await games.move(g.id,'owner','f1g2',6);release({lines:[]});await assert.rejects(again);
});
test('Realtime interruption after player commit preserves player and scheduled Buddy reply',async t=>{
 const {call,proof,c,games,g}=fixture(t);let release;games.maia.choose=()=>new Promise(r=>release=r);
 const pending=call('play_move',{...proof,move:'f1g2',userRequest:'Слон g2'});await tick();assert.equal(games.get(g.id,'owner').revision,7);c.epoch++;release('c8g4');await pending;assert.equal(games.get(g.id,'owner').revision,8);
});
test('mode selection and chat snapshots preserve board revision and moves',t=>{
 const {games,g}=fixture(t);for(const voiceMode of ['realtime','baseline','realtime']){games.settings(g.id,'owner',{voiceMode});assert.equal(games.get(g.id,'owner').revision,6);assert.deepEqual(games.get(g.id,'owner').moves,g.moves);}
});
function relayFixture(t){
 const ws=new EventEmitter();ws.readyState=1;ws.bufferedAmount=0;const sent=[];ws.send=v=>sent.push(typeof v==='string'?JSON.parse(v):v);ws.close=()=>ws.emit('close');
 const connections=[],interrupts=[];const audio={native:{rpc:async(...v)=>interrupts.push(v)},connect:async options=>{const session={options,threadId:'t'+connections.length,contexts:[],spoken:[],write:()=>{},close:async()=>session.closed=true,context:async v=>session.contexts.push(v),say:async v=>session.spoken.push(v)};connections.push(session);return session;}};
 const relay=continuousRelay(ws,audio,()=>{});const send=v=>ws.emit('message',Buffer.from(JSON.stringify(v)),false);send({type:'init',context:{position:{revision:0},history:[]}});t.after(()=>relay.close());return {send,sent,connections,interrupts};
}
test('continuous external board update keeps one native session and invalidates old tools',async t=>{
 const {send,sent,connections}=relayFixture(t);await tick();const o=connections[0].options;o.onEvent({method:'turn/started',params:{turn:{id:'backend'}}});
 const result=o.onTool({turnId:'backend',callId:'tool',tool:'get_position',arguments:{}});await tick();assert.equal(sent.at(-1).type,'tool');
 send({type:'context',epoch:1,context:{position:{revision:2},history:[]}});assert.equal((await result).status,'cancelled');assert.equal(connections.length,1);assert.match(connections[0].contexts[0],/"revision":2/);
 assert.equal((await o.onTool({turnId:'backend',callId:'late',tool:'play_move',arguments:{}})).status,'cancelled');
});
test('continuous reconnect waits for fresh application snapshot and restores latest words and board',async t=>{
 const {send,sent,connections}=relayFixture(t);await tick();connections[0].options.onFailure(Error('lost'));await tick();assert.equal(connections.length,1);
 const request=sent.findLast(e=>e.type==='reconnecting').request;send({type:'context_snapshot',request,context:{position:{revision:8},history:[{role:'user',text:'Что с конём?'},{role:'assistant',text:'Он защищает пешку.',delivery:'interrupted'}]}});await tick();
 assert.equal(connections.length,2);assert.equal(connections[0].closed,true);assert.match(connections[1].options.initialItems[0].text,/"revision":8/);assert.equal(connections[1].options.initialItems[1].text,'Что с конём?');assert.match(connections[1].options.initialItems[2].text,/interrupted/);
 // A stale callback from the abandoned transport cannot create tools or audio.
 const before=sent.length;connections[0].options.onAudio(new Int16Array([1000]));assert.equal(sent.length,before);
});
test('continuous barge-in cancels pending tool reply and replay stays in same native session',async t=>{
 const {send,sent,connections,interrupts}=relayFixture(t);await tick();const o=connections[0].options;o.onEvent({method:'turn/started',params:{turn:{id:'old'}}});
 const pending=o.onTool({turnId:'old',callId:'x',tool:'get_position',arguments:{}});o.onSpeechStart();send({type:'tool_result',id:'x',result:{status:'success'}});assert.equal((await pending).status,'cancelled');assert.equal(interrupts.length,1);
 send({type:'replay',text:'Я сыграл слоном.'});await tick();assert.deepEqual(connections[0].spoken,['Я сыграл слоном.']);assert.equal(connections.length,1);assert.ok(sent.some(e=>e.type==='clear'));
});
test('Realtime transcript fragments, including a split word, are one durable answer with playback delivery',async t=>{
 const {games,store,g,c}=fixture(t);const {Voice}=await import('../lib/voice.mjs');const voice=new Voice({games,store,publish:()=>{}});Object.assign(c,{mode:'realtime',messages:new Map(),played:new Set(),revision:6});
 await voice.realtimeEvent(c,{type:'assistant',id:'reply',fragment:1,text:'Прин',epoch:0});
 await voice.realtimeEvent(c,{type:'assistant',id:'reply',fragment:2,text:'ял. Я сыграл слоном.',epoch:0});
 await voice.realtimeEvent(c,{type:'assistant',id:'reply',fragment:2,text:'ял. Я сыграл слоном.',epoch:0});
 const chat=games.get(g.id,'owner').chat;assert.equal(chat.length,1);assert.equal(chat[0].text,'Принял. Я сыграл слоном.');assert.equal(chat[0].speech,chat[0].text);
 c.played.add('reply');await voice.realtimeEvent(c,{type:'assistant',id:'reply',fragment:3,text:' Твой ход.',epoch:0});assert.equal(games.get(g.id,'owner').chat[0].delivery,'completed');
});
test('late continuous tool completion cannot send tool protocol into the API baseline after fallback',async t=>{
 const {games,store,g,c,proof}=fixture(t);const {Voice}=await import('../lib/voice.mjs');const voice=new Voice({games,store,publish:()=>{}}),sent=[];Object.assign(c,{mode:'realtime',messages:new Map(),played:new Set(),revision:6,ws:{readyState:1,send:v=>sent.push(JSON.parse(v))}});
 let release;games.engine.run=()=>new Promise(r=>release=r);const pending=voice.realtimeEvent(c,{type:'tool',id:'late',name:'analyze_position',args:{...proof,line:['f1g2']},epoch:0});await tick();await voice.event(c,{type:'mode_fallback',mode:'baseline',message:'API reserve'});release({lines:[]});await pending;assert.equal(c.mode,'baseline');assert.equal(sent.some(e=>e.type==='tool_result'),false);assert.equal(games.get(g.id,'owner').revision,6);
});
test('unconfigured games use continuous voice by default; an explicit baseline preference is kept',t=>{
 const {games,g,store}=fixture(t);const raw=games.get(g.id,'owner');delete raw.voiceMode;store.save(raw,'owner');assert.equal(games.view(g.id,'owner').voiceMode,'realtime');games.settings(g.id,'owner',{voiceMode:'baseline'});assert.equal(games.view(g.id,'owner').voiceMode,'baseline');
});

async function voiceHistoryFixture(t){
 const f=fixture(t),{Voice}=await import('../lib/voice.mjs'),sent=[];
 const voice=new Voice({games:f.games,store:f.store,publish:()=>{}});
 Object.assign(f.c,{mode:'realtime',messages:new Map(),played:new Set(),revision:6,ws:{readyState:1,send:value=>sent.push(JSON.parse(value))}});
 return {...f,voice,sent};
}
test('late Realtime user final precedes the first same-epoch answer without changing old history or delivery',async t=>{
 const {games,g,c,voice,sent}=await voiceHistoryFixture(t);
 games.remember(g.id,'owner','user','Старая реплика.',{id:'historical-user'});
 games.remember(g.id,'owner','assistant','Старый ответ без времени.',{id:'historical-answer',delivery:'completed'});
 const history=games.get(g.id,'owner').chat;
 await voice.realtimeEvent(c,{type:'speaking',id:'reply',epoch:0});c.played.add('reply');
 await voice.realtimeEvent(c,{type:'assistant',id:'reply',text:'Да, слышу.',epoch:0});
 await voice.realtimeEvent(c,{type:'assistant',id:'followup',text:'Продолжай.',epoch:0});
 const answers=games.get(g.id,'owner').chat.slice(2),speechId=c.speechId,messageId=c.messageId;
 await voice.realtimeEvent(c,{type:'transcript',id:'user',text:'Ты меня слышишь?'});
 const chat=games.get(g.id,'owner').chat;
 assert.deepEqual(chat.slice(0,2),history);
 assert.equal(chat[2].role,'user');assert.equal(chat[2].text,'Ты меня слышишь?');
 assert.deepEqual(chat.slice(3),answers);assert.equal(chat[3].delivery,'completed');
 assert.equal(c.speechId,speechId);assert.equal(c.messageId,messageId);
 voice.calls.set('test-device',c);voice.replay('test-device');
 assert.equal(sent.findLast(e=>e.type==='replay').text,'Продолжай.');
});
test('Realtime user final arriving before its answer retains ordinary conversation order',async t=>{
 const {games,g,c,voice}=await voiceHistoryFixture(t);
 await voice.realtimeEvent(c,{type:'transcript',id:'user',text:'Как играть дальше?',epoch:0});
 await voice.realtimeEvent(c,{type:'assistant',id:'reply',text:'Развивай фигуры.',epoch:0});
 assert.deepEqual(games.get(g.id,'owner').chat.map(m=>[m.role,m.text]),[['user','Как играть дальше?'],['assistant','Развивай фигуры.']]);
});
test('interrupted and late old-epoch answers cannot anchor the current user final',async t=>{
 const {games,g,c,voice}=await voiceHistoryFixture(t);
 await voice.realtimeEvent(c,{type:'assistant',id:'old',fragment:1,text:'Старый ответ.',epoch:0});
 await voice.realtimeEvent(c,{type:'speech_started',epoch:1});
 await voice.realtimeEvent(c,{type:'assistant',id:'old',fragment:2,text:' Его прервали.',epoch:0,interrupted:true});
 await voice.realtimeEvent(c,{type:'assistant',id:'current',text:'Слышу новый вопрос.',epoch:1});
 const old=games.get(g.id,'owner').chat[0];
 await voice.realtimeEvent(c,{type:'transcript',id:'new-user',text:'А сейчас?',epoch:1});
 const chat=games.get(g.id,'owner').chat;
 assert.deepEqual(chat[0],old);assert.equal(chat[0].delivery,'interrupted');
 assert.deepEqual(chat.slice(1).map(m=>[m.role,m.text]),[['user','А сейчас?'],['assistant','Слышу новый вопрос.']]);
 // An explicitly stale final is retained without moving it before a new reply.
 await voice.realtimeEvent(c,{type:'transcript',id:'stale-user',text:'Поздняя старая реплика.',epoch:0});
 const after=games.get(g.id,'owner').chat;assert.deepEqual(after.slice(0,3),chat);assert.equal(after[3].text,'Поздняя старая реплика.');
});
test('missing or foreign-game history anchor falls back to append without changing another game',t=>{
 const {games,g}=fixture(t),foreign=games.create('foreign');
 games.remember(foreign.id,'foreign','assistant','Чужой ответ.',{id:'foreign-answer'});
 const before=games.get(foreign.id,'foreign');
 games.remember(g.id,'owner','assistant','Наш прежний ответ.',{id:'own-answer'});
 games.remember(g.id,'owner','user','Новая реплика.',{id:'new-user'},{beforeMessage:'foreign-answer'});
 assert.deepEqual(games.get(g.id,'owner').chat.map(m=>m.id),['own-answer','new-user']);
 assert.deepEqual(games.get(foreign.id,'foreign'),before);
});
