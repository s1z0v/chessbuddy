import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Store } from '../lib/store.mjs';
import { Games } from '../lib/games.mjs';
import { Coach } from '../lib/coach.mjs';
import { Voice } from '../lib/voice.mjs';
const temp=()=>mkdtempSync(`${tmpdir()}/chessbuddy-trace-`);
test('private trace survives reopen, records exact positions and redacts credentials',()=>{
  const dir=temp(),path=`${dir}/db.sqlite`;let s=new Store(path);
  const g=new Games({store:s}),game=g.create('a');
  s.trace('fixture',{game:game.id,authorization:'Bearer secret',token:'secret',sdp:'private',message:'https://chess.example/chess/#invite=private-link Bearer abc.def'});
  s.db.close();s=new Store(path);const rows=s.db.prepare('SELECT kind,data FROM trace_events ORDER BY seq').all();
  assert.equal(JSON.parse(rows[0].data).position.fen,game.fen);assert.equal(rows[1].data.includes('private-link'),false);assert.equal(rows[1].data.includes('abc.def'),false);assert.equal(rows[1].data.includes('secret'),false);s.db.close();rmSync(dir,{recursive:true});
});
test('coach transport cancellation stays a cancellation and never becomes an outage',async()=>{
  const dir=temp(),socket=`${dir}/coach.sock`,events=[];let received;
  const ready=new Promise(r=>received=r),server=http.createServer((req,res)=>{req.resume();received();});
  await new Promise(r=>server.listen(socket,r));const abort=new AbortController();
  try{const pending=new Coach(socket).complete('A bounded test question for cancellation',abort.signal,{record:(kind,data)=>events.push({kind,data})});await ready;abort.abort();await assert.rejects(pending,e=>e.name==='AbortError');assert.ok(events.some(e=>e.kind==='coach.cancelled'));assert.equal(events.some(e=>e.kind==='coach.failed'),false);}
  finally{server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(dir,{recursive:true});}
});
test('voice trace joins transcript, board analysis, coach result and unexpected error',async()=>{
  const dir=temp(),store=new Store(`${dir}/db.sqlite`),coach={decide:async g=>({version:1,revision:g.revision,intent:'chat',move:null,basis:'none',evidence:'',confirmationId:null,reply:'Проверь безопасность короля.',speech:'Проверь безопасность короля.',idea:'Безопасность короля',pending:null})};
  const games=new Games({store,coach,engine:{run:async()=>({lines:[]})},explorer:{moves:async()=>({moves:[]})}}),g=games.create('a'),sent=[];
  const voice=new Voice({games,store,publish:()=>{}}),c={id:'session-test',game:g.id,owner:'a',epoch:0,revision:0,turns:0,abort:new AbortController(),ws:{readyState:1,send:s=>sent.push(JSON.parse(s))}};
  await voice.event(c,{type:'transcript',text:'Какой план?'});
  const rows=store.db.prepare('SELECT kind,game,session,request,data FROM trace_events ORDER BY seq').all();
  const request=rows.find(r=>r.kind==='voice.transcript').request;
  assert.ok(rows.some(r=>r.kind==='voice.transcript'&&JSON.parse(r.data).text==='Какой план?'));
  assert.ok(rows.some(r=>r.kind==='analysis.completed'&&r.request===request&&r.session==='session-test'&&JSON.parse(r.data).fen===g.fen));
  assert.ok(rows.some(r=>r.kind==='conversation.completed'&&JSON.parse(r.data).result.reply.includes('короля')));
  coach.decide=async()=>{throw new TypeError('Fixture unexpected coach error');};
  await voice.event(c,{type:'transcript',text:'А теперь?'});
  const error=JSON.parse(store.db.prepare("SELECT data FROM trace_events WHERE kind='voice.turn_failed'").get().data).error;
  assert.equal(error.name,'TypeError');assert.match(error.stack,/Fixture unexpected/);store.db.close();rmSync(dir,{recursive:true});
});
