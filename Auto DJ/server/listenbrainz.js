// ListenBrainz / MusicBrainz client (server side). Free, no key needed for
// everything we use; an optional ListenBrainz user token enables the batched
// MBID mapper (/1/metadata/lookup), which is better and faster than search.
// Every call goes through a per-host Limiter and identifies us with a proper
// User-Agent, as MetaBrainz requires.

import { Limiter } from './ratelimit.js';

export const ALGORITHMS = {
  recordings: 'session_based_days_7500_session_300_contribution_5_threshold_15_limit_50_skip_30',
  artists: 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30',
};

export class UpstreamError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export class ListenBrainz {
  constructor({
    fetchImpl = globalThis.fetch, userAgent, token = '', rps = 1, sleep,
    api = 'https://api.listenbrainz.org', labs = 'https://labs.api.listenbrainz.org', mb = 'https://musicbrainz.org',
    maxRetries = 4,
  } = {}) {
    this.fetch = fetchImpl;
    this.ua = userAgent ?? 'PlaylistFlow/0.2 ( https://github.com/SainteCroquette/AutoDJ )';
    this.token = token;
    this.urls = { api, labs, mb };
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    // Separate pacing per host. api.listenbrainz.org advertises 30 req / 10 s.
    this.limit = {
      api: new Limiter({ rps: Math.max(rps, 2), sleep: this.sleep }),
      labs: new Limiter({ rps, sleep: this.sleep }),
      mb: new Limiter({ rps: 1, sleep: this.sleep }),
    };
    this.maxRetries = maxRetries;
    this.stats = { requests: 0, retries: 0, errors: 0 };
  }

  async _req(host, path, { method = 'GET', body, auth = false } = {}) {
    const url = `${this.urls[host]}${path}`;
    for (let attempt = 0; ; attempt++) {
      const res = await this.limit[host].schedule(async () => {
        this.stats.requests++;
        try {
          return await this.fetch(url, {
            method,
            headers: {
              'User-Agent': this.ua,
              Accept: 'application/json',
              ...(body ? { 'Content-Type': 'application/json' } : {}),
              ...(auth && this.token ? { Authorization: `Token ${this.token}` } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
          });
        } catch (e) {
          return { status: -1, ok: false, error: e };
        }
      });
      if (res.ok) {
        const remaining = Number(res.headers?.get?.('X-RateLimit-Remaining'));
        const resetIn = Number(res.headers?.get?.('X-RateLimit-Reset-In'));
        if (remaining === 0 && resetIn > 0) this.limit[host].pause(resetIn * 1000);
        return res.json();
      }
      if (res.status === 404) return null;
      const retryable = res.status === -1 || res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.maxRetries) {
        this.stats.errors++;
        throw new UpstreamError(`${host} ${method} ${path.split('?')[0]} → ${res.status}`, res.status);
      }
      this.stats.retries++;
      const resetIn = Number(res.headers?.get?.('X-RateLimit-Reset-In')) || Number(res.headers?.get?.('Retry-After'));
      const wait = resetIn > 0 ? resetIn * 1000 + 250 : Math.min(30000, 1000 * 2 ** attempt);
      this.limit[host].pause(wait);
    }
  }

  /** Free-text recording search → candidates [{recording_mbid, recording_name, artist_credit_name, release_name}] */
  async searchRecording(artist, title) {
    const q = encodeURIComponent(`${artist} ${title}`.slice(0, 250));
    return (await this._req('labs', `/recording-search/json?query=${q}`)) ?? [];
  }

  /** MusicBrainz structured search, second chance when labs search finds nothing usable. */
  async searchMusicBrainz(artist, title) {
    const esc = (s) => s.replace(/(["\\])/g, '\\$1');
    const q = encodeURIComponent(`recording:"${esc(title)}" AND artist:"${esc(artist)}"`);
    const json = await this._req('mb', `/ws/2/recording/?query=${q}&limit=15&fmt=json`);
    return (json?.recordings ?? []).map((r) => ({
      recording_mbid: r.id,
      recording_name: r.title + (r.disambiguation ? ` (${r.disambiguation})` : ''),
      artist_credit_name: (r['artist-credit'] ?? []).map((c) => `${c.name}${c.joinphrase ?? ''}`).join(''),
      release_name: r.releases?.[0]?.title ?? '',
    }));
  }

  /** Batched MBID mapper (needs token). items: [{artist_name, recording_name}] → same order */
  async lookupBatch(items) {
    if (!this.token) throw new UpstreamError('ListenBrainz token required for lookup', 401);
    const res = await this._req('api', '/1/metadata/lookup/', { method: 'POST', body: { recordings: items }, auth: true });
    return Array.isArray(res) ? res : [];
  }

  /** {mbid → total_listen_count} */
  async popularity(mbids) {
    const out = new Map();
    for (let i = 0; i < mbids.length; i += 500) {
      const res = await this._req('api', '/1/popularity/recording', { method: 'POST', body: { recording_mbids: mbids.slice(i, i + 500) } });
      for (const r of res ?? []) out.set(r.recording_mbid, r.total_listen_count ?? 0);
    }
    return out;
  }

  /** Recording metadata incl. artist MBIDs and tags (recording, artist, release group). */
  async recordingMetadata(mbids) {
    const out = {};
    for (let i = 0; i < mbids.length; i += 200) {
      const res = await this._req('api', '/1/metadata/recording/', { method: 'POST', body: { recording_mbids: mbids.slice(i, i + 200), inc: 'artist tag' } });
      Object.assign(out, res ?? {});
    }
    return out;
  }

  /** Similar recordings for several seeds → {seedMbid: [{mbid, artist, name, score}]} */
  async similarRecordings(mbids) {
    const out = Object.fromEntries(mbids.map((m) => [m, []]));
    const res = await this._req('labs', '/similar-recordings/json', { method: 'POST', body: [{ recording_mbids: mbids, algorithm: ALGORITHMS.recordings }] });
    for (const r of res ?? []) {
      if (!out[r.reference_mbid]) continue;
      out[r.reference_mbid].push({ mbid: r.recording_mbid, artist: r.artist_credit_name, name: r.recording_name, score: r.score });
    }
    return out;
  }

  /** Similar artists for one artist → [{mbid, name, score}] */
  async similarArtists(mbid) {
    const res = await this._req('labs', `/similar-artists/json?artist_mbids=${mbid}&algorithm=${ALGORITHMS.artists}`);
    return (res ?? []).filter((a) => a.artist_mbid !== mbid).map((a) => ({ mbid: a.artist_mbid, name: a.name, score: a.score }));
  }
}
