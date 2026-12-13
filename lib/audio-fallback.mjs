// One-way fallback per channel for the lifetime of a call; no retry oscillation.
// The shared cooldown also keeps a manual audio reset from retrying a broken
// OAuth provider immediately. Abort/barge-in is never a provider failure.
export class AudioFallback {
  constructor({oauth,api,cooldown={},onFallback=()=>{},connectMs=14000}){Object.assign(this,{oauth,api,cooldown,onFallback,connectMs});this.providers={listen:'oauth',speak:'oauth'};}
  provider(mode){return this.providers[mode];}
  fallback(mode,error){
    if(this.providers[mode]==='api'||!this.api.available)return false;
    this.providers[mode]='api';this.cooldown.until=Date.now()+60000;
    this.onFallback({mode,auth:'api',reason:error?.message||'OAuth unavailable'});return true;
  }
  async connect(options){
    const mode=options.mode||'listen';options.signal?.throwIfAborted();
    if(this.cooldown.until>Date.now())this.fallback(mode,Error('OAuth recovery cooldown'));
    try{return await this.attempt(options,mode);}
    catch(e){options.signal?.throwIfAborted();if(!this.fallback(mode,e))throw e;return this.attempt(options,mode);}
  }
  async attempt(options,mode){
    const abort=new AbortController(),signal=options.signal?AbortSignal.any([options.signal,abort.signal]):abort.signal;
    let ready=false,earlyError,timer,session;
    const connect=this[this.providers[mode]].connect({...options,signal,onFailure:e=>{if(ready&&!signal.aborted)options.onFailure?.(e);else earlyError=e;}}).then(value=>{if(signal.aborted){void value.close();throw Error('Audio connect cancelled');}session=value;return value;});
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{abort.abort();reject(Error('Audio connect timeout'));},this.connectMs);});
    try{session=await Promise.race([connect,timeout]);signal.throwIfAborted();if(earlyError)throw earlyError;ready=true;return session;}
    catch(e){abort.abort();await session?.close();throw e;}
    finally{clearTimeout(timer);}
  }
}
