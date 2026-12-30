# Local Video Playlist Broadcast

## What this document covers

A new broadcast source for hecate: instead of opening a camera, the broadcaster plays a
list of local video files back-to-back and pushes the result to the room as a normal
live stream.

This document is the **design** for that feature. Every claim marked *measured* was
verified in the real Electron 45 build on this machine; claims marked *unverified* are
listed explicitly in [§10](#10-what-is-still-unverified) and must not be treated as
proven.

---

## 1. Goal and non-goals

### Goal

When the broadcaster starts a broadcast they pick **Local playlist** instead of
**Camera**. The app then:

1. enumerates the video files in a directory the user selected (for example `S:/share`),
2. plays them one after another without a gap in the stream,
3. pushes the composite (picture + sound) through the existing live pipeline unchanged,
4. keeps showing which file is currently on air.

The camera path must keep working exactly as it does today.

### Non-goals

- No transcoding on the host. The file is decoded by Chromium and re-encoded to WebM by
  `MediaRecorder`, exactly like a camera frame is.
- No playlist file format (`.m3u`, `.pls`). A directory *is* the playlist.
- No multi-file audio crossfade.
- No change to `src/main/webm.js` (see [§9](#9-compatibility-with-the-existing-webm-pipeline)).

---

## 2. Architecture at a glance

```
┌──────────────────────── main process ────────────────────────┐
│                                                              │
│  media-source.js  (NEW)                                      │
│    ├─ ipc 'media:pickDirectory'  → dialog.showOpenDialog     │
│    ├─ ipc 'media:listDirectory'  → scan + sort + assign ids  │
│    └─ protocol 'hecate-media://' → serve file bytes           │
│         · Range requests (206)                               │
│         · Access-Control-Allow-Origin: *                     │
│         · id → absolute path lookup table (no path in URL)   │
│                                                              │
│  index.js  (MODIFIED, minimal)                               │
│    └─ registerSchemesAsPrivileged('hecate-media')            │
│                                                              │
│  webm.js  (UNCHANGED)                                        │
└──────────────────────────────┬───────────────────────────────┘
                               │ preload bridge
┌──────────────────────────────┴───────────────────────────────┐
│                         renderer                              │
│                                                              │
│  lib/playlist.js  (NEW)                                      │
│    class PlaylistPlayer                                      │
│      ├─ <video> decoder  (hidden, crossorigin=anonymous)     │
│      ├─ AudioContext → MediaElementSource →                  │
│      │      MediaStreamAudioDestinationNode  → audio track   │
│      ├─ <canvas>  → captureStream(30)        → video track   │
│      ├─ Worker timer → drawImage loop (not rAF)              │
│      └─ switch / skip / loop logic                           │
│                                                              │
│  components/BroadcastVideo.vue  (MODIFIED)                   │
│    ├─ source selector (camera | playlist)                    │
│    ├─ folder picker + file list                              │
│    └─ "now playing" chip while broadcasting                  │
│                                                              │
│  lib/i18n.js  (MODIFIED)  → new en/zh keys                   │
└──────────────────────────────────────────────────────────────┘
```

The composite `MediaStream` (canvas video track + WebAudio audio track) is handed to the
**existing** `MediaRecorder` in `BroadcastVideo.vue`. Everything downstream — chunk
publishing, P2P transport, the WebM framer, the viewer-side `MediaSource` — is untouched.

---

## 3. Measured facts this design rests on

All probes live under `.smoke/fileprobe/` (git-ignored). Electron 45.8.2 /
Chromium 156.0.8078.159 on Windows, asset `S:/share/八仙.mp4`
(H.264 High / AAC, 1920×810, 25 fps, 2 h 24 m, 2.3 GB), cut into two 10 s clips.

| # | Question | Result | Consequence |
|---|---|---|---|
| P1 | Can a local file be decoded by the renderer at all? | Yes. `probe://` custom scheme + `Range` → `206`, `Content-Range: bytes 0-1023/7533966`, `ACAO: *`; H.264/AAC MP4 decoded to 1920×810. | A custom scheme with Range support is the file-access layer. |
| P2 | Does the canvas get tainted by the local file? | No. `getImageData` returned non-zero pixels because the response carries `ACAO: *` and the element carries `crossorigin="anonymous"`. | `canvas.captureStream()` output can be re-encoded. |
| P3 | Does `MediaRecorder` survive switching the source file mid-recording? | Yes. 22 chunks / 1.29 MB, track `live`, no `recorder.error`, new file reached `readyState 4`. | **The recorder must never be rebuilt.** Switching files only changes `video.src`. |
| P4 | Does the WebAudio track survive the same switch? | Yes. `audioTrackState` `live` before and after the switch, `AudioContext` `running`. | One `MediaElementSource` node, one audio track, for the whole broadcast. |
| P5 | Is the produced WebM actually decodable? | Yes. `ffprobe` reads VP9 640×360 (and Opus 48 kHz stereo where audio was mixed in); `ffmpeg -f null -` reports **0 real decode errors**. | The viewer-side `SourceBuffer` will get valid WebM. |
| P6 | Is there sound in the mixed stream? | Yes. `volumedetect` → `mean_volume -25.7 dB`, `max_volume -9.7 dB`. | Audio reaches the wire. |
| P7 | What does `element.muted` / `element.volume = 0` do to the audio graph? | **Both silence it** (`peakAmplitude` 0 vs 0.1297 unmuted). | Never mute or zero the volume of the *decoder* element. Local silence must be achieved by not connecting the graph to `ac.destination` — see [§6.3](#63-audio). |
| P8 | Does the stream keep running while the window is in the background? | Yes, with the right driver. `requestAnimationFrame` degrades from 57.6 → 22.1 fps when the window is backgrounded; `setInterval` and a **Worker** timer hold **30.1 fps**. In a genuinely `hidden` window the Worker-driven loop painted **30.2 fps**, emitted **3 chunks/s / 129 KB/s**, and the produced file contains **241 frames** with `videoPaused: false`. | Drive the canvas from a **Worker** timer, not `rAF`. |
| P9 | Are the recorded artifacts byte-valid? | Yes. `switch-continuous.webm` (1.29 MB), `audio-across-switch.webm` (1.47 MB), `hidden-auto30.webm` (976 KB), `manual-frames.webm`, `hidden-frames.webm` all parse with `ffprobe`; only the two round-1 files are corrupt (7 bytes, a base64-over-IPC truncation that was fixed by passing `Uint8Array` instead). | The IPC transport for the probe was repaired; production uses the normal chunk path. |

### What the measurements mean for the design

The single most important result is **P3 + P4 together**: neither the video track nor the
audio track dies when the source file changes, as long as the `MediaRecorder` and the
`MediaElementSource` node are created **once** and live for the entire broadcast. That
is the same constraint the camera feature already hit ("`MediaRecorder` has no
`replaceTrack`, so it cannot be rebuilt mid-broadcast"), and the playlist design inherits
it — it simply never rebuilds anything.

---

## 4. Main process: `src/main/media-source.js` (new)

### 4.1 Directory selection and enumeration

Two IPC entry points:

| IPC | Payload | Result |
|---|---|---|
| `media:pickDirectory` | – | `{ ok, dir }` — `dialog.showOpenDialog({ properties: ['openDirectory'] })`. Cancelled → `{ ok: false, cancelled: true }`. |
| `media:listDirectory` | `{ dir }` | `{ ok, dir, files: [{ id, name, path, size }] }` |

`media:listDirectory` also accepts a **typed path** (e.g. `S:/share`) so the user is not
forced into a file dialog; the broadcaster panel gets a text field plus a *Browse* button.

Enumeration rules:

- Extension whitelist: `mp4 m4v mkv webm mov avi flv wmv mpg mpeg ts m2ts`.
- Only regular files, depth 1 (no recursion — a movie folder is flat; recursion would
  make the UI unpredictable).
- Sort by name using a **natural** comparison (`第2部` before `第10部`), not raw
  lexicographic order.
- Every file gets a short opaque `id` (a monotonically increasing counter rendered as
  base36). The id → absolute path map lives in the main process only.

### 4.2 The `hecate-media://` scheme

Registered with:

```js
protocol.registerSchemesAsPrivileged([{
  scheme: 'hecate-media',
  privileges: {
    standard: true, secure: true, supportFetchAPI: true,
    stream: true, bypassCSP: true, corsEnabled: true,
  },
}])
```

`registerSchemesAsPrivileged` **must be called at module load time**, before
`app.whenReady()` — Electron throws otherwise. `src/main/index.js` therefore gains one
top-level call.

`protocol.handle('hecate-media', …)` serves `hecate-media://f/<id>`:

- Look the id up in the table → absolute path. An unknown id → `404`.
- Respond with `Content-Type: video/mp4` (or `application/octet-stream`),
  `Accept-Ranges: bytes`, `Access-Control-Allow-Origin: *`.
- Honour `Range` with `206` + `Content-Range` — required, because a 2.3 GB file must be
  seekable and must not be buffered whole.
- **The URL never contains a filesystem path.** There is no user-supplied path to
  traverse. This is deliberate: the id table makes directory traversal, `..` sequences
  and symlink/junction escapes structurally impossible rather than filtered by a
  blocklist.

The id table is **not** cleared on every enumeration. The original rule was "clear it when the
user picks a different folder", and the probe showed that rule has a side effect: as soon as
the renderer enumerates any other directory (e.g. the user hits *rescan*), the id of the file
that is currently playing stops resolving, the decoder errors out and the whole playlist
breaks. The rule is now: **an id stays valid once it has been handed out**, until
`clearDirectory()` is called explicitly (when the broadcast stops). The id is opaque and only
ever points at a file the user has explicitly listed, so keeping it grants no extra access.
Enumerating the same directory again reuses the existing ids (via the `pathIndex` map).

### 4.3 Why not `file://` or `webSecurity: false`

- `file://` gives the renderer opaque origins and taints the canvas, so
  `canvas.captureStream()` cannot be re-encoded (P2).
- `webSecurity: false` would disable the same-origin policy for the whole app.

The custom scheme keeps `webSecurity` on and still yields an origin-clean canvas (P2).

---

## 5. Renderer: `src/renderer/lib/playlist.js` (new)

A single class owns the whole playlist side of the broadcast.

```js
class PlaylistPlayer {
  // --- lifecycle ---
  async load(files)          // take the enumerated list, keep it
  async start()              // build graph, start decoder, return MediaStream
  stop()                     // tear everything down
  // --- transport ---
  async playFile(index)      // point the decoder at a file and start playing it
  next() / skip()            // manual controls
  // --- events ---
  onFileChange(cb)           // (name, index, total) → UI
  onError(cb)                // (code, detail) → UI
}
```

### 5.1 The two media elements

There are **two** `<video>`-ish sources and they must not be confused:

| Element | Purpose | `muted` / `volume` |
|---|---|---|
| **Decoder** `<video>` (hidden) | decodes the local file | **never muted, never volume 0** (P7) |
| **Stage** `<video>` (existing, in `BroadcastVideo.vue`) | shows the composite to the broadcaster | may be muted freely — it carries no audio of its own |

This distinction is the single easiest thing to get wrong: muting the *decoder* kills the
audio of the whole broadcast (P7), while muting the *stage* element is harmless.

The decoder element gets `crossorigin="anonymous"` so the response's `ACAO: *` keeps the
canvas clean (P2).

### 5.2 Picture path

```
decoder <video>  ──drawImage──▶  <canvas>  ──captureStream(30)──▶  video track
```

- Canvas size: fixed output resolution, **1280×720** by default, with the source fitted
  inside it (letterbox, aspect preserved). The camera path keeps its own 600×300.
- `captureStream(30)` — the *automatic* mode, not `captureStream(0)` + `requestFrame()`.
  Both were measured to work. **Caveat:** the container frame-rate metadata is not
  meaningful here — both outputs (automatic mode and manual `requestFrame`) report
  `r_frame_rate=1000/1` (variable frame rate), so **judge the frame rate by the number of
  frames actually recorded in the window, not by that field.**
  Measured: a 15 s recording window produced **422 frames ≈ 28 fps** (the canvas is driven
  by the Worker at 30 fps).
- **The draw loop is driven by a `Worker` timer, not `requestAnimationFrame`.** P8:
  `rAF` degrades to ~22 fps when the window is backgrounded, while a Worker timer holds
  30 fps and keeps the encoder fed in a genuinely hidden window.

### 5.3 Audio

```
decoder <video> ──createMediaElementSource──▶ node
                                                ├─▶ MediaStreamAudioDestinationNode ──▶ audio track
                                                └─▶ (optionally) ac.destination
```

- `MediaElementAudioDestinationNode` gives a live track that stays live across source
  switches (P4).
- **Do not** connect the node to `ac.destination` if the broadcaster should not hear the
  movie on their own machine. Not connecting it means the sound goes into the broadcast
  only. (P5/P6 confirmed the mixed file carries audible Opus; the "no local sound" part
  follows from not connecting to `ac.destination` and still needs an end-to-end check.)
- If local playback *is* wanted, connect through a `GainNode` so a "mute preview" toggle
  can be implemented without touching the decoder element.

### 5.4 Track assembly

```js
const mixed = new MediaStream([
  ...canvasStream.getVideoTracks(),
  ...audioDest.stream.getAudioTracks(),
])
```

`mixed` is what `BroadcastVideo.vue` hands to `new MediaRecorder(mixed, …)`.

---

## 6. Broadcast flow

### 6.1 Choosing the source

Before broadcasting, the stage bar gains a source selector:

```
[ Camera ▾ ]   ← existing device dropdown, unchanged
[ Local playlist ]   ← new
```

Selecting *Local playlist* reveals a panel with:

- a path field (pre-filled with the last used folder, e.g. `S:/share`) and a *Browse*
  button,
- the enumerated file list with sizes and the total count,
- the count of files that will be played.

Selecting *Camera* hides the panel and restores today's behaviour unchanged.

The camera and playlist paths are **mutually exclusive**: choosing one resets the other.
The playlist never calls `getUserMedia`, so a broadcaster using it needs **no camera
permission at all**.

### 6.2 Start

```js
// in BroadcastVideo.vue
if (this.sourceMode === 'playlist') {
    stream = await this.playlist.start()      // composite MediaStream
} else {
    stream = await tryGetUserMediaStream(...)  // unchanged
}
const recorder = new MediaRecorder(stream, {
    mimeType: self.mimeType,                   // unchanged: pickBroadcastMimeType()
    videoBitsPerSecond: this.videoBitrate,     // 256000 for camera, 1_500_000 for playlist
    audioBitsPerSecond: 128000,
})
recorder.start(300)                            // unchanged
```

`mimeType` stays `pickBroadcastMimeType()` so the broadcaster and every viewer agree on
`video/webm;codecs=vp9,opus` — the existing rule that the recorder and the `SourceBuffer`
must share one MIME string.

The bitrate differs per source because 256 kb/s was chosen for a 600×300 camera preview
and would look terrible for a 1280×720 movie.

### 6.3 Switch behaviour

Trigger: the decoder element fires `ended`, or the user presses *Skip*.

```
ended
  └─▶ canvas filled black (transition frame)
  └─▶ decoder.src = next file; decoder.load()
  └─▶ await 'loadeddata'  → canvas cleared to black, drawing resumes
  └─▶ decoder.play()
  └─▶ emit onFileChange(name, index, total)
```

- The `MediaRecorder` is **never** touched. That is the whole point (P3).
- The audio track keeps running (P4); the new file's sound starts as soon as it decodes.
  There is a short silent gap at the cut — inherent to concatenating two files, and
  acceptable for a movie playlist.
- If `play()` is rejected (autoplay policy) the player falls back to: `unmuted` attempt →
  wait for a user gesture → retry. If the retry also fails, emit `err.playlistAutoplay`
  and skip to the next file. *This path is not yet exercised on the real app — see
  [§10](#10-what-is-still-unverified).*

### 6.4 Loop

The playlist wraps: after the last file, it returns to the first. Playback order is the
natural-sorted enumeration order from [§4.1](#41-directory-selection-and-enumeration).
A "shuffle" mode is explicitly **out of scope** for the first cut.

### 6.5 End of broadcast

`closeBroadcast()` already stops the recorder, waits for pending sends and then clears
the stream. The playlist adds one step: `playlist.stop()` releases the decoder element,
closes the `AudioContext` and clears the id table in the main process. The existing
`MediaRecorder` shutdown order must not change — the last chunk still has to be flushed.

---

## 7. Error handling

| Situation | Behaviour | i18n key |
|---|---|---|
| Folder does not exist / unreadable | List stays empty, inline hint on the panel | `err.playlistFolderUnreadable` |
| Folder has no video files | Inline hint, broadcast button disabled | `err.playlistEmptyFolder` |
| A file fails to decode | Skip it, count it, show the count in the status line | `err.playlistFileFailed` |
| **Every** file failed to decode | Stop the broadcast and report | `err.playlistAllFailed` |
| File disappeared mid-playback | Same as "failed to decode" | `err.playlistFileFailed` |
| `play()` rejected by autoplay policy | Prompt for a gesture, then retry once | `err.playlistAutoplay` |
| Main-process IPC error | Generic error toast | `err.playlistFailed` |

A file that fails is **skipped, not fatal** — one corrupt file in a 30-file folder must
not end the broadcast. Only "every file failed" stops it.

---

## 8. UI and i18n

New keys, added to **both** `en` and `zh` tables of `src/renderer/lib/i18n.js`
(the two tables must stay key-for-key identical; the current count is 189 each):

```
bv.source                 bv.sourceCamera       bv.sourcePlaylist
bv.pickFolder             bv.browseFolder       bv.folderHint
bv.playlistEmpty          bv.playlistFiles      bv.playlistSelected
bv.nowPlaying             bv.playlistSkip       bv.playlistEmptyHint
bv.localMonitor           bv.localMonitorOn     bv.localMonitorOff
bv.audioOutput            bv.audioOutputAuto
err.playlistFolderUnreadable  err.playlistEmptyFolder  err.playlistFileFailed
err.playlistAllFailed         err.playlistAutoplay     err.playlistFailed
err.audioOutputGone
```

While broadcasting in playlist mode the stage bar shows a chip with the current file
name and its position, next to the existing room-id chip:

```
[ 八仙.mp4  1/3 ]   [ room-1234 ]
```

The broadcaster can also press *Skip* to jump to the next file without stopping the
broadcast — this is now **wired up** (see §18): while broadcasting, a *Playlist control*
panel sits at the bottom-left of the stage. Its title row collapses; inside it is the full
file list as clickable rows (click a row to switch to that file) plus a *Skip* button.

```
[ Playlist control   Click a file to jump · Skip plays the next one   ▾ ]
[ Now playing: 八仙.mp4                                       [ Skip ] ]
[ 1  八仙.mp4   12.4 MB ]
[ 2  clipB.mp4    8.1 MB ]
[ 3  clipC.mp4    9.7 MB ]
```

Three new keys (added to both tables):

```
bv.playlistLiveTitle          bv.playlistPickHint
err.playlistSwitchFailed
```

---

## 9. Compatibility with the existing WebM pipeline

**No change to `src/main/webm.js`.**

The `WebMFramer` re-splits `MediaRecorder` output on Cluster boundaries so that late
joiners receive an init segment plus a keyframe-aligned tail. The playlist produces
output from the *same* `MediaRecorder` with the *same* MIME string; the only difference
is that the picture content changes at file boundaries. Cluster boundaries and keyframe
placement are decided by the VP9 encoder, not by the source, so the framer's assumptions
still hold.

The same argument covers the viewer side: `sb.mode = "sequence"` and the existing
`appendBuffer` queue keep working, because the byte stream is still one continuous WebM
stream. A source switch is just "the picture changed".

**This file is currently being modified by a parallel work stream. This design does not
touch it, and the implementation must not either.**

---

## 10. What is still unverified

These are open items. They are *not* covered by the probes and must not be reported as
proven:

1. **End-to-end viewer continuity across a file switch — measured (equivalent chain). The
   conclusion: the current WebM pipeline is _unreliable_ on Chromium 156 (the recorder's cold
   start always produces a large timeline gap; whether the viewer stalls depends on where that
   gap falls relative to the cluster boundaries), while the MP4/fMP4 route passes
   **12/12 rounds**.**
   - **WebM side:** repeated recordings through the real product path (real `playlist.js` →
     `captureStream` → `MediaRecorder`). In every group, **round 1 — the cold-start recording —
     stalls**: only 9–11 frames presented, stopping at 0.31–0.33 s. Rounds 2–6 in the same
     process are fine: 256–265 frames presented, with the colour timeline crossing three file
     switches. Four independent groups (VP9 synthetic ×2, VP8 synthetic ×1, VP9 real source ×1)
     all show exactly this shape.
   - Those five "working" rounds also show that **"WebM can never show a picture" is wrong** —
     same code, same machine, same container: sometimes it plays, sometimes it does not.
   - Whether it plays depends on whether the artifact's video track opens with a large gap and
     whether that gap **straddles a cluster boundary** (the criterion holds with **zero
     counterexamples over 38 samples**, see §13 "Why the viewer sometimes shows no picture"). The cold-start
     gap is produced by the encoder warming up inside `MediaRecorder`; **the product cannot
     control it** ⇒ the pipeline is unreliable, and **no bitrate/frame-rate knob fixes it**.
   - **MP4/fMP4 side:** 6/6 rounds pass with synthetic clips (230–257 frames presented) and
     6/6 rounds pass with the real 1920×810 source, crossing three switch points with no
     SourceBuffer errors. Details in §13 "The MP4/fMP4 route".
2. **Long-file behaviour.** `S:/share/八仙.mp4` is 2 h 24 m / 2.3 GB. The probes used
   10 s clips. A 30-minute run is needed to confirm memory stays flat, chunk cadence
   stays at 3/s, and no drift accumulates between the decoder clock and the encoder clock.
3. **Autoplay policy on `play()` after a source switch** in the real app.
4. **Audio/video sync at the cut.** The audio track stays live across the switch (P4),
   but the resulting offset at the boundary has not been measured.
5. **Encoder cost is now quantified (two independent, aligned measurements).** Like-for-like
   (same product path, same machine, recording phase and playback phase measured separately,
   same source material):
   - **Real source (1920×810)**: MP4/H.264 recording phase **≈0.41 cores** (gpu-process ≈0.27 /
     renderer ≈0.11 → **hardware encoding**) vs VP9 recording phase **≈0.99 cores**
     (renderer ≈0.82 → **software encoding**). Viewer-side decoding/playback: MP4 ≈0.46 cores
     vs VP9 ≈0.64 cores.
   - **Synthetic small clips**: MP4 ≈0.39 cores vs VP9 ≈0.51 cores.
   ⇒ Switching to H.264 removes about **0.58 cores** of total load and **~87 %** of the
   renderer-process load (0.82 → 0.11 cores). Full numbers in §13 "Encoder cost and GPU
   acceleration".
   **Cross-runtime re-run (Chrome 159):** same machine, same day, plain Chrome 159.0.8154.112 —
   MP4 recording phase ≈0.40 cores (renderer ≈0.10 / gpu ≈0.26), VP9 ≈0.94 cores
   (renderer ≈0.81) ⇒ **changing the browser version does not change the conclusion.**
   See §13 "Platform and version coverage (measured)".
   **Caveat: these levers (lower resolution / lower frame rate / VP8) only mean something for
   the WebM container; since item 1 measured the WebM pipeline unreliable, they cannot rescue
   the current pipeline — cost comes down by switching to MP4/fMP4 + H.264 (hardware encoding).**
6. **GPU acceleration: only H.264 / HEVC have hardware encoders; this machine has none for
   VP9 / VP8 / AV1.** `chrome://gpu` reports `Video Encode: Hardware accelerated`, but its
   encode-capability table lists only h264 and hevc — consistent with the hardware (GTX 1080 /
   Pascal, whose NVENC covers H.264 and HEVC only). **The current VP9/WebM pipeline therefore
   cannot use GPU-accelerated encoding.** H.264 on the hardware path costs only ≈0.41 cores in
   the recording phase (load moves from renderer to gpu-process), and the viewer's
   `MediaSource` accepts H.264-in-MP4 (see item 9).
7. **A real directory has been exercised on the real machine**: `S:/share` lists one file
   (`八仙.mp4`) and a bad directory returns `stat failed: ENOENT`. Scanning a folder with
   thousands of files is still unmeasured (see item 9).
8. **Confirming that not connecting the graph to `ac.destination` really keeps the
   broadcaster's machine silent** while the stream keeps its audio.
9. **Switching to MP4/fMP4 to unlock hardware encoding — measured; the route works and is
   stable (12/12 rounds pass).** Chromium 156's `MediaRecorder` produces
   `video/mp4;codecs=avc1.42001f,mp4a.40.2` directly; the artifact is fragmented MP4
   (fMP4, `moov` at the head). All three viewer-side `MediaSource` modes play continuously
   and cross the switch, and the encoding load lands in the gpu-process = hardware encoding.
   Repeatability: 6/6 rounds with synthetic clips and 6/6 rounds with the real 1920×810
   source play continuously. Details in §13 "The MP4/fMP4 route".
   The **product-side wiring is done as of this round**: the MIME candidate table (MP4 first), the
   WebM fragmenter → container-aware fragmenter, MIME consistency between the two ends, and the
   **fMP4 late-joiner catch-up** (`ftyp + moov` plus the nearest keyframe `moof`) are all in place,
   and both the WS and the P2P paths were exercised on the real machine (see §13 "Product wiring
   and end-to-end measurement").
   Also **the MP4 chunk granularity / end-to-end latency is unmeasured**: measured at ≈2.2 s per
   chunk (WebM ≈0.3 s per chunk).
10. **Directory scanning performance** on a folder with thousands of files.
11. **Platform and version coverage — partly measured (details in §13 "Platform and version
    coverage (measured)").**
    - **macOS MP4 support: recording works, the viewer side does not (yet).**
      On macmini (macOS 12.7.6 / Intel Iris / Chrome 150) `MediaRecorder` produces a
      1.9 MB / 8.94 s H.264 fMP4 and `chrome://gpu` reports
      `Video Encode: Hardware accelerated`. But ① **the audio codec differs per platform**
      (Windows writes AAC, macOS writes Opus), so a hard-coded
      `avc1.42001f,mp4a.40.2` fails on macOS; ② appending the macOS fragments to the viewer's
      `MediaSource` **intermittently loses a fragment** inside Chrome's demuxer, so `buffered`
      splits into two ranges and the viewer stalls (the file itself is fine: ffprobe reads
      251 frames with no timeline hole).
      ⇒ **the MP4 route cannot be called "verified" on macOS.**
    - **Chrome 158+ D3D12 hardware-encoding path: not verifiable on this machine** (not
      "untested" — *untestable* here). `chrome://gpu` shows Chrome's own workaround
      `disable_d3d12_video_encoder` (*Disable D3D12 video encoder on Windows versions older
      11 24H2*); this machine runs Windows 10 22H2 ⇒ **the D3D12 video-encoding path is not
      even enabled here.** All we can show is that hardware encoding still works (Chrome 159:
      MP4 recording phase ≈0.40 cores, load in the gpu-process).
      **Verifying the D3D12 path itself needs Windows 11 24H2 or newer — the item stays open.**
    - Side result: **the WebM cold-start stall reproduces in standalone Chrome 159**
      (round 1 STALL, rounds 2–6 PLAY) but **did not reproduce on macOS Chrome 150**
      (6/6 rounds PLAY) ⇒ so far the failure is only observed on Windows.

---

## 11. Implementation steps

Each step is independently verifiable.

| Step | Content | Verification |
|---|---|---|
| 1 | `src/main/media-source.js`: id table, `media:listDirectory`, `media:pickDirectory`, `hecate-media://` with Range. Register the scheme in `index.js`. | IPC returns a file list; `curl`-style Range fetch returns `206`. |
| 2 | `src/renderer/lib/playlist.js`: decoder element, `MediaElementSource` → destination node, canvas + `captureStream(30)`, **Worker-driven** draw loop. | Standalone probe page: composite stream has one live video track and one live audio track. |
| 3 | Switch and loop logic, black transition frame, skip handling. | Recording across a switch produces continuous chunks with no `recorder.error` (re-run of P3). |
| 4 | `BroadcastVideo.vue`: source selector, folder panel, file list, "now playing" chip, per-source bitrate, teardown in `closeBroadcast`. | Manual UI pass in the packaged app. |
| 5 | `i18n.js`: the new keys in `en` and `zh`. | Key sets identical (currently 135 each; +18 here). |
| 6 | End-to-end: broadcaster runs a playlist, a viewer joins, the cut happens live. | Viewer keeps playing through the cut; the viewer's `videoerror` stays clear. |
| 7 | Long-run soak (≥30 min) on a real 2 h 24 m file. | Flat memory, steady 3 chunks/s, no viewer stall. |

Steps 1–3 are testable with a small standalone probe page (the pattern already used by
`.smoke/fileprobe/`) and do not require the full app.

---

## 12. Files touched

| File | Change |
|---|---|
| `src/main/media-source.js` | **new** — directory enumeration + `hecate-media://` |
| `src/main/index.js` | **modified** — one `registerSchemesAsPrivileged` call, require the new module |
| `src/preload/preload.js` | **modified** — expose `mediaPickDirectory` / `mediaListDirectory` |
| `src/renderer/lib/playlist.js` | **new** — `PlaylistPlayer` |
| `src/renderer/components/BroadcastVideo.vue` | **modified** — source selector, folder panel, now-playing chip, teardown |
| `src/renderer/lib/i18n.js` | **modified** — new en/zh keys |
| `src/main/webm.js` | **unchanged** (parallel work stream) |

---

## 13. Implementation record (steps 1–3)

Steps 1–3 of §11 are implemented and were exercised on a real Electron 45.8.2 run.
This round additionally quantified the **encoder CPU cost** (§10 item 5), investigated
**GPU acceleration feasibility**, and **measured §10 items 1 and 9** (viewer continuity across a
switch, and the MP4/fMP4 route) — see the last three subsections of this section.

### What exists now

| Piece | Where | Notes |
|---|---|---|
| Enumeration + id table + protocol | `src/main/media-source.js` | `listDirectory()`, `pickDirectory()`, `clearDirectory()`, `hecate-media://f/<id>` with Range. |
| Scheme registration | `src/main/index.js` | the module is required at module level (so `registerSchemesAsPrivileged` runs before ready) and `installMediaProtocol()` is called inside `app.whenReady()` before `createWindow()`. |
| IPC bridge | `src/preload/preload.js` | `mediaPickDirectory()` / `mediaListDirectory(dir)`. |
| Player | `src/renderer/lib/playlist.js` | `PlaylistPlayer`: hidden decoder, `MediaElementSource` → `MediaStreamAudioDestinationNode` + zero-gain monitor branch, 1280×720 canvas, `captureStream(30)`, **Worker-driven** draw loop, switch / loop / skip, black transition frame, skip-on-decode-failure, 15 s per-file load timeout. |

Steps 4 (`BroadcastVideo.vue` UI) and 5 (i18n keys) are **not** implemented yet.

### What was measured on the real machine

Probe harness: `.smoke/playlist/` (git-ignored). It reuses the **product** modules — the probe
`main.js` requires the real `src/main/media-source.js`, the probe page imports the real
`src/renderer/lib/playlist.js`, and the probe preload wraps the real `src/preload/preload.js` —
so a probe pass cannot hide a product-code bug. The probe page is served over a local HTTP
server because `file://` pages cannot do ESM imports.

- `media:listDirectory` → 4 files, natural order `broken.mp4, clipA.mp4, clipB.mp4, clipC.mp4`;
  `S:/share` → 1 file; a bad directory → `{ ok: false, error: 'stat failed: ENOENT' }`.
- Range request → `206`, `Content-Range: bytes 0-1023/538444`, `Content-Length: 1024`,
  `ACAO: *`, `content-type: video/mp4`; an unknown id → `404`.
- `broken.mp4` → `playlistFileFailed` (skipped, not fatal), playback continues with `clipA`.
- Auto-switch `clipA → clipB → clipC`; `skip()` switches immediately; `playFile(files.length)`
  wraps back to index 0.
- Composite stream stayed `live` on both tracks, `AudioContext` state `running`, and the
  centre 64×64 pixels of the canvas were non-zero in 4096/4096 samples (`getImageData`
  did not throw → the canvas was not tainted).
- Recording produced 45 chunks / 2,661,740 B with no `recorder.error`, MIME
  `video/webm;codecs=vp9,opus`.
- Product check of the artifact: `ffprobe -count_frames` → VP9 1280×720, 422 frames;
  `ffmpeg -f null -` → 0 real decode errors; `volumedetect` → `mean_volume -30.1 dB`,
  `max_volume -14.7 dB`.
- `npm run build` succeeded (21 modules); a 20 s `electron .` boot logged
  `media-source: protocol hecate-media:// installed` with no errors from the new modules.

### Encoder cost and GPU acceleration (measured this round)

**Harness**: still `.smoke/playlist/`. The external sampler (`run-cpu2.ps1`) reads process CPU
once per second and splits the Electron processes into browser / renderer / gpu-process / utility
using the `--type=` flag in `Win32_Process` command lines, then aligns them with the probe's phase
boundaries (`out\phases-<tag>.log`, wall-clock epoch ms) to get "total cores per phase" and
"cores per process type". The unit is **occupied logical cores** (40 on this machine); 1.0 core
means one core fully busy. The probe page reuses the real `playlist.js`, and the encoding path is
the product path (canvas → `captureStream` → `MediaRecorder`).

**(1) What the production path actually costs** (VP9, 1280×720@30, source 1920×810)

| Phase | Cores | Meaning |
|---|---|---|
| `p1_idle` | 0.243 | idle |
| `p2_decode_only` | 0.164 | decode only, no draw, no record |
| `p3_draw720_norec` | 0.178 | decode + letterbox scale + canvas draw |
| **`p4_draw720_rec`** | **1.114** | **production path: plus MediaRecorder(VP9)** |
| `p5_draw360_rec` | 0.460 | same, but output 640×360 |
| `p6_draw810_noscale` | 0.223 | draw at 1920×810, no scaling |
| `p11_draw720_rec_hidden` | 1.069 | same as `p4`, but window minimised |

- `p4 − p3 = +0.936 cores` → essentially all of the cost is VP9 **software** encoding.
- `p3 − p2 = +0.014 cores` → decoding + scaling + `captureStream` are nearly free (decode goes
  through NVDEC, scaling through Skia Ganesh GL — both already on the GPU).
- `p6 − p3 = +0.045 cores` → drawing at 1920×810 *without* scaling actually costs 0.045 cores
  **more**, so the bottleneck is not scaling / pixel movement.
- `p11 − p4 = −0.045 cores` → minimising the window does **not** save CPU (the Worker timer keeps
  running, as designed in §5.2).

**(2) Backend determination: by process attribution, not by API return value**

`VideoEncoder.isConfigSupported(..., {hardwareAcceleration:'prefer-hardware'})` returning true
does **not** mean a hardware encoder was selected; same for `MediaRecorder.isTypeSupported`. The
real criterion is *where the load lands*: software encoding burns CPU in the renderer, hardware
encoding moves it to the gpu-process.

| Round | Codec | Total cores | renderer | gpu-process | browser | utility |
|---|---|---|---|---|---|---|
| r3-s1 | VP9 720p30 | **1.099** | **0.871** | 0.174 | 0.047 | 0.007 |
| r3-s2 | H.264(avc1) 720p30 | **0.408** | 0.132 | **0.245** | 0.030 | 0.001 |
| r3-s3 | VP9 360p30 | 0.460 | 0.336 | 0.095 | 0.028 | 0 |
| r3-s4 | H.264 360p30 | 0.323 | 0.159 | 0.112 | 0.052 | 0.001 |
| r3-s5 | VP9 720p15 | 0.615 | 0.526 | 0.054 | 0.031 | 0.005 |
| r3-s6 | WebCodecs avc prefer-hardware | 0.487 | 0.153 | 0.269 | 0.060 | 0.005 |
| r3-s7 | WebCodecs avc prefer-software | 0.444 | 0.322 | 0.105 | 0.017 | 0 |
| r3-s8 | WebCodecs vp9 prefer-software | 0.968 | 0.820 | 0.114 | 0.028 | 0.006 |
| r3-s9 | WebCodecs vp9 prefer-hardware | — | — | — | — | — |
| u1-u1 | **H.264-in-WebM** 720p30 | **0.393** | 0.090 | **0.293** | 0.103 | 0.021 |
| u1-u2 | HEVC(MP4) 720p30 | **0.381** | 0.069 | **0.269** | 0.038 | 0.005 |
| u1-u3 | AV1(MP4) 720p30 | **1.629** | **1.502** | 0.091 | 0.033 | 0.002 |
| u1-u4 | VP8-in-WebM 720p30 | 0.668 | 0.545 | 0.095 | 0.026 | 0.002 |

r3-s9 is `supported: false` (this machine has no VP9 hardware encoder), so that row has no numbers.

Conclusion: on the VP9 path, 79% of the CPU (0.871 / 1.099) sits in the renderer = software
encoding; on the H.264 path the renderer drops to 0.13 and the load moves to the gpu-process =
hardware encoding. Same spec, difference of **0.691 cores** (VP9 1.099 → H.264 0.408).

**Independent reproduction (probe23 / 24, real material, recording phase and playback phase
measured separately)**: MP4/H.264 recording phase **≈0.41 cores** (renderer ≈0.11 / gpu ≈0.27),
VP9 recording phase **≈0.99 cores** (renderer ≈0.82) — consistent with the 0.408 / 1.099 above
within the 0.1-core precision. See "Repeatability and the final CPU comparison" below.

**(3) Which hardware encoders this machine actually has** (`chrome://gpu` + WebCodecs matrix)

`chrome://gpu` → `Video Encode: Hardware accelerated`; but **Video Acceleration Information →
Encoding lists only h264 and hevc main** — no vp9 / vp8 / av1 — consistent with the hardware:
NVIDIA GTX 1080 (Pascal, GP104), whose NVENC covers H.264 and HEVC only. (The same page also
shows `GL_RENDERER = ANGLE (NVIDIA GeForce GTX 1080 … Direct3D11)` and
`Driver D3D12 feature level : D3D 12.1`, but ANGLE itself reports `supportsDx12: false`, so the
D3D11 backend is what is actually used.)

| codec | prefer-hardware | prefer-software | no-preference |
|---|---|---|---|
| `vp09.00.10.08` | **false** | true | true |
| `vp8` | **false** | true | true |
| `avc1.42E01F` | **true** | true | true |
| `avc1.640028` | **true** | true | true |
| `hev1.1.6.L93.B0` | **true** | **false** | true |
| `av01.0.08M.08` | **false** | true | true |

HEVC's `prefer-software` being false confirms it: HEVC has only a hardware path on this machine.

**(4) Why "use the hardware encoder" is not a one-line MIME change**

The H.264 hardware artifact does record fine (`video/webm;codecs=h264,opus` → ffprobe: h264
1280×720 / 339 frames / opus 200 frames), but the viewer cannot play it:

| MIME | `MediaRecorder.isTypeSupported` | `MediaSource.isTypeSupported` |
|---|---|---|
| `video/webm;codecs=vp9,opus` | true | **true** |
| `video/webm;codecs=vp8,opus` | true | **true** |
| `video/webm;codecs=h264,opus` | true | **false** |
| `video/webm` (no codecs) | true | **false** |
| `video/mp4;codecs=hev1.1.6.L93.B0,mp4a.40.2` | true | true |
| `video/mp4;codecs=avc1.42001f,mp4a.40.2` | true | true |
| `video/mp4;codecs=av01.0.08M.08` | true | true |

Replaying the real artifacts recorded in probe8 the way a viewer does (MediaSource →
`addSourceBuffer(mime)` → `appendBuffer` → `<video>` produces frames):

- VP9 artifact: `readyState 4`, `videoWidth 1280`, `playing=true`, played to 1.95 s ✅
- VP8 artifact: `readyState 4`, `videoWidth 1280`, `playing=true`, played to 1.96 s ✅
- **H.264-in-WebM artifact: `addSourceBuffer` cannot even be called** (`isTypeSupported=false`) ❌

`src/main/webm.js` itself is **codec-agnostic** (it parses only EBML / Segment / Cluster /
SimpleBlock and never looks at the CodecID inside Tracks), so structurally it can fragment
H.264-in-WebM; the blocker is the viewer's `addSourceBuffer(self.mimeType)`. To make use of
H.264 hardware encoding the container has to become MP4/fMP4, which touches the WebM
fragmenter, the P2P chunk format and the viewer-side MediaSource at once — an architectural
change. **That route was verified later this round** (see "The MP4/fMP4 route" below):
`MediaSource.isTypeSupported('video/mp4…')=true` turned out to be the case for the chunks
`MediaRecorder` really produces, and the viewer played them continuously across the switch.

**(5) Levers that fit the current architecture** (same WebM container, same pipeline)
**⚠ But these levers cannot rescue the current pipeline**: §10 item 1 measured the viewer
behaviour as **unreliable** (the cold-start round stalls permanently); they only matter until
the container changes.

| Lever | Total cores | vs production path | Notes |
|---|---|---|---|
| Status quo: VP9 1280×720@30 | 1.099 (r3-s1) / 1.247 (knob1-q1) / **0.99 (probe24, real material)** | — | software encoding |
| **Output 640×360** | 0.460 (r3-s3) | **−0.639 cores** | artifact ffprobe: VP9 640×360 / 357 frames |
| **Drop to 15 fps** | 0.615 (r3-s5) | **−0.484 cores** | artifact ffprobe: VP9 1280×720 / **175 frames** (≈15 fps — the knob really takes effect) |
| **VP8 instead of VP9** | 0.668 (u1-u4) / 0.758 (knob1-q2) | **−0.43 … −0.58 cores** | same WebM container, viewer-side MSE proven to play it — but on the **product real path it stalls too** (probe20 round 1: gap 308→737 ms straddling a cluster boundary), and higher bitrate / lower quality at the same target rate |
| AV1 | 1.629 (u1-u3) | **+0.53 cores** | Chromium only has a software AV1 encoder — more expensive than VP9, avoid |

**(6) Measurement caveats**

- The unit is "occupied logical cores" (40 on this machine), not a percentage; 1.0 core = one core
  fully busy.
- Phases are aligned by wall-clock epoch ms with a maximum skew of 1.44 s (phases themselves are
  12.7–13.2 s), so the numbers are readable to roughly 0.1 core — not sub-second precision. The
  raw CSV and phase logs are archived with the evidence.
- `kbps` is approximate: the byte count is taken before `rec.stop()`, so the final flush is missed.
- All conclusions cover **this machine** only (GTX 1080 / Pascal / ANGLE-D3D11 / Chromium 156).
  Chrome 158 switched Windows to the D3D12 video encoding API, which changes the encoder
  capability table (https://developer.chrome.com/blog/d3d12-video-encoding ); Electron 45.8.2 here
  is Chromium 156 and still uses the Media Foundation (MFT) path.
- Probe correction (to avoid a wrong conclusion): using `new VideoFrame(canvas)` as a WebCodecs
  frame source makes the canvas readback drag the main thread down to ~1 fps, and then hw / sw /
  vp9 all look equally slow — **that setup cannot be used to compare encoder speed**. Switching
  to `MediaStreamTrackProcessor` (taking VideoFrames straight off the video track) restored 30 fps,
  and every WebCodecs number above comes from the corrected setup.

### Why the viewer sometimes shows no picture: the WebM cluster boundary lands on the video track's timeline gap (measured this round)

**Conclusion first**: this is not about bitrate, frame rate, or the "PTS gap"; it is a
**container structure** problem — specifically, **whether the video track's timeline gap
straddles a cluster boundary**. The criterion: a gap that straddles a boundary stalls; a gap
that falls entirely inside one cluster plays (zero counter-examples across **38 samples**).
That condition is decided by `MediaRecorder` itself and the product cannot control it ⇒ the
current WebM pipeline is **unreliable**, not "always fails to show a picture" — the same code
sometimes plays and sometimes stalls.

How it was isolated (one variable per round; "does it play" is judged by the number of
frames presented through `requestVideoFrameCallback`):

| Round | File | What changed | Viewer-side MSE result |
|---|---|---|---|
| probe13 | `rec-switch-span.webm` | as-is | presents **11** frames, mediaTime stuck at 0.32 s ❌ |
| probe13 | same | `<video src=blob>` directly (bypasses MSE) | presents **308** frames, plays to 10.98 s ✅ |
| probe14 r2 | `rec-switch2.webm` (re-recorded on the real product path) | — | presents **9** frames ❌ |
| probe14 r4 | `remux-copy.webm` | `ffmpeg -c copy` (the gap preserved verbatim) | presents **226** frames, crosses the switch ✅ |
| probe15 B | `fix-cluster.webm` | only the Cluster size made explicit | 11 frames ❌ |
| probe15 C | `fix-all.webm` | Segment + Cluster sizes both explicit | 11 frames ❌ |
| probe15 D | `live-copy.webm` | `ffmpeg -live 1` (Segment still unknown-size) | presents **286** frames ✅ |
| probe16 F | `recluster-1000.webm` | **only the cluster grouping changed** (1 s clusters), every other byte identical | presents **283** frames ✅ |
| probe16 G | `recluster-350.webm` | only the cluster grouping changed (350 ms clusters) | 11 frames ❌ |
| probe17 H | `videoalign-min350.webm` | regrouped so that every cluster starts with a video frame | 11 frames ❌ |
| probe17 I | `videoalign-350.webm` | one frame per cluster (317 clusters) | 11 frames ❌ |
| probe18 J | `recluster-800.webm` | only the cluster grouping changed (800 ms clusters) | presents **285** frames ✅ |
| probe18 K | `recluster-700.webm` | only the cluster grouping changed (700 ms clusters) | 11 frames ❌ |

- **The "PTS gap" is ruled out**: `ffmpeg -c copy` preserves exactly the same 0.32→0.749 gap
  and yet plays 226 frames and crosses the switch. ⇒ the gap by itself is not the cause.
- **"unknown-size" is ruled out**: making every Segment / Cluster size explicit changes the
  behaviour not at all.
- **A testable criterion** (`out/predict3.js`): cut out each sample's video-track timeline, find
  every gap larger than 200 ms, and check whether **the last video frame before the gap and the
  first video frame after it live in the same cluster**:

  > **If the gap straddles a cluster boundary the viewer stalls; if the gap falls entirely inside
  > one cluster it plays.**

  The criterion has **zero counter-examples across all 38 samples**. The first 14 are the
  "same artifact, one variable changed" debugging samples:

  | File | Measured | Gap (video track) | Cluster before → after | Predicted |
  |---|---|---|---|---|
  | `rec-switch-span.webm` | stall (11 frames) | 320→749 ms | c0 → c2 | stall ✅ |
  | `rec-switch2.webm` | stall (9 frames) | 305→800 ms | c0 → c2 | stall ✅ |
  | `fix-cluster.webm` | stall (11 frames) | 320→749 ms | c0 → c2 | stall ✅ |
  | `fix-all.webm` | stall (11 frames) | 320→749 ms | c0 → c2 | stall ✅ |
  | `recluster-350.webm` | stall (11 frames) | 320→749 ms | c0 → c2 | stall ✅ |
  | `recluster-700.webm` | stall (11 frames) | 320→749 ms | c0 → c1 | stall ✅ |
  | `videoalign-min350.webm` | stall (11 frames) | 320→749 ms | c0 → c1 | stall ✅ |
  | `videoalign-350.webm` | stall (11 frames) | 320→749 ms | c10 → c11 | stall ✅ |
  | `remux-copy.webm` | plays (226 frames) | 320→749 ms | c0 → c0 | plays ✅ |
  | `live-copy.webm` | plays (286 frames) | 320→749 ms | c0 → c0 | plays ✅ |
  | `recluster-1000.webm` | plays (283 frames) | 320→749 ms | c0 → c0 | plays ✅ |
  | `recluster-800.webm` | plays (285 frames) | 320→749 ms | c0 → c0 | plays ✅ |
  | `rec-vp9-360p30.webm` | plays (263 frames) | no gap | — | plays ✅ |
  | `remux-vp9-fps.webm` | plays (270 frames) | no gap | — | plays ✅ |

  The other 24 are **product-real-path repeatability samples** (probe19 / 20 / 22 / 24: the real
  `playlist.js` recording, then immediately replaying the very same chunks through the
  viewer-side MSE) — these are the direct answer to "can this product code actually play?":

  | Round | Codec / material | Measured | Gap (video track) | Cluster before → after | Predicted |
  |---|---|---|---|---|---|
  | probe19 r1 | VP9 / synthetic | stall (10 frames) | 317→810 ms | c0 → c2 | stall ✅ |
  | probe19 r2–r6 | VP9 / synthetic | plays (256–263 frames) | no gap > 200 ms | — | plays ✅ |
  | probe20 r1 | VP8 / synthetic | stall (10 frames) | 308→737 ms | c0 → c2 | stall ✅ |
  | probe20 r2–r6 | VP8 / synthetic | plays (257–263 frames) | no gap > 200 ms | — | plays ✅ |
  | probe22 r1 | VP9 / synthetic | stall (9 frames) | 322→751 ms | c0 → c2 | stall ✅ |
  | probe22 r2–r6 | VP9 / synthetic | plays (258–264 frames) | no gap > 200 ms | — | plays ✅ |
  | probe24 r1 | VP9 / **real material** | stall (11 frames) | 327→623 ms | c0 → c1 | stall ✅ |
  | probe24 r2–r6 | VP9 / **real material** | plays (258–265 frames) | no gap > 200 ms | — | plays ✅ |

  **The key pattern**: across 4 independent experiments, **the first round of every group (the
  recorder cold start) stalls**, while rounds 2–6 never do. On the cold-start round the video
  track opens with a **296–493 ms gap** (encoder warm-up); on later rounds the gap is only
  15–67 ms (well below the 200 ms threshold). **The product is always cold at the start of a
  broadcast** ⇒ the viewer may stall permanently within the first seconds.

  This explains what separates "800 ms works" from "700 ms stalls": under 800 ms grouping
  cluster 0 reaches 782 ms, so the 320→749 ms gap falls **entirely inside one cluster**; under
  700 ms grouping cluster 0 stops at 699 ms, so the gap **straddles the 0/1 boundary**.
- **This is correlational evidence, not a mechanism.** The criterion separates every sample, but
  the internal reason Chromium stalls was **not located**; do not read it as "Chromium's WebM
  decoder cannot handle a gap across clusters".
- Every rewritten artifact was cross-checked with `ffprobe`: 317 frames, and the video PTS
  is **point-for-point identical** to the original file, so the variants differ in exactly
  one variable — the position of the cluster boundary.
- The readings while stalled are typical: presentation stops at 11 frames,
  `totalVideoFrames=11`, `buffered=[[0,0.355],[0.768,10.99]]` (all the data is buffered) yet
  `currentTime` keeps advancing to 3.34 s — the audio moves on while video decoding is
  stuck. **Looking only at `currentTime` misreports this as "playing"**.
- Scope: this is a measured conclusion for **this machine's Chromium 156 + VP9-in-WebM**;
  it is **not extrapolated to Chrome 158+**.

**What it means for the product**: the cluster boundaries and the cold-start gap are written by
`MediaRecorder` itself and the product cannot control them. The artifact produced on the real
product path already has this gap at the head on the **cold start** (true in all 4 experiment
groups), and whether that gap **straddles a cluster boundary** depends on how `MediaRecorder`
happened to write that round ⇒ the viewer may stall permanently from the first second of a
broadcast, or may not. **This pipeline is unreliable on Chromium 156 and cannot be the default.**

### The MP4/fMP4 route (§10 item 9)

Chromium 156's `MediaRecorder` **supports MP4 directly**, with no external tool:

- Recording: `mimeUsed = 'video/mp4;codecs=avc1.42001f,mp4a.40.2'`, 4 chunks / 142,743 B,
  `recorderError: null`.
- Artifact structure (top-level boxes walked with strict size handling):
  `ftyp, moov, moof, mdat, moof, mdat, moof, mdat` → **fragmented MP4 (fMP4)**, `moov` at the
  head, each later chunk a `moof + mdat` pair. The chunk boundaries do not always land on
  moof boundaries: chunk 0 = `ftyp`, chunk 1 = `moov`, chunk 2 = `moof,mdat,moof,mdat`,
  chunk 3 = `moof,mdat`.
- All three viewer-side MSE modes played **continuously and crossed the switch**:

| Variant | Presented frames | maxMediaTime | buffered | Colour timeline | SourceBuffer error |
|---|---|---|---|---|---|
| per-chunk append | 145 | 5.965 | `[[0,9.939]]` | black→blue@0.058→**green@2.994** | none |
| whole-file append | 147 | — | — | green@3.027 | none |
| segments mode | 150 | — | — | green@3.027 | none |
| VP9/WebM control in the same round | 146 | — | — | green@3.001 / 3.042 | none |

- CPU attribution: the `y1_record_mp4_avc` phase costs **0.469 cores**
  (browser 0.110 / **gpu-process 0.398** / utility 0.032 / renderer 0.071) ⇒ the load is in
  the GPU process = **hardware encoding**; the VP9 product path measures 1.099 cores with
  0.871 in the renderer = software encoding. (Read the two as ≈0.47 vs ≈1.10 cores — the
  phase alignment is good to about 0.1 core; the earlier standalone H.264 round measured
  0.408 cores, which is the same figure within that precision.)
- Artifact re-check: ffprobe → avc1 1280×720, aac LC 48 kHz 2ch, duration 9.99 s.

**Repeatability and the final CPU comparison (probe21 / 22 / 23 / 24)**

To pin down both "can it play" and "how much CPU", 4 more experiments were added, **6 rounds
each**, with the recording phase and the playback phase measured as **separate** phases — so
the reading is the encoding cost alone, not encoding and decoding mixed together:

| Experiment | Codec | Material | Viewer-side MSE | Recording phase CPU (total / renderer / gpu) | Playback phase CPU (median) |
|---|---|---|---|---|---|
| probe21 | MP4/H.264 | 3 synthetic clips (3 switches) | **6/6 pass**, 230–257 frames presented | **≈0.39 cores** / 0.07 / 0.29 | ≈0.41 cores |
| probe22 | WebM/VP9 | 3 synthetic clips (3 switches) | **1/6 stall** (round 1), 5/6 present 258–264 frames | ≈0.51 cores / **0.35** / 0.15 | ≈0.62 cores |
| probe23 | MP4/H.264 | **real material** 1920×810 | **6/6 pass**, 241–257 frames presented | **≈0.41 cores** / 0.11 / **0.27** | ≈0.46 cores |
| probe24 | WebM/VP9 | **real material** 1920×810 | **1/6 stall** (round 1), 5/6 present 258–265 frames | ≈0.99 cores / **0.82** / 0.14 | ≈0.64 cores |

> The playback phase is always the **median** of the 6 rounds: the first playback phase of the
> two VP9 tags is contaminated by the recorder's idle teardown (z9 reads 0.055 cores, z11 reads
> 0.077 cores — clearly not real playback cost), and the median keeps one outlier from skewing
> the number.

- The top-level box structure is identical across all six MP4 artifacts:
  `ftyp, moov, moof, mdat, moof, mdat, moof, mdat`; ffprobe → h264 Constrained Baseline
  1280×720, 241–266 frames, duration ≈9.0 s.
- **Final CPU reading (real material, same methodology, trustworthy to 0.1 core)**:
  MP4/H.264 recording phase **≈0.41 cores** (renderer ≈0.11) vs VP9 recording phase
  **≈0.99 cores** (renderer ≈0.82). ⇒ total occupancy drops **≈0.58 cores**, the **renderer's
  load drops by about 87%**, and the load moves from the renderer to the gpu-process (hardware
  encoding). This independently reproduces the earlier single-round 1.099-core /
  renderer-0.871 reading (0.99 and 1.10 agree within the 0.1-core precision).
- **A side effect that must be recorded**: in MP4 mode `MediaRecorder`'s chunk granularity is
  far coarser than in WebM — with `rec.start(300)`, WebM produces **26–29 chunks per 9 s**
  (≈0.3 s/chunk) while MP4 produces only **4 chunks** (≈2.2 s/chunk). ⇒ switching to MP4
  **significantly raises end-to-end latency** (possibly to the 2 s range). Either shrink the
  timeslice or split on `moof` boundaries inside the fMP4 fragmenter — **this has not been
  measured** and is a design input for the product-side change.

### Platform and version coverage (measured)

This section closes the previously open "platform and version coverage" item: **macOS MP4
support** and the **Chrome 158+ D3D12 hardware-encoding path**.

#### New rig: plain Chrome + puppeteer-core (no more Electron harness)

Electron bundles its own Chromium (45.8.2 = Chromium 156 here), so the version cannot be
swapped and it cannot run on macOS. This round therefore built a separate rig:

- the renderer is still the **product's** `src/renderer/lib/playlist.js` (not modified);
- the main process is still the **product's** `src/main/media-source.js`
  (`listDirectory` / `handleMediaRequest`, including Range/206);
- only Electron's `protocol` / `ipcMain` are replaced by no-ops (plain Chrome has no custom
  scheme), and the transport channel is carried by a local HTTP server + `fetch`
  ⇒ this is **API-boundary injection**, not a re-implementation of product logic
  (`handleMediaRequest` got one extra export line for exactly this reuse);
- the player's file URL is produced with the product's own `options.scheme` override
  (`http://127.0.0.1:<port>/media`), and the server restores the
  `hecate-media://f/<id>` semantics.

#### Windows / Chrome 159.0.8154.112 (Chrome for Testing, Stable)

| Route | 6 rounds | Recording-phase CPU (median) | Playback-phase CPU (median) |
|---|---|---|---|
| MP4/H.264 `avc1.42001f,mp4a.40.2` | **6/6 PLAY** (229–252 frames presented, colour timeline crossing three switches) | **0.398 cores** (renderer 0.097 / gpu-process 0.260) | 0.361 cores |
| WebM/VP9 | **round 1 STALL** (10 frames presented, `buffered` split in two), rounds 2–6 PLAY | **0.935 cores** (renderer 0.806 / gpu-process 0.097) | 0.589 cores |

These match the same-day Electron 45 (Chromium 156) readings almost exactly (MP4 0.395 cores /
VP9 1.002 cores) ⇒ **changing the browser version does not change the conclusion**, and the
**WebM cold-start stall reproduces verbatim in standalone Chrome 159** (round-1 gap 0.30–0.82 s,
same shape as in Electron) ⇒ it is not an artefact of the Electron harness.

#### D3D12 video encoding: not verifiable on this machine

`chrome://gpu` says, in Chrome's own words:

```
Applied Workarounds: disable_d3d12_video_encoder
Disable D3D12 video encoder on Windows versions older 11 24H2
```

This machine runs **Windows 10 22H2 (19045)**, so Chrome **disables the D3D12 video encoder**
(the same page shows `Driver D3D12 feature level: D3D 12.1` and
`Video Encode: Hardware accelerated`). All this machine can prove is that **hardware encoding
still works** (Chrome 159: MP4 recording phase ≈0.40 cores, load in the gpu-process); it
**cannot** prove that the D3D12 API is the one in use. Verifying the D3D12 path itself requires
**Windows 11 24H2 or newer** — that item stays open.

#### macOS (macmini: macOS 12.7.6 / Intel i5-4278U / Intel Iris / Chrome 150.0.7871.125, headless)

- **`MediaRecorder` supports MP4/H.264**: 1.9 MB / 8.94 s of H.264 1280×720 fMP4
  (top-level boxes `ftyp,moov,moof,mdat×4`) ⇒ **the MP4 route records fine on macOS**.
- `chrome://gpu`: **`Video Encode: Hardware accelerated`** (ANGLE_OPENGL / Intel Iris).
- **The audio codec differs per platform (the product must negotiate it)**: Windows Chrome
  writes **AAC** into MP4, macOS Chrome writes **Opus**. A hard-coded
  `avc1.42001f,mp4a.40.2` therefore fails on macOS: with an audio track it reports
  `Audio stream codec opus doesn't match SourceBuffer codecs`; without an audio track it
  reports `Initialization segment misses expected aac track`.
- **The viewer loses fragments on macOS**: appending the macOS fragments to the viewer's
  `MediaSource` one by one makes `buffered` split into two ranges in 5 of 6 rounds
  (e.g. `[[0,0.687],[3.529,7.143]]`) ⇒ the viewer stalls at the gap. But **the file itself is
  fine**: ffprobe reads 251 frames with no timeline hole and `tfdt` is continuous
  ⇒ the loss happens inside **Chrome's demuxer**; appending the whole file in one go breaks the
  same way, so it is not caused by splitting the chunks badly.
  ⇒ **on macOS the MP4 route "records fine but the viewer is not yet stable"** — it must not be
  reported as verified.
- **WebM/VP9 control: 6/6 rounds PLAY** (241–243 frames presented)
  ⇒ **the "round 1 always stalls" cold-start failure did not reproduce on macOS** (so far it is
  only observed on Windows).
- **macOS CPU numbers are not comparable with Windows**: macmini can only run headless (SSH
  cannot attach to the GUI session: `Could not switch to audit session … Operation not
  permitted`), has no audio device (the media clock only advances with
  `--disable-audio-output`), runs a 2013 four-core i5 and presents only a few dozen frames per
  second. One rough signal: the VP9 recording phase costs ≈0.54 cores in the renderer vs
  ≈0.09 cores for MP4 ⇒ the encoding load likewise stays out of the renderer (consistent with
  hardware encoding) — but this is **not** used as the hardware/software verdict.

### Final plan (this round)

| Option | CPU (real material, recording phase) | Viewer-side MSE (6 repeated rounds) | Verdict |
|---|---|---|---|
| Status quo: VP9 / WebM 1280×720@30 | ≈0.99 cores (renderer ≈0.82 = software encoding) | **1/6 stalls permanently** (the cold-start round), 5/6 fine | **unreliable** |
| Downshift VP9 640×360@30 | 0.460 cores (measured separately) | same (the container problem is unchanged) | unreliable |
| VP8 / WebM | 0.668 cores (measured separately) | **stalls too** (probe20 round 1: gap 308→737 ms straddling a cluster boundary) | unreliable |
| **MP4/fMP4 + H.264 (1280×720@30)** | **≈0.41 cores (renderer ≈0.11 / gpu ≈0.27 = hardware encoding)** | **12/12 rounds present frames continuously and cross the switch** | **selected** |
| MP4 + HEVC | 0.381 cores (measured separately) | plays | alternative (worse decoder compatibility) |
| MP4 + AV1 | 1.629 cores (measured separately) | plays | avoid (Chromium only has software AV1) |

**Selected: move the broadcast pipeline to MP4/fMP4 + H.264 (`avc1`), with `MediaRecorder`
producing the fMP4 directly.**

Three reasons:

1. **It plays reliably** — §10 item 1 measured: the MP4 route passed **12/12 rounds**, every one
   presenting frames continuously and crossing the switch; the WebM route stalled permanently on
   the cold-start round of **all 4 experiment groups** (not a tuning problem — a container
   structure problem).
2. **It is cheaper** — ≈0.41 vs ≈0.99 cores, with the renderer's load down by about 87%, moved
   from the renderer to the gpu-process (hardware encoding); viewer-side decoding is cheaper too
   (0.46 vs 0.64 cores).
3. **The change is contained** — chunks are still broadcast as raw bytes, so the P2P
   protocol and the bulk of the viewer-side MSE logic need no rewrite.

> This is the **selected engineering solution**, not "the only possible one". In principle the
> product could also do its own WebM muxing (bypassing `MediaRecorder`'s cluster boundaries),
> but that means writing a WebM muxer by hand — far more work than switching to fMP4.

What has to change on the product side (**no production code was touched this round**):

| Location | Change |
|---|---|
| `src/renderer/lib/media.js` | add `video/mp4;codecs=avc1.42001f,mp4a.40.2` to `BROADCAST_MIME_CANDIDATES`, ahead of vp9 |
| `src/renderer/components/BroadcastVideo.vue` | `pickBroadcastMimeType()` is computed separately on each end — both must change together, otherwise the two ends disagree on the MIME |
| new module under `src/main/` (**not** `src/main/webm.js`) | WebM fragmenter → fMP4 fragmenter: init segment = `ftyp + moov`; a late viewer is caught up from the nearest `moof`; split on `moof` boundaries to keep the latency down |
| `src/main/index.js` | the broadcast chunks themselves need no change (still raw bytes forwarded one by one) |

Still unverified / risks:

- **The end-to-end path inside the product process has not been run**: this round's MP4
  evidence = the real `playlist.js` recording + real MSE consumption; the full
  `ws → client.send` broadcast distribution and the component-level playback in
  `BroadcastVideo.vue` have not been exercised.
- **MP4 chunk granularity / end-to-end latency**: measured at ≈2.2 s per chunk (WebM ≈0.3 s
  per chunk); the latency impact has not been measured.
- **Non-Windows platforms**: on macOS `MediaRecorder` does produce MP4 (measured), but the
  **audio codec differs (macOS writes Opus)** and **the viewer intermittently loses a
  fragment** ⇒ macOS is not verified yet (see §13 "Platform and version coverage (measured)").
- **Chrome 158+ D3D12 video-encoding path**: on this machine (Windows 10 22H2) Chrome's own
  `disable_d3d12_video_encoder` workaround disables it, so **the path cannot be verified
  here** and stays open; what is confirmed is only that hardware encoding still works
  (Chrome 159: MP4 recording phase ≈0.40 cores, load in the gpu-process).
- The fMP4 has `moov` at the head (not a tail faststart), so a late joiner must be sent
  `ftyp + moov`.

### Product wiring and end-to-end measurement (this round)

This round turned "local playlist" from "modules only" into "a product feature a user can
actually start", and three viewer paths were exercised on the real machine.

**Wiring (production code)**

| Location | Change |
|---|---|
| `src/renderer/lib/media.js` | `BROADCAST_MIME_CANDIDATES` now leads with `video/mp4;codecs=avc1.42001f,mp4a.40.2` (one table on both ends ⇒ identical mime) |
| `src/renderer/components/BroadcastVideo.vue` | Two source buttons (camera / local playlist) in the stage toolbar; a folder panel for the playlist source (typed path + native "Browse…" picker + file list); `openBroadcast()` branches per source — the playlist path **never calls `getUserMedia`** (no camera permission needed) and uses 1.5 Mbps; the camera path keeps 256 kb/s |
| `src/renderer/lib/i18n.js` | 13 new `bv.*` + 6 new `err.*` keys (identical key sets in en/zh) |
| `src/main/mp4-framer.js` (new) | fMP4 framer: init segment = `ftyp + moov`; splits on `moof`/`mdat`; keyframe detection from the `is_non_sync` bit in `trun`/`tfhd` |
| `src/main/container-framer.js` (new) | Container auto-detection (EBML magic → WebM, `ftyp` → MP4) so the layers above no longer hard-code WebM magic numbers |
| `src/main/index.js` | The WS room now uses `ContainerFramer`; late-join catch-up = `initSegment` + `joinTail()` |
| `src/main/p2p.js` | Relay self-produced bootstrap goes through `framer.bootstrap()`; container detection no longer hard-codes EBML/CLUSTER |
| `src/main/p2p-hub.js` | **The publisher-side bootstrap framer changed from `WebMFramer` to `ContainerFramer`** (see the defect below) |

**End-to-end measurement on the real machine** (Windows 10 19045 / GTX 1080; broadcaster and viewer are
both real product instances; "there is a picture" is judged by `requestVideoFrameCallback` frame count +
`getVideoPlaybackQuality()` + `buffered` continuity)

| Path | Scenario | Result |
|---|---|---|
| WS (`HECATE_P2P=0`) | Viewer joins **late** (broadcaster already streaming for 30 s+) | The main process sends init (1252 B = `ftyp+moov`) + tail (663 KB); viewer played **712 frames / 1280×720 / 3 dropped / buffered `[0, 27.06]` continuous / no appendBuffer errors** |
| WS | Viewer joins **before** the broadcaster | The viewer receives raw fragments (with `ftyp` and `moov` split across two appends); viewer played **876 frames / buffered `[0, 37.16]` continuous** ⇒ Chrome's MP4 demuxer can assemble the init segment across appends |
| P2P (default path) | Viewer joins late (second product instance, separate `--user-data-dir`) | The broadcaster sent a 687 KB bootstrap (`p2p sent bootstrap … upto seq=25`); the viewer played **644 frames / buffered `[0, 30.49]` continuous / status "Playing the live stream"** |

**The third real defect caught while wiring this up**

The publisher-side bootstrap framer in `src/main/p2p-hub.js` was **hard-coded to `WebMFramer`**:
MP4 fragments fed into it never produce an init segment ⇒ `getBootstrap()` always returns `null` ⇒
a late-joining viewer on P2P **connects but receives no picture at all** (measured: the broadcaster
showed `initReqRecv=27` with `initAnsPub=0` / `initAnsPubNoData=27`; the viewer sat at `selfSeq = 0`
and had decoded nothing out of `framesIn=97`). Switching to `ContainerFramer` made the very same
experiment play immediately.

In addition, `Mp4Framer.keyframeTail()` used to return **only that one** keyframe fragment: the
catch-up then gave the viewer "init + 1 fragment", which does not line up on the timeline with the
live fragments that follow (MSE keeps a hole). It now concatenates "the last keyframe fragment +
every fragment after it" into one continuous byte run.

**WebM path regression check**: after swapping the publisher-side framer for `ContainerFramer`, six
real WebM artifacts were compared field by field — `initSegment` / `lateJoinTail()` / `keyframeTail()`
of `WebMFramer` vs `ContainerFramer` are **byte-for-byte identical**
(`.smoke/playlist/out/webm-framer-regress.js`).

**fMP4 framer self-test**: real artifacts from Chrome 159 and Electron 45 → 1252 B init segment,
correct fragment splitting, keyframe verdict `KKK`, and **init + fragments recomposed byte-for-byte
equal to the original file** (`.smoke/playlist/out/mp4framer-selftest.js`).

### Two defects the probe caught (and the rules they changed)

1. **The id table was being cleared too eagerly.** The original "clear it when the folder
   changes" rule invalidated the id of the file that was currently playing as soon as the
   renderer enumerated another directory — the first probe round reported "decode failed"
   for all four files and the playlist never started. Rule changed, see §4.2.
2. **`r_frame_rate` was misquoted.** Both modes report `1000/1`; frame rate has to be judged
   from the actual frame count. See §5.2.

### Still open

In the §10 list, item 5 (encoder CPU cost) was quantified and rewritten this round, items 6–7 are
this round's new GPU conclusions, and **items 1, 9 and 11 were measured this round**: item 1 concludes
that the current WebM pipeline is **unreliable** (the cold-start round stalls permanently in all
4 experiment groups, the other rounds are fine), item 9 concludes that the MP4/fMP4 route is
**feasible and stable** (12/12 rounds passed, CPU ≈0.41 cores / hardware encoding), and item 11
(platform and version coverage) concludes that **hardware encoding still holds on standalone
Chrome 159** while the **D3D12 path itself is disabled by Chrome on this OS** and **macOS can
record MP4 but the viewer side is not yet stable** (audio codec + demuxer fragment loss).

What is still not done:

- ~~**The end-to-end path inside the product process**~~ → **done this round**: three paths measured
  with real pictures — WS late joiner, WS early joiner, P2P late joiner (see "Product wiring and
  end-to-end measurement" above).
- ~~**Late-joiner catch-up for fMP4**~~ → **done this round**: `ftyp + moov` init segment plus a
  resume from the nearest keyframe `moof`, verified on both the WS and the P2P path.
- ~~Steps 4 and 5 (the `BroadcastVideo.vue` UI and the i18n keys)~~ → **done this round**.
- **MP4 chunk granularity and end-to-end latency**: measured at ≈2.2 s per chunk; the latency
  impact has not been measured.
- The rest of §10: item 2 (the long 2.3 GB file — **the source clip itself is the real 2.15 GB
  file**, but a full 30-minute run was not done), item 3 (autoplay in the real app: the start path
  never reported `playlistAutoplay`, but the autoplay *after a file switch* was not checked on its
  own), item 4 (audio/video sync at the cut),
  ~~item 8 (broadcaster machine really staying silent)~~ → **implemented and measured**
  (see §14),
  item 10 (scan performance for a folder with thousands of files).
- Platform and version coverage — the remaining gaps: **the D3D12 video-encoding path**
  (needs a Windows 11 24H2+ machine), **macOS viewer-side reliability** (audio-codec negotiation —
  macOS writes Opus while the candidate table says AAC, so the broadcaster would have to tell the
  viewer the real mime over the signalling path; plus the demuxer dropping fragments),
  and macOS on Chrome 159 (only 150 was tested).
- **The P2P relay path (viewer ↔ viewer forwarding) was not exercised**: this round only measured
  the direct "broadcaster → viewer" connection.

One known roughness in the protocol: a malformed or unsatisfiable `Range` header currently falls
back to a plain `200` full-body response instead of `416 Range Not Satisfiable`. Range requests
that are well-formed — the case that matters for seeking — are honoured with `206`.

---

## 14. Local monitor on a chosen output device (implemented + measured 2026-12-29)

### Requirement

When broadcasting from the *local playlist* source, the broadcaster wants to hear the
playlist audio **on their own machine**, and on a **chosen output device** (headset,
sound card, …). The audio on the live stream must stay exactly as it was.

### Platform capability (measured, Electron 45.8.2 / Chromium 156.0.8078.159)

| Capability | Result |
|---|---|
| `AudioContext.prototype.setSinkId` | **present** (a function) |
| `HTMLMediaElement.prototype.setSinkId` | present |
| `navigator.mediaDevices.selectAudioOutput` | **undefined** — Electron has no native device picker, so the dropdown has to be built by hand |
| `audiooutput` from `enumerateDevices()` | 13 devices, **every label non-empty** (audiooutput needs no permission) |
| `ac.setSinkId(<each deviceId>)` | 13/13 succeeded, `ac.sinkId` read back equal to the target |
| Does switching the sink kill the live audio track? | **No** (recorded byte count unchanged, track `readyState` stayed `live`) |
| Does toggling the local monitor kill it? | **No** |

### Implementation

The audio graph already had two branches (§5.3):

```
decoder <video> ──MediaElementSource──▶ node
                                           ├─▶ MediaStreamAudioDestinationNode ──▶ track (live)
                                           └─▶ monitorGain ──▶ ac.destination ──▶ local monitor
```

The local monitor only touches the **second** branch: `monitorGain`'s gain (0/1) decides
whether sound is heard, `ac.setSinkId()` decides which device it lands on. The decoder
element's `muted` / `volume` are **never** touched (P7: that would mute the whole live stream).

| File | Change |
|---|---|
| `src/renderer/lib/playlist.js` | new `setSinkDevice(deviceId)` (uses `ac.setSinkId`), `setLocalAudio(enabled)`; `resume()` now always goes through `_resumeWithTimeout(1500)`; `getState()` reports `sinkId` / `sinkDeviceId` |
| `src/renderer/lib/media.js` | new `listAudioOutputs()` (enumerates `audiooutput`; labels are readable without permission) |
| `src/renderer/components/BroadcastVideo.vue` | stage bar gains a *local monitor* toggle plus an output-device dropdown (playlist source only, **visible before and during the broadcast**); the choice is stored in `localStorage` (`hecate.audioOutputId` / `hecate.audioOutputLabel` / `hecate.localAudio`); on device change the list is re-enumerated and a vanished device falls back to the system default with an `err.audioOutputGone` notice |
| `src/renderer/lib/i18n.js` | `bv.localMonitor` / `bv.localMonitorOn` / `bv.localMonitorOff` / `bv.audioOutput` / `bv.audioOutputAuto` / `err.audioOutputGone` (en + zh) |

Two traps worth remembering:

1. **Autoplay policy**: without a user gesture the `ac.resume()` promise may never settle
   (it hung a probe once). `resume()` therefore always waits with a bound, and the
   *enable local monitor* click calls `resumeAudio()` again inside the gesture.
2. **`setSinkId` only moves `ac.destination`**; the `MediaStreamAudioDestinationNode` track
   that feeds the live stream is untouched — that is exactly what makes this feature safe.

### End-to-end measurement (production modules, not a replica)

The probe lives in `.smoke/monitorprobe/`: the page imports the real
`src/renderer/lib/playlist.js`, the main process requires the real
`src/main/media-source.js` (`hecate-media://` scheme + directory listing), and the clip is
an 8-second 320×180 test file with a 440 Hz sine at volume 0.05, generated with ffmpeg.

| Check | Result |
|---|---|
| Did `setSinkDevice()` really switch? | `ac.sinkId` became the target id (`Voicemeeter In 1`), and switching back to `default` also succeeded |
| Did the live audio track survive? | The four phase recordings (base / after sink switch / after monitor on / after switching back) were concatenated into one webm; `volumedetect` per 3 s window: **mean −47.1 dB / max −43.7 dB — identical in all four** |
| Does the local monitor actually make sound? | An AnalyserNode tapped onto `monitorGain`: RMS = **0** with gain 0, RMS = **0.00438** with gain 1 (≈ −47 dBFS, matching the recorded level) |
| Did any track break? | audio/video tracks stayed `live` throughout, `AudioContext` stayed `running` |

### Not done yet

- Measured on Windows / Electron 45.8.2 only; **macOS is unverified**.
- Audio continuity during the instant a device is unplugged was not measured (current
  behaviour: fall back to the system default and raise `err.audioOutputGone`).
## 15. Diagnosing "picture but no sound" on MKV (2026-12-29)

### Symptom

While looping `S:\share\Incredibles.2.2018.1080p.WEB-DL.DD5.1.H264-FGT\*.mkv`, the picture
plays fine but there is **no sound at all** — nothing on the local monitor, nothing for the
viewers.

### Measured conclusion: this Chromium has no AC-3 decoder

The probe lives in `.smoke/mkvprobe/`; it imports the real production module
`src/renderer/lib/playlist.js` and the main process requires the real
`src/main/media-source.js`.

| Check | Result |
|---|---|
| Source audio track | **AC-3 / Dolby Digital (6ch 5.1(side), 48 kHz, 384 kb/s)** |
| Video track | H.264 High 1920×804, 23.976 fps — plays fine (readyState 4, clock advancing) |
| `canPlayType('video/x-matroska')` | `maybe` (container is fine) |
| `canPlayType('video/x-matroska;codecs="avc1.640028,ac-3"')` | `''` (**audio track cannot be decoded**) |
| `MediaSource.isTypeSupported('audio/mp4;codecs="ac-3"')` | `false` (`ec-3` likewise) |
| Control: `audio/webm;codecs="opus"` | `true` |

The crucial part: **the element produces no audio track at all** (this is not "a track that
is silent"). `video.captureStream().getAudioTracks().length === 0` ⇒ there is no signal in
the WebAudio graph ⇒ the audio track in the live stream is **digital silence**.

Content-level evidence (`volumedetect` on the composed live-stream webm):

| File | Live-stream audio, content level |
|---|---|
| Source (AC-3 5.1) | **mean −91.0 dB / max −91.0 dB** (all zeros) |
| Control (AAC stereo, same container, same production path) | mean −50.1 dB / max −46.8 dB (audible) |

⇒ **The pipeline is not broken; the codec is undecodable.** Viewers hear nothing either,
because the silence is already baked in on the source side.

Platform side notes: `webkitAudioDecodedByteCount` exists (true), but the `audioTracks` API
and `mozHasAudio` do not — so "is there an audio track" cannot be decided with those flags.

### Fix 1: the app now says so explicitly (it no longer broadcasts silence silently)

| File | Change |
|---|---|
| `src/renderer/lib/playlist.js` | new `currentHasAudio`; new `_detectAudioTrack()` (decides from the number of `video.captureStream().getAudioTracks()`); `playFile()` detects after `_emitFileChange()` and raises `playlistNoAudio` when false; `getState()` exposes `currentHasAudio` |
| `src/renderer/components/BroadcastVideo.vue` | a permanent warning chip on the stage bar (muted-speaker icon); `onError` sets the flag on `playlistNoAudio` and also raises a toast; reset on file change / playlist stop; new `.stage-chip-warn` style |
| `src/renderer/lib/i18n.js` | new `bv.playlistSilent` / `bv.playlistSilentTip` / `err.playlistNoAudio` (en + zh) |

Design points:

1. **The decision uses the `captureStream()` audio-track count**, not `canPlayType` — the
   latter needs the container header parsed to learn the inner codec, while the
   captureStream count was **measured to refresh with the file** (AAC→1, AC-3→0, back to
   AAC→1).
2. **Detection runs only after the file is actually playing** (a 600 ms and a 2000 ms
   re-check), so "checked too early, the track has not been created yet" cannot cause a
   false alarm.
3. **Unmeasurable means no conclusion**: when the platform cannot capture, the result is
   `null` — no warning, and no pretending there is sound.
4. **The wording is "no decodable audio track"**, not "AC-3": zero tracks could also come
   from a file that never had audio, so the text must leave room.
5. **Warning shape is toast + permanent chip**: a toast is gone in 3.2 s, but "the
   broadcast is silent" must stay visible.

End-to-end verification with the modified production `playlist.js`: for the AC-3 file the
event stream contains `{event:'error', code:'playlistNoAudio'}`, `currentHasAudio=false`,
0 audio tracks, monitor RMS 0; for the AAC control there is no warning,
`currentHasAudio=true`, 1 audio track, monitor RMS 0.00315 ⇒ **no false positives**.

### Fix 2: transcode into a playable version

```powershell
& 'S:\win-apps\ffmpeg-5.1\bin\ffmpeg.exe' -y -v error -stats `
  -i '<source>' -map 0:v -map 0:a -c:v copy -c:a aac -ac 2 -b:a 192k '<output>'
```

- `-c:v copy` leaves the video untouched ⇒ fast and lossless (measured 18.8x realtime;
  an 87-minute film took about 6 minutes).
- `-map 0:v:0 -map 0:a:0` takes only the main video track (skipping the mjpeg cover art
  track MKV files often carry) and the first audio track.
- **Write the output to a separate directory** `<dir>-aac`, **never back into the source
  directory**: otherwise the playlist would schedule the silent original too.

Artifact for this case:
`S:\share\hecate-aac\Incredibles.2.2018.1080p.WEB-DL.H264-FGT.aac2ch.mkv`
(3,054,669,910 B, aac 48 kHz 2ch, content level mean −33.6 dB / max −11.0 dB ⇒ audible).

Batch script: `scripts/fix-audio-codec.ps1` (UTF-8 BOM, runs on Windows PowerShell 5.1).

```powershell
powershell -NoProfile -File scripts\fix-audio-codec.ps1 -Dir 'S:\share\some-dir'
powershell -NoProfile -File scripts\fix-audio-codec.ps1 -Dir 'S:\share\Movies' -Recurse
```

Logic: scan the directory → read the audio codec with `ffprobe -select_streams a:0` →
transcode only if it hits the blacklist (`ac3 / eac3 / dts / truehd / mlp / pcm_s24 /
pcm_s32 / pcm_f32 / pcm_f64 / vorbis`) → output into `<dir>-aac`; flags `-Dir` (required),
`-OutDir`, `-Recurse`, `-Bitrate`, `-Ffmpeg`.

**The app does not transcode or auto-skip on its own**: that would change the semantics of
"what gets played" and would mean shipping ffmpeg inside the app. The app only warns
clearly and ships the script; the decision stays with the operator.

### Side finding: the source file itself is an incomplete copy

That MKV **declares duration 7069.248 s (1:57:49) in the container header, but the media
data stops at 5246.5 s (1:27:26)**:

- last video packet pts = 5246.371, last audio packet pts = 5246.528;
- ffmpeg reports `File ended prematurely`;
- asking for packets at 6000 s only returns packets up to ~5242 s.

At the measured bitrate of 4.84 Mbps the complete file would be about 4.28 GB; 3.17 GB is
present (~74%) ⇒ **roughly the last 30 minutes are missing**. The transcode inherits the
same cut. **This is not a hecate problem**, but it makes "the file ended" look like
"playback died halfway".

### Not done yet

- No automatic transcoding on the app side (see above).
- AC-3 behaviour on macOS / other Chromium builds is unverified (the conclusion comes from
  Electron 45.8.2 / Chromium 156).
- `_detectAudioTrack()` uses `captureStream()`, which creates one or two extra capture
  sinks; there is a small per-file-change cost that was not stress-tested.

---

## 16. Bitrate / stream-rate display (2026-12-29)

Request: **"support showing the bitrate of the live stream, or of the video while it loops"** —
the UI has to show the current bitrate of the broadcast or of the played file.

### 16.1 Four rates, four labels — never mixed

| Name | What it is | How it is obtained | Who sees it |
| --- | --- | --- | --- |
| **Outbound** | the bitrate of the stream actually being pushed (this is what viewers receive) | actual MediaRecorder chunk bytes ÷ time (**measured**, container overhead included) | broadcaster |
| **Inbound** | the bitrate of the received chunks | received chunk bytes ÷ time (**measured**) | viewer |
| **Source** | the bitrate of the looped file as it is decoded | decoder byte counters `webkitVideoDecodedByteCount` / `webkitAudioDecodedByteCount`, delta ÷ media time (**measured**) | broadcaster (playlist source) |
| **Encoder target** | the recorder's encoding target | `videoBitsPerSecond` / `audioBitsPerSecond` (**configured value, NOT measured**) | broadcaster tooltip |

In the UI: one chip in the toolbar (signal icon), rendered **only while a measured rate is
available**, carrying a **one-line summary**
(`Out 1.62 Mbps` / `In 1.62 Mbps`) and a **multi-line tooltip** on hover
(outbound / inbound / target / source / resolution+fps / container+codec).

Why they must stay separate: what the viewer receives ≠ the source file's bitrate ≠ the
recorder's configured value. Labelling them as one thing would be lying.

### 16.2 Files touched

| File | Change |
| --- | --- |
| `src/renderer/lib/playlist.js` | bitrate meter: `_startBitrateMeter` / `_stopBitrateMeter` / `_resetBitrateBaseline` / `_sampleBitrate`; `getState()` gained `bitrate` |
| `src/renderer/components/BroadcastVideo.vue` | `pushSample` / `rateFromSamples` / `startStatsTimer` / `stopStatsTimer` / `updateStats` / `formatBitrate`; computed `bitrateSummary` / `bitrateTip`; template gained `.stage-chip-stat` |
| `src/renderer/components/AppIcon.vue` | new `signal` icon (4 ascending bars) |
| `src/renderer/lib/i18n.js` | 10 new `bv.bitrate*` keys (zh + en) |

### 16.3 Numerical validation (all content-level measurements)

**Check A — source rate vs ffprobe, same file, same window**

Small fixture (8.023 s, AAC MKV, 320×180@15): the decoder byte counters ended at exactly
the ffprobe packet sums (video 23,999 B, audio 60,174 B) ⇒ the measurement basis itself is exact.

Large file (`S:\share\hecate-aac\Incredibles.2.2018.1080p.WEB-DL.H264-FGT.aac2ch.mkv`,
3,054,669,910 B, 1920×804@23.976, AAC 48 kHz 2ch):

| Quantity | Probe | ffprobe | Error |
| --- | --- | --- | --- |
| video bitrate | 2,640,601 bps | 2,648,175 bps | **−0.3%** |
| audio bitrate | 196,389 bps | 194,588 bps | **+0.9%** |
| frame rate | 23.968 | 23.976 | **−0.03%** |

(probe window media 3.10–62.72 s; ffprobe window [0,60] s, `-show_entries packet=size` summed.)

**Check B — outbound rate vs the recorded artefact**

| Run | Probe (chunk bytes ÷ time) | Artefact (duration from ffmpeg decode) | Error |
| --- | --- | --- | --- |
| large file | 995,965 bps | 1,867,509 B ÷ 15.03 s = 993,616 bps | **+0.24%** |
| small file | 982,032 bps | 1,841,359 B ÷ 15.03 s = 980,178 bps | **+0.19%** |

**Check C — UI (DOM-level assertions, not eyeballing a picture)**

The **real** `BroadcastVideo.vue` was mounted and fed measured data; the text and tooltip of
`.stage-chip-stat` were read back:

| Scenario | Chip text | Tooltip |
| --- | --- | --- |
| broadcaster / playlist source | `Out 1.62 Mbps` | outbound (measured) + encoder target (configured) + source rate (measured 2.64 Mbps / 196 kbps) + `1920×804 @ 23.97 fps` + container/codec (configured target) |
| broadcaster / camera source | `Out 1.62 Mbps` | same but **no source rate** (a camera is raw, unencoded capture — no bitrate to report) |
| viewer | `In 1.62 Mbps` | `Inbound bitrate (measured from received chunks)` + container/codec (configured target) |
| viewer / nothing received yet | *chip not rendered* | — |

### 16.4 Why the numbers move

Video is VBR: a static shot in a movie can drop from 4 Mbps to 34 kbps.
Measured proof: ffprobe per-second sums over the same file give **34 kbps for the four
seconds at 45–48 s** (almost no motion), so the on-screen dip to 0.8–1.3 Mbps in that
stretch is the **content**, not a measurement error.

Therefore:

- The source rate shown is a **time-weighted average over roughly the last 6 seconds**
  (not a one-second instant, and not an arithmetic mean of per-second rates).
- The outbound / inbound rate is **bytes inside the last 6 s ÷ the actual elapsed time**;
  if the window is shorter than 1.5 s or the stream has stalled, **nothing is shown** —
  better no number than a made-up one.

### 16.5 Scope boundaries (what is measured and what is not)

- **Source / outbound / inbound rates are measured**; the **encoder target is a configured
  value**. Every row of the tooltip says which one it is, so the two are never conflated.
- The tooltip's "Container / codec (configured target)" row is the **configured target**
  (the `mimeType` string handed to `MediaRecorder` / `MediaSource`), **not** a probe of the
  actual output stream — this row is no evidence that the real codec was confirmed.
- **The inbound rate is never double-counted across the WS and P2P channels**: inside one
  window `startTransport()` picks exactly one link (`p2pAvailable()` is a window-level
  preload switch), so `ws.onmessage` and `p2pOnMedia` can never feed the same instance's
  `inSamples` at the same time. The only exception is explicitly enabling
  `HECATE_P2P_FORWARD_WS=1` (P2P-received chunks are additionally forwarded to the WS
  room), in which case both links carry data; that switch is off by default.
- Check B recorded with the probe's default `MediaRecorder` parameters, **not** the
  production 1.5 Mbps configuration, so B only demonstrates that the **measurement
  formula** is accurate — it does not claim the outbound rate under the production
  configuration has been verified.

### 16.6 Not done yet

- **Never clicked in a real app window**: the component-level UI probe only asserts DOM
  text. How the chip looks in the real window (position, wrapping, hover tooltip) has not
  been reviewed by a human.
- `webkitVideoDecodedByteCount` was not verified on macOS / other Chromium builds
  (when absent the whole field stays empty — nothing is displayed, nothing is guessed).

---

## 17. Peer panel: connected nodes + per-peer bandwidth (2026-12-30)

Two things this round: the About button in the top bar became icon-only, and both the
broadcaster and the viewer got a "connected peers + per-peer bandwidth" panel.

### 17.1 The About button is now icon-only

`src/renderer/App.vue`: the top-bar About button dropped its "About" text and keeps only
the `info` icon.

- class changed from `btn btn-ghost btn-about` to `btn btn-icon btn-ghost btn-about`;
- `<span>{{ t('about.entry') }}</span>` was removed, and the `about.entry` i18n key
  (one per language) was deleted with it;
- **`:title="t('about.title')"` is kept** — hovering still shows "About hecate", so no
  information is lost; it just no longer occupies space permanently.

DOM-level assertion (mounting the real `App.vue` and reading the button):

| Item | Measured |
| --- | --- |
| Button text | `""` (length 0) |
| Children | only `svg` (1 path) |
| title | `About hecate` (English UI) |
| Reference: settings button | also text length 0, 1 path — the two icon-only buttons match |

### 17.2 What the panel looks like

The stage toolbar gains a `users`-icon chip: **Peers {count}** ("节点 {count}" in Chinese).

- **Shown as soon as you are in a room**, even with zero peers ("Peers 0") — that tells
  "nobody is here yet" apart from "this feature is broken". While the link isn't up yet
  (transport = none) the chip is not rendered at all.
- Collapsed by default; click the chip to open the panel, click again to close.
- Panel header: title + transport label (`P2P` / `WebSocket`).
- Each row: node id / role tag / `↑ sent` `↓ received` / `total ↑x ↑y`.
  Four role tags: **this node** (on the WS link the server also lists itself),
  **broadcaster**, **viewer**, **handshaking** (connected but the state exchange has not
  completed yet).
- Node id: on P2P it is the 16-hex id, shown as the first 8 digits plus an ellipsis
  (`a1b2c3d4…`); on WS it is the uid, truncated when long.
- With no peers at all, the panel shows "No peer connected yet".

### 17.3 Where the bytes come from: two links, two sources

The renderer only ever gets **cumulative byte counters**; the rate is differenced in the
renderer (one single time base, so the two sides can never compute different things).

**P2P link** (the main one)

- `src/main/p2p.js` keeps `bytesIn` / `bytesOut` per hyperswarm connection (per peer),
  counted as **wire bytes** (including the 14-byte frame header). Inbound accumulates
  `FRAME_HEADER + payload length`; outbound accumulates `conn.write(frame)`'s
  `frame.byteLength` (which already includes the header) — same scale on both sides, so
  inbound is not systematically 14 bytes/frame low.
- `diagnostics().peerStates[]` exposes `bytesIn` / `bytesOut` / `stateSeen`;
- `src/main/p2p-hub.js`'s `peerStats(roomId)` shapes them into
  `{ transport:'p2p', role, peers:[{id, role, hop, rtt, stateSeen, bytesIn, bytesOut}] }`;
- the IPC handler `peer:stats` in `src/main/index.js` forwards it, `src/preload/preload.js`
  exposes `peerStats(roomId)`, and the renderer **polls it once per second**.

**WS link** (fallback / reference)

- The WS server lives in the **broadcaster's process**; a viewer in another process cannot
  see who else is in the room — only the server can.
- So the server counts `bytesIn` / `bytesOut` per client and **pushes a JSON *text* frame
  every 2 seconds**: `{ type:'hecate-peers', roomId, peers:[{uid, bytesIn, bytesOut, connectedAt}] }`.
- Media is **binary**; the renderer splits by type: `typeof message.data === 'string'` →
  control message, otherwise → media into MSE. (Older renderers have no such branch and
  would feed the peer list into MSE, so this control frame is a **protocol change — both
  ends must run the same version**.)

### 17.4 How the rate is computed

`src/renderer/lib/peer-stats.js`:

- window = the last **6 seconds**;
- the **oldest sample is excluded** (it straddles the window edge and would drag the rate down);
- a window shorter than **1.5 seconds** yields **no number** ("measuring…" — better no
  number than a made-up one);
- the difference is produced in **bit/s** and formatted with the same formatter the
  outbound / inbound bitrate chip uses;
- a cumulative counter that **drops back to zero** means the peer reconnected (new
  connection = new counter); the stale samples are discarded, otherwise the rate would
  come out negative.

### 17.5 Validation (all content-level)

**A. UI DOM assertions** (mounting the real `BroadcastVideo.vue` / `App.vue`, reading DOM
text — not looking at pictures)

| Scenario | Measured |
| --- | --- |
| Broadcaster, P2P, 0 peers | chip text `Peers 0` (panel shows "No peer connected yet") — the chip exists as soon as you join, so "nobody here" is distinguishable from "the feature is dead" |
| Link not up yet (transport = none) | chip not rendered |
| Broadcaster, P2P, 2 peers | chip text `Peers 2`; panel **not rendered** while collapsed; opened it shows 2 rows with roles `viewer` / `handshaking` and ids `a1b2c3d4…` / `ffeeddcc…` |
| Rate numbers (fake clock, 4 samples) | expected ↑1.60 Mbps / ↓800 kbps, measured **↑ 1.60 Mbps ↓ 800 kbps** (exact match) |
| WS control frame | transport label becomes `WebSocket`; the row whose `uid` is ours is tagged `this node` |
| Counter reset | cumulative bytes back to `0 B`, rate back to `measuring…` (stale samples discarded) |
| Unrelated / malformed control message | peer list length unchanged, no exception |

**B. WS end-to-end byte reconciliation** (real main-process WS server + two node clients)

Client A sends 123,456 B of binary chunks to the server, client B receives them, and the
counters are read back from the `hecate-peers` control frame the server pushes:

| Assertion | Measured |
| --- | --- |
| B actually received | 123,456 B (= what was sent) |
| A's `bytesIn` | 123,456 B |
| B's `bytesOut` | 123,456 B |
| A's `bytesOut` / B's `bytesIn` | 0 B (they never sent to each other) |
| Control frame received by both | 3 frames each, `type = hecate-peers` |
| Peer list seen by both | identical (clientA + clientB) |

**C. P2P end-to-end byte reconciliation** (self-hosted DHT bootstrap + two processes, one
real hyperswarm connection)

The broadcaster sent 10 × 5,000 B of payload (media wire bytes = 50,000 + 10×14 =
**50,140 B**):

| Quantity | Measured |
| --- | --- |
| Viewer-side peer `bytesIn` | 50,869 B |
| Broadcaster-side peer `bytesOut` | 50,781 B |
| Difference | 88 B (control frames — see §17.6) |
| Media payload received by the viewer | 50,000 B (all 10 chunks) |
| Role detection | broadcaster sees the other side as `role=peer`, viewer sees `role=pub` |

**D. Control frames do not pollute the media queue**

Feeding a JSON text frame leaves the media queue length **unchanged** (0 → 0) while the
peer list is updated; feeding a binary frame afterwards makes it 1. The split works.

### 17.6 Scope boundaries

- **The two links count different things — do not add or compare them across links**:
  P2P counts application-level wire bytes (including the 14 B frame header), WS counts
  WebSocket message payload bytes (without the WS protocol overhead).
- **A few dozen bytes of asymmetry on P2P is normal**: inbound counts **all** received
  frames (control frames included), outbound counts the frames written through
  `_writeFrame`, while the candidate-list frame goes out through `conn.write` and is not
  counted — measured difference: 88 B.
- The rate is an **average over roughly the last 6 seconds**, not an instant value; it
  moves with the content.
- On the WS link the peer list is **pushed by the server**: if the server process dies,
  there is no list.
- Cumulative bytes are **monotonic counters**; after a reconnect they start from zero.

### 17.7 Not done yet

- **Never reviewed by a human in a real app window** (position, wrapping, hover tooltip) —
  the component-level probe only asserts DOM text.
- The P2P side was only exercised **between two processes on this machine with a
  self-hosted DHT**; there is **no cross-network multi-peer measurement**.
- This round **touched `src/main/`** (`index.js` / `p2p.js` / `p2p-hub.js`), because the
  per-connection byte counters only exist in the main process. These changes are
  **not committed** — check them for conflicts with other work before merging.]

## 18. "Skip + click a file to jump" while broadcasting (2026-12-30)

### 18.1 Requirement and boundaries

While a playlist broadcast is **running**, the broadcaster can click any file in the list to
jump to it, or press *Skip* to play the next one — without stopping the broadcast.

- **UI wiring plus a UI-side retry loop only**; `src/renderer/lib/playlist.js` is
  **unchanged**: the engine already offers `playFile(index)` / `next()` / `skip()`
  (see §6.3).
- Files touched: `src/renderer/components/BroadcastVideo.vue`, `src/renderer/lib/i18n.js`.

### 18.2 What the panel looks like

A `.pl-panel-live` panel sits at the bottom-left of the stage. It exists **only** when
`mode === 'server' && isBroadcast && sourceMode === 'playlist'` — i.e. only during a
playlist broadcast; it is not visible in a normal WebM broadcast.

```
[ Playlist control   Click a file to jump · Skip plays the next one          ▾ ]
[ Now playing: 八仙.mp4                                             [ Skip ] ]
[ 1  八仙.mp4   12.4 MB ]   ← the file currently playing is highlighted
[ 2  clipB.mp4    8.1 MB ]
[ 3  clipC.mp4    9.7 MB ]
```

| Element | Behaviour |
| --- | --- |
| `.pl-title-btn` | Title-row button; click to collapse/expand (the only place that writes `playlistPanelOpen`) |
| `.pl-now` | Current file name (`bv.playlistNowPlaying`) + the *Skip* button `.pl-btn` |
| `.pl-file-btn` | One **real `<button>`** per row (not a div): position / file name / size |

- The row currently playing carries the `.is-current` highlight, following the engine's `index`.
- While a switch is in flight, every row and the *Skip* button is `disabled`
  (`playlistSwitching`).
- Clicking the row that is **already playing** does nothing (no request, no switch).

### 18.3 How the switch works (why a single `playFile` call is not enough)

The engine has two gates:

1. While it is **already switching** (`_switching`), another `playFile` call is **dropped**;
2. If the target file cannot be decoded, the engine **auto-advances to the next one** —
   not the file we asked for.

So the UI side uses "**re-send + poll**":

```
every 250 ms: re-send player.playFile(target) and poll player.getState().index === target
```

- **The timeout window is 20 s and must cover the engine's own `loadTimeout` (15 s)**,
  otherwise "big file, slow load" would be misjudged as a failed switch.
- **Failure is matched against the target by `detail.index`**: a switch counts as failed
  only when the engine reports `detail.index === playlistSwitchTarget` and the code is
  `playlistFileFailed` / `playlistAllFailed`; then `playlistSwitchFailed` is set and
  `$emit('error', 'err.playlistSwitchFailed')` fires.
- When the engine **advances on its own** as playback progresses (`onFileChange`), only
  `playlistIndex` / `playlistTotal` are updated — **no** switch request is issued.

### 18.4 `markRaw`: the player instance must not become reactive

`playlistPlayer` holds a `<video>` element and an `AudioContext`. Put into Vue's `data`,
Vue wraps it in a Proxy, so platform-object calls such as `video.src = url` / `video.load()`
run with a Proxy as `this` → Chromium throws `Illegal invocation`. Hence:

```js
self.playlistPlayer = markRaw(player)   // engine object stays out of the reactive layer
```

Measured: across the whole broadcast and several switches there was **no**
`Illegal invocation` and no uncaught exception.

### 18.5 Measurement (all content-level, no screenshots)

Setup: three 13.9 MB mp4 files (`.smoke/plswitch/media/{a,b,c}.mp4`), the source instance
`electron.exe H:\code\hecate-app --remote-debugging-port=9441`, `HECATE_ROOM_ID=PLSW1`,
`HECATE_WS_PORT=7799`, `HECATE_P2P=0`. Clicks were injected as CDP synthetic clicks
(`trusted:false`) while a global click recorder was installed.

| Action | Synthetic clicks | Switch requests | Engine index | Current file |
| --- | --- | --- | --- | --- |
| Click list row 2 (b.mp4) | 1 | 1 (`HE:PL switch -> 2/3` → `ok -> 1`) | 2 → 1 | c.mp4 → b.mp4 |
| Press *Skip* | 1 | 1 (`-> 3/3` → `ok -> 2`) | 1 → 2 | b.mp4 → c.mp4 |
| Click the row already playing | 1 | **0** | unchanged | unchanged |

DOM assertions: `.pl-panel-live` exists, all three rows are **`<button>`** elements with the
texts `1 a.mp4 13.9 MB` / `2 b.mp4 13.9 MB` / `3 c.mp4 13.9 MB`; `currentRow` (highlighted
row), `uiIndex` and `engine.index` agree.

The pipeline is still alive after the switches: `stageTracks = [audio live, video live]`,
`stageActive = true`, `readyState = 4`, `paused = false`, `audioState = running`,
`currentHasAudio = true`; the outbound byte counter grew from 727935 to 747719 within 3 s
(`outBytes` growing = actually pushing).

**Engine auto-advance**: logs like `playlist file -> 3/3 c.mp4` and `playlist file -> 1/3 a.mp4`
appear with **no** matching switch request — that is the engine walking forward on its own
and wrapping around, so "the index changed by itself" does not mean "the UI sent a request".

### 18.6 What the "extra requests" of the first round were

- The first-round instance (**without** the click recorder) showed: the panel collapsed on its
  own plus 4 switch requests (`1/3`, `2/3`, `3/3`, `2/3`).
- On a clean second-round instance with a global click recorder (capturing `e.isTrusted`),
  those "extra" requests map one-to-one onto **`trusted:true` real mouse clicks**
  (Skip ×2, b.mp4, a.mp4, c.mp4); the collapse corresponds to one real click on the caret
  (`▾`).
- Code-level corroboration: the app has **no** path that collapses or switches on its own —
  `playlistPanelOpen` is written in exactly one place in the whole repo (the title button's
  `@click`), and `switchPlaylistTo` has exactly two call sites (a list row and *Skip*).
- **Scope**: the second round pins the cause down; the first-round instance had no recorder and
  cannot be replayed, so **no conclusion is drawn about it**.

### 18.7 Scope boundaries (what was measured and what was not)

**Measured**: the happy paths (pick / skip / click-current-row), DOM structure, index
consistency, track survival and outbound growth after a switch, and the absence of
`Illegal invocation`.

**Not measured**:

- **The failure path** (target cannot be decoded → matched by `detail.index === target` →
  error message): there was no broken-file sample this round, so that branch **never ran**.
- The **20 s timeout path** likewise never ran.
- **What a peer viewer sees at the instant of the switch** (black frame / stutter): not measured.
- The warning for switching to a file **without an audio track** reuses existing engine logic
  (§15); it was not specifically tested this round.
- The panel's look (position / wrapping / hover) was not reviewed item by item by eye.

### 18.8 New i18n keys

The `en` and `zh` tables are **key-for-key aligned** (checked: **189** keys each):

```
bv.playlistLiveTitle          bv.playlistPickHint
err.playlistSwitchFailed
```


## 19. One control spec for the whole playlist panel (2026-12-30)

### 19.1 Requirement and boundaries

Feedback: the new playlist controls are all stacked under the player and are **of different
sizes**, so the panel looked like several unrelated controls glued together.

Chosen approach (confirmed by the user):

- **The panel does not move** — it stays the `.pl-panel` overlay at
  `left:12px / right:12px / bottom:56px`, sitting right above the stage toolbar.
  This round **only unifies the control specs and visuals**; no structural or positional change.
- Files touched: `src/renderer/components/BroadcastVideo.vue` only (CSS + two aria attributes).
  **No** i18n change (the key count stays at 189), **no** change to the engine
  `src/renderer/lib/playlist.js`, and the version number is untouched.

### 19.2 Approach: four CSS variables

The variables live on `.pl-panel`, so every control on the panel shares one set of values:

| Variable | Value | Purpose |
| --- | --- | --- |
| `--pl-ctl-h` | `28px` | Control height (title row / now-playing row / Skip / list rows) |
| `--pl-ctl-radius` | `8px` | Corner radius |
| `--pl-ctl-font` | `12px` | Control body font size |
| `--pl-ctl-inset` | `8px` | Content left inset (aligns the title row, now-playing row and list rows) |

Supporting changes:

- Border, hover, `:focus-visible` outline, current state and disabled state now have **one**
  implementation each (previously the rules were scattered).
- **No negative margins** were used to "nudge" things into alignment, so the list cannot
  overflow horizontally (measured: `scrollWidth === clientWidth`).
- The title row went from "a div that looks like a heading" to a **real `<button>`**
  (`border: 1px solid transparent` + hover `var(--surface-2)` + focus outline), and it now
  carries `aria-expanded` (`true` / `false`).
- List rows carry `aria-current="true"` — **only the current row has it**, the others are `null`.
- *Skip* uses the accent colour (accent border + accent-soft fill + accent text + font weight
  500) to separate it from the plain list rows.
- The position column became `flex: none; width: 16px`, fixed-width and right-aligned, so the
  numbers line up; the file size became `flex: none` and is no longer squeezed.

### 19.3 Measurement (content-level, no screenshots)

Same setup as §18.5 (three 13.9 MB mp4 files, source instance + CDP 9441,
`HECATE_ROOM_ID=PLSW1`, `HECATE_WS_PORT=7799`). Four samples were taken:
**width 843 / width 520 × dark / light**.

**Heights** (the "before" column is the measurement taken in the previous round):

| Control | Before | After (identical in all four samples) |
| --- | --- | --- |
| Title row `.pl-title-btn` | 24px | **28px** |
| Now-playing row `.pl-now` | no fixed height | **28px** |
| Skip `.pl-btn` | 30px | **28px** |
| List row `.pl-file-btn` | 20px | **28px** |

**Measured values after the change**:

| Item | Width 843 | Width 520 |
| --- | --- | --- |
| Panel `.pl-panel-live` | 460 × 176, padding 10px, radius 12px | 458 × 176, same |
| Title-row button | 438 × 28, radius 8px, text 12.5px/600 | same |
| Now-playing row | h = 28 | h = 28 |
| Skip button | 49 × 28, 12px/500 | same |
| List row | 438 × 28, 12px, radius 8px | 436 × 28 |
| Position column | 16px, fixed width, right-aligned | same |

**Alignment / overflow / accessibility** (identical in all four samples):

- `.pl-list`: `scrollWidth === clientWidth` (438/438 and 436/436) → **no horizontal scrollbar**;
  the panel itself has `scrollWidth === clientWidth` (458/458 and 456/456).
- Left alignment: title text at x = 51 (8px inset + 1px border), "now playing" text inset 8px,
  file name at x = 77.
- `aria-expanded = "true"`; `aria-current` = `["true", null, null]` (only the current row).

**Light theme**: panel fill `rgb(255,255,255)` / border `rgb(231,231,227)`; Skip button fill
`rgb(238,242,255)`, border and text `rgb(47,91,255)`.

**Long file name**: after replacing the first file name with a very long string,
`scrollWidth 404 > clientWidth 342`, `text-overflow: ellipsis` applies and the list shows
**no** horizontal scrollbar.

**Pre-broadcast directory panel** (it shares the same shell, so it was affected by the
`.pl-panel` change as well): input 357 × 28, button 73 × 28, radius 8px throughout, no
horizontal overflow in the list; its file rows are **not** buttons (plain text rows, 18px high)
and therefore keep the compact layout.

### 19.4 Scope boundaries (what was measured and what was not)

**Measured**: every number in the tables above (DOM assertions + computed-style sampling),
overflow and alignment across all four theme/width combinations, the aria attributes,
long-name truncation, and the pre-broadcast panel not breaking.

**Not measured**:

- **No visual review by eye** (position, wrapping, hover appearance) — this round's criterion is
  content-level, no screenshots.
- The narrow window (520px) is a **CDP viewport emulation**
  (`Emulation.setDeviceMetricsOverride`), **not** an actually narrowed Electron window; behaviour
  under a real window resize was not measured.
- The long file name was verified by **injecting text**, not by adding a real long-named file.
- hover / `:focus-visible` were asserted at the style level only; they were not walked through
  with a real mouse.
- Display scaling (Windows 125% / 150%) and any resulting 1px misalignment were not measured.

## 20. Footer controls, stage corners, always-on bitrate (2026-12-30)

### 20.1 Requirement and approach

Four pieces of feedback, handled together:

| # | Request | Approach |
| --- | --- | --- |
| 1 | Move *Playlist control* and the audio-device picker to the right of *End and return* in the footer, with all footer buttons the same size | The controls are `<Teleport defer>`-ed into `#room-foot-host` in `App.vue` (placed right after *End and return*); every footer control shares one height, `--foot-h: 34px` |
| 2 | Compute the bitrate as a ~20 s average and keep it displayed | Sampling window 6 s → 20 s; `rateFromSamples` no longer returns `null` (0 when nothing can be computed); the chip is bound to "am I broadcasting", not "do I have a number yet" |
| 3 | Move the channel id to the top right and the peers button to the bottom right | The channel id moves into a top-right overlay; the toolbar chips (camera name / silence warning / bitrate / peers) become one `.stage-bar-right` group pinned to the right, with peers last in the group → it lands in the bottom-right corner |
| 4 | Move the broadcaster's *now playing* chip to the top left of the player | Moved into a top-left overlay, `.stage-tl` |

Files touched: `src/renderer/components/BroadcastVideo.vue`, `src/renderer/App.vue`,
`src/renderer/assets/styles.css`. **No** i18n change (the key count stays at 189), **no**
change to the engine `src/renderer/lib/playlist.js`, and the version number is untouched.

### 20.2 Why Teleport instead of lifting the state

The *Playlist control* switch and the *local monitor + output device* controls keep all of
their state and events inside `BroadcastVideo` (`playlistPanelOpen` / `sinkDeviceId` /
`audioOutputs` / `localAudio` …, four events). Moving them to `App.vue` would mean pushing
a dozen state fields and four or five events up and down, just to change where they render.

`<Teleport defer to="#room-foot-host">` makes the controls **physically** live in the footer
(laid out right next to *End and return*) while the state and events stay where they are.
`defer` is required: the footer container comes after `BroadcastVideo` in the DOM, so it does
not exist yet during the same render pass.

The shared footer height comes from `--foot-h` (defined on `.room-foot`, so it is inherited by
the teleported content): `.room-foot .btn { height: var(--foot-h) }` plus
`.room-foot .btn-icon { width/height: var(--foot-h) }` (`.btn-icon` is 32×32 globally, i.e.
2px shorter than `.btn` — without the override the two can never match).
The audio output device picker is a `<label>`; it is styled like a `.btn` and takes the same
height.

### 20.3 Bitrate: 20-second average, always on screen

- The rolling window in `pushSample` goes 6000 ms → **20000 ms**;
- `rateFromSamples` uses the same 20 s window and **never returns `null`**:
  not enough samples, stream stopped (no new chunk for more than 3 s) and a window span
  below 1.5 s all yield **0**;
- `formatBitrate(0)` now returns `"0 bps"` (it used to return an empty string for `bps <= 0` —
  an empty string makes the chip look like it shows nothing at all);
- The summary and the tooltip test "is the field present" instead of truthiness, so 0 still
  gets a line of its own;
- In `updateStats` the outbound rate exists only on the broadcaster side and the inbound rate
  only on the viewer side (the other one stays `null`), otherwise the viewer's tooltip would
  grow an "Outbound 0 bps" line;
- The chip's `v-if` moved from `streamStats` to a new computed property `showBitrateChip`:
  `isBroadcast` on the broadcaster side, `status === 'receiving' || 'playing'` on the viewer
  side. It used to be bound to `streamStats`, which becomes `null` as soon as the statistics
  stop — that is exactly why the chip used to disappear ("the bitrate comes and goes").

### 20.4 A bug fixed along the way (requirement 4 depends on it)

The *now playing* chip had **never** shown anything: inside `startPlaylistSource()`, the engine
already calls `onFileChange` during `await player.start()` (that is where `playlistIndex` /
`playlistTotal` are set), and a `self.playlistNowPlaying = ''` in the same function then wiped
the file name that had just been set. The reset now happens **before** `player.load()` (it only
clears the leftovers of the previous session) and no longer runs after `start()`.

### 20.5 Measurement (content-level, no screenshots)

Same setup as §19.3 (source instance + CDP 9441, `HECATE_ROOM_ID=PLSW1`,
`HECATE_WS_PORT=7799`, playlist directory `S:\share\list2` with 13 files). Four samples:
**width 843 / width 520 × dark / light**; the viewer ran as a second instance (CDP 9442)
joining the same room.

**Footer controls (identical in all four samples)**:

| Control | x | width × height |
| --- | --- | --- |
| Start/Stop streaming `.btn-primary` | 18 | 145 × **34** |
| End and return `.btn` | 173 | 143 × **34** |
| Playlist control `.foot-ctl-btn` | 326 | 158 × **34** |
| Local monitor toggle `.foot-ctl-icon` | 494 | 34 × **34** |
| Audio output device `.foot-select` | 538 | 206 × **34** |

- All five controls are **34px high** (`allSameHeight: true`), radius 10px (9px for the icon
  button);
- The measured order (`Playlist control x=326 > End and return x=173`) confirms it really sits
  to the right of it;
- The footer has `scrollWidth === clientWidth` → **no horizontal scrollbar**; at width 520 the
  footer wraps onto two rows (height 34 → **78**), still without a horizontal scrollbar.

**Stage corners (coordinates relative to `.stage`, identical in all four samples)**:

| Element | Measured |
| --- | --- |
| Top-left *now playing* `.stage-tl .stage-chip` | x = 13, y = 13, text `Now playing: 111.mp4` |
| Top-right channel id `.stage-tr .stage-chip` | x = 744, y = 13, 13px from the right edge, text `PLSW1` |
| Bottom-right peers button `.stage-peer-toggle` | 13px from the right edge, 17px from the bottom, text `Peers 1` |
| Bitrate chip (inside the right-hand toolbar group) | 103px from the right edge, text `Out 1.29 Mbps · Source 1.45 Mbps` |

The corner chips have a dark backdrop (`rgba(0,0,0,0.45)`), and long file names are truncated
with an ellipsis (cap 460px).

**Always-on bitrate**:

- On the broadcaster side the chip keeps showing `Out 1.29 Mbps · Source 1.45 Mbps` after the
  broadcast starts (identical in all four samples); the hover tooltip has all five lines
  (measured outbound / configured encoder target / source bitrate / resolution / container).
- On the viewer side it shows `In 0 bps` right after joining (**the chip is there, the number is
  0** — it does not disappear), and `In 799 kbps` 20 seconds later, showing that the 20 s
  average works on the receive path as well.

**Viewer footer**: only the *Leave room* button (123 × **34**); `#room-foot-host` does not
exist (`hostExists: false`) and `.foot-ctl` does not render → the teleport does not reach the
viewer side.

### 20.6 Scope boundaries (what was measured and what was not)

**Measured**: every number in the tables above (DOM assertions + computed-style sampling),
footer height equality and ordering across all four theme/width combinations, the corner
coordinates, the bitrate chip staying visible and its value changing, and the viewer footer
carrying no teleported content.

**Not measured**:

- **No visual review by eye** (position, wrapping, hover appearance) — this round's criterion is
  content-level, no screenshots.
- The narrow window (520px) is a **CDP viewport emulation**
  (`Emulation.setDeviceMetricsOverride`), **not** an actually narrowed Electron window; behaviour
  under a real window resize was not measured.
- The viewer side was only sampled at **width 843 / light theme**; dark theme and the narrow
  window were not measured there.
- `In 0 bps` is the state right after the viewer joins, before any chunk has arrived. Whether
  the value falls back to 0 **after the stream actually breaks** was not measured (the code
  implements "no new chunk for more than 3 s → 0", but the break scenario was not exercised).
- hover / `:focus-visible` were asserted at the style level only; they were not walked through
  with a real mouse.
- Display scaling (Windows 125% / 150%) and any resulting 1px misalignment were not measured.



## 21. Pre-broadcast source controls moved to the left of "Start streaming" (2026-12-30)

### 21.1 Requirement

After entering *create a room*, the **bottom-left** camera / camera-picker dropdown of the
playback area and the *Local playlist* button are moved to the footer, to the **left of the
"Start streaming" button**.

### 21.2 Approach

- The source group in the stage toolbar (`.stage-source`: the camera and local-playlist
  buttons) and the camera device dropdown (`.stage-device`) are **removed** from
  `.stage-bar` and rewritten as a `<Teleport defer to="#room-start-host">` block named
  `.foot-src` (two buttons + the camera dropdown);
- `App.vue` gains a new footer landing spot
  `<span id="room-start-host" class="room-foot-host room-foot-host-start">`, placed
  **before** the start/stop button — the footer is a flex row, so DOM order is visual
  order, i.e. "placed before" means "to its left";
- the state (`sourceMode` / `cameraDeviceId` / `cameraOptions`) is **not lifted** to
  `App.vue`; this follows the §20 approach: the controls physically move to the footer
  while the state and events stay where they are;
- the look reuses the footer's existing `.foot-ctl-btn` / `.foot-select` /
  `.foot-select-el`, so the height follows `--foot-h` (34px); the global
  `.device-select` white text is overridden to `--ink` by `.foot-select-el` (that white
  text was for the dark overlay on the picture);
- the now-unused `.stage-device` rule in `styles.css` is deleted.

### 21.3 Why the group is kept but disabled while broadcasting

> **This section's conclusion is superseded by §24**: §24 changes the behaviour to
> "the whole group is hidden while broadcasting", as the user asked. Kept as history.

Originally the group simply **disappeared** from the stage toolbar once broadcasting
started (the source is locked when `recorder.start()` runs; swapping it would mean
tearing down and rebuilding the recorder, which makes viewers' playback glitch). Copying
that behaviour verbatim would introduce a small problem: the group now sits right next
to the start/stop button, so when it vanishes the primary button **jumps sideways by a
few hundred pixels** at the moment the broadcast starts.

So the group is now **kept in place but `disabled`**, with the title changed to
*直播中不能切换源* / "Source is locked while streaming" and 0.45 opacity (reusing the
global `.btn:disabled`). That still enforces "no source switching while live", and the
primary button does not move (measured: the start/stop button stays at x = 319).

> **Outdated**: the concern back then was "the group vanishing would make the primary
> button jump sideways by a few hundred pixels". Once §23 moved the action button to the
> right edge of the footer and pinned it there with `margin-left: auto`, that concern no
> longer applies; §24 therefore **hides the group entirely**.

### 21.4 Measurement (content-level, no screenshots)

Source instance + CDP 9441 (`HECATE_ROOM_ID=PLSW1`, `HECATE_WS_PORT=7799`,
`HECATE_AUTO_BROADCAST=0`). Four samples: **width 1200 / width 520 × dark / light**.

**Footer DOM order and coordinates (width 1200, identical in all four samples)**:

| Element | x | width × height |
| --- | --- | --- |
| `#room-start-host` (landing spot) | 18 | 291 × 34 |
| Camera button `.foot-ctl-btn` | 18 | 34 × **34** |
| Local playlist button `.foot-ctl-btn` | 62 | 34 × **34** |
| Camera device dropdown `.foot-select` | 106 | 212 × **34** |
| Start/Stop streaming `.btn-primary` | 319 | 146 × **34** |
| End and return `.btn` | 476 | 143 × **34** |
| `#room-foot-host` (playlist control, …) | 629 | 0 × 0 |

- Verdicts: `allLeftOfStart: true` (both source buttons end at or before the start
  button's x = 319), `camSelectLeftOfStart: true` (the dropdown ends at 309 ≤ 319), and
  `sameRowAsStart: true` (same row as the start button);
- heights: `heights = [34, 34, 34, 34]`, `allSameHeight: true`;
- the footer has `scrollWidth === clientWidth` → **no horizontal scrollbar**; at width 520
  *End and return* wraps onto the second row (x = 18), still without a horizontal
  scrollbar;
- **the stage toolbar is now empty of them**: the children of `.stage-bar` are only
  `BUTTON.stage-btn` (maximize) and `DIV.stage-bar-right`;
  `stageSrcBtns: 0` / `stageDevice: 0` / `selects: 0`;
  the source group's rectangle does **not** intersect `.stage` (`inStage: [false, false]`).

**Camera dropdown contents**: `System default` / `Full HD webcam (1bcf:2283)` /
`OBS Virtual Camera` (3 options, `disabled: false`).

**Switching to *Local playlist***: the playlist button turns `is-on` (accent colours),
the camera button loses its highlight, the camera dropdown **disappears**
(`selectPresent: false`), and the folder panel `.pl-panel` appears on the picture;
switching back to *Camera* restores the dropdown.

**After starting the broadcast**:

- both source buttons are still in the footer with `disabled: true`, the title becomes
  *直播中不能切换源* (in the English UI "Source is locked while streaming"), and
  `opacity: 0.45`; the camera dropdown is `disabled: true` and its wrapping
  `.foot-select` has 0.45 opacity;
- *Start streaming* turns into *Stop streaming* while the button **stays at x = 319**
  (the controls do not vanish → the primary button does not jump).

> **Outdated**: as of §24 the group is no longer "kept but disabled" while live — it is
> **hidden entirely** (`.foot-src` and the camera device dropdown both leave the footer).

**Both UI languages (measured after switching the interface language)**: Chinese
`摄像头` / `本地轮播` / `系统默认` / `开始直播` / `结束并返回` / `直播中不能切换源`;
English `Camera` / `Local playlist` / `System default` / `Start streaming` /
`End and return` / `Source is locked while streaming`.

**Real entry point (clicking "Create a room" on the home screen)**:

The samples above entered the room through the `HECATE_ROOM_ID` automation hook. This one goes through the **real entry**: click *End and return* back to the home screen, then actually click the "Create a room" card
(`Create a room / Generate a room code and stream your camera`), which generates the random room code `YRGZFN`. Measured in the footer: `#room-start-host` x=18, camera button x=18, local-playlist button x=62, camera dropdown x=106 (right edge 284), `Start streaming` x=319, `End and return` x=476;
`allLeftOfStart` / `camSelectLeftOfStart` / `sameRowAsStart` are all true, heights `[34, 34, 34, 34]`, stage-toolbar leftovers `0 / 0 / 0`, no horizontal scrollbar.

**i18n**: one new key `bv.sourceLocked` (one per language); both tables align at
**190 / 190** (`node .smoke/i18n-check.js` → `ALIGNED`).

### 21.5 Scope boundaries (what was measured and what was not)

**Measured**: every coordinate and height in the tables above, the position and
equal-height verdicts across all four theme/width combinations, the stage toolbar being
free of leftovers, the source group's rectangle not intersecting the picture, the
behaviour of both source modes, the disabled state after the broadcast starts together
with the primary button not moving, and both languages' strings.

**Not measured**:

- **the viewer side was not re-tested** (this change only touches the broadcaster
  footer; the viewer's `.room-foot` has no `#room-start-host`, and the teleport is
  guarded by `mode === 'server'` — but that was **not measured this round**, it is a
  code-level reading);
- **no visual review by eye** (position, hover appearance) — this round's criterion is
  content-level, no screenshots;
- the narrow window (520px) is a **CDP viewport emulation**
  (`Emulation.setDeviceMetricsOverride`), **not** an actually narrowed Electron window;
- hover / `:focus-visible` were asserted at the style level only; they were not walked
  through with a real mouse;
- Display scaling (Windows 125% / 150%) and any resulting 1px misalignment were not
  measured;
- the installer was **not** rebuilt (`dist_electron_v036` holds the 0.3.6 build from
  *before* this change).
- Screenshots were captured (`.smoke/plswitch/shot-foot.png`, `shot-full.png`) for a manual
  look, but they were **not** reviewed image by image this round (the criterion is
  content-level measurement; this model cannot read images).

## 22. The camera name moved to the top-left; the top-left corner is now one unified "current source" chip (2026-12-30)

### 22.1 Requirement

The "Full HD webcam (1bcf:2283)" chip in the playback area (in the group on the right of
the stage toolbar) moves to the **top-left corner**; the chip that used to sit there
("Now playing: …") becomes a **unified current-source chip** — it shows the camera
information while the camera is live, and the current playlist information while a
playlist is live.

### 22.2 Approach

- The camera-name chip in `.stage-bar-right`
  (`<span class="stage-chip">{{ cameraName }}</span>`) is deleted;
- the "now playing" chip in `.stage-tl` (the top-left corner of the picture) is replaced
  by the unified chip, whose condition and text both come from the new computed
  `sourceChip`:

  | Source | Icon | Chip text | title |
  | --- | --- | --- | --- |
  | camera live | `camera` | the camera actually in use | same text |
  | playlist live | `play` | `bv.playlistNowPlaying` (localized "Now playing: {name}") | same text |

  The camera name comes from `cameraName` (the label of the device really capturing —
  shown truthfully even when the app fell back to the default device); the playlist text
  comes from `playlistNowPlaying` (assigned in `onFileChange`, so it follows the file
  being played);
- the new computed `sourceChip` returns content **only on the broadcaster side while
  broadcasting**, and `null` otherwise (before going live there is no "what is playing"
  to report);
- new CSS `.stage-chip-src` (inline-flex, gap 5px) and `.stage-chip-src-text`
  (`min-width:0` + ellipsis). `.stage-chip` itself is not a flex container, so the
  truncation has to live on the text node — otherwise a long file name pushes the chip
  open;
- **no new i18n key**: the playlist prefix reuses the existing `bv.playlistNowPlaying`,
  so both tables stay **190 / 190** aligned (`node .smoke/i18n-check.js` → `ALIGNED`).

### 22.3 Measured (content-level, no image review)

Source instance + CDP 9441 (`HECATE_ROOM_ID=PLSW1`, `HECATE_WS_PORT=7799`,
`HECATE_AUTO_BROADCAST=0`).

**Camera live** (automated room entry `PLSW1` → click "Start streaming"):

- chip class = `stage-chip stage-chip-src`, text `Full HD webcam (1bcf:2283)`,
  same text as title, icon SVG = camera (`<rect x="2" y="6" width="13" height="12" rx="2">…`);
- position x=31 / y=135 (top-left of the stage; `stage.x=18`, `stage.y=122`, i.e.
  `dx=13 / dy=13` from the stage's top-left corner — `.stage-corner` is `left/top: 12px`
  plus a 1px border), 202 × 25 px;
- **the camera name is gone from the toolbar group**: only `Out 0 bps` and `Peers 1`
  remain, `barRightHasCameraName: false`.

**Camera live · real entry point** (click the "Create a room" card on the home screen →
random room code `HSQWP1` → click "Start streaming"): chip text
`Full HD webcam (1bcf:2283)`, same text as title, `iconIsCamera: true` (the SVG holds the
camera's `<rect x="2" y="6" width="13" height="12">`), position x=31 / y=135 / 202 × 25,
`dx=13 / dy=13` from the stage, and the toolbar group still holds only
`出流 0 bps` / `节点 1` with `barRightHasCameraName: false`.

**Playlist live** (reload → switch to *Local playlist* → set the directory
`.smoke/plswitch/media` (3 mp4 files) → start broadcasting):

- chip text `Now playing: a.mp4` (English) / `正在播：a.mp4` (Chinese), same text as
  title, icon SVG = play triangle (`<path d="M7 4.5v15l12-7.5z">`);
- position x=31 / y=135, 116 × 25 px (Chinese) / 152 × 25 px (English),
  `atTopLeft: true`;
- the playlist panel's `.pl-now-name` shows the same "Now playing: a.mp4" /
  `正在播：a.mp4` — the two agree;
- the toolbar group still holds only `Out 0 bps · Source 1.69 Mbps` and `Peers 1`.

**Playlist live · real entry point** (click the "Create a room" card on the home screen →
random room code `XFG84D` → switch to *Local playlist* → set the directory (3 mp4 files)
→ start broadcasting): chip text `正在播：a.mp4`, same text as title, `iconIsPlay: true`
(the SVG holds the play-triangle path), position x=31 / y=135 / 116 × 25,
`dx=13 / dy=13` from the stage, `.pl-now-name` shows the same `正在播：a.mp4`, and the
toolbar group still holds only `出流 0 bps · 源码率 1.70 Mbps` and `节点 1`.

**Theme and viewport matrix** (wide 1074 / narrow 520 × dark / light, 4 samples):

- the chip is present in all four, text `正在播：a.mp4` throughout;
- `insideStage: true` (the chip rectangle is fully inside the stage),
  `chipRight=147 < stageRight=502` in the narrow sample;
- `overlapsStageBar: false` (it does not cover the bottom toolbar);
- light and dark compute to the same styles: `color: rgb(255,255,255)`,
  `background: rgba(0,0,0,0.45)`, `border-color: rgba(255,255,255,0.28)` — that is the
  existing `.stage-corner .stage-chip` backing (a chip floating over the picture needs a
  dark backing to stay legible); nothing about it changed here.

### 22.4 Scope of the evidence (what was measured, what was not)

**Measured**: the chip's text / title / icon / coordinates / size in both source modes;
the top-left placement verdict (including `dx=13 / dy=13` from the stage's top-left
corner); the camera name no longer appearing in the toolbar group;
a **real entry** re-test of camera mode (click "Create a room" on the home screen →
random room code `HSQWP1` → start broadcasting);
a **real entry** re-test of playlist mode (click "Create a room" on the home screen →
random room code `XFG84D` → switch to the playlist → start broadcasting);
the chip staying inside the stage and clear of the toolbar in all four
(wide / narrow × dark / light) combinations; the English and Chinese strings.

**Not measured**:

- **the viewer side was not re-tested** — `sourceChip` returns `null` for
  `mode !== 'server'`; that is a code-level reading, not measured this round;
- **no visual review by eye** (chip-to-picture contrast, hover appearance);
- the narrow window (520px) is a **CDP viewport emulation**
  (`Emulation.setDeviceMetricsOverride`), **not** an actually narrowed Electron window;
- the ellipsis for a very long camera name was asserted at the style level only; no
  super-long device name was tried;
- Display scaling (Windows 125% / 150%) and any resulting 1px misalignment were not
  measured;
- the installer was **not** rebuilt (`dist_electron_v036` still holds the 0.3.6 build from
  *before* this change);
- Screenshots were captured (`.smoke/plswitch/shot-chip-cam.png`, `shot-chip-pl.png`)
  for a manual look, but they were **not** reviewed image by image this round (the
  criterion is content-level measurement; this model cannot read images).

## 23. Footer rework: source buttons swapped, action button pushed to the right end, start/end shown exclusively (2026-12-30)

### 23.1 Requirement (user's own wording)

> 进入"create a room", 左下 选择摄像头按钮和轮播按钮调换位置; "start streaming" "end and return" 这两个按钮移到右侧, 且不用同时展示 没有开始直播回放显示"start ...", 隐藏"end...". 开始直播轮播后, 隐藏"start...", 显示"end...."

Split into three things:

1. In the source-switch group at the **left** end of the footer, the "camera" and "playlist"
   icon buttons **swap left/right positions**;
2. The "Start streaming" and "End and return" buttons **move to the right end** of the footer;
3. The two buttons are **never shown at the same time**: before going live only "Start ..." is
   shown; once live (camera source *or* playlist source) "Start ..." is hidden and
   "End ..." is shown.

### 23.2 Approach

**① Swap the two source icon buttons** (`src/renderer/components/BroadcastVideo.vue`)

Inside the `.foot-src` group teleported to `#room-start-host`, the DOM order of the two icon
buttons changed from "camera → playlist" to "**playlist → camera**". The camera device
dropdown (`.foot-select`) stays **immediately after the camera button**: it only exists in
camera mode, and after the swap it sits closer to the button it belongs to.

**② Move the action buttons to the right end** (`src/renderer/App.vue` +
`src/renderer/assets/styles.css`)

The DOM order of the footer `.room-foot` is now:

```
#room-start-host (source group) → #room-foot-host (playlist control / local monitor / audio output) → .room-foot-action (action button)
```

`.room-foot-action { margin-left: auto; }` pushes the action button to the far right.
**The auto margin has to live on the button itself** — no permanent spacer element — because
the two buttons are shown exclusively (only one of them is in the DOM at a time), so a spacer
would leave a hole when "Start streaming" is replaced by "End and return".

> This also flips one rule from §21: back then the agreed layout was "`#room-foot-host` sits to
> the **right** of 'End and return'". Now that the action button lives at the right end,
> `#room-foot-host` sits to its **left**. Code comments and this document were updated.

**③ Show the two buttons exclusively** (`src/renderer/App.vue`)

```html
<button v-if="!broadcasting" class="btn btn-primary room-foot-action" @click="toggleBroadcast">…Start streaming…</button>
<button v-else              class="btn room-foot-action"                     @click="leaveToHome">…End and return…</button>
```

- The main button no longer carries `:disabled="broadcasting"` (it is not rendered while
  live, so a disabled state would be meaningless);
- The label no longer flips between `room.start` / `room.stop` — the `room.stop` i18n key
  ("Stop streaming" / "停止直播") now has **no reference in the UI**; the key itself is kept in
  both tables, which remain **190 / 190** aligned (`node .smoke/i18n-check.js` → `ALIGNED`);
- "End and return" runs `leaveToHome()`: it calls `bv.closeBroadcast()` first (stops the
  stream), then `stopTransport()`, then returns to the home screen. **There is still a way to
  stop a live broadcast while live** — the price is that "stop but stay in the room" is gone.

### 23.3 Measured (content-level, no image review)

Source instance + CDP 9441 (`HECATE_ROOM_ID=PLSW1`, `HECATE_WS_PORT=7799`,
`HECATE_AUTO_BROADCAST=0`). Script `.smoke/plswitch/pl-foot-layout.js`, raw output
`.smoke/plswitch/out-foot-layout.json`.

**Footer DOM order**

| state | children of `.room-foot` |
| --- | --- |
| before going live | `room-start-host` → `room-foot-host` → `btn btn-primary room-foot-action` |
| while live | `room-start-host` → `room-foot-host` → `btn room-foot-action` |

**① Source button order** (idle, camera source)

- first icon button: `title="Local playlist"`, play-triangle icon, x=18 / w=34 / right=52;
- second icon button: `title="Camera"`, camera icon, x=62 / w=34 / right=96, `is-on`;
- camera device dropdown: `selectAfterCameraBtn: true` (x=117, right after the camera
  button whose right edge is 96);
- after switching to the playlist source: `is-on` moves to the playlist button and the
  dropdown disappears entirely (`selectPresent: false`).

**② The action button sits at the right end**

- idle (camera source): button x=679 / right=825, footer right=825 → `actionFlushRight: true`,
  computed `margin-left: 349.484px` (auto in effect);
- idle in playlist mode: `margin-left: 312.484px`; playlist live: `147.688px`;
  camera live: `352.469px` — right-aligned in every case (`actionFlushRight: true`).

**③ Exclusive display**

- `actionCount` is **1** in all four snapshots — the two buttons never coexist;
- idle: button label `Start streaming`;
- playlist live: button label `End and return` (class `btn`, not `btn btn-primary`);
- clicking "End and return" returns to the home screen (`backHome: true` / `view: home`);
  re-entering the room, switching back to the camera source and going live again still shows
  `End and return`;
- **Chinese UI re-check**: idle `开始直播`, live `结束并返回`, one button each
  (`.smoke/plswitch/pl-foot-zh.js`).

**Also confirmed**: while live, both source buttons are still `disabled: true` with
`title="Source is locked while streaming"` — the §21 rule survived the rework.

> **Outdated**: superseded by §24 — while live the source group is now **hidden**, not
> disabled.

### 23.4 Scope of the evidence (what was measured, what was not)

**Measured**: footer DOM order; left/right positions of the two source buttons (icon + title +
coordinates) and the dropdown's position relative to them; right-end alignment of the action
button (rect + computed `margin-left`); exclusive display (button count + label, in both
languages, for camera and playlist sources); clicking "End and return" really stops the
broadcast and returns home; source buttons still disabled while live.

**Not measured**:

- **No human visual review** (does the button really "look" bottom-right, are the gaps
  comfortable?) — the criterion here is content-level measurement; the screenshots are only
  handed to the user for eyeballing;
- **The narrow window was only simulated through CDP** (`Emulation.setDeviceMetricsOverride`
  at 520 × 900, **not** by actually narrowing the Electron window): at that width the footer
  still fits on one line (`footWrapped: false`) and the action button stays flush right
  (`actionFlushRight: true`, actionRight=502 = footRight=502). The wrapped layout at widths
  too narrow to fit was not measured;
- the installer was not rebuilt (the 0.3.6 package in `dist_electron_v036` still predates
  this round);
- screenshots `.smoke/plswitch/shot-foot-idle.png` (idle) and `shot-foot-broadcast.png`
  (live) were generated for human review but **not** inspected one by one in this round.

### 23.5 Addendum: real-entry re-check and narrow-window re-check

**Real entry** (`.smoke/plswitch/pl-foot-real.js`): back to the home screen via the header back
button → click the "Create a room" card → random room code **182ND4** (Chinese UI):

- idle: footer children `room-start-host` → `room-foot-host` → `btn btn-primary room-foot-action`;
  the first source button is "本地轮播" (play, x=18), the second is "摄像头" (camera, x=62,
  `is-on`); the camera dropdown is present; the action button reads `开始直播`, `actionCount: 1`,
  button right=825 = footer right=825 (`actionFlushRight: true`);
- after clicking "开始直播" the action button becomes `结束并返回` (class becomes
  `btn room-foot-action`), `actionCount` is still 1, right=825 = footer right=825; the source
  buttons' title becomes "直播中不能切换源".

**Narrow window** (`.smoke/plswitch/pl-src-narrow.js` + `pl-foot-narrow-measure.js`,
wide 843 / narrow 520 × dark / light, four samples, taken while live):

| viewport | theme | button label | count | flush right | footer wrapped |
| --- | --- | --- | --- | --- | --- |
| 843 | dark | 结束并返回 | 1 | true (right 825 = footer 825) | false (height 34) |
| 843 | light | 结束并返回 | 1 | true | false |
| 520 | dark | 结束并返回 | 1 | true (right 502 = footer 502) | false |
| 520 | light | 结束并返回 | 1 | true | false |

At 520 px the footer still fits on one line (source group 291 px + action button 120 px) and
the action button stays flush right thanks to `margin-left: auto`.
**This is a CDP viewport simulation, not a real window resize.**

## 24. Playlist panel collapsed by default, source group hidden while live, screen fullscreen

User request (verbatim, 2026-12-30):

> 轮播开始后会自动弹出轮播内容的列表, 这个默认不弹出; 开始直播或者轮播后, 左下的,
> 轮播按钮,和摄像头选择按钮,可以隐藏不显示; 修改页面最大化为屏幕最大化;

Three things: (1) the playlist content list must **not pop up automatically** once the
playlist broadcast starts; (2) after going live (camera **or** playlist source), the
**source switch group** at the left end of the footer may be **hidden**; (3) the picture's
"maximize" changes from **page-internal maximization** to **screen fullscreen**.

### 24.1 Implementation

**(1) Playlist panel collapsed by default**

- `BroadcastVideo.vue`: `playlistPanelOpen` initial value changed from `true` to `false`;
- the live panel's `v-if` is unchanged (still
  `isBroadcast && playlist && playlistPanelOpen`) — only the initial value changed;
- the footer's "Playlist control" button stays (`v-if="isBroadcast"`) and still opens /
  closes the list manually; its label flips between `Playlist control ▸` and `▾`, with
  `aria-expanded` kept in sync;
- the **setup** panel (the directory picker shown *before* going live) is unaffected.

**(2) Source group hidden while live**

- `BroadcastVideo.vue`: the source group's `<Teleport>` guard changed from
  `v-if="mode === 'server'"` to `v-if="mode === 'server' && !isBroadcast"` — the whole
  `.foot-src` (playlist button + camera button + camera device dropdown) leaves the
  footer;
- the condition is **`isBroadcast` (already live)**, not "the playlist source is
  currently selected": if it keyed on the selected source, the user could no longer
  switch **back** to the camera before going live;
- the left end of the footer is now empty, but the action button is pinned right with
  `margin-left: auto`, so it does not move (measured: the action button stays flush
  right);
- the `bv.sourceLocked` key ("Source is locked while streaming") is **not** removed: the
  button title binding still keeps its defensive disabled/title logic, the element is
  simply no longer rendered while live.

**(3) Maximize becomes screen fullscreen**

> **Superseded by §25**: §24 fullscreened the whole `.room` segment (header and footer
> stayed on screen); §25 fullscreens only the picture `.stage`, so the header and the
> footer are off screen and the background is black. Kept as history.

- `App.vue`:
  - both room sections get `ref="roomEl"`, and the class binding becomes
    `{ 'is-max': roomMax }`;
  - data `maximized: false` is split into `fullscreen: false` + `roomMax: false`;
    `maximized` becomes a computed property: `this.fullscreen || this.roomMax`
    (it only drives the maximize/restore button's icon and title);
  - `toggleMax()` is rewritten: already fullscreen → `document.exitFullscreen()`;
    otherwise `requestFullscreen()` on `this.$refs.roomEl`; if neither is available it
    falls back to `roomMax` (the old page-internal maximization). **While in the
    page-internal fallback, clicking the same button restores** instead of entering
    fullscreen;
  - new `onFullscreenChange()`: listens to `document`'s `fullscreenchange`, syncs
    `fullscreen` (the user pressing Esc, or the main process switching away, both fire
    it) and clears `roomMax` when entering fullscreen;
  - new `exitFullscreen()`: called from `enterPublish` / `enterWatch` / `leaveToHome` so
    an old page is not left on the screen;
- `styles.css`: new `.room:fullscreen { background: var(--bg); width: 100%; height: 100%; }`;
  the old `.room.is-max` rule is kept (the fallback path still uses it);
- `BroadcastVideo.vue`: the `:class="{ 'is-max': maximized }"` on `.stage` is removed
  (that class had no matching style — it was a leftover).

**Why `.room` and not `.stage` (the picture) is the fullscreen target**: the `.room`
segment also holds the header (back button) and the footer ("End and return"). After
going fullscreen the host still needs to stop the broadcast and to leave — fullscreening
only the picture would push those controls off the screen.

### 24.2 Measurement (content-level, no screenshots)

Source instance + CDP 9441 (`HECATE_ROOM_ID=PLSW1`, `HECATE_WS_PORT=7799`,
`HECATE_AUTO_BROADCAST=0`), scripts `.smoke/plswitch/pl-hide-panel.js`,
`.smoke/plswitch/pl-fullscreen.js`, `.smoke/plswitch/pl-fs-broadcast.js`.

**① Source group hidden (measured for the camera source and the playlist source)**:

| state | `.foot-src` present | source buttons | camera dropdown | `#room-start-host` children |
| --- | --- | --- | --- | --- |
| idle | true | 2 | present | 1 |
| camera live | false | 0 | absent | 0 |
| playlist live | false | 0 | absent | 0 |

The action button is unaffected: `Start streaming` when idle, `End and return` when live,
still exactly one; flush right `actionFlushRight: true` (action right = 1182 = footer
right = 1182).

**② Playlist list collapsed by default, but the footer button opens it manually**:

| moment | `.pl-panel-live` | rows | footer button label | `aria-expanded` |
| --- | --- | --- | --- | --- |
| right after the playlist went live | **false** | 0 | `Playlist control ▸` | `false` |
| click "Playlist control" | true | 3 | `Playlist control ▾` | `true` |
| click again | false | 0 | `Playlist control ▸` | `false` |

**③ Screen fullscreen (real mouse events — `requestFullscreen` needs a user gesture)**:

> **Superseded by §25**: as of §25 the fullscreen element is `.stage` (the picture); the
> header and the footer are off screen.

| step | `document.fullscreenElement` | viewport (innerWidth × innerHeight) | header | footer | button title |
| --- | --- | --- | --- | --- | --- |
| before the click | null | 1200 × 900 | visible | visible | `Maximize` |
| real mouse click on the maximize button | `.room` (`fullscreenIsRoom: true`) | **2560 × 1440** | visible | visible | `Restore` |
| click the same button again (synthetic click) | null | 1200 × 900 | visible | visible | `Maximize` |
| press Esc while fullscreen | null | 1200 × 900 | visible | visible | `Maximize` |

- 2560 × 1440 is this machine's screen resolution
  (`[System.Windows.Forms.Screen]::AllScreens`: a single 2560 × 1440 primary display,
  working area 2560 × 1410), i.e. it **fills the whole screen**;
- **one gotcha**: in dev mode Electron opens DevTools automatically and docks it to the
  right, taking about 357 px, so the fullscreen viewport measures 2203 × 1440 instead of
  2560 × 1440. Only after closing the DevTools panel does it measure full screen.
  Close DevTools before measuring the fullscreen width, otherwise "it does not fill the
  screen" is a false conclusion.

**④ Stopping the broadcast from fullscreen while live** (`pl-fs-broadcast.js`, real mouse
events throughout):

- after going live, entering fullscreen keeps the source group hidden
  (`srcButtonCount: 0`, `selectPresent: false`), and the footer action button
  `End and return` is visible and clickable;
- clicking "End and return" with a real mouse click **inside fullscreen** → the
  broadcast stops, fullscreen is **exited** (`fullscreenElement: null`) and the app
  returns to the home screen (`inRoom: false`).

### 24.3 Scope of the evidence (what was measured, what was not)

**Measured**: playlist list collapsed by default + manual open/close; the source group and
the camera dropdown hidden while live (camera source and playlist source); the action
button stays flush right; fullscreen enter/exit (second click on the button, and Esc);
fullscreen viewport = screen resolution with header and footer still on screen; stopping
the broadcast and returning home from inside fullscreen; i18n tables aligned key by key
(`node .smoke/i18n-check.js` → `ALIGNED`, 190/190 — **no new keys** this round);
`npx eslint` reports 0 errors on the changed files; `npm run build` succeeds.

**Not measured**:

- **no human visual review** (how fullscreen actually looks, how the footer spreads at
  2560 px wide) — the criterion here is content-level measurement; screenshots were added
  when wrapping up (`.smoke/plswitch/shot24/`: `shot-foot-idle.png` idle footer,
  `shot-foot-broadcast.png` live footer, `shot-fullscreen.png` full screen), but nothing
  was **inspected visually** — the user has to eyeball them;
- fullscreen uses the **DOM Fullscreen API** (not Electron's window-level `maximize`):
  on Windows that is a system-level true fullscreen (the taskbar and other apps are
  covered) but not "maximized window" and not side-by-side windows; multiple monitors /
  hot-plugging a second screen were not tested;
- the Chinese UI fullscreen path was not re-run (the UI was English during measurement):
  the labels reuse the existing i18n keys `bv.maximize` = 最大化 / `bv.restore` = 还原,
  neither of which changed this round;
- the **fallback path (page-internal maximization) was not exercised**: in Electron
  `requestFullscreen` is always available, so the fallback branch is only reached in
  environments without the Fullscreen API. Only the "page-internal maximized → click
  restores" branch was added this round;
- dragging the picture or resizing the window while fullscreen was not tested;
- the installer was not rebuilt (the 0.3.6 package in `dist_electron_v036` still predates
  this round and the previous ones).

## 25. True fullscreen: only the picture fills the screen, header/footer hidden, black background

User request (verbatim, 2026-12-30, right after §24):

> 屏幕最大化时 上面"room..."这一行隐藏掉, 下面"end..." 这一样也隐藏掉, 背景默认黑色,
> 实现真全屏

§24 put the whole `.room` segment into fullscreen (header and footer stayed on screen)
— that was **not enough**. The user wants the **picture alone on the whole screen**: the
"room…" row (room code / back / peers) and the "End and return" row must not be on screen,
and everything around the picture must be black.

### 25.1 Implementation

- **The fullscreen target changed from `.room` to `.stage`** (the picture stage). In
  `App.vue`'s `toggleMax()`:
  ```js
  const room = this.$refs.roomEl
  const el = room && room.querySelector ? room.querySelector('.stage') : null
  ```
  then `requestFullscreen()` on `.stage`. `.room-head` (the room-code row) and
  `.room-foot` (the "End and return" row) live in `.room`, **not** in `.stage`, so they are
  automatically off screen in fullscreen; the top bar (brand / window buttons) likewise.
- **Black background**: in `styles.css`, the `.room:fullscreen` rule added in §24 is
  replaced by
  ```css
  .stage:fullscreen { background: #000; width: 100%; height: 100%; }
  .stage:fullscreen video { background: #000; }
  ```
  The video is `object-fit: contain`, so mismatched aspect ratios leave letterbox bars;
  these rules make those bars **pure black** instead of the theme background.
- The maximize/restore button (bottom-left of the picture overlay, `.stage-bar`) **stays
  on screen** — it is one of the two ways out of fullscreen (the other is Esc).
- The rest of §24 (playlist list collapsed by default, source group hidden while live) is
  unaffected.

### 25.2 The trade-off (stated explicitly)

In fullscreen the **"End and return" button is not visible**: the host cannot click to stop
the broadcast or to go back to the home screen while fullscreen. There are exactly two ways
out: press **Esc**, or click the **restore button** in the picture overlay. That is the
effect the user explicitly asked for (hide those whole rows), not a bug — but it is worth
knowing.

### 25.3 Measurement (content-level, no screenshots)

Source instance + CDP 9441, script `.smoke/plswitch/pl-fs-stage.js` (the `broadcast`
argument = start the camera source first, then go fullscreen).

**After entering fullscreen**:

| item | measured |
| --- | --- |
| `document.fullscreenElement` | `stage` (`fullscreenIsStage: true`) |
| viewport innerWidth × innerHeight | **2560 × 1440** (= the screen resolution) |
| `.stage` rect | x=0, y=0, **2560 × 1440** (fills the screen) |
| `.stage` computed background | `rgb(0, 0, 0)` (pure black) |
| `.stage video` computed background | `rgb(0, 0, 0)` (letterbox also pure black) |
| is `.room-head` inside the fullscreen element? | false |
| is `.room-foot` inside the fullscreen element? | false |
| is `.topbar` inside the fullscreen element? | false |
| maximize button title | `Maximize` → `Restore` |

**Esc**: the fullscreen element goes back to null, the viewport back to 1200 × 900, the
`.stage` rect back to 18,122 / 1164×682, the background back to `rgb(13, 15, 18)` (the
theme background).

**Row-band sampling of the fullscreen screenshot**
(`.smoke/plswitch/fs-stage-bc-fullscreen.png`, 2560 × 1440, camera live):

| row band | mean colour | meaning |
| --- | --- | --- |
| 0–25 | (6, 7, 8) | top black bar + the picture overlay toolbar |
| 30–60 | (0, 0, 0) | **pure black** top bar |
| 700–740 | (63, 41, 29) | camera picture |
| 1340–1380 | (93, 72, 56) | camera picture |
| 1400–1439 | (2, 2, 2) | **pure black** bottom bar |

The camera is 600×300 (2:1) while the screen is 16:9, so `object-fit: contain` leaves
about 80 px of black bar top and bottom — the row-band sampling matches that geometry, and
**no row of UI chrome appears** (header / footer / top bar are all absent from the shot).

**Addendum 1: clicking the "restore" button inside fullscreen exits it**
(`.smoke/plswitch/pl-fs-restore.js`): once fullscreen, the restore button sits at
(28, 1412) (bottom-left of the picture); a real mouse click on it → `fullscreenElement:
null`, viewport back to 1200×900. So there are **two** ways out of fullscreen: Esc and
the restore button in the picture overlay.

**Addendum 2: the viewer side (watch view) behaves the same**
(`.smoke/plswitch/start-watch.ps1` starts an instance on 9442 that joins PLSW1): the
fullscreen element is `stage` there too, the header / footer / top bar are not inside it,
the background is `rgb(0, 0, 0)`, and Esc exits normally. (That instance's viewport
measures 2203×1440 because its own DevTools panel is docked on the right — the same
gotcha as in §24.2.)

### 25.4 Scope of the evidence (what was measured, what was not)

**Measured**: the fullscreen element is `.stage`; both the viewport and `.stage` are
2560×1440 filling the screen; the background and the video letterbox are pure black; the
header / footer / top bar are not inside the fullscreen element (corroborated by the
row-band sampling); Esc exits; clicking the restore button inside fullscreen also exits;
the viewer side behaves the same; the maximize button icon flips.

**Not measured**:

- **no human visual review** (how fullscreen actually looks, whether `object-fit: cover`
  should be used to fill without black bars) — the screenshot
  `.smoke/plswitch/fs-stage-bc-fullscreen.png` is handed to the user for eyeballing and
  was **not inspected visually**;
- stopping the broadcast from fullscreen was not tested and cannot be: the stop button is
  off screen in fullscreen (§25.2), you have to leave fullscreen first;
- dragging the picture, resizing the window, or clicking the picture overlay toolbar
  (mute / restore) while fullscreen was not tested;
- the Chinese UI fullscreen labels were not re-run (they reuse the existing keys
  `bv.maximize` / `bv.restore`);
- multiple monitors / hot-plugging a second screen were not tested;
- the installer was not rebuilt (the 0.3.6 package in `dist_electron_v036` still predates
  this round and the previous ones).
## 26. True fullscreen keeps only the lower-left Restore button; every other stage overlay is hidden (white-edge fix in the light theme)

### 26.1 Requirement

§25 made fullscreen "fullscreen the picture only", but the overlays floating on the
picture were still there: the mute button, the bitrate / peers chips, the top-left
"current source" chip, the top-right channel-id chip, the peer panel and the
playlist panel.

The rule for this section: **in fullscreen, keep only one Restore button in the
lower-left corner of the picture; hide every other overlay on the picture**.

Along with it, a bug the user reported is fixed: **a white edge appears after
maximizing in the light theme**.

### 26.2 Implementation (why CSS `:fullscreen`)

The fullscreen element is `.stage` (conclusion of §25), and all of these overlays
are **children of `.stage`**, so a single `.stage:fullscreen …` rule covers them.
The publisher side and the viewer side share the same rule, and **not a single
line of component logic changed**.

Two prerequisites had to be solid first:

1. **The mute button needs a stable class name.** It only had `.stage-btn` plus a
   conditional class `is-off` (which is present only while muted), so it could not
   be addressed reliably. `.stage-btn-mute` was added; the maximize / restore
   button got `.stage-btn-max` (in fullscreen it is the only way out, so it has to
   be addressable precisely).
2. **`:fullscreen` matches the fullscreen element itself**, i.e. `.stage`. Hiding
   descendants therefore has to be written as "`.stage:fullscreen` + a descendant
   selector"; `:fullscreen .stage-bar-right` would never match.

What is hidden and what is kept:

| Overlay | Handling in fullscreen |
| --- | --- |
| `.stage-btn-mute` mute button (viewer side only) | hidden |
| `.stage-bar-right` bitrate / peers / silent-alert chips | hidden |
| `.stage-tl` top-left "current source" chip | hidden |
| `.stage-tr` top-right channel-id chip | hidden |
| `.stage-peer-panel` peer panel | hidden |
| `.pl-panel` / `.pl-panel-live` playlist panels | hidden |
| the gradient background of `.stage-bar` (a black band across the bottom) | removed |
| `.stage-btn-max` restore button (lower-left of the picture) | **kept** — the only exit in fullscreen |
| `.stage-empty` empty-state hint ("no picture yet") | **kept** |

Why `.stage-empty` is kept: it is a content hint rather than interface chrome,
and during normal viewing it does not exist at all (`showEmpty` is true only
while there is no stream). Keeping it avoids a black screen that looks like a
frozen application.

### 26.3 Cause and fix of the white edge in the light theme

**Cause**: `.stage` normally carries `border: 1px solid var(--border)` and
`border-radius: var(--radius-lg)`. The border colour follows the theme — in the
light theme `--border` is `#e7e7e3` (almost white). In fullscreen `.stage` fills
the whole screen, so that 1px light outline is drawn right at the four edges of
the display: that is the "white edge" the user saw. The rounded corners cut the
four corners away, and what shows through there is Chromium's `::backdrop`.

**Fix**: in fullscreen, drop `border` and `border-radius`, and pin `::backdrop`
to black as well (in the light theme the `body` background is `rgb(251,251,250)`,
so a visible backdrop is a white ring).

**Evidence** (`.smoke/plswitch/pl-fs-edge.js`, decoding the PNG and reading the
real pixels):

| Sample point | Before the fix (light theme) | After the fix |
| --- | --- | --- |
| top edge (1280, 0) | **(231, 231, 227)** ← light outline | (0, 0, 0) |
| left edge (0, 720) | **(231, 231, 227)** ← light outline | (0, 0, 0) |
| bottom-right corner (2559, 1439) | (0, 0, 0) | (0, 0, 0) |
| computed `border` of `.stage` | `1px solid rgb(231, 231, 227)` | `0px none` |
| computed `radius` of `.stage` | `14px` | `0px` |

After the fix, **all 19 edge sample points** (four corners + four edges +
centre) of the 2560×1440 fullscreen are `(0, 0, 0)`, and the list of non-black
sample points is empty. The dark theme shows no regression either.

### 26.4 Content-level measurements (publisher + viewer × dark / light)

Script: `.smoke/plswitch/pl-fs-clean.js` (enter fullscreen → assert the computed
style and visible rectangle of every overlay → take a fullscreen screenshot →
real mouse click on the Restore button → assert that fullscreen was left).

**Publisher side (9441, broadcasting, peer panel expanded)**:

| Item | Before fullscreen | After fullscreen |
| --- | --- | --- |
| `document.fullscreenElement` | null | `stage` |
| viewport | 1200 × 900 | **2560 × 1440** |
| `.stage` background / gradient under `.stage-bar` | `rgb(13,15,18)` / gradient present | `rgb(0,0,0)` / **none** |
| `.stage-bar-right` chip group | `display: flex`, visible rectangle | **`display: none`**, rectangle 0×0 |
| `.stage-tl` top-left chip | `display: flex`, visible rectangle | **`display: none`**, rectangle 0×0 |
| `.stage-tr` top-right chip | `display: flex`, visible rectangle | **`display: none`**, rectangle 0×0 |
| `.stage-peer-panel` | `display: block`, 400×105 | **`display: none`**, rectangle 0×0 |
| restore button | title `Maximize`, (31,761) | title `Restore`, **(12,1398)** lower-left, `display: flex`, visible rectangle |

**Viewer side (9442, peer panel expanded)**: additionally covers the mute button
that only exists on the viewer side — before fullscreen `.stage-btn-mute` is
`display: flex` at (31,761), in fullscreen it is **`display: none`**, rectangle
0×0.

**Restore button click leaves fullscreen**: a real mouse click at (27, 1413)
inside fullscreen → `fullscreenElement: null`, the viewport returns to
1200×900, the overlays come back (chip group `flex`, peer panel `block`).

**Light theme re-run**: one pass each on the publisher and the viewer side —
all overlays again `display: none`, the restore button again lands in the
lower-left corner at (12,1398) and clicking it leaves fullscreen; the edge
pixels are all black.

**Full enumeration of the visible elements in fullscreen**
(`.smoke/plswitch/pl-fs-only.js`): instead of checking named selectors one by
one, every descendant of the fullscreen element is enumerated and filtered by
"computed style is visible and the rectangle is not empty":

| Side | Visible elements in fullscreen |
| --- | --- |
| viewer (9442) | `video` (2560×1440), `.stage-bar` (its only visible child is the restore button), the restore button (12,1398) 30×30 and its icon |
| publisher (9441) | the same, plus `.stage-empty` ("Camera is off") with its icon and text — the empty state, which only exists while there is no stream |

So the *only* interface element left on the picture is the Restore button; the
remaining visible nodes are the video itself and, when there is no stream, the
empty-state content.

The playlist panels are inside `.stage` in the template (`.pl-panel` and
`.pl-panel-live` are siblings of `.stage-peer-panel`), so the
`.stage:fullscreen .pl-panel, .stage:fullscreen .pl-panel-live` rule does apply
to them.

### 26.5 Boundaries of the claim (what was measured, what was not)

**Measured**: in fullscreen every named overlay has computed `display: none` and
no visible rectangle (publisher + viewer, dark + light); the enumeration of all
visible descendants of the fullscreen element leaves only the Restore button as
interface chrome; the Restore button sits in the lower-left corner in fullscreen,
is visible, is clickable, and clicking it leaves fullscreen; `border` / `radius`
of `.stage` are zeroed in fullscreen; the edge pixels of the light theme changed
from `(231,231,227)` to `(0,0,0)`; the dark theme shows no regression.

**Not measured**:

- **No manual visual review** (how the picture looks in fullscreen, how the
  Restore button looks) — the screenshots
  `.smoke/plswitch/fs-clean-light-fullscreen.png` etc. are handed to the user for
  eyeball verification, **they were not reviewed one by one**;
- with the mute button hidden in fullscreen, how to mute was not verified (clicking
  the picture itself toggles mute, that path was not specifically tested);
- with the peer panel hidden in fullscreen, how to inspect the peer list again was
  not verified;
- the hiding of the playlist panels (`.pl-panel` / `.pl-panel-live`) in fullscreen
  is guaranteed at the CSS-rule level, but it was **not measured separately in a
  "playlist source + panel expanded" state** (the instances measured in this
  round use the camera source);
- multi-monitor / hot-plug of a second display was not tested;
- no installer was rebuilt (`dist_electron_v036` still holds a 0.3.6 package that
  predates this round and the earlier rounds).
