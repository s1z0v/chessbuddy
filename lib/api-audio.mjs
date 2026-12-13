// API-key reserve: bounded per-utterance transcription + streaming TTS.
// This transport cannot reason about the board, call tools or execute a move.
import {setTimeout as delay} from 'node:timers/promises';
import {TranscriptTurns} from './transcript-turns.mjs';
import {randomUUID} from 'node:crypto';

export class ApiTranscripts {
  constructor(options){this.turns=new TranscriptTurns(options);this.order=[];this.finals=new Map();}
  event(e){
    if(e.type==='input_audio_buffer.committed'&&!this.order.includes(e.item_id)){
      this.order.push(e.item_id);this.turns.pending.add(e.item_id);
    }
    if(e.type==='conversation.item.input_audio_transcription.completed')this.finals.set(e.item_id,e.transcript);
    // Final events may arrive out of order. A negation in the next segment must
    // stay after the phrase it corrects; wait for every committed item.
    while(this.order.length&&this.finals.has(this.order[0])){
      const id=this.order.shift(),text=this.finals.get(id);this.finals.delete(id);
      this.turns.pending.delete(id);this.turns.add(id,text);
    }
  }
  take(){const turn=this.turns.take();return turn&&{...turn,source:'api-final'};}
}

export class ApiAudio {
  constructor({apiKey=process.env.OPENAI_API_KEY,fetchImpl=fetch}={}){Object.assign(this,{apiKey,fetchImpl});this.sessions=new Set();}
  get available(){return !!this.apiKey;}
  async connect({mode='listen',language='ru',signal,onTranscript=()=>{},onSpeechStart=()=>{},onAudio=()=>{},onDone=()=>{},onFailure=()=>{}}={}){
    signal?.throwIfAborted();if(!this.available)throw Error('API audio key is not configured');
    const abort=new AbortController(),combined=signal?AbortSignal.any([signal,abort.signal]):abort.signal,c={closed:false};this.sessions.add(c);
    c.close=async()=>{if(c.closed)return;c.closed=true;clearInterval(c.clock);clearTimeout(c.timer);abort.abort();c.ws?.terminate();this.sessions.delete(c);};
    combined.addEventListener('abort',()=>void c.close(),{once:true});
    const fail=e=>{if(!c.closed){onFailure(e);void c.close();}};
    if(mode==='speak'){
      c.say=async text=>{
        try{
          const r=await this.fetchImpl('https://api.openai.com/v1/audio/speech',{method:'POST',headers:{Authorization:`Bearer ${this.apiKey}`,'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.any([combined,AbortSignal.timeout(65000)]),body:JSON.stringify({model:'gpt-4o-mini-tts',voice:'marin',input:text,instructions:language==='en'?'Read only the supplied text in natural, calm English as a chess partner.':'Говори по-русски естественно, спокойно, как шахматный партнёр. Произнеси только данный текст.',response_format:'pcm'})});
          if(!r.ok)throw Error('API speech HTTP '+r.status);
          let pending=Buffer.alloc(0),samples=0,start;
          for await(const chunk of r.body){
            const b=Buffer.concat([pending,chunk]),length=b.length-b.length%2;pending=Buffer.from(b.subarray(length));
            for(let at=0;at<length;at+=4800){
              combined.throwIfAborted();const part=b.subarray(at,Math.min(at+4800,length));
              start??=Date.now();const wait=start+samples/24-Date.now()-150;
              if(wait>0)await delay(wait,undefined,{signal:combined});
              samples+=part.length/2;if(samples>24000*60)throw Error('API speech duration limit');
              // Explicit LE decoding handles unaligned HTTP chunks safely.
              const pcm=new Int16Array(part.length/2);for(let i=0;i<pcm.length;i++)pcm[i]=part.readInt16LE(i*2);onAudio(pcm);
            }
          }
          if(pending.length||!samples)throw Error('Incomplete API speech PCM');
          if(!c.closed)onDone(text);
        }catch(e){if(!combined.aborted)fail(e);throw e;}
      };
      return c;
    }
    const transcripts=new ApiTranscripts(),utterances=new PcmUtterances();let inFlight=0;
    const transcribe=async ({id,pcm})=>{
      if(++inFlight>2){inFlight--;return fail(Error('API transcription queue full'));}
      try{
        const form=new FormData();form.set('model','gpt-4o-mini-transcribe');form.set('language',language==='en'?'en':'ru');form.set('response_format','json');
        // No prose prompt: on weak audio the provider echoed the old hints as
        // invented user speech, superseding a real pending question.
        form.set('file',new Blob([pcmWav(pcm)],{type:'audio/wav'}),'utterance.wav');
        const r=await this.fetchImpl('https://api.openai.com/v1/audio/transcriptions',{method:'POST',headers:{Authorization:`Bearer ${this.apiKey}`},body:form,redirect:'error',signal:AbortSignal.any([combined,AbortSignal.timeout(20000)])});
        if(!r.ok)throw Error('API transcription HTTP '+r.status);
        const result=await r.json();if(typeof result.text!=='string')throw Error('Invalid API transcript');
        if(!c.closed)transcripts.event({type:'conversation.item.input_audio_transcription.completed',item_id:id,transcript:result.text});
      }catch(e){if(!combined.aborted)fail(e);}finally{inFlight--;pcm.fill(0);}
    };
    c.write=samples=>{
      if(c.closed)return;
      try{
        const started=utterances.write(samples);
        if(started){transcripts.event({type:'input_audio_buffer.committed',item_id:started});onSpeechStart();}
        if(utterances.active)transcripts.turns.lastSound=utterances.lastSound;
      }catch(e){fail(e);}
    };
    c.clock=setInterval(()=>{
      const audio=utterances.take();if(audio)void transcribe(audio);
      const turn=transcripts.take();if(turn)onTranscript(turn);
    },50);
    const close=c.close;c.close=async()=>{utterances.clear();await close();};
    return c;
  }

  async close(){await Promise.allSettled([...this.sessions].map(c=>c.close()));}
}

// Acoustic turn boundaries only; never interpret chess words here. Keep short
// pre-roll for initial consonants and wait for a full pause/self-correction.
export class PcmUtterances {
  constructor({now=Date.now,quietMs=1200}={}){Object.assign(this,{now,quietMs});this.pre=[];this.preSamples=0;this.clear();}
  clear(){this.chunks?.forEach(b=>b.fill(0));this.pre?.forEach(b=>b.fill(0));this.chunks=[];this.pre=[];this.preSamples=0;this.active=null;this.samples=0;this.voicedSamples=0;this.notified=false;}
  write(samples){
    let energy=0;for(const s of samples)energy+=s*s;
    const voiced=Math.sqrt(energy/Math.max(1,samples.length))>250;
    let started=null;
    if(voiced){
      this.lastSound=this.now();this.voicedSamples+=samples.length;
      if(!this.active){this.active=randomUUID();this.chunks=this.pre;this.samples=this.preSamples;this.pre=[];this.preSamples=0;}
    }
    if(this.active&&!this.notified&&this.voicedSamples>=2880){this.notified=true;started=this.active;}
    const bytes=Buffer.from(samples.buffer,samples.byteOffset,samples.byteLength);
    if(this.active){this.chunks.push(Buffer.from(bytes));this.samples+=samples.length;if(this.samples>24000*45)throw Error('Spoken utterance exceeds 45 seconds');}
    else{this.pre.push(Buffer.from(bytes));this.preSamples+=samples.length;while(this.preSamples>8400&&this.pre.length>1){const b=this.pre.shift();this.preSamples-=b.length/2;b.fill(0);}}
    return started;
  }
  take(){
    if(!this.active||this.now()-this.lastSound<this.quietMs)return null;
    if(!this.notified){this.clear();return null;}
    const value={id:this.active,pcm:Buffer.concat(this.chunks)};this.clear();return value;
  }
}
export function pcmWav(pcm){
  const header=Buffer.alloc(44);header.write('RIFF');header.writeUInt32LE(pcm.length+36,4);header.write('WAVEfmt ',8);header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);header.writeUInt32LE(24000,24);header.writeUInt32LE(48000,28);header.writeUInt16LE(2,32);header.writeUInt16LE(16,34);header.write('data',36);header.writeUInt32LE(pcm.length,40);return Buffer.concat([header,pcm]);
}
