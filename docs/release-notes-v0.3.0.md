# hecate v0.3.0 Release Notes

**Tag:** `v0.3.0`
**Commit:** `24079de` (`chore(release): 版本号升到 v0.3.0`)
**Date:** 2026-12-28
**Baseline:** the previous published tag was `v0.1.1`. `v0.2.0` was an intermediate, untagged
version bump; the delta described below is therefore `v0.1.1 → v0.3.0`.

---

## Highlights

### Local video playlist broadcast — a real product feature, not a module

A broadcaster can now go live by playing back a folder of local video files, **without opening the
camera at all**. The playlist path never calls `getUserMedia`, so no camera permission is
requested and no camera is occupied.

- A new source selector in the stage toolbar offers **Camera** and **Local playlist**.
- The playlist panel accepts a folder path, offers a native *Browse…* picker, and lists the
  enumerated video files.
- Files play in order inside the viewport and **loop back to the first file** when the last one
  ends.
- The source can only be chosen before going live: `MediaRecorder` binds to a fixed track set at
  start time, so switching mid-broadcast is not possible.
- Camera mode is unchanged (256 kb/s); playlist mode uses **1.5 Mbps**.

### Container-aware framing — MP4/fMP4 is now a first-class broadcast container

Previously the main process assumed WebM everywhere. The framer now detects the container from
the byte stream (EBML magic → WebM, `ftyp` → MP4) and no layer above it hard-codes WebM magic
numbers.

- New `src/main/mp4-framer.js` — an fMP4 framer: init segment = `ftyp + moov`, splitting on
  `moof`/`mdat`, keyframe detection via the `is_non_sync` bit in `trun`/`tfhd`.
- New `src/main/container-framer.js` — container auto-detection and dispatch, plus bootstrap
  validation per container.
- The WebSocket room, the P2P relay, and the publisher-side bootstrap all consume the new
  container-aware framer.
- Late-joining viewers are caught up with an init segment plus a tail that starts at the nearest
  keyframe. For MP4 the tail is the last keyframe fragment **plus every fragment after it** —
  sending only the keyframe fragment left a hole in the viewer's timeline.
- The broadcast MIME candidate table is now shared by both ends (leading with
  `video/mp4;codecs=avc1.42001f,mp4a.40.2`) so the broadcaster and the viewer negotiate the same
  type.

### Local file access without weakening the sandbox

A new main-process module enumerates the chosen folder and serves the files through a custom
`hecate-media://` scheme:

- The URL never contains a filesystem path — it carries an opaque id, so directory traversal,
  `..` sequences, and symlink/junction escapes are structurally impossible rather than
  blacklisted.
- `Range` requests are honoured with `206`, so a 2 GB+ clip can be seeked without being read
  into memory in one piece.
- `webSecurity` stays on; `file://` is not used because it would pollute the canvas and break
  `canvas.captureStream()` re-encoding.

---

## Fixes

- **P2P late-joining viewers received no picture at all.** The publisher-side bootstrap framer
  in `src/main/p2p-hub.js` was hard-coded to `WebMFramer`, so MP4 fragments never produced an init
  segment and `getBootstrap()` always returned `null`. Measured before the fix: the broadcaster
  logged `initReqRecv=27` with `initAnsPub=0` / `initAnsPubNoData=27`, while the viewer sat at
  `selfSeq = 0` having decoded nothing out of `framesIn=97`. The same experiment plays
  immediately after the switch to `ContainerFramer`.
- **`WebMFramer.keyframeTail()` was missing** and is now implemented.
- The media-source id table is no longer cleared when the folder changes — the previous rule
  invalidated the file that was currently playing as soon as the renderer enumerated another
  directory, which aborted the whole playlist.

---

## Verified on real hardware

Windows 10 19045 / GTX 1080, with the broadcaster and the viewer both running as real product
instances. "A picture was received" is judged by `requestVideoFrameCallback` frame count +
`getVideoPlaybackQuality()` + `buffered` continuity.

| Path | Scenario | Result |
|---|---|---|
| WebSocket (`HECATE_P2P=0`) | Viewer joins **late** | Init 1252 B (`ftyp+moov`) + 663 KB tail sent; viewer played **712 frames / 1280×720 / 3 dropped / buffered `[0, 27.06]` continuous / no `appendBuffer` errors** |
| WebSocket | Viewer joins **before** the broadcaster | Raw fragments delivered (`ftyp` and `moov` split across two appends); viewer played **876 frames / buffered `[0, 37.16]` continuous** |
| P2P (default) | Viewer joins **late** (second instance, separate `--user-data-dir`) | Broadcaster sent a 687 KB bootstrap (`p2p sent bootstrap … upto seq=25`); viewer played **644 frames / buffered `[0, 30.49]` continuous / status "Playing the live stream"** |

Regression and self-test suites that ship with this round:

- fMP4 framer self-test — real artifacts from Chrome 159 and Electron 45: 1252 B init segment,
  correct fragment splitting, keyframe verdict `KKK`, and **init + fragments recomposed
  byte-for-byte equal to the original file**.
- WebM regression — six real WebM artifacts compared against the previous implementation:
  `initSegment` / `lateJoinTail()` / `keyframeTail()` are **byte-for-byte identical**.

---

## Known limitations

- **Long-run playback is not yet validated.** The source clip used in testing is the real 2.15 GB
  file, but a full 30-minute continuous run was not performed.
- **MP4 chunk granularity is ≈2.2 s per chunk**; the resulting end-to-end latency has not been
  measured.
- **Audio/video sync across a file switch** and **autoplay after a file switch** are not yet
  checked on their own.
- **The broadcaster machine staying truly silent** (without joining `ac.destination`) and **scan
  performance on a folder with thousands of files** are still open.
- **macOS viewer-side reliability** is not settled: macOS writes Opus while the candidate table
  says AAC, so the broadcaster would have to announce the real mime over the signalling path;
  the demuxer also dropped fragments during testing.
- **The D3D12 hardware-encoding path** is disabled by Chrome on this Windows 10 build; it needs a
  Windows 11 24H2+ machine to exercise.
- **The P2P relay path (viewer ↔ viewer forwarding)** was not exercised — only the direct
  broadcaster → viewer connection was measured.
- A malformed or unsatisfiable `Range` header falls back to a plain `200` full-body response
  instead of `416 Range Not Satisfiable`; well-formed range requests are honoured with `206`.

---

## Installation

Windows installer built with electron-builder:

- `hecate-app-Setup-0.3.0.exe` — 133,774,095 bytes (127.5 MB)
- SHA-256: `9F7426AAE2D8609312571D3AF6055877268D1B98E4606A26FA469E995906294F`

The installer is **not code-signed** — Windows will show an unknown publisher warning.

---

## Documentation

- `docs/playlist-broadcast.md` / `docs/playlist-broadcast.zh-CN.md` — the full design and
  implementation record for the playlist broadcast, including the measurement tables, the
  container-framing rules, and the open items.
