// Client for our own server's API (server/app.js). The server does all the
// ListenBrainz / Deezer work and caches it for everyone; the page only sends
// track names and polls for the result.

import { normArtist } from '../core/normalize.js';

export class FlowServerError extends Error {}

export async function getConfig({ fetchImpl = globalThis.fetch?.bind(globalThis) } = {}) {
  try {
    const res = await fetchImpl('api/config');
    return res.ok ? await res.json() : {};
  } catch {
    return {};
  }
}

/**
 * Run an enrichment job and wait for it.
 * @param {Array<{id, name, artists}>} tracks
 */
export async function enrichOnServer(tracks, { bpm = false, onProgress, signal, fetchImpl = globalThis.fetch?.bind(globalThis), sleep, pollMs = 1000 } = {}) {
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const res = await fetchImpl('api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tracks: tracks.map((t) => ({ id: t.id, name: t.name, artists: t.artists })), options: { bpm } }),
  });
  const created = await res.json().catch(() => ({}));
  if (!res.ok) throw new FlowServerError(created.error ?? `Server error ${res.status}`);
  const { id } = created;
  for (;;) {
    if (signal?.aborted) {
      fetchImpl(`api/jobs/${id}`, { method: 'DELETE' }).catch(() => {});
      throw new FlowServerError('cancelled');
    }
    const r = await fetchImpl(`api/jobs/${id}`);
    const job = await r.json().catch(() => ({}));
    if (!r.ok) throw new FlowServerError(job.error ?? `Server error ${r.status}`);
    onProgress?.(job);
    if (job.status === 'done') return job.result;
    if (job.status === 'error' || job.status === 'cancelled') throw new FlowServerError(`Analysis ${job.status}: ${job.error ?? ''}`);
    await wait(pollMs);
  }
}

/** Server result → the Map-based `data` object js/core/pipeline.js expects. */
export function toPipelineData(result, tracks) {
  const data = {
    trackSimilar: new Map(), trackTags: new Map(), trackMbid: new Map(),
    artistSimilar: new Map(), artistTags: new Map(), artistMbid: new Map(),
    bpm: new Map(), failures: result.failures ?? [],
  };
  for (const t of tracks) {
    const r = result.tracks?.[t.id];
    if (!r) continue;
    data.trackSimilar.set(t.id, r.similar ?? []);
    data.trackTags.set(t.id, r.tags ?? []);
    if (r.mbid) data.trackMbid.set(t.id, r.mbid);
    if (r.bpm) data.bpm.set(t.id, r.bpm);
  }
  for (const [key, a] of Object.entries(result.artists ?? {})) {
    const k = normArtist(key);
    data.artistSimilar.set(k, a.similar ?? []);
    data.artistTags.set(k, a.tags ?? []);
    if (a.mbid) data.artistMbid.set(k, a.mbid);
  }
  if (!data.bpm.size) delete data.bpm;
  return data;
}
