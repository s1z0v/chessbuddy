import {randomUUID} from 'node:crypto';

// The pinned OAuth V3 WebRTC transport delivers input_transcript.added on the
// data channel. These ordered text items are not the older app-server
// transcriptSegment notifications. Join their raw text across word boundaries
// and wait for acoustic AND transcription settling before publishing a turn.
export class NativeInputTurns {
  constructor({now=Date.now,quietMs=1200,settleMs=1000,stallMs=12000}={}){Object.assign(this,{now,quietMs,settleMs,stallMs});this.text='';this.lastSound=null;this.lastProgress=null;this.since=null;}
  sound(){this.lastSound=this.now();}
  start(){this.since??=this.now();}
  event(value){if(value.type!=='input_transcript.added'||typeof value.item?.text!=='string')return false;this.text+=value.item.text;this.lastProgress=this.now();return true;}
  take(){
    if(!this.text.trim()||this.now()-(this.lastSound??this.lastProgress??this.now())<this.quietMs||this.now()-(this.lastProgress??this.now())<this.settleMs)return null;
    const text=this.text.trim();this.text='';this.since=null;return {id:randomUUID(),text,source:'native-data-channel'};
  }
  stalled(){return this.since!==null&&this.now()-Math.max(this.lastProgress??this.since,this.since)>this.stallMs;}
}
