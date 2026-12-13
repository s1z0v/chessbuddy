import {randomUUID} from 'node:crypto';

// Commit provider-final items, not an arbitrary prefix of streaming text.
// Adjacent final segments share one utterance until the speaker pauses.
export class TranscriptTurns {
  constructor({now=Date.now,quietMs=1200,settleMs=450}={}){Object.assign(this,{now,quietMs,settleMs});this.items=[];this.pending=new Set();this.seen=new Set();this.canonical=false;this.lastSound=0;this.lastFinal=0;}
  sound(){this.lastSound=this.now();}
  event(method,p){
    const item=p.item;
    if(method==='thread/realtime/item/started'&&item?.type==='transcriptSegment'&&item.role==='user'){
      if(!this.canonical){this.items=[];this.canonical=true;}if(!this.seen.has(item.id))this.pending.add(item.id);
    }
    if(method==='thread/realtime/item/completed'&&item?.type==='transcriptSegment'&&item.role==='user'){
      if(!this.canonical){this.items=[];this.canonical=true;}this.pending.delete(item.id);this.add(item.id,item.text);
    }
    // Older servers expose only final transcript parts. Never use their deltas.
    if(!this.canonical&&method==='thread/realtime/transcript/done'&&p.role==='user')this.add(randomUUID(),p.text);
  }
  add(id,text){if(typeof id!=='string'||this.seen.has(id)||typeof text!=='string'||!text.trim())return;this.seen.add(id);this.items.push({id,text:text.trim()});this.lastFinal=this.now();}
  take(){
    if(!this.items.length||this.pending.size||this.now()-this.lastSound<this.quietMs||this.now()-this.lastFinal<this.settleMs)return null;
    const items=this.items;this.items=[];
    return {id:randomUUID(),itemIds:items.map(i=>i.id),text:items.map(i=>i.text).join(' '),source:this.canonical?'canonical-final':'legacy-final'};
  }
}
