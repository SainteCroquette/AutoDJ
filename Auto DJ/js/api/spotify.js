// Spotify Web API client for a static single-page app: Authorization Code
// flow with PKCE (no client secret, no backend). Uses only endpoints that
// exist for Personal-tier (ex-"Development Mode") apps as of Dec 2026:
//   GET  /me, GET /me/playlists, GET /playlists/{id}, GET /playlists/{id}/items
//   POST /me/playlists, PUT|POST /playlists/{id}/items
// The old /playlists/{id}/tracks and /users/{id}/playlists paths were removed
// in Feb 2026; audio-features / recommendations / related-artists are gone
// since Nov 2024. Never fall back to them.

const AUTH = 'https://accounts.spotify.com/authorize';
const TOKEN = 'https://accounts.spotify.com/api/token';
const API = 'https://api.spotify.com/v1';
export const SCOPES = [
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-private', // collaborative playlists are always private
  'playlist-modify-public',
];
const TOKEN_KEY = 'pf.spotify.token';
const PKCE_KEY = 'pf.spotify.pkce';

export class SpotifyError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(len = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return [...bytes].map((b) => chars[b % chars.length]).join('');
}

/** Redirect URI = this page, without query/hash. Must be registered verbatim. */
export function defaultRedirectUri(loc = globalThis.location) {
  return `${loc.origin}${loc.pathname}`;
}

/** Accepts a playlist URL, URI or bare id. */
export function parsePlaylistId(input) {
  const s = String(input ?? '').trim();
  const m = s.match(/playlist[/:]([A-Za-z0-9]{10,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9]{10,}$/.test(s) ? s : null;
}

export class SpotifyClient {
  constructor({ clientId, redirectUri, storage = globalThis.localStorage, fetchImpl = globalThis.fetch?.bind(globalThis), sleep } = {}) {
    this.clientId = clientId;
    this.redirectUri = redirectUri;
    this.storage = storage;
    this.fetch = fetchImpl;
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    try { this.token = JSON.parse(storage?.getItem(TOKEN_KEY) ?? 'null'); } catch { this.token = null; }
  }

  get loggedIn() { return !!this.token?.access_token; }

  async login() {
    if (!this.clientId) throw new SpotifyError('Set your Spotify Client ID first (Settings).', 0);
    const verifier = randomString(64);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = randomString(16);
    this.storage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, clientId: this.clientId, redirectUri: this.redirectUri }));
    const url = new URL(AUTH);
    url.search = new URLSearchParams({
      response_type: 'code', client_id: this.clientId, scope: SCOPES.join(' '), redirect_uri: this.redirectUri,
      code_challenge_method: 'S256', code_challenge: challenge, state,
    }).toString();
    globalThis.location.assign(url.toString());
  }

  /** Call on page load. Returns true if a login just completed. */
  async handleRedirect(loc = globalThis.location) {
    const params = new URLSearchParams(loc.search);
    const code = params.get('code');
    const error = params.get('error');
    if (!code && !error) return false;
    const pkce = JSON.parse(this.storage.getItem(PKCE_KEY) ?? 'null');
    this.storage.removeItem(PKCE_KEY);
    globalThis.history?.replaceState(null, '', defaultRedirectUri(loc));
    if (error) throw new SpotifyError(`Spotify login cancelled: ${error}`, 0);
    if (!pkce || pkce.state !== params.get('state')) throw new SpotifyError('Login state mismatch — please try again.', 0);
    await this._token({
      grant_type: 'authorization_code', code, redirect_uri: pkce.redirectUri, client_id: pkce.clientId, code_verifier: pkce.verifier,
    });
    return true;
  }

  logout() {
    this.token = null;
    this.storage?.removeItem(TOKEN_KEY);
  }

  async _token(form) {
    const res = await this.fetch(TOKEN, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (form.grant_type === 'refresh_token') this.logout();
      throw new SpotifyError(`Spotify token error: ${json.error_description ?? json.error ?? res.status}`, res.status, json);
    }
    this.token = {
      access_token: json.access_token,
      refresh_token: json.refresh_token ?? this.token?.refresh_token,
      expires_at: Date.now() + (json.expires_in ?? 3600) * 1000 - 60000,
      client_id: form.client_id,
    };
    this.storage?.setItem(TOKEN_KEY, JSON.stringify(this.token));
  }

  async _ensureFresh() {
    if (!this.token) throw new SpotifyError('Not logged in to Spotify.', 401);
    if (Date.now() > this.token.expires_at && this.token.refresh_token) {
      await this._token({ grant_type: 'refresh_token', refresh_token: this.token.refresh_token, client_id: this.token.client_id ?? this.clientId });
    }
  }

  async api(method, path, body, retry = 0) {
    await this._ensureFresh();
    const res = await this.fetch(path.startsWith('http') ? path : `${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token.access_token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && retry < 1 && this.token?.refresh_token) {
      this.token.expires_at = 0;
      return this.api(method, path, body, retry + 1);
    }
    if ((res.status === 429 || res.status >= 500) && retry < 5) {
      const after = Number(res.headers?.get?.('Retry-After')) || 2 ** retry;
      await this.sleep(after * 1000 + 100);
      return this.api(method, path, body, retry + 1);
    }
    if (res.status === 204) return null;
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = json?.error?.message ?? res.statusText;
      let hint = '';
      if (res.status === 403) hint = ' — your account may not be allow-listed on this Client ID (Spotify dashboard → User Management), or you are not allowed to edit this playlist.';
      if (res.status === 404) hint = ' — playlist not found or not visible to you (Spotify-owned editorial playlists are not readable by third-party apps).';
      throw new SpotifyError(`Spotify ${res.status}: ${msg}${hint}`, res.status, json);
    }
    return json;
  }

  async _paginate(path) {
    const out = [];
    let next = path;
    while (next) {
      const page = await this.api('GET', next);
      out.push(...(page?.items ?? []));
      next = page?.next ?? null;
    }
    return out;
  }

  me() { return this.api('GET', '/me'); }

  myPlaylists() { return this._paginate('/me/playlists?limit=50'); }

  playlist(id) { return this.api('GET', `/playlists/${id}`); }

  /** All items, normalised. `id` is unique per position (duplicates allowed). */
  async playlistItems(id) {
    const raw = await this._paginate(`/playlists/${id}/items?limit=50&additional_types=track`);
    // Keep placeholders for episodes/unavailable items so positions stay exact
    // (needed for in-place moves).
    return raw.map((it, position) => normaliseItem(it, position) ?? {
      id: `p${position}`, position, uri: (it?.item ?? it?.track)?.uri ?? null, name: '(unsupported item)', artists: [], durationMs: 0, isLocal: true, unsupported: true,
    });
  }

  async createPlaylist(name, { description = '', isPublic = false } = {}) {
    return this.api('POST', '/me/playlists', { name, description, public: isPublic });
  }

  /** Replace all items (first 100 via PUT, the rest appended via POST). */
  async replaceItems(id, uris) {
    const chunks = [];
    for (let i = 0; i < uris.length; i += 100) chunks.push(uris.slice(i, i + 100));
    let snap = await this.api('PUT', `/playlists/${id}/items`, { uris: chunks[0] ?? [] });
    for (const c of chunks.slice(1)) snap = await this.api('POST', `/playlists/${id}/items`, { uris: c });
    return snap?.snapshot_id;
  }

  /** Move a block of items. Preserves added_at / added_by (unlike replace). */
  async moveItems(id, { rangeStart, insertBefore, rangeLength = 1, snapshotId }) {
    const body = { range_start: rangeStart, insert_before: insertBefore, range_length: rangeLength };
    if (snapshotId) body.snapshot_id = snapshotId;
    const res = await this.api('PUT', `/playlists/${id}/items`, body);
    return res?.snapshot_id;
  }
}

/** Spotify playlist item → our Track shape (null for episodes / unavailable). */
export function normaliseItem(it, position) {
  const tr = it?.item ?? it?.track; // `item` in the 2026 schema, `track` before
  if (!tr) return null;
  const isLocal = !!(it.is_local ?? tr.is_local);
  if (tr.type && tr.type !== 'track') return null;
  return {
    id: `p${position}`,
    position,
    uri: tr.uri ?? null,
    name: tr.name ?? '(unknown)',
    artists: (tr.artists ?? []).map((a) => a.name).filter(Boolean),
    album: tr.album?.name ?? '',
    image: tr.album?.images?.at(-1)?.url ?? null,
    durationMs: tr.duration_ms ?? 0,
    releaseDate: tr.album?.release_date ?? '',
    isrc: tr.external_ids?.isrc ?? null, // may be absent for Personal-tier apps
    isLocal,
    addedBy: it.added_by?.id ?? null,
  };
}
