import { spawn } from 'node:child_process';

export class EngineWorker {
  pending = 0;
  session = null;
  resetActiveDeadline = null;
  // True when the current job's search was stopped just before its deadline, so its result is incomplete.
  stoppedEarly = false;
  wrapUpDue = false;

  // `setupCommands` (for example `setoption name Hash value 64`) are sent after `uci` on every (re)start.
  constructor(binary, { timeoutMs = 15000, maxPending = 8, setupCommands = [], wrapUpMs = Math.min(1500, timeoutMs / 4) } = {}) {
    this.binary = binary;
    this.setupCommands = setupCommands;
    this.timeoutMs = timeoutMs;
    this.maxPending = maxPending;
    // This long before a job's deadline its search is asked to stop and report what it has.
    this.wrapUpMs = wrapUpMs;
    this.queue = Promise.resolve();
  }

  // Refreshes the running job's deadline (e.g. when a user request adopts an in-flight ponder).
  resetDeadline() {
    this.resetActiveDeadline?.();
  }

  start() {
    const proc = spawn(this.binary);
    const session = { proc, lines: [], buffer: '', waiters: new Set(), error: null, jobAbort: null, ready: false, searching: false };
    this.session = session;
    const fail = (error) => {
      session.error = error;
      for (const wake of session.waiters) wake();
    };
    proc.on('error', fail);
    proc.on('exit', () => fail(new Error('Engine process exited')));
    proc.stdin.on('error', fail);
    proc.stderr.resume();
    proc.stdout.on('data', (data) => {
      session.buffer += data.toString();
      const lines = session.buffer.split(/\r?\n/);
      session.buffer = lines.pop();
      const ready = lines.map((line) => line.trim()).filter(Boolean);
      if (ready.some((line) => line.startsWith('bestmove'))) session.searching = false;
      session.lines.push(...ready);
      for (const wake of session.waiters) wake();
    });
    this.send('uci');
    for (const command of this.setupCommands) this.send(command);
    this.send('isready');
    return session;
  }

  send(command) {
    const session = this.session;
    if (!session || session.error) throw session?.error || new Error('Engine stopped');
    if (command.startsWith('go ') && !command.startsWith('go perft')) session.searching = true;
    session.proc.stdin.write(`${command}\n`);
    // Engine startup or a preceding command may have consumed the search budget.
    if (command.startsWith('go ') && this.wrapUpDue) this.finishSearch();
  }

  async waitFor(predicate, timeoutMs = 4000) {
    const session = this.session;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (session.error) throw session.error;
      if (session.jobAbort) throw session.jobAbort;
      const index = session.lines.findIndex(predicate);
      if (index >= 0) return session.lines.splice(0, index + 1).at(-1);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Engine timeout');
      await new Promise((resolve, reject) => {
        const wake = () => { clearTimeout(timer); session.waiters.delete(wake); resolve(); };
        const timer = setTimeout(() => { session.waiters.delete(wake); reject(new Error('Engine timeout')); }, remaining);
        session.waiters.add(wake);
      });
    }
  }

  // Ends the running search but keeps its job: the engine answers `stop` with its best move so far.
  finishSearch() {
    const session = this.session;
    if (!session?.searching || session.error || session.jobAbort) return;
    this.stoppedEarly = true;
    this.send('stop');
  }

  // Interrupts an active search with UCI `stop`, waits for `bestmove` so no search output can
  // leak into the next job, then drains to `readyok`; skips `stop` when no search is active so
  // non-search jobs (such as perft) recover immediately without restarting the process.
  async gracefulStop(error, graceMs = 200) {
    const session = this.session;
    if (!session || session.error || !session.ready) {
      this.stop(error);
      return;
    }
    session.jobAbort = null;
    try {
      if (session.searching) {
        this.send('stop');
        await this.waitFor((line) => line.startsWith('bestmove'), graceMs);
        session.searching = false;
      }
      this.send('isready');
      await this.waitFor((line) => line === 'readyok', graceMs);
    } catch {
      this.stop(error);
    }
  }

  stop(error = new Error('Engine stopped')) {
    const session = this.session;
    if (!session) return;
    session.error = error;
    for (const wake of session.waiters) wake();
    session.proc.kill('SIGKILL');
    this.session = null;
  }

  run(task, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.pending >= this.maxPending) return Promise.reject(Object.assign(new Error('Engine busy. Try again shortly.'), { statusCode: 429 }));
    this.pending += 1;
    const deadline = Date.now() + this.timeoutMs;
    const cancelled = Promise.withResolvers();
    const cancelQueued = () => cancelled.reject(signal.reason);
    signal?.addEventListener('abort', cancelQueued, { once: true });
    const job = this.queue.then(async () => {
      signal?.removeEventListener('abort', cancelQueued);
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw Object.assign(new Error('Engine queue timeout'), { statusCode: 503 });
      let timer;
      let wrapUpTimer;
      this.stoppedEarly = false;
      const abort = () => {
        if (!this.session?.ready) {
          this.stop(signal.reason);
          return;
        }
        this.session.jobAbort = signal.reason || new Error('Engine job aborted');
        for (const wake of this.session.waiters) wake();
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        if (!this.session || this.session.error) { this.stop(); this.start(); }
        const armTimer = (ms) => {
          clearTimeout(timer);
          clearTimeout(wrapUpTimer);
          this.wrapUpDue = false;
          wrapUpTimer = setTimeout(() => {
            this.wrapUpDue = true;
            this.finishSearch();
          }, Math.max(0, ms - this.wrapUpMs));
          timer = setTimeout(() => this.stop(new Error('Engine job deadline exceeded')), ms);
        };
        armTimer(deadline - Date.now());
        this.resetActiveDeadline = () => armTimer(this.timeoutMs);
        if (!this.session.ready) {
          await this.waitFor((line) => line === 'uciok');
          await this.waitFor((line) => line === 'readyok');
          this.session.ready = true;
        }
        return await task(this);
      } catch (error) {
        if (signal?.aborted) await this.gracefulStop(error);
        else this.stop(error);
        throw error;
      } finally {
        clearTimeout(timer);
        clearTimeout(wrapUpTimer);
        this.wrapUpDue = false;
        this.resetActiveDeadline = null;
        if (this.session) this.session.jobAbort = null;
        signal?.removeEventListener('abort', abort);
      }
    });
    // Release a cancelled queue slot immediately, while keeping active jobs serialized.
    const result = Promise.race([job, cancelled.promise]).finally(() => {
      signal?.removeEventListener('abort', cancelQueued);
      this.pending -= 1;
    });
    this.queue = job.catch(() => { });
    return result;
  }
}
