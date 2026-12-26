// Enrichment job: Spotify tracks in → similarity data out, served from the
// shared cache wherever possible. Upstream failures never abort the job: the
// track just gets less data and is listed in `failures`.

import { trackKey, normArtist, cleanQueryTitle } from '../js/core/normalize.js';
import { filterCandidates, pickBest } from './resolve.js';

export const TTL = { map: 180, mapMiss: 14, meta: 60, simrec: 30, simart: 30, bpm: 180, bpmMiss: 30 };
const PHASES = [['match', 0.45], ['meta', 0.05], ['similar-songs', 0.2], ['similar-artists', 0.25], ['tempo', 0.05]];

/** Keep the first (best) entry per MBID — upstream lists can repeat items. */
const dedupe = (list) => {
  const seen = new Set();
  return list.filter((x) => { const k = x.mbid ?? `${x.artist}|${x.name}`; if (seen.has(k)) return false; seen.add(k); return true; });
};

const normalise = (list, cap = 100) => {
  const max = Math.max(0, ...list.map((x) => x.score ?? 0));
  return dedupe(list.slice().sort((a, b) => (b.score ?? 0) - (a.score ?? 0))).slice(0, cap)
    .map(({ score, ...rest }) => ({ ...rest, match: max > 0 ? Math.round((score / max) * 1000) / 1000 : 0 }));
};
const tagList = (arr) => (arr ?? []).map((t) => ({ name: t.tag, count: t.count ?? 1 }));

/**
 * @param {Array<{id, name, artists: string[]}>} tracks
 * @param {{lb, cache, deezer?, bpm?: boolean, onProgress?, signal?}} deps
 */
export async function enrich(tracks, { lb, cache, deezer = null, bpm = false, onProgress, signal } = {}) {
  const started = Date.now();
  const failures = [];
  const stats = { tracks: tracks.length, matched: 0, cacheHits: 0, upstreamBefore: lb.stats.requests };
  const phases = bpm && deezer ? PHASES : PHASES.filter(([p]) => p !== 'tempo');
  const weightSum = phases.reduce((s, [, w]) => s + w, 0);
  const progress = (phase, done, total) => {
    let before = 0;
    for (const [p, w] of phases) { if (p === phase) break; before += w; }
    const w = phases.find(([p]) => p === phase)?.[1] ?? 0;
    onProgress?.({ phase, done, total, overall: (before + (total ? (done / total) * w : w)) / weightSum });
  };
  const check = () => { if (signal?.aborted) throw new Error('cancelled'); };
  const hit = (v) => { if (v !== undefined) stats.cacheHits++; return v; };

  // ---- 1. match Spotify tracks to MusicBrainz recordings
  const mapping = new Map(); // track id → {mbid, artist, name} | null
  const misses = [];
  for (const t of tracks) {
    const v = hit(cache.get('map', trackKey(t.artists[0] ?? '', t.name)));
    if (v !== undefined) mapping.set(t.id, v);
    else misses.push(t);
  }
  let done = tracks.length - misses.length;
  progress('match', done, tracks.length);
  const unique = new Map(); // key → [tracks] (same song twice in a playlist = one lookup)
  for (const t of misses) {
    const k = trackKey(t.artists[0] ?? '', t.name);
    if (!unique.has(k)) unique.set(k, []);
    unique.get(k).push(t);
  }
  const resolved = new Map(); // key → result
  const pending = []; // {key, track, filtered}
  if (lb.token) {
    const keys = [...unique.keys()];
    for (let i = 0; i < keys.length; i += 50) {
      check();
      const batch = keys.slice(i, i + 50);
      try {
        const res = await lb.lookupBatch(batch.map((k) => { const t = unique.get(k)[0]; return { artist_name: t.artists[0] ?? '', recording_name: cleanQueryTitle(t.name) }; }));
        batch.forEach((k, j) => {
          const r = res[j];
          if (r?.recording_mbid) resolved.set(k, { mbid: r.recording_mbid, artist: r.artist_credit_name, name: r.recording_name });
        });
      } catch (e) {
        failures.push({ what: 'lookup', error: e.message });
      }
      done += batch.reduce((s, k) => s + unique.get(k).length, 0) * 0.5;
      progress('match', Math.min(done, tracks.length), tracks.length);
    }
  }
  for (const [k, ts] of unique) {
    if (resolved.has(k)) continue;
    check();
    const t = ts[0];
    try {
      let filtered = filterCandidates(t, await lb.searchRecording(t.artists[0] ?? '', cleanQueryTitle(t.name)));
      if (!filtered.length) filtered = filterCandidates(t, await lb.searchMusicBrainz(t.artists[0] ?? '', cleanQueryTitle(t.name)));
      pending.push({ key: k, filtered });
    } catch (e) {
      failures.push({ id: t.id, what: 'search', error: e.message });
      pending.push({ key: k, filtered: [], failed: true });
    }
    done += lb.token ? ts.length * 0.5 : ts.length;
    progress('match', Math.min(done, tracks.length), tracks.length);
  }
  if (pending.length) {
    let pop = new Map();
    try {
      pop = await lb.popularity([...new Set(pending.flatMap((p) => p.filtered.map((c) => c.recording_mbid)))]);
    } catch (e) {
      failures.push({ what: 'popularity', error: e.message });
    }
    for (const p of pending) {
      const best = pickBest(p.filtered, pop);
      const value = best ? { mbid: best.recording_mbid, artist: best.artist_credit_name, name: best.recording_name } : null;
      if (!p.failed) resolved.set(p.key, value);
    }
  }
  for (const [k, value] of resolved) {
    cache.set('map', k, value, value ? TTL.map : TTL.mapMiss);
    for (const t of unique.get(k)) mapping.set(t.id, value);
  }
  for (const t of tracks) if (mapping.get(t.id)?.mbid) stats.matched++;
  progress('match', tracks.length, tracks.length);

  // ---- 2. metadata: artist MBIDs + tags
  const mbids = [...new Set([...mapping.values()].filter(Boolean).map((m) => m.mbid))];
  const meta = new Map();
  const metaMiss = mbids.filter((m) => { const v = hit(cache.get('meta', m)); if (v !== undefined) meta.set(m, v); return v === undefined; });
  progress('meta', 0, 1);
  if (metaMiss.length) {
    check();
    try {
      const res = await lb.recordingMetadata(metaMiss);
      for (const m of metaMiss) {
        const r = res[m];
        const v = r ? {
          artists: (r.artist?.artists ?? []).map((a) => ({ mbid: a.artist_mbid, name: a.name })),
          recTags: tagList(r.tag?.recording),
          rgTags: tagList(r.tag?.release_group),
          artistTags: tagList(r.tag?.artist),
        } : { artists: [], recTags: [], rgTags: [], artistTags: [] };
        cache.set('meta', m, v, TTL.meta);
        meta.set(m, v);
      }
    } catch (e) {
      failures.push({ what: 'metadata', error: e.message });
    }
  }
  progress('meta', 1, 1);

  // ---- 3. similar recordings (batched)
  const simrec = new Map();
  const recMiss = mbids.filter((m) => { const v = hit(cache.get('simrec', m)); if (v !== undefined) simrec.set(m, v); return v === undefined; });
  for (let i = 0; i < recMiss.length; i += 10) {
    check();
    const batch = recMiss.slice(i, i + 10);
    try {
      const res = await lb.similarRecordings(batch);
      for (const m of batch) {
        const v = normalise(res[m] ?? []);
        cache.set('simrec', m, v, v.length ? TTL.simrec : TTL.mapMiss);
        simrec.set(m, v);
      }
    } catch (e) {
      failures.push({ what: 'similar-recordings', error: e.message });
    }
    progress('similar-songs', i + batch.length, recMiss.length);
  }
  progress('similar-songs', 1, 1);

  // ---- 4. similar artists (one call per artist)
  const primaryArtist = new Map(); // track id → {mbid, name}
  for (const t of tracks) {
    const m = mapping.get(t.id);
    const a = m ? meta.get(m.mbid)?.artists?.[0] : null;
    if (a?.mbid) primaryArtist.set(t.id, a);
  }
  const artistMbids = [...new Set([...primaryArtist.values()].map((a) => a.mbid))];
  const simart = new Map();
  const artMiss = artistMbids.filter((m) => { const v = hit(cache.get('simart', m)); if (v !== undefined) simart.set(m, v); return v === undefined; });
  for (const [i, m] of artMiss.entries()) {
    check();
    try {
      const v = normalise(await lb.similarArtists(m));
      cache.set('simart', m, v, v.length ? TTL.simart : TTL.mapMiss);
      simart.set(m, v);
    } catch (e) {
      failures.push({ what: 'similar-artists', error: e.message });
    }
    progress('similar-artists', i + 1, artMiss.length);
  }
  progress('similar-artists', 1, 1);

  // ---- 5. tempo (optional)
  const bpmById = new Map();
  if (bpm && deezer) {
    for (const [i, t] of tracks.entries()) {
      check();
      const k = trackKey(t.artists[0] ?? '', t.name);
      let v = hit(cache.get('bpm', k));
      if (v === undefined) {
        v = await deezer.bpm(t.artists[0] ?? '', t.name);
        if (v !== undefined) cache.set('bpm', k, v, v ? TTL.bpm : TTL.bpmMiss);
      }
      if (v) bpmById.set(t.id, v);
      progress('tempo', i + 1, tracks.length);
    }
  }

  // ---- assemble
  const outTracks = {};
  const outArtists = {};
  for (const t of tracks) {
    const m = mapping.get(t.id);
    const md = m ? meta.get(m.mbid) : null;
    const pa = primaryArtist.get(t.id);
    outTracks[t.id] = {
      mbid: m?.mbid ?? null,
      artistMbid: pa?.mbid ?? null,
      similar: m ? dedupe(simrec.get(m.mbid) ?? []) : [],
      tags: md ? [...md.recTags, ...md.rgTags] : [],
      ...(bpmById.has(t.id) ? { bpm: bpmById.get(t.id) } : {}),
    };
    const ak = normArtist(t.artists[0] ?? '');
    if (ak && !outArtists[ak]) outArtists[ak] = { mbid: pa?.mbid ?? null, similar: pa ? dedupe(simart.get(pa.mbid) ?? []) : [], tags: md?.artistTags ?? [] };
    else if (ak && md && !outArtists[ak].tags.length) outArtists[ak].tags = md.artistTags;
  }
  return {
    tracks: outTracks,
    artists: outArtists,
    failures,
    stats: { ...stats, upstreamRequests: lb.stats.requests - stats.upstreamBefore, ms: Date.now() - started, upstreamBefore: undefined },
  };
}
