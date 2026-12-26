// Global, per-upstream request pacing. All jobs share one limiter per host, so
// the server as a whole stays polite no matter how many users are analysing.

export class Limiter {
  constructor({ rps = 1, sleep, now = () => Date.now() } = {}) {
    this.interval = 1000 / rps;
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = now;
    this.next = 0;
    this.chain = Promise.resolve();
  }

  /** Delay the next slot (e.g. upstream said "retry in N s"). */
  pause(ms) {
    this.next = Math.max(this.next, this.now() + ms);
  }

  /** Run fn() when a slot is free. Calls are strictly serialised. */
  schedule(fn) {
    const run = this.chain.then(async () => {
      const wait = this.next - this.now();
      if (wait > 0) await this.sleep(wait);
      this.next = this.now() + this.interval;
      return fn();
    });
    this.chain = run.catch(() => {});
    return run;
  }
}
