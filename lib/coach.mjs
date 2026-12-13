import {instructionsFor} from './language.mjs';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { AppError, boardFor, publicGame } from './chess.mjs';
import { errorDetails } from './trace.mjs';
import {parseObject,validatePlan,validateReply} from './conversation-contract.mjs';
const conversationInstructions=readFileSync(new URL('../prompts/conversation.md',import.meta.url),'utf8');
const instructions=readFileSync(new URL('../prompts/coach.md',import.meta.url),'utf8');
export function candidateFacts(board){return board.moves({verbose:true}).map(m=>{
  const copy=boardFor({initialFen:board.fen(),moves:[]});copy.move(m);const targets=copy.board().flat().filter(Boolean).filter(p=>p.square!==m.to&&copy.attackers(p.square,m.color).includes(m.to));
  return {san:m.san,uci:m.from+m.to+(m.promotion||''),piece:m.piece,from:m.from,to:m.to,captures:m.captured||null,check:copy.isCheck(),attacks:targets.filter(p=>p.color!==m.color).map(p=>({square:p.square,piece:p.type})),defends:targets.filter(p=>p.color===m.color).map(p=>({square:p.square,piece:p.type}))};
});}
export function lastMoveFacts(game){
  if(!game.moves?.length)return null;
  const previous=boardFor({...game,moves:game.moves.slice(0,-1)});
  return {color:previous.turn(),...candidateFacts(previous).find(m=>m.uci===game.moves.at(-1))};
}
export class Coach {
  constructor(socket=process.env.COACH_SOCKET||'/run/chessbuddy-coach/coach.sock'){
    this.socket=socket;
    this.apiKey=process.env.OPENAI_API_KEY;
    this.model=process.env.CHESSBUDDY_COACH_MODEL||'gpt-5.4-mini';
  }
  async completeViaApi(prompt,signal,{record,mode}){
    const started=Date.now();
    record('coach.requested',{prompt,mode});
    try{
      const timeout=AbortSignal.timeout(40000);
      const response=await fetch('https://api.openai.com/v1/chat/completions',{
        method:'POST',
        headers:{Authorization:'Bearer '+this.apiKey,'Content-Type':'application/json'},
        signal:signal?AbortSignal.any([signal,timeout]):timeout,
        body:JSON.stringify({
          model:this.model,
          messages:[{role:'user',content:prompt}],
          max_completion_tokens:1600,
          ...(mode==='conversation'?{response_format:{type:'json_object'}}:{})
        })
      });
      if(!response.ok)throw new Error('Coach API HTTP '+response.status);
      const result=await response.json();
      const text=result.choices?.[0]?.message?.content;
      if(typeof text!=='string'||!text.trim())throw new Error('Empty coach response');
      record('coach.completed',{ms:Date.now()-started,model:result.model,text});
      return text;
    }catch(error){
      record(signal?.aborted?'coach.cancelled':'coach.failed',{ms:Date.now()-started,error:errorDetails(error)});
      signal?.throwIfAborted();
      throw new AppError('Не получилось получить ответ. Партия и разговор сохранены.',503);
    }
  }
  complete(prompt,signal,{request,record=()=>{},mode='text'}={}){if(this.apiKey)return this.completeViaApi(prompt,signal,{record,mode});const started=Date.now();record('coach.requested',{prompt,mode});return new Promise((resolve,reject)=>{
    let settled=false;const fail=e=>{if(settled)return;settled=true;record(signal?.aborted?'coach.cancelled':'coach.failed',{ms:Date.now()-started,error:errorDetails(e)});if(signal?.aborted)return reject(signal.reason);const error=e instanceof AppError?e:new AppError('Не получилось получить ответ. Партия и разговор сохранены.',503);if(error!==e)error.cause=e;reject(error);};
    const r=http.request({socketPath:this.socket,path:'/complete',method:'POST',headers:{'Content-Type':'application/json',...(request?{'X-ChessBuddy-Request':request}:{})},signal},res=>{
      let raw='';res.setEncoding('utf8');res.on('aborted',()=>fail(new Error('Coach response interrupted')));res.on('data',c=>{raw+=c;if(raw.length>40000)r.destroy(new Error('Coach response exceeds limit'));});res.on('end',()=>{
        if(settled)return;try {const v=JSON.parse(raw);if(res.statusCode!==200){const e=new AppError(v.error||'Не получилось получить ответ.',503);e.code=v.code;e.cause=v.detail;throw e;}if(typeof v.text!=='string'||!v.text.trim())throw new Error('Empty coach response');settled=true;record('coach.completed',{ms:Date.now()-started,model:v.model,text:v.text});resolve(v.text);} catch(e){fail(e);}
      });
    });r.setTimeout(40000,()=>r.destroy(Object.assign(new Error('Coach transport timeout'),{code:'COACH_TIMEOUT'})));r.on('error',fail);r.end(JSON.stringify({prompt,mode}));
  });}
  context(game){const b=boardFor(game),p=publicGame(game);return {fen:b.fen(),revision:game.revision,playerColor:game.color,buddyColor:game.color==='w'?'b':'w',sideToMove:b.turn()===game.color?'Player':'Buddy',turn:b.turn(),status:p.status,commentary:game.commentary||'brief',runtime:{voice:this.apiKey?'OpenAI API transcription and speech. Audio carries no decisions.':'Codex Realtime V3 OAuth / Juniper preferred; automatic voice-only API reserve: gpt-4o-mini-transcribe and gpt-4o-mini-tts / Marin. Audio carries no decisions.',reasoning:this.apiKey?this.model+' via OpenAI API; conversation decisions checked by the chess host':'gpt-6-astra low via OpenClaw OAuth; structured conversational decisions executed by the chess host',moveSelection:game.mode==='human'?'Lichess human frequencies; local Maia; weakened Stockfish if unavailable':game.mode==='chatgpt'?((this.apiKey?this.model:'gpt-6-astra')+' proposes one legal move'):'local weakened Stockfish',analysis:'local Stockfish and chess.js legal/attack facts; exact current board'},lastMoveSource:game.source?{name:game.source.name,detail:game.source.detail}:null,pieces:b.board().flat().filter(Boolean).map(p=>`${p.color}${p.type}@${p.square}`),history:p.history.map(m=>m.san),legal:p.legal.map(m=>({san:m.san,uci:m.uci}))};}
  async reply(game,text,{engine,human,signal,request,record,language}={}){
    return this.complete(`${instructionsFor(instructions,language)}\nCURRENT_POSITION=${JSON.stringify(this.context(game))}\nLAST_MOVE_FACTS=${JSON.stringify(lastMoveFacts(game))}\nCANDIDATE_FACTS=${JSON.stringify(candidateFacts(boardFor(game)))}\nENGINE=${JSON.stringify(engine||null)}\nHUMAN_MOVES=${JSON.stringify(human||null)}\nHISTORY=${JSON.stringify((game.chat||[]).slice(-12))}\nUSER_QUESTION=${JSON.stringify(text)}\nОтветь только пользователю. Обычно 2–3 предложения, до 70 слов; до 160 только по явной просьбе подробного разбора.`,signal,{request,record});
  }
  history(game){const result=[];let size=0;for(const m of [...(game.chat||[])].reverse()){const item={...m,text:m.text.slice(0,2200),speech:undefined};const n=JSON.stringify(item).length;if(size+n>12000||result.length>=24)break;result.unshift(item);size+=n;}return result;}
  conversationContext(game){
    return {CURRENT_POSITION:this.context(game),BOARD_HISTORY:publicGame(game).history.map(m=>m.san),LAST_MOVE_FACTS:lastMoveFacts(game),CANDIDATE_FACTS:candidateFacts(boardFor(game)),DIALOG:{idea:game.dialog?.idea||'',pending:game.dialog?.pending?.revision===game.revision?game.dialog.pending:null},ACTION_HISTORY:game.dialog?.lastAction?[game.dialog.lastAction]:[],CONVERSATION:this.history(game)};
  }
  async decide(game,text,{signal,request,record,engine,human,language}={}){
    const prompt=instructionsFor(conversationInstructions,language)+'\nPHASE=PLAN\n'+JSON.stringify({...this.conversationContext(game),ENGINE:engine||null,HUMAN_MOVES:human||null,USER_UTTERANCE:text});
    let output=await this.complete(prompt,signal,{request,record,mode:'conversation'});
    try{return validatePlan(parseObject(output),game,text);}catch(error){
      if(error.status!==422)throw error;
      record?.('conversation.contract_retry',{rejected:output});signal?.throwIfAborted();
      output=await this.complete(prompt+'\nCONTRACT_REPAIR: Предыдущий JSON отклонён до выполнения любых действий. Верни исправленный PLAN со всеми полями и правильными типами. Не меняй смысл пользователя. Если названный им ход нелегален, intent=clarify/chat, move=null, basis=none; не заменяй его другим ходом. У chat/clarify basis=none; у move/buddy reply/speech пустые. pending только для конкретного вопроса об исполнении и имеет лишь поле moves. Сам вопрос только в reply/speech.\nREJECTED_JSON='+JSON.stringify(output),signal,{request,record,mode:'conversation'});
      return validatePlan(parseObject(output),game,text);
    }
  }
  async actionReply(game,receipt,{signal,request,record,engine,human,language}={}){
    const prompt=instructionsFor(conversationInstructions,language)+'\nPHASE=RESULT\n'+JSON.stringify({...this.conversationContext(game),ENGINE:engine||null,HUMAN_MOVES:human||null,ACTION_RESULT:receipt});
    return validateReply(parseObject(await this.complete(prompt,signal,{request,record,mode:'conversation'})));
  }
  async choose(game,signal){
    const prompt=`Выбери один легальный ход в шахматной тренировке. Играй как любитель около ${game.rating}, не обещай точного рейтинга. Не используй внешние инструменты. CURRENT_POSITION=${JSON.stringify(this.context(game))}. Верни только JSON {"uci":"e2e4"}. Выбери uci строго из legal.`;
    const text=await this.complete(prompt,signal);let v;try{v=JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g,''));}catch{throw new AppError('ChatGPT не выбрал корректный ход. Нажми «Ход партнёра», чтобы повторить.',503);}
    if(!publicGame(game).legal.some(m=>m.uci===v.uci))throw new AppError('ChatGPT предложил нелегальный ход; он отклонён. Можно повторить.',503);return v.uci;
  }
}
