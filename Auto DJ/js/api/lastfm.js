// Last.fm client (read-only methods: an API key is enough, no secret, no
// user auth). Polite: ≤ ~4 requests/s with jitter, exponential backoff on
// rate-limit / transient errors, every response cached (IndexedDB).
// Failures never throw out of fetchLastfmData: the track just has no data.

import { cleanQueryTitle, normArtist } from '../core/normalize.js';
import { MemoryCache } from './cache.js';

const API = 'https://ws.audioscrobbler.com/2.0/';
const RETRYABLE = new Set([8, 11, 16, 29]); // operation failed, service offline, temporary, rate limit
const FATAL = new Set([4, 10, 26]); // auth failed, invalid key, suspended key

export class LastfmError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

const asArray = (x) => (Array.isArray(x) ? x : x ? [x] : []);

export class LastfmClient {
  constructor({ apiKey, cache = new MemoryCache(), fetchImpl = globalThis.fetch?.bind(globalThis), rps = 4, sleep, maxRetries = 4 } = {}) {
    if (!apiKey) throw new LastfmError('Missing Last.fm API key', 10);
    this.apiKey = apiKey;
    this.cache = cache;
    this.fetch = fetchImpl;
    this.interval = 1000 / rps;
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxRetries = maxRetries;
    this.nextSlot = 0;
    this.stats = { requests: 0, cacheHits: 0, errors: 0 };
  }

  async _throttle() {
    const now = Date.now();
    const wait = Math.max(0, this.nextSlot - now);
    this.nextSlot = Math.max(now, this.nextSlot) + this.interval + Math.random() * 60;
    if (wait) await this.sleep(wait);
  }

  /** Raw call with cache + retries. Returns parsed JSON, or null if not found. */
  async call(method, params) {
    const key = `${method}|${Object.entries(params).map(([k, v]) => `${k}=${String(v).toLowerCase()}`).join('&')}`;
    const cached = await this.cache.get(key);
    if (cached !== undefined) { this.stats.cacheHits++; return cached; }

    const url = new URL(API);
    url.search = new URLSearchParams({ method, ...params, api_key: this.apiKey, format: 'json', autocorrect: '1' }).toString();
    let attempt = 0;
    for (;;) {
      await this._throttle();
      this.stats.requests++;
      let json = null;
      let status = 0;
      try {
        const res = await this.fetch(url.toString());
        status = res.status;
        json = await res.json().catch(() => null);
      } catch (e) {
        status = -1; // network / CORS
      }
      const code = json?.error;
      if (json && !code) { await this.cache.set(key, json); return json; }
      if (code === 6) { await this.cache.set(key, null); return null; } // not found: cache the miss
      if (FATAL.has(code)) throw new LastfmError(`Last.fm: ${json.message} (check your API key)`, code);
      const retryable = RETRYABLE.has(code) || status === -1 || status === 429 || status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        this.stats.errors++;
        return undefined; // transient failure: not cached, caller treats as "no data"
      }
      attempt++;
      await this.sleep(Math.min(30000, 500 * 2 ** attempt) + Math.random() * 400);
    }
  }

  async trackSimilar(artist, title, limit = 100) {
    const json = await this.call('track.getSimilar', { artist, track: cleanQueryTitle(title), limit });
    if (json === undefined) return undefined;
    return asArray(json?.similartracks?.track).map((t) => ({ artist: t.artist?.name ?? '', name: t.name, match: Number(t.match) || 0 }));
  }

  async trackTags(artist, title) {
    const json = await this.call('track.getTopTags', { artist, track: cleanQueryTitle(title) });
    if (json === undefined) return undefined;
    return asArray(json?.toptags?.tag).map((t) => ({ name: t.name, count: Number(t.count) || 0 }));
  }

  async artistSimilar(artist, limit = 100) {
    const json = await this.call('artist.getSimilar', { artist, limit });
    if (json === undefined) return undefined;
    return asArray(json?.similarartists?.artist).map((a) => ({ name: a.name, match: Number(a.match) || 0 }));
  }

  async artistTags(artist) {
    const json = await this.call('artist.getTopTags', { artist });
    if (json === undefined) return undefined;
    return asArray(json?.toptags?.tag).map((t) => ({ name: t.name, count: Number(t.count) || 0 }));
  }
}

async function pool(tasks, concurrency, onDone) {
  let i = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (i < tasks.length) {
      const task = tasks[i++];
      try { await task(); } catch (e) { if (e instanceof LastfmError && FATAL.has(e.code)) throw e; }
      onDone?.();
    }
  });
  await Promise.all(workers);
}

/**
 * Fetch everything the pipeline needs for a list of tracks.
 * @returns {Promise<{trackSimilar, trackTags, artistSimilar, artistTags, failures}>}
 */
export async function fetchLastfmData(client, tracks, { onProgress, concurrency = 3, signal } = {}) {
  const data = { trackSimilar: new Map(), trackTags: new Map(), artistSimilar: new Map(), artistTags: new Map(), failures: [] };
  const artists = new Map(); // normArtist → display name
  for (const t of tracks) if (t.artists[0]) artists.set(normArtist(t.artists[0]), t.artists[0]);

  const tasks = [];
  const guard = (fn) => async () => { if (signal?.aborted) throw new Error('aborted'); await fn(); };
  for (const t of tracks) {
    const a = t.artists[0] ?? '';
    tasks.push(guard(async () => {
      const r = await client.trackSimilar(a, t.name);
      if (r === undefined) data.failures.push({ id: t.id, what: 'track.getSimilar' });
      data.trackSimilar.set(t.id, r ?? []);
    }));
    tasks.push(guard(async () => { data.trackTags.set(t.id, (await client.trackTags(a, t.name)) ?? []); }));
  }
  for (const [key, name] of artists) {
    tasks.push(guard(async () => { data.artistSimilar.set(key, (await client.artistSimilar(name)) ?? []); }));
    tasks.push(guard(async () => { data.artistTags.set(key, (await client.artistTags(name)) ?? []); }));
  }
  let done = 0;
  await pool(tasks, concurrency, () => onProgress?.(++done, tasks.length));
  return data;
}
