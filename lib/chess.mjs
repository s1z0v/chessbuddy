import { Chess } from 'chess.js';
import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';

export class AppError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
export const uci = m => m.from + m.to + (m.promotion || '');
export function uciPosition(board){const history=board.history({verbose:true});return history.length?'position fen '+history[0].before+' moves '+history.map(uci).join(' '):'position fen '+board.fen();}
export function boardFor(game) { const b = new Chess(game.initialFen); for (const m of game.moves) b.move(m); return b; }
export function applyMove(board, value) {
  if (typeof value !== 'string' || value.length > 20) throw new AppError('Не понял ход. Укажи, например, e2e4.');
  try { return board.move(value.trim()); } catch { throw new AppError('Этот ход сейчас невозможен. Выбери другой.', 422); }
}
export function publicGame(game) {
  const b = boardFor(game);
  return { ...game, voiceMode:game.voiceMode||'realtime', fen: b.fen(), turn: b.turn(), legal: b.moves({verbose:true}).map(m=>({from:m.from,to:m.to,promotion:m.promotion,san:m.san,uci:uci(m)})),
    history: b.history({verbose:true}).map(m=>({san:m.san,from:m.from,to:m.to,color:m.color})), pgn: b.pgn(),
    status: b.isCheckmate() ? 'checkmate' : b.isStalemate() ? 'stalemate' : b.isThreefoldRepetition() ? 'repetition' : b.isInsufficientMaterial() ? 'insufficient' : b.isDraw() ? 'draw' : b.isCheck() ? 'check' : 'playing',
    over: b.isGameOver() };
}

// One bounded, isolated UCI process per request. A global queue bounds CPU use.
export class Engine {
  constructor(path = process.env.STOCKFISH_PATH || '/usr/games/stockfish') { this.path=path; this.tail=Promise.resolve(); this.pending=0; }
  run(board, { multi=3, skill=null, ms=300 }={}) {
    if (this.pending >= 8) return Promise.reject(new AppError('Движок занят. Попробуй ещё раз.',429));
    this.pending++;
    const job=this.tail.then(()=>this.search(board, {multi,skill,ms}));
    this.tail=job.catch(()=>{}).finally(()=>this.pending--); return job;
  }
  search(board,{multi,skill,ms}) { return new Promise((resolve,reject)=>{
    if (board.isGameOver()) return resolve({bestmove:null,lines:[]});
    const p=spawn(this.path,[],{stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin'}}); let buffer='', done=false, stage=0; const lines=new Map();
    const finish=(err,result)=>{if(done)return;done=true;clearTimeout(timer);p.kill('SIGKILL');err?reject(err):resolve(result);};
    const timer=setTimeout(()=>finish(new AppError('Stockfish не ответил вовремя.',503)),5000);
    p.on('error',()=>finish(new AppError('Stockfish временно недоступен.',503)));
    p.on('exit',()=>{if(!done)finish(new AppError('Stockfish остановился.',503));});
    const send=s=>{if(!done&&p.stdin.writable)p.stdin.write(s+'\n');};
    p.stdin.on('error',()=>{});
    p.stdout.on('data',chunk=>{buffer+=chunk; if(buffer.length>262144)return finish(new AppError('Ошибка движка.',503)); let i;
      while((i=buffer.indexOf('\n'))>=0){const s=buffer.slice(0,i).trim();buffer=buffer.slice(i+1);
        if(s==='uciok'&&stage===0){stage=1;send('setoption name Threads value 1');send('setoption name Hash value 32');send(`setoption name MultiPV value ${multi}`);if(skill!==null)send(`setoption name Skill Level value ${skill}`);send('isready');}
        else if(s==='readyok'&&stage===1){stage=2;send('ucinewgame');send(uciPosition(board));send(`go movetime ${ms}`);}
        else if(s.startsWith('info ')&&s.includes(' pv ')){
          const score=s.match(/ score (cp|mate) (-?\d+)/),pv=s.split(' pv ')[1]?.trim().split(' '),rank=Number(s.match(/ multipv (\d+)/)?.[1]||1),depth=Number(s.match(/ depth (\d+)/)?.[1]||0);
          if(!score||!pv||s.includes('bound'))continue;
          const copy=new Chess(board.fen()),san=[],moves=[];
          for(const move of pv.slice(0,8)){try {const m=copy.move(move);san.push(m.san);moves.push(uci(m));}catch{break;}}
          if(moves.length)lines.set(rank,{rank,depth,cp:score[1]==='cp'?Number(score[2]):null,mate:score[1]==='mate'?Number(score[2]):null,pov:board.turn(),san,moves});
        } else if(s.startsWith('bestmove ')){
          const bestmove=s.split(' ')[1];if(!board.moves({verbose:true}).some(m=>uci(m)===bestmove))return finish(new AppError('Движок вернул некорректный ход.',503));
          finish(null,{bestmove,lines:[...lines.values()].sort((a,b)=>a.rank-b.rank),source:'Stockfish',budgetMs:ms});
        }
      }
    });send('uci');
  }); }
}

export class Explorer {
  constructor(fetchImpl=fetch,token=process.env.LICHESS_TOKEN){this.fetch=fetchImpl;this.token=token;this.cache=new Map();this.tail=Promise.resolve();this.cooldown=0;}
  async moves(board,rating){
    if(!this.token)return {moves:[],reason:'Lichess требует подключения аккаунта. Используется локальная модель.'};
    const bucket=rating<=1200?1200:rating<=1400?1400:rating<=1600?1600:1800;
    const fen=board.fen(), key=fen.split(' ').slice(0,4).join(' ')+'|'+bucket;
    const cached=this.cache.get(key);if(cached&&cached.until>Date.now())return cached.data;
    if(Date.now()<this.cooldown)return {moves:[],reason:'Lichess временно недоступен'};
    const job=this.tail.then(async()=>{
      const again=this.cache.get(key);if(again&&again.until>Date.now())return again.data;
      if(Date.now()<this.cooldown)return {moves:[],reason:'Lichess временно недоступен'};
      try {
        const q=new URLSearchParams({variant:'standard',speeds:'rapid,classical',ratings:String(bucket),fen,moves:'12',topGames:'0',recentGames:'0'});
        const r=await this.fetch('https://explorer.lichess.org/lichess?'+q,{signal:AbortSignal.timeout(2200),headers:{'User-Agent':'ChessBuddy/0.1 (personal chess trainer)',Authorization:`Bearer ${this.token}`},redirect:'error'});
        if(!r.ok)throw Error(String(r.status)); const raw=await r.json(), legal=new Set(board.moves({verbose:true}).map(uci));
        const moves=(raw.moves||[]).filter(m=>legal.has(m.uci)).map(m=>({uci:m.uci,san:m.san,games:m.white+m.draws+m.black,white:m.white,draws:m.draws,black:m.black}));
        const total=moves.reduce((n,m)=>n+m.games,0),data={moves:moves.map(m=>({...m,percent:total?Math.round(m.games/total*100):0})),sample:total,ratingBucket:bucket,source:'Lichess rapid + classical',opening:raw.opening?.name||null};
        if(this.cache.size>512)this.cache.delete(this.cache.keys().next().value); this.cache.set(key,{until:Date.now()+3600000,data});return data;
      } catch {this.cooldown=Date.now()+60000;return {moves:[],reason:'Нет связи с базой Lichess'};}
    });this.tail=job.catch(()=>{});return job;
  }
}
export function sampleHuman(moves){const total=moves.reduce((n,m)=>n+m.games,0);if(!Number.isSafeInteger(total)||total<20)return null;let pick=randomInt(total);for(const m of moves){pick-=m.games;if(pick<0)return m;}return moves.at(-1);}
export const skillFor=rating=>Math.max(0,Math.min(12,Math.round((rating-800)/100)));

export class Maia {
  constructor(path=process.env.MAIA_PATH||'/opt/chessbuddy/lc0-build/lc0',weights=process.env.MAIA_WEIGHTS||'/opt/chessbuddy/maia'){this.path=path;this.weights=weights;this.busy=false;}
  available(rating){return rating>=1100&&existsSync(this.path)&&existsSync(`${this.weights}/maia-${rating}.pb.gz`);}
  choose(board,rating){if(!this.available(rating))throw new AppError('Модель Maia этого уровня не установлена.',503);if(this.busy)throw new AppError('Maia занята.',429);this.busy=true;
    return new Promise((resolve,reject)=>{
      const p=spawn(this.path,[`--weights=${this.weights}/maia-${rating}.pb.gz`,'--backend=blas','--threads=1','--minibatch-size=1','--nncache=0'],{stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});let buffer='',stage=0,done=false;
      const finish=(err,value)=>{if(done)return;done=true;clearTimeout(timer);p.kill('SIGKILL');this.busy=false;err?reject(err):resolve(value);};const timer=setTimeout(()=>finish(new AppError('Maia не ответила вовремя.',503)),6000);
      const send=s=>{if(!done&&p.stdin.writable)p.stdin.write(s+'\n');};p.stdin.on('error',()=>{});p.on('error',()=>finish(new AppError('Maia недоступна.',503)));p.on('exit',()=>{if(!done)finish(new AppError('Maia остановилась.',503));});
      p.stdout.on('data',chunk=>{buffer+=chunk;if(buffer.length>262144)return finish(new AppError('Некорректный ответ Maia.',503));let i;while((i=buffer.indexOf('\n'))>=0){const s=buffer.slice(0,i).trim();buffer=buffer.slice(i+1);if(s==='uciok'&&stage===0){stage=1;send('isready');}else if(s==='readyok'&&stage===1){stage=2;send(uciPosition(board));send('go nodes 1');}else if(s.startsWith('bestmove ')){const move=s.split(' ')[1];if(!board.moves({verbose:true}).some(m=>uci(m)===move))return finish(new AppError('Нелегальный ход Maia отклонён.',503));finish(null,move);}}});send('uci');
    });
  }
}
