import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { classify, clampEval } from '../chess-analysis.js';

async function loadRules() {
  const context = vm.createContext({});
  const source = await readFile('overlay.js', 'utf8');
  // The rules are the first section of overlay.js and need nothing from the page.
  const start = source.indexOf('// ── Chess rules');
  const end = source.indexOf('// ── Board');
  assert.ok(start >= 0 && end > start, 'overlay.js keeps its section headings');
  return vm.runInContext(`(() => {\n${source.slice(start, end)}\nreturn { classifyLoss, clampEval, judgePlayedMove };\n})()`, context);
}

// Content scripts cannot import modules, so the overlay has its own copy of these limits.
test('overlay move categories match the game review', async () => {
  const rules = await loadRules();
  for (let loss = 0; loss <= 400; loss += 1) assert.equal(rules.classifyLoss(loss).key, classify(loss).key, `loss ${loss}`);
  for (const cp of [-99999, -1001, 0, 1001, 99999]) assert.equal(rules.clampEval(cp), clampEval(cp));
});

test('a move the previous search did not list is judged only once its reply is analysed', async () => {
  const { judgePlayedMove } = await loadRules();
  const previous = {
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    topMoves: [{ uci: 'e2e4', evalCp: 30 }]
  };
  const snapshot = { fen: 'rnbqkbnr/pppppppp/8/8/8/5P2/PPPPP1PP/RNBQKBNR b KQkq - 0 1' };
  assert.equal(judgePlayedMove(null, snapshot), null);
  assert.equal(judgePlayedMove(previous, snapshot), null);
  const verdict = judgePlayedMove(previous, snapshot, { topMoves: [{ uci: 'e7e5', evalCp: 350 }] });
  assert.equal(verdict.uci, 'f2f3');
  assert.equal(verdict.category.key, 'blunder');
});
