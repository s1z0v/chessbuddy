import test from 'node:test';
import assert from 'node:assert/strict';
import {TranscriptTurns} from '../lib/transcript-turns.mjs';
const item=(id,text='')=>({item:{id,type:'transcriptSegment',role:'user',text}});
test('streaming partial text never becomes a command; canonical final closes the turn',()=>{
  let now=1000;const t=new TranscriptTurns({now:()=>now});t.sound();t.event('thread/realtime/item/started',item('a'));t.event('thread/realtime/transcript/delta',{role:'user',delta:'играю g2'});now=5000;assert.equal(t.take(),null);t.event('thread/realtime/item/completed',item('a','играю g2? Нет, подожди'));now=5500;assert.equal(t.take().text,'играю g2? Нет, подожди');
});
test('adjacent final pieces accumulate a self-correction and duplicate ids do not replay',()=>{
  let now=1000;const t=new TranscriptTurns({now:()=>now});t.sound();t.event('thread/realtime/item/completed',item('a','Я играю e4'));now=1800;t.sound();t.event('thread/realtime/item/completed',item('b','нет, играю d4'));now=3200;const r=t.take();assert.equal(r.text,'Я играю e4 нет, играю d4');assert.deepEqual(r.itemIds,['a','b']);t.event('thread/realtime/item/completed',item('a','Я играю e4'));assert.equal(t.take(),null);
});
test('legacy final fallback is not duplicated by canonical events or final deltas',()=>{
  let now=1000;const t=new TranscriptTurns({now:()=>now});t.sound();t.event('thread/realtime/transcript/done',{role:'user',text:'g2'});t.event('thread/realtime/item/completed',item('a','g2'));t.event('thread/realtime/transcript/done',{role:'user',text:'g2'});now=2300;assert.equal(t.take().text,'g2');assert.equal(t.take(),null);
});
test('legacy parts append instead of replacing previous final text',()=>{
  let now=1000;const t=new TranscriptTurns({now:()=>now});t.sound();t.event('thread/realtime/transcript/done',{role:'user',text:'Я думаю'});t.event('thread/realtime/transcript/done',{role:'user',text:'про G7'});now=2300;assert.equal(t.take().text,'Я думаю про G7');
});
