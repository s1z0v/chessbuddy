import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {continuousRelay} from '../lib/continuous-relay.mjs';

const settle=()=>new Promise(resolve=>setImmediate(resolve));

async function fixture(t,{earlyAudio=false}={}){
  t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:100000});
  const events=[],failures=[],session={writes:0,closed:0};
  const ws=new EventEmitter();
  Object.assign(ws,{readyState:1,bufferedAmount:0,send:value=>events.push(typeof value==='string'?JSON.parse(value):value),close:()=>{ws.readyState=3;ws.emit('close');}});
  const audio={native:{rpc:async()=>{}},connect:async options=>{
    session.options=options;
    return {write:()=>session.writes++,close:async()=>session.closed++};
  }};
  const relay=continuousRelay(ws,audio,()=>{},error=>failures.push(error));
  t.after(()=>relay.close());
  ws.emit('message',Buffer.from(JSON.stringify({type:'init',context:{position:{revision:8},history:[]}})),false);
  await settle();
  session.options.onSpeechStart();
  session.options.onEvent({method:'data/turn.created',params:{turn:{id:'reply'}}});
  if(earlyAudio)session.options.onAudio(new Int16Array(480).fill(1000));
  session.options.onTranscript({id:'user-turn',text:'Ты меня слышишь?'});
  const advance=async steps=>{
    for(let i=0;i<steps;i++){
      // A healthy browser keeps sending PCM while the provider is silent.
      ws.emit('message',Buffer.alloc(480),true);
      t.mock.timers.tick(5000);
      await settle();
    }
  };
  return {events,failures,session,advance};
}

for(const emptyCompletion of [false,true]){
  test(`continuous ${emptyCompletion?'empty completion':'missing response'} falls back exactly once despite healthy PCM input`,async t=>{
    const {events,failures,session,advance}=await fixture(t);
    if(emptyCompletion)session.options.onEvent({method:'data/turn.done',params:{turn:{id:'reply'}}});
    await advance(7);
    assert.equal(failures.length,0,'allow the existing 35-second response deadline');
    await advance(1);
    assert.equal(failures.length,1);
    assert.match(failures[0].message,/response stalled/);
    assert.equal(session.closed,1);
    assert.ok(session.writes>=8,'input silence must not trip the connection-idle timeout');
    await advance(8);
    session.options.onFailure(Error('late transport failure'));
    await settle();
    assert.equal(failures.length,1,'do not repeatedly switch providers');
    assert.equal(events.filter(event=>event.type==='transcript').length,1,'do not replay the user command');
    assert.equal(events.some(event=>event.type==='tool'),false);
  });
}

test('continuous silent output frames do not count as an audible response',async t=>{
  const {failures,session,advance}=await fixture(t);
  session.options.onAudio(new Int16Array(480));
  await advance(8);
  assert.equal(failures.length,1);
  assert.match(failures[0].message,/response stalled/);
});

test('continuous audible response satisfies the watchdog and keeps the session open',async t=>{
  const {events,failures,session,advance}=await fixture(t);
  await advance(1);
  session.options.onAudio(new Int16Array(480).fill(1000));
  session.options.onEvent({method:'data/turn.done',params:{turn:{id:'reply'}}});
  await advance(16);
  assert.equal(failures.length,0);
  assert.equal(session.closed,0);
  assert.equal(events.filter(event=>event.type==='speaking').length,1);
  assert.equal(events.filter(event=>event.type==='speech_done').length,1);
});

test('continuous audio preceding local transcript settling does not rearm the response watchdog',async t=>{
  const {failures,session,advance}=await fixture(t,{earlyAudio:true});
  session.options.onEvent({method:'data/turn.done',params:{turn:{id:'reply'}}});
  await advance(16);
  assert.equal(failures.length,0);
  assert.equal(session.closed,0);
});

test('an earlier audible reply does not satisfy a new user turn',async t=>{
  const {failures,session,advance}=await fixture(t,{earlyAudio:true});
  session.options.onSpeechStart();
  session.options.onTranscript({id:'second-user-turn',text:'А сейчас слышишь?'});
  session.options.onEvent({method:'data/turn.created',params:{turn:{id:'second-reply'}}});
  await advance(8);
  assert.equal(failures.length,1);
  assert.match(failures[0].message,/response stalled/);
});
