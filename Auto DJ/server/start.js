// Wire everything together. Separate from index.js so tests/e2e can start a
// real server with fake upstream clients.
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Jobs } from './jobs.js';
import { enrich } from './enrich.js';
import { createHandler } from './app.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function startServer({ lb, cache, deezer = null, config }) {
  const jobs = new Jobs((input, { onProgress, signal }) => enrich(input.tracks, { lb, cache, deezer, bpm: input.bpm, onProgress, signal }), { concurrency: config.concurrency ?? 2 });
  const server = createServer(createHandler({ jobs, cache, config, staticRoot: ROOT }));
  return new Promise((resolve) => server.listen(config.port ?? 0, config.host ?? '127.0.0.1', () => resolve({ server, jobs, port: server.address().port })));
}
