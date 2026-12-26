// Graph clustering: thresholded connected components (tier 1), then Louvain
// community detection to split mega-piles (tier 2). Fully deterministic: node
// visiting order comes from a seeded PRNG.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(arr, rand) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Connected components over `nodes` using edges with w >= minWeight. */
export function components(nodes, edges, minWeight = 0) {
  const parent = new Map(nodes.map((n) => [n, n]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  for (const e of edges) {
    if (e.w < minWeight || !parent.has(e.a) || !parent.has(e.b)) continue;
    const ra = find(e.a);
    const rb = find(e.b);
    if (ra !== rb) parent.set(rb, ra);
  }
  const groups = new Map();
  for (const n of nodes) {
    const r = find(n);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(n);
  }
  return [...groups.values()]; // in order of first node appearance
}

/**
 * Louvain modularity optimisation (multi-level). Returns an array of
 * communities (arrays of node ids), ordered by first node appearance.
 */
export function louvain(nodes, edges, { resolution = 1, seed = 42 } = {}) {
  const rand = mulberry32(seed);
  const index = new Map(nodes.map((n, i) => [n, i]));
  // Current level graph.
  let n = nodes.length;
  let adj = Array.from({ length: n }, () => new Map());
  let selfW = new Float64Array(n);
  for (const e of edges) {
    const i = index.get(e.a);
    const j = index.get(e.b);
    if (i == null || j == null || !(e.w > 0)) continue;
    if (i === j) { selfW[i] += e.w; continue; }
    adj[i].set(j, (adj[i].get(j) ?? 0) + e.w);
    adj[j].set(i, (adj[j].get(i) ?? 0) + e.w);
  }
  // membership of original nodes → current-level node
  let member = nodes.map((_, i) => i);

  for (let level = 0; level < 20; level++) {
    const k = new Float64Array(n);
    let m2 = 0;
    for (let i = 0; i < n; i++) {
      let s = 2 * selfW[i];
      for (const w of adj[i].values()) s += w;
      k[i] = s;
      m2 += s;
    }
    if (m2 === 0) break;
    const comm = Int32Array.from({ length: n }, (_, i) => i);
    const tot = Float64Array.from(k);
    let movedAny = false;
    let improved = true;
    let sweeps = 0;
    const order = shuffled([...Array(n).keys()], rand);
    while (improved && sweeps++ < 50) {
      improved = false;
      for (const i of order) {
        const ci = comm[i];
        const links = new Map();
        for (const [j, w] of adj[i]) links.set(comm[j], (links.get(comm[j]) ?? 0) + w);
        tot[ci] -= k[i];
        let best = ci;
        let bestGain = (links.get(ci) ?? 0) - (resolution * tot[ci] * k[i]) / m2;
        const cands = [...links.keys()].sort((x, y) => x - y);
        for (const c of cands) {
          const gain = links.get(c) - (resolution * tot[c] * k[i]) / m2;
          if (gain > bestGain + 1e-12) { bestGain = gain; best = c; }
        }
        tot[best] += k[i];
        if (best !== ci) { comm[i] = best; improved = true; movedAny = true; }
      }
    }
    if (!movedAny) break;
    // Aggregate.
    const relabel = new Map();
    for (let i = 0; i < n; i++) if (!relabel.has(comm[i])) relabel.set(comm[i], relabel.size);
    const n2 = relabel.size;
    const adj2 = Array.from({ length: n2 }, () => new Map());
    const self2 = new Float64Array(n2);
    for (let i = 0; i < n; i++) {
      const ci = relabel.get(comm[i]);
      self2[ci] += selfW[i];
      for (const [j, w] of adj[i]) {
        if (j < i) continue; // each undirected edge once
        const cj = relabel.get(comm[j]);
        if (ci === cj) self2[ci] += w;
        else {
          adj2[ci].set(cj, (adj2[ci].get(cj) ?? 0) + w);
          adj2[cj].set(ci, (adj2[cj].get(ci) ?? 0) + w);
        }
      }
    }
    member = member.map((m) => relabel.get(comm[m]));
    n = n2;
    adj = adj2;
    selfW = self2;
  }

  const groups = new Map();
  nodes.forEach((node, i) => {
    if (!groups.has(member[i])) groups.set(member[i], []);
    groups.get(member[i]).push(node);
  });
  return [...groups.values()];
}

export const DEFAULT_CLUSTER_OPTS = {
  minWeight: 0.15, // tier-1 edge threshold
  maxPileFrac: 0.25, // piles bigger than this share of the playlist get split
  minSplitSize: 8, // never split piles smaller than this
  maxPileMinutes: 75, // DJ-set sized piles: split above this duration (0 = off)
  minPileSize: 3, // smaller piles are merged into their closest pile if any
  minModularity: 0.1, // a split must have at least this much community structure
  resolution: 1,
  seed: 42,
};

/** Newman modularity (resolution 1) of a partition. */
export function modularity(parts, edges) {
  const comm = new Map();
  parts.forEach((p, i) => p.forEach((n) => comm.set(n, i)));
  const deg = new Map();
  let m = 0;
  let inside = 0;
  for (const e of edges) {
    if (!comm.has(e.a) || !comm.has(e.b)) continue;
    m += e.w;
    deg.set(e.a, (deg.get(e.a) ?? 0) + e.w);
    deg.set(e.b, (deg.get(e.b) ?? 0) + e.w);
    if (comm.get(e.a) === comm.get(e.b)) inside += e.w;
  }
  if (m === 0) return 0;
  const tot = new Array(parts.length).fill(0);
  for (const [n, d] of deg) tot[comm.get(n)] += d;
  return inside / m - tot.reduce((s, t) => s + (t / (2 * m)) ** 2, 0);
}

function induced(edges, set, minWeight) {
  return edges.filter((e) => e.w >= minWeight && set.has(e.a) && set.has(e.b));
}

/**
 * Split `pile` with Louvain, raising resolution until it splits — but only
 * accept partitions with real community structure (modularity ≥ minModularity)
 * and no shards smaller than minPileSize. A homogeneous blob stays one pile.
 */
function split(pile, edges, opts) {
  const set = new Set(pile);
  const sub = induced(edges, set, opts.minWeight);
  let res = opts.resolution;
  for (let attempt = 0; attempt < 5; attempt++) {
    const parts = louvain(pile, sub, { resolution: res, seed: opts.seed });
    if (parts.length > 1) {
      const ok = modularity(parts, sub) >= opts.minModularity && parts.every((p) => p.length >= opts.minPileSize);
      return ok ? parts : [pile];
    }
    res *= 1.6;
  }
  return [pile];
}

/**
 * Cluster tracks into piles.
 * @param {string[]} ids          track ids in playlist order
 * @param {Array} edgeList        [{a, b, w}]
 * @param {object} opts           see DEFAULT_CLUSTER_OPTS; plus durations: Map id→ms,
 *                                noData: Set of ids with no similarity data at all
 * @returns {{piles: string[][], orphans: string[]}}
 */
export function clusterTracks(ids, edgeList, opts = {}) {
  const o = { ...DEFAULT_CLUSTER_OPTS, ...opts };
  const noData = o.noData ?? new Set();
  const durations = o.durations ?? new Map();
  const live = ids.filter((id) => !noData.has(id));

  // Tier 1.
  let piles = components(live, edgeList, o.minWeight);

  // Tier 2: split mega-piles (by share of playlist, then by duration).
  const maxSize = Math.max(o.minSplitSize, Math.ceil(o.maxPileFrac * ids.length));
  const pileMinutes = (p) => p.reduce((s, id) => s + (durations.get(id) ?? 210000), 0) / 60000;
  const tooBig = (p) => p.length >= o.minSplitSize
    && (p.length > maxSize || (o.maxPileMinutes > 0 && pileMinutes(p) > o.maxPileMinutes));
  for (let round = 0; round < 6; round++) {
    let changed = false;
    const next = [];
    for (const p of piles) {
      if (tooBig(p)) {
        const parts = split(p, edgeList, o);
        if (parts.length > 1) changed = true;
        next.push(...parts);
      } else next.push(p);
    }
    piles = next;
    if (!changed) break;
  }

  // Attach tiny piles to their most connected pile (using *all* edges, even
  // below threshold). Unconnected singletons become orphans.
  const adj = new Map();
  for (const e of edgeList) {
    if (!adj.has(e.a)) adj.set(e.a, []);
    if (!adj.has(e.b)) adj.set(e.b, []);
    adj.get(e.a).push([e.b, e.w]);
    adj.get(e.b).push([e.a, e.w]);
  }
  const big = piles.filter((p) => p.length >= o.minPileSize);
  const small = piles.filter((p) => p.length < o.minPileSize);
  const orphans = [];
  const pileOf = new Map();
  big.forEach((p, i) => p.forEach((id) => pileOf.set(id, i)));
  for (const p of small) {
    const score = new Map();
    for (const id of p) {
      for (const [other, w] of adj.get(id) ?? []) {
        const pi = pileOf.get(other);
        if (pi != null) score.set(pi, (score.get(pi) ?? 0) + w);
      }
    }
    let best = null;
    for (const [pi, s] of score) if (best == null || s > score.get(best) || (s === score.get(best) && pi < best)) best = pi;
    if (best != null) {
      big[best].push(...p);
    } else if (p.length > 1) {
      big.push(p); // a connected pair/trio with no tie to anything else: keep as mini-pile
      p.forEach((id) => pileOf.set(id, big.length - 1));
    } else orphans.push(...p);
  }

  // Keep tracks inside piles in playlist order (sequence.js reorders later).
  const pos = new Map(ids.map((id, i) => [id, i]));
  for (const p of big) p.sort((x, y) => pos.get(x) - pos.get(y));
  big.sort((x, y) => pos.get(x[0]) - pos.get(y[0]));
  orphans.push(...ids.filter((id) => noData.has(id)));
  orphans.sort((x, y) => pos.get(x) - pos.get(y));
  return { piles: big, orphans };
}
