import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {CodexAudio} from '../lib/codex-audio.mjs';

const settle=()=>new Promise(resolve=>setImmediate(resolve));

async function fixture(t){
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100000});
  const events=[],failures=[],releases=[],peers=[];
  const native=new EventEmitter();
  Object.assign(native,{ready:async()=>{},thread:async()=> 'test-thread',rpc:async()=>{},release:async id=>releases.push(id),close:()=>{}});
  const wrtc={
    RTCPeerConnection:class{
      constructor(){this.connectionState='new';this.iceGatheringState='complete';this.channel={readyState:'connecting',close:()=>{this.channel.readyState='closed';this.channel.onclose?.();}};peers.push(this);}
      addTrack(){}
      createDataChannel(){return this.channel;}
      async createOffer(){return {type:'offer',sdp:'test-sdp'};}
      async setLocalDescription(value){this.localDescription=value;}
      async setRemoteDescription(){}
      close(){this.connectionState='closed';this.onconnectionstatechange?.();}
    },
    nonstandard:{RTCAudioSource:class{createTrack(){return {stop:()=>{}};}onData(){}},RTCAudioSink:class{stop(){}}},
  };
  const audio=new CodexAudio(native,{loadWebrtc:async()=>wrtc}),abort=new AbortController();
  t.after(()=>audio.close());
  const opening=audio.connect({mode:'conversation',signal:abort.signal,onEvent:e=>events.push(e),onFailure:e=>failures.push(e)});
  let outcome='pending';opening.then(()=>outcome='ready',()=>outcome='failed');
  await settle();
  const pc=peers[0],channel=pc.channel;
  const connected=()=>{pc.connectionState='connected';pc.onconnectionstatechange?.();};
  const opened=()=>{channel.readyState='open';channel.onopen?.();};
  const started=()=>channel.onmessage?.({data:JSON.stringify({type:'session.started',session:{status:'active',id:'private-session-id'}})});
  return {opening,outcome:()=>outcome,pc,channel,connected,opened,started,events,failures,releases,abort,audio};
}

for(const first of ['connected','opened']){
  test(`native audio waits for both transport components when ${first} arrives first`,async t=>{
    const f=await fixture(t);f.started();
    f[first]();await settle();
    assert.equal(f.outcome(),'pending');
    assert.equal(f.events.some(e=>e.method==='transport/ready'),false);
    t.mock.timers.tick(17999);await settle();
    assert.equal(f.outcome(),'pending');
    f[first==='connected'?'opened':'connected']();
    const session=await f.opening;
    assert.deepEqual(f.events.filter(e=>e.method==='transport/ready'),[{method:'transport/ready',params:{connectionState:'connected',channelState:'open',sessionStarted:true}}]);
    t.mock.timers.tick(20000);await settle();
    assert.equal(f.failures.length,0,'the readiness timeout is cancelled only after both are ready');
    f.connected();f.opened();assert.equal(f.events.filter(e=>e.method==='transport/ready').length,1);
    await session.close();
  });
}

for(const missing of ['connected','opened','started']){
  test(`native audio times out and releases its thread when ${missing} is missing`,async t=>{
    const f=await fixture(t);for(const component of ['connected','opened','started'])if(component!==missing)f[component]();
    t.mock.timers.tick(18000);
    await assert.rejects(f.opening,/WebRTC connect timeout/);
    assert.equal(f.failures.length,1);
    assert.deepEqual(f.releases,['test-thread']);
    assert.equal(f.audio.sessions.size,0);
    assert.equal(f.events.some(e=>e.method==='transport/ready'),false);
  });
}

test('connected native media and open data channel wait for provider session.started',async t=>{
  const f=await fixture(t);f.connected();f.opened();await settle();
  assert.equal(f.outcome(),'pending');
  t.mock.timers.tick(17999);await settle();assert.equal(f.outcome(),'pending');
  f.started();const session=await f.opening;
  assert.deepEqual(f.events.filter(e=>e.method==='transport/session'),[{method:'transport/session',params:{status:'active'}}]);
  assert.equal(JSON.stringify(f.events.filter(e=>e.method.startsWith('transport/'))).includes('private-session-id'),false);
  t.mock.timers.tick(20000);await settle();assert.equal(f.failures.length,0);
  await session.close();
});

test('cancelled native startup ignores queued open, connected, data and close callbacks',async t=>{
  const f=await fixture(t),stale={open:f.channel.onopen,connection:f.pc.onconnectionstatechange,message:f.channel.onmessage,close:f.channel.onclose};
  f.abort.abort();await assert.rejects(f.opening,/closed/);
  const count=f.events.length;
  f.channel.readyState='open';f.pc.connectionState='connected';
  stale.open();stale.connection();stale.message({data:JSON.stringify({type:'session.started'})});stale.close();
  t.mock.timers.tick(20000);await settle();
  assert.equal(f.events.length,count);
  assert.equal(f.failures.length,0);
  assert.deepEqual(f.releases,['test-thread']);
  assert.equal(f.channel.onopen,null);
  assert.equal(f.channel.onclose,null);
});

test('native transport logs only first data type and fails once on provider data error',async t=>{
  const f=await fixture(t);f.connected();f.opened();f.started();await f.opening;
  const message=f.channel.onmessage;
  message({data:JSON.stringify({type:'error',error:{message:'Provider could not start audio. '+ 'x'.repeat(400)}})});
  message({data:JSON.stringify({type:'error',error:{message:'Late duplicate'}})});
  await settle();
  assert.deepEqual(f.events.filter(e=>e.method==='transport/data'),[{method:'transport/data',params:{type:'session.started'}}]);
  assert.equal(f.failures.length,1);
  assert.equal(f.failures[0].message.length,300);
  assert.match(f.failures[0].message,/Provider could not start audio/);
  assert.deepEqual(f.releases,['test-thread']);
});

test('a data channel closing before readiness fails without waiting for timeout',async t=>{
  const f=await fixture(t);f.connected();f.channel.close();
  await assert.rejects(f.opening,/data channel closed/);
  t.mock.timers.tick(20000);await settle();
  assert.equal(f.failures.length,1);
  assert.deepEqual(f.releases,['test-thread']);
});
