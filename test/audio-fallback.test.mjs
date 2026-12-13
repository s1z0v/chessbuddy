import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import WebSocket from 'ws';
import {AudioFallback} from '../lib/audio-fallback.mjs';
import {ApiAudio,ApiTranscripts,PcmUtterances,pcmWav} from '../lib/api-audio.mjs';
import {createVoiceBroker} from '../scripts/voice-broker.mjs';
const wait=async(fn)=>{for(let i=0;i<100;i++){if(fn())return;await delay(10);}assert.fail('Timeout');};
const session={close:async()=>{}};
test('failed OAuth startup switches once; successful OAuth and user cancellation do not spend API',async()=>{
  let count=0;const api={available:true,connect:async()=>{count++;return session;}};
  const good=new AudioFallback({oauth:{connect:async()=>session},api});await good.connect({});assert.equal(count,0);
  const bad=new AudioFallback({oauth:{connect:async()=>{throw Error('expired');}},api});await bad.connect({});await bad.connect({});assert.equal(count,2);assert.equal(bad.provider('listen'),'api');
  const abort=new AbortController();abort.abort();await assert.rejects(bad.connect({signal:abort.signal}));assert.equal(count,2);
});
test('OAuth hang is bounded and late successful connection is closed',async()=>{
  let closed=false;const oauth={connect:async()=>{await delay(50);return {close:async()=>{closed=true;}};}},api={available:true,connect:async()=>session};
  const f=new AudioFallback({oauth,api,connectMs:15});await f.connect({});assert.equal(f.provider('listen'),'api');await delay(60);assert.ok(closed);
});
test('missing API key fails honestly; shared cooldown preserves OAuth for next healthy call after expiry',async()=>{
  const oauth={connect:async()=>{throw Error('OAuth failed');}};
  await assert.rejects(new AudioFallback({oauth,api:{available:false}}).connect({}),/OAuth failed/);
  const cooldown={until:Date.now()+1000},f=new AudioFallback({oauth,api:{available:true,connect:async()=>session},cooldown});await f.connect({});assert.equal(f.provider('listen'),'api');
  const next=new AudioFallback({oauth:{connect:async()=>session},api:{available:true},cooldown:{until:0}});await next.connect({});assert.equal(next.provider('listen'),'oauth');
});
test('API final transcripts preserve committed order and wait for late self-correction',()=>{
  let now=0;const t=new ApiTranscripts({now:()=>now});
  for(const item_id of ['a','b'])t.event({type:'input_audio_buffer.committed',item_id});
  t.event({type:'conversation.item.input_audio_transcription.completed',item_id:'b',transcript:'нет, только обсуждаю'});now=2000;assert.equal(t.take(),null);
  t.event({type:'conversation.item.input_audio_transcription.completed',item_id:'a',transcript:'Слон на джи два'});now=4000;
  assert.equal(t.take().text,'Слон на джи два нет, только обсуждаю');assert.equal(t.take(),null);
});
test('API TTS reconstructs unaligned little-endian chunks and abort does not report a provider outage',async()=>{
  const audio=[],done=[],fail=[],api=new ApiAudio({apiKey:'test-only',fetchImpl:async()=>({ok:true,body:(async function*(){yield Buffer.from([1]);yield Buffer.from([0,2,0,3]);yield Buffer.from([0]);})()})});
  const abort=new AbortController(),c=await api.connect({mode:'speak',signal:abort.signal,onAudio:s=>audio.push(...s),onDone:t=>done.push(t),onFailure:e=>fail.push(e)});
  await c.say('Точный текст');assert.deepEqual(audio,[1,2,3]);assert.deepEqual(done,['Точный текст']);abort.abort();assert.equal(fail.length,0);await api.close();
});
async function brokerFixture(t,oauth,api){
  const root=mkdtempSync(tmpdir()+'/chess-fallback-test-'),socket=root+'/v.sock',events=[],pcm=[];
  const broker=createVoiceBroker({audio:{native:{ready:async()=>({auth:'oauth'})},close:async()=>{},...oauth},api:{available:true,close:async()=>{},...api},speechIdleMs:120,speechEndMs:20,connectMs:300});
  await new Promise(r=>broker.server.listen(socket,r));const ws=new WebSocket('ws+unix://'+socket+':/audio');ws.on('error',()=>{});ws.on('message',(d,b)=>b?pcm.push(d):events.push(JSON.parse(d.toString())));
  t.after(async()=>{ws.close();await broker.close();rmSync(root,{recursive:true,force:true});});
  await wait(()=>events.some(e=>e.type==='ready'));return {ws,events,pcm};
}
test('speech stall retries only approved text via API on the same call, with no transcript/action replay',async t=>{
  const said=[];
  const f=await brokerFixture(t,{connect:async o=>({...session,write:()=>{},say:async()=>{}})},{connect:async o=>({...session,say:async text=>{said.push(text);o.onAudio(new Int16Array([1000,2000]));o.onDone(text);}})});
  f.ws.send(JSON.stringify({type:'say',id:'reply1',text:'Я сыграл слоном.'}));await wait(()=>f.events.some(e=>e.type==='speech_done'));
  assert.deepEqual(said,['Я сыграл слоном.']);assert.equal(f.events.filter(e=>e.type==='speech_retry').length,1);assert.equal(f.events.filter(e=>e.type==='speech_done').length,1);assert.equal(f.events.filter(e=>e.type==='transcript').length,0);assert.equal(f.events.at(-1).auth,'api');
});
test('microphone outage keeps public socket and ignores late transcript from the failed provider',async t=>{
  let listener;const f=await brokerFixture(t,{connect:async o=>{listener=o;return {...session,write:()=>{}};}},{connect:async()=>({...session,write:()=>{}})});
  listener.onFailure(Error('connection lost'));listener.onTranscript({id:'stale',text:'ходи e4'});await wait(()=>f.events.some(e=>e.type==='reconnected'));
  assert.equal(f.ws.readyState,1);assert.equal(f.events.some(e=>e.type==='transcript'),false);assert.equal(f.events.find(e=>e.type==='reconnected').auth,'api-fallback');
});
test('barge-in during a stalled response cancels without API retry or late speech',async t=>{
  let apiCalls=0;const f=await brokerFixture(t,{connect:async()=>({...session,write:()=>{},say:async()=>{}})},{connect:async()=>{apiCalls++;return session;}});
  f.ws.send(JSON.stringify({type:'say',id:'reply2',text:'Я думаю.'}));await wait(()=>f.events.some(e=>e.type==='speaking'));f.ws.send(JSON.stringify({type:'cancel'}));await delay(300);
  assert.equal(apiCalls,0);assert.equal(f.events.some(e=>e.type==='speech_done'||e.type==='speech_failed'),false);
});
test('partial OAuth audio failure clears old playback and replays approved speech once via API',async t=>{
  const said=[];const f=await brokerFixture(t,{connect:async o=>({...session,write:()=>{},say:async()=>{o.onAudio(new Int16Array([2000]));o.onFailure(Error('output connection lost'));}})},{connect:async o=>({...session,say:async text=>{said.push(text);o.onAudio(new Int16Array([1000]));o.onDone(text);}})});
  f.ws.send(JSON.stringify({type:'say',id:'reply3',text:'Мой ход записан.'}));await wait(()=>f.events.some(e=>e.type==='speech_done'));
  assert.deepEqual(said,['Мой ход записан.']);assert.equal(f.events.filter(e=>e.type==='speaking').length,2);assert.ok(f.events.findIndex(e=>e.type==='speech_retry')<f.events.findLastIndex(e=>e.type==='speaking'));assert.equal(f.events.filter(e=>e.type==='speech_done').length,1);
});

test('reserve microphone ignores silence, keeps pre-roll and groups self-correction until full pause',()=>{
  let now=0;const u=new PcmUtterances({now:()=>now});u.write(new Int16Array(480));now=2000;assert.equal(u.take(),null);
  const first=u.write(new Int16Array(2880).fill(1000));assert.ok(first);now=2600;assert.equal(u.take(),null);
  assert.equal(u.write(new Int16Array(480).fill(1000)),null);now=3900;const result=u.take();assert.equal(result.id,first);assert.equal(result.pcm.length,7680);assert.equal(pcmWav(result.pcm).readUInt32LE(24),24000);assert.equal(u.take(),null);
});

test('microphone click never becomes an API request or transcript',()=>{
  let now=0;const u=new PcmUtterances({now:()=>now});assert.equal(u.write(new Int16Array(480).fill(1000)),null);now=2000;assert.equal(u.take(),null);
});
test('continuous OAuth startup outage falls back to API baseline on the same public transport without replaying commands',async t=>{
 const root=mkdtempSync(tmpdir()+'/chess-continuous-fallback-'),socket=root+'/v.sock',events=[],modes=[];
 const broker=createVoiceBroker({audio:{native:{ready:async()=>({})},connect:async()=>{throw Error('OAuth unavailable');},close:async()=>{}},api:{available:true,close:async()=>{},connect:async o=>{modes.push(o.mode||'listen');return {...session,write:()=>{}};}}});
 await new Promise(r=>broker.server.listen(socket,r));const ws=new WebSocket('ws+unix://'+socket+':/continuous');ws.on('error',()=>{});ws.on('message',(d,b)=>{if(!b)events.push(JSON.parse(d.toString()));});
 t.after(async()=>{ws.close();await broker.close();rmSync(root,{recursive:true,force:true});});await new Promise(r=>ws.once('open',r));ws.send(JSON.stringify({type:'init',context:{position:{revision:8},history:[]}}));await wait(()=>events.some(e=>e.type==='ready'));
 assert.equal(ws.readyState,1);assert.equal(events.find(e=>e.type==='mode_fallback').mode,'baseline');assert.equal(events.find(e=>e.type==='ready').auth,'api-fallback');assert.deepEqual(modes,['listen']);assert.equal(events.some(e=>e.type==='tool'||e.type==='transcript'),false);
});
test('API recognition has no prose hint prompt to echo as fictitious user input',async()=>{
 let called=false;const api=new ApiAudio({apiKey:'test-only',fetchImpl:async(_url,options)=>{called=true;assert.equal(options.body.has('prompt'),false);assert.equal(options.body.get('language'),'ru');return {ok:true,json:async()=>({text:'Ты тут?'})};}}),heard=[];
 const c=await api.connect({onTranscript:t=>heard.push(t.text)});for(let i=0;i<8;i++)c.write(new Int16Array(480).fill(1200));
 try{for(let i=0;i<60&&!heard.length;i++)await delay(50);assert.equal(called,true);assert.deepEqual(heard,['Ты тут?']);}finally{await api.close();}
});
test('continuous input stall enters API immediately and accepts only fresh speech on the same socket',async t=>{
 const root=mkdtempSync(tmpdir()+'/chess-input-stall-'),socket=root+'/v.sock',events=[];let nativeOptions,apiOptions,nativeCalls=0;
 const broker=createVoiceBroker({audio:{native:{ready:async()=>({})},connect:async o=>{nativeCalls++;nativeOptions=o;return {...session,write:()=>{}};},close:async()=>{}},api:{available:true,close:async()=>{},connect:async o=>{apiOptions=o;return {...session,write:()=>{}};}}});
 await new Promise(r=>broker.server.listen(socket,r));const ws=new WebSocket('ws+unix://'+socket+':/continuous');ws.on('error',()=>{});ws.on('message',(d,b)=>{if(!b)events.push(JSON.parse(d.toString()));});
 t.after(async()=>{ws.close();await broker.close();rmSync(root,{recursive:true,force:true});});await new Promise(r=>ws.once('open',r));ws.send(JSON.stringify({type:'init',context:{position:{revision:8},history:[]}}));await wait(()=>events.some(e=>e.type==='ready'));
 nativeOptions.onSpeechStart();nativeOptions.onFailure(Object.assign(Error('OAuth input transcription made no progress'),{code:'VOICE_INPUT_STALLED'}));await wait(()=>events.some(e=>e.type==='ready'&&e.auth==='api-fallback'));
 assert.equal(nativeCalls,1);assert.equal(ws.readyState,1);assert.equal(events.some(e=>e.type==='reconnecting'),false);assert.equal(events.some(e=>e.type==='transcript'),false);assert.match(events.find(e=>e.type==='mode_fallback').message,/Повтори/);
 apiOptions.onSpeechStart();apiOptions.onTranscript({id:'fresh',text:'Ты меня слышишь?',source:'api-final'});await wait(()=>events.some(e=>e.type==='transcript'));assert.deepEqual(events.filter(e=>e.type==='transcript').map(e=>e.id),['fresh']);
});
