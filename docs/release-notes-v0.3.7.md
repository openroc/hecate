# hecate v0.3.7 Release Notes

**Version:** `0.3.7` (`package.json` / `package-lock.json`)
**Baseline:** the previous **published tag** was `v0.3.5` (2026-12-30). `v0.3.6` was an
intermediate, **untagged** version bump, so the delta against the last shipped tag is
**`v0.3.5 → v0.3.7`** — nine rounds of work (§18 – §26), of which the first three (§18 – §20)
landed under the untagged `0.3.6` bump and were never released on their own.
**Date:** 2026-12-30
**State:** committed on `main` and released as the annotated tag **`v0.3.7`** → commit
`52f97a3` (tag object `2ff05faddd624e1c6c06d1065cb6957726a051d5`, pushed to `origin`).
A Windows NSIS installer was built for this version.

> This file was extended after the tag was created: the tagged commit contains the first
> version of these notes (covering §21 – §26 only), this working-tree version additionally
> covers **§18 – §20**, which shipped under the untagged `0.3.6` bump.

---

## Highlights

This is a **UI-only** round. No protocol, no engine and no playback behaviour changed, so an
older peer can still join a v0.3.7 broadcaster. Nine successive polish passes on the broadcast
stage:

### §18 — Jump to a file or press Skip **while broadcasting**

The playlist panel is now usable **during** a playlist broadcast.

- A `.pl-panel-live` panel sits at the bottom-left of the stage and exists **only** during a
  playlist broadcast (`mode === 'server' && isBroadcast && sourceMode === 'playlist'`).
- Each list row is a **real `<button>`** (position, name, size); the row that is playing
  carries the `.is-current` highlight, and while a switch is in flight every row and the
  *Skip* button is disabled.
- Clicking the row that is already playing does nothing — no request, no switch.
- The engine already offered `playFile(index)` / `next()` / `skip()`, so
  `src/renderer/lib/playlist.js` is **unchanged**; this round is UI wiring plus a UI-side
  retry loop. The loop re-sends `playFile(target)` every 250 ms and polls
  `getState().index === target`, with a **20 s** timeout window that must cover the engine's
  own 15 s `loadTimeout` (otherwise "big file, slow load" would be misjudged as a failed
  switch). A failure is matched **by `detail.index === target`** — the engine auto-advances
  to the next file when a target cannot be decoded, so "the index changed" alone does not
  mean "our switch failed".
- The engine's own auto-advance (walking forward and wrapping) updates only
  `playlistIndex` / `playlistTotal` and issues **no** switch request.
- `playlistPlayer` is wrapped in **`markRaw()`**: it holds a `<video>` element and an
  `AudioContext`, and Vue's reactive Proxy would make platform calls such as `video.src = url`
  run with a Proxy as `this` → Chromium throws `Illegal invocation`.

### §19 — One control spec for the whole playlist panel

The playlist controls were of different sizes and looked like unrelated controls glued
together. Four CSS variables on `.pl-panel` now unify them:

| Variable | Value | Purpose |
|---|---|---|
| `--pl-ctl-h` | `28px` | Control height (title row / now-playing row / Skip / list rows) |
| `--pl-ctl-radius` | `8px` | Corner radius |
| `--pl-ctl-font` | `12px` | Control body font size |
| `--pl-ctl-inset` | `8px` | Content left inset |

Border, hover, `:focus-visible` outline, current state and disabled state each have **one**
implementation now. The panel does **not** move (`left:12px / right:12px / bottom:56px`) and
**no negative margins** were used to nudge things into alignment, so the list cannot overflow
horizontally. The title row became a real `<button>` with `aria-expanded`, the current list
row carries `aria-current="true"` (only that row), the position column is fixed at 16px and
right-aligned, and *Skip* uses the accent colour so it separates from the plain rows.

### §20 — Footer controls, stage corners, always-on bitrate

Four changes handled together:

1. *Playlist control* and the audio-device picker moved **to the right of *End and return*** in
   the footer, and all footer buttons share one height (`--foot-h: 34px`).
2. The bitrate is now a **~20 s average** (window 6000 ms → 20000 ms) and is **always on
   screen**: `rateFromSamples` never returns `null` (not enough samples, a stopped stream or a
   window span below 1.5 s all yield **0**), and the chip's `v-if` is bound to "am I
   broadcasting / receiving" instead of "do I have a number yet".
3. The **channel id moved to the top right**, the toolbar chips (camera name / silence
   warning / bitrate / peers) became one `.stage-bar-right` group pinned to the right with
   peers last in the group → it lands in the **bottom-right** corner.
4. The broadcaster's *now playing* chip moved into a **top-left** overlay (`.stage-tl`).

The footer controls are `<Teleport defer>`-ed into `#room-foot-host` instead of lifting a
dozen state fields and four or five events into `App.vue` — the controls physically live in
the footer, the state and events stay where they are. `defer` is required because the footer
container comes after `BroadcastVideo` in the DOM.

### §21 — Source switching moved into the bottom bar

The camera / playlist chooser used to sit in the lower-left of the picture toolbar. It now
lives in the **bottom bar, at the left end, next to *Start streaming*** — the two things you
do before going live are side by side. The camera device dropdown follows its camera button,
so it is obvious which device it belongs to. The controls are teleported (`.foot-src`) into a
new landing spot `<span id="room-start-host">` placed **before** the start/stop button (the
footer is a flex row, so DOM order is visual order). State stays where it is; the look reuses
the footer's existing `.foot-ctl-btn` / `.foot-select`.

### §22 — One chip in the top-left corner: "what is on screen right now"

The camera name sat among the chips on the right of the picture toolbar while the playlist
filename sat in the top-left corner — two places to look for one answer. They are now merged
into a **single top-left chip**:

| Source | Icon | Chip text |
|---|---|---|
| camera live | `camera` | the camera actually in use (truthful even after a fallback to the default device) |
| playlist live | `play` | `bv.playlistNowPlaying` — the localized "Now playing: {name}" |

The chip is only rendered on the broadcaster side while broadcasting. `.stage-chip-src-text`
truncates with an ellipsis (`.stage-chip` is not a flex container, so the truncation has to
live on the text node — otherwise a long file name pushes the chip open). **No new i18n key**
was needed.

### §23 — Bottom bar rearranged

- The source buttons were **swapped**: *playlist* first, *camera* second; the camera device
  dropdown stays immediately after the camera button it belongs to.
- *Start streaming* / *End and return* moved to the **right end** of the footer
  (`.room-foot-action { margin-left: auto; }` — the auto margin lives on the button itself,
  because the two buttons are shown exclusively, so a permanent spacer would leave a hole).
- The two buttons are now **mutually exclusive**: only one is in the DOM at a time. *End and
  return* calls `leaveToHome()` → `closeBroadcast()` → `stopTransport()` → back to the home
  screen. **The price: "stop but stay in the room" is gone** — a live broadcast is ended by
  leaving the room.

### §24 — Playlist panel collapsed by default; the maximize button really goes fullscreen

- The playlist control panel is **collapsed by default**; it no longer pops open by itself
  when the broadcast starts. Open it with the *Playlist control* button in the footer (the
  label flips between `Playlist control ▸` and `▾`, with `aria-expanded` kept in sync). The
  pre-broadcast directory picker is unaffected.
- While broadcasting, the whole **source-switching group** leaves the footer. The condition
  is **`isBroadcast` (already live)** — not "the playlist source is currently selected",
  otherwise the user could no longer switch back to the camera before going live.
- The maximize button now requests **real screen fullscreen** instead of the old
  page-internal maximization (which remains as a fallback when the Fullscreen API is
  unavailable).

### §25 — True fullscreen: only the picture fills the screen

- The fullscreen target changed from `.room` to **`.stage`** (the picture). The room-code row,
  the footer row and the top bar live in `.room`, not in `.stage` — so they are automatically
  off screen in fullscreen.
- The background is **pure black**: `.stage:fullscreen { background: #000 }` and
  `.stage:fullscreen video { background: #000 }`, so the letterbox bars of a
  `object-fit: contain` video are black instead of the theme background.
- *Known trade-off:* the *End and return* button is not visible in fullscreen. There are
  exactly two ways out: **Esc** or the **restore button** in the picture overlay.

### §26 — In fullscreen only the Restore button remains; light-theme white edge fixed

- **Every overlay on the picture is hidden in fullscreen**: the mute button, the
  bitrate / peers / silent-alert chips, the top-left "current source" chip, the top-right
  channel-id chip, the peer panel, the playlist panels — and the gradient band of the stage
  toolbar. The **Restore button in the lower-left corner is kept** (the single way out),
  and the empty-state hint ("no picture yet") is kept because it is content, not chrome.
- The whole thing is **one CSS rule family** (`.stage:fullscreen …`): the publisher and the
  viewer share it, and **not a single line of component logic changed**. Two prerequisites:
  the mute button got a stable class `.stage-btn-mute` (it only had `.stage-btn` plus a
  conditional `.is-off`), and the maximize button got `.stage-btn-max`.
- **White edge after maximizing in the light theme — fixed.** `.stage` normally carries
  `border: 1px solid var(--border)` and `border-radius: var(--radius-lg)`; in the light
  theme `--border` is `#e7e7e3` (almost white), so in fullscreen that 1 px outline was drawn
  right at the four edges of the display, and the rounded corners exposed Chromium's
  `::backdrop` (the light theme's `body` background is `rgb(251,251,250)` — a white ring).
  In fullscreen the border and the radius are zeroed and the `::backdrop` is pinned to black.

---

## Fixes

- **The *now playing* chip never showed anything.** Inside `startPlaylistSource()` the engine
  already calls `onFileChange` during `await player.start()` (that is where `playlistIndex` /
  `playlistTotal` are set), and a `self.playlistNowPlaying = ''` in the same function then
  wiped the file name that had just been set. The reset now happens **before**
  `player.load()` and no longer runs after `start()`.
- **The bitrate chip used to come and go.** Its `v-if` was bound to `streamStats`, which
  becomes `null` as soon as the statistics stop — that is exactly why it disappeared. It is
  now bound to a new `showBitrateChip` computed property (broadcasting on the broadcaster
  side, `receiving` / `playing` on the viewer side).
- **`formatBitrate(0)` returned an empty string**, which made the chip look like it showed
  nothing at all. It now returns `"0 bps"`, and the summary / tooltip test "is the field
  present" instead of truthiness, so a real 0 still gets a line of its own.
- **The viewer tooltip grew a bogus "Outbound 0 bps" line.** The outbound rate now exists
  only on the broadcaster side and the inbound rate only on the viewer side.
- **The playlist list popped open by itself** when the broadcast started — it is collapsed by
  default now (§24).
- **The primary button used to jump sideways** when the source group appeared / disappeared
  next to it; with the action button pinned to the right end (`margin-left: auto`) and the
  source group hidden while live, the button no longer moves.
- **White edge around the picture in the light theme after maximizing** (§26).
- `room.stop` ("Stop streaming" / "停止直播") no longer has any reference in the UI — the
  button now reads *End and return*. The key is **kept** in both i18n tables (they stay
  aligned key by key).

---

## Verification

All measurements below are **content-level** — DOM assertions, computed styles, decoded PNG
pixels — **not** eyeballing pictures. Screenshots were handed to the user for eyeball
verification and were **not reviewed one by one**.

### Repository-level checks

| Check | Result |
|---|---|
| `node .smoke/i18n-check.js` | `ALIGNED` — 190 / 190 keys, order aligned, no duplicates (re-run today: still `ALIGNED`) |
| `npx eslint src/renderer/App.vue src/renderer/components/BroadcastVideo.vue` | 0 errors (re-run today: exit 0) |
| `npm run build` | OK (`index-BJsDsUvD.css` 21.79 kB, `index-BBq5sYCf.js` 166.57 kB) |

### §18 — jump / skip while broadcasting

| Action | Synthetic clicks | Switch requests | Engine index | Current file |
|---|---|---|---|---|
| Click list row 2 (b.mp4) | 1 | 1 (`HE:PL switch -> 2/3` → `ok -> 1`) | 2 → 1 | c.mp4 → b.mp4 |
| Press *Skip* | 1 | 1 (`-> 3/3` → `ok -> 2`) | 1 → 2 | b.mp4 → c.mp4 |
| Click the row already playing | 1 | **0** | unchanged | unchanged |

- DOM assertions: `.pl-panel-live` exists; all three rows are **`<button>`** elements with the
  texts `1 a.mp4 13.9 MB` / `2 b.mp4 13.9 MB` / `3 c.mp4 13.9 MB`; the highlighted row, the
  UI index and the engine index agree.
- The pipeline survives the switches: `stageTracks = [audio live, video live]`,
  `stageActive = true`, `readyState = 4`, `paused = false`, `audioState = running`,
  `currentHasAudio = true`; the outbound byte counter grew from 727,935 to 747,719 within 3 s
  (the stream is really being pushed).
- **No** `Illegal invocation` and no uncaught exception across the whole broadcast and several
  switches.
- The "extra requests" seen in the first round map one-to-one onto **real mouse clicks**
  (Skip ×2, b.mp4, a.mp4, c.mp4) once a global click recorder is installed; `playlistPanelOpen`
  is written in exactly one place in the repo and `switchPlaylistTo` has exactly two call
  sites.

### §19 — one control spec

| Control | Before | After (identical in all four samples: width 843 / 520 × dark / light) |
|---|---|---|
| Title row `.pl-title-btn` | 24px | **28px** |
| Now-playing row `.pl-now` | no fixed height | **28px** |
| Skip `.pl-btn` | 30px | **28px** |
| List row `.pl-file-btn` | 20px | **28px** |

- `.pl-list`: `scrollWidth === clientWidth` (438/438 and 436/436) → **no horizontal
  scrollbar**; the panel itself likewise (458/458, 456/456).
- Alignment: title text at x = 51 (8 px inset + 1 px border), "now playing" inset 8px, file
  name at x = 77; `aria-expanded = "true"`; `aria-current` = `["true", null, null]`.
- Long file name: `text-overflow: ellipsis` applies, still **no** horizontal scrollbar.
- Light theme: panel fill `rgb(255,255,255)` / border `rgb(231,231,227)`; Skip fill
  `rgb(238,242,255)`, border and text `rgb(47,91,255)`.

### §20 — footer, corners, always-on bitrate

**Footer controls** (identical in all four samples):

| Control | x | width × height |
|---|---|---|
| Start / Stop streaming `.btn-primary` | 18 | 145 × **34** |
| End and return `.btn` | 173 | 143 × **34** |
| Playlist control `.foot-ctl-btn` | 326 | 158 × **34** |
| Local monitor toggle `.foot-ctl-icon` | 494 | 34 × **34** |
| Audio output device `.foot-select` | 538 | 206 × **34** |

All five are **34 px high** (`allSameHeight: true`); `scrollWidth === clientWidth` → no
horizontal scrollbar (at width 520 the footer wraps onto two rows: height 34 → **78**, still
without a horizontal scrollbar).

**Stage corners** (coordinates relative to `.stage`):

| Element | Measured |
|---|---|
| Top-left *now playing* `.stage-tl .stage-chip` | x = 13, y = 13, text `Now playing: 111.mp4` |
| Top-right channel id `.stage-tr .stage-chip` | x = 744, y = 13, 13 px from the right edge, text `PLSW1` |
| Bottom-right peers button `.stage-peer-toggle` | 13 px from the right edge, 17 px from the bottom, text `Peers 1` |
| Bitrate chip (right-hand group) | 103 px from the right edge, text `Out 1.29 Mbps · Source 1.45 Mbps` |

**Always-on bitrate**: the broadcaster keeps showing `Out 1.29 Mbps · Source 1.45 Mbps` after
the broadcast starts (identical in all four samples), and the tooltip keeps all five lines.
The viewer shows `In 0 bps` right after joining — **the chip is there, the number is 0** — and
`In 799 kbps` 20 seconds later, which shows the 20 s average works on the receive path too.
The viewer footer carries only *Leave room* (123 × 34); `#room-foot-host` does not exist there
(`hostExists: false`) — the teleport does not reach the viewer side.

### §21 – §23 — footer layout

**Footer DOM order and coordinates** (width 1200, identical in all four samples):

| Element | x | width × height |
|---|---|---|
| `#room-start-host` (landing spot) | 18 | 291 × 34 |
| Camera button `.foot-ctl-btn` | 18 | 34 × **34** |
| Local playlist button `.foot-ctl-btn` | 62 | 34 × **34** |
| Camera device dropdown `.foot-select` | 106 | 212 × **34** |
| Start / Stop streaming `.btn-primary` | 319 | 146 × **34** |
| End and return `.btn` | 476 | 143 × **34** |

Verdicts: `allLeftOfStart: true`, `camSelectLeftOfStart: true` (dropdown right edge 309 ≤ 319),
`sameRowAsStart: true`, heights `[34, 34, 34, 34]`, no horizontal scrollbar; the stage toolbar
is free of leftovers (`stageSrcBtns: 0`, `stageDevice: 0`, `selects: 0`).

**§22 — the unified chip** (camera live / playlist live, and again through the **real entry
point**: click *Create a room* on the home screen → random room code → start broadcasting):

| Scenario | Chip text | Icon | Position |
|---|---|---|---|
| camera live | `Full HD webcam (1bcf:2283)` | camera | x=31 / y=135, 202 × 25, `dx=13 / dy=13` from the stage |
| playlist live | `Now playing: a.mp4` / `正在播：a.mp4` | play triangle | x=31 / y=135, 152 × 25 (English) / 116 × 25 (Chinese) |

The camera name is gone from the toolbar group (`barRightHasCameraName: false`); the chip stays
inside the stage and clear of the toolbar in all four (wide / narrow × dark / light)
combinations; both themes compute to the same chip styles.

**§23 — the footer rework**:

| state | children of `.room-foot` |
|---|---|
| before going live | `room-start-host` → `room-foot-host` → `btn btn-primary room-foot-action` |
| while live | `room-start-host` → `room-foot-host` → `btn room-foot-action` |

- First source icon button: `title="Local playlist"`, x=18 / w=34 / right=52; second:
  `title="Camera"`, x=62 / w=34 / right=96, `is-on`; the dropdown sits immediately after the
  camera button (`selectAfterCameraBtn: true`, x=117) and disappears entirely in playlist mode.
- The action button is flush right in every case (`actionFlushRight: true`; computed
  `margin-left` 349.484 / 312.484 / 147.688 / 352.469 px across the four snapshots).
- `actionCount` is **1** in all four snapshots — the two buttons never coexist; idle label
  *Start streaming*, live label *End and return*; clicking it returns home
  (`backHome: true`, `view: home`), and going live again still shows *End and return*.
  Chinese UI re-checked: `开始直播` / `结束并返回`.

### §24 – §26 — fullscreen

**§24 — source group hidden while live** (measured for the camera source and the playlist
source):

| state | `.foot-src` present | source buttons | camera dropdown | `#room-start-host` children |
|---|---|---|---|---|
| idle | true | 2 | present | 1 |
| camera live | false | 0 | absent | 0 |
| playlist live | false | 0 | absent | 0 |

The action button is unaffected and stays flush right (action right = 1182 = footer right).

**§24 — the playlist list collapsed by default, opened manually from the footer**:

| moment | `.pl-panel-live` | rows | footer button label | `aria-expanded` |
|---|---|---|---|---|
| right after the playlist went live | **false** | 0 | `Playlist control ▸` | `false` |
| click "Playlist control" | true | 3 | `Playlist control ▾` | `true` |
| click again | false | 0 | `Playlist control ▸` | `false` |

**§25 — true fullscreen** (real mouse events; `requestFullscreen` needs a user gesture):

| item | measured |
|---|---|
| `document.fullscreenElement` | `stage` (`fullscreenIsStage: true`) |
| viewport innerWidth × innerHeight | **2560 × 1440** (= the screen resolution) |
| `.stage` rect | x=0, y=0, **2560 × 1440** (fills the screen) |
| `.stage` / `.stage video` computed background | `rgb(0, 0, 0)` (pure black, letterbox included) |
| `.room-head` / `.room-foot` / `.topbar` inside the fullscreen element? | false / false / false |
| Esc | fullscreen element → null, viewport → 1200 × 900, background back to `rgb(13, 15, 18)` |
| restore button inside fullscreen | at (28, 1412); a real mouse click → `fullscreenElement: null` |

Row-band sampling of the fullscreen screenshot (2560 × 1440, camera live): rows 30–60 and
1400–1439 are `(0, 0, 0)` (pure black bars), rows 700–740 and 1340–1380 are the camera
picture — matching the 2:1 camera in a 16:9 screen with `object-fit: contain`, and **no row of
UI chrome appears in the shot**. The viewer side behaves the same.

**§26 — overlays hidden in fullscreen** (publisher + viewer × dark / light):

| Item | Before fullscreen | After fullscreen |
|---|---|---|
| `.stage` background / gradient under `.stage-bar` | `rgb(13,15,18)` / gradient present | `rgb(0,0,0)` / **none** |
| `.stage-bar-right` chip group | `display: flex`, visible rectangle | **`display: none`**, rectangle 0×0 |
| `.stage-tl` top-left chip | `display: flex`, visible rectangle | **`display: none`**, rectangle 0×0 |
| `.stage-tr` top-right chip | `display: flex`, visible rectangle | **`display: none`**, rectangle 0×0 |
| `.stage-peer-panel` | `display: block`, 400×105 | **`display: none`**, rectangle 0×0 |
| `.stage-btn-mute` (viewer side only) | `display: flex` at (31,761) | **`display: none`**, rectangle 0×0 |
| restore button | title `Maximize`, (31,761) | title `Restore`, **(12,1398)** lower-left, visible |

**Full enumeration of the visible elements in fullscreen** (every descendant of the fullscreen
element filtered by "computed style visible and non-empty rectangle"): the **only** interface
element left is the Restore button (30×30 at (12,1398)); the remaining visible nodes are the
video itself and, when there is no stream, the empty-state content.

**Light-theme white edge — before vs. after** (decoded PNG pixels):

| Sample point | Before the fix (light theme) | After the fix |
|---|---|---|
| top edge (1280, 0) | **(231, 231, 227)** ← light outline | (0, 0, 0) |
| left edge (0, 720) | **(231, 231, 227)** ← light outline | (0, 0, 0) |
| bottom-right corner (2559, 1439) | (0, 0, 0) | (0, 0, 0) |
| computed `border` of `.stage` | `1px solid rgb(231, 231, 227)` | `0px none` |
| computed `radius` of `.stage` | `14px` | `0px` |

After the fix **all 19 edge sample points** (four corners + four edges + centre) of the
2560×1440 fullscreen are `(0, 0, 0)` and the list of non-black sample points is empty. The
dark theme shows no regression.

---

## Known limitations

- **No human visual review.** Every claim above is content-level (DOM assertions, computed
  styles, decoded pixels). The screenshots (`shot24/`, `fs-stage-bc-fullscreen.png`,
  `fs-clean-light-fullscreen.png`, …) were handed to the user for eyeball verification and
  were **not** inspected one by one.
- **Fullscreen is the DOM Fullscreen API**, not Electron's window-level maximize: on Windows
  that is a system-level true fullscreen (the taskbar is covered), but not a maximized window
  and not side-by-side windows. Multiple monitors / hot-plugging a second display was not
  tested.
- **In fullscreen you cannot stop the broadcast or return home** from the app — press `Esc` or
  click the Restore button. The mute button and the peer panel are unreachable there as well
  (clicking the picture itself toggles mute; that path was not specifically tested).
- **"Stop but stay in the room" no longer exists** (§23): *End and return* stops the broadcast
  and leaves the room.
- **The §18 failure path was never exercised**: there was no broken-file sample, so the
  "target cannot be decoded → matched by `detail.index === target` → error message" branch and
  the 20 s timeout path never ran.
- **What a peer viewer sees at the instant of a playlist switch** (black frame / stutter) was
  not measured.
- **The hiding of the playlist panels in fullscreen** is guaranteed at the CSS-rule level, but
  it was not measured separately in a "playlist source + panel expanded" state (the instances
  measured use the camera source).
- The **narrow window (520px)** used in the measurements is a **CDP viewport emulation**
  (`Emulation.setDeviceMetricsOverride`), **not** an actually narrowed Electron window.
- **Display scaling** (Windows 125 % / 150 %) and any resulting 1 px misalignment were not
  measured; hover / `:focus-visible` were asserted at the style level only, not walked through
  with a real mouse.
- The **viewer side** was only sampled at width 843 / light theme for §20; the §21–§23 rounds
  touched the broadcaster footer only (the viewer has no `#room-start-host`, and the teleport
  is guarded by `mode === 'server'` — a code-level reading, not a measurement).
- **DevTools distorts fullscreen measurements**: in dev mode Electron docks DevTools on the
  right (~357 px), so the fullscreen viewport measures 2203 × 1440 instead of 2560 × 1440.
  Close DevTools before measuring, otherwise "it does not fill the screen" is a false
  conclusion.
- The **page-internal maximization fallback** was not exercised (Electron always provides the
  Fullscreen API).
- The **Chinese UI fullscreen path** was not re-run; the labels reuse the existing keys
  `bv.maximize` / `bv.restore`.
- The v0.3.5 limitations still stand (long-run playback, MP4 chunk granularity and end-to-end
  latency, A/V sync across a file switch, macOS viewer reliability, the D3D12 hardware
  encoding path, and the viewer ↔ viewer P2P relay path).

---

## Compatibility

- **UI-only release.** No protocol, engine or playback change — an older peer can still join a
  v0.3.7 broadcaster, and a v0.3.7 viewer can still join an older broadcaster.
- The `hecate-peers` control frame introduced in v0.3.5 (WebSocket rooms) is unchanged; the
  "both ends must run the same version" rule from v0.3.5 still applies on the **WebSocket**
  link.
- **macOS / Linux artifacts were not rebuilt** — only the Windows installer exists.

---

## Artifact

| Item | Value |
|---|---|
| Installer | `dist_electron_v037\hecate-app-Setup-0.3.7.exe` |
| Size | 133,782,473 bytes |
| SHA-256 | `C040EEBB2194719152C90E4527CD7606B3140435C42E238AD26BB36E5AEE7B2E` (re-verified on 2026-12-30) |
| Block map | `hecate-app-Setup-0.3.7.exe.blockmap` (140,518 bytes) |
| `latest.yml` | present (349 bytes) |
| Unpacked app | `dist_electron_v037\win-unpacked\hecate-app.exe`, `app.asar` 35,918,354 bytes |
| Code signing | **none** — the installer is unsigned (Windows shows "Unknown publisher") |

Build notes: the first packaging attempt failed with `Timeout awaiting 'request' for
600000ms` while electron-builder was downloading the Electron runtime from GitHub. Re-running
with `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` pointed at
`https://npmmirror.com/mirrors/…` completed successfully.

Smoke check: the packaged `win-unpacked\hecate-app.exe` was launched, stayed alive with a
visible `hecate-app` window (4 processes, ~111 MB working set) and was then stopped. The
renderer inside the packaged app was **not** re-measured — the §18 – §26 measurements above
were taken on the source build.

---

## Release status

- Tagged as the **annotated tag `v0.3.7`** → commit `52f97a3` (tag object
  `2ff05faddd624e1c6c06d1065cb6957726a051d5`, pushed to `origin`).
- **No GitHub Release page**: the installer was not uploaded as a release asset.
- The `0.3.6` version bump was never tagged — `v0.3.5` is the previous published tag.

## Not included in this release

- **macOS / Linux artifacts were not rebuilt** — only the Windows installer exists.
- **The installer is unsigned** (Windows shows "Unknown publisher").
- The 0.3.6 installer in `dist_electron_v036` is left untouched as the previous build; the
  new one is written to `dist_electron_v037`.

---

## Documentation

- `docs/playlist-broadcast.md` / `docs/playlist-broadcast.zh-CN.md` — the full design and
  implementation record; **§18 – §26** cover the rounds in this release, with the
  measurement tables, the scope boundaries and the history of the superseded approaches
  (§24's `.room` fullscreen, §21's "keep but disable" source group).
- `docs/release-notes-v0.3.5.md` — the previous release.
- `docs/release-notes-v0.3.0.md` — the release before that.
- `docs/architecture.md` — the core architecture, the main modules and the data flows.
