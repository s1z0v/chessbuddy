import {randomUUID} from 'node:crypto';
import {AppError,boardFor} from './chess.mjs';
import {validatePlan} from './conversation-contract.mjs';
import {errorDetails,tracePosition} from './trace.mjs';
import {spokenChess} from './spoken-chess.mjs';

export class Conversation {
  constructor(games){
    this.games=games;this.store=games.store;this.active=new Map();this.actions=new Map();this.serial=new Map();
    this.store.db.exec('CREATE TABLE IF NOT EXISTS conversation_turns(game TEXT NOT NULL,turn TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,input TEXT NOT NULL,receipt TEXT,result TEXT,PRIMARY KEY(game,turn))');
  }
  recover(){
    this.store.db.prepare("UPDATE conversation_turns SET state='cancelled' WHERE state='planning'").run();
    for(const row of this.store.db.prepare('SELECT data,owner FROM games').all()){
      const g=JSON.parse(row.data);let changed=false;
      for(const m of g.chat||[])if(['prepared','streaming'].includes(m.delivery)){m.delivery='unknown';changed=true;}
      if(g.dialog?.pending&&['prepared','streaming'].includes(g.dialog.pending.delivery)){g.dialog.pending.delivery='unknown';changed=true;}
      if(changed)this.store.save(g,row.owner);
    }
  }
  row(game,turn){return this.store.db.prepare('SELECT * FROM conversation_turns WHERE game=? AND turn=?').get(game,turn);}
  patch(game,owner,fn){const g=this.games.get(game,owner);fn(g);this.games.save(g,owner);return g;}
  delivery(game,owner,message,status,extra={}){
    if(!message)return;
    const g=this.games.get(game,owner),m=g.chat.find(m=>m.id===message&&m.role==='assistant');if(!m)return;
    // A late completion from cancelled audio cannot overwrite interruption.
    if(m.delivery==='interrupted'&&status==='completed')return;
    Object.assign(m,{delivery:status},extra);
    if(g.dialog?.pending?.id===message)g.dialog.pending.delivery=status;
    this.games.save(g,owner);
    this.store.trace('conversation.delivery',{game,message,status,...extra});
  }
  saveAnswer(game,owner,turn,value,channel,kind='conversation'){
    const message=randomUUID(),g=this.games.get(game,owner),delivery=channel==='voice'?'prepared':'completed';
    g.chat.push({id:message,turn,role:'assistant',text:value.reply,speech:value.speech,revision:g.revision,delivery,kind});g.chat=g.chat.slice(-80);
    if(value.pending)g.dialog.pending={...value.pending,question:value.reply,id:message,revision:g.revision,delivery};
    this.games.save(g,owner);return {...value,message,revision:g.revision};
  }
  async announce(game,owner,signal,trace={}){
    if(this.active.has(game))return null;
    const serial=this.serial.get(game),g=this.games.get(game,owner),history=boardFor(g).history({verbose:true}),last=history.at(-1);
    if(!last||last.color===g.color)return null;
    const receipt={buddyMove:{uci:g.moves.at(-1),san:last.san},afterRevision:g.revision,source:'board'};
    let analysis;try{analysis=await this.games.analyze(game,owner,trace);}catch{}
    const value=await this.games.coach.actionReply(g,receipt,{...analysis,language:trace.language,signal,request:trace.request,record:(kind,data)=>this.store.trace(kind,{...trace,game,...data})});
    signal?.throwIfAborted();this.games.assertRevision(this.games.get(game,owner),g.revision);
    if(this.serial.get(game)!==serial)return null;
    return this.saveAnswer(game,owner,trace.request||randomUUID(),value,'voice','move');
  }
  async turn(game,owner,text,{id=randomUUID(),signal,channel='text',language='ru',session,onAction=()=>{}}={}){
    if(typeof text!=='string'||!text.trim()||text.length>4000||typeof id!=='string'||id.length>180)throw new AppError('Не удалось прочитать реплику.',422);
    text=text.trim();const original=this.games.get(game,owner),existing=this.row(game,id);
    if(existing){
      if(existing.input!==text)throw new AppError('Повторный идентификатор другой реплики.',409);
      this.store.trace('conversation.duplicate',{game,session,turn:id,state:existing.state});
      return {duplicate:true,reply:'',receipt:existing.receipt?JSON.parse(existing.receipt):null};
    }
    this.active.get(game)?.abort.abort();this.serial.set(game,(this.serial.get(game)||0)+1);const abort=new AbortController(),combined=AbortSignal.any([abort.signal,...(signal?[signal]:[])]),token={id,abort};this.active.set(game,token);
    const record=(kind,data)=>this.store.trace(kind,{game,session,request:id,...data});
    const fresh=()=>{combined.throwIfAborted();if(this.active.get(game)!==token)throw new DOMException('Superseded turn','AbortError');};
    this.store.db.prepare('INSERT INTO conversation_turns(game,turn,state,revision,input) VALUES(?,?,?,?,?)').run(game,id,'planning',original.revision,text);
    this.games.remember(game,owner,'user',text,{id,kind:channel,at:Date.now()});
    const started=Date.now();record('conversation.started',{text,channel,position:tracePosition(original)});
    let committed=false;
    try{
      // Finish an already committed board action before interpreting a continuation.
      await this.actions.get(game)?.catch(()=>{});fresh();
      let g=this.games.get(game,owner),analysis;
      try{analysis=await this.games.analyze(game,owner,{session,request:id});}catch(error){record('conversation.analysis_unavailable',{error:errorDetails(error)});}
      fresh();this.games.assertRevision(this.games.get(game,owner),g.revision);
      const plan=validatePlan(await this.games.coach.decide(g,text,{...analysis,language,signal:combined,request:id,record}),g,text);
      fresh();this.games.assertRevision(this.games.get(game,owner),g.revision);
      record('conversation.decision',{plan,revision:g.revision});
      g=this.patch(game,owner,next=>{next.dialog={...next.dialog,idea:plan.idea,pending:plan.intent==='repeat'?next.dialog?.pending:null};});
      let value;
      if(['move','buddy'].includes(plan.intent)){
        fresh();onAction(true);
        const receipt={turn:id,beforeRevision:g.revision,userMove:null,buddyMove:null,afterRevision:g.revision};
        const action=(async()=>{
          if(plan.intent==='move'){
            record('voice.move_requested',{uci:plan.move,revision:g.revision,text});
            const moved=await this.games.move(game,owner,plan.move,g.revision,{check:fresh,record:next=>{
              receipt.userMove={uci:plan.move,san:boardFor(next).history().at(-1)};receipt.afterRevision=next.revision;next.dialog={...next.dialog,lastAction:structuredClone(receipt)};
              this.store.db.prepare('UPDATE conversation_turns SET state=?,receipt=? WHERE game=? AND turn=?').run('committed',JSON.stringify(receipt),game,id);
            }});committed=true;g=this.games.get(game,owner);
          }else fresh();
          // Once the player's action commits, cancellation affects speech only.
          // The opponent still completes against the revision fence.
          try{
            const before=this.games.get(game,owner),next=await this.games.opponent(game,owner,before.revision,{check:committed?undefined:fresh,record:next=>{
              if(next.moves.length>before.moves.length)receipt.buddyMove={uci:next.moves.at(-1),san:boardFor(next).history().at(-1)};
              receipt.afterRevision=next.revision;next.dialog={...next.dialog,lastAction:structuredClone(receipt)};
              this.store.db.prepare('UPDATE conversation_turns SET state=?,receipt=? WHERE game=? AND turn=?').run('committed',JSON.stringify(receipt),game,id);
            }});committed=committed||!!receipt.buddyMove;
          }catch(error){if(!committed)throw error;receipt.error=language==='en'?'I haven’t replied yet.':'Ответный ход пока не выполнен.';record('conversation.opponent_pending',{error:errorDetails(error)});}
          this.store.db.prepare('UPDATE conversation_turns SET receipt=? WHERE game=? AND turn=?').run(JSON.stringify(receipt),game,id);
          record('conversation.action',{receipt,position:tracePosition(this.games.get(game,owner))});return receipt;
        })();this.actions.set(game,action);
        try{await action;}finally{if(this.actions.get(game)===action)this.actions.delete(game);onAction(false);}
        fresh();g=this.games.get(game,owner);
        let after;try{after=await this.games.analyze(game,owner,{session,request:id});}catch{}
        fresh();
        try{value=await this.games.coach.actionReply(g,receipt,{...after,language,signal:combined,request:id,record});}
        catch(error){fresh();record('conversation.comment_failed',{error:errorDetails(error)});const reply=[receipt.userMove?(language==='en'?'You played '+receipt.userMove.san+'.':'Твой ход '+receipt.userMove.san+' внесён.'):'',receipt.buddyMove?(language==='en'?'I played ':'Я сыграл ')+receipt.buddyMove.san+'.':receipt.error].filter(Boolean).join(' ');value={reply,speech:spokenChess(reply,language)};}
        fresh();this.games.assertRevision(this.games.get(game,owner),g.revision);value.receipt=receipt;
      }else if(plan.intent==='wait'){value={reply:'',speech:'',waiting:true};}
      else if(plan.intent==='repeat'){
        const last=[...g.chat].reverse().find(m=>m.role==='assistant');
        value=last?{reply:last.text,speech:last.speech||spokenChess(last.text,language),replayOf:last.id,pending:g.dialog?.pending?.id===last.id?{moves:g.dialog.pending.moves}:null}:language==='en'?{reply:'Nothing to repeat yet.',speech:'Nothing to repeat yet.'}:{reply:'Пока нечего повторить.',speech:'Пока нечего повторить.'};
      }else value={reply:plan.reply,speech:plan.speech,pending:plan.pending};
      fresh();
      if(value.reply)value=this.saveAnswer(game,owner,id,value,channel);
      this.store.db.prepare('UPDATE conversation_turns SET state=?,result=? WHERE game=? AND turn=?').run('done',JSON.stringify(value),game,id);
      record('conversation.completed',{intent:plan.intent,result:value,ms:Date.now()-started});return value;
    }catch(error){
      // Preserve an atomically committed action receipt through any later failure.
      this.store.db.prepare("UPDATE conversation_turns SET state=CASE WHEN receipt IS NOT NULL THEN 'committed' ELSE ? END WHERE game=? AND turn=?").run(combined.aborted?'cancelled':'failed',game,id);
      record(combined.aborted?'conversation.cancelled':'conversation.failed',{committed,ms:Date.now()-started,error:errorDetails(error)});throw error;
    }finally{if(this.active.get(game)===token)this.active.delete(game);}
  }
}
