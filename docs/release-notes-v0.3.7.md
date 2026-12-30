# hecate v0.3.7 Release Notes

**Version:** `0.3.7` (`package.json` / `package-lock.json`)
**Baseline:** `v0.3.6` (2026-12-30) — the delta described below is `v0.3.6 → v0.3.7`.
**Date:** 2026-12-30
**State:** the changes listed here are **committed** on `main` (see the commit list at
the end) and packaged as a Windows NSIS installer.

---

## Highlights

This release is a **UI-only** round: six successive polish passes (§21 – §26) on the
broadcast stage. No protocol, no engine and no playback behaviour changed, so an
older peer can still join a v0.3.7 broadcaster.

### §21 — Source switching moved into the bottom bar

The camera / playlist chooser used to sit in the lower-left of the picture toolbar.
It now lives in the **bottom bar, at the left end**, next to *Start broadcasting* —
the two things you do before going live are now side by side. The camera device
dropdown follows its camera button, so it is obvious which device it belongs to.

### §22 — One chip in the top-left corner: "what is on screen right now"

The camera name used to sit among the chips on the right of the picture toolbar,
while the playlist filename sat in the top-left corner. Two places to look for one
answer. They are now **merged into a single chip in the top-left corner**:

- camera source → the camera name actually in use (falls back to the default label);
- playlist source → the file currently playing, prefixed with a localized
  "now playing:".

The icon tells the two apart (`camera` vs `play`).

### §23 — Bottom bar rearranged

- The source buttons were **swapped**: *playlist* first, *camera* second.
- *Start broadcasting* / *End broadcasting* moved to the **right end** of the
  bottom bar and are now **mutually exclusive** — only one of them is rendered.

### §24 — Playlist panel defaults to collapsed; the maximize button really goes fullscreen

- The playlist control panel is **collapsed by default**; it no longer pops open by
  itself when you go live. Open it with the *Playlist control* button in the
  bottom bar.
- While broadcasting, the whole **source-switching group** in the bottom bar is
  hidden (you cannot change source mid-stream anyway).
- The maximize button on the picture now requests **real screen fullscreen**.

### §25 — True fullscreen: only the picture

Fullscreen applies to the **picture stage only** — the title bar and the bottom bar
are hidden, and the background around the picture is pure black.

### §26 — In fullscreen only the Restore button remains; light-theme white edge fixed

While in fullscreen, **everything that floats on the picture is hidden** — the mute
button, the bitrate / peers chips, the top-left "current source" chip, the top-right
channel-id chip, the peer panel and the playlist panels. The only thing left is the
**Restore button in the lower-left corner**, which is the single way out of
fullscreen.

*Known cost:* while in fullscreen you cannot stop the broadcast or go back home
from the app (press `Esc` or click the Restore button), and the mute button and the
peer panel are unreachable.

**White edge after maximizing in the light theme — fixed.** The stage normally
carries a 1 px border and rounded corners; in the light theme that border is
almost white (`#e7e7e3`), so in fullscreen it was drawn as a white outline around
the display. In fullscreen the border and the radius are now zeroed and the
`::backdrop` is pinned to black. Measured by decoding the screenshot pixels: the
edge samples went from `(231, 231, 227)` to `(0, 0, 0)`.

---

## Verification

All measurements below are **content-level** (computed styles, DOM assertions,
decoded PNG pixels) — the screenshots were handed to the user for eyeball
verification and were **not reviewed one by one**.

| Check | Result |
|---|---|
| `node .smoke/i18n-check.js` | `ALIGNED` (190 / 190 keys, order aligned) |
| `npx eslint src/renderer/App.vue src/renderer/components/BroadcastVideo.vue` | 0 errors |
| `npm run build` | OK (`index-BJsDsUvD.css` 21.79 kB, `index-BBq5sYCf.js` 166.57 kB) |
| Fullscreen overlay hiding | publisher + viewer, dark + light: every named overlay `display: none`, rectangle 0×0 |
| Fullscreen visible-element enumeration | only the Restore button remains as interface chrome (plus the video itself and, when there is no stream, the empty-state content) |
| Restore button | visible at (12, 1398), real mouse click leaves fullscreen |
| Light-theme edge pixels | 19 / 19 sample points `(0, 0, 0)`; no non-black sample |

Detailed per-pass documentation lives in `docs/playlist-broadcast.md` (§21 – §26)
and its Chinese counterpart `docs/playlist-broadcast.zh-CN.md`.

---

## Artifact

| Item | Value |
|---|---|
| Installer | `dist_electron_v037\hecate-app-Setup-0.3.7.exe` |
| Size | 133,782,473 bytes |
| SHA-256 | `C040EEBB2194719152C90E4527CD7606B3140435C42E238AD26BB36E5AEE7B2E` |
| Block map | `hecate-app-Setup-0.3.7.exe.blockmap` (140,518 bytes) |
| `latest.yml` | present (349 bytes) |
| Unpacked app | `dist_electron_v037\win-unpacked\hecate-app.exe`, `app.asar` 35,918,354 bytes |
| Code signing | **none** — the installer is unsigned (Windows shows "Unknown publisher") |

Build notes: the first packaging attempt failed with `Timeout awaiting 'request' for
600000ms` while electron-builder was downloading the Electron runtime from GitHub.
Re-running with `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR` pointed at
`https://npmmirror.com/mirrors/…` completed successfully.

Smoke check: the packaged `win-unpacked\hecate-app.exe` was launched, stayed alive
with a visible `hecate-app` window (4 processes, ~111 MB working set) and was then
stopped. The renderer inside the packaged app was **not** re-measured — the §21–§26
measurements above were taken on the source build.

---

## Release status

- Tagged as the **annotated tag `v0.3.7`** → commit `52f97a3` (tag object
  `2ff05faddd624e1c6c06d1065cb6957726a051d5`, pushed to `origin`).
- **No GitHub Release page**: the installer was not uploaded as a release asset.

## Not included in this release

- **macOS / Linux artifacts were not rebuilt** — only the Windows installer exists.
- **The installer is unsigned** (Windows shows "Unknown publisher").
- The 0.3.6 installer in `dist_electron_v036` is left untouched as the previous
  release; the new one is written to `dist_electron_v037`.
