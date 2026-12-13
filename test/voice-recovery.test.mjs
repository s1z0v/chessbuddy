import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import WebSocket from 'ws';
import {Store} from '../lib/store.mjs';
import {Games} from '../lib/games.mjs';
import {Coach,lastMoveFacts} from '../lib/coach.mjs';
import {Voice} from '../lib/voice.mjs';
import {createApp} from '../server.mjs';
const db=()=>new Store(mkdtempSync(tmpdir()+'/chessbuddy-recovery-')+'/db');
test('voice uses a partial daily remainder, never overreserves, and refunds that reservation',()=>{
  const store=db(),max=3600000;store.reserveVoice(2500000,max);
  const r=store.reserveVoiceUpTo(1200000,max);assert.equal(r.ms,1100000);
  assert.throws(()=>store.reserveVoiceUpTo(1200000,max),/лимит/);
  store.refundVoice(r.day,r.ms-60000);assert.equal(store.reserveVoiceUpTo(1200000,max).ms,1040000);store.db.close();
});
test('sound reset preserves all moves, words and commentary preference; replay uses saved answer',async()=>{
  const store=db(),games=new Games({store}),g=games.create('a'),voice=new Voice({store,games,publish:()=>{}});
  await games.move(g.id,'a','e4',0);games.remember(g.id,'a','user','Я думаю о центре.');games.remember(g.id,'a','assistant','Я отвечаю е пять.');games.settings(g.id,'a',{commentary:'learning'});
  const before=games.get(g.id,'a');await voice.reset(g.id,'a');assert.deepEqual(games.get(g.id,'a'),before);
  const sent=[],c={id:'replay',game:g.id,owner:'a',epoch:0,ws:{readyState:1,send:s=>sent.push(JSON.parse(s))}};voice.calls.set('dev',c);voice.replay('dev');assert.equal(sent.find(e=>e.type==='say').text,'Я отвечаю е пять.');assert.deepEqual(games.get(g.id,'a'),before);store.db.close();
});
test('Buddy sees its own side, current turn and actual runtime on every position',()=>{
  const context=new Coach().context({moves:['e2e4'],color:'w',revision:1,mode:'human',rating:1200});assert.equal(context.buddyColor,'b');assert.equal(context.sideToMove,'Buddy');assert.match(context.runtime.reasoning,/gpt-6-astra/);assert.equal(context.history[0],'e4');
});
test('commentary receives verified attacks from the move Buddy actually made',()=>{
  const facts=lastMoveFacts({color:'w',moves:['f2f4','d7d5','g1f3','b8c6','g2g3','g8f6','f1g2','c8g4']});
  assert.equal(facts.color,'b');assert.equal(facts.san,'Bg4');assert.ok(facts.attacks.some(p=>p.square==='f3'&&p.piece==='n'));assert.ok(!facts.attacks.some(p=>p.square==='d1'));
});
test('background analysis is reused only for the same exact revision',async()=>{
  let n=0;const store=db(),games=new Games({store,engine:{run:async()=>{n++;return {lines:[]};}},explorer:{moves:async()=>({moves:[]})}}),g=games.create('a');
  await Promise.all([games.analyze(g.id,'a'),games.analyze(g.id,'a')]);assert.equal(n,1);await games.move(g.id,'a','e4',0);const fresh=await games.analyze(g.id,'a');assert.equal(n,2);assert.equal(fresh.revision,1);store.db.close();
});
test('audio WebSocket rejects anonymous and cross-origin requests',async()=>{
  const store=db(),app=createApp({store,origin:'http://localhost:3099'});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const url='ws://127.0.0.1:'+app.server.address().port+'/chess/api/games/11111111-1111-1111-1111-111111111111/voice-stream';
  const rejected=origin=>new Promise((resolve,reject)=>{const ws=new WebSocket(url,{origin});ws.on('unexpected-response',(_,res)=>{res.resume();ws.terminate();resolve(res.statusCode);});ws.on('open',()=>{ws.close();reject(Error('Unexpected audio access'));});ws.on('error',()=>{});});
  try{assert.equal(await rejected('https://evil.example'),403);assert.equal(await rejected('http://localhost:3099'),401);}finally{await new Promise(r=>app.server.close(r));store.db.close();}
});
