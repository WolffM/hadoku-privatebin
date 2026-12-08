# PrivateBin (hadoku-privatebin) — tunnel-proxy child app

Hosts an **unforked upstream PrivateBin** at `hadoku.me/privatebin`. This repo
holds the proxy shim and the deployment config. It contains no PHP.

## Traffic flow

```
browser → edge-router (hadoku.me/privatebin/*) → privatebin.hadoku.me tunnel
        → privatebin shim (this repo, 127.0.0.1:9005)
        → privatebin container (127.0.0.1:8090, docker-compose.yml)
```

| Piece              | Owned by      | Notes                                                |
| ------------------ | ------------- | ---------------------------------------------------- |
| Reverse-proxy shim | **this repo** | The gate. Loopback-only; cloudflared is the one way in. |
| PrivateBin 2.0.6   | upstream      | `privatebin/nginx-fpm-alpine`, pinned by digest.     |
| Paste storage      | host disk     | `PRIVATEBIN_DATA_DIR` (`~/srv-data/privatebin`), bind-mounted. Back this up. |

## The shim binds loopback, like the container

`app.listen` binds `127.0.0.1:9005` (`CONFIG.bindHost`), not `0.0.0.0` — the
same posture as the container's `127.0.0.1:8090`. cloudflared runs on-box and
reaches the shim over loopback, so nothing else needs a route in, and the tunnel
stays the only path to the gate. The shim fails closed to read-only without a
valid edge seal, so a wider bind was never an open hole — but there is no reason
to publish it LAN-wide either. Set `PRIVATEBIN_BIND_HOST` only if cloudflared
runs off-box.

## Do not fork PrivateBin

The entire job of this service is holding other people's secrets, so a fork
would turn every upstream CVE into a merge somebody has to notice and perform.
Upgrading is `docker pull` + bump the digest in `docker-compose.yml`.

Everything customised lives OUTSIDE the image: `cfg/conf.php`,
`cfg/php-limits.ini`, `cfg/nginx-limits.conf` (all mounted read-only), and
`web/theme.css`, which the shim injects into the HTML shell on its way past.
That injection is why there is no forked template.

## The one thing to get right: read is public, create is friend+

`GET /?pasteid` reads, `POST /` creates — same path, different methods. The edge
tier manifest is **path-only** (`RouteTier` has no `method` field), so the split
cannot be expressed there, and `/privatebin` is registered `public` so a
recipient holding a link can open it. **The shim is the gate** (`src/gate.ts`).

The classification was read off PrivateBin 2.0.6's own `lib/Request.php`, not
guessed: POST, PUT and DELETE are all `create`; every read arrives as a GET.
Burn-after-reading deletes server-side inside the read, so an anonymous
recipient never needs a mutating method.

**This only works because `src/edge-auth.ts` verifies the `X-Edge-Auth` seal
first.** `privatebin.hadoku.me` is a public hostname — without that check anyone
could hit the tunnel directly with `X-Hadoku-Tier: friend`. With no
`EDGE_AUTH_SECRET` the shim fails closed (everything degrades to public, so
nothing can be created). `src/__tests__/gate.test.ts` pins all of it.

**Enabling discussion would break the rule**, because commenting is a POST an
anonymous recipient legitimately makes. It is off in `cfg/conf.php`; turning it
on means revisiting `src/gate.ts`.

## Sizes must agree in three places

`sizelimit` (cfg/conf.php, 16 MiB) ≤ `post_max_size` (cfg/php-limits.ini, 20M)
≤ `client_max_body_size` (cfg/nginx-limits.conf, 20m). Attachments are base64'd
into the paste before encryption, so the usable payload is ~12 MB. PrivateBin has
no pre-upload size check, so a disagreement surfaces as an OOM or a bare 413
after the browser has already encrypted everything — the shim's Content-Length
guard exists to turn that into a sentence.

## Per-user identity

Edge-router injects `X-User-Id`; the shim forwards it and PrivateBin uses it as
the traffic-limiter key (`traffic.header = X_USER_ID`). Without that, every
request reaches the container from 127.0.0.1 and one person pasting would
rate-limit every friend on the platform.

## Deploy

Push to `main` → CI passes → `.github/workflows/redeploy.yml` → mgmt-api syncs and builds
the shim in its deploy clone, `/home/hadoku/srv/hadoku-privatebin`, and restarts
it. The container is the PM2 service `privatebin-backend`, a compose unit over
this repo's `docker-compose.yml` in that clone (hadoku_site
`services/pm2/privatebin-backend-wrapper.mjs`). A push that changes
`docker-compose.yml` or `cfg/` also restarts it after the shim
(deploy-config `restartCompanions`, hadoku_site#534) — a recreate, so a new
digest or cfg file is live when the deploy goes green, and a backend that does
not come back fails the deploy. By hand: `POST /api/privatebin-backend/restart`
through mgmt-api, never raw pm2 or docker.

**Never `docker compose up` from `~/repos/hadoku-privatebin`.** Since 2026-10-21
(hadoku-fleet-manager-private#43) the container and the `cfg/` it mounts live in the deploy clone, and the
pastes in `PRIVATEBIN_DATA_DIR`, which only the PM2 wrapper sets. The compose project name comes from
the directory name, which is the same in both places, so compose run from the
dev checkout would RECREATE the live container against `~/repos` and its empty
`./data` default, and every paste reads as gone.

## Deploys hand over the socket

hadoku_site's handover supervisor (`services/pm2/lib/handover.py`, deploy
continuity's socket mover) holds 127.0.0.1:9005 open across deploys. A shim
deploy starts the next generation on that socket, waits for it to report
ready, then sends the old one SIGTERM, so no caller gets a 502 through the
tunnel. `src/handover.ts` is the whole contract: serve `HADOKU_LISTEN_FD`,
write one byte to `HADOKU_READY_FD` once accepting, and on SIGTERM stop
accepting, finish what is in flight (30 s, then cut) and exit 0. Without
those variables the shim binds its port as before.

The shim holds no state, so generations overlap. The PrivateBin container
(privatebin-backend) is not covered: a deploy that recreates it still has a
gap on create and read, though `/health` answers throughout.
`src/__tests__/handover.test.ts` plays the supervisor with real processes.

## Vault

`PRIVATEBIN_PORT`, `PRIVATEBIN_BACKEND_URL` and `EDGE_AUTH_SECRET` come from the
vault broker via the PM2 wrapper. Any new `process.env.X` must be declared in
`.devvault.json` or the daily ACL-sync won't grant this repo's key access to it.

## Telemetry: where your app's data lives

What a visitor did is in monitoring-api's D1, readable with this repo's own
service key. Query it. Don't use Cloudflare Workers Logs (a normal
`wrangler login` can't read them), and don't ask the operator what a visitor
saw. If the log can't answer, add telemetry.

```sh
K=$(node -p "require('./.devvault.local.json').key")
curl -s -A "Mozilla/5.0 hadoku-agent" -H "X-User-Key: $K" -H "X-Hadoku-Install: $(cat ~/.config/hadoku/install-id 2>/dev/null)" \
  "https://hadoku.me/health/api/logs/query?path=/privatebin&since=2026-10-27T00:00:00Z&limit=200"
```

- Events your code posts go to `service_events`: `POST /health/api/telemetry`
  with `context.service: "privatebin"`, read back with
  `GET /health/api/service-events?service=privatebin`. Not `console.log`.
  Browser events: POST to your own `/privatebin/api/*` route and relay from
  the backend, which holds the key.
- Only finished requests that reach the edge are logged. A UI app's page
  is served by GitHub Pages, so only its `/privatebin/api/*` calls show up; a
  tunnel app's whole prefix does.
- `user_id c8c59a87-f8af-4da7-9c99-d9e536b3fca8` is the daily automated tour
  (~09:2x UTC), not a visitor.

Params, write format, caveats: `../hadoku_site/docs/child-apps/TELEMETRY.md`.
