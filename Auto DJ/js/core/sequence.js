// Sequencing: order piles along a party arc, then order tracks inside piles so
// consecutive songs are as similar as possible (a greedy + 2-opt Hamiltonian
// path, cf. spotify-playlist-sorter / ISMIR 2017 transition costs), and make
// sure the same artist never plays twice in a row.

import { edgeKey } from './similarity.js';
import { normArtist } from './normalize.js';
import { vectorEnergy, cosine } from './tags.js';

export const ARCS = {
  // warm-up → peak (~65% into the night) → late-night cool-down
  // (ends lower than it starts so warm-up and late-night piles don't compete)
  party: (t) => (t < 0.65 ? 0.45 + 0.55 * (t / 0.65) : 1 - (t - 0.65) / 0.35),
  // steady build-up, peak at the end
  ramp: (t) => 0.15 + 0.85 * t,
  // quick warm-up, long high plateau, short landing
  plateau: (t) => (t < 0.2 ? 0.3 + 3 * t : t < 0.85 ? 0.9 : 0.9 - 2.5 * (t - 0.85)),
  // wind down (after-party / dinner)
  descend: (t) => 0.9 - 0.8 * t,
};

export const DEFAULT_SEQ_OPTS = {
  arc: 'party', // key of ARCS, or 'similarity' to ignore energy and chain piles by similarity only
  intra: 'flow', // 'flow' (similarity path) | 'era' (release date) | 'bpm'
  arcWeight: 1, // weight of fitting the energy curve
  transitionWeight: 0.4, // weight of smooth pile→pile transitions
};

const median = (xs) => {
  const a = xs.filter((x) => x != null && !Number.isNaN(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const yearOf = (t) => {
  const y = parseInt(String(t?.releaseDate ?? '').slice(0, 4), 10);
  return Number.isFinite(y) ? y : null;
};

export function makeSim(edges) {
  return (a, b) => edges.get(edgeKey(a, b))?.w ?? 0;
}

/**
 * Transition similarity: graph edge, or half the raw tag cosine when there is
 * no edge (lets us pick sensible bridges between piles that share no edge).
 */
export function makeTransitionSim(edges, vectors) {
  const sim = makeSim(edges);
  const empty = new Map();
  return (a, b) => Math.max(sim(a, b), 0.5 * cosine(vectors?.get(a) ?? empty, vectors?.get(b) ?? empty));
}

/** Best (exit, entry) pair between pile p and pile q. */
export function bestBridge(p, q, tsim) {
  let best = { a: null, b: null, s: -1 };
  for (const a of p) for (const b of q) {
    const s = tsim(a, b);
    if (s > best.s + 1e-12) best = { a, b, s };
  }
  return best;
}

export function artistSet(track) {
  return new Set((track?.artists ?? []).map(normArtist));
}

export function sameArtist(t1, t2) {
  if (!t1 || !t2) return false;
  const s = artistSet(t1);
  return (t2.artists ?? []).some((a) => s.has(normArtist(a)));
}

/** Per-track energy estimate 0..1 from tags (+ BPM when known). */
export function trackEnergy(id, ctx) {
  const tagE = vectorEnergy(ctx.vectors.get(id) ?? new Map());
  const bpm = ctx.bpm?.get(id);
  const bpmE = bpm ? clamp01((bpm - 80) / 70) : null;
  let e;
  if (tagE != null && bpmE != null) e = 0.65 * tagE + 0.35 * bpmE;
  else e = tagE ?? bpmE ?? 0.5;
  const dur = ctx.trackById.get(id)?.durationMs ?? 0;
  if (dur > 330000) e -= 0.08 * clamp01((dur - 330000) / 150000); // long songs → late night
  return clamp01(e);
}

export function pileFeatures(pile, ctx) {
  const tracks = pile.map((id) => ctx.trackById.get(id));
  return {
    energy: median(pile.map((id) => trackEnergy(id, ctx))) ?? 0.5,
    bpm: median(pile.map((id) => ctx.bpm?.get(id) ?? null)),
    durationMs: tracks.reduce((s, t) => s + (t?.durationMs ?? 0), 0),
    medianDurationMs: median(tracks.map((t) => t?.durationMs)),
    year: median(tracks.map(yearOf)),
  };
}

/** Best single cross-edge between two piles (what a bridge can achieve). */
export function pileAffinity(p, q, sim) {
  let best = 0;
  for (const a of p) for (const b of q) best = Math.max(best, sim(a, b));
  return best;
}

/**
 * Order piles. Returns indices into `piles`.
 * Cost = arcWeight·Σ(energy − target)² + transitionWeight·Σ(1 − affinity),
 * minimised by rank-matching then deterministic local search (swaps + moves).
 */
export function orderPiles(piles, features, sim, opts = {}) {
  const o = { ...DEFAULT_SEQ_OPTS, ...opts };
  const k = piles.length;
  if (k <= 1) return piles.map((_, i) => i);
  const aff = piles.map((p) => piles.map((q) => (p === q ? 0 : pileAffinity(p, q, sim))));

  // Normalise energies to 0..1 so they are comparable with the curve.
  const es = features.map((f) => f.energy);
  const lo = Math.min(...es);
  const hi = Math.max(...es);
  const en = es.map((e) => (hi - lo > 1e-9 ? (e - lo) / (hi - lo) : 0.5));

  const arcFn = ARCS[o.arc];
  const target = (slot) => (arcFn ? arcFn((slot + 0.5) / k) : 0);
  const arcW = arcFn ? o.arcWeight : 0;
  const cost = (ord) => {
    let c = 0;
    for (let s = 0; s < k; s++) c += arcW * (en[ord[s]] - target(s)) ** 2;
    for (let s = 1; s < k; s++) c += o.transitionWeight * (1 - aff[ord[s - 1]][ord[s]]);
    return c;
  };

  // Initial: rank-match piles (by energy) to slots (by target energy).
  let ord;
  if (arcFn) {
    const slots = [...Array(k).keys()].sort((a, b) => target(a) - target(b) || a - b);
    const byE = [...Array(k).keys()].sort((a, b) => en[a] - en[b] || a - b);
    ord = new Array(k);
    slots.forEach((slot, r) => { ord[slot] = byE[r]; });
  } else {
    // Similarity chain: greedy nearest neighbour from the lowest-energy pile.
    const start = [...Array(k).keys()].sort((a, b) => en[a] - en[b] || a - b)[0];
    ord = [start];
    const left = new Set([...Array(k).keys()].filter((i) => i !== start));
    while (left.size) {
      const last = ord[ord.length - 1];
      let best = null;
      for (const i of left) if (best == null || aff[last][i] > aff[last][best]) best = i;
      ord.push(best);
      left.delete(best);
    }
  }

  let cur = cost(ord);
  for (let iter = 0; iter < 200; iter++) {
    let bestOrd = null;
    let bestCost = cur - 1e-9;
    for (let i = 0; i < k; i++) {
      for (let j = i + 1; j < k; j++) {
        const sw = ord.slice();
        [sw[i], sw[j]] = [sw[j], sw[i]];
        const c = cost(sw);
        if (c < bestCost) { bestCost = c; bestOrd = sw; }
      }
      for (let j = 0; j < k; j++) {
        if (j === i) continue;
        const mv = ord.slice();
        const [x] = mv.splice(i, 1);
        mv.splice(j, 0, x);
        const c = cost(mv);
        if (c < bestCost) { bestCost = c; bestOrd = mv; }
      }
    }
    if (!bestOrd) break;
    ord = bestOrd;
    cur = bestCost;
  }
  return ord;
}

/**
 * Reorder `list` so no two adjacent tracks share an artist, staying as close
 * to the given order as possible. `prev` is the track played just before.
 * Greedy with a pigeonhole guard: if one artist would otherwise be impossible
 * to place, it is placed first.
 */
export function declump(list, trackById, prev = null) {
  const remaining = list.slice();
  const out = [];
  const keyOf = (id) => normArtist(trackById.get(id)?.artists?.[0] ?? id);
  while (remaining.length) {
    const last = out.length ? trackById.get(out[out.length - 1]) : prev;
    const ok = remaining.filter((id) => !sameArtist(last, trackById.get(id)));
    let pick;
    if (!ok.length) pick = remaining[0]; // unavoidable
    else {
      const counts = new Map();
      for (const id of remaining) counts.set(keyOf(id), (counts.get(keyOf(id)) ?? 0) + 1);
      let topKey = null;
      for (const [key, c] of counts) if (topKey == null || c > counts.get(topKey)) topKey = key;
      const danger = counts.get(topKey) * 2 > remaining.length;
      pick = (danger && ok.find((id) => keyOf(id) === topKey)) || ok[0];
    }
    out.push(pick);
    remaining.splice(remaining.indexOf(pick), 1);
  }
  return out;
}

/** Similarity path through a pile: greedy nearest neighbour + 2-opt. */
export function flowPath(pile, start, ctx, end = null) {
  const { sim, trackById } = ctx;
  if (end === start) end = null;
  if (pile.length <= 2) return start ? [start, ...pile.filter((x) => x !== start)] : pile.slice();
  const bpm = ctx.bpm ?? new Map();
  const score = (a, b) => {
    let s = sim(a, b);
    const ba = bpm.get(a);
    const bb = bpm.get(b);
    if (ba && bb) s -= 0.15 * Math.min(1, Math.abs(ba - bb) / 30);
    const ya = yearOf(trackById.get(a));
    const yb = yearOf(trackById.get(b));
    if (ya && yb) s -= 0.05 * Math.min(1, Math.abs(ya - yb) / 20);
    if (sameArtist(trackById.get(a), trackById.get(b))) s -= 0.5;
    return s;
  };
  const path = [start];
  const left = new Set(pile.filter((x) => x !== start && x !== end));
  while (left.size) {
    const last = path[path.length - 1];
    let best = null;
    let bestS = -Infinity;
    for (const c of left) {
      const s = score(last, c);
      if (s > bestS + 1e-12) { bestS = s; best = c; }
    }
    path.push(best);
    left.delete(best);
  }
  if (end) path.push(end);
  // 2-opt on an open path with fixed start (and fixed end when given).
  const n = path.length;
  const lastMovable = end ? n - 2 : n - 1;
  for (let pass = 0; pass < 30; pass++) {
    let improved = false;
    for (let i = 1; i < lastMovable; i++) {
      for (let j = i + 1; j <= lastMovable; j++) {
        const before = score(path[i - 1], path[i]) + (j + 1 < n ? score(path[j], path[j + 1]) : 0);
        const after = score(path[i - 1], path[j]) + (j + 1 < n ? score(path[i], path[j + 1]) : 0);
        if (after > before + 1e-9) {
          const seg = path.slice(i, j + 1).reverse();
          path.splice(i, seg.length, ...seg);
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return path;
}

/**
 * Full sequencing.
 * @param {string[][]} piles
 * @param {string[]} orphans
 * @param {object} ctx { trackById, edges, vectors, bpm? }
 */
export function sequence(piles, orphans, ctx, opts = {}) {
  const o = { ...DEFAULT_SEQ_OPTS, ...opts };
  const sim = makeSim(ctx.edges);
  const tsim = makeTransitionSim(ctx.edges, ctx.vectors);
  const c = { ...ctx, sim };
  const features = piles.map((p) => pileFeatures(p, c));
  const order = orderPiles(piles, features, tsim, o);

  // Joint bridges: for each adjacent pair of piles, the (exit, entry) pair with
  // the highest transition similarity. Exit is pinned last in the earlier pile,
  // entry first in the later one.
  const entry = new Map();
  const exit = new Map();
  for (let s = 1; s < order.length; s++) {
    const p = piles[order[s - 1]];
    const q = piles[order[s]];
    const b = bestBridge(p.filter((id) => id !== entry.get(order[s - 1]) || p.length === 1), q, tsim);
    if (b.s > 0) { exit.set(order[s - 1], b.a); entry.set(order[s], b.b); }
  }

  const out = [];
  let prevId = null;
  for (const pi of order) {
    const pile = piles[pi];
    let ordered;
    let bridge = entry.get(pi) ?? null;
    if (o.intra === 'era' || o.intra === 'bpm') {
      const key = (id) => (o.intra === 'bpm' ? ctx.bpm?.get(id) ?? Infinity : yearOf(ctx.trackById.get(id)) ?? 9999);
      ordered = pile.slice().sort((a, b) => key(a) - key(b));
      const ex = exit.get(pi);
      if (ex && ex !== bridge) ordered = [...ordered.filter((x) => x !== ex), ex];
      if (bridge) ordered = [bridge, ...ordered.filter((x) => x !== bridge)];
    } else {
      let start = bridge;
      if (!start) {
        // Open the pile softly: lowest energy, then oldest.
        start = pile.slice().sort((a, b) => trackEnergy(a, c) - trackEnergy(b, c)
          || (yearOf(ctx.trackById.get(a)) ?? 0) - (yearOf(ctx.trackById.get(b)) ?? 0))[0];
      }
      ordered = flowPath(pile, start, c, exit.get(pi) ?? null);
    }
    ordered = declump(ordered, ctx.trackById, prevId ? ctx.trackById.get(prevId) : null);
    ordered.forEach((id, i) => {
      out.push({ id, pile: pi, bridge: i === 0 && id === bridge, transition: prevId ? tsim(prevId, id) : null, newPile: i === 0 });
      prevId = id;
    });
  }
  const orph = declump(orphans, ctx.trackById, prevId ? ctx.trackById.get(prevId) : null);
  orph.forEach((id, i) => {
    out.push({ id, pile: -1, bridge: false, transition: prevId ? tsim(prevId, id) : null, newPile: i === 0 });
    prevId = id;
  });

  // Timing + warnings.
  let t = 0;
  const backToBack = [];
  out.forEach((step, i) => {
    step.startMs = t;
    t += ctx.trackById.get(step.id)?.durationMs ?? 0;
    step.energy = trackEnergy(step.id, c);
    if (i > 0 && sameArtist(ctx.trackById.get(out[i - 1].id), ctx.trackById.get(step.id))) backToBack.push(i);
  });
  return { order, features, steps: out, backToBack, totalMs: t };
}
