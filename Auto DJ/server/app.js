// HTTP layer: static files (whitelisted) + JSON API. node:http only.
//
//   GET    /api/config        public config for the page (Spotify Client ID…)
//   GET    /api/health        liveness + cache stats
//   POST   /api/jobs          {tracks:[{id,name,artists[]}], options:{bpm}} → 202 {id}
//   GET    /api/jobs/:id      status/progress; includes `result` when done
//   DELETE /api/jobs/:id      cancel

import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const STATIC_DIRS = ['css/', 'js/'];
const CSP = "default-src 'self'; script-src 'self'; connect-src 'self' https://api.spotify.com https://accounts.spotify.com; img-src 'self' https://i.scdn.co https://*.spotifycdn.com https://mosaic.scdn.co data:; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const LIMITS = { maxTracks: 2000, maxBody: 1_000_000, maxStr: 300, maxArtists: 10 };

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !(body instanceof Buffer);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : headers['Content-Type'] ?? 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': CSP,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > LIMITS.maxBody) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

export function validateTracks(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return 'tracks must be a non-empty array';
  if (tracks.length > LIMITS.maxTracks) return `at most ${LIMITS.maxTracks} tracks per job`;
  for (const t of tracks) {
    if (typeof t?.id !== 'string' || !t.id || t.id.length > 64) return 'each track needs a string id (≤ 64 chars)';
    if (typeof t.name !== 'string' || t.name.length > LIMITS.maxStr) return 'each track needs a name (≤ 300 chars)';
    if (!Array.isArray(t.artists) || t.artists.length > LIMITS.maxArtists || t.artists.some((a) => typeof a !== 'string' || a.length > LIMITS.maxStr)) return 'artists must be an array of strings';
  }
  return null;
}

/** Fixed-window per-IP limiter for job creation. */
class IpLimiter {
  constructor(max, windowMs, now = () => Date.now()) { this.max = max; this.windowMs = windowMs; this.now = now; this.hits = new Map(); }
  allow(ip) {
    const t = this.now();
    const h = this.hits.get(ip);
    if (!h || t - h.start > this.windowMs) { this.hits.set(ip, { start: t, n: 1 }); return true; }
    h.n++;
    if (this.hits.size > 10000) this.hits.clear();
    return h.n <= this.max;
  }
}

export function createHandler({ jobs, cache, config, staticRoot }) {
  const ipLimit = new IpLimiter(config.jobsPerHour ?? 60, 3600000);
  const clientIp = (req) => (config.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket.remoteAddress || '?';

  async function serveStatic(req, res, path) {
    let rel = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1));
    rel = normalize(rel).replace(/^(\.\.[/\\])+/, '');
    if (rel !== 'index.html' && !STATIC_DIRS.some((d) => rel.startsWith(d))) return send(res, 404, 'Not found');
    try {
      const body = await readFile(join(staticRoot, rel));
      send(res, 200, body, { 'Content-Type': TYPES[extname(rel)] ?? 'application/octet-stream', 'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=300' });
    } catch {
      send(res, 404, 'Not found');
    }
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    try {
      if (path === '/api/config' && req.method === 'GET') {
        return send(res, 200, { spotifyClientId: config.spotifyClientId ?? '', tempo: !!config.deezer, mapper: config.lbToken ? 'listenbrainz-lookup' : 'search', repoUrl: config.repoUrl });
      }
      if (path === '/api/health' && req.method === 'GET') {
        return send(res, 200, { ok: true, jobs: jobs.counts, cache: cache.stats() });
      }
      if (path === '/api/jobs' && req.method === 'POST') {
        if (!ipLimit.allow(clientIp(req))) return send(res, 429, { error: 'Too many analyses from this address, try again later.' });
        const body = await readJson(req);
        const err = validateTracks(body.tracks);
        if (err) return send(res, 400, { error: err });
        const tracks = body.tracks.map((t) => ({ id: t.id, name: t.name, artists: t.artists.filter(Boolean) }));
        const id = jobs.create({ tracks, bpm: !!body.options?.bpm && !!config.deezer });
        return send(res, 202, { id });
      }
      const m = path.match(/^\/api\/jobs\/([0-9a-f-]{36})$/);
      if (m && req.method === 'GET') {
        const j = jobs.get(m[1]);
        return j ? send(res, 200, j) : send(res, 404, { error: 'Unknown or expired job' });
      }
      if (m && req.method === 'DELETE') {
        return jobs.cancel(m[1]) ? send(res, 204, '') : send(res, 404, { error: 'Unknown job' });
      }
      if (path.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      return serveStatic(req, res, path);
    } catch (e) {
      return send(res, e.status ?? 500, { error: e.status ? e.message : 'Internal error' });
    }
  };
}
