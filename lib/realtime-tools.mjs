import {randomUUID} from 'node:crypto';
import {AppError,boardFor,publicGame,applyMove,uci} from './chess.mjs';
import {lastMoveFacts} from './coach.mjs';
const object=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const revision={type:'integer'},token={type:'string'},move={type:'string'};
export const realtimeTools=[
 {name:'get_position',description:'Read authoritative board, whose turn it is, history, legal UCI moves and an execution token. Read once before each position-dependent task.',inputSchema:object({})},
 {name:'analyze_position',description:'Analyze a hypothetical legal UCI line on a copy of the current board, or [] for the current board. For a question about a specific move, include that move in line even if it is not a top engine choice. Never changes the game. Scores are from the returned side-to-move perspective.',inputSchema:object({revision,token,line:{type:'array',items:{type:'string'},maxItems:12}})},
 {name:'human_moves',description:'Read likely human moves from Lichess/Maia for this exact position; does not change the board.',inputSchema:object({revision,token})},
 {name:'play_move',description:'Execute an unambiguous CURRENT user command to play a legal UCI move, then let Buddy reply. NEVER for a question, hypothesis, thinking aloud or ambiguous fragment. Clarify ambiguity in speech first. Record the exact current user request.',inputSchema:object({revision,token,move,userRequest:{type:'string'}})},
 {name:'play_buddy',description:'Play Buddy’s move only when it is Buddy’s turn and the user asks Buddy to move. Server chooses Maia/configured strength.',inputSchema:object({revision,token,userRequest:{type:'string'}})}
].map(t=>({type:'function',deferLoading:false,...t}));
export function realtimeContext(coach,g){const context=coach.context(g);return {...context,runtime:{...context.runtime,voice:'One continuous Codex Realtime V3 OAuth / Juniper conversation. Voice model selected by server; public model ID not exposed. Hears and speaks directly in the same session.',reasoning:'Voice manages ordinary conversation. Chess tools are delegated through native Codex gpt-6-astra low, then their verified results return to the same voice session. No mandatory separate reader.'}};}
export class RealtimeActions {
 constructor(games){this.games=games;this.store=games.store;this.store.db.exec('CREATE TABLE IF NOT EXISTS realtime_operations(game TEXT NOT NULL,call TEXT NOT NULL,request TEXT NOT NULL,receipt TEXT NOT NULL,PRIMARY KEY(game,call))');}
 position(c){
  const g=this.games.get(c.game,c.owner);
  if(!c.positionToken||c.positionToken.epoch!==c.epoch||c.positionToken.revision!==g.revision)c.positionToken={id:randomUUID(),epoch:c.epoch,revision:g.revision};
  return {...realtimeContext(this.games.coach,g),token:c.positionToken.id,lastMoveFacts:lastMoveFacts(g),voiceMode:'continuous OAuth conversation; native backing Codex gpt-6-astra low; voice model selected by server, public ID not exposed'};
 }
 async execute(c,{id,name,args,epoch}){
  const g=this.games.get(c.game,c.owner),spec=realtimeTools.find(t=>t.name===name);
  if(!spec||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length!==spec.inputSchema.required.length||spec.inputSchema.required.some(k=>{const type=spec.inputSchema.properties[k].type;return type==='array'?!Array.isArray(args[k]):type==='integer'?!Number.isInteger(args[k]):typeof args[k]!==type;}))throw new AppError('Неверная шахматная команда.',422);
  const call=c.id+':'+id,request=JSON.stringify({name,args});
  const old=this.store.db.prepare('SELECT request,receipt FROM realtime_operations WHERE game=? AND call=?').get(c.game,call);
  if(old){if(old.request!==request)throw new AppError('Конфликт повторного запроса.',409);return {...JSON.parse(old.receipt),duplicate:true};}
  const fresh=()=>{if(c.closing||c.abort.signal.aborted||epoch!==c.epoch)throw new AppError('Запрос отменён новой репликой. Не озвучивай старый результат.',409);};fresh();
  if(name==='get_position')return this.position(c);
  const check=()=>{fresh();const current=this.games.get(c.game,c.owner);this.games.assertRevision(current,args.revision);if(c.positionToken?.id!==args.token||c.positionToken.epoch!==c.epoch)throw new AppError('Сначала получи актуальную позицию.',409);};check();
  if(name==='analyze_position'){
   if(args.line.length>12||args.line.some(m=>typeof m!=='string'||m.length>5))throw new AppError('Вариант слишком длинный или неверный.',422);
   if(!args.line.length){const result=await this.games.analyze(c.game,c.owner,{session:c.id,request:call});check();return {status:'current',hypothetical:false,line:[],...result};}
   const b=boardFor(g),line=[];for(const move of args.line){if(!b.moves({verbose:true}).some(m=>uci(m)===move))throw new AppError('Вариант содержит нелегальный ход. Реальная партия не изменена.',422);const m=applyMove(b,move);line.push({uci:uci(m),san:m.san});}
   const engine=await this.games.engine.run(b,{multi:3,ms:450});check();return {status:'current',revision:g.revision,hypothetical:true,baseFen:boardFor(g).fen(),fen:b.fen(),turn:b.turn(),line,engine};
  }
  if(name==='human_moves'){
   const b=boardFor(g),human=await this.games.explorer.moves(b,g.rating);check();
   if(human?.moves?.length)return {revision:g.revision,source:'Lichess',...human};
   const selected=this.games.maia?.available(g.rating)?await this.games.maia.choose(b,g.rating):null;check();return {revision:g.revision,source:selected?'Maia':'unavailable',candidate:selected};
  }
  if(!args.userRequest.trim()||args.userRequest.length>1600)throw new AppError('Не указана текущая команда пользователя.',422);
  if(name==='play_move'&&!publicGame(g).legal.some(m=>m.uci===args.move))throw new AppError('Ход нелегален.',422);
  if(name==='play_buddy'&&boardFor(g).turn()===g.color)throw new AppError('Сейчас ход игрока.',409);
  const receipt={status:'pending',beforeRevision:g.revision,userMove:null,buddyMove:null};let committed=false;
  const record=next=>{receipt.revision=next.revision;this.store.db.prepare('INSERT INTO realtime_operations VALUES(?,?,?,?) ON CONFLICT(game,call) DO UPDATE SET receipt=excluded.receipt').run(c.game,call,request,JSON.stringify(receipt));};
  c.moving=true;
  try{
   if(name==='play_move'){
    await this.games.move(c.game,c.owner,args.move,args.revision,{check,record:next=>{receipt.userMove=next.moves.at(-1);record(next);}});committed=true;
   }
   const current=this.games.get(c.game,c.owner);
   try{await this.games.opponent(c.game,c.owner,current.revision,{check:committed?undefined:fresh,record:next=>{receipt.buddyMove=next.moves.at(-1);record(next);}});}
   catch(e){if(!committed)throw e;receipt.error='Твой ход сохранён, мой ответ пока не выполнен.';}
   receipt.status=receipt.error?'partial':'completed';receipt.position=this.position(c);receipt.lastMoveFacts=lastMoveFacts(this.games.get(c.game,c.owner));record(this.games.get(c.game,c.owner));return receipt;
  }finally{c.moving=false;c.revision=this.games.get(c.game,c.owner).revision;c.moveCount=this.games.get(c.game,c.owner).moves.length;}
 }
}
