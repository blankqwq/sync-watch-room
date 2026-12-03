# Deployment Guide

[简体中文](./deployment.zh-CN.md)

## Recommended Topology

```text
Browser
  │ HTTPS / WSS
  ▼
TLS load balancer or reverse proxy
  │
  ▼
Nginx frontend :8080 ── /ws ──▶ Node.js backend :4174
  │
  └── static Vue assets

Browser ── STUN / TURN ──────────▶ coturn :3478
Browser ── HTTPS media requests ─▶ OSS / CDN
Browser ◀──── WebRTC voice ──────▶ Browser
```

Nginx serves the built Vue application and forwards `/ws` to Node.js. The backend provides short-lived ICE credentials for voice through self-hosted coturn or Cloudflare TURN. Browsers fetch video directly from OSS/CDN.

## Docker Compose

Run this on a host with Docker Compose to create `.env`, build the frontend and backend, and start the services. When `.env` already exists, the deployment uses it as written.

```bash
npm run deploy
```

For an unattended first deployment, pass the public site and TURN domains. On a host without npm, run `sh scripts/deploy.sh` with the same options. First-time generation of the credentials requires OpenSSL or Node.js.

```bash
npm run deploy -- --domain watch.example.com --turn-domain turn.example.com --public-ip 203.0.113.10
```

The script generates a database password, administrator token, and TURN shared secret on first deployment. To deploy an update, pull the new code and run `npm run deploy` again. To change an existing configuration, edit `.env` and run the same command.

Check the frontend and its upstream proxy after deployment.

```bash
curl --fail http://localhost:8088/healthz
curl --fail http://localhost:8088/api/readyz
```

Run TLS at the platform ingress, load balancer, Caddy, Traefik, or another edge proxy. Microphone access and secure WebSockets require HTTPS/WSS outside localhost.

Serve the production build online. With `npm run dev`, Vite may reload the page when its hot-update connection recovers. Update the frontend and backend together when the sync protocol changes, then refresh any open room pages.

## Environment Variables

### Frontend build variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_WS_URL` | empty | Full WebSocket URL for a separate signaling domain. Empty uses same-origin `/ws`. |
| `VITE_ICE_SERVERS` | default Google STUN | Optional build-time fallback used only when the backend does not provide ICE servers |

Vite variables are embedded at image build time. The normal deployment receives short-lived ICE credentials from the backend, so TURN secrets are never included in frontend assets.

### Backend runtime variables

Native startup reads the project-root `.env` without overriding inherited environment variables. Compose passes settings from that file to the backend and mounts persistent catalog storage at `/app/data`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Listen address |
| `PORT` | `4173` | Listen port; Compose sets `4174` |
| `WS_PATH` | `/ws` | WebSocket endpoint |
| `SERVE_STATIC` | `true` | Serve `dist/` from Node.js; Compose disables it |
| `ALLOWED_ORIGINS` | empty | Comma-separated WebSocket browser origins; empty accepts all origins |
| `ADMIN_TOKEN` | empty | Admin bearer token; empty disables admin endpoints; the setup script generates one |
| `DATA_DIR` | project `data/` | Legacy JSON migration directory; Compose mounts `/app/data` |
| `DATABASE_URL` | required | PostgreSQL connection URL; Compose uses the internal `postgres:5432` service |
| `POSTGRES_PASSWORD` | required | Generated local database password; the setup script preserves existing values |
| `POSTGRES_PORT` | `55432` | Loopback-only PostgreSQL port |
| `SESSION_COOKIE_SECURE` | `true` in production | Secure session cookies; local development overrides to `false` |
| `MACCMS_SOURCES` | empty | Initial `Label|HTTPS MacCMS V10 endpoint` entries, comma-separated; admin settings persist in `sources.json` |
| `OSS_REGION`, `OSS_BUCKET`, `OSS_ACCESS_KEY_ID`, `OSS_ACCESS_KEY_SECRET`, `OSS_PUBLIC_URL` | empty | Initial Alibaba Cloud OSS settings. Saved admin settings take priority. |
| `HEARTBEAT_INTERVAL_MS` | `5000` | Dead WebSocket detection interval |
| `RECONNECT_GRACE_MS` | `12000` | Time to resume a room member session after WebSocket disconnect |
| `WS_MAX_PAYLOAD_BYTES` | `65536` | Maximum WebSocket message size |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Maximum graceful shutdown duration |
| `DIST_DIR` | project `dist/` | Static build path for combined deployments |
| `TURN_PROVIDER` | `coturn` | Initial provider and whether the deploy command starts local coturn |
| `STUN_URLS` | Google STUN | Comma-separated default STUN URLs for coturn |
| `TURN_URLS` | empty | Comma-separated default TURN URLs for coturn |
| `TURN_SHARED_SECRET` | empty | Secret shared only by Node.js and coturn for temporary credentials |
| `TURN_CREDENTIAL_TTL_SECONDS` | `3600` | Lifetime of issued TURN credentials |
| `CLOUDFLARE_TURN_KEY_ID` | empty | Cloudflare Realtime TURN key ID |
| `CLOUDFLARE_TURN_API_TOKEN` | empty | `secret` of the Cloudflare Realtime TURN key, used by the backend to issue temporary credentials |

Set `ALLOWED_ORIGINS` in production, for example `https://watch.example.com`. Origin validation is not authentication; private rooms still need an authorization layer.

## Alibaba Cloud OSS

Set the bucket, region, public HTTPS base URL, and AccessKey in the admin panel, then enable uploads. New upload URLs and OSS file listings use the saved settings. Leave the AccessKey fields blank when editing to keep the configured values.

After saving an AccessKey in the admin panel, back up `/app/data/oss-settings.key` from the application data volume alongside PostgreSQL. Restoring encrypted OSS credentials requires the same key file. Preserve its `0600` mode and ensure the backend user can read it after restoration.

## Cloudflare TURN

Create a TURN key in the Cloudflare dashboard under **Realtime → TURN Server** and save the key ID and `secret`. Under **Admin → Application settings → Voice relay settings**, select Cloudflare, enter both values, and save. New calls use the saved settings. A room with two or more voice participants keeps its current configuration until fewer than two remain in voice. [Cloudflare credential guide](https://developers.cloudflare.com/realtime/turn/generate-credentials/)

On a first deployment that will use Cloudflare, start the application services, then add the key in the admin panel.

```bash
npm run deploy -- --domain watch.example.com --turn-provider cloudflare
```

To supply defaults before saving settings in the admin panel, set the following in `.env`. `CLOUDFLARE_TURN_API_TOKEN` uses the TURN key's `secret`.

```dotenv
TURN_PROVIDER=cloudflare
CLOUDFLARE_TURN_KEY_ID=<TURN key ID>
CLOUDFLARE_TURN_API_TOKEN=<TURN key secret>
```

With `TURN_PROVIDER=cloudflare`, deployment starts PostgreSQL, the backend, and the frontend. Existing local coturn services operate independently. The backend needs outbound HTTPS to `rtc.live.cloudflare.com`. The deployment checks confirm local services. Verify bidirectional voice using clients on different networks.

For manual Compose startup, use `docker compose up -d --build --wait postgres backend frontend` to select these services.

Back up `/app/data/turn-settings.key` from the application data volume alongside PostgreSQL. The same key file is required to restore encrypted TURN credentials. Preserve its `0600` mode and ensure the backend user can read it after restoration.

## Self-Hosted coturn Network Requirements

The backend issues credentials using the coturn URLs and shared secret saved in the admin panel. The shared secret must match the running coturn service. To rotate the secret, update coturn's `TURN_SHARED_SECRET` and restart that service as well.

The Compose service publishes TCP/UDP `3478` and UDP `49160-49200`. Open the same ports in the cloud firewall and host firewall. For browsers outside the server, replace any `localhost` endpoints in `STUN_URLS` and `TURN_URLS` with a DNS name that resolves directly to the public TURN address.

High UDP ports reported for `host` and `srflx` ICE candidates are assigned by the client or its NAT. Server firewall rules follow coturn's listening ports and the relay range set by `TURN_MIN_PORT` and `TURN_MAX_PORT`.

The default relay range is intended for low-volume deployments. Increase the range and monitor server ingress and egress before increasing concurrency. For a Docker bridge or a cloud host behind NAT, set `TURN_EXTERNAL_IP` to the public IPv4 address and map the UDP relay ports one-to-one. `TURN_DETECT_EXTERNAL_IP=true` is available when the external IPv4 address can be discovered from the container. `TURN_RELAY_IP` overrides the private address only when needed. `TURN_MAX_BPS` limits each relay session in bytes per second and defaults to 1 MiB/s.

### TURN/TLS on TCP 443

1. Place a publicly trusted certificate for the TURN domain and its key in a host directory as `fullchain.pem` and `privkey.pem`. Grant the container user (`65534:65533`) access to the directory and both files. If the files are symlinks (such as Let's Encrypt `live/` pointing to `../../archive/`), copy dereferenced files into a dedicated directory via a renewal deploy-hook so they remain readable inside the container.
2. For a first deployment, pass `--turn-tls-cert-dir /path/to/turn-certs`. The setup script also checks `/etc/letsencrypt/live/<turn-domain>` and enables TURN/TLS when it finds regular PEM files there. It skips certificate symlinks in that directory. For an existing deployment, set `TURN_TLS_CERT_DIR=/path/to/turn-certs` in `.env` and append `turns:turn.example.com:443?transport=tcp` to `TURN_URLS`, keeping the UDP and TCP URLs on `3478`.
3. Open TCP `443`. `npm run deploy` checks the configuration, loads `compose.turn-tls.yaml` when configured, and checks `/healthz`, `/api/readyz`, container-local STUN, and the TURN/TLS handshake after startup. Run `npm run deploy -- --verify-only` for configuration checks alone.

The overlay publishes coturn's TLS listener directly. If an HTTPS proxy already binds TCP `443`, put TURN on a separate public address and use `TURN_TLS_BIND` to bind the corresponding host address. You can also set `TURN_TLS_PORT` to an available port and use that port in `TURN_URLS`. An HTTP reverse-proxy route cannot forward TURN/TLS. Restart the `turn` service after replacing its certificate files.

Test with two devices on different networks and `iceTransportPolicy: "relay"`. Verify a relay candidate pair is selected and audio flows in both directions. [Trickle ICE](https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/) can check candidate gathering for each TURN URL.

## Standalone Deployment

For a small single-host deployment, Node.js can serve both the built frontend and WebSocket endpoint:

```bash
npm ci
npm run check
NODE_ENV=production HOST=127.0.0.1 PORT=4173 SERVE_STATIC=true npm start
```

Place a TLS reverse proxy in front of port `4173` and forward WebSocket upgrades on `/ws`. Keep the Node.js process under systemd, Docker, or another supervisor that sends `SIGTERM` and respects the shutdown timeout.

## Health and Logs

- `GET /healthz` is a liveness probe.
- `GET /readyz` checks process readiness and, when Node.js serves the frontend, verifies that `dist/index.html` exists.
- Production server logs are newline-delimited JSON on stdout. Collect stdout/stderr with the container platform rather than writing log files inside the container.

## Scaling Boundary

PostgreSQL persists resources, sources, accounts, sessions, personal watch progress and room checkpoints. Active member connections and host election are owned by one backend process. Keep one replica until cross-instance event routing is implemented. Legacy JSON files are migration seeds only; existing database records take precedence.
