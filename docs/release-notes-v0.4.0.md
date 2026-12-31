# hecate v0.4.0 Release Notes

**Version:** `0.4.0` (`package.json` / `package-lock.json`)
**Baseline:** the previous published tag was `v0.3.7`. The delta below is
**`v0.3.7 → v0.4.0`**.
**Date:** 2026-12-31
**State:** the feature work (`e65ba88` *feat(chat): 弹幕功能 + 混版本能力位（STATE bit6）*,
`5a93788` *chore(release): 版本号升到 v0.4.0*) plus the UI fixes below are committed on
`main`, tagged `v0.4.0`, and built by **GitHub Actions** into a Windows NSIS
installer and macOS dmg, published as a GitHub Release.

- **Distribution:** `.github/workflows/release.yml` triggers on the `v0.4.0` tag (and
  supports `workflow_dispatch`), builds on `windows-latest` and `macos-latest`,
  and uploads all artifacts to the GitHub Release page.
- **Code signing:** none — the installers are unsigned.

---

## Highlights

### Viewer danmaku — a short message from a viewer scrolls across the room

A viewer can type a message that scrolls across the stage of the other viewers in the room.
It rides on the **same relay tree as the media**, but on **its own frame type**, so it never
interferes with the video stream and a lost danmaku never opens a media gap.

**Protocol — `0x0b FRAME_CHAT`** (the constant lives in the new `src/main/p2p-chat.js` and is
re-exported by `src/main/p2p.js`):

| Item | Value |
|---|---|
| Frame-header `seq` | **always 0** — the danmaku never touches `selfSeq` / `recvHigh` / `outSeq` |
| Payload header | `originId(8) \| msgId(8) \| sentAt(u64BE) \| ttl(1) \| nickLen(1) \| textLen(u16BE)` — 28 bytes |
| Payload body | `nickname` (`nickLen` bytes) followed by `text` (`textLen` bytes) |
| Nickname limits | 24 characters / 64 bytes — clamped **on both sides**: the sender clamps before encoding, the receiver clamps again after decoding, so a peer that ignores the limit cannot push an oversized nickname into the room |
| Text limits | 100 characters / 400 bytes, truncated on a character boundary and never mid-codepoint — enforced on both sides, like the nickname |
| Maximum payload | 1024 bytes; a longer payload is **dropped**, not truncated |
| TTL | 64 hops by default, decremented on every hop; a frame arriving with `ttl = 0` is dropped |
| Sanitising | Control characters and `U+FFFD` are stripped from nickname and text before encoding |

The frame **does not consume a media sequence number**, does not trigger `FRAME_REQ` and does
not enter the backfill cache — so it cannot disturb the media stream's contiguity.

**Routing and de-duplication.** A sender forwards the frame **downward into its own
sub-tree** and **upward to `this.parent`**; a node that receives it from below sends it up, a
node that receives it from above fans it out downward. The downward fan-out deliberately
**does not exclude the connection the frame arrived on** — excluding it would make the
sender's own sub-tree never receive the message. Four separate LRU tables keep the room
consistent:

| Table | Size | Purpose |
|---|---|---|
| `delivered` | 512 | suppresses a second presentation of a message that travelled back up the tree |
| `upSent` | 512 | prevents a message from bouncing back down |
| `downSent` | 512 | prevents a repeated fan-out (going up does not consume a `downSent` slot) |
| `counted` | 512 | makes sure the same message is counted only once per node, even when it passes through several paths |

The upward direction uses `this.parent` only — never `_parentConns()`. The downstream set is
strictly `p.parentId === self`, which is more conservative than the media path's
`_pushTargets()`: a peer whose `parentId` is still empty receives nothing.

**Rate limiting.** A token bucket keyed by `originId`: **5 messages per 10 seconds, burst 5**.
Over-limit messages are dropped **before** forwarding, and the interface says so
(`You are sending too fast…`).

### Mixed-version rooms — an explicit capability bit instead of silent failure

`0x0b` is a **new** frame type, and a 0.3.7 node has no `FRAME_CHAT` branch — its frame
dispatch is an `if` / `else if` chain without a `default`, so a `0x0b` frame is **silently
dropped**: not shown, not relayed, no error, no disconnect. (The frame parser is type-agnostic
— it cuts frames by the length field in the header — so an unknown type never desynchronises
the byte stream.)

To turn that silent behaviour into an explicit one, a node that supports danmaku announces it
in the **capability bits of `FRAME_STATE` and of the keep-alive payload**:
`flags` bit6 (`0x40`, `STATE_FLAG_CHAT`), written to `STATE` payload offset 19 and to the
keep-alive payload offset 28 — the two paths carry the same semantics.

- A peer that does not announce the bit is treated as **"does not support danmaku"**, and
  danmaku frames are **not sent to it** — it would drop them anyway.
- **Unknown capability = "cannot send."** Only a peer that *explicitly* announced support
  (`peer.chatSupported === true`) receives a `0x0b` frame. The alternative — sending and
  letting it vanish — would create the exact illusion this mechanism exists to prevent.
- When the room has known peers and **none** of them announces support, the publish returns
  `unsupported` and the interface says *No node in this room supports chat (others may be on
  an older version)*.
- **Video playback is completely unaffected**: the danmaku frame carries `seq = 0` and never
  enters the media sequence system.
- **There is no protocol version handshake at all** — no node ever rejects another one
  because of its version.

Emulating a 0.3.7 node for tests: `P2PRoom({ chatCapable: false })` or the environment
variable `HECATE_CHAT_CAP=0` — it announces no bit and drops incoming `0x0b` frames exactly
like the old release (the drop happens **before** the router, so it does not pollute the
de-duplication tables).

### The danmaku layer in the interface

A new `src/renderer/components/DanmakuLayer.vue` is mounted inside the stage element of
`BroadcastVideo.vue`.

| Aspect | Behaviour |
|---|---|
| Entry point | A *Say something…* button in the **stage toolbar, immediately to the right of the danmaku on/off switch** (it used to float in the bottom-left corner of the picture, out of line with the toolbar) |
| Collapsing the input row | Three ways: the **×** button at the right end of the row, **Esc**, or clicking the toolbar button again (it is a toggle, reads *Close* and highlights while expanded). The draft is **kept** so an accidental close loses nothing |
| With the display switch off | The *Say something…* button **and** the input row are both hidden — there is nothing on screen to chat about, so the entry point goes away too |
| Nickname | Stored in `localStorage` under `hecate.nick`, trimmed to 24 characters (`maxlength="24"`) |
| Text field | `maxlength="100"`; Enter sends |
| Draft handling | The draft is cleared **only after** the main process confirms the send (`ok = true`); a rate-limited or failed send leaves the text in place so it can be edited and resent |
| Sending state | The button reads *Sending…*; the field and the button are disabled while the main process has not answered |
| Pointer events | The layer itself is `pointer-events: none`, so it never blocks the picture or the stage toolbar; only the input row receives mouse events |
| Text rendering | Vue text interpolation only — `v-html` is used nowhere, so a message from another node can never inject markup |
| Layout | 6 lanes × 24 px, starting 6 px below the top of the stage; the least recently used lane is chosen |
| Capacity | At most 30 danmaku on screen (the oldest is pushed out); the message list in memory is capped at 200 entries |
| Lifetime | 8.2 s per message, then it is removed |
| Animation | 8 s linear horizontal travel, driven by `100cqw` (container-query units) rather than `100vw`, because the stage is narrower than the window |
| Full screen | The danmaku layer stays **visible** in full screen; the input row and the entry button are on the full-screen hidden list (you cannot type in full screen) — the switch button stays visible **on purpose**, so the danmaku can still be turned off while watching full screen |
| Display switch | The stage toolbar carries a danmaku switch next to *Mute* / *Full screen*. Off = nothing is shown on screen; the messages are still received and can still be sent — this is a **display switch, not a mute**. The state is kept in `localStorage` under `hecate.danmaku` (default: on) |
| Transport support | **P2P only.** `chatCanSend` is `transport === 'p2p' && !!roomId`; in WebSocket mode the layer states *Chat is not available in WebSocket mode (P2P only)* and the send button stays disabled |

The layer also receives the danmaku of the publisher's own window — the filter is by room id
only, not by role. The parent pushes new messages into the **same** array in place, so the
layer watches the list with `deep: true`; without it the watcher never fires and not a single
danmaku would appear on screen. While the switch is off the layer clears the danmaku already
on screen (no leftovers drifting on) and stops adding new ones — the messages are still
received and still counted as seen, so switching back on does not release the backlog all at
once.

**The WebSocket fallback transport does not support danmaku**, because the viewer → server
direction of that link is a dead end. The interface states this explicitly
(`chat.wsUnsupported`) instead of failing silently.

---

## Fixes

- **The danmaku was pinned to the left edge on machines with Windows "animation effects"
  switched off.** The `prefers-reduced-motion: reduce` branch turned the travel into a static
  display at `left: 12px`, so several messages piled up on the same spot and the feature looked
  broken. The branch was **removed deliberately**: the danmaku is a **content stream**, not a
  decorative animation — pinned in the corner it would overlap itself and lose the meaning of
  "danmaku" (the same reasoning mainstream streaming applies).
- **The chat entry button was hard to find.** It floated in the bottom-left corner of the
  picture, out of line with the toolbar, so you had to look down for it. It now sits in the
  **stage toolbar, right next to the danmaku on/off switch**, and it disappears entirely when
  the danmaku display is off (and in full screen, where typing is not possible).
- **The input row could survive the display switch being turned off.** The switch now also
  collapses the input row, and the entry button refuses to open it while the display is off —
  otherwise the row would pop up the moment the switch was turned back on.
- **There was no way to collapse the input row once opened.** Clicking *Say something…* a
  second time did nothing. It is now a toggle (*Close* while expanded), and a **×** button
  plus **Esc** also collapse the row — the draft is kept.
- **Per-peer bandwidth numbers wrapped inside the peer panel.** With a pair like
  `↑ 7.701 kbps` / `↓ 1.273 Mbps`, the rate block broke into two lines (row height
  29 → 47 px). `.stage-peer-row` and every child are now `white-space: nowrap`,
  the panel widened from 400 to 460 px, with `overflow-x: auto` as a fallback.

---

## Verification

### Protocol and routing — `scripts/p2p-chat-test.js`

**101 hard assertions in four groups, re-run today on this tree: 101 passed, 0 failed**
(report: `evidence/chat-report-rerun.json`; the original run of the same day is
`evidence/chat-report.json`).

| Group | Assertions | What it covers |
|---|---|---|
| **A** — protocol unit tests | 39 | round-trip, truncation, control-character scrubbing, receive-side length clamping, TTL rewriting, the rate limiter, LRU eviction |
| **B** — in-memory tree simulation | 26 | the real `ChatRouter`: one message reaches every node exactly once, the frame count stays bounded (no loops), the rate limiter admits only 5 of 20 messages; plus seven capability-bit cases (a mixed-version publish still succeeds, an incapable downstream receives nothing, an incapable peer is still counted as skipped, an all-incapable room answers `unsupported`, an `unsupported` message reaches no node, having no peers at all is not a failure) |
| **C** — real multi-peer mesh (4 peers) | 21 | the topology is verified before the assertions run: every danmaku reaches the whole tree, `selfSeq` never moves, the gap-driven backfill request count stays at 0, and a burst of 20 messages is still limited to 5 per node |
| **D** — mixed-version mesh | 15 | a 0.3.7 node as the publisher (`chatCapable:false`) plus a current node as a viewer: the link comes up, both sides read each other's capability bit, an all-incapable room answers `unsupported`, the old node receives **zero** danmaku frames, the old node drops an incoming `0x0b` the old way (counted), and the media sequence numbers never move |

Measured mesh numbers from the report (4 peers, room `chat4#k9`): the tree of the root is
`[0, 1, 2, 3]`; the publisher's `selfSeq` stays **0** and its `reqSent` stays **0**; the
router's `delivered` / `forwarded` / `dropped` counters show every message delivered exactly
once per node; `rateLimited` counts the 15 over-limit messages of the 20-message burst.

**The negative control (D13 – D15)** is what makes the mixed-version claim credible: the
capability gate is bypassed and one `0x0b` frame is forced onto the wire, proving the frame
**really reaches the old node** (`chatFramesIn` 0 → 1) yet is **not presented** and is counted
as dropped (drop counter 1 → 2). So "an old node silently drops it" is a measured premise,
and the gate is not doing busywork.

The D segment has to be built as "0.3.7 publisher + current viewer": only when the old node is
the `pub` (`hop = 0`) does the new node pick it as upstream, so the capability scan (upstream +
downstream) can see it. With two `peer` nodes both hops are `HOP_UNKNOWN`, neither picks the
other as upstream, and the danmaku tree never forms.

### Interface

`evidence/danmaku-ui-report.json` — a throwaway local probe that mounts the real
`BroadcastVideo.vue` and collects the rendered DOM text, the `getBoundingClientRect` geometry
and the computed styles for **19 cases**: `1/none-transport`, `2/ws-transport`,
`3/p2p-can-send`, `4/three-messages`, `5/cap-30`, `6/other-room-filtered`, `7/input-open`,
`8/send-ok`, `9/send-failed`, `10/xss-as-text`, `11/fullscreen-hide-list`,
`12/reduced-motion-static`, `13/geometry`, `14/danmaku-toggle-button`, `15/toggle-off`,
`16/off-still-receives`, `17/toggle-back-on`, `18/fullscreen-keeps-toggle`,
`19/default-state`.

Sample measurements from that report: the layer is `pointer-events: none` and sits inside the
stage (`layerParentIsStage: true`); with no transport the entry button reads *Say something…*
with the title *Chat is not available yet — join a room first*; the note line is rendered
instead of failing silently.

**Two honest caveats about this probe:**

- **No pixel-level visual inspection was done.** The probe's screenshot path returned
  unreadable frames, so the colours and the overall look of the layer were never checked —
  only the DOM text, the geometry and the computed styles.
- **The probe predates the final polish** (it was collected at 08:40, the polish landed at
  12:48–12:51 and the installer at 12:54). The cases that assert the entry button's position
  (1, 7, 14, 19) describe the **earlier** layout (floating in the bottom-left of the picture);
  case 12 `reduced-motion-static` asserts the behaviour that was **deliberately removed** in
  the polish. Re-run the probe against the shipped layout before relying on those cases.

### Repository-level checks (re-run today on this tree)

| Check | Result |
|---|---|
| `node .smoke/i18n-check.js` | `ALIGNED` — **203 / 203** keys, order aligned, no duplicates |
| `npx eslint src/renderer/components/DanmakuLayer.vue src/renderer/components/BroadcastVideo.vue src/main/p2p-chat.js` | 0 errors |
| `node scripts/p2p-chat-test.js --peers 4 --room chat4#k9 --port-base 49860` | **101 / 101 assertions pass**, 0 failed |
| `npm ci --dry-run` | no `EUSAGE` — `package-lock.json` is in sync with `package.json` (see *Build infrastructure* below) |
| Dual-instance & packaged-app UI probes (CDP) | 16 / 16 PASS for input-row collapse (×, Esc, toolbar toggle, draft retention, display switch) on both broadcaster and viewer plus the packaged build; 12 / 12 PASS for peer-panel no-wrap across 6 bandwidth samples |

---

## Known limitations

- **Danmaku is P2P only.** The WebSocket fallback transport cannot carry it (the viewer →
  server direction of that link is a dead end); the interface says so explicitly.
- **Nothing is persisted and nothing is replayed** — a viewer who joins later sees no history.
- **Danmaku requires an already connected relay tree**; it never creates connections on its
  own. A peer whose `parentId` is still empty receives nothing, and if the parent edge breaks,
  the downstream half of the tree receives nothing.
- **In a room that also contains 0.3.7 nodes the danmaku chain stops at the old node** (it
  does not announce the capability bit). The video is unaffected; the interface reports *No
  node in this room supports chat* when no peer announces it.
- **The rate limit is 5 messages per 10 seconds** per origin — a burst is silently throttled
  (the sender is told).
- **No pixel-level visual review of the danmaku layer** — the probe's screenshot path returned
  unreadable frames, so only the DOM text, the geometry and the computed styles were checked.
- **The UI probe predates the final polish** (see the caveats above).
- **The installers are unsigned** (Windows shows "Unknown publisher"; macOS Gatekeeper
  requires an ad-hoc signature or "Open Anyway").
- The **Linux artifact is not built** — the CI publishes Windows and macOS installers only.
- The v0.3.7 limitations still stand (long-run playback, MP4 chunk granularity and end-to-end
  latency, A/V sync across a file switch, macOS viewer reliability, the D3D12 hardware
  encoding path, and the viewer ↔ viewer P2P relay path).

---

## Compatibility

- **The media path is untouched.** The danmaku frame carries `seq = 0`, never enters the media
  sequence system, never triggers `FRAME_REQ` and never enters the backfill cache — so a
  v0.4.0 node and a 0.3.7 node can share a room and the video is unaffected.
- **A 0.3.7 node silently drops `0x0b` frames** (no `default` branch in its dispatch chain)
  and never desynchronises the byte stream (type-agnostic framing). The capability bit means
  a v0.4.0 node does not send them in the first place.
- **No version handshake was introduced** — no node ever rejects another one because of its
  version.
- The `hecate-peers` control frame introduced in v0.3.5 is unchanged; on the **WebSocket**
  link the "both ends must run the same version" rule still applies.

---

## Artifact

Published as GitHub Release **v0.4.0** assets by `.github/workflows/release.yml`:

- Windows: `hecate-app-Setup-0.4.0.exe`, `hecate-app-Setup-0.4.0.exe.blockmap`, `latest.yml`
- macOS: `hecate-app-0.4.0.dmg` (**x64**), `hecate-app-0.4.0.dmg.blockmap`,
  `hecate-app-0.4.0-arm64.dmg` (**arm64**), `hecate-app-0.4.0-arm64.dmg.blockmap`

**A note on the macOS file names.** The Intel build is the one **without** an architecture
suffix (`hecate-app-0.4.0.dmg`, ~144 MB) and the Apple Silicon build carries `-arm64`
(~140 MB): electron-builder omits the `-<arch>` suffix for the platform's default
architecture, and macOS's default architecture is still `x64`. The v0.3.7 assets carried
explicit `-x64` / `-arm64` suffixes, but the repository has never contained a macOS
`artifactName` configuration and v0.3.7 was built with the same electron-builder version
(`^26.18.0`), so the difference does not come from the committed configuration — this
release does not guess the reason.

A local Windows NSIS build (`dist_electron_v040\hecate-app-Setup-0.4.0.exe`,
133,792,260 bytes, SHA-256
`0C38CE95EF16629F8A00299DB36D27117F179CA2A4D0E7DA25B4A2B976490C08`) was produced
locally and contains every fix listed above; the GitHub Release asset is the
authoritative one built from the `v0.4.0` tag. **Code signing: none** on any artifact.

### Build infrastructure

- **`package-lock.json` was out of sync with `package.json`** — the committed lockfile was
  missing parts of the `electron-builder@26.18.0` dependency tree
  (`electron-builder-squirrel-windows`, `@electron/windows-sign`, `electron-winstaller`,
  `postject`, …) and pinned `minimist@1.2.6` where `1.2.8` was required. The first CI run
  failed in `npm ci` with `EUSAGE` *"`npm ci` can only install packages when your
  `package.json` and `package-lock.json` are in sync"*. The lockfile was regenerated
  (`npm install --package-lock-only`) and is now consistent; the change is purely additive
  apart from the `minimist` bump.
- **The macOS job builds both architectures.** `macos-latest` is an Apple Silicon runner, so
  the default `--mac` would only have produced an `arm64` dmg; the job now runs
  `--mac --x64 --arm64` and produces both, matching the v0.3.7 asset set.

---

## Release status

- **Tag:** `v0.4.0` (annotated, on `main`), pushed to `origin`.
- **GitHub Release:** created by the CI workflow with the Windows and macOS assets above.
- The `0.3.6` version bump was never tagged — `v0.3.7` is the previous published tag.

## Not included in this release

- **Linux artifact** (no Ubuntu build).
- **Code signing** — installers are unsigned.

---

## Documentation

- `docs/protocol.md` / `docs/protocol.zh-CN.md` — the danmaku frame format, the forwarding and
  de-duplication rules, the rate limiter, the **mixed-version rooms** section (capability bit,
  the silent drop of an old node, the `unsupported` rejection) and the limits of the feature.
- `docs/ui.md` / `docs/ui.zh-CN.md` — the danmaku layer's behaviour table (default state,
  nickname, draft handling, capacity, lifetime, animation, full-screen rules, transport
  support, mixed-version prompt).
- `README.md` / `README.zh-CN.md` — the feature list, the *Danmaku (viewer chat)* section and
  the mixed-version paragraph.
- `docs/release-notes-v0.3.7.md` — the previous release.
- `evidence/chat-report.json`, `evidence/chat-report-rerun.json`,
  `evidence/danmaku-ui-report.json` — the raw verification output behind the tables above.
