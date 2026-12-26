// In-memory job queue. Results live 1 h after completion (the durable part is
// the SQLite cache — re-running a finished job is cheap).

import { randomUUID } from 'node:crypto';

export class Jobs {
  constructor(run, { concurrency = 2, keepMs = 3600000, now = () => Date.now() } = {}) {
    this.run = run; // async (input, {onProgress, signal}) → result
    this.concurrency = concurrency;
    this.keepMs = keepMs;
    this.now = now;
    this.jobs = new Map();
    this.queue = [];
    this.active = 0;
  }

  create(input) {
    const id = randomUUID();
    const job = { id, status: 'queued', createdAt: this.now(), progress: { phase: 'queued', overall: 0 }, input, abort: new AbortController() };
    this.jobs.set(id, job);
    this.queue.push(job);
    this._pump();
    return id;
  }

  get(id) {
    const j = this.jobs.get(id);
    if (!j) return null;
    return {
      id: j.id, status: j.status, progress: j.progress, error: j.error,
      position: j.status === 'queued' ? this.queue.indexOf(j) + 1 : 0,
      ...(j.status === 'done' ? { result: j.result } : {}),
    };
  }

  cancel(id) {
    const j = this.jobs.get(id);
    if (!j) return false;
    j.abort.abort();
    if (j.status === 'queued') { this.queue.splice(this.queue.indexOf(j), 1); j.status = 'cancelled'; j.finishedAt = this.now(); }
    return true;
  }

  get counts() {
    return { queued: this.queue.length, running: this.active, total: this.jobs.size };
  }

  async whenIdle() {
    while (this.active || this.queue.length) await new Promise((r) => setTimeout(r, 5));
  }

  _gc() {
    const t = this.now();
    for (const [id, j] of this.jobs) if (j.finishedAt != null && t - j.finishedAt > this.keepMs) this.jobs.delete(id);
  }

  _pump() {
    this._gc();
    while (this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.active++;
      job.status = 'running';
      this.run(job.input, { onProgress: (p) => { job.progress = p; }, signal: job.abort.signal })
        .then((result) => { job.result = result; job.status = 'done'; job.progress = { phase: 'done', overall: 1 }; })
        .catch((e) => { job.status = job.abort.signal.aborted ? 'cancelled' : 'error'; job.error = e.message; })
        .finally(() => { job.finishedAt = this.now(); job.input = null; this.active--; this._pump(); });
    }
  }
}
