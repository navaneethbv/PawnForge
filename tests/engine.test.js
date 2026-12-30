import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineWorker } from '../engine-worker.js';

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pawnforge-uci-'));
  const binary = join(dir, 'engine');
  await writeFile(binary, `#!${process.execPath}\n` + `
const readline = require('node:readline');
let timer = null;
readline.createInterface({input: process.stdin}).on('line', line => {
  if (line === 'uci') console.log('uciok');
  if (line === 'isready') console.log('readyok');
  if (line === 'crash') process.exit(1);
  if (line === 'flood') setInterval(() => console.log('info depth 1'), 10);
  if (line.startsWith('go depth')) timer = setInterval(() => console.log('info depth 1'), 10);
  if (line === 'stop') { clearInterval(timer); timer = null; console.log('bestmove e2e4'); }
  if (line === 'probe') console.log('bestmove e2e4');
  if (line === 'pid') console.log('pid ' + process.pid);
});`, { mode: 0o700 });
  const worker = new EngineWorker(binary, { timeoutMs: 2000, ...options });
  t.after(async () => { worker.stop(); await rm(dir, { recursive: true, force: true }); });
  return worker;
}
const probe = (worker) => worker.run(async (w) => { w.send('probe'); return w.waitFor(line => line.startsWith('bestmove')); });

test('respawns after a process exits during a job', async t => {
  const worker = await fixture(t);
  await assert.rejects(worker.run(async w => { w.send('crash'); await w.waitFor(() => true); }), /exited/);
  assert.equal(await probe(worker), 'bestmove e2e4');
});
test('enforces an overall deadline despite continuous engine output', async t => {
  const worker = await fixture(t);
  await assert.rejects(worker.run(async w => { w.send('flood'); while (true) await w.waitFor(() => true); }), /deadline/);
  assert.equal(await probe(worker), 'bestmove e2e4');
});
test('cancels running work, skips queued work, and recovers', async t => {
  const worker = await fixture(t);
  const running = new AbortController();
  const queued = new AbortController();
  const job = worker.run(async w => { w.send('flood'); while (true) await w.waitFor(() => true); }, running.signal);
  let executed = false;
  const waiting = worker.run(() => { executed = true; }, queued.signal);
  const outcomes = Promise.all([
    assert.rejects(job, /running cancelled/),
    assert.rejects(waiting, /queued cancelled/)
  ]);
  queued.abort(new Error('queued cancelled'));
  setTimeout(() => running.abort(new Error('running cancelled')), 150);
  await outcomes;
  assert.equal(executed, false);
  assert.equal(await probe(worker), 'bestmove e2e4');
});
test('rejects overload without growing the queue', async t => {
  const worker = await fixture(t, { maxPending: 1 });
  const first = probe(worker);
  await assert.rejects(probe(worker), { statusCode: 429 });
  await first;
  assert.equal(worker.pending, 0);
});

test('cancelling queued work releases capacity without interrupting the active job', async t => {
  const worker = await fixture(t, { maxPending: 2 });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = worker.run(async w => {
    started.resolve();
    await release.promise;
    w.send('probe');
    return w.waitFor(line => line.startsWith('bestmove'));
  });
  await started.promise;
  const controller = new AbortController();
  let cancelledTaskRan = false;
  const waiting = worker.run(() => { cancelledTaskRan = true; }, controller.signal).catch(error => error);
  let replacement;
  try {
    controller.abort(new Error('queued cancelled'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(worker.pending, 1, 'cancelled work must no longer occupy a queue slot');
    assert.match((await waiting).message, /queued cancelled/);
    let replacementRan = false;
    replacement = worker.run(async w => {
      replacementRan = true;
      w.send('probe');
      return w.waitFor(line => line.startsWith('bestmove'));
    });
    assert.equal(worker.pending, 2);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(replacementRan, false, 'replacement work must wait for the active job');
  } finally {
    release.resolve();
    assert.equal(await first, 'bestmove e2e4');
    await waiting;
    if (replacement) assert.equal(await replacement, 'bestmove e2e4');
  }
  assert.equal(cancelledTaskRan, false);
  assert.equal(worker.pending, 0);
});

test('aborts a UCI search with stop and keeps the same engine process alive', async t => {
  const worker = await fixture(t);
  const pidOf = () => worker.run(async w => { w.send('pid'); return w.waitFor(line => line.startsWith('pid ')); });
  const beforePid = await pidOf();
  const controller = new AbortController();
  const job = worker.run(async w => {
    w.send('go depth 20');
    while (true) await w.waitFor(() => true);
  }, controller.signal);
  setTimeout(() => controller.abort(new Error('move changed')), 50);
  await assert.rejects(job, /move changed/);
  const afterPid = await pidOf();
  assert.equal(afterPid, beforePid, 'graceful stop should reuse the warm process instead of respawning');
  assert.equal(await probe(worker), 'bestmove e2e4');
});

test('aborts a non-search job without waiting for bestmove or restarting the engine', async t => {
  const worker = await fixture(t);
  const pidOf = () => worker.run(async w => { w.send('pid'); return w.waitFor(line => line.startsWith('pid ')); });
  const beforePid = await pidOf();
  const controller = new AbortController();
  const job = worker.run(async w => {
    await w.waitFor(() => false);
  }, controller.signal);
  setTimeout(() => controller.abort(new Error('cancelled idle job')), 20);
  const started = Date.now();
  await assert.rejects(job, /cancelled idle job/);
  assert.ok(Date.now() - started < 150, 'non-search abort should not wait for a 200ms bestmove timeout');
  assert.equal(await pidOf(), beforePid, 'non-search abort should keep the same process alive');
});

test('a search near its deadline is stopped and its result kept', async t => {
  const worker = await fixture(t, { timeoutMs: 1200, wrapUpMs: 900 });
  const reply = await worker.run(async w => {
    w.send('go depth 20');
    const line = await w.waitFor(entry => entry.startsWith('bestmove'));
    return { line, stoppedEarly: w.stoppedEarly };
  });
  assert.deepEqual(reply, { line: 'bestmove e2e4', stoppedEarly: true });
  await worker.run(async w => assert.equal(w.stoppedEarly, false));
});

test('a search starting after the wrap-up timer still returns its best move', async t => {
  const worker = await fixture(t, { timeoutMs: 3000, wrapUpMs: 3000 });
  await worker.run(async w => {
    await new Promise(resolve => setTimeout(resolve, 20));
    w.send('go depth 20');
    assert.equal(await w.waitFor(line => line.startsWith('bestmove')), 'bestmove e2e4');
    assert.equal(w.stoppedEarly, true);
  });
});
