import test from 'node:test';
import assert from 'node:assert/strict';
import {NativeInputTurns} from '../lib/native-input-turns.mjs';
test('OAuth V3 data-channel input is collected for baseline without legacy notifications',()=>{
 let now=0;const input=new NativeInputTurns({now:()=>now});input.sound();input.start();
 for(const text of ['Ты меня',' слышишь','?']){now+=100;input.sound();input.event({type:'input_transcript.added',item:{text}});}
 now=1800;const turn=input.take();assert.equal(turn.text,'Ты меня слышишь?');assert.equal(turn.source,'native-data-channel');assert.equal(input.take(),null);
});
test('late final word and self correction settle together rather than emitting a prefix',()=>{
 let now=0;const input=new NativeInputTurns({now:()=>now});input.sound();input.start();input.event({type:'input_transcript.added',item:{text:'Слон на g2, нет, я ещё'}});
 now=800;input.event({type:'input_transcript.added',item:{text:' думаю.'}});now=1300;assert.equal(input.take(),null);now=1800;assert.equal(input.take().text,'Слон на g2, нет, я ещё думаю.');
});
test('background noise cannot postpone missing-transcript recovery indefinitely',()=>{
 let now=0;const input=new NativeInputTurns({now:()=>now});input.start();for(now=1000;now<=12000;now+=1000){input.sound();assert.equal(input.stalled(),false);}input.sound();assert.equal(input.stalled(),true);
});
test('new transcript progress extends the deadline and a complete turn clears it',()=>{
 let now=0;const input=new NativeInputTurns({now:()=>now});input.start();input.sound();now=11000;input.event({type:'input_transcript.added',item:{text:'Думаю.'}});now=12001;assert.equal(input.stalled(),false);assert.equal(input.take().text,'Думаю.');now=999999;assert.equal(input.stalled(),false);
});
test('a later utterance gets a fresh progress deadline and quiet recognized words can finalize',()=>{
 let now=0;const input=new NativeInputTurns({now:()=>now});input.event({type:'input_transcript.added',item:{text:'Да.'}});now=1200;assert.equal(input.take().text,'Да.');now=50000;input.start();assert.equal(input.stalled(),false);now=62001;assert.equal(input.stalled(),true);
});
