import http from 'node:http';
import {WebSocketServer} from 'ws';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Engine,Explorer,Maia,AppError } from './lib/chess.mjs';
import { Store } from './lib/store.mjs';
import { Coach } from './lib/coach.mjs';
import { Games } from './lib/games.mjs';
import { Voice } from './lib/voice.mjs';
import { errorDetails,tracePosition } from './lib/trace.mjs';
const publicDir=fileURLToPath(new URL('./public/',import.meta.url));
export async function readJson(req,limit=48000){let raw='';for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>limit)throw new AppError('Запрос слишком большой.',413);}try{return JSON.parse(raw);}catch{throw new AppError('Некорректный JSON.');}}
export function createApp({store=new Store(process.env.DB_PATH||'data/chessbuddy.sqlite'),engine=new Engine(),explorer=new Explorer(),maia=new Maia(),coach=new Coach(),origin=process.env.PUBLIC_ORIGIN||'http://localhost:3099',voiceSocket=process.env.VOICE_SOCKET}={}){
  const secure=origin.startsWith('https:'),cookieName=secure?'__Secure-chessbuddy':'chessbuddy',clients=new Map(),rates=new Map();let voice;
  const publish=(id,event,data)=>{for(const r of clients.get(id)||[])if(!r.destroyed)r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);if(event==='game')voice?.invalidate(id);};
  const games=new Games({store,engine,explorer,coach,maia,publish,backgroundAnalysis:true});voice=new Voice({games,store,publish,socket:voiceSocket});
  store.trace('app.started',{pid:process.pid,release:fileURLToPath(import.meta.url)});
  for(const row of store.db.prepare('SELECT data FROM games').all()){const g=JSON.parse(row.data);store.trace('game.recovered',{game:g.id,position:tracePosition(g)});}
  const cookie=(key,maxAge)=>`${cookieName}=${key}; Path=/chess/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure?'; Secure':''}`;
  const rate=(key,max=80)=>{const now=Date.now(),r=rates.get(key);if(!r||now-r.start>60000){if(rates.size>2000)rates.clear();rates.set(key,{start:now,n:1});return;}if(++r.n>max)throw new AppError('Слишком много запросов. Подожди минуту.',429);};
  const server=http.createServer(async(req,res)=>{
    let trace;const started=Date.now();
    res.once('finish',()=>{if(trace)store.trace('http.completed',{...trace,status:res.statusCode,ms:Date.now()-started});});
    res.once('close',()=>{if(trace&&!res.writableEnded)store.trace('http.disconnected',{...trace,ms:Date.now()-started});});
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('X-Robots-Tag','noindex, nofollow, noarchive');
    res.setHeader('Permissions-Policy','microphone=(self), camera=(), geolocation=()');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' "+origin.replace(/^http/,'ws')+"; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const send=(status,value)=>{if(res.destroyed)return;res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
    try{
      const url=new URL(req.url,'http://localhost'),path=url.pathname;
      if(path==='/healthz')return send(200,{ok:true,version:'0.1.0'});
      if(!path.startsWith('/chess/'))return send(404,{error:'Not found'});
      if(req.method==='GET'&&['/chess/','/chess/app.js','/chess/i18n.js','/chess/voice-pcm.js','/chess/audio-worklet.js','/chess/style.css','/chess/manifest.webmanifest','/chess/icon.svg'].includes(path)){
        const file=path==='/chess/'?'index.html':path.split('/').pop();const mime=file.endsWith('.html')?'text/html':file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.svg')?'image/svg+xml':'application/manifest+json';res.setHeader('Content-Type',mime+'; charset=utf-8');return res.end(readFileSync(resolve(publicDir,file)));
      }
      if(!['GET','POST'].includes(req.method))throw new AppError('Method not allowed',405);
      if(req.method==='POST'){
        if(req.headers.origin!==origin)throw new AppError('Запрос с другого сайта запрещён.',403);
        if(!req.headers['content-type']?.startsWith('application/json'))throw new AppError('Требуется JSON.',415);
      }
      if(req.headers['sec-fetch-site']==='cross-site')throw new AppError('Запрос с другого сайта запрещён.',403);
      if(path==='/chess/api/login'&&req.method==='POST'){
        rate('login:'+(req.headers['x-real-ip']||req.socket.remoteAddress),8);const b=await readJson(req,1000),v=store.redeem(b.token);res.setHeader('Set-Cookie',cookie(v.key,30*86400));return send(200,{csrf:v.csrf});
      }
      const key=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1),device=store.device(key);
      if(!device)throw new AppError('Открой одноразовую ссылку для этого устройства.',401);
      trace={request:randomUUID(),method:req.method,path};res.setHeader('X-ChessBuddy-Request',trace.request);store.trace('http.requested',trace);
      if(req.method==='POST'&&req.headers['x-csrf-token']!==device.csrf)throw new AppError('Обнови страницу и попробуй ещё раз.',403);
      rate(device.hash,120);
      if(path==='/chess/api/client-event'&&req.method==='POST'){rate('client:'+device.hash,20);const b=await readJson(req,10000);const game=typeof b.game==='string'?games.get(b.game,device.owner).id:null;store.trace('client.event',{...trace,game,type:String(b.type||'').slice(0,80),message:String(b.message||'').slice(0,2000),stack:String(b.stack||'').slice(0,6000),standalone:!!b.standalone,userAgent:String(req.headers['user-agent']||'').slice(0,500)});return send(200,{ok:true});}
      if(path==='/chess/api/me'&&req.method==='GET'){const latest=store.latest(device.owner);return send(200,{csrf:device.csrf,game:latest?games.view(JSON.parse(latest).id,device.owner):null,voiceAvailable:voice.available,voiceApiOnly:voice.apiOnly,voice:voice.ping(device.hash)});}
      if(path==='/chess/api/logout'&&req.method==='POST'){await voice.stop(device.hash);store.logout(key);res.setHeader('Set-Cookie',cookie('',0));return send(200,{ok:true});}
      if(path==='/chess/api/games'&&req.method==='POST'){rate('create:'+device.hash,10);await voice.stop(device.hash);const g=games.create(device.owner,await readJson(req,2000));send(200,g);if(g.color==='b')void games.opponent(g.id,device.owner,g.revision).catch(e=>publish(g.id,'notice',{text:e.message}));return;}
      const match=path.match(/^\/chess\/api\/games\/([\w-]{36})(?:\/(move|opponent|undo|analysis|chat|events|voice|voice-stop|voice-ping|voice-reset|voice-replay|settings|pgn))?$/);
      if(!match)throw new AppError('Not found',404);const id=match[1],action=match[2];games.get(id,device.owner);trace.game=id;
      if(action==='events'&&req.method==='GET'){
        const existing=clients.get(id)||new Set();if(existing.size>=6)throw new AppError('Слишком много открытых вкладок.',429);existing.add(res);clients.set(id,existing);
        res.writeHead(200,{'Content-Type':'text/event-stream','X-Accel-Buffering':'no'});res.write(`event: game\ndata: ${JSON.stringify(games.view(id,device.owner))}\n\n`);
        const keep=setInterval(()=>{if(!store.device(key))return res.end();res.write(': ping\n\n');},15000);req.on('close',()=>{clearInterval(keep);existing.delete(res);if(!existing.size)clients.delete(id);});return;
      }
      if(!action&&req.method==='GET')return send(200,games.view(id,device.owner));
      if(action==='pgn'&&req.method==='GET'){res.setHeader('Content-Type','application/x-chess-pgn');res.setHeader('Content-Disposition','attachment; filename="chessbuddy.pgn"');return res.end(games.view(id,device.owner).pgn);}
      if(req.method!=='POST')throw new AppError('POST required',405);const b=await readJson(req);
      if(action==='move'){store.trace('move.requested',{...trace,move:b.move,revision:b.revision,position:tracePosition(games.get(id,device.owner))});const g=await games.move(id,device.owner,b.move,b.revision);send(200,g);void games.opponent(id,device.owner,g.revision).catch(e=>publish(id,'notice',{text:e.message}));return;}
      if(action==='opponent')return send(200,await games.opponent(id,device.owner,b.revision));
      if(action==='undo')return send(200,await games.undo(id,device.owner,b.revision));
      if(action==='analysis'){rate('analysis:'+device.hash,15);return send(200,await games.analyze(id,device.owner,{request:trace.request}));}
      if(action==='chat'){rate('chat:'+device.hash,15);const abort=new AbortController();res.once('close',()=>{if(!res.writableEnded)abort.abort();});return send(200,await games.conversation.turn(id,device.owner,b.text,{language:b.language==='en'?'en':'ru',signal:abort.signal,id:trace.request}));}
      if(action==='settings'){if(b.voiceMode!==undefined)await voice.stop(device.hash);return send(200,games.settings(id,device.owner,b));}
      if(action==='voice-reset'){await voice.reset(id,device.owner);return send(200,{ok:true});}
      if(action==='voice-replay'){voice.replay(device.hash);return send(200,{ok:true});}
      if(action==='voice')return send(200,await voice.start(id,device.owner,device.hash,b.language==='en'?'en':'ru'));
      if(action==='voice-stop'){await voice.stop(device.hash);return send(200,{ok:true});}
      if(action==='voice-ping')return send(200,voice.ping(device.hash));
      throw new AppError('Not found',404);
    }catch(e){if(trace)store.trace('http.failed',{...trace,ms:Date.now()-started,error:errorDetails(e)});send(e instanceof AppError?e.status:500,{error:e instanceof AppError?e.message:'Что-то пошло не так. Партия сохранена.'});if(!(e instanceof AppError))console.error('Request failed',JSON.stringify(errorDetails(e)));}
  });
  const sockets=new WebSocketServer({noServer:true,maxPayload:9600,perMessageDeflate:false});
  server.on('upgrade',(req,socket,head)=>{
    try{
      if(req.headers.origin!==origin)throw new AppError('Origin',403);
      const match=req.url?.match(/^\/chess\/api\/games\/([\w-]{36})\/voice-stream$/);if(!match)throw new AppError('Not found',404);
      const key=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(cookieName+'='))?.slice(cookieName.length+1),device=store.device(key);
      if(!device)throw new AppError('Unauthorized',401);games.get(match[1],device.owner);rate('socket:'+device.hash,8);
      const call=voice.calls.get(device.hash);if(!call||call.game!==match[1]||!call.ready||call.closing||call.client)throw new AppError('No active voice',409);
      sockets.handleUpgrade(req,socket,head,ws=>voice.attach(device.hash,match[1],ws));
    }catch(e){socket.end('HTTP/1.1 '+(e.status||400)+' Rejected\r\nConnection: close\r\n\r\n');}
  });
  server.requestTimeout=45000;server.headersTimeout=10000;server.maxRequestsPerSocket=200;
  return {server,games,store,voice};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const app=createApp();app.games.conversation.recover();await app.voice.recover();app.server.listen(Number(process.env.PORT)||3099,'127.0.0.1',()=>console.log('ChessBuddy ready on loopback'));
  for(const signal of ['SIGTERM','SIGINT'])process.on(signal,async()=>{await Promise.allSettled([...app.voice.calls.keys()].map(k=>app.voice.stop(k)));app.server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),18000).unref();});
}
