// Tiny persistent key/value cache: IndexedDB in the browser, in-memory Map
// elsewhere (tests / private mode). Entries expire after `ttlDays`.

export class MemoryCache {
  constructor() { this.map = new Map(); }
  async get(key) { return this.map.get(key); }
  async set(key, value) { this.map.set(key, value); }
  async clear() { this.map.clear(); }
  async size() { return this.map.size; }
}

export class IdbCache {
  constructor(name = 'playlist-flow', store = 'kv', ttlDays = 30) {
    this.store = store;
    this.ttl = ttlDays * 86400000;
    this.mem = new Map();
    this.ready = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null); // private mode etc. → memory only
    });
  }

  async _tx(mode, fn) {
    const db = await this.ready;
    if (!db) return undefined;
    return new Promise((resolve) => {
      const tx = db.transaction(this.store, mode);
      const req = fn(tx.objectStore(this.store));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => resolve(undefined);
    });
  }

  async get(key) {
    if (this.mem.has(key)) return this.mem.get(key);
    const rec = await this._tx('readonly', (s) => s.get(key));
    if (!rec || Date.now() - rec.t > this.ttl) return undefined;
    this.mem.set(key, rec.v);
    return rec.v;
  }

  async set(key, value) {
    this.mem.set(key, value);
    await this._tx('readwrite', (s) => s.put({ t: Date.now(), v: value }, key));
  }

  async clear() {
    this.mem.clear();
    await this._tx('readwrite', (s) => s.clear());
  }

  async size() {
    return (await this._tx('readonly', (s) => s.count())) ?? this.mem.size;
  }
}

export function defaultCache(name) {
  return typeof indexedDB === 'undefined' ? new MemoryCache() : new IdbCache('playlist-flow', name);
}
