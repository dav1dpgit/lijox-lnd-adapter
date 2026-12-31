# LIJOX Adapter on Umbrel

Makes your Umbrel's LND a LIJOX Lightning service provider: wallets that speak the LIJOX standard (LiJ and others)
open channels with it, receive while offline, and keep their Black start kits with it.

Guide of 2026-12-31 · LIJOX Adapter 0.163.0 · LND (Terminus) 0.21.8, third build

**Status: fourth release, 2026-12-31.** New in it: the adapter's install and update as commands in full, for
0.163.0; what is on or off by itself since 0.155.0; the three service lines for NWC as commands; what to do when
the Lightning app updates itself; LND 0.22.

- **Run:** a Raspberry Pi Umbrel. It took LND (Terminus) 0.21.6 on 2026-11-11 and the 0.21.8 image on 2026-11-12
  (its third build on 2026-12-12), and has served LiJ wallets on it since, with the adapter's releases since then,
  0.163.0 today: wallets receive into new channels there (private, static remote key, zero-conf) and pay out over
  them.
- **Not yet run:** an Umbrel Home or another PC (the image is built for both machine types). The swap starting from
  the Lightning app's own LND 0.21.8 (ours started from 0.21.6). A first adapter install by exactly these steps (ours
  was installed earlier and updated in place). The direct way in on an Umbrel — our Pi's way in is a Cloudflare tunnel.
  The three service lines for NWC on an Umbrel (not run there; they run on the author's other node).

## Before you start

1. **LND (Terminus)**, not the Lightning app's stock LND. It is LND 0.21.8 with three small patches. The first opens
   the channels LIJOX wallets ask for (zero-conf, no anchors): [the patch, 62 lines](https://github.com/dav1dpgit/lnd/commit/cf8f0d2cbdf380e038f180aa9adb5c4377f95f83).
   The other two are named under "Updates". It keeps your data and your channels. Your Lightning app must be on LND
   0.21.8 first — the App Store's version on 2026-12-31 (Lightning Node 0.21.8-beta-patch.1). It is the same LND
   version as the app's own, and going back is one file copy.
   **LND (Terminus) exists for LND 0.21.8 only.** LND 0.22 no longer opens this channel type, and the patches do not
   apply to it. When the App Store offers a Lightning app with a higher LND, do not take it: LND's data does not go
   back to a lower version, and a node on LND 0.22 cannot serve LiJ wallets today.
2. **Bitcoin on-chain in LND's wallet**, plus public channels with room to send out. The adapter opens a wallet's
   channel from that on-chain balance, and opens none while the confirmed balance is under 2,000,000 sats (yours to
   change: `JIT_MIN_ONCHAIN_RESERVE_SATS`).
3. **A way in.** LiJ is a web wallet, so the adapter needs a public `https://` and `wss://` address: two names on a
   domain of yours. Direct is the first choice; Cloudflare is another option — see "The way in".
4. **Node.js 20 or newer and git**, found the way the service will find them. Both must answer:
```
bash -lc 'node --version'
```
```
git --version
```

## Install LND (Terminus)

1. Check the Lightning app is on `lightninglabs/lnd:v0.21.8-beta`.
```
grep -n "image:.*lnd" ~/umbrel/app-data/lightning/docker-compose.yml
```
   A lower version: update the Lightning app in the App Store first. A higher version: stop here — LND (Terminus) for
   that version has to be published first; tell the publisher.
2. Pull the image.
```
sudo docker pull ghcr.io/dav1dpgit/lnd-terminus:v0.21.8-beta-3@sha256:eb4872adff94b2078347cea6bd73a7df9dc278ec318c6a3b25ba60e1ba558208
```
3. Stop the Lightning app.
```
umbreld client apps.stop.mutate --appId lightning
```
4. Back up its file.
```
sudo cp -p ~/umbrel/app-data/lightning/docker-compose.yml ~/umbrel/app-data/lightning/docker-compose.yml.bak-stock
```
5. Change the LND line.
```
sudo sed -i 's|lightninglabs/lnd:v0.21.8-beta@sha256:[0-9a-f]*|ghcr.io/dav1dpgit/lnd-terminus:v0.21.8-beta-3@sha256:eb4872adff94b2078347cea6bd73a7df9dc278ec318c6a3b25ba60e1ba558208|' ~/umbrel/app-data/lightning/docker-compose.yml
```
6. Check: exactly one line differs — the old one names `lightninglabs/lnd`, the new one `lnd-terminus`. No line
   printed means nothing was changed: go back to step 1.
```
diff ~/umbrel/app-data/lightning/docker-compose.yml.bak-stock ~/umbrel/app-data/lightning/docker-compose.yml
```
7. Turn on zero-conf and scid-alias (the app copies this file into LND's settings).
```
printf 'protocol.option-scid-alias=true\nprotocol.zero-conf=true\n' | sudo tee -a ~/umbrel/app-data/lightning/data/lnd/lnd.conf
```
8. Start the app, twice.
```
umbreld client apps.restart.mutate --appId lightning
```
```
umbreld client apps.restart.mutate --appId lightning
```
9. After two minutes, check. lnd's `version` is `0.21.8-beta` and its `commit_hash` is `20554ff617fdb510f67a1f8aba5994db5cc3fa88`, and both features are listed.
```
sudo docker exec lightning_lnd_1 lncli version
```
```
sudo docker exec lightning_lnd_1 lncli getinfo | grep -E "zero-conf|scid-alias|synced_to_chain|num_active"
```

To go back to stock LND: copy `docker-compose.yml.bak-stock` over `docker-compose.yml` and restart the app.

## Install the adapter

The repository's [README](../README.md) has the general install. On an Umbrel, do it in this order. `lncli` here is
`sudo docker exec lightning_lnd_1 lncli`.

1. **The code** — README step 1, in a folder in your home, not `/opt`:
```
git clone https://github.com/dav1dpgit/lijox-lnd-adapter ~/lij-adapter
```
```
git -C ~/lij-adapter fetch --tags
```
```
git -C ~/lij-adapter checkout v0.163.0
```
```
git -C ~/lij-adapter rev-parse --short HEAD
```
   It prints the id of the commit the tag names. GitHub's list of tags for the repository shows the same id beside
   `v0.163.0`.
```
cd ~/lij-adapter && sha256sum lij-adapter.js uptime-watch.js
```
   Open `~/lij-adapter/RELEASES.md`, find the row `0.163.0`, and compare both hashes: they are the two files that
   row names. A file a row does not name keeps the hash of the last row that named it. One mismatch: stop and ask.
```
cd ~/lij-adapter && npm ci
```
2. **The settings** — README step 3: copy `config.env.example` to `.env`, mode 600, and fill the six required values.
```
cp -n ~/lij-adapter/config.env.example ~/lij-adapter/.env
```
```
chmod 600 ~/lij-adapter/.env
```
```
nano ~/lij-adapter/.env
```
   (`cp -n` never writes over a `.env` that is already there. A warning about `-n` on a newer system changes nothing.)
   `NODE_HOST` is the part after `@` in the `uris` of `lncli getinfo`; `WS_ALLOWED_ORIGINS` is
   `https://lightninginajar.xyz`. Leave the example's own `#LIJ_ADAPTER_MACAROON_HEX=` line as it is. Then add these
   lines at the end of `.env` — they differ from the example on an Umbrel:
```
LND_ENDPOINT=https://127.0.0.1:8080
LND_GRPC_ENDPOINT=127.0.0.1:10009
LND_TLS_CERT_PATH=/home/umbrel/umbrel/app-data/lightning/data/lnd/tls.cert
LSPS2_COMMITMENT_TYPE=STATIC_REMOTE_KEY
LEASE_LNCLI=docker exec lightning_lnd_1 lncli
LIJ_ADAPTER_MACAROON_HEX=
```
3. **The key** — in place of README step 2. The helper asks LND for a key with only the rights the adapter needs
   ([MACAROON.md](../MACAROON.md) lists them and why), tries it, and writes it into the empty last line above. It
   prints counts, never the key. It must end with `DONE`.
```
python3 ~/lij-adapter/ops/rebake.py ~/lij-adapter/bake-permissions-nodelegate.json ~/lij-adapter/.env "docker exec lightning_lnd_1 lncli"
```
4. **First start** — README step 4: run it by hand until it prints `[Doctor] all checks passed.`, then stop it with
   Ctrl-C.
```
cd ~/lij-adapter && node lij-adapter.js
```
5. **The way in** — the next section.
6. **The service.** Not the README's step 6: that one is for an install under `/opt`. This one runs in your home
   folder and keeps trying every 10 seconds until LND answers — on our Pi that takes about 8 minutes after a power cut.
```
printf '%s\n' '[Unit]' 'Description=LIJOX Adapter' 'After=network-online.target docker.service' '' '[Service]' 'User=umbrel' 'WorkingDirectory=/home/umbrel/lij-adapter' "ExecStart=/bin/bash -lc 'exec node /home/umbrel/lij-adapter/lij-adapter.js'" 'Restart=always' 'RestartSec=10' '' '[Install]' 'WantedBy=multi-user.target' | sudo tee /etc/systemd/system/lijox-adapter.service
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

## The way in

Two public names, one for each port: the API name to port `7000`, the WebSocket name to port `7001`. They are your
`PUBLIC_HTTPS_URL` (`https://…`) and `PUBLIC_WSS_URL` (`wss://…`) in `.env`. A proxy or tunnel installed from the
App Store runs in a container, where `localhost` is the container and not your Umbrel: point it at the Umbrel's LAN
address (the one you use for ssh), written `<LAN address>` below.

**Direct — the first choice.** The encryption ends on your own Umbrel, so nobody in between can read the traffic,
and wallets show your provider as "direct". Add this line to `.env`:
```
PUBLIC_REACH=direct
```
The connection reaches your Umbrel one of two ways:

- **Your router forwards it.** Your home's address is then visible to wallets. This does not work when your internet
  provider shares one address among customers.
- **A small rented server passes it on unopened.** Your home's address stays out of it. The kit is in
  [ops/relay](../ops/relay/README.md); it was written for a plain Linux box with Caddy and has not been run on an
  Umbrel.

**Zoraxy — the program on the Umbrel that holds the certificates.** From the App Store, with your router forwarding.

1. Point the two names at your home's public address.
2. On your router, forward port 80 to the Umbrel's port 41080 and port 443 to its port 41443 (the ports the Umbrel's
   Zoraxy listens on).
3. In Zoraxy, two proxy rules: the API name to `<LAN address>:7000`, the WebSocket name to `<LAN address>:7001`, each
   with a certificate from Zoraxy's own Let's Encrypt.

**Cloudflare — another option.** A tunnel with two public hostnames, one to `http://<LAN address>:7000`, one to
`http://<LAN address>:7001`. No port is opened at home, and `PUBLIC_REACH` stays out of `.env`. Cloudflare's servers
end the encryption there: they can read what a wallet asks the API, not the Lightning traffic itself. Wallets show
your provider as "cloudflare" and may prefer or refuse it.

## After install

1. From outside your network, the API name answers:
```
curl -s https://<your API name>/health
```
2. Check what the adapter tells wallets: `STATIC_REMOTE_KEY` and `true`.
```
curl -s -H "x-adapter-secret: $(grep -m1 -oP '^ADAPTER_SECRET=\K\S+' ~/lij-adapter/.env)" http://127.0.0.1:7000/lsps2/get_info | grep -oE '"(channel_type|words_recoverable)":[^,}]*'
```
3. Join the registry — the list every LiJ wallet reads. Add these two lines to `.env` with your own name, then
   restart the adapter. It registers at each start and every 6 hours.
```
NODE_NAME=<the name wallets will see>
LIJOX_REGISTRIES=https://registry.lightninginajar.xyz,https://lij-worker.dp-a95.workers.dev
```
```
sudo systemctl restart lijox-adapter
```
```
curl -s https://lij-worker.dp-a95.workers.dev/lsps | python3 -m json.tool | grep -A12 "<the name wallets will see>"
```
4. Tell the publisher your node's name. A first receive from a LiJ wallet is tested together.
5. In the Lightning app's Advanced settings, set "max pending channels per peer" to 10. A wallet that moves its
   balance to you opens a channel to your node. LND takes one such channel at a time from each wallet unless this
   number says more.
6. Read "What is on or off by itself" below: merges and the providers' check are on from the first start.

## Updates

- **Do not update the Lightning app until LND (Terminus) for that version is published.** The app's update puts stock
  LND back — nothing is lost, and LiJ wallets stop taking new channels until you do steps 2–6 again with the new image.
- **An update of the Lightning app that keeps LND 0.21.8** may be taken. By the App Store's page (read 2026-12-31)
  its newest, 0.21.8-beta-patch.1 of 2026-12-10, still ships LND 0.21.8. After it, do "Install LND (Terminus)"
  again from step 1, with these two commands in place of steps 4 and 6, so the first backup is not written over (the
  newest backup is then the way back to stock LND):
```
sudo cp -p ~/umbrel/app-data/lightning/docker-compose.yml ~/umbrel/app-data/lightning/docker-compose.yml.bak-stock-$(date +%F)
```
```
diff ~/umbrel/app-data/lightning/docker-compose.yml.bak-stock-$(date +%F) ~/umbrel/app-data/lightning/docker-compose.yml
```
  Skip step 7 if this still prints the two lines:
```
grep -n "zero-conf\|scid-alias" ~/umbrel/app-data/lightning/data/lnd/lnd.conf
```
- **LND 0.22 or higher:** do not take it (see "Before you start", 1).
- **A newer build of LND (Terminus) for the same LND version.** This page names the newest: the third build of
  0.21.8. The second build hands the two async payments messages to the offers helper; the third forwards a payment
  held for a closed payee when it is let go while the paying wallet is closed (the README's "Paying — the hold" needs
  both). To move to it from an earlier build: pull the image (step 2), stop the app (step 3), copy
  `docker-compose.yml` to a backup named for the day, run the command below, check with `diff` that exactly one line
  differs, start the app once, and check `lncli version` (step 9). The LND version is the same, so LND's data does
  not change and the backup is the way back.
```
sudo sed -i 's|ghcr.io/dav1dpgit/lnd-terminus:v0.21.8-beta[-0-9]*@sha256:[0-9a-f]*|ghcr.io/dav1dpgit/lnd-terminus:v0.21.8-beta-3@sha256:eb4872adff94b2078347cea6bd73a7df9dc278ec318c6a3b25ba60e1ba558208|' ~/umbrel/app-data/lightning/docker-compose.yml
```
- **The adapter, to 0.163.0.** Your `.env` and the data files beside the code are not touched: git does not track
  them. Read the rows of `RELEASES.md` between your version and the new one first — they are the changelog.
```
cp -p ~/lij-adapter/.env ~/lij-adapter/.env.bak-$(date +%F)
```
```
git -C ~/lij-adapter fetch --tags
```
```
git -C ~/lij-adapter checkout v0.163.0
```
```
git -C ~/lij-adapter rev-parse --short HEAD
```
```
cd ~/lij-adapter && sha256sum lij-adapter.js uptime-watch.js
```
  Compare with the row `0.163.0` in `~/lij-adapter/RELEASES.md`. If you skip releases, do the same for the files each
  row between names: a file a row does not name keeps the hash of the last row that named it. One mismatch: stop.
```
sudo systemctl restart lijox-adapter
```
```
sudo journalctl -u lijox-adapter -n 150 --no-pager
```
  The journal says `[Doctor] all checks passed.` and the banner reads `LIJOX Adapter v0.163.0`. A key baked at 0.147.1
  or later (42 rights) is today's key: no release up to 0.163.0 adds a right. A later release: the same commands with its tag and the
  files its row names.
- **After an umbrelOS update,** check the adapter still runs: `systemctl status lijox-adapter`. The service file
  lives outside your home folder; if the update removed it, do step 6 of "Install the adapter" again. We have not yet
  been through an umbrelOS update with the adapter installed.
- Back up `~/lij-adapter` (`.env` and the data files beside the code) off the box.

## NWC, zaps answered at once (0.155.0)

Only if you turned NWC on (`NWC_ENABLED=true`). The adapter then offers to answer a wallet's zap requests "paid" at
once for the wallet users who choose it, and for that holds their NWC keys in its memory only — it never pays. It
offers this only when its unit carries three lines that keep its memory off the disk (`LimitCORE=0`,
`MemorySwapMax=0`, `CoredumpFilter=0`). Without them nothing else changes: the journal says
`[NWC] answers at once: off (<which check>)`. `NWC_INSTANT=false` in the adapter's `.env` turns it off.

To add the three lines (a new file beside the unit; the unit itself is not changed):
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
The journal then says `[NWC] answers at once: on`. On a Raspberry Pi that is short of memory, think first:
`MemorySwapMax=0` keeps all of the adapter's memory out of swap. To take the lines away again, delete that one file,
then `daemon-reload` and restart.

## What is on or off by itself (since 0.155.0)

Nothing to do unless you want one changed. Each is a line you add at the end of `~/lij-adapter/.env`, then
`sudo systemctl restart lijox-adapter`. The README has a paragraph on each.

1. **Merge a wallet's channels into one (0.159.0).** ON. A wallet with two or more channels with you can make them
   into one. The wallet pays you out of the channels that will close. You pay the same amount, less the fee, back to
   it on the same payment hash, through the one channel that stays. The wallet then closes the others. You collect
   only once the wallet has taken your payment: neither side can end with both. Off: `MERGE_ENABLED=false`.
2. **A merge may open a new channel.** ON. When none of the wallet's channels has the room, you open one new channel
   for the merge. Off: `MERGE_NEW_CHANNEL=false`.
3. **Merge fee.** Zero unless you set `MERGE_FEE_SATS`. The wallet also pays the mining fee of each close of a channel
   you opened and, for a new channel, your listed opening fee.
4. **Pay a recipient whole for a wallet (0.157.0).** OFF. Some recipients take a Lightning payment only in one piece.
   When a wallet's payment would have to go in shards, you pay the recipient in one piece, and the wallet pays you the
   amount plus the route's fee and your own routing fee, on the same payment hash. You can collect only by paying the
   recipient. On: `WHOLE_ENABLED=true`.
5. **Providers check each other (0.163.0).** ON once you are in the registry. Every 10 minutes your box asks every
   other provider on the registry's list two things: does its web address answer, and does its Lightning address take
   a connection. It keeps a count per provider per day for 30 days and publishes the counts, signed with your node's
   key, at `/v1/uptime-report` on your API name. A wallet shows the sum of what the providers saw as each provider's
   uptime. Your own word about yourself is never used. Off: `UPTIME_WATCH=0` — you then measure nobody; the others
   still measure you.
6. **Your terms are on your registry record (0.161.0)**, read from the settings that are enforced: the fee to open a
   channel, the smallest channel, the days of silence before a channel is closed. Nothing to set.
7. **The lease, if you turned it on, is 180 days** unless you set `LEASE_DAYS` (it was 60 before 0.154.0).
8. **Wallets paid by a BOLT 12 offer while closed (0.150.0).** OFF. It needs a second small program beside the
   adapter, the offers helper (the repository `lijox-lnd-offers`, its `docs/setup.md`), and `OFFERS_ON=1`. Not yet
   run on an Umbrel.

Off stops new ones only: a merge or a whole payment under way runs to its end.

## Stay online

While this box is off, its wallets cannot pay or be paid, and after 24 hours the LIJOX registry marks it stale.

Security reports: dp@modulo.network.
