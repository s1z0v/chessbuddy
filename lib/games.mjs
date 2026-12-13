import { randomUUID } from 'node:crypto';
import { AppError,boardFor,publicGame,applyMove,sampleHuman,skillFor,uci } from './chess.mjs';
import { errorDetails,tracePosition } from './trace.mjs';
import {Conversation} from './conversation.mjs';
export class Games {
  constructor({store,engine,explorer,coach,maia,publish=()=>{},backgroundAnalysis=false}){Object.assign(this,{store,engine,explorer,coach,maia,publish});this.locks=new Set();this.thinking=new Set();this.analysisCache=new Map();this.backgroundAnalysis=backgroundAnalysis;this.conversation=new Conversation(this);}
  get(id,owner){return this.store.get(id,owner);}
  view(id,owner){return {...publicGame(this.get(id,owner)),thinking:this.thinking.has(id)};}
  save(g,owner){this.store.save(g,owner);this.store.trace('game.saved',{game:g.id,position:tracePosition(g)});this.publish(g.id,'game',this.view(g.id,owner));}
  create(owner,{color='w',rating=1200,mode='human',commentary='brief'}={}){
    if(!['quiet','brief','learning'].includes(commentary)||!['w','b'].includes(color)||![800,1000,1200,1400,1600,1800].includes(rating)||!['human','engine','chatgpt'].includes(mode))throw new AppError('Неверные настройки партии.');
    const g={id:randomUUID(),color,rating,mode,commentary,moves:[],revision:0,chat:[],createdAt:Date.now(),source:null};this.save(g,owner);return this.view(g.id,owner);
  }
  assertRevision(g,revision){if(!Number.isInteger(revision)||g.revision!==revision)throw new AppError('Позиция уже изменилась. Посмотри на обновлённую доску.',409);}
  async locked(id,fn){if(this.locks.has(id))throw new AppError('Дождись завершения текущего действия.',409);this.locks.add(id);try{return await fn();}finally{this.locks.delete(id);}}
  commitBoard(g,owner,proof={}){
    proof.check?.();if(g.dialog)g.dialog.pending=null;
    this.store.db.exec('BEGIN IMMEDIATE');
    try{proof.record?.(g);this.store.save(g,owner);this.store.db.exec('COMMIT');}catch(error){this.store.db.exec('ROLLBACK');throw error;}
    this.store.trace('game.saved',{game:g.id,position:tracePosition(g)});this.publish(g.id,'game',this.view(g.id,owner));
  }
  move(id,owner,move,revision,proof={}){return this.locked(id,async()=>{const g=this.get(id,owner);this.assertRevision(g,revision);const b=boardFor(g);if(b.isGameOver())throw new AppError('Партия завершена.',409);if(b.turn()!==g.color)throw new AppError('Сейчас ход партнёра.',409);const m=applyMove(b,move);g.moves.push(uci(m));g.revision++;g.source=null;this.commitBoard(g,owner,proof);return this.view(id,owner);});}
  async opponent(id,owner,revision,proof={}){return this.locked(id,async()=>{
    const g=this.get(id,owner);this.assertRevision(g,revision);const b=boardFor(g);if(b.isGameOver()||b.turn()===g.color)return this.view(id,owner);
    this.thinking.add(id);this.publish(id,'game',this.view(id,owner));
    try{
      let move,source;
      if(g.mode==='chatgpt'){move=await this.coach.choose(g,AbortSignal.timeout(38000));source={name:'ChatGPT · эксперимент',detail:'Выбор модели; легальность проверена. Рейтинг не измерен.'};}
      else {
        const human=g.mode==='human'?await this.explorer.moves(b,g.rating):null,selected=human?sampleHuman(human.moves):null;
        if(selected){move=selected.uci;source={name:'Ход людей · Lichess',detail:`${selected.percent}% в выборке из ${human.sample.toLocaleString('ru-RU')} партий; фильтр ${human.ratingBucket}`,human};}
        else if(g.mode==='human'&&this.maia?.available(g.rating)){move=await this.maia.choose(b,g.rating);source={name:`Maia ${g.rating} · человеческие ходы`,detail:'Локальная модель, обученная на партиях людей этого уровня. Выбирает вероятный человеческий ход; её сила может быть выше рейтинга обучения.'};}
        else {const result=await this.engine.run(b,{multi:1,skill:skillFor(g.rating),ms:200});move=result.bestmove;source={name:'Stockfish · тренировочный',detail:g.mode==='human'?'Для этого уровня нет модели Maia или выборки Lichess. Использован ослабленный движок.':'Приблизительная сложность; не измеренный человеческий рейтинг.'};}
      }
      // State is locked, and is checked again before committing an asynchronous result.
      const current=this.get(id,owner);this.assertRevision(current,revision);const m=applyMove(b,move);current.moves.push(uci(m));current.revision++;current.source=source;this.commitBoard(current,owner,proof);this.store.trace('opponent.completed',{game:id,position:tracePosition(current)});return this.view(id,owner);
    }catch(e){this.store.trace('opponent.failed',{game:id,error:errorDetails(e)});throw e;
    }finally{this.thinking.delete(id);this.publish(id,'game',this.view(id,owner));if(this.backgroundAnalysis)void this.analyze(id,owner,{background:true}).catch(()=>{});}
  });}
  undo(id,owner,revision){return this.locked(id,async()=>{const g=this.get(id,owner);this.assertRevision(g,revision);if(!g.moves.length)return this.view(id,owner);g.moves.pop();if(g.moves.length&&boardFor(g).turn()!==g.color)g.moves.pop();g.revision++;g.source=null;this.save(g,owner);return this.view(id,owner);});}
  remember(id,owner,role,text,extra={},{beforeMessage}={}){const g=this.get(id,owner),message={role,text,...extra},at=typeof beforeMessage==='string'?g.chat.findIndex(m=>m.id===beforeMessage&&m.role==='assistant'):-1;if(at<0)g.chat.push(message);else g.chat.splice(at,0,message);g.chat=g.chat.slice(-80);this.save(g,owner);}
  settings(id,owner,{commentary,voiceMode}){
    if(commentary!==undefined&&!['quiet','brief','learning'].includes(commentary)||voiceMode!==undefined&&!['baseline','realtime'].includes(voiceMode)||commentary===undefined&&voiceMode===undefined)throw new AppError('Неверные настройки.');
    const g=this.get(id,owner);if(commentary!==undefined)g.commentary=commentary;if(voiceMode!==undefined)g.voiceMode=voiceMode;this.save(g,owner);return this.view(id,owner);
  }

  async analyze(id,owner,trace={}){
    const g=this.get(id,owner),b=boardFor(g),fen=b.fen(),cached=this.analysisCache.get(id);
    if(cached?.revision===g.revision&&cached.fen===fen){const result=await cached.promise;this.store.trace('analysis.reused',{...trace,game:id,revision:g.revision,fen});return result;}
    const started=Date.now();this.store.trace('analysis.started',{...trace,game:id,position:tracePosition(g)});
    const promise=Promise.resolve().then(async()=>{try{const [engine,human]=await Promise.all([this.engine.run(b,{multi:3,ms:450}),this.explorer.moves(b,g.rating)]);const result={revision:g.revision,fen,engine,human};this.store.trace('analysis.completed',{...trace,game:id,ms:Date.now()-started,...result});return result;}catch(e){if(this.analysisCache.get(id)?.promise===promise)this.analysisCache.delete(id);this.store.trace('analysis.failed',{...trace,game:id,error:errorDetails(e)});throw e;}});
    if(this.analysisCache.size>200)this.analysisCache.clear();this.analysisCache.set(id,{revision:g.revision,fen,promise});return promise;
  }
  async describeMove(id,owner,signal,trace={}){
    const g=this.get(id,owner),analysis=await this.analyze(id,owner,trace);
    const question=g.commentary==='learning'?'Ты только что сделал последний ход в CURRENT_POSITION.history. Коротко, от первого лица, объясни проверенную идею своего сделанного хода и одну вещь, которую Сергею стоит проверить. Не выдавай лучший ответ за него. 2 предложения.':'Ты только что сделал последний ход в CURRENT_POSITION.history. Скажи от первого лица, какой ход ты уже сделал, и одну проверенную идею этого хода. Ровно одно короткое предложение; без непроверенных названий дебютов и гамбитов.';
    const reply=await this.coach.reply(g,question,{...analysis,signal,request:trace.request,record:(kind,data)=>this.store.trace(kind,{...trace,game:id,...data})});signal?.throwIfAborted();this.assertRevision(this.get(id,owner),g.revision);this.remember(id,owner,'assistant',reply,{kind:'move'});return reply;
  }
  async chat(id,owner,text,signal,trace={}){
    if(typeof text!=='string'||!text.trim()||text.length>1600)throw new AppError('Напиши вопрос длиной до 1600 символов.');
    const g=this.get(id,owner),started=Date.now();trace={request:randomUUID(),...trace,game:id};const record=(kind,data)=>this.store.trace(kind,{...trace,...data});record('chat.requested',{text,position:tracePosition(g)});
    try{signal?.throwIfAborted();const analysis=await this.analyze(id,owner,trace);signal?.throwIfAborted();
    const reply=await this.coach.reply(g,text,{...analysis,signal,request:trace.request,record});
    signal?.throwIfAborted();
    const current=this.get(id,owner);this.assertRevision(current,g.revision);
    if(!trace.inputSaved)current.chat.push({role:'user',text:text.trim()});current.chat.push({role:'assistant',text:reply});current.chat=current.chat.slice(-80);this.save(current,owner);record('chat.completed',{reply,ms:Date.now()-started,position:tracePosition(current)});return {reply,analysis};
    }catch(e){record(signal?.aborted?'chat.cancelled':'chat.failed',{ms:Date.now()-started,error:errorDetails(e)});throw e;}
  }
}
