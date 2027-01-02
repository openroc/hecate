# Documentation

The README covers what the app is and how to use it. Everything about the internals and the development work lives here.

| Document | 中文 | What it covers |
| --- | --- | --- |
| [UI implementation details](ui.md) | [中文](ui.zh-CN.md) | Frameless window, icon pipeline, settings resolution, i18n layer, light/dark theme, status state machine |
| [P2P live pipeline and relaying](protocol.md) | [中文](protocol.zh-CN.md) | Frame layout, relay tree, room authentication, WebM framer |
| [Local video playlist broadcast](playlist-broadcast.md) | [中文](playlist-broadcast.zh-CN.md) | Design for broadcasting a folder of local videos instead of a camera: custom file scheme, canvas + WebAudio capture, seamless playlist switching |
| [DHT bootstrap nodes](dht-bootstrap.md) | [中文](dht-bootstrap.zh-CN.md) | Public vs self-hosted bootstrap, LAN fast path, join-stage timing |
| [Keyframes, clusters and the media cache](keyframes-and-cache.md) | [中文](keyframes-and-cache.zh-CN.md) | Measured GOP, cluster vs keyframe, late-join tail, cache window and what shortens the wait |
| [Configuration and tooling](configuration.md) | [中文](configuration.zh-CN.md) | Environment variables, config file, automation hooks, GUI-less checks |
| [Verification results (2026-12-24)](verification.md) | [中文](verification.zh-CN.md) | Cross-machine runs, 30-peer mesh, dropout/recovery, candidate reserve, evidence hashes |
| [Troubleshooting and known limitations](troubleshooting.md) | [中文](troubleshooting.zh-CN.md) | Failure modes seen in practice and what is still unverified |
| [Release process](release-process.md) | [中文](release-process.zh-CN.md) | Release triggers, preflight checks, the create-release `403` trap, asset list, how to rehearse a release |
| [P2P mesh scale-experiment reports archive](stablility/README.md) | [中文](stablility/README.md) | All 13 reports of the P2P mesh scale-experiment series, archived; start with the consolidated report |

Back to the [English README](../README.md) · [中文 README](../README.zh-CN.md)
