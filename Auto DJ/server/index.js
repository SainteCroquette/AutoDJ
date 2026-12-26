#!/usr/bin/env node
// Playlist Flow server: serves the page + the cached ListenBrainz similarity API.
// Configuration via environment (or a .env file next to package.json):
//   PORT=8000 HOST=127.0.0.1 DB_PATH=./data/cache.sqlite
//   SPOTIFY_CLIENT_ID=…            public; exposed to the page via /api/config
//   LISTENBRAINZ_TOKEN=…           optional; enables the batched MBID mapper
//   LB_RPS=1                       requests/second to labs.api.listenbrainz.org
//   ENABLE_TEMPO=1                 Deezer BPM enrichment (opt-in per analysis)
//   CONTACT_URL=…                  sent in the User-Agent (MetaBrainz asks for it)
//   TRUST_PROXY=1                  behind a reverse proxy: use X-Forwarded-For
//   JOBS_PER_HOUR=60               per-IP analysis limit

import { join } from 'node:path';
import { Cache } from './db.js';
import { ListenBrainz } from './listenbrainz.js';
import { Deezer } from './deezer.js';
import { startServer, ROOT as root } from './start.js';
try { process.loadEnvFile(join(root, '.env')); } catch { /* no .env: fine */ }
const env = process.env;

const config = {
  port: Number(env.PORT ?? 8000),
  host: env.HOST ?? '127.0.0.1',
  dbPath: env.DB_PATH ?? join(root, 'data', 'cache.sqlite'),
  spotifyClientId: env.SPOTIFY_CLIENT_ID ?? '',
  lbToken: env.LISTENBRAINZ_TOKEN ?? '',
  deezer: env.ENABLE_TEMPO !== '0',
  trustProxy: env.TRUST_PROXY === '1',
  jobsPerHour: Number(env.JOBS_PER_HOUR ?? 60),
  repoUrl: env.REPO_URL ?? 'https://github.com/SainteCroquette/AutoDJ',
};
const contact = env.CONTACT_URL ?? config.repoUrl;

const cache = new Cache(config.dbPath);
const lb = new ListenBrainz({ token: config.lbToken, rps: Number(env.LB_RPS ?? 1), userAgent: `PlaylistFlow/0.2 ( ${contact} )` });
const deezer = config.deezer ? new Deezer() : null;
const { server } = await startServer({ lb, cache, deezer, config });
console.log(`Playlist Flow on http://${config.host}:${config.port}/  (cache: ${config.dbPath}, mapper: ${config.lbToken ? 'ListenBrainz lookup' : 'search'})`);
if (!config.spotifyClientId) console.log('Note: SPOTIFY_CLIENT_ID not set — users must paste their own Client ID in Settings.');
setInterval(() => cache.purgeExpired(), 6 * 3600000).unref();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); cache.close(); process.exit(0); });
