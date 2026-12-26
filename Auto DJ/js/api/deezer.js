// OPTIONAL tempo layer: Deezer's public API exposes `bpm` on track objects,
// no key needed. It sends no CORS headers, so the browser can only reach it via
// JSONP (a <script> tag) — which means trusting api.deezer.com with code
// execution on this page. That's why it is OFF by default and opt-in in the UI.
// Best effort: BPM is often 0/missing; any failure → no BPM, never an error.

import { cleanQueryTitle } from '../core/normalize.js';
import { MemoryCache } from './cache.js';

let counter = 0;

export function jsonp(url, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const cb = `__pf_dz_${Date.now()}_${counter++}`;
    const script = document.createElement('script');
    const done = (v) => {
      clearTimeout(timer);
      delete globalThis[cb];
      script.remove();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    globalThis[cb] = (data) => done(data);
    script.onerror = () => done(null);
    script.src = `${url}${url.includes('?') ? '&' : '?'}output=jsonp&callback=${cb}`;
    document.head.appendChild(script);
  });
}

export class DeezerBpm {
  constructor({ cache = new MemoryCache(), request = jsonp, sleep } = {}) {
    this.cache = cache;
    this.request = request;
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async bpmFor(track) {
    const key = `bpm|${track.isrc ?? ''}|${track.artists[0]}|${track.name}`.toLowerCase();
    const cached = await this.cache.get(key);
    if (cached !== undefined) return cached;
    let full = null;
    if (track.isrc) full = await this.request(`https://api.deezer.com/track/isrc:${encodeURIComponent(track.isrc)}`);
    if (!full || full.error) {
      const q = `artist:"${track.artists[0] ?? ''}" track:"${cleanQueryTitle(track.name)}"`;
      const res = await this.request(`https://api.deezer.com/search?limit=1&q=${encodeURIComponent(q)}`);
      const id = res?.data?.[0]?.id;
      await this.sleep(120); // Deezer quota: 50 requests / 5 s
      full = id ? await this.request(`https://api.deezer.com/track/${id}`) : null;
    }
    if (full === null) return null; // network/timeout: don't cache
    const bpm = Number(full?.bpm) > 40 ? Math.round(Number(full.bpm)) : 0;
    await this.cache.set(key, bpm);
    await this.sleep(120);
    return bpm || null;
  }

  async fetchAll(tracks, onProgress) {
    const bpm = new Map();
    let i = 0;
    for (const t of tracks) {
      try {
        const v = await this.bpmFor(t);
        if (v) bpm.set(t.id, v);
      } catch { /* best effort */ }
      onProgress?.(++i, tracks.length);
    }
    return bpm;
  }
}
