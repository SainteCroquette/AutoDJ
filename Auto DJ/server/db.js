// Shared, persistent cache: one SQLite key/value table (node:sqlite, built
// into Node ≥ 22.13 — no dependency). Values are JSON. Every entry has an
// expiry so similarity data refreshes over time; misses ("not found") are
// cached too, with a shorter TTL, so we don't hammer upstream for unknown songs.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const DAY = 86400000;

export class Cache {
  constructor(path = ':memory:', { now = () => Date.now() } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.now = now;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS kv (
        ns TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (ns, key)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS kv_expiry ON kv (expires_at);
    `);
    this.qGet = this.db.prepare('SELECT value, expires_at FROM kv WHERE ns = ? AND key = ?');
    this.qSet = this.db.prepare('INSERT OR REPLACE INTO kv (ns, key, value, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    this.qStats = this.db.prepare('SELECT ns, COUNT(*) AS n FROM kv GROUP BY ns');
    this.qPurge = this.db.prepare('DELETE FROM kv WHERE expires_at < ?');
  }

  /** @returns value, or undefined when absent/expired */
  get(ns, key) {
    const row = this.qGet.get(ns, key);
    if (!row || row.expires_at < this.now()) return undefined;
    return JSON.parse(row.value);
  }

  set(ns, key, value, ttlDays) {
    const t = this.now();
    this.qSet.run(ns, key, JSON.stringify(value ?? null), t + ttlDays * DAY, t);
  }

  /** get-or-compute helper for single keys */
  async wrap(ns, key, ttlDays, fn, { missTtlDays = 7 } = {}) {
    const hit = this.get(ns, key);
    if (hit !== undefined) return { value: hit, cached: true };
    const value = await fn();
    if (value !== undefined) this.set(ns, key, value, value == null || (Array.isArray(value) && !value.length) ? missTtlDays : ttlDays);
    return { value, cached: false };
  }

  stats() {
    return Object.fromEntries(this.qStats.all().map((r) => [r.ns, r.n]));
  }

  purgeExpired() {
    return this.qPurge.run(this.now()).changes;
  }

  close() { this.db.close(); }
}
