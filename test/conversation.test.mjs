import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from '../lib/store.mjs';
import {Games} from '../lib/games.mjs';
import {boardFor,uci} from '../lib/chess.mjs';
import {validatePlan,parseObject} from '../lib/conversation-contract.mjs';
const tick=()=>new Promise(r=>setImmediate(r));
const baseMoves=['f2f4','d7d5','g1f3','b8c6','g2g3','g8f6'];
const plan=(g,text,values={})=>({version:1,revision:g.revision,intent:'chat',move:null,basis:'none',evidence:'',confirmationId:null,reply:'Обсудим.',speech:'Обсудим.',idea:'Думает о развитии слона.',pending:null,...values});
const move=(g,text,uci='f1g2')=>plan(g,text,{intent:'move',move:uci,basis:'explicit',evidence:text,reply:'',speech:''});
function setup(t,decide=async(g,text)=>move(g,text)){
  const store=new Store(mkdtempSync(tmpdir()+'/buddy-dialog-')+'/db');
  const games=new Games({store,engine:{run:async b=>({lines:[],bestmove:uci(b.moves({verbose:true})[0])})},explorer:{moves:async()=>({moves:[]})},maia:{available:()=>true,choose:async b=>b.moves({verbose:true}).some(m=>uci(m)==='c8g4')?'c8g4':uci(b.moves({verbose:true})[0])},coach:{decide,actionReply:async(g,r)=>({reply:'Твой ход '+r.userMove?.san+'. Я сыграл '+r.buddyMove?.san+'.',speech:'Твой слон на джи два. Я сыграл слоном на джи четыре.'})}});
  const g=games.create('owner');g.moves=[...baseMoves];g.revision=6;store.save(g,'owner');
  t.after(async()=>{await Promise.allSettled([...games.conversation.actions.values()]);store.db.close();});return {store,games,g,c:games.conversation};
}
test('model-directed natural command commits one player and one Buddy move, then renders from receipt',async t=>{
  const {c,g,games}=setup(t);const result=await c.turn(g.id,'owner','. Я хожу Окей, хожу джи два',{id:'chosen'});
  assert.deepEqual(games.get(g.id,'owner').moves.slice(-2),['f1g2','c8g4']);assert.equal(result.revision,8);assert.equal(result.receipt.userMove.san,'Bg2');assert.equal(result.receipt.buddyMove.san,'Bg4');assert.equal(c.row(g.id,'chosen').state,'done');
  const again=await c.turn(g.id,'owner','. Я хожу Окей, хожу джи два',{id:'chosen'});assert.equal(again.duplicate,true);assert.equal(games.get(g.id,'owner').revision,8);
});
test('same id with different words or a foreign owner cannot reuse an operation',async t=>{
  const {c,g,games}=setup(t);await c.turn(g.id,'owner','играю слон g2',{id:'one'});
  await assert.rejects(c.turn(g.id,'other','играю слон g2',{id:'one'}));await assert.rejects(c.turn(g.id,'owner','играю e4',{id:'one'}));assert.equal(games.get(g.id,'owner').revision,8);
});
test('questions, other topics and wait decisions never call move despite coordinate mentions',async t=>{
  const {c,g,games}=setup(t,async(g,text)=>plan(g,text,{intent:text==='подожди'?'wait':'chat',reply:text==='подожди'?'':'Обсуждаем G7.',speech:text==='подожди'?'':'Обсуждаем большую семёрку.',idea:'Обсуждает группу стран.'}));
  for(const text of ['А если g2?','Расскажи про G7','подожди'])await c.turn(g.id,'owner',text);
  assert.equal(games.get(g.id,'owner').revision,6);assert.equal(games.get(g.id,'owner').dialog.idea,'Обсуждает группу стран.');
});
test('bare castling can execute as a semantic decision without command prefix',async t=>{
  const {c,g,games}=setup(t,async(g,text)=>move(g,text,'e1g1'));g.moves.push('f1g2','c8g4');g.revision=8;games.store.save(g,'owner');
  const result=await c.turn(g.id,'owner',', рокировка');assert.equal(result.receipt.userMove.san,'O-O');assert.equal(boardFor(games.get(g.id,'owner')).get('f1').type,'r');
});
test('invalid JSON, unknown actions, missing fields, illegal UCI and action prose fail closed',t=>{
  const {g}=setup(t);assert.throws(()=>parseObject('```json\n{}\n```'));
  for(const bad of [{...move(g,'go'),move:'f1g3'},{...move(g,'go'),intent:'shell'},{...move(g,'go'),extra:true},{...move(g,'go'),reply:'Я уже сходил.'},{...move(g,'go'),evidence:'unspoken'},{...move(g,'go'),revision:5},{...move(g,'go'),revision:6.5}])assert.throws(()=>validatePlan(bad,g,'go'));
});
test('a pending confirmation requires matching id, current revision, legal move and delivered question',async t=>{
  const {c,g,games}=setup(t,async(g,text)=>text==='уточни'?plan(g,text,{intent:'clarify',reply:'Поставить слона на g2?',speech:'Поставить слона на джи два?',pending:{moves:['f1g2']}}):{...move(g,text),basis:'confirmation',confirmationId:g.dialog.pending.id});
  const q=await c.turn(g.id,'owner','уточни',{channel:'voice'});assert.equal(games.get(g.id,'owner').dialog.pending.delivery,'prepared');
  await assert.rejects(c.turn(g.id,'owner','да',{channel:'voice'}));assert.equal(games.get(g.id,'owner').revision,6);
  c.delivery(g.id,'owner',q.message,'completed');await c.turn(g.id,'owner','да',{channel:'voice'});assert.equal(games.get(g.id,'owner').revision,8);assert.equal(games.get(g.id,'owner').dialog.pending,null);
});
test('stale completion after external board change cannot execute',async t=>{
  let release;const {c,g,games}=setup(t,async(g,text)=>new Promise(r=>release=()=>r(move(g,text))));const p=c.turn(g.id,'owner','играю слон g2');await tick();await games.move(g.id,'owner','f1g2',6);release();await assert.rejects(p);assert.equal(games.get(g.id,'owner').revision,7);
});
test('cancelled planning cannot mutate board or emit saved assistant answer',async t=>{
  let release;const {c,g,games}=setup(t,async(g,text)=>new Promise(r=>release=()=>r(move(g,text))));const abort=new AbortController(),p=c.turn(g.id,'owner','играю слон g2',{signal:abort.signal});await tick();abort.abort();release();await assert.rejects(p);assert.equal(games.get(g.id,'owner').revision,6);assert.equal(games.get(g.id,'owner').chat.filter(m=>m.role==='assistant').length,0);
});
test('newer speech supersedes old decision while retaining unfinished user context',async t=>{
  let release;const {c,g,games}=setup(t,async(g,text)=>text==='играю слон g2'?new Promise(r=>release=()=>r(move(g,text))):plan(g,text,{idea:'Отменил ход, думает.'}));
  const old=c.turn(g.id,'owner','играю слон g2');await tick();await c.turn(g.id,'owner','нет, подожди');release();await assert.rejects(old);assert.equal(games.get(g.id,'owner').revision,6);assert.equal(games.get(g.id,'owner').chat.filter(m=>m.role==='user').length,2);
});
test('interruption after commit preserves moves and receipt; retry cannot double action',async t=>{
  const {c,g,games}=setup(t);let release;games.coach.actionReply=()=>new Promise(r=>release=r);
  const abort=new AbortController(),p=c.turn(g.id,'owner','играю слон g2',{id:'durable',signal:abort.signal});await tick();assert.equal(games.get(g.id,'owner').revision,8);abort.abort();release({reply:'Сделано.',speech:'Сделано.'});await assert.rejects(p);assert.equal(c.row(g.id,'durable').state,'committed');assert.equal((await c.turn(g.id,'owner','играю слон g2',{id:'durable'})).duplicate,true);assert.equal(games.get(g.id,'owner').revision,8);
});
test('opponent failure keeps player commit, explains partial success and supports own turn later',async t=>{
  const {c,g,games}=setup(t);games.maia.choose=async()=>{throw Error('temporarily down');};games.coach.actionReply=async(g,r)=>({reply:r.error,speech:r.error});
  const r=await c.turn(g.id,'owner','играю слон g2');assert.equal(r.receipt.userMove.uci,'f1g2');assert.equal(r.receipt.buddyMove,null);assert.equal(games.get(g.id,'owner').revision,7);
  games.coach.decide=async(g,text)=>plan(g,text,{intent:'buddy',reply:'',speech:'',basis:'explicit',evidence:text});games.maia.choose=async()=> 'c8g4';games.coach.actionReply=async()=>({reply:'Я сыграл Bg4.',speech:'Я сыграл слоном на джи четыре.'});await c.turn(g.id,'owner','твой ход');assert.equal(games.get(g.id,'owner').revision,8);
});
test('a chat arriving during asynchronous opponent choice survives board commit',async t=>{
  const {g,games}=setup(t);await games.move(g.id,'owner','f1g2',6);let release;games.maia.choose=()=>new Promise(r=>release=r);const pending=games.opponent(g.id,'owner',7);await tick();games.remember(g.id,'owner','user','Произноси свои ходы.');release('c8g4');await pending;assert.equal(games.get(g.id,'owner').chat.at(-1).text,'Произноси свои ходы.');
});
test('board and receipt commit roll back together if receipt write fails',async t=>{
  const {g,games}=setup(t);await assert.rejects(games.move(g.id,'owner','f1g2',6,{record:()=>{throw Error('disk error');}}));assert.equal(games.get(g.id,'owner').revision,6);
});
test('interrupted answer is marked in model context; stale delivery cannot mark it heard',async t=>{
  const {c,g,games}=setup(t,async(g,text)=>plan(g,text));const r=await c.turn(g.id,'owner','расскажи',{channel:'voice'});c.delivery(g.id,'owner',r.message,'interrupted');c.delivery(g.id,'owner',r.message,'completed');assert.equal(games.get(g.id,'owner').chat.at(-1).delivery,'interrupted');
});
test('restart preserves action receipts and marks unfinished speech unknown',async t=>{
  const {c,g,games}=setup(t,async(g,text)=>plan(g,text));const r=await c.turn(g.id,'owner','расскажи',{id:'restart',channel:'voice'});c.recover();assert.equal(games.get(g.id,'owner').chat.at(-1).delivery,'unknown');assert.equal(c.row(g.id,'restart').state,'done');assert.equal((await c.turn(g.id,'owner','расскажи',{id:'restart'})).duplicate,true);
});
