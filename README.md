# hecate-app

A prototype of the hecate live-streaming app. The 2022 prototype ran on vue-cli 5 + Electron 13; in 2026-12 it was migrated to **Vite 8 + Electron 45 + Vue 3.5**. The transport layer moved from "relay through a web service" to **P2P (hyperswarm + hyperdht)**: media fragments are written by the main process straight onto the hyperswarm peer connections of the same topic, without any http/flv server in between. The payload format keeps the approach proven in practice — **MediaRecorder → WebM framing → MediaSource (MSE)**.

> 中文版本：[README.zh-CN.md](README.zh-CN.md)

## Requirements

- Node >= 22.12 (24.23 tested on the dev machine)
- npm (registry pointed at npmmirror)

## Install

```powershell
npm install
```

npm skips the Electron binary download; the `postinstall` hook in `scripts/install-electron.js` fetches it afterwards (npmmirror mirror by default). If that fails, run it manually:

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
node node_modules\electron\install.js
```

## Development

```powershell
npm run dev
```

This starts the Vite dev server (127.0.0.1:5173) first and then launches Electron; the main process loads the dev server through `VITE_DEV_SERVER_URL`.

## Build and run

```powershell
npm run build     # vite build -> dist/
npm run start     # electron . (production mode, loads dist/index.html)
npm run lint      # eslint (flat config)
```

## Packaging

```powershell
npm run dist      # electron-builder --win -> dist_electron/
npm run dist:dir  # unpacked directory only, handy for inspecting the packaged output
```

## Directory layout

```
index.html                 Vite renderer entry
vite.config.mjs            build config (alias @ -> src, base, target chrome156)
eslint.config.js           ESLint 10 flat config
src/main/                  main process (CommonJS): windows, IPC, P2P live streaming
src/main/p2p.js            P2P transport: topic rooms, length-prefixed framing, hyperswarm broadcast
src/main/p2p-hub.js        P2P hub: room management, WebM framing, subscriber forwarding, late-join backfill
src/main/webm.js           WebM framer: locate Cluster boundaries and keyframes, cut the init segment
src/preload/preload.js     preload (CommonJS, depends on electron only)
src/renderer/              Vue renderer
public/                    static assets (favicon)
scripts/                   dev-electron.js / install-electron.js
scripts/dht-node.js        self-hosted DHT bootstrap node (for peer discovery inside a LAN)
scripts/p2p-test.js        P2P send/receive verification CLI (pub/sub)
scripts/p2p-relay-test.js  deterministic relay-chain test (in-memory pipes wiring pub→mid→leaf, no network)
scripts/p2p-mesh-test.js    same-machine N-peer mesh test (topology / coverage / continuity / frame-layer fault injection, 9 hard assertions)
```

## Live pipeline (P2P)

```
Recorder MediaRecorder --IPC--> main process P2PHub --hyperswarm connection--> peers on the same topic
                                                                  |
                                                       viewer main process --IPC--> MediaSource (MSE)
```

- The room id `roomId` is hashed with `sha256` into a 32-byte topic; hyperswarm discovers peers on that topic and connects to them directly. With a secret, the topic is derived as `sha256(secret + '\0' + roomId)` — see [Room authentication](#room-authentication).
- Once the main process has a hyperswarm connection, it **writes media fragments straight into it** (`publishMedia` in `src/main/p2p.js`); there is no http/flv relay anywhere.
- Frames use a length prefix with a uniform 14-byte header: `1 byte type + 1 byte flags + 8 byte uint64BE packet sequence number + 4 byte uint32BE length + payload`. A hyperswarm connection is a byte stream, so one `data` event may coalesce several frames or split one frame in half; frames must be cut by length, and **each connection needs its own parser** (sharing one parser interleaves bytes from multiple connections and produces garbage).
- Multiple rooms in the same process **share a single HyperDHT instance** (giving every room its own DHT would make them contend for the same UDP port and fail with `EADDRINUSE`).
- The legacy WebSocket service is still kept as a fallback/comparison path: the renderer uses P2P by default, `HECATE_P2P=0` switches back to WS, and `HECATE_P2P_FORWARD_WS=1` mirrors P2P-received fragments into the WS room as well.

### Viewer-to-viewer relaying: packet sequence numbers + tree topology

The publisher is only the source; viewers may relay for each other, and whoever is closer to the publisher becomes the relay.

**Packet sequence numbers**: the publisher assigns every media fragment a **room-global increasing** sequence number, and the number is **preserved as-is** along the relay chain (never renumbered), so any two peers can compare sequence numbers:

- `seq == selfSeq + 1` → contiguous, hand it to the renderer (MediaSource only accepts contiguous bytes, otherwise no picture comes out);
- `seq > selfSeq + 1` → there is a gap; record it and send a `REQ` upstream;
- `seq <= selfSeq` → stale/duplicate, drop it (it must not pollute contiguity).

**Frame types**

| Type | Meaning |
| --- | --- |
| `0x01 FRAME_MEDIA` | Media packet. `seq` = packet sequence number; `flags` bit0 = `FILL` (backfill packet, does not advance contiguity), bit1 = `BOOTSTRAP` (init segment + keyframe tail fallback packet) |
| `0x02 FRAME_REQ` | Request for packets. `seq` = wanted starting sequence number, payload = `count(u32) \| wantInit(u8)` |
| `0x03 FRAME_STATE` | State exchange after a link is up. `seq` = highest sequence number received contiguously, payload = `peerId(8) \| parentId(8) \| role(1)` |

`parentId` holds **"the peerId of the parent I picked"**, so "the peer set its parentId to me" means the peer chose me as its upstream, i.e. I am the peer's downstream.

**Tree topology**: every peer has exactly one upstream (parent = the connected peer with the largest sequence number) and may have several downstreams. Data only flows from larger to smaller sequence numbers (`seq` strictly decreasing => a cycle is impossible). Upstream election priority: publisher > larger sequence number > earlier connection > smaller peerId (the last rule rules out mutually choosing each other).

**Backfill**: every node caches the packets it has received within a window (the most recent 200 packets and no more than 5 seconds by default) and answers a `REQ` from that cache; packets missing from the cache are requested further upstream. The publisher is the only role that can supply the "init segment + keyframe tail" (the `BOOTSTRAP` packet), and relays forward `wantInit` requests upstream.

**Connection count**: each room keeps at most **7** peer connections (when exceeded, the peer that is neither upstream nor downstream and has the smallest sequence number is evicted); while the number of **media relations (upstream + downstream) is below 4**, the room periodically calls `swarm.flush()` to keep looking for peers in the DHT.

**Late join**: when a peer connects, the publisher sends it a dedicated `BOOTSTRAP` (init segment + contiguous bytes starting from the most recent keyframe Cluster). The renderer receives a `P2P_RESET` along with the `BOOTSTRAP` and must rebuild the `MediaSource` before appending the new stream — concatenating two stream segments makes decoding fail.

### Room authentication

Topic derivation includes the secret:

```
room code = name#secret        (e.g. live#s3cr3t)
topic     = sha256(secret + '\0' + name)
```

The secret can also be supplied globally through the `HECATE_ROOM_SECRET` environment variable; the `#secret` suffix in the room code takes precedence. **Without a secret it falls back to `sha256(name)`** (for backwards compatibility), in which case anyone on the public DHT who knows the room name can join and a warning is written to the log. The frame contents themselves are not encrypted (they are plaintext for every peer on the link).

### DHT bootstrap nodes: public by default, self-hosted nodes are optional

**By default hyperdht's built-in public bootstrap nodes are used** (`node1/2/3.hyperdht.org:49737`, i.e. `88.99.3.86` / `142.93.90.113` / `138.68.147.8`). When `HECATE_DHT_BOOTSTRAP` is unset, `P2PHub` passes no `bootstrap` option to hyperdht, so hyperdht uses this built-in set itself, and the startup log prints `p2p dht ready bootstrap=public(hyperdht built-in: …)`.

Note: hyperdht's built-in list uses the `IP@host:port` form. dht-rpc (`node_modules/dht-rpc/index.js`) pings the suggested IP first and only falls back to resolving the hostname when that ping fails, so the public nodes keep working even if DNS for the hostnames is unavailable. The hostnames `bootstrap.hyperdht.io` / `bootstrap.hyperdht.co` do not exist at all (authoritative NXDOMAIN, confirmed via DoH) — the real hostnames are the `node1/2/3.hyperdht.org` ones above.

If you want to run a self-hosted bootstrap node inside your LAN (`scripts/dht-node.js`), set `HECATE_DHT_BOOTSTRAP=192.168.3.52:49737` explicitly (comma-separated for several).

### Two necessary conditions for direct LAN connections

1. **`firewalled=false` must be set explicitly.** dht-rpc's IO defaults to `firewalled=true` (`node_modules/dht-rpc/lib/io.js`: `firewalled = true`, `this.firewalled = firewalled !== false`); then `dht.remoteAddress()` is always null, the peer assumes you are behind a firewall and switches to hole punching, and since a self-hosted topology has no relay available the result is `connection timed out`. This project fixes the default to `false` (direct LAN connections) in `src/main/p2p.js` / `p2p-hub.js`.
2. **Every node must use a non-conflicting UDP port** (`HECATE_DHT_PORT`). `remoteAddress()` requires `nat.port === io.serverSocket.address().port`; when the port is taken by another process the address cannot be learned.

When you really are behind NAT (across the public internet) the opposite applies: declare `HECATE_DHT_FIREWALLED=1`. The node then uses the public DHT for hole punching/relaying; `remoteAddress()` may still be null, but peers can still connect (see the measurements below).

### Why `src/main/webm.js` exists

MediaRecorder's fragment boundaries do not fall on Cluster boundaries (in practice fragment 2 starts with `43 c3 82`, and fragment 4 even splits the Cluster ID `1f 43 b6 75` in half). A viewer that joins midway and first receives the init segment and then a fragment that starts in the middle of a Cluster leaves Chromium's WebM parser stuck in the "waiting for Cluster" state, which produces a decoding error (`video error code 3`).

So the main process re-frames on Cluster boundaries: when a new client attaches it backfills the "init segment + contiguous bytes starting from the most recent keyframe Cluster". Those bytes always start with a complete Cluster ID, so the parser can enter the Cluster state normally. The P2P path depends on the same backfill logic (`P2PHub` sends a dedicated init + tail to each new peer in the `peer` event).

## Main process environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `HECATE_P2P` | 1 | `0` disables P2P and keeps only the WebSocket path |
| `HECATE_DHT_BOOTSTRAP` | empty = **public nodes** | Overrides the DHT bootstrap nodes, e.g. `192.168.3.52:49737`, comma-separated for several; unset means hyperdht's built-in public nodes |
| `HECATE_DHT_PORT` | 0 (auto) | Local DHT UDP port; every node in the same LAN must use a different one |
| `HECATE_DHT_FIREWALLED` | 0 | `1` declares that this machine is behind a firewall (use 0 for direct LAN connections; use 1 behind real NAT to go through hole punching/relaying) |
| `HECATE_DHT_HOST` | empty | NIC address the DHT binds to |
| `HECATE_P2P_FORWARD_WS` | 0 | `1` forwards P2P-received fragments into the WS room as well |
| `HECATE_WS_PORT` | 7777 | WebSocket service port (fallback path) |
| `HECATE_WS_HOST` | 0.0.0.0 | WebSocket listen address |
| `HECATE_WS_ADVERTISE_HOST` | 127.0.0.1 | Address handed to the renderer (change it when pulling a WS stream across machines) |
| `HECATE_AUTO_QUIT_MS` | empty | Diagnostics: auto-exit after N milliseconds |
| `HECATE_DUMP_DIR` | empty | Diagnostics: write every media fragment to this directory for offline WebM structure analysis |
| `HECATE_LOG_FILE` | empty | Also write logs to this file (when launching the GUI app remotely with `open`, stdout is not available and only the file can be inspected afterwards) |
| `HECATE_CONFIG` | empty | Path to a JSON config file; by default `hecate.config.json` in the app root is read |
| `LOG_LEVEL` | debug | log4js log level |

### Config file (GUI launch scenarios)

On macOS, when the GUI app is launched through `open`/`launchctl`, environment variables exported in ssh do not reach the app (the launchd session does not inherit ssh's env), so a JSON config file in the same directory is supported: `<app dir>/hecate.config.json`, with keys identical to the environment variables above and string values:

```json
{
  "HECATE_DHT_BOOTSTRAP": "192.168.3.52:49737",
  "HECATE_DHT_PORT": "49739",
  "HECATE_JOIN_ROOM_ID": "cross-app6",
  "HECATE_LOG_FILE": "/Users/roc/Agents/hecate-app/sub6.log"
}
```

It is read at the top of `src/main/index.js` (it must happen before `require('./log')` so the log file is picked up), and already-set environment variables take precedence — the config file never overrides them.

### Automation hooks (scripted end-to-end runs)

| Variable | Description |
| --- | --- |
| `HECATE_ROOM_ID` | Start a broadcast room with this room id right away |
| `HECATE_JOIN_ROOM_ID` | Join this room right away (viewer side) |
| `HECATE_AUTO_BROADCAST` | `1` starts recording and broadcasting immediately |

Combined with Chromium's fake camera switches, this runs the pipeline unattended:

```powershell
$env:HECATE_DHT_BOOTSTRAP='192.168.3.52:49737'
$env:HECATE_DHT_PORT='49738'
$env:HECATE_ROOM_ID='demo'
$env:HECATE_AUTO_BROADCAST='1'
$env:HECATE_AUTO_QUIT_MS='30000'
node_modules\electron\dist\electron.exe . --use-fake-device-for-media-stream --use-fake-ui-for-media-stream
```

The viewer side uses the same set of variables with `HECATE_JOIN_ROOM_ID` and a different `HECATE_DHT_PORT` (the ports must not collide).

### Low-level connectivity verification (no GUI)

```powershell
# Start a DHT bootstrap node on one machine
node scripts\dht-node.js --host 192.168.3.52 --port 49737

# Subscriber
node scripts\p2p-test.js --role sub --room demo --bootstrap 192.168.3.52:49737 --dht-port 49739 --duration 30000 --out received.webm

# Publisher
node scripts\p2p-test.js --role pub --room demo --bootstrap 192.168.3.52:49737 --dht-port 49738 --dir dump --interval 300 --duration 30000
```

`p2p-test.js` prints DHT diagnostics (NAT address, remoteAddress, punch statistics) and validates the structure of the received bytes against the WebM format, plus a sha256 comparison.

**Omitting `--bootstrap` uses hyperdht's built-in public nodes**; behind real NAT add `--firewalled true`:

```powershell
# Public DHT subscriber (no --bootstrap)
node scripts\p2p-test.js --role sub --room demo --dht-port 49739 --firewalled true --duration 60000 --out received.webm
```

## Cross-machine verification results (2026-12-24)

Verified between two machines on the same LAN (Windows 192.168.3.52 broadcasting → mac13 192.168.3.9 receiving):

| Stage | Result |
| --- | --- |
| Byte-identical payload (Node peer) | Verified: 108 fragments / 1,132,083 B, sha256 identical on both sides |
| Remote decoding (ffmpeg) | Verified: vp9 640x320 + opus, 716 frames / 36.18 s |
| Remote playback **inside the app** (Chromium/MSE) | Verified: Electron 36 running this app on mac13 logged `client>> playback t=… err=0 size=640x320 transport=p2p`, and the playback position advanced with wall-clock time |
| Native dependencies in the packaged build | Verified: in the `electron-builder --win --dir` output, sodium-native is unpacked into `app.asar.unpacked`; after broadcasting from the packaged build the peer received 84 fragments / 889,310 B |

### Public DHT bootstrap (two machines inside the same NAT)

With `HECATE_DHT_BOOTSTRAP` unset on both sides (hyperdht's built-in public nodes used directly) and `HECATE_DHT_FIREWALLED=1` set (both behind NAT):

| Stage | Result |
| --- | --- |
| Public DHT reachable | Verified: `bootstrapped=true` on both sides, NAT address `111.197.252.228:<port>` |
| Cross-machine discovery and transfer (Node peer) | Verified: mac13 received **426 fragments / 4,415,058 B**, init 189 B, 2 Clusters, 2 keyframes, no parse warnings, sha256 `3a0c4897…` |
| Remote decoding (ffmpeg) | Verified: vp9 640x320 + opus 48 kHz, **2779 frames / 2 min 19 s** decodable |
| Remote playback **inside the app** (Chromium/MSE) | Verified: mac13 Electron 36 subscriber logged `client>> playback t=1.29 → 9.29 buffered` advancing in sync, `err=0 size=640x320 transport=p2p` |

⚠️ Scope: those two machines (Windows 192.168.3.52, mac13 192.168.3.9) sit **behind the same router and share the same public IP** (111.197.252.228), so what was verified is "discovery + hole punching/relaying through the public DHT", not connectivity between two different NATs. **The different-NAT scenario has not been verified.**

### Viewer-to-viewer relaying (packet sequence numbers + tree topology)

| Stage | Result |
| --- | --- |
| Relay chain logic (network independent) | Verified: `node scripts/p2p-relay-test.js` wires pub → mid → leaf over in-memory pipes (pub and leaf are **not directly connected**), all **8 assertion groups** pass: upstream election, sequence numbers preserved along the chain, byte equality, contiguity advancement, gap → request → backfill, stale packet detection, a late bootstrap must not rewind the sequence, connection limit of 7 |
| Real viewer relay over the DHT | Verified: one publisher plus **two** viewers in the same room, the second viewer's `parent` was the **first viewer** (not the publisher), and data reached the leaf through the viewer relay; both ends received 23 fragments / 1,564,909 B, sha256 matching the sending side (`98b5a3e3…`), `selfSeq=23` contiguous, `gaps=0`, `stale=0` |
| Application level (publisher + late-joining subscriber) | Verified: a subscriber that joined 12 seconds after the Electron app started broadcasting first received `BOOTSTRAP` (1172 B, upto seq=31) and then 68 live fragments, `selfSeq=98`, `gaps=0`; the received stream decoded with ffmpeg into **437 frames / 22.10 s**, `signalstats` YMIN 0 / YMAX 255 / YDIF 4.7 (there is motion) |
| Room secret | Verified: different secret → different topic; same secret → same topic; without a secret it falls back to the old behaviour |
| Large mesh, 30 peers on one machine | Verified: see "Multi-user mesh results (30 peers on one machine, 2026-12-24)" below — 30 instances in one room, 29/29 coverage, all sha256 identical, 9 hard assertions pass (scope: **one machine**, not cross-NAT) |
| Real camera under the new protocol | Verified: Electron broadcasting with a real camera (`Full HD webcam (1bcf:2283)`, 600x300@30); the subscriber received `BOOTSTRAP` (4002 B, upto seq=15) followed by 56 live fragments, `selfSeq=70`, `gaps=0`, `stale=0`; ffmpeg decoded **481 frames / 17.94 s**, `signalstats` YMIN 6 / YAVG 125 / YMAX 255 / YDIF 4.53 |

⚠️ Scope: the relaying verifications above were done **on a single machine** (127.0.0.1) or inside one LAN; the real cross-NAT chain where the publisher is unreachable and viewers must relay has **not** been verified, and the "keep looking for peers while there are fewer than 4 media relations" behaviour (which depends on the DHT) was only implemented, never exercised under matching network conditions.

⚠️ Scope (protocol version): the historical results in the "public DHT bootstrap" and "real camera capture" sections above were measured under the **old frame format** (5-byte header, no packet sequence numbers, no relaying). After switching to the new protocol with sequence numbers, only the single-machine case was re-verified (the section above). **The new protocol has not been deployed and re-tested on mac13.**
(The "Multi-user mesh results" section below was measured under the **new protocol** with **30 instances on one machine**; it does not involve mac13.)

### Real camera capture

| Stage | Result |
| --- | --- |
| Device present | Verified: PnP shows `Full HD webcam` (USB `VID_1BCF&PID_2283`) |
| Real capture inside Electron | Verified: the standalone probe script got a track labelled `Full HD webcam (1bcf:2283)`, 640x480@30, with non-flat frames (mean 111.5 / std 74.6) |
| Real camera used for broadcasting in the app | Verified: the app log shows `[renderer] HE:CAM video label=Full HD webcam (1bcf:2283) … size=600x300 fps=30`, **not** `fake_device_0` |
| Real camera → P2P → received stream | Verified: the local subscriber received **68 fragments / 1,564,909 B**, init 218 B, 2 Clusters, 2 keyframes, no parse warnings |
| The received picture actually has content | Verified: ffmpeg `signalstats` gives YMIN 6 / YLOW 34 / YAVG 127 / YHIGH 224 / YMAX 255 (not a solid colour), and YDIF varies between 0.01 and 2.1 (there is motion) |

Note: Chromium's fake camera (`--use-fake-device-for-media-stream`) reports a track labelled `fake_device_0` at 20 fps, so seeing `Full HD webcam` means a real device was used.

### Verification evidence files (`evidence/`)

| File | Content | sha256 |
| --- | --- | --- |
| `evidence/cam-real-sub.webm` | Raw stream received via P2P from the real camera (68 fragments / 1,564,909 B) | `98b5a3e38cfd33f603355ec050bb0c0410a48dde1cdf7e79381fbfa4495f8a2f` |
| `evidence/pubdht-public-dht.webm` | Raw stream received across machines with public DHT bootstrap (426 fragments / 4,415,058 B) | `3a0c48973e7e7fade823c6c3d0e4be182470727b6e7fe8369e16c2d88721d79d` |
| `evidence/cam-real-publisher-screen.png` | Screenshot of the local machine while broadcasting from the real camera | `6748013f23617a7ec2b76c49848e211015313784c4e00357d42b118a3dfbb667` |
| `evidence/play-pubdht3.png` | Screenshot of in-app playback on mac13 | `3a60587dea71efe685d6c36ff1f2585d6d9cfcc4b2e095bd6fc9c81db2ebcf55` |
| `evidence/seq-latejoin-fakecam.webm` | Stream received on late join under the new protocol (fake camera broadcasting), 68 fragments / 699,579 B | `f1afa946fa8b29dd4b76579548a76b92284e911c1fedb332339e1b465e39bd46` |
| `evidence/seq-latejoin-realcam.webm` | Stream received on late join under the new protocol (**real** camera broadcasting), 56 fragments / 1,342,345 B | `ae7b50d234bb768e12417a7ac44f03474c9cc890705982dbe28e3b120e66568a` |

The two `.webm` files are byte-level evidence (compare with the peer via `sha256sum`); the two `.png` files are reference material only and were **not verified pixel by pixel**. The positive evidence for playback capability is the `client>> playback … err=0` line in the subscriber's log.

Remote machine selection pitfalls (recorded here so they are not repeated):

- mac13 = macOS 11.7.10: Electron 38/44 fails with `dyld: Library not loaded: QuickLookUI.framework` (that framework only exists on macOS 12), so only older Electron versions run there.
- Electron 30 on mac13 **crashes with SIGSEGV while loading `sodium-native`** (it dies during native module registration, `EXC_BAD_ACCESS`); the minimal reproduction is "Electron + `require('sodium-native')`". **Electron 36 works on the same machine** (`SODIUM-OK`), and this project's remote verification uses Electron 36.
- macmini = macOS 12.7.6: Electron 45 reports `dyld: Symbol not found: (_OBJC_CLASS_$_SMAppService)` (macOS 13 only), and it has no GUI session.
- When launched with `open`, the window is in the foreground of the graphical session, which is what keeps Chromium from throttling the media clock; running Electron straight from ssh leaves the window invisible and playback stalls at some point (the `buffered` value still grows, `err=0`).

## Multi-user mesh results (30 peers on one machine, 2026-12-24)

Scope: **30 peer instances on a single machine** (same IP, same NAT) joined through a **self-hosted DHT bootstrap node** running on that machine. This is a **same-machine 30-instance mesh** — **not** cross-machine and **not** cross-NAT. The fragments are synthetic (20,000 B each, 30 of them, 400 ms apart), so only protocol behaviour is exercised (relay tree, coverage, backfill, stale filtering); decoding and picture correctness are out of scope.

```powershell
# Start a DHT bootstrap node on one machine
node scripts\dht-node.js --host 127.0.0.1 --port 49737

# 30 peers in one room (the script has hard assertions and exits non-zero if any fails)
node scripts\p2p-mesh-test.js --peers 30 --room mesh30e#k9 --bootstrap 127.0.0.1:49737 `
  --port-base 49800 --publish-count 30 --interval 400 --settle-ms 150000 --chunk-size 20000 `
  --out evidence\mesh30-report.json
```

The script carries **9 hard assertions**; all 9 passed in this run:

| Assertion | Result | Evidence |
| --- | --- | --- |
| Every viewer has exactly one upstream, and that upstream is inside the mesh | Pass | all 29 viewers have an upstream, and every upstream is one of the 30 instances |
| The relay tree is acyclic | Pass | walking `parentId` never loops |
| Every upstream chain roots at the publisher | Pass | root set = {publisher} |
| 100 % coverage | Pass | 29/29 viewers received all 30 fragments; 0 partial, 0 empty |
| Content equality (sha256) | Pass | 29/29 match the publisher's sha256 |
| One peer with both gaps > 0 and filled > 0 | Pass | #2: gaps +1 / filled +2 (constructed, see below) |
| The gap caused by the injected loss is repaired by a backfill | Pass | victim #10 lost seq=1 and received **FILL frames carrying seq=1** (6 backfill frames in total); final missing = [] |
| Both frame-layer injections actually fired | Pass | downstream loss ×1 (seq=1) + upstream loss ×1 (seq=4) |
| Stale packets are recognised and do not trigger the bootstrap fallback | Pass | stale +3 == 3 injections, bootstrapRecv +0 in the same window |

Measured numbers (`evidence/mesh30-report.json`):

| Metric | Result |
| --- | --- |
| Time to a stable mesh | 61.4 s (converged early) |
| Coverage / content equality | 29/29 complete, 29/29 sha256 identical (publisher sha256 `7bf6e0ec…`) |
| Relay topology | all 29 viewers have an upstream: upstream = publisher **7**, **upstream = another viewer 22** (so those 22 viewers received the stream through viewer relaying, not by connecting to the publisher) |
| Relaying nodes / max tree depth | 17 / 4 (depth histogram 1:7, 2:12, 3:8, 4:2) |
| Connection churn | 3192 connect events, 3010 close events; 14 peers reached `MAX_PEERS = 7` at some point |
| Frame-layer injection ① (downstream loss) | #2 → #10, seq=1 dropped |
| Frame-layer injection ② (upstream loss) | #0 → #2, seq=4 dropped (target #2 had already backfilled someone else) |
| Gap repair | #10 gaps +3, received 6 backfill frames (one of them carrying seq=1), ended with 0 missing |
| Same peer in both roles | #2 was both a victim (gaps +1) and a backfiller (filled +2) |
| Stale filtering | old packet seq=29 replayed to #0 three times → stale 0→3, bootstrapRecv 0→0 |

About `MAX_PEERS = 7` (**it was not raised to make the test pass**): the publisher can connect to at most 7 peers, so the remaining 22 viewers can only be reached through viewer relaying. That is why the relay tree reaches depth 4 and why the run shows 3192 connect / 3010 close events. This is the real behaviour under the current cap, not a defect verdict; making the tree flatter for 30 viewers would need the connection cap to be evaluated as a **separate spec change** (not done here).

⚠️ Scope:
- **All 30 peers run on one machine**, sharing one IP and one NAT, so what was verified is
  "multi-viewer relaying / backfill / stale filtering at the protocol level"; it is **not** a
  cross-machine or cross-NAT result;
- the DHT here is the **locally hosted bootstrap node** (127.0.0.1:49737) — a different thing from the
  "public DHT bootstrap" section above; do not mix the two conclusions;
- this run verified protocol behaviour only; decoding / MSE playback / picture correctness at 30 viewers were **not** verified;
- the fragments are synthetic — **no** real camera was used (see the camera results above);
- fault injection happens at the **frame layer** (monkey-patching `_writeFrame` to drop one frame),
  not via TCP/`tc` packet loss, so it does not cover real network loss.

## Troubleshooting

- **The main process pops up "A JavaScript error occurred in the main process / EPIPE"**: when Electron's output is piped into something that terminates early (for example `... | Select-Object -First 1`), log4js' stdout appender gets an EPIPE on the socket and the uncaught exception makes Electron show a dialog. `src/main/log.js` explicitly swallows stdout `EPIPE` (all other errors still throw).
- **Electron crashes with SIGSEGV immediately on a remote machine**: most likely a native module crashing on that Electron version (macOS 11 + Electron 30 always crashes while loading `sodium-native`; Electron 36 is fine).
- **`p2p publish room=… 0 peer(s)`**: usually a DHT port conflict or a wrong `firewalled` declaration — see the two necessary conditions above.
- **The camera probe script hangs completely with no output**: accessing `session.defaultSession` before `app.whenReady()` throws, and Electron shows a modal error dialog that blocks the process (it looks like a hang). The permission callback must be registered inside `app.whenReady()`; see `scripts/cam-probe/probe.js`.

## Known limitations

- P2P depends on DHT bootstrap nodes; hyperdht's built-in public nodes are used by default, and a self-hosted node is the fallback when the public ones are unreachable (see above).
- The public DHT path has been verified in practice, but only with **two machines behind the same router (the same public IP)**; connectivity between two **different NATs**, as well as the purely relayed (no hole punching) path, has not been verified.
- Only direct connections inside one LAN and "public DHT discovery + hole punching within one NAT" have been verified; a real large NAT across carriers still needs separate verification.
- The 30-peer mesh was verified **on a single machine only** (same IP / same NAT, self-hosted DHT bootstrap); a cross-machine / cross-NAT 30-viewer scenario is **unverified**, and so is decoding and playback at that scale.
- Live streaming uses the WebM/VP9 + MSE approach, which browsers (outside Electron) cannot consume directly; ordinary browser playback needs option C (mpegts.js/flv.js), which was evaluated in 2026-12.
- A viewer joining midway starts playback from "the most recent Cluster containing a keyframe", so in extreme cases it can lag the live edge by a few seconds.
- Only the Windows unpacked build (`--win --dir`) has been verified for packaging; the NSIS installer, code signing, and macOS/Linux packaging are unverified.
- The remote viewer side is currently pinned to Electron 36; Electron 30 crashes on macOS 11 while loading native modules.
