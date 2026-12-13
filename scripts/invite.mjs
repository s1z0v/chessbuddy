import { Store } from '../lib/store.mjs';
const store=new Store(process.env.DB_PATH||'data/chessbuddy.sqlite');
const token=store.invite(Number(process.env.INVITE_TTL_MS)||86400000);
console.log((process.env.PUBLIC_ORIGIN||'http://localhost:3099')+'/chess/#invite='+token);
