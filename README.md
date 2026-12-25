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

## User interface

The window is a **three-state machine** (`home` → `publish` | `watch`) plus a **settings overlay**. Only one `BroadcastVideo` instance is ever mounted, so the two roles are structurally mutually exclusive: a publisher cannot be a viewer at the same time, and the app cannot sit in two rooms at once.

| View | What it shows |
| --- | --- |
| **home** | Two role cards: *Create a room* / *Join a room*, plus a one-line note that only one role can be active at a time |
| **publish** | The room code, a copy-invite-link button, the connected-peer count, the local camera preview, *Start/Stop streaming* and *End and return* |
| **watch** | The room-code input, then the remote stream with *Mute* / *Leave room*, plus the live status line |
| **settings overlay** | Bootstrap nodes, local DHT port, the "behind a firewall" switch, the interface-language switch, the currently effective values with their source, and *Save* / *Restart to apply* |

The settings overlay is a **floating layer inside the page body** (`position: absolute`, `z-index: 30`) rather than a fourth view — a fourth view would unmount the room component and tear down the P2P link and the running broadcast. Verified: with the overlay open, playback keeps advancing (`t=112.56 → 119.29` over 6 s).

**Look and feel**: the "A minimal white" design was chosen by the user. Background `#fbfbfa`, surfaces `#ffffff`, text `#16161a`, a single blue accent `#2f5bff`, hairline borders `#e7e7e3`, no shadows, 10/14 px radii. Icons are inline SVG (`src/renderer/components/AppIcon.vue`) so the packaged app needs neither an icon font nor a CDN.

**Frameless window and window controls**: the native title bar and the OS frame are gone (`frame: false`, `roundedCorners: false`), so the top bar *is* the title bar. It is a drag region (`-webkit-app-region: drag`); every interactive element inside it (`button`, `input`, the status pill, the window buttons) opts back out with `no-drag`. To the right of *Settings* sit three self-drawn window buttons — minimize / maximize-restore / close — and the close button turns red on hover, as on Windows. Their state comes from `WINDOW_STATE` events pushed by the main process (`maximize` / `unmaximize` / `enter-full-screen` / `leave-full-screen`), not from polling, and double-clicking the top bar toggles maximize.

A frameless window has no system resize frame, so the renderer draws its own 8 resize edges (`.rz` for n/s/e/w/ne/nw/se/sw). Pressing an edge forwards the cursor position to the main process, which shifts `win.setBounds()` by the cursor delta and clamps to the minimum size (960×600). Measured on the packaged build: dragging the east edge +120 px grew the viewport from 1200 to 1320, and dragging it back by 600 px clamped at exactly 960.

Measured on the packaged build: the OS window has no system menu (`WS_SYSMENU` absent), and the client area carries no visible border — the top bar starts at the very first pixel of the window; only the standard Windows drop shadow remains around it.

Control experiment: two white 400×300 windows in one process, one `frame: true` and one `frame: false`, sampled pixel by pixel over 4 px in and out of `DwmExtendedFrameBounds` (the real visible edge). On the `frame: true` window the first visible row inside the edge is the native title-bar band `(0,0,0)`; on the `frame: false` window that same position is already the content color `(255,255,255)`. Outside the edge both windows show the same drop-shadow transition (a one-pixel `(42,42,42)` / `(49,49,49)` step, then the desktop background beyond) — no extra border line.

**Application icon**: the top-left corner shows the app icon instead of a wordmark. There is a single design source, `src/renderer/assets/hecate-icon.svg` (512×512: a rounded-square badge with a blue gradient `#5b81ff → #1d3ccc` and a white broadcast mark — a dot plus two arcs). `scripts/make-icon.js` renders that SVG with Electron's own Chromium and writes `build/icon.png` (512×512), a multi-size `build/icon.ico` (16/32/48/64/128/256, hand-written ICO container) and `public/favicon.ico`. The packaged exe takes the icon from `build.win.icon`; in development the window icon points at `build/icon.png`.

**Maximizing the video**: the stage-bar button switches the room between normal and maximized. Maximizing **hides the room header** and lets the stage take the remaining space — it deliberately does **not** use `position: fixed`, so the top bar and the *End & return* / *Leave room* buttons stay reachable. Measured on the packaged build (viewport 1184×827): `.room-head` goes from `h=37` to `display:none`, `.stage` grows from `640` to `703` px, `.topbar` stays at `h=57`, and the viewer's playback position keeps advancing (`t=67.43`).

**Room codes**: 6 characters from Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ` — no `I`/`L`/`O`/`U`), generated with `crypto.getRandomValues`. 32⁶ ≈ 1.07 billion combinations. `normalizeRoomInput()` strips whitespace and a `hecate://` prefix, upper-cases 6-character codes, and leaves other lengths alone (so older room names such as `r1` still work). The `#secret` suffix is never case-folded. Publisher and viewer call the same function, so a hand-typed `audpbg` matches `HECATE_ROOM_ID=audpbg`.

### Settings

Settings live in `<userData>/hecate.settings.json` (the userData dir is used because the directory next to the exe is not writable under Program Files).

| Setting | Environment variable | Default |
| --- | --- | --- |
| Bootstrap nodes | `HECATE_DHT_BOOTSTRAP` | empty = hyperdht's built-in public nodes |
| Local DHT port | `HECATE_DHT_PORT` | empty = auto |
| "Behind a firewall" | `HECATE_DHT_FIREWALLED` | off |
| Interface language | — (renderer `localStorage`, see below) | English |

**Resolution order** (highest wins), resolved in exactly one place (`resolveSettings()` in `src/main/settings.js`), so the values the settings page displays and the values the process actually runs on can never disagree:

| Rank | Source | Meaning |
| --- | --- | --- |
| 1 | `external` | Environment variables injected at launch — a scripted caller that asked for something explicitly should not be overridden by the GUI |
| 2 | `settings` | Values saved in the settings page. **An explicitly empty value counts as saved** ("leave it blank = use the default public nodes"), so the check is on *key presence*, not on the value |
| 3 | `config` | `hecate.config.json` next to the app (the old, file-only configuration path) |
| 4 | `default` | The built-in default |

Each item shows its own source in the UI (*from launch parameter* / *from the settings page* / *from hecate.config.json* / *default value*), and items overridden by launch parameters are listed explicitly.

**Settings apply after a restart**, not live. The DHT is a lazily created, process-wide singleton; swapping the bootstrap nodes means replacing the whole DHT instance, and doing that during a broadcast would interrupt the room. The settings page therefore persists the values and offers a *Restart to apply* button.

### Interface language

The interface ships in **English by default** and can be switched between **English** and **中文** from the settings overlay (*Interface language*). The choice is applied **immediately**, with no restart needed — which makes it the one exception to the rule above.

| Aspect | Behaviour |
| --- | --- |
| Default | `en` (English). No stored preference, or an unreadable stored value, falls back to English |
| Storage | The renderer `localStorage` key `hecate.lang` — deliberately **not** part of the `external > settings > config > default` chain, because the language is a renderer concern and writing it into `process.env` would be meaningless |
| Coverage | Every user-facing string in the renderer: views, buttons, placeholders, status lines, empty states, tooltips and validation errors |
| `<html lang>` | Kept in sync (`en` / `zh-CN`) so assistive technology and CSS `:lang()` rules follow the active language |
| Switching while in a room | A plain re-render. The room component is **not** unmounted, so the P2P link and a running broadcast are unaffected |

The dictionary lives in `src/renderer/lib/i18n.js` — a hand-written `en` / `zh` dictionary plus a reactive `lang` state, so `{{ t('key') }}` inside a template re-renders as soon as the language changes. No third-party i18n dependency was added, to keep the Electron package small and the build configuration-free.

Validation errors raised by the main process used to be Chinese sentences. They are now structured `{ code, value }` records (`err.bootstrapHostMissing`, `err.bootstrapPortInvalid`, `err.dhtPortInvalid`), translated by the renderer in the active language; the same failure therefore reads `Bootstrap node "abc:99999" has an invalid port` in English and `引导节点「abc:99999」的端口无效` in Chinese. Errors coming from the system (a failed write, for instance) are still shown verbatim.

### Status semantics

The viewer status line distinguishes three states that are easy to conflate:

| State | Meaning |
| --- | --- |
| *Connected, waiting for stream data…* | The `MediaSource` channel is open — **this does not mean media arrived** |
| *Media received, waiting to play…* | At least one non-empty media fragment has been appended |
| *Playing the live stream* | The browser actually decoded and is playing (`<video>` fired `playing`) |

Previously the status flipped to "receiving" as soon as the `MediaSource` opened, which reported a successful stream even when nothing had been received. The state machine now goes `joining → buffering → receiving → playing`, and the green indicator dot only lights up in the last two.

## Packaging

```powershell
npm run dist      # electron-builder --win -> dist_electron/
npm run dist:dir  # unpacked directory only, handy for inspecting the packaged output
```

Each packaging run should use its own output directory (`--config.directories.output=dist_electron_<n>`), because a running instance holds the previous directory open and `electron-builder` fails with `EBUSY`. The directories are git-ignored (`/dist_electron_*`).

The icon files under `build/` are committed, so a fresh clone can package right away. Re-generate them only when the design source changes:

```powershell
npx electron scripts/make-icon.js   # -> build/icon.png + build/icon.ico + public/favicon.ico
```

## Directory layout

```
index.html                 Vite renderer entry
vite.config.mjs            build config (alias @ -> src, base, target chrome156)
eslint.config.js           ESLint 10 flat config
src/main/                  main process (CommonJS): windows, IPC, P2P live streaming
src/main/p2p.js            P2P transport: topic rooms, length-prefixed framing, hyperswarm broadcast
src/main/p2p-hub.js        P2P hub: room management, WebM framing, subscriber forwarding, late-join backfill
src/main/p2p-diag.js       join stage-timing instrumentation (off unless HECATE_P2P_DIAG=1)
src/main/webm.js           WebM framer: locate Cluster boundaries and keyframes, cut the init segment
src/main/settings.js       user settings in the userData dir: bootstrap / DHT port / firewalled, with one single resolution point
src/preload/preload.js     preload (CommonJS, depends on electron only)
src/renderer/              Vue renderer
src/renderer/App.vue       view state machine (home / publish / watch) + the settings overlay
src/renderer/components/AppIcon.vue       inline SVG icon set (offline, no icon font / CDN)
src/renderer/components/BroadcastVideo.vue  the video stage (publisher preview / viewer playback)
src/renderer/assets/styles.css            the design system ("A minimal white")
src/renderer/assets/hecate-icon.svg      the application icon (one design source, shared by the renderer and the packaged exe)
src/renderer/lib/roomcode.js              6-character room codes (Crockford base32) + normalization
src/renderer/lib/i18n.js                 interface dictionary (en / zh) + the reactive language state
public/                    static assets (favicon)
build/                     generated application icon (icon.png 512x512 / icon.ico multi-size), committed
scripts/                   dev-electron.js / install-electron.js
scripts/make-icon.js       render the SVG application icon -> build/icon.png + build/icon.ico + public/favicon.ico
scripts/dht-node.js        self-hosted DHT bootstrap node (for peer discovery inside a LAN)
scripts/start-detached.ps1 launch hecate-app detached from the current session (survives an SSH session ending)
scripts/join-stage-timing.ps1 split a join into ① DHT query / ② discovery / ③ connect / ④ established from an instrumented log
scripts/p2p-test.js        P2P send/receive verification CLI (pub/sub)
scripts/p2p-relay-test.js  deterministic relay-chain test (in-memory pipes wiring pub→mid→leaf, no network)
scripts/p2p-mesh-test.js    same-machine N-peer mesh test (topology / coverage / continuity / frame-layer fault injection, 9 hard assertions)
scripts/p2p-mesh-recovery-test.js  same-machine N-peer dropout / re-mesh test (random outages, re-join, catch-up, tree rebuild, 27 hard assertions)
scripts/settings-priority.js    settings-priority self-test (20 assertions: default / empty-overrides-config / settings-first / external-first)
scripts/ui-cdp.js               drive the window over CDP for UI checks (rendered text / click / fill / geometry / screenshot)
scripts/i18n-check.json         CDP regression sequence for the language switch (37 steps)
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
| `0x03 FRAME_STATE` | State exchange after a link is up. `seq` = highest sequence number received contiguously, payload = `peerId(8) \| parentId(8) \| role(1) \| hop(2)` |
| `0x04 FRAME_PING` | Keep-alive request. `seq` = highest sequence number received contiguously, payload = `nonce(8) \| peerId(8) \| parentId(8) \| hop(2) \| role(1) \| seqKind(1)` |
| `0x05 FRAME_PONG` | Keep-alive reply, same payload as PING (the `nonce` is echoed back) |

`parentId` holds **"the peerId of the parent I picked"**, so "the peer set its parentId to me" means the peer chose me as its upstream, i.e. I am the peer's downstream.
`hop` (u16BE, offset 17) is the **distance to the publisher**: the publisher is 0, a peer that picked an upstream is "upstream hop + 1", and a peer that does not yet know its place in the tree sends `HOP_UNKNOWN = 0xffff`.

**Tree topology**: every peer has exactly one upstream (parent) and may have several downstreams.
Upstream election is done by **hop** (the distance to the only data source, the publisher): the publisher counts as hop 0, the smallest hop among the candidates wins (ties broken by peerId), a candidate whose hop is still unknown cannot become an upstream, and switching upstream is only accepted for a **strictly closer** peer.
Both sides apply the same rule: A picking B requires `B.hop + 1 < A.hop` and B picking A requires `A.hop + 1 < B.hop`, which cannot both hold, so the peers **cannot mutually choose each other** and the tree root is always the publisher; a race between the election and a late STATE frame is covered by a fallback (if the peer already treats me as its upstream, I cannot be its upstream at the same time).
> Earlier versions ranked candidates by "who already has an upstream" or "who has the larger sequence number". Those are **relational** orderings and each side computed them locally, so two peers could pick each other (the 30-peer baseline showed 22 such cycles, and peers inside a cycle received no live data at all). Election now uses hop.

**Backfill**: every node caches the packets it has received within a window (the most recent 200 packets and no more than 5 seconds by default) and answers a `REQ` from that cache; packets missing from the cache are requested further upstream. The publisher is the only role that can supply the "init segment + keyframe tail" (the `BOOTSTRAP` packet), and relays forward `wantInit` requests upstream.

**Connection count**: each room keeps at most **7** peer connections (when exceeded, a redundant connection that is neither upstream nor downstream is evicted: connections that already picked somebody else as their upstream go first, and among them the one with the larger hop (farther from the publisher) is evicted first, while a peer whose **hop is still unknown is evicted last** — it may be about to join the tree; the publisher's own connections are never evicted); while the number of **media relations (upstream + downstream) is below 4**, the room periodically calls `swarm.flush()` to keep looking for peers in the DHT.

**Late join**: when a peer connects, the publisher sends it a dedicated `BOOTSTRAP` (init segment + contiguous bytes starting from the most recent keyframe Cluster). The renderer receives a `P2P_RESET` along with the `BOOTSTRAP` and must rebuild the `MediaSource` before appending the new stream — concatenating two stream segments makes decoding fail.

**Keep-alive and package-number sync**: every connection exchanges a `PING` every 3 seconds and the peer answers with a `PONG` right away. One round trip does three things:

- **Keep-alive**: confirms the link is still alive (and measures the RTT), and lets dead connections be reclaimed. A connection is closed only when it **has answered a `PING`** (so it speaks this protocol) **and** has neither answered a ping nor sent any inbound traffic for more than 15 seconds. Older peers that never answer `PING` are **never** killed by this (the transport layer handles them).
- **Package-number sync**: the frame header `seq` of `PING`/`PONG` is "the highest package number I have received contiguously". `STATE` is only broadcast when the sequence advances or the hop changes, so it goes stale while the stream is idle; the keep-alive keeps that number fresh, so "who is ahead of me" and "who still misses this package" stay accurate even in an idle room.
- **Topology sync**: `hop` / `role` / `parentId` ride along with the keep-alive, so **upstream election does not have to wait for the next `STATE`**.

The `seqKind` byte in the payload says what kind of number this is: `0` = contiguous progress, `1` = a `BOOTSTRAP` watermark (there may be holes below it). Reporting a watermark as "the peer has everything" would be wrong, so it is synced honestly.

**What the package-number sync is used for**: if the peer's reported number is lower than mine, it is behind. The normal way to notice a gap is "the next live packet arrives with a jumped sequence number", which does not happen while the stream is idle; the keep-alive provides a continuous signal, so the upstream proactively fills in the missing packages for a downstream whose number **has not moved for two consecutive rounds** (at most 16 packets at a time, only what is still in the cache, never the same range twice, never for a peer whose number is still 0 — a freshly connected peer is still waiting for its `BOOTSTRAP`, and racing it with `FILL` would feed raw fragments without an init segment to the renderer — and never for a peer that reported a `BOOTSTRAP` watermark (`seqKind = 1`), because that is not contiguous progress and the missing range below it cannot be derived from it).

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

#### The UI shows which bootstrap nodes are in use

The top row of the app window prints the current bootstrap state. The row is rendered with Chinese labels (the UI strings are not localized yet), e.g.

```
Bootstrap（公网）：88.99.3.86:49737，142.93.90.113:49737，138.68.147.8:49737 · 对外地址 111.197.252.228:14023 · 已连上引导节点 · 路由表 8 节点：…
```

- `Bootstrap（公网）` / `Bootstrap（自建）` — **公网 (public)** means `HECATE_DHT_BOOTSTRAP` is unset and hyperdht's built-in nodes are used; **自建 (self-hosted)** means the variable is set and those addresses are used instead. The public IPs are read from `hyperdht/lib/constants` at runtime, not hard-coded in the app.
- The address list is the **configured** bootstrap nodes. A self-hosted entry given as a hostname is resolved to an IP in the main process (`dns.lookup`); if resolution fails the raw string is shown instead of a blank.
- `对外地址 <ip>:<port>` (external address) — the address the DHT publishes for this node. Inside a LAN that is the machine's own IP; in public-DHT mode it is the NAT-mapped public endpoint discovered by `nat-update` (e.g. `111.197.252.228:14023`), so it is **not** necessarily the machine's LAN IP. `已连上引导节点` (connected to bootstrap) only appears once the DHT has actually bootstrapped.
- `路由表 N 节点` (routing table N nodes) — the DHT routing table (`dht.toArray()`), which is **not** the bootstrap set: these are the nodes currently known to the DHT.
- Before joining a room the DHT is not created yet (it is lazy), so the row reads `Bootstrap（公网）：… · DHT 未启动（加入房间后启动）` — it shows the configured nodes without claiming a connection.

The row refreshes every 3 s via the `p2p:bootstrapInfo` IPC call (`P2PHub.bootstrapInfo()` in `src/main/p2p-hub.js`).

#### Two Windows machines on the same LAN: run the bootstrap node in the LAN

A first join across the internet costs **minutes**: the public-DHT lookup is a multi-hop path. (The earlier minutes-level two-machine observation was later traced to the remote instance being **killed together with its SSH session** — a strong inference, not yet confirmed via the remote Windows Application event log — so it was not a clean measurement of the public-DHT path.) Pointing **both** machines at a bootstrap node inside the LAN removes that multi-hop path.

```powershell
# on the machine that hosts the bootstrap node (needs Node.js + this repo)
pwsh -File scripts\start-lan-bootstrap.ps1
# -> bootstrap node up: 192.168.3.52:49737
```

**Only one machine has to host the bootstrap node**, and **both** machines must point `HECATE_DHT_BOOTSTRAP` at that *same* address — two separate bootstrap nodes are two separate DHT islands and will never find each other. The second machine only needs the packaged app (no Node.js, no repo). The script also needs `scripts\dht-node.js` and the repo's `node_modules` next to it; copying only the `.ps1` prints an explicit message instead of failing with "UDP not listening".

Firewall — elevated PowerShell, on the bootstrap host:

```powershell
New-NetFirewallRule -DisplayName 'hecate DHT bootstrap UDP 49737' -Direction Inbound -Protocol UDP -LocalPort 49737 -Action Allow -Profile Private
```

and on **both** machines (peer-to-peer connections use random high UDP ports, so the app itself needs inbound UDP):

```powershell
New-NetFirewallRule -DisplayName 'hecate-app inbound UDP' -Direction Inbound -Protocol UDP -Program "$env:LOCALAPPDATA\Programs\hecate-app\hecate-app.exe" -Action Allow -Profile Private
```

Start the app on both machines. **When a machine is reached over SSH, start it with `scripts\start-detached.ps1`** — a GUI app launched as a child of the SSH session is **killed when that session ends**. Measured: the remote log stopped 1.5–2.2 s after startup and the process was gone afterwards, which looked exactly like "the other machine never connects" (the local side then connected to the DHT relay node instead of to a peer).

```powershell
# machine hosting the bootstrap node (repo checkout)
pwsh -File scripts\start-detached.ps1 -Room <room> -Bootstrap 192.168.3.52:49737 `
  -DhtPort 49738 -LogFile C:\hecate-logs\pub.log -Mode pub

# second machine (packaged app is enough; copy the .ps1 next to win-unpacked\)
scp scripts\start-detached.ps1 winlap:C:/Users/admin/Desktop/
ssh winlap "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\admin\Desktop\start-detached.ps1 -Room <room> -Bootstrap 192.168.3.52:49737 -DhtPort 49739 -LogFile D:\hecate-logs\sub.log -Mode viewer"
```

`-Mode pub` opens the broadcast and auto-publishes, `-Mode viewer` only joins the room and receives. The script creates the process through WMI (`Win32_Process.Create`), so the app survives the SSH session — verify that from a **second** SSH session (`tasklist | findstr /I hecate`). `-InSession` is the opposite: a visible window, but the process dies with the SSH session. The script never kills a running instance unless you pass `-KillExisting` (or `-Stop` to only stop). Add `-Diag` to set `HECATE_P2P_DIAG=1`, which turns on the stage-timing instrumentation described below.

Starting the app by hand instead? Use cmd (double-clicking does not inherit the environment variables):

```cmd
set HECATE_DHT_BOOTSTRAP=192.168.3.52:49737
set HECATE_DHT_PORT=49738
set HECATE_LOG_FILE=C:\hecate-logs\pub.log
start "" "%LOCALAPPDATA%\Programs\hecate-app\hecate-app.exe"
```

Then measure the join time (the script subtracts timestamps **within one log file**, so a clock offset between the two machines cannot contaminate the result):

```powershell
pwsh -File scripts\compare-join-timing.ps1 -Pub C:\hecate-logs\pub.log -Sub C:\hecate-logs\sub.log `
  -PubLabel 'publisher (pub)' -SubLabel 'viewer (sub)'
```

It prints `room ready` → `peer connected` for each machine and classifies the **duration only**: **< 1 s** = sub-second, 1–5 s = acceptable, 5–15 s = slow (worth digging into), **> 15 s** = clearly slow. The classification deliberately does not name a cause — with a LAN bootstrap the join can still take ~10 s.

The labels are **neutral by default** ("machine A" / "machine B"): the script refuses to guess who is broadcasting, because both ends may publish and the only hint in the log (`p2p publish` lines) is inconclusive then. Pass `-PubLabel` / `-SubLabel` when the roles are known; the script warns when a label contradicts the log.

**Where does a slow join actually wait?** `compare-join-timing.ps1` only tells you *that* a join was slow, not *which stage* blocked. Start both sides with `HECATE_P2P_DIAG=1` (`scripts\start-detached.ps1 -Diag` sets it for you) and split the join into four stages:

| stage | instrumented events | what it measures |
|---|---|---|
| ① DHT query | `dht-announce` / `dht-lookupAndUnannounce` / `dht-findPeer` begin→end | how long the DHT lookups took |
| ② discovery | `peer-discovered` (taken from hyperswarm's `_handlePeer` — hyperswarm emits no `peer-add`) | the peer was found in the routing table |
| ③ connect | `dht-connect-begin` → `dht-connect-open` / `-error` / `-close` | socket open; `dht.connect` returns a duplex stream, not a Promise |
| ④ established | `peer-connected` | the only signal that counts as "connected" |

```powershell
# one log file per side; the script subtracts timestamps within that single file
pwsh -File scripts\join-stage-timing.ps1 -LogFile D:\hecate-logs\sub-g1.log -Label 'G1 remote (joiner)'
```

The instrumentation is **off by default** (`HECATE_P2P_DIAG=1` turns it on) and it only **observes** the existing flow — it never consumes the hyperswarm / dht-rpc streams. Attaching to a query's `data` event or calling `query.finished()` puts the stream into flowing mode and **breaks peer discovery** (measured: 46 s with zero peers found), so only the `end` event is observed.

Metric: the evidence report uses the log's `sinceStart` (room-start → peer-connected); the script's `[总]` line is room ready → peer connected. The two differ by the ~8–10 ms between `room-start` and `room ready`.

**Scope of the evidence:** the LAN bootstrap path is verified as a **same-machine 30-instance mesh** (9/9 assertions, `evidence/mesh30-lan-bootstrap-report.json`) and as a **two-machine run** (`evidence/cross-machine-join-report.json`). An earlier two-machine series (r3–r7, no instrumentation) showed the joining side on the **remote** machine consistently needing **~10.2 s** (10199 / 10181 / 10174 ms) while the joining side on the **local** machine needed **67–76 ms**. **That rule was withdrawn**: an instrumented 16-round retest (g1–g8, h1–h8) shows the slow side is **whichever side started first**, not a property of the machine — with the start order swapped (batch h) the slow side moves to the other machine.

With the staged timing in place, the 10-second class of wait lands in **stage ① DHT query** in **13 of the 16 rounds**: on the side that started first `findPeer` took **6035–6091 ms** and `announce` **3027–6090 ms**, while stage ③ socket open took only **26–48 ms** and stage ② discovery→connect **23–52 ms**. The side that started second joined in **78–977 ms** in all 16 rounds. In the remaining **3 rounds (g1, g6, h1)** stage ① was fast (findPeer 20–49 ms, announce 21–36 ms), yet the first-started side still reported the connection only after **6677–11235 ms** and produced no discovery/connect record of its own — that part of the wait sits on the **passive accept path, which the current instrumentation does not cover**. The **reason** for the long `findPeer` / `announce` is **not established** (not confirmed at the hyperdht / dht-rpc source level), and the historical ~10.2 s rounds were **not reproduced** under instrumentation (there the slow side was the *second* starter), so the equivalence is an inference only. These runs cover only a self-hosted LAN bootstrap — not the public DHT.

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

`HECATE_DHT_BOOTSTRAP`, `HECATE_DHT_PORT` and `HECATE_DHT_FIREWALLED` can also be changed from the **settings page** (so a GUI user no longer has to go through environment variables), but the priority differs: **launch environment variables > saved settings > `hecate.config.json` > default**. See the "Settings" section above.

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
Note: values saved in the **settings page do override** the same key in the config file (unless the value was explicitly given as a launch environment variable). The full priority is in the "Settings" section above.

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
| Relay chain logic (network independent) | Verified: `node scripts/p2p-relay-test.js` wires pub → mid → leaf over in-memory pipes (pub and leaf are **not directly connected**), all **9 assertion groups** (48 checks) pass: upstream election, sequence numbers preserved along the chain, byte equality, contiguity advancement, gap → request → backfill, stale packet detection, a late bootstrap must not rewind the sequence, connection limit of 7, and **keep alive** (PING/PONG exchange, package-number / role / hop sync via keep alive, an old peer that ignores PING is never reclaimed, a peer that answered a PING and then went silent is reclaimed, and a bootstrap watermark is never treated as a stuck contiguous sequence) |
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

The `sha256` column is the hash of the file **as stored in git** (LF). A Windows checkout with `core.autocrlf=true` rewrites text files to CRLF, so compare with `git cat-file blob HEAD:evidence/<file>` rather than with the checkout copy.

| File | Content | sha256 |
| --- | --- | --- |
| `evidence/cam-real-sub.webm` | Raw stream received via P2P from the real camera (68 fragments / 1,564,909 B) | `98b5a3e38cfd33f603355ec050bb0c0410a48dde1cdf7e79381fbfa4495f8a2f` |
| `evidence/pubdht-public-dht.webm` | Raw stream received across machines with public DHT bootstrap (426 fragments / 4,415,058 B) | `3a0c48973e7e7fade823c6c3d0e4be182470727b6e7fe8369e16c2d88721d79d` |
| `evidence/cam-real-publisher-screen.png` | Screenshot of the local machine while broadcasting from the real camera | `6748013f23617a7ec2b76c49848e211015313784c4e00357d42b118a3dfbb667` |
| `evidence/play-pubdht3.png` | Screenshot of in-app playback on mac13 | `3a60587dea71efe685d6c36ff1f2585d6d9cfcc4b2e095bd6fc9c81db2ebcf55` |
| `evidence/seq-latejoin-fakecam.webm` | Stream received on late join under the new protocol (fake camera broadcasting), 68 fragments / 699,579 B | `f1afa946fa8b29dd4b76579548a76b92284e911c1fedb332339e1b465e39bd46` |
| `evidence/seq-latejoin-realcam.webm` | Stream received on late join under the new protocol (**real** camera broadcasting), 56 fragments / 1,342,345 B | `ae7b50d234bb768e12417a7ac44f03474c9cc890705982dbe28e3b120e66568a` |
| `evidence/mesh30-report.json` | 30-peer mesh report (room `mesh30k#k9`, keep alive on) — 9/9 assertions pass | `b6f2438ff47501ac87f1a5e08d98dcb709024f3498c73b3a8a8e21abedb3018f` |
| `evidence/mesh-recovery-report.json` | 30-peer dropout/recovery report (room `meshrec30r#k9`, keep alive on) — 57/57 assertions pass | `aa7848f125345b4616c292c0591c292508da9d86c42e1a5d37b4a63015a35fa0` |
| `evidence/mesh-recovery-keepalive-off-report.json` | Same scenario with keep alive **disabled** (room `meshrec30off#k9`) — 57/57 assertions pass, and the bootstrap-watermark pattern is still present (the attribution evidence) | `78b7ffe0d0b72ce0e7c991658257592c328bc07861140e9b8772ed65243f1345` |
| `evidence/candidate-exchange-report.json` | Candidate-exchange A/B control report (rooms `cand30-on#k9` / `cand30-off#k9`, same seed 20261224) — 17/17 assertions pass | `da01668e59ae1738cf91d5a0955dab20b7614ed16c2a60eda39f01f5d62e63b0` |
| `evidence/mesh30-lan-bootstrap-report.json` | 30-peer mesh through the **LAN** bootstrap address `192.168.3.52:49737` (room `lanchk30#k9`) — 9/9 assertions pass, 29/29 coverage, 29/29 content match. Scope: still **one machine** (same IP/NAT); it proves the LAN bootstrap path works, **not** the cross-machine speed-up | `169086b2e19b5016db236d65e4ad1e3c7d37b93d3ea3a55f288df15df84490b6` |
| `evidence/cross-machine-join-report.json` | **Cross-machine** join timing report (local 192.168.3.52 / remote 192.168.3.2, same LAN, self-hosted isolated bootstrap node) — part 1: 5 uninstrumented runs (r3–r7); part 2 (`stage2Instrumented`): 16 instrumented runs (g1–g8, h1–h8) with the join split into ① DHT query / ② discovery / ③ connect / ④ established. The ~10 s waits land in stage ① in **13 of 16 rounds** (`findPeer` ms=6035–6091, `announce` ms=3027–6090); stage ③ socket open is only 26–48 ms; the second starter joins in 78–977 ms in 16/16 rounds. The slow side is **whichever side started first** — the earlier "remote machine is slow" rule is listed under `withdrawn`. In the other **3 rounds (g1, g6, h1)** stage ① was fast yet the first-started side still reported the connection only after 6677–11235 ms, with no discovery/connect record of its own (passive accept path, not covered by the instrumentation). Scope: **not across NAT**; the *reason* for the long `findPeer` / `announce` is **not established**; the historical ~10.2 s rounds were **not reproduced** under instrumentation; the **public DHT is not covered** | `cf80d63962f7d925b4b7df3361baaf4417c64313b25f44adb81684ffdf94419a` |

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
node scripts\p2p-mesh-test.js --peers 30 --room mesh30k#k9 --bootstrap 127.0.0.1:49737 `
  --port-base 49980 --publish-count 30 --interval 400 --settle-ms 150000 --chunk-size 20000 `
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
| The gap caused by the injected loss is repaired by a backfill | Pass | victim #13 lost seq=1 and received **FILL frames carrying seq=1** (3 backfill frames in total); final missing = [] |
| Both frame-layer injections actually fired | Pass | downstream loss ×1 (seq=1) + upstream loss ×1 (seq=4) |
| Stale packets are recognised and do not trigger the bootstrap fallback | Pass | stale +3 == 3 injections, bootstrapRecv +0 in the same window |

Measured numbers (`evidence/mesh30-report.json`, room `mesh30k#k9`, **with keep alive enabled**):

| Metric | Result |
| --- | --- |
| Time to a stable mesh | 55.4 s (converged early) |
| Coverage / content equality | 29/29 complete, 29/29 sha256 identical (publisher sha256 `7bf6e0ec…`) |
| Relay topology | all 29 viewers have an upstream: upstream = publisher **7**, **upstream = another viewer 22** (so those 22 viewers received the stream through viewer relaying, not by connecting to the publisher) |
| Relaying nodes / max tree depth | 7 / 2 (depth histogram 1:7, 2:22) |
| Connection churn | 3166 connect events, 2976 close events; 15 peers recorded a `MAX_PEERS = 7` cap hit (16 peers reached 7 connections at some point) |
| Frame-layer injection ① (downstream loss) | #2 → #13, seq=1 dropped |
| Frame-layer injection ② (upstream loss) | #0 → #2, seq=4 dropped (target #2 had already backfilled someone else) |
| Gap repair | #13 gaps +2, received 3 backfill frames (one of them carrying seq=1), ended with 0 missing |
| Same peer in both roles | #2 was both a victim (gaps +1) and a backfiller (filled +2) |
| Stale filtering | old packet seq=29 replayed to #0 three times → stale 0→3, bootstrapRecv 0→0 |

> These numbers come from a re-run **after the upstream election was changed to hop-based**
> ("distance to the publisher") and **after keep alive (PING/PONG) was added**. The earlier run had
> tree depth 4 and 17 relaying nodes; with hop the tree converges flatter (depth 2, 7 relaying nodes),
> because choosing an upstream now only depends on "how far am I from the publisher" instead of jittery
> signals such as "whoever has the higher sequence number" or "whoever already has an
> upstream". See the next section for the two real protocol bugs this work uncovered.

About `MAX_PEERS = 7` (**it was not raised to make the test pass**): the publisher can connect to at most 7 peers, so the remaining 22 viewers can only be reached through viewer relaying. That is why the relay tree reaches depth 2 and why the run shows 3166 connect / 2976 close events. This is the real behaviour under the current cap, not a defect verdict; making the tree flatter for 30 viewers would need the connection cap to be evaluated as a **separate spec change** (not done here).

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

## Dropout and re-mesh results (30 peers on one machine, random outages, 2026-12-24)

Scope: **30 peer instances on a single machine** (same IP, same NAT) joined through a **self-hosted DHT bootstrap node** running on that machine. This is a **same-machine 30-instance mesh** — **not** cross-machine and **not** cross-NAT. The fragments are synthetic (20,000 B each, 400 ms apart), so only protocol behaviour is exercised (dropout, re-joining, relay-tree rebuild, backfill / bootstrap resync); decoding and picture correctness are out of scope.

### How a dropout and a recovery are defined

- **A dropout is a torn-down transport**: `swarm.leave(topic)` (no longer discoverable via the DHT) plus
  dropping every connection, while the **room state is kept** (peerId / selfSeq / backfill cache),
  so after the recovery the peer is still *the same viewer* rather than a stranger starting from zero;
- **The DHT is not destroyed**: `swarm.destroy()` also destroys `dht.destroy()`, which would kill every
  other room in the same process, and a destroyed DHT cannot be used to re-join. Hence
  `leave(topic)` + disconnect + `swarm.suspended` instead;
- **The publisher (idx 0) never drops out** — the whole stream depends on it; a publisher dropout is a different scenario;
- Random outages use a **fixed seed 20261224** (recorded in the report); each round drops 5 random viewers,
  and this run used **4 rounds** with outage windows of 3 s / 12 s / 3 s / 12 s;
- When a dropped peer has **no downstream peers**, "the downstream re-elects an upstream" is recorded as
  **not triggered (SKIP)** rather than as a pass;
- **Keep alive was enabled** in this run (PING every 3 s, peer timeout 15 s) — see the next subsection.

### Keep alive and package-number sync (added in this round)

- New frames `PING (0x04)` / `PONG (0x05)` carry a 28-byte payload:
  `nonce(8) | peerId(8) | parentId(8) | hop(2, u16 BE) | role(1) | seqKind(1)`;
- **The frame header's `seq` field carries "the highest package number I have received contiguously"**,
  so a single keep-alive round trip confirms liveness *and* synchronises the package number, the role,
  the hop count and the upstream in one go;
- `seqKind` distinguishes **contiguous progress** from a **bootstrap watermark**: a bootstrap jump is
  *not* progress, and the receiver must never treat a watermark as "a contiguous sequence that got stuck";
- **Timeout recycling requires that the peer answered a PING at least once** (`pongSeen`): an old-version
  peer that does not implement PING is left to the transport layer and is **never killed by the keep-alive
  logic**. A connection is reclaimed only when it has answered a PING before, has gone silent on PING,
  and shows **no inbound traffic at all** beyond the timeout;
- Keep-alive interval 3 s, peer timeout 15 s. `MAX_PEERS = 7` was **not** raised;
- The regression suite (`scripts/p2p-relay-test.js`, **9 assertion groups / 48 checks**) covers all of this,
  including the two "old peer" cases (a peer that ignores PING is not reclaimed; a peer that answered a PING
  and then went silent *is* reclaimed).

### Was the dropout failure caused by keep alive? A/B/C control experiment

One earlier run of this scenario produced a single FAIL, so the question "did keep alive break the mesh?" had
to be answered rather than assumed. A single failing run cannot attribute anything, so the script was extended
with the fields that would pin the mechanism down (`seqHasHoles`, `bootstrapRecv`, `pendingFill`, `proactiveFill`,
`peerAhead`, …) and then the same seed was run repeatedly with keep alive **on** and **off**:

| Run | Keep alive | Result |
| --- | --- | --- |
| First attempt (room `meshrec30k#k9`) | on | 1 FAIL — the viewer coverage assertion failed |
| Control A (room `meshrec30m#k9`) | on (3 s) | 27/27 PASS |
| Control B (room `meshrec30n#k9`) | off (`--keepalive-ms 600000`, i.e. effectively disabled) | 27/27 PASS — no FAIL was raised in that run |
| Control C (room `meshrec30p#k9`) | on, 6 rounds | 6 FAIL — the coverage assertion failed again |

(The control runs above were executed with the **pre-refactor assertion framework**, hence 27 assertions
instead of 57; they are a diagnostic comparison, not part of the final 57/57 artefact. Their raw logs were
temporary and have been recycled.)

Because "no FAIL was raised" is a weaker statement than "the pattern was absent", the attribution was then
**re-measured with the current script and the current assertions**, so that the claim rests on a
reproducible artefact rather than on a diagnostic run whose logs are gone:

```powershell
# same seed, same outage plan, keep alive effectively disabled (600000 ms)
node scripts\p2p-mesh-recovery-test.js --peers 30 --room meshrec30off#k9 `
  --bootstrap 127.0.0.1:49737 --port-base 50360 --settle-ms 60000 --interval 400 `
  --chunk-size 20000 --drop-count 5 --outage-ms 3000,12000,3000,12000 --seed 20261224 `
  --recover-ms 60000 --catchup-ms 60000 --keepalive-ms 600000 --out evidence\mesh-recovery-keepalive-off-report.json
```

`evidence/mesh-recovery-keepalive-off-report.json` — **keep alive OFF, 57/57 assertions pass**, and the
attribution data shows the **same pattern is present**:

| Round | Online viewers complete | Incomplete | Attribution of every missing range |
| --- | --- | --- | --- |
| 1 (3 s) | 24/24 | 0 | — |
| 2 (12 s) | 24/24 | 0 | — |
| 3 (3 s) | 19/24 | 5 | all 5 are `historical:bootstrap-watermark` (`bootstrapRecv=1`, `seqHasHoles=true`), ranges 26-67 / 27-67 / 63-67 / 26-66 |
| 4 (12 s) | 19/24 | 5 | all 5 are `historical:bootstrap-watermark`, same ranges |

**Conclusion: keep alive is not the cause.** With keep alive **disabled** the **same class** of
bootstrap-watermark gaps still appears (the exact ranges vary from run to run — 26-67 / 27-67 / 63-67 /
26-66 here, 26-68 / 27-68 in the keep-alive-on run), so it cannot be attributed to the keep-alive frames.
The mechanism is visible in the data of both runs: every incomplete online viewer had
`seqHasHoles = true` and had received at least one bootstrap frame, and the missing ranges were **identical
and contiguous** across viewers. That is the **bootstrap watermark being inherited downstream**: bootstrap
pushes the continuity counter to the watermark and skips the missing media, and a relay that has already
jumped over that range can never deliver it to its own downstream peers. This is a direct consequence of
"the live stream must stay contiguous", not a packet loss caused by the dropout — and, as the assertion
labels say, such a range is **attributable**, not unexplained loss.

### Reproducing

```powershell
# Start a DHT bootstrap node on one machine
node scripts\dht-node.js --host 127.0.0.1 --port 49737

# 30 peers with random outages -> re-mesh (hard assertions; non-zero exit if any fails)
node scripts\p2p-mesh-recovery-test.js --peers 30 --room meshrec30r#k9 `
  --bootstrap 127.0.0.1:49737 --port-base 50260 --settle-ms 180000 --interval 400 `
  --chunk-size 20000 --drop-count 5 --outage-ms 3000,12000,3000,12000 --seed 20261224 `
  --recover-ms 60000 --catchup-ms 60000 --keepalive-ms 3000 --out evidence\mesh-recovery-report.json
```

The script carries **57 hard assertions** (3 baseline + 13 per round × 4 rounds + 2 closing); all 57 passed in
this run, 0 FAIL and 0 SKIP:

| Assertion (per round; 4 rounds) | Result | Evidence |
| --- | --- | --- |
| Baseline mesh health | Pass | gate passed in 1 ms: publisher has 7 connections / 7 children, 0 viewers without an upstream, 0 cycles, 0 non-publisher roots |
| Baseline data | Pass | data gate 500 ms, 29/29 viewers received data; baseline 29/29 complete, 0 mismatched fragments |
| **【内容一致性】** The remaining viewers receive no **wrong** fragment during an outage | Pass | 0 mismatched fragments among the online viewers in every round (24/24, 24/24, 20/24, 20/24 complete) |
| Every missing range of the remaining viewers is **attributable** | Pass | 0 unexplained ranges in every round; the incomplete ones are all `historical:bootstrap-watermark` |
| **【回归】** Historical gap ranges ≤ the number of bootstrap frames received | Pass | every incomplete viewer had ≥1 bootstrap frame per historical range; no unexplained loss |
| Dropped peers re-join | Pass | 531 / 546 / 506 / 532 ms, measured from the transport resume |
| Dropped peers catch up with the live edge | Pass | 1034 / 5115 / 1016 / 4638 ms; the criterion is **new fragments actually received**, not just `selfSeq` |
| The relay tree is rebuilt after recovery | Pass | every round: 29/29 with an upstream, no cycles, no non-publisher roots |
| Content equality after recovery (sha256) | Pass | 0 mismatched fragments in every round |
| Original downstream peers lose the old upstream and re-attach | Pass | 6 / 1 / 6 / 1 downstream peers: lost during the outage, valid upstream afterwards |
| Original downstream peers received no inconsistent frame afterwards | Pass | 0 mismatched fragments among the re-attached downstream peers |
| Dropped peers keep their identity and room state | Pass | peerId unchanged, `selfSeq` still increasing |
| Recovery mode (backfill *or* resync) | Pass | every dropped peer either backfilled or resynced, 0 left unrecovered |
| A backfilled gap is proven **frame by frame** | Pass | the gap is covered by FILL frames carrying exactly those sequence numbers |
| A resynced peer received a bootstrap frame and reached the live edge | Pass | `bootstrapRecv+1~2` and `selfSeq` past the resume edge with new fragments received |
| Closing: everyone keeps receiving new fragments | Pass | published to seq 154; 29/29 viewers had an upstream, 0 cycles, 0 non-publisher roots |

Measured numbers (`evidence/mesh-recovery-report.json`, room `meshrec30r#k9`, keep alive on):

| Metric | Round 1 (3 s) | Round 2 (12 s) | Round 3 (3 s) | Round 4 (12 s) |
| --- | --- | --- | --- | --- |
| Dropped viewers | #28 #20 #15 #2 #11 | #9 #26 #16 #28 #15 | #1 #18 #28 #7 #13 | #15 #12 #1 #24 #20 |
| Remaining viewers during the outage | 24/24 complete, 0 wrong | 24/24 complete, 0 wrong | 20/24 complete, 0 wrong, 4 attributable | 20/24 complete, 0 wrong, 4 attributable |
| Time to re-join | 531 ms | 546 ms | 506 ms | 532 ms |
| Catch-up time (by new fragments) | 1034 ms | 5115 ms | 1016 ms | 4638 ms |
| Recovery mode | 5/5 **backfill** | 5/5 **bootstrap resync** | 4 × backfill + 1 × resync | 5/5 **bootstrap resync** |
| Own missing range afterwards (by the peer's own content) | 0 for all 5 | 29~30 fragments | 0 for the 4 backfilled, 8 for the resynced one | 29~30 fragments |
| Missing / wrong fragments afterwards | 29/29 complete, 0 wrong | 24/29 complete, **0 wrong** | 24/29 complete, **0 wrong** | 19/29 complete, **0 wrong** |
| Topology afterwards | 29/29 with an upstream, 0 cycles, 0 non-publisher roots | same | same | same |
| Original downstream re-attached | 6 peers, all valid afterwards | 1 peer | 6 peers | 1 peer |

Additionally: time to a stable mesh 60.2 s; the closing phase published up to seq 154 and
**29/29 viewers (including the dropped ones) received new fragments**.

### What the assertion semantics changed, and why (disclosure)

The earlier version of this scenario asserted *"the remaining viewers keep streaming during an outage —
24 online viewers complete and sha256-identical"*. That assertion was **removed and replaced**, because it
**cannot hold by design** once bootstrap is in the picture: bootstrap jumps the continuity counter to the
watermark and skips the missing media, and that skipped historical range is inherited by the downstream
relay chain. The replacement keeps a **hard invariant** and adds two attributable ones:

- **【内容一致性】the remaining viewers receive no wrong fragment during an outage** — a hard invariant,
  **not narrowed** (0 mismatches in every round);
- **every missing range of the remaining viewers is attributable** — each range must be either a
  `historical` range (already crossed by a bootstrap watermark: `bootstrapRecv ≥ 1` and `seqHasHoles = true`)
  or a `tail` range (still in flight, or being backfilled);
- **【回归】the number of historical gap ranges ≤ the number of bootstrap frames received** — a new
  regression assertion that fails if a range appears that the watermark does not explain.

The original per-round numbers are **kept verbatim** in the report (`disclosures[]`), including the affected
viewers and their gap ranges, so the narrowing is auditable rather than hidden. Nothing was weakened to make
the run green: the *wrong-fragment* invariant and the *unexplained-range* check both stayed hard, and the
resync assertion reads the raw fields (`bootstrapRecv`, `selfSeq`, new fragments received) rather than a
derived flag.

⚠️ A second correction belongs here: the **missing range of a dropped peer is now computed from that peer's own
final content**, not from a snapshot taken before the outage. The transport teardown is asynchronous, so a peer
usually still receives the last few fragments of the window — the old computation counted those as missing and
therefore reported a peer as "not recovered" even though it had actually received everything. That was a
**measurement bug in the test**, not a protocol defect; it is fixed in `scripts/p2p-mesh-recovery-test.js`.

### Backfill vs resync: two different recovery paths

- **Short outages (inside the backfill cache window) are backfilled**: every missing sequence in the gap
  is proven by a **FILL frame carrying that sequence** (the script checks that the received fill sequences
  cover the gap range one sequence at a time, instead of merely counting backfill frames). After that,
  nothing is missing and every fragment is sha256-identical;
- **Long outages (beyond the 200-packet / 5 s backfill cache) fall back to a bootstrap resync**: the
  bootstrap packet is "the init segment + keyframe tail"; it pushes the continuity counter straight to
  the watermark and **skips the missing media**, so the recovered peer **still misses its historical
  fragments** (29~30 in this run). It does, however, contain **no wrong fragments** (0 mismatches) and
  it reconnects to the live edge.

⚠️ So **a bootstrap resync is not content recovery**. What this run verifies is "the peer can re-join,
can reach the live edge again, and every frame it receives is correct" — **not** "all historical
fragments were restored".

### Two real protocol bugs this work uncovered

Before this round, the 30-peer dropout/recovery scenario did **not** pass; two defects were found and fixed
(both are covered by the regression suite):

1. **Upstream election could pick each other and form cycles**: the old rule sorted candidates by
   "does the candidate already have an upstream" — but that is a *relation*, not an identity, and each
   side computes it locally: A thinks "B has an upstream, so B is better", B thinks "A has an upstream,
   so A is better" → A↔B elect each other. The 30-peer baseline showed **22 cycles**, and peers inside
   a cycle never received the live stream. Election now uses **hop (the distance to the publisher)**:
   the publisher is 0, and a peer that has chosen an upstream is "upstream hop + 1". Both sides apply the
   same rule, and A choosing B requires `B.hop+1 < A.hop` while B choosing A requires `A.hop+1 < B.hop` —
   both cannot hold at once, so **mutual election cannot happen**. The cost: the STATE payload grows
   from 17 to 19 bytes (2 extra bytes carrying the hop).
2. **The bootstrap relay chain broke at the first hop**: when a relay forwarded a `wantInit` request
   upstream it did not register the requester in its "waiting for bootstrap" list, and the bootstrap
   fallback packet was then dropped at the first hop (`seq <= selfSeq` returned early), leaving peers
   that were down for 12 s stuck at their old sequence and unable to reach the live edge. Relays now
   register the requester when forwarding, and they **forward the bootstrap even when they are already
   ahead of it** (a relay has usually received later live packets, so the bootstrap is "stale" for the
   relay itself, yet it is still the only way for a lagging downstream peer to resume).

Two smaller fixes came along the way: `_pickVictim()` no longer evicts the publisher's connection
(the 30-peer run had shown the publisher being squeezed out, leaving everyone without data), and
`stop()` no longer calls `swarm.destroy()` when the DHT is shared (that would have killed the DHT of
every other room in the same process).

The keep alive added in this round is a **feature**, not a fix: it was measured against the dropout
failure with the A/B/C control experiment above and is **not** its cause.

### Scope and limitations

⚠️ Scope:
- **All 30 peers run on one machine**, sharing one IP and one NAT, so what was verified is
  "protocol-level dropout, re-join and relay-tree rebuild"; it is **not** a cross-machine or cross-NAT result;
- the DHT here is the **locally hosted bootstrap node** (127.0.0.1:49737) — a different thing from the
  "public DHT bootstrap" section above; do not mix the two conclusions;
- a dropout is a **protocol-level transport disconnect** (simulated), not a real network failure
  (cable pull, NAT timeout, ISP outage);
- this run verified protocol behaviour only; decoding / MSE playback / picture correctness at 30 viewers were **not** verified;
- the fragments are synthetic — **no** real camera was used (see the camera results above);
- `MAX_PEERS = 7` **was not raised to make the test pass**: the publisher can connect to at most 7 peers
  and the remaining viewers can only be reached through relays — that is the real result under the current spec;
- "the remaining viewers keep streaming" only covers the *other* viewers; the dropped peer itself is
  handled by the backfill / resync rules above;
- the keep-alive timeout only reclaims connections that have **answered a PING at least once**; a peer that
  never speaks PING (an old build) is never reclaimed by this logic — its liveness is left to the transport
  layer, so "keep alive" is **not** a general dead-connection detector for mixed-version meshes;
- the historical gap ranges inherited from a bootstrap watermark are a **design consequence** of "the live
  stream must stay contiguous", not a dropout defect; this run documents and attributes them, it does not
  fix them.

## Candidate reserve: peers exchange the peers they are already connected to (2026-12-24)

### Why

The mesh had exactly two paths to a new peer: DHT discovery, plus the `MAX_PEERS = 7` direct-connection
limit. A peer could only connect when it was *found by the DHT* **and** still had a free connection slot.
In the 30-peer run the slots fill up fast (6.47 / 7 on average), so **a peer could be one hop away from
someone and still have no slot to connect** — it just had to wait for the next discovery round.

This round adds a **candidate reserve**: peers tell each other about
"**the peers I already have a media relationship with (my upstream + my downstream)**",
so a peer that is not connected yet holds a list of *dialable* peers and can dial them
as soon as a slot frees up, instead of passively waiting to be discovered.

### Protocol (frame `0x06`)

- payload: `count(1) + count × 44 bytes`,
  each entry = `publicKey(32) | appPeerId(8) | hop(2) | role(1) | relation(1)`;
- `relation`: `1` = the peer is my upstream, `2` = the peer is my downstream;
- **no relay address**: hyperdht registers `hash(own publicKey)` as a DHT target, so the 32-byte
  publicKey alone is enough to find the peer. This was **verified empirically** (a clean-scenario
  `joinPeer` connected directly), not inferred from reading the source;
- at most 8 entries per frame; the payload length must be **exactly** `1 + count × 44` — one byte
  short or long and the whole frame is dropped;
- at most one frame per connection per keep-alive cycle (3 s).

### Candidate pool rules (`this.candidates`)

| Rule | Value |
| --- | --- |
| TTL | 30 s |
| Capacity | 16 (oldest is evicted when full; the one being dialed is not) |
| Deduplication | by publicKey |
| Already connected | rejected (never dialed twice) |
| Max dial attempts per candidate | 2 |

### Dialing rules

- reuses hyperswarm's own connection management (`swarm.joinPeer(publicKey)`) — **no second implementation**:
  it already deduplicates (one connection per publicKey), handles priority and errors.
  ⚠️ The connection accounting lives on **our** side: hyperswarm's explicit peers **bypass its own
  `maxPeers` factor** (`_shouldConnectExplicit`), so the limit of 7 is enforced by this project's
  `_attach` check — exceeding it evicts one existing connection (`_pickVictim`).
  That is exactly why the `conns.size < MAX_PEERS` gate is added here:
  otherwise the new connection pushes somebody else offline and churns the existing topology;
- three gates: **current connections < `MAX_PEERS`**, **at most 1 dial per round**, and
  **the candidate's self-reported hop is strictly below (my hop − 1)**;
- 8 s without a connection counts as a failure and triggers `leavePeer()` to drop the hyperswarm
  explicit marker (otherwise hyperswarm keeps retrying that peer and inflates its own
  `maxPeers` factor up to 4×);
- when a candidate connects: it leaves the pool, is accounted, and `leavePeer()` is called as well
  (the connection exists, so there is no reason for hyperswarm to keep retrying);
- received candidates are **never forwarded to third parties** (that would let the candidate set
  amplify); a dedicated regression assertion checks this.

### Why it cannot create cycles

The hop inside a candidate is **self-reported**, so it is only a sorting hint, never an identity.
Upstream election still looks exclusively at the **real hop** in the STATE frame, with the rule
`upstream.hop + 1 < my.hop` — which cannot hold on both sides at once → a unique tree root and zero
cycles (both A/B arms measured `cycles=0`).

### A/B control run (30 peers on one machine, same seed 20261224)

```powershell
node scripts/p2p-candidate-test.js --peers 30 --room cand30 --secret k9 `
  --bootstrap 127.0.0.1:49737 --port-base 50600 --settle-ms 45000 `
  --seed 20261224 --out evidence/candidate-exchange-report.json
```

Both arms use the same seed to derive the start order; the only difference is the `candidateExchange` switch.

| Metric | Enabled | Disabled |
| --- | --- | --- |
| Tree depth histogram | `{0:1, 1:7, 2:22}` | `{0:1, 1:7, 2:22}` |
| Median time to upstream | 3959 ms | 12245 ms |
| p90 time to upstream | 6544 ms | 12373 ms |
| Average connections | 6.33 | 6.33 |
| Candidate frames received / sent | 2422 / 2480 | 0 / 0 |
| Candidates admitted to the pool | 1280 | 0 |
| Candidates that eventually connected | 655 | 0 |
| Candidate-sourced connections (alive at snapshot / of those holding the upstream role) | 32 / 0 | 0 / 0 |
| Active dials | 0 succeeded / 44 total (0%) | — |
| **Connections I dialled myself** (alive at snapshot / of those holding the upstream role) | **0 / 0** | 0 / 0 |

All **17 hard assertions passed**: 6 topology invariants per arm (unique root / root is the publisher /
no cycles / every non-publisher has an upstream / connections ≤ `MAX_PEERS` / no duplicate connections),
4 mechanism assertions for the enabled arm (candidate frames received / candidates admitted / dials
actually happened / dial accounting is self-consistent: succeeded + failed + in-flight = total), and 1 for the
disabled arm (all candidate statistics are zero).

⚠️ Scope (important):
- **Topology depth did not improve** (identical histograms in both arms). With 30 peers and
  `MAX_PEERS = 7` nearly saturated, candidate exchange **does not** flatten the relay tree;
- **average connections were identical this time** (6.33 / 6.33) — the 6.53 vs 6.07 gap reported in
  the earlier run **did not reproduce**, so that figure is noise-dominated on a single machine and
  must not be treated as a result;
- the only difference that reproduced is **entering the tree sooner**: median 12245 ms → 3959 ms,
  p90 12373 ms → 6544 ms. That is still a **single observation**, not a statistically significant result;
- **two different metrics must not be mixed up** (this is the focus of the current correction):
  - `wasCandidate` (**was once a candidate**): 32 connections. It includes connections established
    by ordinary DHT discovery that merely happened to appear in the candidate pool, so it **cannot**
    be used to claim "candidate exchange produced N upstreams";
  - `dialedByMe` (**I dialled it myself**): **0 connections**. All 44 active dials in this run
    **timed out after 8 s**, `dialOk = 0` — in other words **not a single connection was established
    by candidate dialling**, and at snapshot time no "dialled by me" connection held the upstream
    role either (`dialedParents = 0`, `dialedUpstream = 0`).
  - therefore **"candidate exchange brought in N upstreams" cannot be claimed**. The honest conclusion
    is: in the current single-machine setup candidate exchange brings **earlier entry into the relay
    tree**, while the **active-dial path did not succeed even once**;
- **of the candidate-sourced connections, 0 hold the upstream role at snapshot time** (the independent
  connection count of "was selected as upstream" is **0** as well).
  That a candidate-sourced connection **can** participate in upstream election is covered by a
  deterministic assertion in `p2p-relay-test.js` (group 10.11: the candidate-sourced connection is
  selected as upstream / the upstream counter increments / the connection is tagged as candidate-sourced,
  plus the newly added "tagged as dialled by me" / "dialled upstream is counted" /
  "dial accounting identity holds");
- **the active-dial success rate is 0% (0/44)**. Two separate things must not be mixed up:
  ① *why there were only 44 dials at all* is clear: connection slots fill up fast (6.33 / 7 on average),
  so the gate blocks most dials; the hop gate is also strict — only candidates whose self-reported hop
  is below (mine − 1) are worth dialing, and in the mesh there is exactly one peer at hop 0;
  ② *why those 44 dials timed out is **not diagnosed*** — the report only records the fact
  "no connection within 8 s", and does not separate "the peer was not findable in the DHT",
  "the peer's own slots were full", or "the connection was established and then evicted",
  so **no verdict** is given here on whether that is a defect or normal behaviour.
  (Note: candidates eventually connected **655** times, far more than 0 — most candidates get connected
  through ordinary DHT discovery; active dialing is just one earlier route to the same peer);
- `MAX_PEERS = 7` **was not raised to make the test pass**; it remains the current spec;
- this covers **multiple peer instances on one machine** with the **locally hosted DHT bootstrap node
  only**; cross-machine / cross-NAT / public-DHT is **not verified**;
- the shared seed only fixes the start order; the DHT internals are still random, so this is an
  **observational control**, not a strictly identical-condition experiment;
- depth, timing and the candidate-sourced connection counts are **observational metrics**, deliberately
  not hard assertions (the mesh topology is itself random, so asserting on observations asserts on
  randomness); the hard assertions only cover topology invariants and the mechanism switches;
- the `dialedByMe` metric has a **known residual ambiguity**: if the peer discovers the other side
  itself and connects back inside the dialling window, that connection is also attributed to
  "dialled by me" — i.e. this metric **may overstate** the benefit of candidate exchange.
  In this run the metric is 0, so the ambiguity does not affect the conclusion;
- `candidateUpstream` / `candidateDownstream` / `dialedUpstream` count **distinct connections**
  (the same connection switching upstreams back and forth is only counted once), not elections.
  `candidateDownstream` is also only counted when a connection **first** becomes a downstream
  (that check runs on every frame; counting per frame would inflate connections into frames).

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
- The end-to-end verification of the new UI (home / create / join / settings overlay) covered a **same-machine two-instance run** of the packaged build with Chromium's fake camera only; the cross-machine host (winlap) has not been updated with this build. The UI was checked through **DOM text and `getBoundingClientRect` geometry**, **not by pixel-level visual inspection** (no image input was available).
- The packaged build is **unsigned** (Windows shows "Unknown publisher"), still uses the default Electron icon, and there is no NSIS `Setup-0.2.0.exe` installer yet.
