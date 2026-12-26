# Deploying Playlist Flow

Spotify only accepts **https** redirect URIs (or `http://127.0.0.1` for local use). So the server goes behind a TLS reverse proxy. The simplest setup is one VPS with Docker and Caddy, which gets Let's Encrypt certificates automatically.

## 1. DNS

Point a (sub)domain at your server, e.g. `flow.example.com → A <server IP>`.

## 2. App + Caddy with Docker Compose

On the server:

```bash
git clone https://github.com/SainteCroquette/AutoDJ.git && cd "AutoDJ/Auto DJ"
cp .env.example .env
# edit .env: SPOTIFY_CLIENT_ID=…, TRUST_PROXY=1, CONTACT_URL=https://flow.example.com
```

`compose.override.yaml` (next to `compose.yaml`):

```yaml
services:
  playlist-flow:
    image: ghcr.io/saintecroquette/autodj:latest   # published by CI; or keep `build: .`
    ports: !reset []                               # only Caddy is exposed
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
volumes:
  caddy-data:
```

`Caddyfile`:

```
flow.example.com {
  encode gzip
  reverse_proxy playlist-flow:8000
}
```

```bash
docker compose up -d
curl https://flow.example.com/api/health
```

If the GHCR package is private, either make it public (GitHub → your profile → Packages → `autodj` → Package settings → Change visibility), or run `docker login ghcr.io` on the server with a token that has the `read:packages` scope.

## 3. Spotify dashboard

Add `https://flow.example.com/` as a Redirect URI of your app, and add your friends' Spotify e-mails under **User Management** (5 max on the Personal tier).

## Updating

```bash
docker compose pull && docker compose up -d
```

The cache lives in the `cache` volume, so it survives updates. Back it up with `docker compose cp playlist-flow:/data/cache.sqlite ./backup.sqlite`.

## Without Docker (systemd)

```ini
# /etc/systemd/system/playlist-flow.service
[Service]
WorkingDirectory=/opt/AutoDJ/Auto DJ
EnvironmentFile=/opt/AutoDJ/Auto DJ/.env
ExecStart=/usr/bin/node server/index.js
Restart=always
User=playlistflow
[Install]
WantedBy=multi-user.target
```

Use any reverse proxy (Caddy, nginx) for TLS, and set `TRUST_PROXY=1`.

## Operating notes

- `/api/health` returns job counts and cache size per namespace (`map`, `meta`, `simrec`, `simart`, `bpm`).
- Expired cache entries are purged every 6 hours. TTLs: matches 180 days, similarity 30 days, misses 14 days.
- Upstream politeness is global: all users share one rate limiter per host, so more users never means more pressure on ListenBrainz.
