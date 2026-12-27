# DHT bootstrap nodes

Public bootstrap by default, self-hosted nodes as an option, the LAN fast path and the join-stage timing instrumentation.

> Docs index: [docs/README.md](README.md) · 中文: [docs/README.zh-CN.md](README.zh-CN.md)

### DHT bootstrap nodes: public by default, self-hosted nodes are optional

**By default hyperdht's built-in public bootstrap nodes are used** (`node1/2/3.hyperdht.org:49737`, i.e. `88.99.3.86` / `142.93.90.113` / `138.68.147.8`). When `HECATE_DHT_BOOTSTRAP` is unset, `P2PHub` passes no `bootstrap` option to hyperdht, so hyperdht uses this built-in set itself, and the startup log prints `p2p dht ready bootstrap=public(hyperdht built-in: …)`.

Note: hyperdht's built-in list uses the `IP@host:port` form. dht-rpc (`node_modules/dht-rpc/index.js`) pings the suggested IP first and only falls back to resolving the hostname when that ping fails, so the public nodes keep working even if DNS for the hostnames is unavailable. The hostnames `bootstrap.hyperdht.io` / `bootstrap.hyperdht.co` do not exist at all (authoritative NXDOMAIN, confirmed via DoH) — the real hostnames are the `node1/2/3.hyperdht.org` ones above.

If you want to run a self-hosted bootstrap node inside your LAN (`scripts/dht-node.js`), set `HECATE_DHT_BOOTSTRAP=192.168.3.52:49737` explicitly (comma-separated for several).

#### The UI shows which bootstrap nodes are in use

The top row of the app window prints the current bootstrap state. The row is localized (Chinese / English — the English version reads `Bootstrap (Public): … · Connected to a bootstrap node · Routing table: 8 node(s): …`). Chinese shown below:

```
Bootstrap（公网）：88.99.3.86:49737，142.93.90.113:49737，138.68.147.8:49737 · 对外地址 111.197.252.228:14023 · 已连上引导节点 · 路由表 8 节点：…
```

- `Bootstrap（公网）` / `Bootstrap（自建）` — **公网 (public)** means `HECATE_DHT_BOOTSTRAP` is unset and hyperdht's built-in nodes are used; **自建 (self-hosted)** means the variable is set and those addresses are used instead. The public IPs are read from `hyperdht/lib/constants` at runtime, not hard-coded in the app.
- The address list is the **configured** bootstrap nodes. A self-hosted entry given as a hostname is resolved to an IP in the main process (`dns.lookup`); if resolution fails the raw string is shown instead of a blank.
- `对外地址 <ip>:<port>` (external address) — the address the DHT publishes for this node. Inside a LAN that is the machine's own IP; in public-DHT mode it is the NAT-mapped public endpoint discovered by `nat-update` (e.g. `111.197.252.228:14023`), so it is **not** necessarily the machine's LAN IP. `已连上引导节点` (connected to bootstrap) only appears once the DHT has actually bootstrapped.
- `路由表 N 节点` (routing table N nodes) — the nodes the DHT is currently connected to (`dht.toArray()`), which is **not** the bootstrap set. The *criterion* for "connected" is a different, stricter source: the routing table `dht.table.toArray()` (see below).
- The DHT is now created **at app startup** (no longer lazily on joining a room), so the row shows the real state even before a room is joined. The top-bar pill has **four states**: `Not started` (neutral grey) / `Bootstrapping…` (amber) / `Connected` (green) / `Failed` (red). The rule lives in `_dhtState()` in `src/main/p2p-hub.js`: **the routing table is non-empty** (`dht.table.toArray()`) → `Connected`; the DHT exists but the routing table is still empty → `Bootstrapping…`; still empty after `HECATE_DHT_BOOTSTRAP_TIMEOUT_MS` (default 20000 ms) → `Failed` (the row tells you to check the network / firewall UDP 49737); a hard error while creating the DHT → `Failed` with the raw error text. `DHT not started` only appears when P2P is disabled (`HECATE_P2P=0`).
- **Do not use `dht.bootstrapped` as the "connected" signal**: dht-rpc (`node_modules/dht-rpc/index.js:404-414`) sets `bootstrapped = true` and emits `ready` as soon as the *first bootstrap query finishes* — even when not a single node was reached. Measured: with an unreachable bootstrap node it flipped to `true` after ~7 s while the routing table stayed at 0 nodes. **A non-empty routing table** is the evidence that a bootstrap node was really contacted.

The row refreshes every 3 s via the `p2p:bootstrapInfo` IPC call (`P2PHub.bootstrapInfo()` in `src/main/p2p-hub.js`).

#### Two Windows machines on the same LAN: run the bootstrap node in the LAN

A first join across the internet costs **minutes**: the public-DHT lookup is a multi-hop path. (The earlier minutes-level two-machine observation was later traced to the remote instance being **killed together with its SSH session** — a strong inference, not yet confirmed via the remote Windows Application event log — so it was not a clean measurement of the public-DHT path.) Pointing **both** machines at a bootstrap node inside the LAN removes that multi-hop path.

```powershell
# on the machine that hosts the bootstrap node (needs Node.js + this repo)
pwsh -File scripts\start-lan-bootstrap.ps1
# -> bootstrap node up: 192.168.3.52:49737
```

**Only one machine has to host the bootstrap node**, and **both** machines must point `HECATE_DHT_BOOTSTRAP` at that *same* address — two separate bootstrap nodes are two separate DHT islands and will never find each other. The second machine only needs the packaged app (no Node.js, no repo). The script also needs `scripts\dht-node.js` and the repo's `node_modules` next to it; copying only the `.ps1` prints an explicit message instead of failing with "UDP not listening".

Firewall — elevated PowerShell, on the bootstrap host:

```powershell
New-NetFirewallRule -DisplayName 'hecate DHT bootstrap UDP 49737' -Direction Inbound -Protocol UDP -LocalPort 49737 -Action Allow -Profile Private
```

and on **both** machines (peer-to-peer connections use random high UDP ports, so the app itself needs inbound UDP):

```powershell
New-NetFirewallRule -DisplayName 'hecate-app inbound UDP' -Direction Inbound -Protocol UDP -Program "$env:LOCALAPPDATA\Programs\hecate-app\hecate-app.exe" -Action Allow -Profile Private
```

Start the app on both machines. **When a machine is reached over SSH, start it with `scripts\start-detached.ps1`** — a GUI app launched as a child of the SSH session is **killed when that session ends**. Measured: the remote log stopped 1.5–2.2 s after startup and the process was gone afterwards, which looked exactly like "the other machine never connects" (the local side then connected to the DHT relay node instead of to a peer).

```powershell
# machine hosting the bootstrap node (repo checkout)
pwsh -File scripts\start-detached.ps1 -Room <room> -Bootstrap 192.168.3.52:49737 `
  -DhtPort 49738 -LogFile C:\hecate-logs\pub.log -Mode pub

# second machine (packaged app is enough; copy the .ps1 next to win-unpacked\)
scp scripts\start-detached.ps1 winlap:C:/Users/admin/Desktop/
ssh winlap "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\admin\Desktop\start-detached.ps1 -Room <room> -Bootstrap 192.168.3.52:49737 -DhtPort 49739 -LogFile D:\hecate-logs\sub.log -Mode viewer"
```

`-Mode pub` opens the broadcast and auto-publishes, `-Mode viewer` only joins the room and receives. The script creates the process through WMI (`Win32_Process.Create`), so the app survives the SSH session — verify that from a **second** SSH session (`tasklist | findstr /I hecate`). `-InSession` is the opposite: a visible window, but the process dies with the SSH session. The script never kills a running instance unless you pass `-KillExisting` (or `-Stop` to only stop). Add `-Diag` to set `HECATE_P2P_DIAG=1`, which turns on the stage-timing instrumentation described below.

Starting the app by hand instead? Use cmd (double-clicking does not inherit the environment variables):

```cmd
set HECATE_DHT_BOOTSTRAP=192.168.3.52:49737
set HECATE_DHT_PORT=49738
set HECATE_LOG_FILE=C:\hecate-logs\pub.log
start "" "%LOCALAPPDATA%\Programs\hecate-app\hecate-app.exe"
```

Then measure the join time (the script subtracts timestamps **within one log file**, so a clock offset between the two machines cannot contaminate the result):

```powershell
pwsh -File scripts\compare-join-timing.ps1 -Pub C:\hecate-logs\pub.log -Sub C:\hecate-logs\sub.log `
  -PubLabel 'publisher (pub)' -SubLabel 'viewer (sub)'
```

It prints `room ready` → `peer connected` for each machine and classifies the **duration only**: **< 1 s** = sub-second, 1–5 s = acceptable, 5–15 s = slow (worth digging into), **> 15 s** = clearly slow. The classification deliberately does not name a cause — with a LAN bootstrap the join can still take ~10 s.

The labels are **neutral by default** ("machine A" / "machine B"): the script refuses to guess who is broadcasting, because both ends may publish and the only hint in the log (`p2p publish` lines) is inconclusive then. Pass `-PubLabel` / `-SubLabel` when the roles are known; the script warns when a label contradicts the log.

**Where does a slow join actually wait?** `compare-join-timing.ps1` only tells you *that* a join was slow, not *which stage* blocked. Start both sides with `HECATE_P2P_DIAG=1` (`scripts\start-detached.ps1 -Diag` sets it for you) and split the join into four stages:

| stage | instrumented events | what it measures |
|---|---|---|
| ① DHT query | `dht-announce` / `dht-lookupAndUnannounce` / `dht-findPeer` begin→end | how long the DHT lookups took |
| ② discovery | `peer-discovered` (taken from hyperswarm's `_handlePeer` — hyperswarm emits no `peer-add`) | the peer was found in the routing table |
| ③ connect | `dht-connect-begin` → `dht-connect-open` / `-error` / `-close` | socket open; `dht.connect` returns a duplex stream, not a Promise |
| ④ established | `peer-connected` | the only signal that counts as "connected" |

```powershell
# one log file per side; the script subtracts timestamps within that single file
pwsh -File scripts\join-stage-timing.ps1 -LogFile D:\hecate-logs\sub-g1.log -Label 'G1 remote (joiner)'
```

The instrumentation is **off by default** (`HECATE_P2P_DIAG=1` turns it on) and it only **observes** the existing flow — it never consumes the hyperswarm / dht-rpc streams. Attaching to a query's `data` event or calling `query.finished()` puts the stream into flowing mode and **breaks peer discovery** (measured: 46 s with zero peers found), so only the `end` event is observed.

Metric: the evidence report uses the log's `sinceStart` (room-start → peer-connected); the script's `[总]` line is room ready → peer connected. The two differ by the ~8–10 ms between `room-start` and `room ready`.

**Scope of the evidence:** the LAN bootstrap path is verified as a **same-machine 30-instance mesh** (9/9 assertions, `evidence/mesh30-lan-bootstrap-report.json`) and as a **two-machine run** (`evidence/cross-machine-join-report.json`). Both report files are archived outside the repository since 2026-12-25 — see [Verification results](verification.md#verification-evidence-files-archived-outside-the-repository). An earlier two-machine series (r3–r7, no instrumentation) showed the joining side on the **remote** machine consistently needing **~10.2 s** (10199 / 10181 / 10174 ms) while the joining side on the **local** machine needed **67–76 ms**. **That rule was withdrawn**: an instrumented 16-round retest (g1–g8, h1–h8) shows the slow side is **whichever side started first**, not a property of the machine — with the start order swapped (batch h) the slow side moves to the other machine.

With the staged timing in place, the 10-second class of wait lands in **stage ① DHT query** in **13 of the 16 rounds**: on the side that started first `findPeer` took **6035–6091 ms** and `announce` **3027–6090 ms**, while stage ③ socket open took only **26–48 ms** and stage ② discovery→connect **23–52 ms**. The side that started second joined in **78–977 ms** in all 16 rounds. In the remaining **3 rounds (g1, g6, h1)** stage ① was fast (findPeer 20–49 ms, announce 21–36 ms), yet the first-started side still reported the connection only after **6677–11235 ms** and produced no discovery/connect record of its own — that part of the wait sits on the **passive accept path, which the current instrumentation does not cover**. The **reason** for the long `findPeer` / `announce` is **not established** (not confirmed at the hyperdht / dht-rpc source level), and the historical ~10.2 s rounds were **not reproduced** under instrumentation (there the slow side was the *second* starter), so the equivalence is an inference only. These runs cover only a self-hosted LAN bootstrap — not the public DHT.

### Two necessary conditions for direct LAN connections

1. **`firewalled=false` must be set explicitly.** dht-rpc's IO defaults to `firewalled=true` (`node_modules/dht-rpc/lib/io.js`: `firewalled = true`, `this.firewalled = firewalled !== false`); then `dht.remoteAddress()` is always null, the peer assumes you are behind a firewall and switches to hole punching, and since a self-hosted topology has no relay available the result is `connection timed out`. This project fixes the default to `false` (direct LAN connections) in `src/main/p2p.js` / `p2p-hub.js`.
2. **Every node must use a non-conflicting UDP port** (`HECATE_DHT_PORT`). `remoteAddress()` requires `nat.port === io.serverSocket.address().port`; when the port is taken by another process the address cannot be learned.

When you really are behind NAT (across the public internet) the opposite applies: declare `HECATE_DHT_FIREWALLED=1`. The node then uses the public DHT for hole punching/relaying; `remoteAddress()` may still be null, but peers can still connect (see the measurements below).
