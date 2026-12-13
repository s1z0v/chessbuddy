import {AppError,boardFor,publicGame} from './chess.mjs';
const intents=new Set(['chat','move','buddy','clarify','wait','repeat']);
const fields=['version','revision','intent','move','basis','evidence','confirmationId','reply','speech','idea','pending'];
const invalid=()=>{throw new AppError('Не удалось однозначно понять реплику. Повтори её, пожалуйста.',422);};
export function parseObject(text){try{const v=JSON.parse(text);if(v&&typeof v==='object'&&!Array.isArray(v))return v;}catch{}return invalid();}
export function validateReply(v){
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!['reply','speech'].includes(k)))return invalid();
  for(const k of ['reply','speech'])if(typeof v[k]!=='string'||!v[k].trim()||v[k].length>3500)return invalid();
  return {reply:v.reply.trim(),speech:v.speech.trim()};
}
// Syntax/state guards only. Language interpretation belongs to the model.
export function validatePlan(v,game,text){
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==fields.length||fields.some(k=>!(k in v))||v.version!==1||!intents.has(v.intent))return invalid();
  if(!Number.isInteger(v.revision)||v.revision!==game.revision)throw new AppError('Позиция изменилась. Повтори решение для новой доски.',409);
  for(const k of ['evidence','reply','speech','idea'])if(typeof v[k]!=='string'||v[k].length>(k==='idea'?700:3500))return invalid();
  if(!['none','explicit','confirmation'].includes(v.basis)||!(v.confirmationId===null||typeof v.confirmationId==='string'))return invalid();
  const action=['move','buddy'].includes(v.intent),legal=publicGame(game).legal;
  if(action){
    if(v.reply||v.speech||v.pending!==null||!v.evidence.trim()||!text.includes(v.evidence))return invalid();
    if(boardFor(game).isGameOver())throw new AppError('Партия уже завершена.',409);
    if(v.intent==='move'){
      if(boardFor(game).turn()!==game.color)throw new AppError('Я ещё не сделал свой ответный ход.',409);
      if(!legal.some(m=>m.uci===v.move))return invalid();
      if(v.basis==='confirmation'){
        const p=game.dialog?.pending;
        if(!p||p.id!==v.confirmationId||p.revision!==game.revision||p.delivery!=='completed'||!p.moves.includes(v.move))return invalid();
      }else if(v.basis!=='explicit'||v.confirmationId!==null)return invalid();
    }else if(v.move!==null||v.basis!=='explicit'||v.confirmationId!==null||boardFor(game).turn()===game.color)return invalid();
  }else{
    if(v.move!==null||v.basis!=='none'||v.confirmationId!==null)return invalid();
    if(['chat','clarify'].includes(v.intent))validateReply({reply:v.reply,speech:v.speech});
    else if(v.reply||v.speech)return invalid();
    if(v.pending!==null){
      const p=v.pending;
      if(v.intent!=='clarify'||!p||Object.keys(p).join(',')!=='moves'||!Array.isArray(p.moves)||!p.moves.length||p.moves.length>4||new Set(p.moves).size!==p.moves.length||p.moves.some(m=>!legal.some(l=>l.uci===m)))return invalid();
    }
  }
  return v;
}
