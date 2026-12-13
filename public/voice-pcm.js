export class VoicePCM {
  constructor({onReady,onClose,onBlocked,onResumed}){
    Object.assign(this,{onReady,onClose,onBlocked,onResumed});this.playing=new Set();this.context=new AudioContext({latencyHint:'interactive'});this.next=0;this.closed=false;this.audioBlocked=false;this.droppedAudio=false;this.context.onstatechange=()=>this.audioState();
  }
  audioState(){
    if(this.closed)return;
    if(['suspended','interrupted'].includes(this.context.state)){this.audioBlocked=true;this.onBlocked({droppedAudio:this.droppedAudio});}
    else if(this.context.state==='running'&&this.audioBlocked){this.audioBlocked=false;const droppedAudio=this.droppedAudio;this.droppedAudio=false;this.onResumed?.({droppedAudio});}
  }
  async capture(){
    await this.context.resume();
    this.stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});
    if(this.closed){this.stream.getTracks().forEach(t=>t.stop());throw Error('Подключение отменено.');}
    await this.context.audioWorklet.addModule('/chess/audio-worklet.js');
    if(this.closed)throw Error('Подключение отменено.');
    this.source=this.context.createMediaStreamSource(this.stream);this.processor=new AudioWorkletNode(this.context,'chess-microphone');
    this.silent=this.context.createGain();this.silent.gain.value=0;this.source.connect(this.processor).connect(this.silent).connect(this.context.destination);
    this.processor.port.onmessage=({data})=>{if(this.socket?.readyState===1){if(this.socket.bufferedAmount>256000)return this.close(true);this.socket.send(data);}};
    return this.stream;
  }
  report(value){if(this.socket?.readyState===1)this.socket.send(JSON.stringify(value));}
  finish(){if(this.ending&&this.playing.size===0&&!this.blocked){this.report({type:'playback_done',id:this.speechId,samples:this.playedSamples});this.ending=false;}}
  connect(game){
    if(this.closed)return;
    const socket=this.socket=new WebSocket(location.origin.replace(/^http/,'ws')+'/chess/api/games/'+game+'/voice-stream');socket.binaryType='arraybuffer';
    socket.onmessage=({data})=>{
      if(this.closed)return;
      if(typeof data==='string'){const v=JSON.parse(data);if(v.type==='ready')this.onReady();if(v.type==='clear')this.clear();if(v.type==='speech_start'){this.clear();this.speechId=v.id;this.playedSamples=0;this.blocked=false;this.startedPlayback=false;}if(v.type==='speech_end'&&v.id===this.speechId){this.ending=true;this.finish();}return;}
      if(this.context.state!=='running'){this.blocked=true;this.audioBlocked=true;this.droppedAudio=true;this.report({type:'playback_blocked',id:this.speechId});this.onBlocked({droppedAudio:true});return;}
      const pcm=new Int16Array(data),buffer=this.context.createBuffer(1,pcm.length,24000),samples=buffer.getChannelData(0);
      for(let i=0;i<pcm.length;i++)samples[i]=pcm[i]/32768;
      const start=Math.max(this.context.currentTime+0.04,this.next);if(start-this.context.currentTime>3){this.clear();return;}
      const node=this.context.createBufferSource();node.buffer=buffer;node.connect(this.context.destination);this.playing.add(node);
      const speechId=this.speechId;node.onended=()=>{const wasPlaying=this.playing.delete(node);node.disconnect();if(wasPlaying&&speechId===this.speechId){this.playedSamples+=pcm.length;this.finish();}};node.start(start);if(!this.startedPlayback&&pcm.some(v=>Math.abs(v)>80)){setTimeout(()=>{if(!this.closed&&!this.startedPlayback&&speechId===this.speechId&&this.playing.has(node)&&this.context.state==='running'){this.startedPlayback=true;this.report({type:'playback_started',id:speechId,clientAt:Date.now(),contextTime:this.context.currentTime});}},Math.max(0,(start-this.context.currentTime)*1000));}this.next=start+buffer.duration;
    };
    socket.onclose=()=>{if(!this.closed)this.close(true);};socket.onerror=()=>this.close(true);
  }
  clear(){this.ending=false;this.speechId=null;this.playedSamples=0;for(const node of this.playing){try{node.stop();}catch{}node.disconnect();}this.playing.clear();this.next=0;}
  async resume(){if(this.closed)return false;await this.context.resume();if(this.closed)return false;this.audioState();return this.context.state==='running';}
  close(notify=false){
    if(this.closed)return;this.closed=true;this.clear();this.socket?.close();this.stream?.getTracks().forEach(t=>t.stop());
    this.source?.disconnect();this.processor?.disconnect();this.silent?.disconnect();void this.context.close().catch(()=>{});if(notify)this.onClose();
  }
}
