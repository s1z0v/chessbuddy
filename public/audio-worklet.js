class ChessMicrophone extends AudioWorkletProcessor {
  constructor(){super();this.pcm=new Int16Array(480);this.at=0;this.phase=0;this.total=0;this.count=0;}
  process(inputs){
    const channel=inputs[0]?.[0];if(!channel)return true;
    for(const value of channel){
      this.total+=value;this.count++;this.phase+=24000;
      if(this.phase>=sampleRate){
        this.phase-=sampleRate;this.pcm[this.at++]=Math.round(Math.max(-1,Math.min(1,this.total/this.count))*32767);this.total=0;this.count=0;
        if(this.at===480){this.port.postMessage(this.pcm.buffer,[this.pcm.buffer]);this.pcm=new Int16Array(480);this.at=0;}
      }
    }return true;
  }
}
registerProcessor('chess-microphone',ChessMicrophone);
