// Keeps the latest analysis snapshot and recomputes it, off the main thread, when the data changes.
import { Worker } from 'node:worker_threads';

const EDIT_DELAY_MS = 2000; // uploads, deletes, places, Immich: show the change quickly
const PING_DELAY_MS = 30000; // OwnTracks points arrive in streams: wait for a quiet moment ...
const MAX_DELAY_MS = 120000; // ... but never longer than this after the first pending change

// One worker per run: the arrays move back to this thread and the worker's memory goes away with it.
export function computeInWorker(inputs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./analysis-worker.mjs', import.meta.url));
    worker.once('message', (m) => {
      worker.terminate();
      if (m.error) reject(new Error(m.error));
      else resolve(m);
    });
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('The analysis worker stopped without an answer.'))); // no-op once settled
    worker.postMessage(inputs);
  });
}

export class Analyzer {
  // load() gathers the inputs ({ files, places, immichJson }); compute(inputs) returns { data, core, parts }.
  constructor({ load, compute = computeInWorker, onError = (err) => console.error('Analysis:', err.message) }) {
    Object.assign(this, { load, compute, onError });
    this.latest = null;
    this.prefix = Date.now().toString(36); // versions stay unique across restarts
    this.count = 0;
    this.edits = 0; // user-visible changes so far; a snapshot records how many it includes
    this.timer = null;
    this.firstPendingAt = null;
    this.editPending = false;
    this.running = false;
    this.queued = false;
    this.waiters = [];
  }

  // A data change: 'edit' (user action) or 'ping' (phone location).
  trigger(kind) {
    const now = Date.now();
    this.firstPendingAt ??= now;
    if (kind !== 'ping') {
      this.editPending = true;
      this.edits++;
    }
    const due = Math.min(now + (this.editPending ? EDIT_DELAY_MS : PING_DELAY_MS), this.firstPendingAt + MAX_DELAY_MS);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(), Math.max(0, due - now));
    this.timer.unref?.(); // a pending recalculation alone doesn't keep the process alive
  }

  fire() {
    this.timer = null;
    this.firstPendingAt = null;
    this.editPending = false;
    if (this.running) this.queued = true;
    else this.run();
  }

  async run() {
    this.running = true;
    try {
      const edits = this.edits;
      const result = await this.compute(await this.load());
      this.latest = { version: `${this.prefix}-${++this.count}`, edits, ...result };
      for (const w of this.waiters.splice(0)) w.resolve(this.latest);
    } catch (err) {
      this.onError(err);
      if (!this.latest) for (const w of this.waiters.splice(0)) w.reject(err);
    } finally {
      this.running = false;
      if (this.queued) {
        this.queued = false;
        this.run();
      }
    }
  }

  // True while a change (other than phone pings) isn't in the latest snapshot yet.
  get pending() {
    return !this.latest || this.edits > this.latest.edits;
  }

  // The latest snapshot; waits only when none exists yet (and starts the first run if needed).
  current() {
    if (this.latest) return Promise.resolve(this.latest);
    if (!this.running && !this.timer) this.run();
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}
