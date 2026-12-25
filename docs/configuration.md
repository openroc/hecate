# Configuration and verification tooling

Main-process environment variables, the config file, the automation hooks and the GUI-less connectivity checks.

> Docs index: [docs/README.md](README.md) · 中文: [docs/README.zh-CN.md](README.zh-CN.md)

## Main process environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `HECATE_P2P` | 1 | `0` disables P2P and keeps only the WebSocket path |
| `HECATE_DHT_BOOTSTRAP` | empty = **public nodes** | Overrides the DHT bootstrap nodes, e.g. `192.168.3.52:49737`, comma-separated for several; unset means hyperdht's built-in public nodes |
| `HECATE_DHT_PORT` | 0 (auto) | Local DHT UDP port; every node in the same LAN must use a different one |
| `HECATE_DHT_FIREWALLED` | 0 | `1` declares that this machine is behind a firewall (use 0 for direct LAN connections; use 1 behind real NAT to go through hole punching/relaying) |
| `HECATE_DHT_HOST` | empty | NIC address the DHT binds to |
| `HECATE_P2P_FORWARD_WS` | 0 | `1` forwards P2P-received fragments into the WS room as well |
| `HECATE_WS_PORT` | 7777 | WebSocket service port (fallback path) |
| `HECATE_WS_HOST` | 0.0.0.0 | WebSocket listen address |
| `HECATE_WS_ADVERTISE_HOST` | 127.0.0.1 | Address handed to the renderer (change it when pulling a WS stream across machines) |
| `HECATE_AUTO_QUIT_MS` | empty | Diagnostics: auto-exit after N milliseconds |
| `HECATE_DUMP_DIR` | empty | Diagnostics: write every media fragment to this directory for offline WebM structure analysis |
| `HECATE_LOG_FILE` | empty | Also write logs to this file (when launching the GUI app remotely with `open`, stdout is not available and only the file can be inspected afterwards) |
| `HECATE_CONFIG` | empty | Path to a JSON config file; by default `hecate.config.json` in the app root is read |
| `LOG_LEVEL` | debug | log4js log level |

`HECATE_DHT_BOOTSTRAP`, `HECATE_DHT_PORT` and `HECATE_DHT_FIREWALLED` can also be changed from the **settings page** (so a GUI user no longer has to go through environment variables), but the priority differs: **launch environment variables > saved settings > `hecate.config.json` > default**. See [Settings](ui.md#settings).

### Config file (GUI launch scenarios)

On macOS, when the GUI app is launched through `open`/`launchctl`, environment variables exported in ssh do not reach the app (the launchd session does not inherit ssh's env), so a JSON config file in the same directory is supported: `<app dir>/hecate.config.json`, with keys identical to the environment variables above and string values:

```json
{
  "HECATE_DHT_BOOTSTRAP": "192.168.3.52:49737",
  "HECATE_DHT_PORT": "49739",
  "HECATE_JOIN_ROOM_ID": "cross-app6",
  "HECATE_LOG_FILE": "/Users/roc/Agents/hecate-app/sub6.log"
}
```

It is read at the top of `src/main/index.js` (it must happen before `require('./log')` so the log file is picked up), and already-set environment variables take precedence — the config file never overrides them.
Note: values saved in the **settings page do override** the same key in the config file (unless the value was explicitly given as a launch environment variable). The full priority is in [Settings](ui.md#settings).

### Automation hooks (scripted end-to-end runs)

| Variable | Description |
| --- | --- |
| `HECATE_ROOM_ID` | Start a broadcast room with this room id right away |
| `HECATE_JOIN_ROOM_ID` | Join this room right away (viewer side) |
| `HECATE_AUTO_BROADCAST` | `1` starts recording and broadcasting immediately |

Combined with Chromium's fake camera switches, this runs the pipeline unattended:

```powershell
$env:HECATE_DHT_BOOTSTRAP='192.168.3.52:49737'
$env:HECATE_DHT_PORT='49738'
$env:HECATE_ROOM_ID='demo'
$env:HECATE_AUTO_BROADCAST='1'
$env:HECATE_AUTO_QUIT_MS='30000'
node_modules\electron\dist\electron.exe . --use-fake-device-for-media-stream --use-fake-ui-for-media-stream
```

The viewer side uses the same set of variables with `HECATE_JOIN_ROOM_ID` and a different `HECATE_DHT_PORT` (the ports must not collide).

### Low-level connectivity verification (no GUI)

```powershell
# Start a DHT bootstrap node on one machine
node scripts\dht-node.js --host 192.168.3.52 --port 49737

# Subscriber
node scripts\p2p-test.js --role sub --room demo --bootstrap 192.168.3.52:49737 --dht-port 49739 --duration 30000 --out received.webm

# Publisher
node scripts\p2p-test.js --role pub --room demo --bootstrap 192.168.3.52:49737 --dht-port 49738 --dir dump --interval 300 --duration 30000
```

`p2p-test.js` prints DHT diagnostics (NAT address, remoteAddress, punch statistics) and validates the structure of the received bytes against the WebM format, plus a sha256 comparison.

**Omitting `--bootstrap` uses hyperdht's built-in public nodes**; behind real NAT add `--firewalled true`:

```powershell
# Public DHT subscriber (no --bootstrap)
node scripts\p2p-test.js --role sub --room demo --dht-port 49739 --firewalled true --duration 60000 --out received.webm
```
