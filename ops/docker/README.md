# LIJOX adapter in Docker — the kit

Kit of 2026-12-31 · LIJOX Adapter 0.163.0

Three files: `Dockerfile` (the image), `docker-compose.yml` (how it runs), `env.example` (the settings). For a
box that already runs LND and Docker: a plain Linux node, an Umbrel, a RaspiBlitz. The full operator walk-through,
step by step with every command, is `docs/operator-docker-runbook.md`; this page is the short form.

**StartOS (Start9):** this kit does not run on a StartOS box. StartOS runs no Docker and no Podman ("StartOS does
not use Docker or Podman; standard container tooling will not work" — Start9's own docs,
`docs.start9.com/start-os/0.4.0.x/service-containers.html`). A Start9 uses the StartOS packages: the cards are in
https://github.com/dav1dpgit/lijox-adapter-startos under `docs/cards/`.

**What has been run, and what has not.** Run (2026-12-31): the files the Dockerfile copies, put into an empty
folder with `npm ci --omit=dev --ignore-scripts`, start the adapter as far as its first check, LND's certificate (every
file it needs is found); `docker compose config` reads the compose file. NOT run: a `docker build` of the image and a
container from it — where the kit was checked, Docker Hub cannot be reached for the base image. The first operator
who builds it is the first build; the runbook says what to look for.

**The kit in the tags up to v0.163.0 does not start.** The Dockerfile names the adapter's files one by one. Its
list had stood at 0.110.0's 27 files while the adapter grew to 59, so an image built from any tag from v0.119.3 (at
the latest) to v0.163.0 stops at start with "Cannot find module". The list is whole again on the main branch, and
`docker-kit.test.js` (run with every other test at each release) now fails when the adapter needs a file the list
does not have. For v0.163.0, take this folder from main after checking out the tag (runbook §4a):

    git checkout origin/main -- ops/docker

## What the image is

- `node:22-bookworm-slim` — Node.js 22, the engine the adapter is developed on (README: "Node.js 20 or newer").
- The adapter's runtime files only: `lij-adapter.js`, every module it requires (58 at 0.163.0), the five `.proto`
  files, the `/recover` page, `package.json` and `package-lock.json`. No tests, no `build_*.py`, no docs, no `.env`,
  no secrets of any kind.
- `npm ci --omit=dev --ignore-scripts`. The lock file is pinned at package version 0.53.0 by convention; its
  dependency ranges equal `package.json`'s, so `npm ci` accepts it. `--ignore-scripts` skips the two native-build
  steps: `secp256k1` (a prebuilt linux-x64 binary is in the tarball; arm64 falls back to the JavaScript
  implementation, correct and slower) and `better-sqlite3` (never loaded at run time — v0.18.7 retired the SQLite
  store).
- Runs as the image's `node` user (uid 1000), never root. `WORKDIR /data`: the adapter reads `.env` from the
  folder it starts in (dotenv), so `/data/.env` is its config and `LIJ_DATA_DIR=/data` keeps every state file beside it.
- `EXPOSE 7000 7001 7004`; a `HEALTHCHECK` on `/health` every 30 s (90 s grace after start).
- The console (7004) binds the loopback only, as it does under systemd; `CONSOLE_BIND` in `.env` is the opt-in.

## Build

From the repository root, at a release tag, after the hash check (next section):

    docker build -f ops/docker/Dockerfile -t lijox-adapter:v0.163.0 .

The tag in the image name is the adapter's tag. `docker-compose.yml` names the same tag in `image:` — change both
together on an update.

## Run

    cd ops/docker
    cp env.example .env
    chmod 600 .env

Fill `.env` (the runbook §4 goes line by line; `LIJOX_DATA_HOST` and `LND_TLS_CERT_HOST` are the two Docker-only
lines), then:

    docker compose up -d
    docker compose logs -f

The boot banner shows the version; `[Doctor] all checks passed.` means LND answered the baked macaroon and the node
identity matches `NODE_PUBKEY`. `curl -s http://127.0.0.1:7000/health` answers JSON.

Why the host network, in one line: the adapter must reach LND at `localhost:8080` / `:10009` / `:9735` and be
reached by cloudflared or Caddy at `127.0.0.1:7000` / `:7001`, exactly as the systemd install; the console must
stay on the loopback. The long form is at the head of `docker-compose.yml`.

## The hash check against RELEASES.md

Every release row names the files that changed and their sha256; a file the row calls unchanged keeps the hash of
the last row that named it. Before building, at the checked-out tag:

    git fetch --tags
    git checkout v0.163.0
    sha256sum lij-adapter.js uptime-watch.js

Compare each line with the row for the tag in `RELEASES.md` (the row is also the changelog; those two are the files
the row 0.163.0 names). A mismatch = do not build. The image carries the checkout's files, so the check on the
checkout is the check on the image.

## Update

    git fetch --tags
    git checkout v<NEW>
    sha256sum <the files the new row names>
    docker build -f ops/docker/Dockerfile -t lijox-adapter:v<NEW> .

Then in `ops/docker/docker-compose.yml` change `image: lijox-adapter:v<OLD>` to `v<NEW>` (a dated `.bak` first —
the runbook shows the sed), and:

    cd ops/docker
    docker compose up -d

Compose re-creates the container from the new image; `/data` (the state) and `.env` are mounts and are untouched.
The boot banner must show the new version. Never run from `main`.

## Notes

- **Restart on unhealthy.** Docker restarts a crashed container (`restart: unless-stopped`) but not one whose
  `HEALTHCHECK` fails. The systemd unit's watchdog does that job on a systemd install; under Docker, if you want it,
  run `willfarrell/autoheal` beside the adapter with `AUTOHEAL_CONTAINER_LABEL=all` — or watch `docker compose ps`.
- **The lease and recover-close** call `lncli` (`LEASE_LNCLI`); there is no `lncli` in this image, so neither works
  under Docker yet. Runbook §9.
- **The key.** `python3 ops/rebake.py bake-permissions-nodelegate.json ops/docker/.env` bakes the adapter's own key
  (42 rights) and writes it into `.env`. Runbook §4f.
- **Logs** go to Docker's json-file driver, capped at 10 × 20 MB in the compose file. `docker compose logs` reads them;
  there is no journald entry for the adapter on a Docker install.
- **Nothing in this folder is operator-specific.** Every value in `env.example` is an example.
