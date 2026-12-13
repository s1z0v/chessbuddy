// Trace data is private application data. Never record credentials or audio payloads.
import { boardFor } from './chess.mjs';
const secretField=/^(?:authorization|cookie|set-cookie|csrf|x-csrf-token|token|access_token|refresh_token|apiKey|api_key|sdp|audio|delta)$/i;
export function redact(value,key=''){
  if(secretField.test(key))return '[redacted]';
  if(typeof value==='string')return value.replace(/([#?&]invite=)[\w-]+/g,'$1[redacted]').replace(/\bBearer\s+\S+/gi,'Bearer [redacted]').replace(/\bsk-[\w-]{12,}/g,'[redacted]').replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,'[redacted]');
  if(Array.isArray(value))return value.map(v=>redact(v));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,redact(v,k)]));
  return value;
}
export function errorDetails(error){return redact({name:error?.name,code:error?.code,message:error?.message,stack:error?.stack,cause:error?.cause?{name:error.cause.name,code:error.cause.code,message:error.cause.message}:undefined});}
export function tracePosition(game){return {fen:game.fen||boardFor(game).fen(),initialFen:game.initialFen,moves:game.moves,revision:game.revision,color:game.color,rating:game.rating,mode:game.mode,source:game.source};}
