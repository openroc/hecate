# hecate v0.3.5 Release Notes

**Version:** `0.3.5` (`package.json` / `package-lock.json`)
**Baseline:** `v0.3.0` (2026-12-28) — the delta described below is `v0.3.0 → v0.3.5`.
**Date:** 2026-12-30
**State:** the version bump and all changes listed here are currently **in the working tree,
not committed and not tagged**. No `v0.3.5` tag exists yet, and no installer has been built
for it.

---

## Highlights

### Peer panel — who is in the room, and how much each one is moving

Both the broadcaster and the viewer now get a **Peers {count}** chip in the stage toolbar.
Clicking it opens a panel listing every connected node with its role, its current send /
receive rate, and its cumulative totals.

- The chip appears **as soon as you are in a room**, even with zero peers — that keeps
  "nobody is here yet" distinguishable from "this feature is broken". While the link is not
  up yet (transport = none) the chip is not rendered at all.
- Four role tags: **this node** (on the WebSocket link the server also lists itself),
  **broadcaster**, **viewer**, **handshaking** (connected, state exchange not finished yet).
- Node ids are shown truncated: the first 8 hex digits on P2P (`a1b2c3d4…`), the uid on
  WebSocket.
- The panel is collapsed by default; clicking the chip again closes it.

Where the bytes come from — **two links, two sources**, never mixed:

| Link | Source of truth | Accounting |
|---|---|---|
| **P2P** | `src/main/p2p.js` keeps `bytesIn` / `bytesOut` per hyperswarm connection | **wire bytes**, including the 14-byte frame header (inbound accumulates `FRAME_HEADER + payload`, outbound accumulates `frame.byteLength`, which already contains the header) |
| **WebSocket** | `src/main/index.js` counts `bytesIn` / `bytesOut` per connected client and **pushes a snapshot every 2 s** as a JSON *text* frame (`type: 'hecate-peers'`) | WebSocket message payload bytes (no WS protocol overhead) |

The renderer only ever receives **cumulative counters**; the rate is differenced in the
renderer, so there is exactly one time base and the two sides cannot compute different
numbers.

New IPC surface: `peer:stats` → `preload.peerStats(roomId)` → `P2PHub.peerStats(roomId)`
(P2P) or the room snapshot (WS).

> **Protocol change — both ends must run the same version.** The WebSocket room server now
> sends a JSON **text** frame alongside the **binary** media frames. The renderer splits on
> `typeof message.data === 'string'` (control) vs. binary (media). An older renderer has no
> such branch and would feed the peer list into the MSE queue.

### Bitrate / stream-rate display — four rates, four labels, never conflated

A signal-icon chip in the stage toolbar now reports the live rates, with a one-line summary
(`Out 1.62 Mbps` / `In 1.62 Mbps`) and a multi-line hover tooltip.

| Rate | What it is | How it is obtained | Who sees it |
|---|---|---|---|
| **Outbound** | the bitrate of the stream actually being pushed (what viewers receive) | actual `MediaRecorder` chunk bytes ÷ time — **measured**, container overhead included | broadcaster |
| **Inbound** | the bitrate of the received chunks | received chunk bytes ÷ time — **measured** | viewer |
| **Source** | the bitrate of the looped file as it is decoded | `webkitVideoDecodedByteCount` / `webkitAudioDecodedByteCount` deltas ÷ media time — **measured** | broadcaster (playlist source) |
| **Encoder target** | the recorder's encoding target | `videoBitsPerSecond` / `audioBitsPerSecond` — **configured value, not measured** | broadcaster tooltip |

- The chip is rendered **only while a measured rate is available**; when the window is
  shorter than 1.5 s or the stream has stalled, **nothing is shown** — better no number than
  a made-up one.
- The source rate is a **time-weighted average over roughly the last 6 seconds** (not an
  arithmetic mean of per-second rates), and the baseline is reset on every file switch so
  two files are never averaged together.
- The tooltip also carries resolution + measured fps and the **configured target**
  container/codec.
- The source rate is measured from **decoder byte counters**, i.e. content level: it counts
  the data actually decoded, the same data you see on screen.

### "Picture but no sound" — the app now says the broadcast is silent

Diagnosis of the MKV case: **this Chromium build has no AC-3 decoder**. The audio track is
not "a track that is silent" — the element produces **no audio track at all**, so there is
no signal in the WebAudio graph and the live stream carries **digital silence** (measured
−91.0 dB), which viewers hear as nothing either.

- The playlist player now **detects an undecodable audio track** from the number of
  `video.captureStream().getAudioTracks()` and raises a warning: a toast plus a permanent
  warning chip on the stage bar ("Silent: audio track not decodable").
- Detection runs **after the file is actually playing** (re-checked at 600 ms and 2000 ms),
  so a too-early check cannot cause a false alarm; an unmeasurable platform yields no
  conclusion at all (no warning, and no pretending there is sound).
- The wording is deliberately "no decodable audio track" rather than "AC-3" — zero tracks
  could also mean a file that never had audio.
- New helper script **`scripts/fix-audio-codec.ps1`** batch-transcodes the affected files
  to AAC stereo: video is **not** re-encoded (`-c:v copy`, lossless and fast — measured
  18.8× realtime), only the audio track is rewritten. Output goes to `<dir>-aac`, **never**
  back into the source directory (otherwise the playlist would schedule the silent original
  as well). Codecs are detected with `ffprobe`; the blacklist covers
  `ac3 / eac3 / dts / truehd / mlp / pcm_s24 / pcm_s32 / pcm_f32 / pcm_f64 / vorbis`.
- **The app never transcodes or auto-skips on its own** — that would change what gets
  played and would mean shipping ffmpeg inside the app. The app warns clearly and ships the
  script; the decision stays with the operator.

### Local monitor on a chosen output device

When broadcasting from the local playlist source, the broadcaster can now hear the playlist
audio **on their own machine**, on a **chosen output device**, while the audio on the live
stream stays exactly as it was.

- A stage-bar toggle enables/disables the **local monitor**; an output-device dropdown lists
  the system outputs. Electron has no native audio-output picker
  (`navigator.mediaDevices.selectAudioOutput` is undefined), so the dropdown is built by hand
  from `enumerateDevices()` — `audiooutput` needs no permission, so every label is readable.
- The choice is stored in `localStorage` (`hecate.audioOutputId` / `hecate.audioOutputLabel` /
  `hecate.localAudio`) and the device list is re-enumerated on change; a vanished device
  falls back to the system default and raises `err.audioOutputGone`.
- The implementation touches only the **monitor branch** of the audio graph
  (`monitorGain` gain + `AudioContext.setSinkId()`); the decoder element's `muted` /
  `volume` are never touched, and the `MediaStreamAudioDestinationNode` track that feeds the
  live stream is left alone. That is exactly what makes the feature safe.
- `AudioContext.resume()` now always goes through a **bounded wait** (1500 ms) — without a
  user gesture the promise may never settle, and it must not hang the broadcast.

### About button is now icon-only

The top-bar About entry dropped its text label and keeps only the `info` icon (the
`about.entry` i18n key was removed with it). The tooltip is unchanged, so no information is
lost — it just stops occupying space permanently. Verified at DOM level: button text length
0, one `svg` child, `title` = "About hecate"; the settings button beside it matches.

---

## Fixes

- **`AudioContext.resume()` could hang forever** when no user gesture was pending — it is now
  raced against a timeout, and the result is decided by `ac.state`, not by the promise
  resolving.
- **`setSinkId()` could never settle** — it is raced against a 2 s timeout as well, and a
  failure (typically a device that was unplugged) falls back to the system default instead
  of leaving the monitor silent.
- **Bitrate samples could span two files** — the sampling baseline and the history window
  are reset on every file switch.
- **A silent playlist file produced no hint at all** — the broadcaster believed they were
  on air with sound; the viewer got digital silence. Now flagged explicitly.

---

## Verification

All numbers below are content-level measurements, not impressions.

### Bitrate accuracy

**Source rate vs. ffprobe, same file, same window**
(3,054,669,910 B, 1920×804@23.976, AAC 48 kHz 2ch):

| Quantity | Probe | ffprobe | Error |
|---|---|---|---|
| video bitrate | 2,640,601 bps | 2,648,175 bps | **−0.3 %** |
| audio bitrate | 196,389 bps | 194,588 bps | **+0.9 %** |
| frame rate | 23.968 | 23.976 | **−0.03 %** |

**Outbound rate vs. the recorded artefact**

| Run | Probe (chunk bytes ÷ time) | Artefact (bytes ÷ decoded duration) | Error |
|---|---|---|---|
| large file | 995,965 bps | 993,616 bps | **+0.24 %** |
| small file | 982,032 bps | 980,178 bps | **+0.19 %** |

**UI (DOM-level assertions on the real `BroadcastVideo.vue`)**

| Scenario | Chip text | Tooltip |
|---|---|---|
| broadcaster / playlist | `Out 1.62 Mbps` | outbound (measured) + encoder target (configured) + source rate (measured 2.64 Mbps / 196 kbps) + `1920×804 @ 23.97 fps` + container/codec (configured target) |
| broadcaster / camera | `Out 1.62 Mbps` | same, but **no source rate** (a camera is raw capture — there is no bitrate to report) |
| viewer | `In 1.62 Mbps` | `Inbound bitrate (measured from received chunks)` + container/codec |
| viewer, nothing received yet | *chip not rendered* | — |

### Local monitor and output device (Electron 45.8.2 / Chromium 156)

| Check | Result |
|---|---|
| `AudioContext.prototype.setSinkId` | present |
| `navigator.mediaDevices.selectAudioOutput` | **undefined** — no native picker, dropdown built by hand |
| `audiooutput` enumeration | 13 devices, **every label non-empty** (no permission needed) |
| `ac.setSinkId(<each deviceId>)` | **13/13** succeeded, `ac.sinkId` read back equal to the target |
| Does switching the sink kill the live audio track? | **No** — recorded byte count unchanged, track `readyState` stayed `live` |
| Does toggling the monitor kill it? | **No** |
| Recorded level across four phases (base / after sink switch / after monitor on / after switching back) | `volumedetect` per 3 s window: **mean −47.1 dB / max −43.7 dB — identical in all four** |
| Does the monitor actually make sound? | AnalyserNode on `monitorGain`: RMS = **0** with gain 0, RMS = **0.00438** with gain 1 (≈ −47 dBFS) |
| Tracks / AudioContext state | audio + video stayed `live`, context stayed `running` |

### Silent-audio detection

| File | Live-stream audio, content level | Detection |
|---|---|---|
| AC-3 5.1 source | **mean −91.0 dB / max −91.0 dB** (all zeros) | `playlistNoAudio` raised, `currentHasAudio=false`, 0 audio tracks, monitor RMS 0 |
| AAC stereo control (same container, same production path) | mean −50.1 dB / max −46.8 dB (audible) | no warning, `currentHasAudio=true`, 1 audio track, monitor RMS 0.00315 |

`canPlayType('video/x-matroska;codecs="avc1.640028,ac-3"')` returns `''`, and
`MediaSource.isTypeSupported('audio/mp4;codecs="ac-3"')` is `false` — the pipeline is not
broken, the codec is undecodable. **No false positives on the control file.**

### Peer panel

**UI DOM assertions** (real `BroadcastVideo.vue` / `App.vue` mounted, DOM text read back):

| Scenario | Measured |
|---|---|
| Broadcaster, P2P, 0 peers | chip text `Peers 0`, panel shows "No peer connected yet" |
| Link not up yet (transport = none) | chip not rendered |
| Broadcaster, P2P, 2 peers | chip `Peers 2`; panel hidden while collapsed; opened → 2 rows with roles `viewer` / `handshaking` and ids `a1b2c3d4…` / `ffeeddcc…` |
| Rate numbers (fake clock, 4 samples) | expected ↑1.60 Mbps / ↓800 kbps → measured **↑ 1.60 Mbps ↓ 800 kbps** |
| WS control frame | transport label becomes `WebSocket`; our own uid is tagged `this node` |
| Counter reset (peer reconnected) | rate back to `measuring…` (stale samples discarded, no negative value) |
| Malformed control message | peer list unchanged, no exception |

**WebSocket end-to-end byte reconciliation** (real main-process WS server, two node clients):

| Assertion | Measured |
|---|---|
| B actually received | 123,456 B (= what was sent) |
| A's `bytesIn` | 123,456 B |
| B's `bytesOut` | 123,456 B |
| A's `bytesOut` / B's `bytesIn` | 0 B (they never sent to each other) |
| Control frames received by both | 3 frames each, `type = hecate-peers` |
| Peer list seen by both | identical |

**P2P end-to-end byte reconciliation** (self-hosted DHT, two processes, one real hyperswarm
connection): the broadcaster sent 10 × 5,000 B of payload (media wire bytes = 50,140 B) →
viewer-side `bytesIn` 50,869 B, broadcaster-side `bytesOut` 50,781 B, **difference 88 B**
(control frames), media payload received by the viewer 50,000 B (all 10 chunks), role
detection `peer` / `pub` correct.

**Control frames do not pollute the media queue**: feeding a JSON text frame leaves the
queue length unchanged (0 → 0) while the peer list updates; the next binary frame makes it 1.

---

## Known limitations

- **The UI was never reviewed by a human in a real app window.** The bitrate chip and the
  peer panel were validated by DOM-level assertions on the real components; how they look
  in the live window (position, wrapping, hover tooltip) is still unverified.
- **No cross-network multi-peer measurement.** The P2P side was exercised only between two
  processes on this machine over a self-hosted DHT bootstrap.
- **The two links count different things — do not add or compare them across links.** P2P
  counts application-level wire bytes (including the 14 B frame header), WebSocket counts
  message payload bytes. A few dozen bytes of asymmetry on P2P is normal (control frames
  are counted inbound; the candidate-list frame goes out through `conn.write` and is not
  counted outbound — measured difference 88 B).
- **Rates are averages over roughly the last 6 seconds**, not instant values; they move with
  the content. Video is VBR — a static shot in a movie can drop from 4 Mbps to 34 kbps, and
  the on-screen dip is the content, not a measurement error.
- **`webkitVideoDecodedByteCount` is unverified on macOS / other Chromium builds.** When it
  is absent the whole source-rate field stays empty — nothing is displayed and nothing is
  guessed.
- **AC-3 / DTS behaviour is unverified on macOS** — the "no AC-3 decoder" conclusion comes
  from Electron 45.8.2 / Chromium 156.
- **The output-device path was measured on Windows only**; macOS is unverified. Audio
  continuity during the instant a device is unplugged was not measured (current behaviour:
  fall back to the system default and raise `err.audioOutputGone`).
- **`_detectAudioTrack()` uses `captureStream()`**, which creates one or two extra capture
  sinks; there is a small per-file-change cost that was not stress-tested.
- **On the WebSocket link the peer list is pushed by the server** — if the server process
  dies, there is no list. Cumulative byte counters are monotonic and restart from zero
  after a reconnect.
- **The check-B recording used the probe's default `MediaRecorder` parameters**, not the
  production 1.5 Mbps configuration, so it demonstrates the accuracy of the measurement
  formula — it does not claim the outbound rate under the production configuration has
  been verified.
- The v0.3.0 limitations still stand (long-run playback, MP4 chunk granularity and
  end-to-end latency, A/V sync across a file switch, macOS viewer reliability, the D3D12
  hardware-encoding path, and the viewer ↔ viewer P2P relay path).

---

## Compatibility

- **WebSocket rooms: protocol change.** The room server now pushes a `hecate-peers` JSON
  **text** frame every 2 s next to the binary media frames. Broadcaster and viewer must
  run the same version — an older renderer would feed that control frame into the MSE
  queue.
- **P2P rooms: no wire-format change.** The per-peer counters are local bookkeeping.
- The Windows installer (electron-builder) is **not code-signed**; Windows will show an
  unknown publisher warning. **No installer has been built for v0.3.5 yet.**

---

## Documentation

- `docs/playlist-broadcast.md` / `docs/playlist-broadcast.zh-CN.md` — the design and
  implementation record; sections 14–17 cover the local monitor, the silent-audio
  diagnosis, the bitrate display and the peer panel, with the full measurement tables.
- `docs/architecture.md` *(new)* — the core architecture, the main modules and the data
  flows of the three process layers (main / preload / renderer).
- `docs/release-notes-v0.3.0.md` — the previous release.
