# Troubleshooting and known limitations

Failure modes seen in practice and the things that are still unverified.

> Docs index: [docs/README.md](README.md) · 中文: [docs/README.zh-CN.md](README.zh-CN.md)

## Troubleshooting

- **The main process pops up "A JavaScript error occurred in the main process / EPIPE"**: when Electron's output is piped into something that terminates early (for example `... | Select-Object -First 1`), log4js' stdout appender gets an EPIPE on the socket and the uncaught exception makes Electron show a dialog. `src/main/log.js` explicitly swallows stdout `EPIPE` (all other errors still throw).
- **Electron crashes with SIGSEGV immediately on a remote machine**: most likely a native module crashing on that Electron version (macOS 11 + Electron 30 always crashes while loading `sodium-native`; Electron 36 is fine).
- **`p2p publish room=… 0 peer(s)`**: usually a DHT port conflict or a wrong `firewalled` declaration — see [Two necessary conditions for direct LAN connections](dht-bootstrap.md#two-necessary-conditions-for-direct-lan-connections).
- **The camera probe script hangs completely with no output**: accessing `session.defaultSession` before `app.whenReady()` throws, and Electron shows a modal error dialog that blocks the process (it looks like a hang). The permission callback must be registered inside `app.whenReady()`; see `scripts/cam-probe/probe.js`.

## Known limitations

- P2P depends on DHT bootstrap nodes; hyperdht's built-in public nodes are used by default, and a self-hosted node is the fallback when the public ones are unreachable (see [DHT bootstrap nodes](dht-bootstrap.md)).
- The public DHT path has been verified in practice, but only with **two machines behind the same router (the same public IP)**; connectivity between two **different NATs**, as well as the purely relayed (no hole punching) path, has not been verified.
- Only direct connections inside one LAN and "public DHT discovery + hole punching within one NAT" have been verified; a real large NAT across carriers still needs separate verification.
- The 30-peer mesh was verified **on a single machine only** (same IP / same NAT, self-hosted DHT bootstrap); a cross-machine / cross-NAT 30-viewer scenario is **unverified**, and so is decoding and playback at that scale.
- Live streaming uses the WebM/VP9 + MSE approach, which browsers (outside Electron) cannot consume directly; ordinary browser playback needs option C (mpegts.js/flv.js), which was evaluated in 2026-12.
- A viewer joining midway starts playback from "the most recent Cluster containing a keyframe", so in extreme cases it can lag the live edge by a few seconds.
- Only the Windows unpacked build (`--win --dir`) has been verified for packaging; the NSIS installer, code signing, and macOS/Linux packaging are unverified.
- The remote viewer side is currently pinned to Electron 36; Electron 30 crashes on macOS 11 while loading native modules.
- The end-to-end verification of the new UI (home / create / join / settings overlay) covered a **same-machine two-instance run** of the packaged build with Chromium's fake camera only; the cross-machine host (winlap) has not been updated with this build. The UI was checked through **DOM text and `getBoundingClientRect` geometry**, **not by pixel-level visual inspection** (no image input was available).
- The packaged build is **unsigned** (Windows shows "Unknown publisher") and still uses the default Electron icon. The NSIS installer is now produced as `hecate-app-Setup-0.1.0.exe` (see `dist_electron/`), but it has **not** been installed and re-verified end-to-end.
