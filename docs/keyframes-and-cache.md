# Keyframes, clusters and the media cache

How long a late joiner waits for the first picture, what the "5 second" cache window really covers, and which part of that wait can actually be shortened. Every number below was either measured on recorded streams (ffprobe plus a direct EBML parse) or read out of the source; the method is in [Reproducing the measurements](#reproducing-the-measurements).

> Docs index: [docs/README.md](README.md) · 中文: [docs/README.zh-CN.md](README.zh-CN.md)

> **Where the sample files are:** the `evidence/*.webm` samples measured below were removed from the repository on 2026-12-25 (multi-megabyte binaries) and archived outside it. Their bytes are unchanged, so every number in this document still holds; see [Verification results](verification.md#verification-evidence-files-archived-outside-the-repository) for the local archive path and the git command that restores them from history.

## Summary

- **The cache is not on the path to the first picture.** A late joiner is served by the publisher's WebM framer (`src/main/p2p-hub.js:133-141`), not by the packet cache. The cache only answers `FILL` requests for fragments that got lost on the way.
- **The cache window is ~5 s, not 200 packets.** Fragments are 300 ms each, so 200 packets would be 60 s; the age limit always binds first. Effective depth: **16–17 fragments ≈ 160 KB** at the measured 31.8 KB/s.
- **A Cluster is not a keyframe.** Chromium opens a new Cluster every ~195–305 ms (fragment and keyframe boundaries), while keyframes sit 0.55 s … 3.37 s apart. Only 7 of the 76 Clusters in `evidence/cam-real-sub.webm` start on a keyframe.
- **The late-join tail currently starts on the last Cluster, not on a keyframe.** `src/main/webm.js:194` and `:231` read a block's *track-number* byte instead of its *flags* byte, so every Cluster is flagged as a keyframe Cluster. In 4 of the 7 measured streams the tail therefore does not begin on a keyframe (2 of them contain no video frame at all), and the viewer waits for the next one — up to **one GOP (0.6 s … 3.37 s)**.
- **The dominant wait is peer discovery, not decoding.** In 16 instrumented cross-machine rounds the side that started first waited **6.7–12.2 s** before `peer-connected`, and 13 of those 16 rounds put the wait in the DHT query stage (`findPeer` 6035–6091 ms); opening the socket took 26–48 ms.

Nothing in the source was changed for this document; the keyframe-flag finding in section 5 is a report, not a patch.

## What the stream consists of

```
renderer  MediaRecorder(rec.start(300))  --IPC-->  main  P2PHub/P2PRoom  --hyperswarm-->  peers
             one fragment every 300 ms                    one sequence number per fragment
```

- The publisher records with `MediaRecorder` and `recorder.start(300)` (`src/renderer/components/BroadcastVideo.vue:280-293`), so a fragment is one 300 ms slice of the stream. The main process assigns every fragment a room-global sequence number and pushes it downstream (`publishMedia`, `src/main/p2p.js:1882-1895`).
- Fragments are raw WebM bytes. Chromium opens a new **Cluster** at keyframes, and in the camera captures also at the ~300 ms fragment cadence (measured Cluster spacing 195–305 ms there; on the canvas capture the Cluster and keyframe boundaries coincide at 3.37 s). The Cluster rhythm is therefore not the keyframe rhythm — see [Clusters are not keyframes](#clusters-are-not-keyframes).
- The browser-side playback buffer is a different thing again: the viewer trims everything before `currentTime - 10` (`src/renderer/components/BroadcastVideo.vue:559-580`), i.e. ~10 s of MSE buffer. It has nothing to do with the 5 s P2P cache.

## Keyframes: the measured GOP

All samples are VP9 except the one marked VP8. "GOP" is the distance between consecutive keyframes.

| Sample | Where it comes from | Video packets | Keyframes | Avg GOP | Median GOP | Max GOP |
| --- | --- | --- | --- | --- | --- | --- |
| `evidence/pubdht-public-dht.webm` | app stream, cross-machine over public DHT | 2784 | 252 | 0.553 s | 0.598 s | 0.707 s |
| `evidence/seq-latejoin-fakecam.webm` | app stream, late join, fake camera | 442 | 40 | 0.555 s | 0.597 s | 0.660 s |
| `evidence/cam-real-sub.webm` | app stream, real camera over P2P | 673 | 7 | 3.365 s | 3.360 s | 3.376 s |
| `evidence/seq-latejoin-realcam.webm` | app stream, late join, real camera | 538 | 5 | 3.368 s | 3.376 s | 3.377 s |
| local capture, real camera | Electron `MediaRecorder`, camera + audio | 280 | 25 | 0.575 s | 0.597 s | 0.709 s |
| local capture, fake device | Electron `MediaRecorder`, camera + audio | 280 | 25 | 0.575 s | 0.599 s | 0.705 s |
| local capture, canvas only | Electron `MediaRecorder`, canvas 30 fps | 420 | 5 | 3.367 s | 3.370 s | 3.376 s |
| local capture, canvas only, VP8 | Electron `MediaRecorder`, `vp8,opus` | 420 | 5 | 3.370 s | 3.370 s | 3.374 s |
| local capture, canvas only, VP9 | Electron `MediaRecorder`, `vp9,opus` | 420 | 8 | 1.924 s | 2.136 s | 3.377 s |

What the numbers say:

- **The GOP is chosen by the browser's encoder, not by this app.** The same capture path produced 0.575 s locally and 3.365 s on the machine that produced `evidence/cam-real-sub.webm` — the encoder configuration (and the capture source) differ between Chromium builds.
- **The worst case is the binding one.** A viewer that joins on a non-keyframe frame cannot decode until the next keyframe, so its picture lags the live edge by up to one GOP: 0.6 s on the camera-with-audio captures, **3.37 s** on the real-camera evidence streams.
- **There is no "extra keyframe when the picture changes a lot".** A static canvas, a moving canvas and a noise canvas all produced the same 3.367–3.370 s GOP; the encoder does not react to content changes here.
- The canvas captures land on exactly **101 frames per GOP** (3.367 s at 30 fps).

## Clusters are not keyframes

Chromium writes two different block layouts, and a keyframe parser has to handle both:

| Layout | Where it was seen | How a keyframe is marked |
| --- | --- | --- |
| `SimpleBlock` (`0xA3`) | all app streams and the camera captures | the block's **flags** byte (`0x80` bit), located at `contentStart + trackVintLen + 2` |
| `BlockGroup` (`0xA0`) + `Block` (`0xA1`) | the canvas-only captures | **no `ReferenceBlock` (`0xFB`) child** — in all sampled blocks the flags byte was `0x00`, i.e. the keyframe flag is *not* set |

Because Clusters are opened far more often than keyframes — every ~195–305 ms in the camera captures versus one keyframe every 0.55–3.37 s — most Clusters start on a non-keyframe frame:

| Sample | Clusters | Clusters containing a keyframe | Clusters **starting** on a keyframe | Clusters with no video block | Mean Cluster spacing |
| --- | --- | --- | --- | --- | --- |
| `evidence/pubdht-public-dht.webm` | 717 | 252 | 252 | 58 | 194 ms |
| `evidence/seq-latejoin-fakecam.webm` | 114 | 40 | 40 | 24 | 194 ms |
| `evidence/cam-real-sub.webm` | 76 | 7 | 7 | 1 | 299 ms |
| `evidence/seq-latejoin-realcam.webm` | 59 | 5 | 5 | 0 | 305 ms |
| local capture, real camera | 71 | 25 | 25 | 19 | 197 ms |
| local capture, fake device | 71 | 25 | 25 | 0 | 197 ms |
| local capture, canvas only | 5 | 5 | 5 | 0 | 3.37 s |

(The canvas-only capture is the exception: with a 3.37 s GOP and a 3.37 s Cluster, Cluster and keyframe boundaries coincide.)

## What the late-join path actually sends

```
peer connects
  -> p2p-hub.js:149-163   room.on('peer') -> getBootstrap()
  -> p2p-hub.js:133-141   init segment + framer.lateJoinTail()
  -> webm.js:282-289      bytes from the last "keyframe" Cluster to the end of the buffer
  -> p2p.js:1346          sendBootstrap(conn, bytes, watermark)
```

The intent is "start at the most recent keyframe". The implementation does not do that:

- `src/main/webm.js:194` (SimpleBlock) and `:231` (Block inside a BlockGroup) test `this.buf[contentStart] & 0x80`. `contentStart` is the **first byte of the block payload**, which is the track-number VINT — `0x80 | track` for any track below 127. Its `0x80` bit is therefore always set, and **every Cluster that contains any block is flagged `keyframe: true`**. The flags byte actually lives two bytes further on (`contentStart + trackVintLen + 2`).
- Measured with the shipped `WebMFramer`: the number of Clusters it flags as keyframe Clusters equals the total Cluster count in **all seven** streams (717/717, 114/114, 76/76, 59/59, 71/71, 71/71, 5/5).
- Consequence: `lastKeyframeClusterStart()` (`webm.js:260-269`) returns the **last** Cluster, and `lateJoinTail()` therefore starts there. The tail is just that one Cluster — 0.98 KB to 4.25 KB across the measured streams, i.e. 0.03 to 0.4 of a 300 ms fragment — ending at the live edge, and it does not necessarily start on a keyframe:

| Sample | Tail chosen by the shipped code | First video frame of that tail | Tail that starts on a keyframe |
| --- | --- | --- | --- |
| `evidence/pubdht-public-dht.webm` | last Cluster | no video frame at all (audio-only Cluster) | 180 ms earlier, starts on a keyframe |
| `evidence/cam-real-sub.webm` | last Cluster | no video frame at all (audio-only Cluster) | 2.22 s earlier, starts on a keyframe |
| `evidence/seq-latejoin-realcam.webm` | last Cluster | **not** a keyframe | 2.34 s earlier, starts on a keyframe |
| local capture, fake device | last Cluster | **not** a keyframe | 60 ms earlier, starts on a keyframe |
| `evidence/seq-latejoin-fakecam.webm` | last Cluster | keyframe | same Cluster |
| local capture, real camera | last Cluster | keyframe | same Cluster |
| local capture, canvas only | last Cluster | keyframe | same Cluster |

So in 4 of the 7 measured streams the late joiner starts decoding from a non-keyframe frame — in 2 of them the tail contains no video frame at all — and has to wait for the next keyframe: **up to one GOP, i.e. 0.6 s on the camera-with-audio captures and up to 3.37 s on the real-camera evidence streams**. The `docs/protocol.md` wording ("starting from the most recent keyframe Cluster") therefore describes the intent, not the current behaviour.

Two related notes:

- `prune()` (`webm.js:238-253`) keeps the parser buffer from the last flagged Cluster onward. Because every Cluster is flagged, the framer keeps only the last Cluster in memory — well bounded, but it also means the framer has no older keyframe Cluster to fall back to.
- The tail is a *byte* range, so a late joiner also has to rebuild its `MediaSource` (`P2P_RESET`); that is existing behaviour and is not affected by any of the above.

## The cache: scope, window, purpose

| Property | Value | Source |
| --- | --- | --- |
| Storage | one cache **per room**, shared by the publisher and every peer in that room | `src/main/p2p.js:328`, `:332`, `:334` |
| Count window | 200 packets | `src/main/p2p.js:89` |
| Age window | 5000 ms | `src/main/p2p.js:91` |
| Filled by | published fragments, received fragments, received `FILL` fragments | `:1888`, `:1637`, `:1621` |
| Serves | `FILL` replies only (up to 16 packets per request) | `:1802-1813`, requester asks for 16 at `:1715` |

What the two windows mean in practice:

- **The count window never binds.** A fragment is 300 ms, so 200 packets would be 60 s of media; the 5 s age limit is always hit first. The effective cache depth is **~5 s ≈ 16–17 fragments**.
- **Size of that window.** `evidence/pubdht-public-dht.webm` carries 4,415,058 B in 426 fragments over 139 s (31.8 KB/s, ~10.4 KB per fragment), so 5 s of cache is **≈ 160 KB** (31.8 KB/s × 5 s). One cache per room, not per peer.
- **The age is measured from the first insertion.** `_cachePut` (`p2p.js:1355-1360`) returns early when the sequence number is already cached, so a re-delivered fragment does **not** refresh its timestamp.
- **Pruning only happens on insert.** `_pruneCache` (`:1905-1920`) is called from `_cachePut`, so a room that stops receiving keeps its last window of cache until the next fragment arrives.
- **The late-join path never reads the cache.** The bootstrap bytes come from the WebM framer (`p2p-hub.js:133-141`) and are pushed straight to the new connection (`p2p.js:1346`).

## Gaps, `FILL`, and the 4-second switch

```
fragment with seq > selfSeq + 1   -> _noteGap()   -> REQ upstream (debounced 300 ms)
gap still open after 4 s          -> _requestBootstrap() -> ask upstream for init + keyframe tail
```

- `_noteGap` (`p2p.js:1699-1716`) records the hole and asks the upstream for 16 fragments, debounced by `REQ_DEBOUNCE_MS = 300` (`:93`).
- If the hole is still open after `GAP_TIMEOUT_MS = 4000` (`:95`), the room gives up on `FILL` and asks for a bootstrap instead (`_requestBootstrap`, `:1746-1771`) — which only the publisher can produce.
- `_handleReq` (`:1774-1814`) answers from the cache first and asks the upstream for the remainder.

The 4 s switch and the 5 s cache window are a matched pair: the cache is only useful while the system is still willing to use `FILL`, i.e. for roughly the first 4–5 s of a hole. Enlarging `CACHE_MAX_AGE_MS` without touching `GAP_TIMEOUT_MS` therefore buys almost nothing — after 4 s the room switches to the bootstrap path regardless.

## Where the time to first picture actually goes

From `evidence/cross-machine-join-report.json` (16 instrumented cross-machine rounds, LAN, self-hosted bootstrap node):

- The side that started **first** waits **6677–12245 ms** before `peer-connected`; the side that started later waits **78–977 ms**.
- In **13 of 16** rounds the wait sits in stage ①, the DHT query: `findPeer` 6035–6091 ms and `announce` 3027–6090 ms. Stage ③ (opening the socket) is only 26–48 ms.
- In 3 rounds (g1/g6/h1) stage ① was fast but that side still lagged 6677–11235 ms; the report lists the waiting point as **not localized**.

So the wait is, in order: DHT discovery (seconds) → connection → bootstrap bytes → **wait for the next keyframe (up to one GOP)**. The cache appears nowhere in that chain.

## What would actually help

Ordered by measured leverage, highest first:

1. **Fix the keyframe-flag read** in `src/main/webm.js` (read the flags byte at `contentStart + trackVintLen + 2`, and treat a `BlockGroup` without `ReferenceBlock` as a keyframe). That makes the late-join tail start on a keyframe and removes the "wait for the next keyframe" component — up to 3.37 s on the real-camera streams. Not applied here.
2. **Shorten the GOP** if the encoder allows it: the content lag of a late joiner is bounded by one GOP, so halving the GOP halves the worst-case lag. It costs bitrate.
3. **Shorten peer discovery**: the DHT query is 3–6 s and dominates everything else. This is a discovery problem, not a media problem.
4. **Enlarging the cache does not make the picture appear sooner.** It only reduces jumps when fragments are lost, and it has to be changed together with `GAP_TIMEOUT_MS` to matter at all.

## Reproducing the measurements

Keyframe count and GOP, straight from ffprobe:

```powershell
ffprobe -v error -select_streams v:0 -show_entries packet=pts_time,flags -of csv=p=0 <file.webm>
# keep the lines whose flags column contains K; the gaps between their pts are the GOPs
```

Cluster structure and keyframe Clusters (needs a small EBML parser, see [Clusters are not keyframes](#clusters-are-not-keyframes) for the two block layouts):

```text
for each Segment child Cluster:
  read its Timecode (0xE7)
  for each SimpleBlock (0xA3): flags = payload[vintLen + 2]; keyframe if flags & 0x80
  for each BlockGroup (0xA0): keyframe if its Block has no ReferenceBlock (0xFB) child
```

The shipped framer can be exercised directly on a recorded stream:

```js
const { WebMFramer } = require('./src/main/webm.js')
const framer = new WebMFramer()
framer.push(require('fs').readFileSync(process.argv[2]))
console.log(framer.clusters.length, framer.lastKeyframeClusterStart(), framer.lateJoinTail().length)
```

Samples used above: the four `evidence/*.webm` files (raw streams received over P2P; archived outside the repository — see [Verification results](verification.md#verification-evidence-files-archived-outside-the-repository)) and locally recorded Electron `MediaRecorder` captures (canvas / fake device / real camera, VP8 and VP9).

## Known caveats

- The local captures come from this machine's Electron build; the `evidence/` streams come from the cross-machine runs. Different Chromium builds choose different GOPs, so treat the two groups separately rather than averaging them.
- The `evidence/` streams are the reassembled byte streams; the fragment boundaries in them are the received fragments, and the last fragment of a few files is truncated (the last keyframe count differs by one between ffprobe and the EBML parse).
- The keyframe-flag finding in section 5 was produced by running the shipped `WebMFramer` over recorded files. It says nothing about the behaviour of a live stream under packet loss, which was not measured here.
