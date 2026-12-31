# hecate-app

A prototype of the hecate live-streaming app. The 2022 prototype ran on vue-cli 5 + Electron 13; in 2026-12 it was migrated to **Vite 8 + Electron 45 + Vue 3.5**. The transport layer moved from "relay through a web service" to **P2P (hyperswarm + hyperdht)**: media fragments are written by the main process straight onto the hyperswarm peer connections of the same topic, without any http/flv server in between. The payload format keeps the approach proven in practice — **MediaRecorder → WebM framing → MediaSource (MSE)**.

![hecate-app window](screenshots/Screenshot-hecate-main-en.jpg)

> 中文版本：[README.zh-CN.md](README.zh-CN.md)

![hecate-app window](screenshots/Screenshot-hecate-main-cn.jpg)

## Features

- **Publish or watch, never both** — one window, one role, enforced by the view state machine.
- **P2P transport** — media fragments go straight to the hyperswarm peers of the room topic; no http/flv server in between.
- **Six-character room codes** — Crockford base32, shareable as an invite link.
- **Late join** — a viewer arriving mid-stream starts at the most recent keyframe cluster.
- **Viewer-to-viewer relaying** — viewers relay to each other, so the publisher is not the only source.
- **Viewer danmaku** — a short message from a viewer scrolls across the stage of the other viewers in the room (P2P only).
- **English / Chinese interface** — switchable in the settings overlay, applied immediately.
- **Light / dark theme** — or follow the system setting; switchable in the settings overlay, applied immediately.
- **Frameless native window** — custom title bar, drag region, self-drawn resize edges, minimize / maximize / close.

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

## Usage

### Views

| View | What it shows |
| --- | --- |
| **home** | Two role cards: *Create a room* / *Join a room*, plus a one-line note that only one role can be active at a time |
| **publish** | The room code, a copy-invite-link button, the connected-peer count, the local camera preview, *Start streaming* / *Stop streaming* and *End and return* |
| **watch** | The room-code input, then the remote stream with *Mute* / *Leave room*, plus the live status line |
| **settings overlay** | Bootstrap nodes, local DHT port, the "behind a firewall" switch, the interface language, the theme, the currently effective values with their source, and *Save* / *Restart to apply* |

The settings overlay is a floating layer inside the page body, not a fourth view — opening it never unmounts the room and never interrupts the running stream.

### Create a room and publish

1. On the home screen pick **Create a room**; the app generates a six-character room code.
2. **Copy invite link** copies `hecate://<code>` for the viewers.
3. The local camera preview appears: **Start streaming** begins publishing, **Stop streaming** stops it without leaving the room, **End and return** leaves the room and returns to the home screen.
4. The connected-peer count shows how many viewers the room currently sees.

### Join a room and watch

1. Pick **Join a room** and type the six-character code (a `hecate://` link is accepted as well).
2. The status line tells you whether the channel is open, media has arrived or the stream is playing (see below).
3. The remote stream plays in the video stage; the stage toolbar offers *Mute* and *Leave room*.

### Danmaku (viewer chat)

In a P2P room every viewer can send a short message that scrolls across the stage of the other viewers. Click **Say something…** in the bottom-left corner of the stage, fill in a nickname and a message, then press **Send** (or Enter). The nickname is remembered in `localStorage` under `hecate.nick`.

The stage toolbar carries a danmaku switch: one button turns the danmaku off and on again. Switching it off only hides the danmaku on screen — messages are still received and can still be sent; the choice is kept in `localStorage` under `hecate.danmaku`.

The danmaku rides on the same relay tree as the media but on its own frame type, so it never disturbs the video stream and a lost danmaku never opens a media gap. The limit is 5 messages per 10 seconds, and the interface says so when you are too fast. The WebSocket fallback transport does not support danmaku — the interface states that explicitly instead of failing silently.

**Mixed-version rooms**: the danmaku frame type did not exist in 0.3.7, and an old node silently drops such a frame (no display, no relay). A node that supports danmaku announces it in the capability bits of its state frame, so a current node only sends danmaku frames to peers that announced support — instead of "I sent it and nobody received it". When no peer in the room announces support, the send is rejected explicitly and the interface says *No node in this room supports chat (others may be on an older version)*. Video playback is completely unaffected. Details: [docs/protocol.md](docs/protocol.md).

### Room codes

Six characters from Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ` — no `I`/`L`/`O`/`U`), generated with `crypto.getRandomValues`; 32⁶ ≈ 1.07 billion combinations. `normalizeRoomInput()` strips whitespace and a `hecate://` prefix and upper-cases six-character codes, so a hand-typed `audpbg` matches `HECATE_ROOM_ID=audpbg`; a `#secret` suffix is never case-folded. Details: [docs/ui.md](docs/ui.md).

### Settings

| Setting | Environment variable | Default |
| --- | --- | --- |
| Bootstrap nodes | `HECATE_DHT_BOOTSTRAP` | empty = hyperdht's built-in public nodes |
| Local DHT port | `HECATE_DHT_PORT` | empty = auto |
| "Behind a firewall" | `HECATE_DHT_FIREWALLED` | off |
| Interface language | — | English |
| Interface theme | — | Light |

Values are resolved in exactly one place (`resolveSettings()` in `src/main/settings.js`), highest rank first: **external** (environment variables injected at launch) → **settings** (saved in the overlay; an explicitly empty value counts as saved) → **config** (`hecate.config.json` next to the app) → **default**. Every item shows where its effective value comes from.

The DHT settings **apply after a restart** (the DHT is a lazily created, process-wide singleton); the interface language and the theme apply **immediately** and are stored in the renderer's `localStorage` (`hecate.lang`, `hecate.theme`).

### Theme

The interface ships **light**. In the settings overlay you can switch to **Dark**, or to **Follow system**, which follows the operating system's light/dark setting live. The choice is remembered and applies immediately — no restart, and a running stream or playback is not interrupted. Details: [docs/ui.md](docs/ui.md).

### Viewer status line

| State | Meaning |
| --- | --- |
| *Connected, waiting for stream data…* | The `MediaSource` channel is open — **this does not mean media arrived** |
| *Media received, waiting to play…* | At least one non-empty media fragment has been appended |
| *Playing the live stream* | The browser actually decoded and is playing (`<video>` fired `playing`) |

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
src/main/p2p-chat.js       danmaku protocol: payload encode/decode, validation, rate limiting, three LRU de-duplication tables
src/main/p2p-diag.js       join stage-timing instrumentation (off unless HECATE_P2P_DIAG=1)
src/main/webm.js           WebM framer: locate Cluster boundaries and keyframes, cut the init segment
src/main/settings.js       user settings in the userData dir: bootstrap / DHT port / firewalled, with one single resolution point
src/preload/preload.js     preload (CommonJS, depends on electron only)
src/renderer/              Vue renderer
src/renderer/App.vue       view state machine (home / publish / watch) + the settings overlay
src/renderer/components/AppIcon.vue       inline SVG icon set (offline, no icon font / CDN)
src/renderer/components/BroadcastVideo.vue  the video stage (publisher preview / viewer playback)
src/renderer/components/DanmakuLayer.vue    the danmaku layer (scrolling lines + the input row)
src/renderer/assets/styles.css            the design system ("A minimal white")
src/renderer/assets/hecate-icon.svg      the application icon (one design source, shared by the renderer and the packaged exe)
src/renderer/lib/roomcode.js              6-character room codes (Crockford base32) + normalization
src/renderer/lib/i18n.js                 interface dictionary (en / zh) + the reactive language state
src/renderer/lib/theme.js                light / dark / follow-system theme + the reactive theme state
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
scripts/p2p-chat-test.js           danmaku test (101 hard assertions: protocol unit + in-memory tree routing + real multi-peer mesh + mixed-version mesh)
scripts/settings-priority.js    settings-priority self-test (20 assertions: default / empty-overrides-config / settings-first / external-first)
scripts/ui-cdp.js               drive the window over CDP for UI checks (rendered text / click / fill / geometry / screenshot)
scripts/pixel-probe.js          sample real pixel colours out of a CDP screenshot (decodes the PNG in-process)
scripts/contrast-check.js       WCAG contrast self-test for both palettes (non-zero exit when a pair is too low)
scripts/contrast-pairs.js       pairwise check: no text may be harder to read in dark than in light
scripts/text-contrast-pixels.js measure the rendered contrast of a selector straight from the pixels
scripts/i18n-check.json         CDP regression sequence for the language switch (37 steps)
scripts/theme-check.json        CDP regression sequence for the theme switch (default / dark / follow system / persist)
```

## Documentation

The README covers what the app is and how to use it. Everything about the internals and the development work lives under [`docs/`](docs/README.md):

| Document | 中文 | What it covers |
| --- | --- | --- |
| [UI implementation details](docs/ui.md) | [中文](docs/ui.zh-CN.md) | Frameless window, icon pipeline, settings resolution, i18n layer, light/dark theme, status state machine |
| [P2P live pipeline and relaying](docs/protocol.md) | [中文](docs/protocol.zh-CN.md) | Frame layout, relay tree, room authentication, WebM framer |
| [DHT bootstrap nodes](docs/dht-bootstrap.md) | [中文](docs/dht-bootstrap.zh-CN.md) | Public vs self-hosted bootstrap, LAN fast path, join-stage timing |
| [Keyframes, clusters and the media cache](docs/keyframes-and-cache.md) | [中文](docs/keyframes-and-cache.zh-CN.md) | Measured GOP, cluster vs keyframe, late-join tail, cache window and what shortens the wait |
| [Configuration and tooling](docs/configuration.md) | [中文](docs/configuration.zh-CN.md) | Environment variables, config file, automation hooks, GUI-less checks |
| [Verification results (2026-12-24)](docs/verification.md) | [中文](docs/verification.zh-CN.md) | Cross-machine runs, 30-peer mesh, dropout/recovery, candidate reserve, evidence hashes |
| [Troubleshooting and known limitations](docs/troubleshooting.md) | [中文](docs/troubleshooting.zh-CN.md) | Failure modes seen in practice and what is still unverified |
