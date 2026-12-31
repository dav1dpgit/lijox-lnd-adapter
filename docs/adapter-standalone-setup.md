# From zero to a listed LIJOX provider — any LND node

Guide of 2026-12-31 · LIJOX Adapter 0.163.0 · LND (Terminus) 0.21.8, third build

For a plain Linux box that runs LND under systemd, without Docker. An LND node you already run becomes a Lightning service provider that any LiJ-class wallet can pick from the registry. Nothing here needs permission from anyone. Budget: an afternoon if the node and a domain exist; add an hour for the optional clearnet relay.

The other guides: an Umbrel, `docs/umbrel-operator-guide.md`; Docker, `docs/operator-docker-runbook.md`; a Start9, the StartOS packages and their cards at https://github.com/dav1dpgit/lijox-adapter-startos (`docs/cards/`).

What you end up with:

- LND (Terminus) in place of stock LND, on the same data;
- the adapter running beside LND under systemd, from a folder in your home;
- a public `https://` name for the wallet API and a public `wss://` name for the wallets' Lightning link, both at your domain;
- your node reachable for Lightning peers over Tor (and, if you take the relay option, over clearnet through a small rented server);
- your record in the LIJOX registry, signed by your node key, which every wallet reads.

**What has been run, and what has not.**

- **Run:** the author's own node, a plain Linux box with LND under systemd, runs this way: LND (Terminus) put in place by the steps of §1 with that node's own paths (its third build on 2026-12-12), the adapter in a home folder under systemd with its releases up to 0.163.0, the three service lines for NWC (§9), the relay (§6, since 2026-10-19).
- **Run on 2026-12-31, for this guide:** §2 and §3 as written, up to the key, and a first start with a stand-in key on a machine without LND: the adapter loads and stops at its first check, LND's certificate, as it should there. The service file that §7 writes was read by systemd's own checker without a remark.
- **Not yet run:** a first install by exactly these steps on a fresh node. The author's node was installed earlier and updated in place. If a step does not do what it says, stop and write to the address at the end.

Every command is in its own box. Replace every `<...>` with your value before pressing Enter. Nothing here overwrites a file of yours: a copy comes first, lines are added at the end, and you see the change.

## 0. What you need before starting

- **LND 0.21.8** with REST and gRPC on (LND's defaults: `restlisten=127.0.0.1:8080`, `rpclisten=127.0.0.1:10009`), on a machine you control, and `bitcoind` behind it, fully synced. §1 makes it LND (Terminus).
- **Coins**: on-chain sats in LND's wallet for the channels you will open to wallets (the adapter opens none while the confirmed balance is under `JIT_MIN_ONCHAIN_RESERVE_SATS`, default 2,000,000), and one or two public channels with room to send out, so your wallets' payments route.
- **A domain** (any registrar) for the two public names.
- **A way in** for those two names. This guide uses a Cloudflare tunnel (free tier): no port is opened at home and there is no certificate to manage. Direct, with TLS ending on your own box, is the first choice once you are running (§4).
- **Node.js 20 or newer and git**, found the way the service will find them. Both must answer:

```
bash -lc 'node --version'
```

```
git --version
```

- Optional: **a small rented server** if you want peers to reach your node over clearnet (§6).

## 1. LND (Terminus)

The adapter opens every channel to a wallet as a static-remote-key channel without anchors, zero-conf: a LiJ wallet's 12 words alone recover such a channel, and the wallet refuses an anchors channel from its own provider. Stock LND opens zero-conf channels only with anchors, so a provider on stock LND opens no channel to any LiJ wallet. **LND (Terminus)** is LND 0.21.8 with three small patches. The first adds the missing channel type ([the patch, 62 lines](https://github.com/dav1dpgit/lnd/commit/cf8f0d2cbdf380e038f180aa9adb5c4377f95f83)). The second hands the two async payments messages to the offers helper. The third forwards a payment held for a closed payee when it is let go while the paying wallet is closed.

It is the same LND version as stock 0.21.8: it keeps your data and your channels, and going back is putting the old two programs back.

**It exists for LND 0.21.8 only.** LND 0.22 no longer opens this channel type, and the patches do not apply to it. A node on LND 0.22 or higher cannot serve LiJ wallets today, and LND's data does not go back to a lower version. A node on a lower LND: update it to stock 0.21.8 first, the way you always update LND. Then stay on 0.21.8 until LND (Terminus) for a higher version is published.

The ready-built programs are for an Intel / AMD box. Another machine type: build LND from the tag `terminus-v0.21.8-beta-3` of https://github.com/dav1dpgit/lnd the way your box builds LND, and go on at step 7.

1. Your LND's version, and where its two programs are. Both paths are used below, as they print here.

```
lnd --version
```

```
readlink -f "$(which lnd)"
```

```
readlink -f "$(which lncli)"
```

2. Get the release's file into a folder of its own.

```
mkdir -p ~/lnd-terminus-3
```

```
curl -fL -o ~/lnd-terminus-3/lnd-terminus-linux-amd64-v0.21.8-beta-3.tar.gz https://github.com/dav1dpgit/lnd/releases/download/terminus-v0.21.8-beta-3/lnd-terminus-linux-amd64-v0.21.8-beta-3.tar.gz
```

3. Check the file. It must answer `OK`.

```
echo "dada84b4c3873b6fdb7060bae832275991b82f313736279565dbb31367eb2651  $HOME/lnd-terminus-3/lnd-terminus-linux-amd64-v0.21.8-beta-3.tar.gz" | sha256sum -c
```

4. Unpack it and ask the new program its version. It reads `0.21.8-beta commit=v0.21.8-beta-7-g20554ff`.

```
tar -xzf ~/lnd-terminus-3/lnd-terminus-linux-amd64-v0.21.8-beta-3.tar.gz -C ~/lnd-terminus-3
```

```
"$(find ~/lnd-terminus-3 -type f -name lnd)" --version
```

5. Stop LND the way your box stops it (the adapter first, if it already runs). Under a unit named `lnd`:

```
sudo systemctl stop lnd
```

```
systemctl is-active lnd
```

It must answer `inactive`.

6. Keep the old two programs under a new name (never over a copy that is there; a warning about `-n` on a newer system changes nothing), then put the new two in their place.

```
sudo cp -n -p "$(readlink -f "$(which lnd)")" "$(readlink -f "$(which lnd)")-stock-0.21.8"
```

```
sudo cp -n -p "$(readlink -f "$(which lncli)")" "$(readlink -f "$(which lncli)")-stock-0.21.8"
```

```
sudo install -m 0755 "$(find ~/lnd-terminus-3 -type f -name lnd)" "$(readlink -f "$(which lnd)")"
```

```
sudo install -m 0755 "$(find ~/lnd-terminus-3 -type f -name lncli)" "$(readlink -f "$(which lncli)")"
```

7. Three lines in `lnd.conf`. A copy first:

```
cp -p ~/.lnd/lnd.conf ~/.lnd/lnd.conf.bak-$(date +%F)
```

```
nano ~/.lnd/lnd.conf
```

Put each line under its own heading (add the heading if the file does not have it):

```
[Application Options]
maxpendingchannels=10

[protocol]
protocol.option-scid-alias=true
protocol.zero-conf=true
```

`maxpendingchannels=10`: a wallet that moves its balance to you opens a channel to your node, and LND takes one such channel at a time from each wallet unless this number says more. See what you changed:

```
diff ~/.lnd/lnd.conf.bak-$(date +%F) ~/.lnd/lnd.conf
```

8. Start LND, unlock its wallet if yours asks for that, and after two minutes check. lnd's `version` is `0.21.8-beta`, its `commit` ends in `g20554ff` (its `commit_hash` is `20554ff617fdb510f67a1f8aba5994db5cc3fa88`), and both features are listed.

```
sudo systemctl start lnd
```

```
lncli version
```

```
lncli getinfo | grep -E "zero-conf|scid-alias|synced_to_chain|num_active"
```

To go back to stock LND: stop LND, `sudo install -m 0755` the two `-stock-0.21.8` files over the two programs, start LND.

## 2. Install the adapter

In a folder in your home, at a release tag, checked.

```
git clone https://github.com/dav1dpgit/lijox-lnd-adapter ~/lijox-adapter
```

```
git -C ~/lijox-adapter fetch --tags
```

```
git -C ~/lijox-adapter checkout v0.163.0
```

```
git -C ~/lijox-adapter rev-parse --short HEAD
```

It prints the id of the commit the tag names. GitHub's list of tags for the repository shows the same id beside `v0.163.0`.

```
cd ~/lijox-adapter && sha256sum lij-adapter.js uptime-watch.js
```

Open `~/lijox-adapter/RELEASES.md`, find the row `0.163.0`, and compare both hashes: they are the two files that row names. A file a row does not name keeps the hash of the last row that named it; check any other file against that row the same way. One mismatch: stop and ask.

```
cd ~/lijox-adapter && npm ci
```

## 3. The settings and the key

```
cp -n ~/lijox-adapter/config.env.example ~/lijox-adapter/.env
```

```
chmod 600 ~/lijox-adapter/.env
```

(`cp -n` never writes over a `.env` that is already there. A warning about `-n` on a newer system changes nothing.)

Two values to have at hand:

```
openssl rand -hex 32
```

```
lncli getinfo
```

```
nano ~/lijox-adapter/.env
```

Fill the six lines at the top (each has a note after a `#`; put your value in front of the note, or in its place):

| line | what it is |
|---|---|
| `ADAPTER_SECRET` | the output of `openssl rand -hex 32`. The route token: the registry hands it to every wallet, so treat it as public. It protects nothing secret; the Console is the only way to manage the box. |
| `NODE_PUBKEY` | `identity_pubkey` in `lncli getinfo`. |
| `NODE_HOST` | how peers reach your node: `<onion>:9735` (Tor, §5) or `<the rented server's address>:9735` (relay, §6). It is the part after `@` in `uris`. |
| `PUBLIC_HTTPS_URL` | `https://lsp.yourdomain.tld` — the public name for the wallet API (§4). |
| `PUBLIC_WSS_URL` | `wss://lsp-ws.yourdomain.tld` — the public name for the wallets' Lightning link (§4). |
| `WS_ALLOWED_ORIGINS` | `https://lightninginajar.xyz` (add your own if you host the wallet). |

Leave the example's own `#LIJ_ADAPTER_MACAROON_HEX=` line as it is. Then add two lines at the end of the file: the channel type LiJ wallets take, and an empty line for the key.

```
printf '\nLSPS2_COMMITMENT_TYPE=STATIC_REMOTE_KEY\nLIJ_ADAPTER_MACAROON_HEX=\n' >> ~/lijox-adapter/.env
```

Everything else has a working default. The ones a provider changes first: `NODE_NAME` (the name wallets see), `FEE_PPM` (advertised routing fee), `CHANNEL_SIZE_SATS` / `MIN_CHANNEL_SATS` / `MAX_CHANNEL_SATS` (channel sizes), `CHANNEL_OPEN_FEE_MIN_SATS` / `CHANNEL_OPEN_FEE_PPM` (what an open costs the wallet). Leave `CHAIN_BRIDGE_ENABLED=true`: wallets use your node as one of their chain-data sources. The registry comes in §8, once your public names answer.

**The key.** The adapter never sees your admin macaroon. It runs on a key of its own with only the rights it uses: the 42 in `bake-permissions-nodelegate.json` (`MACAROON.md` lists each one and why; `bake-permissions.json` adds five for a provider that also offers delegated spends and wants the Console's PL and on-chain panes). The helper asks LND for the key, tries it on one read, keeps a copy of the `.env` beside it, and writes the empty last line. It prints counts, never the key. It must end with `DONE`.

```
python3 ~/lijox-adapter/ops/rebake.py ~/lijox-adapter/bake-permissions-nodelegate.json ~/lijox-adapter/.env
```

## 4. The way in (a Cloudflare tunnel)

Two public names, one for each port: the API name to port `7000`, the WebSocket name to port `7001`.

1. Cloudflare dashboard → *Add a site* → your domain; change the nameservers at your registrar to the two Cloudflare gives you (minutes to hours).
2. *Zero Trust* → *Networks* → *Tunnels* → *Create a tunnel* → name it `lijox` → pick *Debian/Ubuntu* and run the two commands it shows on the LND host (they install `cloudflared` and its systemd service with the tunnel's token; they are the page's, not this guide's).
3. In the tunnel's *Public Hostnames* add two entries:
   - `lsp.yourdomain.tld` → `http://localhost:7000`
   - `lsp-ws.yourdomain.tld` → `http://localhost:7001`. Nothing under *Additional settings* needs changing; WebSockets are on by default.

What it costs: Cloudflare's servers end the encryption there. They can read what a wallet asks the API, not the Lightning traffic itself (peers talk to LND directly, §5 and §6, and the wallets' link carries Noise-encrypted Lightning transport). Your registry record says `cloudflare`, wallets show it, and a wallet user may set "Reach my provider" to "never through Cloudflare".

**Direct — the first choice once you are running.** The encryption ends on your own box, so nobody in between can read the traffic, and wallets show your provider as "direct". The kit is in `ops/relay/` (its README is the long form): a small rented server passes the connection on unopened, and Caddy on your node holds the certificates. `docs/operator-docker-runbook.md` §7 walks it command by command; where it names `/opt/lijox/ops/docker/.env` use `~/lijox-adapter/.env`, where it names `/opt/lijox/ops/relay` use `~/lijox-adapter/ops/relay`, and where it restarts the container use `sudo systemctl restart lijox-adapter`. You can register both ways in.

## 5. Lightning inbound over Tor (the default)

In `lnd.conf`, each line under its heading (a copy first, as in §1 step 7):

```
[Application Options]
listen=0.0.0.0:9735

[tor]
tor.active=true
tor.v3=true
tor.streamisolation=true
```

with `tor` installed and its control port on (`ControlPort 9051`, `CookieAuthentication 1` in `torrc`). Restart LND; `lncli getinfo` shows a `…onion:9735` address in `uris`. That is `NODE_HOST`. Peers and other providers can open channels to it; wallets never need it (they reach you through the WebSocket name).

## 6. Optional: clearnet inbound through a rented server (the relay)

Tor alone is enough to operate. Clearnet helps in one place: other nodes deciding whether to open channels *to* you, and your peers connecting without Tor's delay. The relay is not adapter code: two WireGuard settings files and two firewall lines. The adapter only states the address that results. Do this if you want it; skip it if you don't.

**a. Rent the server.** Any provider with a fixed IPv4 and Ubuntu 24.04, the smallest size (about €4 a month). Paste your SSH public key when you create it (`cat ~/.ssh/id_ed25519.pub` on the LND host; `ssh-keygen -t ed25519` if you have none). Note the address.

**b–c. The tunnel.** Use the kit in `ops/relay/`: `vps-setup.sh` runs once on the rented server and prints its public key; `wg0-node.conf` is the home node's file. The kit's README has the steps. Everything in it is an example value; nothing in it is specific to any operator.

**d. LND states the relay's address.** In `lnd.conf` add `externalip=<the rented server's address>:9735` under `[Application Options]` (keep the Tor lines — both addresses are stated). Restart LND. From anywhere: `nc -vz <the rented server's address> 9735` connects. Set `NODE_HOST=<the rented server's address>:9735` in `.env` if you want the registry record to show clearnet first.

What the rented server can see: that a Lightning node is behind it, and the encrypted stream — no keys, no channel data, no plain text. What it costs if it dies: inbound clearnet connections until you replace it; existing channels are not affected (peers reconnect over Tor or when the relay returns).

## 7. Run it

1. **First start, by hand.** The doctor checks your certificate, the key, the data folder, LND's REST and gRPC, and that `NODE_PUBKEY` is the node LND reports. It says in plain sentences what is wrong; fix and start again until it prints `[Doctor] all checks passed.` Then stop it with Ctrl-C.

```
cd ~/lijox-adapter && node lij-adapter.js
```

2. **The service.** It runs as you, from your home folder, and keeps trying every 10 seconds until LND answers.

```
printf '%s\n' '[Unit]' 'Description=LIJOX Adapter' 'After=network-online.target lnd.service' '' '[Service]' "User=$USER" "WorkingDirectory=$HOME/lijox-adapter" "ExecStart=/bin/bash -lc 'exec node $HOME/lijox-adapter/lij-adapter.js'" 'Restart=always' 'RestartSec=10' '' '[Install]' 'WantedBy=multi-user.target' | sudo tee /etc/systemd/system/lijox-adapter.service
```

```
sudo systemctl daemon-reload
```

```
sudo systemctl enable --now lijox-adapter
```

```
sudo journalctl -u lijox-adapter -n 150 --no-pager
```

What a good start prints, among other lines: `[Doctor] all checks passed.`, the banner `LIJOX Adapter v0.163.0`, `[Startup] LND connected: <alias> …`, `[Startup] HtlcInterceptor: subscribed`, `[Registry] no registry configured — running registry-free` (until §8), `[Startup] HTTP API listening on port 7000`.

The repository's `lijox-adapter.service` and the README's step 6 are another layout: a user of its own, the code under `/opt`, the settings under `/etc`, and a locked-down unit with a watchdog. With it, the lease and recover-close (a wallet back with only its 12 words asks you to close its channels) need `lncli` to work for that user, and that user must be able to read LND's `tls.cert`. In the home-folder layout above, both work as they stand.

3. **From outside your network**, the API name answers:

```
curl -s https://lsp.yourdomain.tld/health
```

4. **What the adapter tells wallets**: `STATIC_REMOTE_KEY` and `true`.

```
curl -s -H "x-adapter-secret: $(grep -m1 -oP '^ADAPTER_SECRET=\K\S+' ~/lijox-adapter/.env)" http://127.0.0.1:7000/lsps2/get_info | grep -oE '"(channel_type|words_recoverable)":[^,}]*'
```

## 8. Join the registry, and see yourself listed

The registry is the list every LiJ wallet reads. The LIJOX registry has two addresses; the adapter registers at both and the first is the one it reads. Any other LIJOX registry works the same way, and with no line the adapter runs registry-free. A copy first, the two lines added at the end, the change shown, then a restart:

```
cp -p ~/lijox-adapter/.env ~/lijox-adapter/.env.bak-$(date +%F)
```

```
printf '\nNODE_NAME=<the name wallets will see>\nLIJOX_REGISTRIES=https://registry.lightninginajar.xyz,https://lij-worker.dp-a95.workers.dev\n' >> ~/lijox-adapter/.env
```

```
diff ~/lijox-adapter/.env.bak-$(date +%F) ~/lijox-adapter/.env
```

```
sudo systemctl restart lijox-adapter
```

```
sudo journalctl -u lijox-adapter -n 150 --no-pager
```

The journal says `[Registry] Registering with …`, `[Registry] route 1 cloudflare: https://lsp.yourdomain.tld — HTTP 200 through Cloudflare (cf-ray)` (the adapter checked its own public name) and `[Registry] Registered at …: { ok: true … }` for each address.

```
curl -s https://lij-worker.dp-a95.workers.dev/lsps | python3 -m json.tool | grep -A12 "<the name wallets will see>"
```

Your record shows `endpoint`, `wss_url`, your fees and limits, your terms and each way in with its reach. It is signed by your node key; the registry refuses an unsigned or altered one. The adapter registers at each start and every 6 hours, so a changed setting reaches the record at the next restart. The registry marks a record stale after 24 hours without one.

Then the real test: in a LiJ wallet, *Connections → Switch LSP* → pick your name → receive a small payment. The channel is opened from your node; the journal says `[LSPS2] opening …-sat channel to …`.

## 9. Operating it

**Updating the adapter, to 0.163.0.** Your `.env` and the data files beside the code are not touched: git does not track them. Read the rows of `RELEASES.md` between your version and the new one first — they are the changelog.

```
cp -p ~/lijox-adapter/.env ~/lijox-adapter/.env.bak-$(date +%F)
```

```
git -C ~/lijox-adapter fetch --tags
```

```
git -C ~/lijox-adapter checkout v0.163.0
```

```
git -C ~/lijox-adapter rev-parse --short HEAD
```

```
cd ~/lijox-adapter && sha256sum lij-adapter.js uptime-watch.js
```

Compare with the row `0.163.0` in `~/lijox-adapter/RELEASES.md`. If you skip releases, do the same for the files each row between names: a file a row does not name keeps the hash of the last row that named it. One mismatch: stop.

```
sudo systemctl restart lijox-adapter
```

```
sudo journalctl -u lijox-adapter -n 150 --no-pager
```

The journal says `[Doctor] all checks passed.` and the banner reads `LIJOX Adapter v0.163.0`. Never run from `main`. A key baked at 0.147.1 or later (42 rights) is today's key: no release up to 0.163.0 adds a right. An older key: run the helper of §3 again, then restart. A later release: the same commands with its tag and the files its row names.

**Updating LND.** Stay on LND 0.21.8 (§1). A newer build of LND (Terminus) for 0.21.8: §1 again from step 2 with the new file's name and hash, and a new name for the copies in step 6.

**What is on or off by itself (since 0.155.0).** Nothing to do unless you want one changed. Each is a line you add at the end of `~/lijox-adapter/.env`, then `sudo systemctl restart lijox-adapter`. The README has a paragraph on each.

1. **Merge a wallet's channels into one (0.159.0).** ON. A wallet with two or more channels with you can make them into one. The wallet pays you out of the channels that will close. You pay the same amount, less the fee, back to it on the same payment hash, through the one channel that stays. The wallet then closes the others. You collect only once the wallet has taken your payment: neither side can end with both. Off: `MERGE_ENABLED=false`.
2. **A merge may open a new channel.** ON. When none of the wallet's channels has the room, you open one new channel for the merge. Off: `MERGE_NEW_CHANNEL=false`.
3. **Merge fee.** Zero unless you set `MERGE_FEE_SATS`. The wallet also pays the mining fee of each close of a channel you opened and, for a new channel, your listed opening fee.
4. **Pay a recipient whole for a wallet (0.157.0).** OFF. Some recipients take a Lightning payment only in one piece. When a wallet's payment would have to go in shards, you pay the recipient in one piece, and the wallet pays you the amount plus the route's fee and your own routing fee, on the same payment hash. You can collect only by paying the recipient. On: `WHOLE_ENABLED=true`.
5. **Providers check each other (0.163.0).** ON once you are in the registry. Every 10 minutes your box asks every other provider on the registry's list two things: does its web address answer, and does its Lightning address take a connection. It keeps a count per provider per day for 30 days and publishes the counts, signed with your node's key, at `/v1/uptime-report` on your API name. A wallet shows the sum of what the providers saw as each provider's uptime. Your own word about yourself is never used. Off: `UPTIME_WATCH=0` — you then measure nobody; the others still measure you.
6. **Your terms are on your registry record (0.161.0)**, read from the settings that are enforced: the fee to open a channel, the smallest channel, the days of silence before a channel is closed. Nothing to set.
7. **The lease** is off unless you turn it on (`LEASE_ENABLE=true`, after the lease section in `README.md`): a silent wallet's channel is closed after `LEASE_DAYS`, 180 unless you set it (it was 60 before 0.154.0), and its balance is paid to the wallet's own address.
8. **Wallets paid by a BOLT 12 offer while closed (0.150.0).** OFF. It needs a second small program beside the adapter, the offers helper (the repository `lijox-lnd-offers`, its `docs/setup.md`), and `OFFERS_ON=1`.

Off stops new ones only: a merge or a whole payment under way runs to its end.

**NWC, zaps answered at once (0.155.0).** Only if you turned NWC on (`NWC_ENABLED=true`). The adapter then offers to answer a wallet's zap requests "paid" at once for the wallet users who choose it, and for that holds their NWC keys in its memory only — it never pays. It offers this only when its unit carries three lines that keep its memory off the disk. Without them nothing else changes: the journal says `[NWC] answers at once: off (<which check>)`. `NWC_INSTANT=false` in `.env` turns it off. LND's own log should not be set to `trace` on a box that offers it. To add the three lines (a new file beside the unit; the unit itself is not changed):

```
sudo mkdir -p /etc/systemd/system/lijox-adapter.service.d
```

```
printf '%s\n' '[Service]' 'LimitCORE=0' 'MemorySwapMax=0' 'CoredumpFilter=0' | sudo tee /etc/systemd/system/lijox-adapter.service.d/nwc-memory.conf
```

```
sudo systemctl daemon-reload
```

```
sudo systemctl restart lijox-adapter
```

```
sudo journalctl -u lijox-adapter -n 150 --no-pager
```

The journal then says `[NWC] answers at once: on`. The README's section "NWC — the provider answers a zap at once" has the whole of it.

**Backups.** LND's `channel.backup` is what saves your channel funds if the box dies. Copy it off the box on every change (LND writes the file again each time; `inotifywait` or a timer plus `scp`/`rclone` is enough). The registry also offers an off-site slot for it — `PUT /lsp-backup`, `lijox-scb:v1`; the file is encrypted by LND under your seed and the request is signed by your node key. A script for that slot is not in this repository yet. `~/lijox-adapter/.env` and the data files beside the code (registry names, kits, the lease's state, the PL) are worth a nightly copy too.

**What wallets learn about you**: everything in your registry record, what the other providers measured of your uptime, and your node's view of the chain when they use your bridge. **What you learn about wallets**: their node public keys, their channel balances, the hashes you hold for them — never a preimage before the wallet releases it, never a wallet's private key.

**Fees and terms are yours**: `FEE_PPM`, the open-fee settings and the channel sizes. LIJOX has no membership; wallets choose by fees and behaviour.

**Stay online.** While this box is off, its wallets cannot pay or be paid, and after 24 hours the LIJOX registry marks it stale.

## 10. Optional: your own block-filter server (and the silent-payment index)

A LiJ wallet finds its on-chain coins by reading block filters (BIP-158) from a block-filter server and matching them on the phone: the server sees which blocks a wallet downloads, never its addresses or keys. A wallet reads its own provider's server when the provider offers one (adapter 0.87+, wallet engine v296+) and the project's server otherwise. Running your own puts that load and that view on your box instead of someone else's. Adding the tweak index lets your wallets receive silent payments (`sp1…` addresses): the index holds one public number per eligible transaction, the wallet does the matching on the phone, and the box learns nothing about who was paid.

You need: `bitcoind` 24 or newer on the same host with `blockfilterindex=1` in `bitcoin.conf` (on first start it builds the filter index — hours on a full chain), Python 3.10+, and for the tweak index `pip install coincurve` (the indexer falls back to plain Python without it — correct, about 100 times slower).

**a. Get the two programs** — from the wallet repository, at a release tag (the newest `page-v…-engine-v…` tag; `page-v1308-engine-v422` below is the newest on 2026-12-31):

```
sudo mkdir -p /opt/lij-filters /var/lib/lij-sp-index && sudo chown $USER /opt/lij-filters /var/lib/lij-sp-index
cd /opt/lij-filters
curl -fsSLO https://raw.githubusercontent.com/dav1dpgit/lightninginajar/page-v1308-engine-v422/ops/lij-tier2-filters.py
curl -fsSLO https://raw.githubusercontent.com/dav1dpgit/lightninginajar/page-v1308-engine-v422/ops/lij-sp-index.py
```

Both are standard-library Python (plus coincurve for the indexer), read `bitcoind` over RPC with its cookie, take no per-user query and log no request.

**b. Run them under systemd.** The filter server (`lij-filters.service`):

```
[Unit]
Description=LiJ block-filter server
After=bitcoind.service

[Service]
User=YOUR_USER
Environment=BITCOIND_COOKIE_FILE=/home/YOUR_USER/.bitcoin/.cookie
Environment=LISTEN_ADDR=127.0.0.1:7002
Environment=SP_DB=/var/lib/lij-sp-index/sp.sqlite
ExecStart=/usr/bin/python3 /opt/lij-filters/lij-tier2-filters.py
Restart=always

[Install]
WantedBy=multi-user.target
```

The tweak index (`lij-sp-index.service`) — `SP_START_HEIGHT` is the first block it indexes; a recent block is enough to start (wallets scan from the later of the index's start and their own birthday), and a lower value later widens the index downward:

```
[Unit]
Description=LiJ silent-payment tweak index
After=bitcoind.service

[Service]
User=YOUR_USER
Environment=BITCOIND_COOKIE_FILE=/home/YOUR_USER/.bitcoin/.cookie
Environment=SP_DB=/var/lib/lij-sp-index/sp.sqlite
Environment=SP_START_HEIGHT=960000
ExecStart=/usr/bin/python3 /opt/lij-filters/lij-sp-index.py
Restart=always

[Install]
WantedBy=multi-user.target
```

```
sudo cp lij-filters.service lij-sp-index.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now lij-filters lij-sp-index
curl -s http://127.0.0.1:7002/tip
curl -s http://127.0.0.1:7002/sp/info
```

`/sp/info` answers 404 until the index has its first block, then `{"format":"spcommit-v1",…}`. Without the indexer the filter server still serves filters and blocks; your wallets then read silent payments from the default server.

**c. The public name.** In the tunnel's *Public Hostnames* (§4) add `filters.yourdomain.tld` → `http://localhost:7002`. From anywhere: `curl -s https://filters.yourdomain.tld/tip` must answer. The server answers browsers from `https://lightninginajar.xyz` (`CORS_ORIGIN`); set it to your own origin if you host the wallet yourself.

**d. Offer it.** Add the line `LIJOX_FILTER_URL=https://filters.yourdomain.tld` at the end of `~/lijox-adapter/.env`, then `sudo systemctl restart lijox-adapter`. The journal shows `[Registry] filter server https://filters.yourdomain.tld: answers at block …; serves the silent-payment index`, and your registry record (§8) gains `filter_url` and `filter_sp`. The adapter checks the server at every registration (every `LIJOX_REGISTER_EVERY_HOURS`) and leaves it out of any registration it does not answer — wallets are never pointed at a dead server. Wallets on your node use it from their next sync; their health pane names the server they read.

What the server learns: which blocks a wallet downloads and when (from that, roughly when it has on-chain activity), and its address as Cloudflare passes it on — never an address, a balance or a key.

## Where the adapter does what the standard asks of a provider

Closing a wallet's channels when it comes back with only its 12 words (`/lsps/registry/recover-close`, one channel or all), the Lightning address at your host (`/.well-known/lnurlp/<name>`), the Black start kit a wallet keeps with you (encrypted; you cannot read it), wake notifications, the lease, the watchtower between providers (`docs/tower-between-providers.md`). Each has its section in `README.md`. The block-filter server and the silent-payment index are optional (§10). What the standard asks is in the LIJOX repository's docs (start with `docs/lijox-provider-definition.md`).

Security reports: dp@modulo.network.
