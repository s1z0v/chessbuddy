// Private operator export. Run as chessbuddy on S1; no public log endpoint.
import { DatabaseSync } from 'node:sqlite';
const args=process.argv.slice(2);let game,session,limit=100,summary=false;
while(args.length){const arg=args.shift();if(arg==='--game')game=args.shift();else if(arg==='--session')session=args.shift();else if(arg==='--limit')limit=Number(args.shift());else if(arg==='--summary')summary=true;else throw Error('Use --game ID, --session ID, --limit N or --summary');}
if(!Number.isInteger(limit)||limit<1||limit>5000)throw Error('Limit must be 1–5000');
const db=new DatabaseSync(process.env.DB_PATH||'data/chessbuddy.sqlite',{readOnly:true});
try{
  if(summary){console.log(JSON.stringify({events:db.prepare('SELECT count(*) AS count,min(at) AS first,max(at) AS last FROM trace_events').get(),recentSessions:db.prepare('SELECT session,min(at) AS first,max(at) AS last,count(*) AS events FROM trace_events WHERE session IS NOT NULL GROUP BY session ORDER BY last DESC LIMIT 10').all(),recentErrors:db.prepare("SELECT seq,at,kind,game,session,request,data FROM trace_events WHERE kind LIKE '%.failed' OR kind LIKE '%_failed' ORDER BY seq DESC LIMIT 10").all().map(r=>({...r,data:JSON.parse(r.data)}))},null,2));}
  else{const conditions=[],values=[];if(game){conditions.push('game=?');values.push(game);}if(session){conditions.push('session=?');values.push(session);}const rows=db.prepare(`SELECT * FROM trace_events ${conditions.length?'WHERE '+conditions.join(' AND '):''} ORDER BY seq DESC LIMIT ?`).all(...values,limit);for(const r of rows.reverse())console.log(JSON.stringify({...r,data:JSON.parse(r.data)}));}
}finally{db.close();}
