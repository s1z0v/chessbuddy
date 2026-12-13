import test from 'node:test';
import assert from 'node:assert/strict';
import {spokenChess} from '../lib/spoken-chess.mjs';
test('Russian spoken moves expand SAN without changing ordinary numbers',()=>{
  assert.equal(spokenChess('Я сыграл 4...Сg4, атакуя коня на f3.'),'Я сыграл слон джи четыре, атакуя коня на эф три.');
  assert.equal(spokenChess('Nf3, O-O. Оценка 0.25.'),'конь эф три, короткая рокировка. Оценка 0.25.');
});
