// Optional tempo enrichment from Deezer's public API (no key). Server side,
// so plain JSON fetches — no JSONP, nothing executed in the browser.
// BPM is often 0/missing on Deezer: best effort only.

import { Limiter } from './ratelimit.js';
import { cleanQueryTitle } from '../js/core/normalize.js';

export class Deezer {
  constructor({ fetchImpl = globalThis.fetch, sleep, rps = 5 } = {}) {
    this.fetch = fetchImpl;
    this.limit = new Limiter({ rps, sleep }); // quota: 50 requests / 5 s
  }

  async _get(path) {
    return this.limit.schedule(async () => {
      try {
        const res = await this.fetch(`https://api.deezer.com${path}`, { headers: { Accept: 'application/json' } });
        if (!res.ok) return undefined;
        const json = await res.json();
        return json?.error ? null : json;
      } catch {
        return undefined; // transient: don't cache
      }
    });
  }

  /** @returns bpm number, null (unknown), or undefined (transient failure) */
  async bpm(artist, title) {
    const q = encodeURIComponent(`artist:"${artist}" track:"${cleanQueryTitle(title)}"`);
    const found = await this._get(`/search?limit=1&q=${q}`);
    if (found === undefined) return undefined;
    const id = found?.data?.[0]?.id;
    if (!id) return null;
    const track = await this._get(`/track/${id}`);
    if (track === undefined) return undefined;
    const bpm = Number(track?.bpm);
    return bpm > 40 ? Math.round(bpm) : null;
  }
}
