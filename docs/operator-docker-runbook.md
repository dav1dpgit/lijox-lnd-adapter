# Running a LIJOX provider in Docker — the operator runbook

Guide of 2026-12-31 · LIJOX Adapter 0.163.0 · LND (Terminus) 0.21.8, third build

For a Linux box that runs LND and Docker: a plain Ubuntu node, an Umbrel, a RaspiBlitz. Every command is in its own
box, labelled with the machine it runs on. Nothing here overwrites a file on your box: a dated `.bak` copy comes
first, lines are appended, and you see the change.

The kit it uses is `ops/docker/` (Dockerfile, docker-compose.yml, env.example). The relay kit for the direct way in
is `ops/relay/`. The other guides: a box without Docker, `docs/adapter-standalone-setup.md`; an Umbrel with the
adapter beside the Lightning app and no Docker of your own, `docs/umbrel-operator-guide.md`; a Start9, the StartOS
package (§2).

**What has been run, and what has not.**
- **Run (2026-12-31):** the files the image holds were put into an empty folder, the packages installed the way the
  Dockerfile installs them, and the adapter started from there: every file it needs is found, and it stops where it
  should on a box without LND, at its first check (LND's certificate). Docker Compose reads the compose file without a complaint.
  `docker-kit.test.js` holds the image's file list to the adapter's code and is run at each release.
- **Not yet run by the author:** a `docker build` of this image, and a container started from it. Your build is the
  first. §5 says what a good first start looks like and what to send back if it is not.
- **The kit in the tags up to v0.163.0 does not start.** Its file list had stood at 0.110.0's while the adapter
  grew: an image built from any tag from v0.119.3 (at the latest) to v0.163.0 stops at start with "Cannot find
  module". The corrected kit is on the main branch and in every tag after v0.163.0. §4a takes it from main for
  v0.163.0.
- **Two things a provider owes its wallets do not work under Docker yet** (§9): closing a wallet's channels when
  it comes back with only its 12 words (recover-close), and the lease. Both call `lncli`, and the image has none.
  If you want to offer either, use one of the other guides.

---

## 0. Where things run

Three machines appear in the commands:

| label | what it is |
|---|---|
| **[NODE]** | the Linux box that runs LND and will run the adapter — your Umbrel, RaspiBlitz, Ubuntu node |
| **[DESK]** | your own computer, used to ssh into the others and to read the registry |
| **[VPS]** | the small rented server of the direct way in (§7 only) |

Replace every `<...>` with your value before pressing Enter.

---

## 1. Before you start — what the node must have

### 1a. LND (Terminus), on LND 0.21.8

The adapter opens every channel to a wallet as a **static-remote-key channel without anchors** (`LSPS2_COMMITMENT_TYPE=STATIC_REMOTE_KEY`), and it opens them **zero-conf** (the wallet can receive before the funding confirms). Stock LND refuses that pair: its list of channel types has no zero-conf case without anchors (`rpcserver` answers "use anchors for zero-conf"). **LND (Terminus)** is LND 0.21.8 with three small patches. The first adds the missing channel type ([the patch, 62 lines](https://github.com/dav1dpgit/lnd/commit/cf8f0d2cbdf380e038f180aa9adb5c4377f95f83)). The second hands the two async payments messages to the offers helper. The third forwards a payment held for a closed payee when it is let go while the paying wallet is closed.

Why not anchors: a LiJ wallet's 12 words alone recover a static-remote-key channel, and the wallet refuses an anchors channel from its own provider (engine v312+). A provider on stock LND therefore opens no channel to any LiJ wallet.

**It exists for LND 0.21.8 only.** LND 0.22 no longer opens this channel type, and the patches do not apply to it. A node on LND 0.22 or higher cannot serve LiJ wallets today, and LND's data does not go back to a lower version. Stay on LND 0.21.8 until LND (Terminus) for a higher version is published.

The way to it, by box:

- **An Umbrel:** the Lightning app's LND is changed for the published image — `docs/umbrel-operator-guide.md`, "Install LND (Terminus)". Run on a Raspberry Pi Umbrel.
- **A Start9:** the LND (Terminus) package — §2.
- **A plain Linux node (Intel / AMD) with LND 0.21.8 under systemd:** the ready-built `lnd` and `lncli` — `docs/adapter-standalone-setup.md` §1. Run on the author's own node.
- **Any other box** (another machine type, a RaspiBlitz): build LND from the tag `terminus-v0.21.8-beta-3` of https://github.com/dav1dpgit/lnd, the way your box builds LND. Not run by the author on a RaspiBlitz.

After it, `lncli version` shows, for lnd, `0.21.8-beta` and the commit hash `20554ff617fdb510f67a1f8aba5994db5cc3fa88`.

### 1b. lnd.conf lines the adapter depends on

Zero-conf + alias channels need two protocol switches, and the adapter's open-channel path assumes LND lets more than one inbound pending channel per peer. In `lnd.conf`:

```
[protocol]
protocol.zero-conf=true
protocol.option-scid-alias=true
```

```
[Application Options]
maxpendingchannels=10
```

(`maxpendingchannels` is the number of incoming pending channels LND allows per peer; the default is 1 — lnd.conf reference, docs.lightning.engineering.) The REST and gRPC ports must be on: `restlisten=127.0.0.1:8080` and `rpclisten=127.0.0.1:10009` are LND's defaults and what the adapter expects.

Check on the box — **[NODE]**:

```
grep -nE "^(protocol\.zero-conf|protocol\.option-scid-alias|maxpendingchannels|restlisten|rpclisten)" ~/.lnd/lnd.conf
```

(RaspiBlitz: `/mnt/hdd/lnd/lnd.conf`. Umbrel: do not look for these lines by hand — the Umbrel guide sets the two protocol switches in its step 7 of "Install LND (Terminus)" and the pending channels in "After install", 5.)

### 1c. Money

JIT channels are opened from **your** on-chain balance. The adapter refuses to open below `JIT_MIN_ONCHAIN_RESERVE_SATS` (default 2,000,000 sats confirmed). You also want one or two outbound channels to well-connected nodes so your wallets' payments route out.

### 1d. Optional: bitcoind for the filter server

A provider may offer its wallets its own block-filter server (and the silent-payment index). That needs `bitcoind` on the same box with `blockfilterindex=1`. It is a separate install (`docs/adapter-standalone-setup.md` §10) and not needed for the first start. Skip it today.

### 1e. Docker

**[NODE]**:

```
docker --version
```

```
docker compose version
```

Both must answer. Umbrel and RaspiBlitz ship Docker. A plain Ubuntu node: `sudo apt install docker.io docker-compose-v2` (Ubuntu 24.04 names). Your user must be in the `docker` group, or prefix every `docker` command with `sudo`.

---

## 2. Start9 (StartOS)

This kit does not run on a Start9: StartOS runs no Docker ("StartOS does not use Docker or Podman; standard container tooling will not work" — Start9's own documentation, docs.start9.com/start-os/0.4.0.x/service-containers.html).

A Start9 uses two StartOS packages instead: LND (Terminus) and the LIJOX Adapter. Their step-by-step cards, **New install** and **Update**, are in https://github.com/dav1dpgit/lijox-adapter-startos under `docs/cards/`. They have run on a Start9 since 2026-11-19.

---

## 3. The adapter's key

The adapter never gets your admin macaroon. It runs on a key of its own (a macaroon) with only the rights it uses: the 42 in `bake-permissions-nodelegate.json`. `MACAROON.md` lists each one and why. `bake-permissions.json` has 47: it adds five for a provider that also offers delegated spends (chits) and wants the Console's PL and on-chain panes. Start with the 42. Both files carry root key id 4546, so this key can be revoked alone later (`lncli deletemacaroonid 4546`).

You bake it in §4f, once the `.env` exists: a helper asks LND for the key, tries it, and writes it into the `.env`. It prints counts, never the key.

First check your LND knows the names — **[NODE]** (Umbrel: put `docker exec lightning_lnd_1 ` in front of `lncli`):

```
lncli listpermissions | grep -cE "GetInfo|AddHoldInvoice|HtlcInterceptor|FundPsbt|GetBestBlock"
```

Expect `5` or more.

---

## 4. Get the kit, build the image, write the .env

### 4a. The code, at a tag, hash-checked

**[NODE]**:

```
sudo mkdir -p /opt/lijox
```

```
sudo chown $USER /opt/lijox
```

```
git clone https://github.com/dav1dpgit/lijox-lnd-adapter.git /opt/lijox
```

```
git -C /opt/lijox fetch --tags
```

```
git -C /opt/lijox checkout v0.163.0
```

```
git -C /opt/lijox rev-parse --short HEAD
```

It prints the id of the commit the tag names. GitHub's list of tags for the repository shows the same id beside `v0.163.0`.

```
sha256sum /opt/lijox/lij-adapter.js /opt/lijox/uptime-watch.js
```

Open `/opt/lijox/RELEASES.md`, find the row `0.163.0`, and compare both hashes: they are the two files that row names. A file a row does not name keeps the hash of the last row that named it; check any other file against that row the same way. One mismatch = stop and ask.

**For v0.163.0 only — the kit's own folder from main.** The Dockerfile in the tag v0.163.0 leaves out files the adapter needs (the head of this guide says why). Take the kit's folder, and nothing else, from the main branch — **[NODE]**:

```
git -C /opt/lijox checkout origin/main -- ops/docker
```

```
git -C /opt/lijox status --short
```

Only files under `ops/docker/` are listed. The adapter's own files stay the tag's. From the first tag after v0.163.0 on, skip these two commands: the tag carries the corrected kit.

### 4b. Build the image

**[NODE]** (a few minutes; it downloads the Node.js base image and the adapter's dependencies):

```
docker build -f /opt/lijox/ops/docker/Dockerfile -t lijox-adapter:v0.163.0 /opt/lijox
```

The last line is `naming to docker.io/library/lijox-adapter:v0.163.0`. If `npm ci` fails inside the build, send back the last twenty lines; nothing is on your box yet.

### 4c. The state folder

The adapter keeps its state (registries, encrypted kits, tapes, the PL ledger, console notes) in one folder on the box, owned by the container's user (uid 1000). **[NODE]**:

```
sudo mkdir -p /opt/lijox-data
```

```
sudo chown 1000:1000 /opt/lijox-data
```

```
sudo chmod 700 /opt/lijox-data
```

### 4d. LND's certificate must be readable

The adapter reads LND's `tls.cert` (a public certificate; nothing secret). The container's user is uid 1000. **[NODE]** — pick the line for your box:

```
sudo chmod 644 ~/.lnd/tls.cert
```

Umbrel:

```
sudo chmod 644 ~/umbrel/app-data/lightning/data/lnd/tls.cert
```

RaspiBlitz:

```
sudo chmod 644 /mnt/hdd/lnd/tls.cert
```

### 4e. The .env

**[NODE]**:

```
cp /opt/lijox/ops/docker/env.example /opt/lijox/ops/docker/.env
```

```
chmod 600 /opt/lijox/ops/docker/.env
```

```
nano /opt/lijox/ops/docker/.env
```

Fill these lines (the file explains each; the rest can stay):

| line | value |
|---|---|
| `LIJOX_DATA_HOST` | `/opt/lijox-data` (the folder from 4c) |
| `LND_TLS_CERT_HOST` | the host path of `tls.cert` from 4d — the one you chmod'ed |
| `ADAPTER_SECRET` | the output of `openssl rand -hex 32` (next box) |
| `NODE_PUBKEY` | `lncli getinfo` → `identity_pubkey` |
| `NODE_HOST` | your onion address `…onion:9735` (from `lncli getinfo` → `uris`), or `<VPS_IP>:9735` after §7 |
| `PUBLIC_HTTPS_URL` | `https://lsp.<yourdomain>` — the name you will create in §6 |
| `PUBLIC_WSS_URL` | `wss://ws.<yourdomain>` — the second name from §6 |
| `WS_ALLOWED_ORIGINS` | `https://lightninginajar.xyz` (as shipped) |
| `LIJ_ADAPTER_MACAROON_HEX` | leave it empty — §4f writes it |
| `NODE_NAME` | the name wallets will see |
| `LSPS2_COMMITMENT_TYPE` | `STATIC_REMOTE_KEY` (only with LND (Terminus) — §1a) |
| `LIJOX_REGISTRIES` | leave the line commented out for now (registry-free); §6c turns it on |
| `PUBLIC_REACH` | `cloudflare` for §6, `direct` for §7 |

**[NODE]**:

```
openssl rand -hex 32
```

`ADAPTER_SECRET` is the route token the registry hands to every wallet. It is public by design and protects nothing — it is not an admin secret (KNOWN-FINDINGS 2026-09-10).

### 4f. Bake the key into the .env

The helper asks LND for a key with exactly the rights in the file, tries it on one read, keeps a copy of the `.env` beside it, and writes the one line `LIJ_ADAPTER_MACAROON_HEX=`. It must end with `DONE`. **[NODE]** — a plain node:

```
python3 /opt/lijox/ops/rebake.py /opt/lijox/bake-permissions-nodelegate.json /opt/lijox/ops/docker/.env
```

An Umbrel (its `lncli` is inside the Lightning app's container):

```
python3 /opt/lijox/ops/rebake.py /opt/lijox/bake-permissions-nodelegate.json /opt/lijox/ops/docker/.env "docker exec lightning_lnd_1 lncli"
```

`STOPPED: LND did not bake the key` with `invalid permission action` means your LND does not know one of the names: it is not LND (Terminus) 0.21.8 (§1a). Without `lncli` at all, `MACAROON.md` has the REST form.

---

## 5. First start, and the receipts

**[NODE]**:

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml up -d
```

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml logs -f
```

What a good first start prints, in order (Ctrl-C leaves the log; the adapter keeps running):

1. `[Doctor] LND REST reachable, macaroon accepted, node identity matches (03…).` — the baked key works and `NODE_PUBKEY` is right.
2. `[Doctor] LND gRPC port reachable at localhost:10009.`
3. `[Doctor] all checks passed.`
4. The banner: `LIJOX Adapter v0.163.0`.
5. `[Startup] LND connected: <alias> (N active channels, pubkey 03…)`
6. `[Startup] HtlcInterceptor: subscribed` — the JIT path is live.
7. `[Registry] no registry configured — running registry-free` (until §6c), or `[Registry] Registered at <registry>: { ok: true … }`.
8. `[Startup] HTTP API listening on port 7000`

Other lines stand between these: one for each part that is on or off (`[MERGE]`, `[WHOLE]`, `[NWC]`, `[Uptime]` and more). §9a says what the new ones mean.

If the doctor prints `The adapter found problems it cannot start with:` it says in one sentence what to fix (the certificate path, the macaroon, the ports). The container restarts every few seconds until it is fixed; `docker compose logs` keeps showing the same sentence. A line `Error: Cannot find module` instead means the image was built from the tag's own kit: do the two commands at the end of §4a and build again (§4b). Fix `.env` with `nano` (it writes the file in place) or by appending a line, then:

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml restart
```

One Docker detail worth knowing: `.env` is mounted into the container as a single file. `nano` and `>>` change that same file, and a restart reads the change. A tool that writes a NEW file under the old name (`sed -i`, some editors' "safe save", and the key helper of §4f) leaves the container looking at the old one; after such a tool, re-create instead of restart:

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml up -d --force-recreate
```

The two local receipts — **[NODE]**:

```
curl -s http://127.0.0.1:7000/health
```

JSON with `"ok":true`, your `node` pubkey, your `name`, `"synced":true`. And:

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml ps
```

`STATUS` reads `Up … (healthy)` after about ninety seconds.

---

## 6. The way in, one: a Cloudflare tunnel (the simplest for a first install)

The wallets are browsers. They need two public `https://` / `wss://` names that reach your adapter's ports 7000 and 7001 with a real certificate. The Cloudflare tunnel is the simplest for a first install: no inbound port at home, no certificate to manage, free. Its cost, stated plainly: Cloudflare ends the TLS and sees the plaintext of the wallet API (not the Lightning traffic — the websocket carries Noise-encrypted Lightning transport, and peers reach LND directly). Your registry record carries the word `cloudflare`, wallets show it, and a wallet user may refuse it (§6e). The direct way in (§7) is the private one and the first choice once you are running; you can run both.

### 6a. Domain and tunnel

In a browser — **[DESK]**:

1. A domain you own (any registrar). Cloudflare dashboard → *Add a site* → your domain → change the nameservers at the registrar to the two Cloudflare names. Wait until Cloudflare says the site is active.
2. *Zero Trust* → *Networks* → *Tunnels* → *Create a tunnel* → *Cloudflared* → name it `lijox`. Pick *Debian/Ubuntu*. The page shows two commands: one installs `cloudflared`, one starts it with your tunnel's token.

Run those two commands as the page shows them — **[NODE]** (they are the page's, not this document's; the token is yours).

3. In the tunnel's *Public Hostnames*, add two:
   - `lsp.<yourdomain>` → service `http://localhost:7000`
   - `ws.<yourdomain>` → service `http://localhost:7001`

   Nothing under *Additional settings* needs changing; websockets are on by default.

### 6b. Prove the public address

**[DESK]**:

```
curl -s https://lsp.<yourdomain>/health
```

The same JSON as the local receipt. A `530` or `1033` error page means the tunnel is up but `cloudflared` cannot reach port 7000 — the adapter is not running, or the hostname entry points at the wrong port.

### 6c. Register with the registry

The registry is the list every LiJ wallet reads. The LIJOX registry has two addresses, `https://registry.lightninginajar.xyz` and `https://lij-worker.dp-a95.workers.dev`; the adapter registers at both and the first is the one it reads (any other LIJOX registry works the same way; no line = run registry-free). Now that your public address answers, append the line to `.env` — **[NODE]** (a dated copy first, the appended line, the diff, then a restart):

```
cp /opt/lijox/ops/docker/.env /opt/lijox/ops/docker/.env.bak-$(date +%F)
```

```
printf '\n# registry, added %s\nLIJOX_REGISTRIES=https://registry.lightninginajar.xyz,https://lij-worker.dp-a95.workers.dev\n' "$(date +%F)" >> /opt/lijox/ops/docker/.env
```

```
diff /opt/lijox/ops/docker/.env.bak-$(date +%F) /opt/lijox/ops/docker/.env
```

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml restart
```

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml logs --tail=150 | grep -E "Registry|Doctor|Adapter v|Uptime"
```

The receipts in the log:

- `[Registry] Registering with https://registry.lightninginajar.xyz, https://lij-worker.dp-a95.workers.dev`
- `[Registry] route 1 cloudflare: https://lsp.<yourdomain> — HTTP 200 through Cloudflare (cf-ray)` — the adapter checked its own public address
- `[Registry] Registered at https://registry.lightninginajar.xyz: { ok: true, … }`, and the same for the second address
- `[Uptime] providers check each other: on — every 10 minutes, …` (§9a)

The record is signed by your node key (LND `signmessage` over the whole record); the registry refuses an unsigned or altered one. Since 0.161.0 it also states your terms, read from the settings that are enforced: the fee to open a channel, the smallest channel, the days of silence before a channel is closed. The adapter re-registers every `LIJOX_REGISTER_EVERY_HOURS` (6); the registry marks a record stale after 24 hours without one.

### 6d. See yourself listed

**[DESK]**:

```
curl -s https://lij-worker.dp-a95.workers.dev/lsps | python3 -m json.tool | grep -B4 -A24 "<your NODE_NAME>"
```

Your record shows `endpoint`, `wss_url`, `pubkey`, the fees and limits, your `terms`, and a `routes` list — each way in with its `reach`. Then the real test: in a LiJ wallet, *Connections → Switch LSP* → pick your name → receive a small payment. The JIT open lands from your node; the adapter's log shows `[LSPS2] opening …-sat channel to 03…`.

### 6e. Direct or Cloudflare — what the wallet does with it

The registry record carries a `routes` list: every way in with its `reach`, `cloudflare` or `direct`, from `PUBLIC_REACH` for the first and `ROUTE_2_*` for a second. The adapter keeps the word true without you: a way in that claims `direct` but answers with Cloudflare's own header is registered as `cloudflare`, and the log says so. The LiJ wallet reads the list and shows each provider's reach. Its setting "Reach my provider" (Privacy → Network) is "directly when possible" unless the user changes it, and it can be set to "never through Cloudflare": such a wallet takes your `direct` way in only, or none. Register both (§7g) and every wallet can reach you.

---

## 7. The way in, two: direct (the VPS relay kit)

The private way in. A small rented server with a fixed address passes two TCP ports down a WireGuard tunnel to your node as raw bytes — port 443 (the wallet API and websocket) and port 9735 (Lightning peers). **TLS ends on your node**, in Caddy, with Let's Encrypt certificates the node gets itself through the relay. The rented server sees the names clients ask for (TLS SNI), client addresses and byte counts — never the content. The kit is `ops/relay/`; its README is the long form. The author's own relay has run this way since 2026-10-19. What follows is the kit's eight steps, one command per box.

### 7a. Rent the server

**[DESK]**, in a browser: any provider with a fixed IPv4. Sign up → a new server → a location near you → image *Ubuntu 24.04* (or the newest Ubuntu offered) → the smallest type (about €4 a month) → *SSH key*: paste your public key. Its firewall (the provider's): inbound 22/tcp, 443/tcp, 9735/tcp, 51820/udp, ICMP. Note the address: `<VPS_IP>`.

Your SSH public key, if you have one — **[DESK]**:

```
cat ~/.ssh/id_ed25519.pub
```

If not, make one first — **[DESK]**:

```
ssh-keygen -t ed25519
```

### 7b. DNS: three names, NOT proxied

**[DESK]**, at your DNS (at Cloudflare DNS: the **grey** cloud, "DNS only" — an orange, proxied record would put Cloudflare's edge back in the middle): three A records to `<VPS_IP>`:

- `direct-lsp.<yourdomain>`
- `direct-ws.<yourdomain>`
- `direct-filters.<yourdomain>` (only if you run the filter server; harmless otherwise)

New names beside the Cloudflare ones, so you test before you switch anything.

### 7c. The node's WireGuard key

**[NODE]**:

```
sudo apt install -y wireguard
```

```
wg genkey | sudo install -m 600 /dev/stdin /etc/wireguard/node.key
```

```
sudo wg pubkey < /etc/wireguard/node.key | sudo tee /etc/wireguard/node.pub
```

The line printed is the node's **public** key: `<NODE_PUBLIC_KEY>`. The private key stays in `/etc/wireguard/node.key` (mode 600); you never paste it anywhere but the next step's file.

### 7d. The rented server

Copy the relay kit there — **[NODE]**:

```
scp -r /opt/lijox/ops/relay root@<VPS_IP>:/root/relay
```

Log in — **[DESK]** or **[NODE]**:

```
ssh root@<VPS_IP>
```

Run the kit's script once — **[VPS]**:

```
bash /root/relay/vps-setup.sh <NODE_PUBLIC_KEY>
```

It installs WireGuard and HAProxy, makes the server's key pair, writes `/etc/wireguard/wg0.conf` (a dated `.bak` of any existing one), installs `haproxy.cfg` (a dated `.bak` of the distribution's), starts both, and prints `VPS public key: <VPS_PUBLIC_KEY>`. Copy that key.

### 7e. The node's tunnel

Write `/etc/wireguard/wg0.conf` from the template, in three steps — **[NODE]**. First copy the template (if a `wg0.conf` already exists on your box, stop: copy it to `wg0.conf.bak-$(date +%F)` before this):

```
sudo cp /opt/lijox/ops/relay/wg0-node.conf /etc/wireguard/wg0.conf
```

```
sudo chmod 600 /etc/wireguard/wg0.conf
```

Then put the node's private key in (the command reads it from the key file; you type nothing):

```
sudo sed -i "s|<NODE_PRIVATE_KEY>|$(sudo cat /etc/wireguard/node.key)|" /etc/wireguard/wg0.conf
```

Then the two values from the server, by hand:

```
sudo nano /etc/wireguard/wg0.conf
```

Replace `<VPS_PUBLIC_KEY>` with the key the script printed and `<VPS_IP>` with the server's address; Ctrl-O, Enter, Ctrl-X. Check — every `<...>` must be gone:

```
sudo grep -c "<" /etc/wireguard/wg0.conf
```

Expect `0`.

```
sudo systemctl enable --now wg-quick@wg0
```

```
ping -c 2 10.9.0.1
```

Two replies = the tunnel is up (`10.9.0.1` is the server, `10.9.0.2` is your node, inside the tunnel).

### 7f. Caddy on the node

Install Caddy from its own apt repository — the four commands at caddyserver.com/docs/install (Debian/Ubuntu) — **[NODE]**. Then write the Caddyfile from the template with your three names. Back up the distribution's file first:

```
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$(date +%F)
```

```
sed -e "s|<LSP_HOST>|direct-lsp.<yourdomain>|" -e "s|<WS_HOST>|direct-ws.<yourdomain>|" -e "s|<FILTERS_HOST>|direct-filters.<yourdomain>|" /opt/lijox/ops/relay/Caddyfile.node | sudo tee /etc/caddy/Caddyfile > /dev/null
```

```
sudo caddy validate --config /etc/caddy/Caddyfile
```

```
sudo systemctl restart caddy
```

Within a minute Caddy holds certificates for the three names (the TLS-ALPN challenge arrives through the relay like any client). From anywhere — **[DESK]**:

```
curl -sS https://direct-lsp.<yourdomain>/health
```

The same JSON. Caddy listens on the tunnel address `10.9.0.2` only — nothing on your home network can reach those ports.

### 7g. Tell the adapter

Caddy writes each client's real address into `x-forwarded-for`, so the adapter must be told to trust it (never behind Cloudflare alone). And the record should carry both ways in. Append to `.env` — **[NODE]** (a dated copy first, then the appended lines, then the diff):

```
cp /opt/lijox/ops/docker/.env /opt/lijox/ops/docker/.env.bak-$(date +%F)
```

```
printf '\n# direct way in (ops/relay), added %s\nTRUST_FORWARDED_FOR=true\nROUTE_2_REACH=direct\nROUTE_2_HTTPS_URL=https://direct-lsp.<yourdomain>\nROUTE_2_WSS_URL=wss://direct-ws.<yourdomain>\n' "$(date +%F)" >> /opt/lijox/ops/docker/.env
```

```
diff /opt/lijox/ops/docker/.env.bak-$(date +%F) /opt/lijox/ops/docker/.env
```

The diff shows only the appended lines. (A later line in `.env` wins over an earlier one, so appending is how you change a value here too.) Restart:

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml restart
```

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml logs --tail=60 | grep Registry
```

Receipt: `[Registry] route 2 direct: https://direct-lsp.<yourdomain> — HTTP 200 without Cloudflare's header`, then `Registered at …: { ok: true … }`. Your record now lists two ways in. When you want the direct one **first**, swap: make the direct names `PUBLIC_HTTPS_URL` / `PUBLIC_WSS_URL` with `PUBLIC_REACH=direct`, and the Cloudflare names `ROUTE_2_*` with `ROUTE_2_REACH=cloudflare` — appended lines again, restart again. A provider may keep Cloudflare as its only way in; the wallet shows the user which it is.

### 7h. Lightning over the relay

LND must advertise the relay's address and listen on every interface (the tunnel's included). Append to `lnd.conf` — **[NODE]** (a dated copy, the appended lines, the diff; the path is `~/.lnd/lnd.conf` on a plain node — Umbrel and RaspiBlitz keep theirs elsewhere, §1b; keep the Tor lines, both addresses are advertised):

```
cp ~/.lnd/lnd.conf ~/.lnd/lnd.conf.bak-$(date +%F)
```

```
printf '\n# clearnet through the relay (ops/relay), added %s\nexternalip=<VPS_IP>:9735\nlisten=0.0.0.0:9735\n' "$(date +%F)" >> ~/.lnd/lnd.conf
```

```
diff ~/.lnd/lnd.conf.bak-$(date +%F) ~/.lnd/lnd.conf
```

If the file already had a `listen=` line, LND takes both; if it already had an `externalip=`, both are advertised. Restart LND the way your box does (`sudo systemctl restart lnd` on a plain node). From anywhere — **[DESK]**:

```
nc -vz <VPS_IP> 9735
```

`succeeded` = peers can reach your node over clearnet. To put the clearnet address first in your record, append `NODE_HOST=<VPS_IP>:9735` to the adapter's `.env` the same way (§7g) and restart the adapter.

---

## 8. The operator console

The adapter's own monitor, on port 7004, bound to the box's loopback (and a Tailscale interface if the box has one) — never the tunnel. Login is a six-digit TOTP code. Make the secret — **[NODE]**:

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml run --rm --no-deps lijox-adapter node /app/lij-adapter.js --totp-enroll
```

It prints a `CONSOLE_TOTP_SECRET=…` line and a setup key for your authenticator app (FreeOTP, Aegis: "enter a setup key", SHA1, 6 digits, 30 s). Append the line to `.env` (dated copy, append, diff — as in §7g), restart, then from your desk:

```
ssh -L 7004:127.0.0.1:7004 <user>@<node-lan-address>
```

and open `http://127.0.0.1:7004/console` in a browser. It shows your node, its channels and the wallets served, the guardrails (fees, the JIT guard, the lease), each way in and its reach as registered, the registry, the PL, merges and held payments, and every setting with the value in force. The README's section "The operator console" has the whole of it.

---

## 9. Things that differ under Docker

- **The lease and recover-close call `lncli`** (`LEASE_LNCLI`), and there is no `lncli` inside the image. The lease is off by default (`LEASE_ENABLE=false`) — leave it off on a Docker install. `recover-close` (a wallet back with only its 12 words asks you to force-close its channels, so that its balance comes home to its own address) also needs it: on a Docker install that route answers `close_failed`, and you would have to close that wallet's channels by hand when its user asks you. It is something a LIJOX provider owes its wallets, so say it to your wallet users or use one of the other guides. On an Umbrel the adapter beside the Lightning app uses `LEASE_LNCLI=docker exec lightning_lnd_1 lncli`; from inside a container that needs the Docker socket mounted, which is a large permission — not in this kit. Still open at 0.163.0.
- **No systemd watchdog.** The unit's `WatchdogSec=90` restarts a stalled adapter on a systemd install. Under Docker the `HEALTHCHECK` marks the container unhealthy but Docker does not restart on that by itself; `ops/docker/README.md` names `autoheal` if you want it.
- **Logs** are Docker's (`docker compose logs`), capped at 10 × 20 MB, not journald.
- **NWC, zaps answered at once (0.155.0)** — only if you turned NWC on (`NWC_ENABLED=true`). The adapter then offers it only when its own check of the box passes: no crash dump of the adapter, none of its memory in swap, and, where the box hands crash dumps to a program (Ubuntu and most others do), its working memory left out of them. Under Docker the first two are settings of the adapter's service in the compose file: `ulimits: { core: 0 }`, and `mem_limit` with `memswap_limit` set to the same value (no swap for the container). Docker has no setting for the third, so on such a box it stays off. Nothing else changes: the adapter starts as before and its log says `[NWC] answers at once: off (<which check>)`. Not run under Docker by the author: read that line after the first start. `NWC_INSTANT=false` in the env file turns it off.
- **Tatara's lnd.conf reader** (`TATARA_LND_CONF`) needs the file mounted into the container; not needed unless Mix pools are on.
- **Wallets paid by a BOLT 12 offer while closed (0.150.0)** need the offers helper, a second small program beside the adapter (the repository `lijox-lnd-offers`, its `docs/setup.md`). It is not in this kit. Off unless `OFFERS_ON=1`.

### 9a. What is on or off by itself since 0.155.0

Nothing to do unless you want one changed. Each is a line in `.env` (`ops/docker/env.example`, part F2) and a paragraph in `README.md`.

1. **Merge a wallet's channels into one (0.159.0).** ON. A wallet with two or more channels with you can make them into one. The wallet pays you out of the channels that will close. You pay the same amount, less the fee, back to it on the same payment hash, through the one channel that stays. The wallet then closes the others. You collect only once the wallet has taken your payment: neither side can end with both. Off: `MERGE_ENABLED=false`.
2. **A merge may open a new channel.** ON. When none of the wallet's channels has the room, you open one new channel for the merge. Off: `MERGE_NEW_CHANNEL=false`.
3. **Merge fee.** Zero unless you set `MERGE_FEE_SATS`. The wallet also pays the mining fee of each close of a channel you opened and, for a new channel, your listed opening fee.
4. **Pay a recipient whole for a wallet (0.157.0).** OFF. Some recipients take a Lightning payment only in one piece. When a wallet's payment would have to go in shards, you pay the recipient in one piece, and the wallet pays you the amount plus the route's fee and your own routing fee, on the same payment hash. You can collect only by paying the recipient. On: `WHOLE_ENABLED=true`.
5. **Providers check each other (0.163.0).** ON once you are registered. Every 10 minutes your box asks every other provider on the registry's list two things: does its web address answer, and does its Lightning address take a connection. It keeps a count per provider per day for 30 days and publishes the counts, signed with your node's key, at `/v1/uptime-report` on your public address. A wallet shows the sum of what the providers saw as each provider's uptime. Your own word about yourself is never used. Off: `UPTIME_WATCH=0` — you then measure nobody; the others still measure you.
6. **The lease, if you turned it on, is 180 days** unless you set `LEASE_DAYS` (it was 60 before 0.154.0).

Off stops new ones only: a merge or a whole payment under way runs to its end.

---

## 10. Updating

**[NODE]**. First put the kit's own files back to your present tag's, so the checkout can bring the new ones. Your `.env` and its copies are not among them and stay as they are:

```
git -C /opt/lijox checkout HEAD -- ops/docker
```

```
git -C /opt/lijox fetch --tags
```

```
git -C /opt/lijox checkout v<NEW>
```

```
git -C /opt/lijox rev-parse --short HEAD
```

```
sha256sum /opt/lijox/<each file the new RELEASES.md row names>
```

Compare with the row. If you skip releases, do the same for each row between your old version and the new one: a file a row does not name keeps the hash of the last row that named it. Read those rows first — they are the changelog. (To v0.163.0 only: the two commands at the end of §4a as well.)

The compose file that came with the tag names the tag's own image. Check it, then build that image and start it:

```
grep -n "image:" /opt/lijox/ops/docker/docker-compose.yml
```

```
docker build -f /opt/lijox/ops/docker/Dockerfile -t lijox-adapter:v<NEW> /opt/lijox
```

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml up -d
```

```
docker compose -f /opt/lijox/ops/docker/docker-compose.yml logs --tail=150
```

Compose re-creates the container; `/opt/lijox-data` and `.env` are untouched. The banner must show the new version. Never run the adapter's own files from `main`. The old image can go: `docker image rm lijox-adapter:v<OLD>`.

**The key.** When a release's row in `RELEASES.md` says a key is baked again, run §4f again after the checkout, then `docker compose -f /opt/lijox/ops/docker/docker-compose.yml up -d --force-recreate`. A key baked from this guide before 2026-12-31 has 29 rights and today's adapter uses 42: bake it again now.

**New settings.** A release may add a setting with a working default. `ops/docker/env.example` of the new tag shows every one; compare it with your `.env` when the row speaks of a new switch. §9a has the ones since 0.155.0.

---

## 11. What the provider sees and keeps

**What you see.** Every wallet on your node by its node pubkey; its channels and their balances (your side and the wallet's); the payment hashes you hold for it while a payment is in flight, and the forwards you make; the IP addresses wallets connect from — logged only if you set `LOG_CLIENT_IP=on` (off by default); the encrypted Black start kits wallets leave with you (you cannot read them); with NWC on, the encrypted zap requests you hold for sleeping wallets (you cannot read them). Never a preimage before the wallet releases it, never a wallet's key, never its seed.

**What you keep, and where.** Everything is in `/opt/lijox-data` (the `/data` mount): the LNURL-pay name registry (`lnurlp-registry.json`), web-push subscriptions, the kits (`kits/`), the push-key locks, the NWC registry and held events (`nwc/`), the lease state and log, the PL ledger (`pl-events.ndjson`, `pl-daily.json`), the JIT counters and guard, the phones' uploaded tapes (`tapes/`), your console notes. It is per instance, never in git, and worth a nightly copy. Your `.env` is the other file to keep (mode 600; it holds the macaroon hex and the console secret). LND's own `channel.backup` is what saves channel funds if the box dies — copy it off the box on every change; the registry offers an off-site slot for it (`PUT /lsp-backup`, encrypted by LND under your seed).

**What wallets learn about you.** Everything in your registry record: your name, node pubkey, the addresses of each way in and its reach, fees, channel limits, your terms, which modules you offer (kits, push, NWC, filter server, Mix pools), and what the other providers measured of your uptime. And, when they use your chain bridge, your node's view of the chain.

**What the registry learns.** Your signed record and when you last re-registered. Nothing about your wallets.

**What Cloudflare learns (the tunnel).** The plaintext of the wallet API calls that pass through the tunnel, and client addresses. Not the Lightning traffic.

**What the rented server learns (the direct way in).** The TLS names asked for, client addresses, byte counts, that a Lightning node is behind it. Not the content.

**What is yours to set.** `FEE_PPM`, the open-fee knobs, the channel sizes, the on-chain reserve, which modules are on, which ways in are registered. LIJOX has no membership and asks no permission; wallets choose by fees and behaviour.
