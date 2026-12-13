import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppError } from './chess.mjs';
import { redact } from './trace.mjs';
export const secret=()=>randomBytes(32).toString('base64url');
export const hash=s=>createHash('sha256').update(s).digest('hex');
export class Store {
  constructor(path){mkdirSync(dirname(path),{recursive:true,mode:0o700});this.db=new DatabaseSync(path);this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY,expires INTEGER NOT NULL,used INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS devices(hash TEXT PRIMARY KEY,owner TEXT NOT NULL,csrf TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS games(id TEXT PRIMARY KEY,owner TEXT NOT NULL,data TEXT NOT NULL,updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS usage(day TEXT PRIMARY KEY,voice_ms INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS trace_events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT NOT NULL,kind TEXT NOT NULL,game TEXT,session TEXT,request TEXT,data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS trace_game ON trace_events(game,seq);
    CREATE INDEX IF NOT EXISTS trace_session ON trace_events(session,seq);
  `);this.traceWrites=0;this.pruneTrace();}
  pruneTrace(){this.db.prepare('DELETE FROM trace_events WHERE at<? OR seq<(SELECT coalesce(max(seq),0)-50000 FROM trace_events)').run(new Date(Date.now()-30*86400000).toISOString());}
  trace(kind,{game=null,session=null,request=null,...data}={}){try{this.db.prepare('INSERT INTO trace_events(at,kind,game,session,request,data) VALUES(?,?,?,?,?,?)').run(new Date().toISOString(),kind,game,session,request,JSON.stringify(redact(data)));if(++this.traceWrites%1000===0)this.pruneTrace();}catch(e){console.error('Trace write failed',e.code||e.name);}}
  invite(ttl=3600000){const token=secret();this.db.prepare('INSERT INTO invites(hash,expires) VALUES(?,?)').run(hash(token),Date.now()+ttl);return token;}
  redeem(token){if(typeof token!=='string'||!/^[\w-]{43}$/.test(token))throw new AppError('Ссылка недействительна или уже использована.',401);
    const now=Date.now(),key=secret(),csrf=secret();this.db.exec('BEGIN IMMEDIATE');try{
      const result=this.db.prepare('UPDATE invites SET used=1 WHERE hash=? AND used=0 AND expires>?').run(hash(token),now);
      if(!result.changes)throw new AppError('Ссылка недействительна или уже использована.',401);
      this.db.prepare('INSERT INTO devices VALUES(?,?,?,?)').run(hash(key),'sergey',csrf,now+30*86400000);this.db.exec('COMMIT');return {key,csrf};
    }catch(e){this.db.exec('ROLLBACK');throw e;}}
  device(key){if(typeof key!=='string'||key.length>100)return null;return this.db.prepare('SELECT * FROM devices WHERE hash=? AND expires>?').get(hash(key),Date.now());}
  logout(key){this.db.prepare('DELETE FROM devices WHERE hash=?').run(hash(key));}
  get(id,owner){const row=this.db.prepare('SELECT data FROM games WHERE id=? AND owner=?').get(id,owner);if(!row)throw new AppError('Партия не найдена.',404);return JSON.parse(row.data);}
  save(game,owner){this.db.prepare('INSERT INTO games VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated').run(game.id,owner,JSON.stringify(game),Date.now());}
  latest(owner){return this.db.prepare('SELECT data FROM games WHERE owner=? ORDER BY updated DESC LIMIT 1').get(owner)?.data;}
  reserveVoice(ms,max){const day=new Date().toISOString().slice(0,10);this.db.prepare('INSERT OR IGNORE INTO usage(day) VALUES(?)').run(day);const r=this.db.prepare('UPDATE usage SET voice_ms=voice_ms+? WHERE day=? AND voice_ms+?<=?').run(ms,day,ms,max);if(!r.changes)throw new AppError('Дневной лимит голоса исчерпан. Можно продолжить текстом.',429);return day;}
  reserveVoiceUpTo(ms,max){
    const day=new Date().toISOString().slice(0,10);this.db.exec('BEGIN IMMEDIATE');
    try{
      this.db.prepare('INSERT OR IGNORE INTO usage(day) VALUES(?)').run(day);
      const used=this.db.prepare('SELECT voice_ms FROM usage WHERE day=?').get(day).voice_ms,reserved=Math.min(ms,Math.max(0,max-used));
      if(reserved<1000)throw new AppError('Дневной лимит голоса исчерпан. Можно продолжить текстом.',429);
      this.db.prepare('UPDATE usage SET voice_ms=voice_ms+? WHERE day=?').run(reserved,day);this.db.exec('COMMIT');return {day,ms:reserved};
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  refundVoice(day,ms){this.db.prepare('UPDATE usage SET voice_ms=max(0,voice_ms-?) WHERE day=?').run(Math.max(0,ms),day);}
}
