import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Coach} from '../lib/coach.mjs';
import {Games} from '../lib/games.mjs';
import {Voice} from '../lib/voice.mjs';
import {createVoiceBroker} from '../scripts/voice-broker.mjs';
import {spokenChess} from '../lib/spoken-chess.mjs';

test('English speech expands SAN without changing the Russian default', () => {
  assert.equal(spokenChess('13.Rxd7 Rxd7 14.Rd1', 'en'), 'rook takes d seven rook takes d seven rook to d one');
  assert.equal(spokenChess('Nf3, O-O-O, exd5, a8=Q+', 'en'), 'knight to f three, castle queenside, e takes d five, a eight promotes to queen check');
  assert.equal(spokenChess('Nf3'), 'конь эф три');
});

test('the language of each plan and reply is independent of stored chat', async t => {
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  const coach = new Coach(), games = new Games({store,coach});
  const game = games.create('test');
  const prompts = [];
  coach.complete = async prompt => {
    prompts.push(prompt);
    return JSON.stringify(prompt.includes('PHASE=PLAN') ?
      {version:1,revision:0,intent:'chat',move:null,basis:'none',evidence:'',confirmationId:null,reply:'OK',speech:'OK',idea:'',pending:null} :
      {reply:'OK',speech:'OK'});
  };
  await coach.decide(game, 'What if I play e4?', {language:'en'});
  await coach.actionReply(game, {}, {language:'en'});
  await coach.decide(game, 'Что мне угрожает?');
  for (const p of prompts.slice(0, 2)) {
    assert.match(p, /Respond in English/);
    assert.doesNotMatch(p, /русская озвучка|^@(ru|en) /m);
  }
  assert.match(prompts[2], /русская озвучка/);
  assert.doesNotMatch(prompts[2], /Respond in English/);
});

for (const mode of ['baseline', 'realtime']) {
  test('language reaches the ' + mode + ' voice adapter via the private socket', {timeout:5000}, async t => {
    const dir = mkdtempSync(join(tmpdir(),'cb-lang-')), socket=join(dir,'voice.sock');
    const store = new Store(':memory:'), games = new Games({store,coach:new Coach()});
    const game = games.create('test');
    games.settings(game.id,'test',{voiceMode:mode});
    let options;
    const audio = {async connect(o){ options=o; return {close:async()=>{},write(){}}; },async close(){}};
    const broker = createVoiceBroker({audio, api:{available:false,async close(){}}});
    const voice = new Voice({games,store,socket,publish(){}});
    t.after(async () => {
      await voice.stop('test-device');
      await broker.close();
      store.db.close();
      rmSync(dir,{recursive:true,force:true});
    });
    broker.server.listen(socket);
    await once(broker.server,'listening');
    await voice.start(game.id,'test','test-device','en');
    assert.equal(options.language,'en');
    if (mode === 'realtime') {
      assert.match(options.instructions,/natural English/);
      assert.doesNotMatch(options.instructions,/по-русски|^@(ru|en) /m);
    }
  });
}
