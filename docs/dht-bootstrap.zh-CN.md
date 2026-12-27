# DHT 引导节点

默认走公网引导，自建节点作为可选项；局域网直连路径与加入过程分阶段计时插桩。

> 文档索引：[docs/README.zh-CN.md](README.zh-CN.md) · English: [docs/README.md](README.md)

### DHT 引导节点：默认走公网，自建节点是可选项

**默认使用 hyperdht 内置的公网引导节点**（`node1/2/3.hyperdht.org:49737`，
即 `88.99.3.86` / `142.93.90.113` / `138.68.147.8`）。不设置 `HECATE_DHT_BOOTSTRAP` 时，
`P2PHub` 不给 hyperdht 传 `bootstrap` 参数，由 hyperdht 自己用这组公网节点，
启动日志会打印 `p2p dht ready bootstrap=public(hyperdht built-in: …)`。

注意：hyperdht 内置列表用的是 `IP@域名:端口` 形式，dht-rpc（`node_modules/dht-rpc/index.js`）
先 ping 建议 IP，失败才回落去解析域名，所以域名解析不可用时公网节点依然能连上。
`bootstrap.hyperdht.io` / `bootstrap.hyperdht.co` 这两个域名根本不存在（权威 NXDOMAIN，用 DoH 查证过），
真实主机名就是上面那三个 `node1/2/3.hyperdht.org`。

局域网内想用自建引导节点（`scripts/dht-node.js`）时，再显式设置
`HECATE_DHT_BOOTSTRAP=192.168.3.52:49737`（逗号分隔多个）。

#### 界面顶部会显示当前用的引导节点

App 窗口最上面一行会打印当前 bootstrap 状态，例如：

```
Bootstrap（公网）：88.99.3.86:49737，142.93.90.113:49737，138.68.147.8:49737 · 对外地址 111.197.252.228:14023 · 已连上引导节点 · 路由表 8 节点：…
```

- `Bootstrap（公网）` / `Bootstrap（自建）`——**公网**表示没有设置 `HECATE_DHT_BOOTSTRAP`，
  用的是 hyperdht 内置的公网节点；**自建**表示设了该变量，用的是你指定的地址。
  公网 IP 是运行时从 `hyperdht/lib/constants` 读出来的，不是写死在应用里的。
- 后面的地址列表是**配置上**的引导节点。自建节点如果给的是主机名，主进程会做
  `dns.lookup` 解析成 IP；解析失败时显示原始字符串，不会显示空白。
- `对外地址 <ip>:<端口>`——DHT 对外公布的本节点地址。局域网里就是本机 IP；
  公网模式下是 `nat-update` 探测到的 NAT 映射地址（例如 `111.197.252.228:14023`），
  **不一定是本机的局域网 IP**。只有 DHT 真的引导成功之后才会出现 `已连上引导节点`。
- `路由表 N 节点`——DHT 当前已连上的节点（`dht.toArray()`），**不等于**引导节点列表。
  注意「是否算连上」的判据用的是另一个更严的来源：路由表 `dht.table.toArray()`（见下）。
- DHT **在应用启动时就建好**（不再等加入房间才懒创建），所以入房前这一行显示的就是真实状态。
  顶栏胶囊是**四态**：`未启动`（中性灰）/ `引导中…`（琥珀）/ `已连接`（绿）/ `引导失败`（红）。
  判定规则在 `src/main/p2p-hub.js` 的 `_dhtState()`：**路由表里有节点**（`dht.table.toArray()` 非空）
  → `已连接`；DHT 已建但路由表还是空的 → `引导中…`；超过 `HECATE_DHT_BOOTSTRAP_TIMEOUT_MS`
  （默认 20000ms）路由表仍然为空 → `引导失败`（提示检查网络 / 防火墙 UDP 49737）；
  建 DHT 直接报错 → `引导失败` 并显示错误原文。
  `DHT 未启动` 只在 P2P 被关闭（`HECATE_P2P=0`）时出现。
- **不能拿 `dht.bootstrapped` 当「连上了」的判据**：实测 dht-rpc（`node_modules/dht-rpc/index.js:404-414`）
  在首次引导查询**结束**后就把 `bootstrapped` 置 true 并发 `ready` 事件，哪怕一个节点都没联系上——
  引导节点不可达时它照样变 true（实测约 7 秒后变 true，但路由表始终是 0 个节点）。
  **路由表非空**才是「真的连上了引导节点」的证据。

这一行通过 `p2p:bootstrapInfo` IPC（`src/main/p2p-hub.js` 的 `P2PHub.bootstrapInfo()`）
每 3 秒刷新一次。

#### 同一局域网的两台 Windows 机器：在局域网里跑引导节点

跨网首次加入要**几分钟**：公网 DHT 的查找是多跳路径。
（此前那次「同一局域网两台机器也是分钟级」的观测，后来被**强证据推断**为：远端实例随 SSH 会话一起被杀
（尚未坐实，坐实需查远端 Windows 应用程序事件日志），因此并不是对公网 DHT 路径的干净测量。）
让**两台机器都指向局域网内的一个引导节点**，这条多跳路径就没了。

```powershell
# 在充当引导节点的机器上（需要 Node.js + 本仓库）
pwsh -File scripts\start-lan-bootstrap.ps1
# -> 引导节点已启动：192.168.3.52:49737
```

**引导节点只需要在一台机器上跑**，而且**两台机器必须把 `HECATE_DHT_BOOTSTRAP` 指向同一个地址**——
各跑各的会落进两个互不相通的 DHT 孤岛，反而永远发现不了对方。
另一台机器只要有打包好的应用就行（不需要 Node.js、不需要本仓库）。
另外脚本依赖同目录下的 `scripts\dht-node.js` 和仓库根的 `node_modules`；
只把 `.ps1` 单独拷过去会直接给出明确提示，而不是只报一句「UDP 未监听」。

防火墙——管理员 PowerShell，在**引导节点那台**执行一次：

```powershell
New-NetFirewallRule -DisplayName 'hecate DHT bootstrap UDP 49737' -Direction Inbound -Protocol UDP -LocalPort 49737 -Action Allow -Profile Private
```

**两台机器各执行一次**（peer 之间直连用随机高位 UDP 端口，应用本身必须放行入站 UDP）：

```powershell
New-NetFirewallRule -DisplayName 'hecate-app inbound UDP' -Direction Inbound -Protocol UDP -Program "$env:LOCALAPPDATA\Programs\hecate-app\hecate-app.exe" -Action Allow -Profile Private
```

两台机器都要把应用启动起来。**凡是 SSH 上去的机器，用 `scripts\start-detached.ps1` 启动**——
作为 SSH 会话子进程启动的 GUI 应用，会在**会话结束时被一起杀掉**。
实测：远端日志在启动后 1.5~2.2 秒就断了，之后进程也不见了，
现象上看起来完全像「对面机器连不上」（本机那侧于是连到了 DHT 中继节点，而不是真正的 peer）。

```powershell
# 充当引导节点那台机器（有仓库即可）
pwsh -File scripts\start-detached.ps1 -Room <room> -Bootstrap 192.168.3.52:49737 `
  -DhtPort 49738 -LogFile C:\hecate-logs\pub.log -Mode pub

# 第二台机器（只需要打包好的应用；把 .ps1 拷到 win-unpacked 旁边即可）
scp scripts\start-detached.ps1 winlap:C:/Users/admin/Desktop/
ssh winlap "powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\admin\Desktop\start-detached.ps1 -Room <room> -Bootstrap 192.168.3.52:49737 -DhtPort 49739 -LogFile D:\hecate-logs\sub.log -Mode viewer"
```

`-Mode pub` 开播并自动推流，`-Mode viewer` 只加入房间收流。脚本通过 WMI
（`Win32_Process.Create`）创建进程，所以应用能在 SSH 会话结束后继续存活——
**另开一条 SSH 会话**验证（`tasklist | findstr /I hecate`）。
`-InSession` 正好相反：窗口可见，但进程随 SSH 会话一起死。
除非显式传 `-KillExisting`（或只停止的 `-Stop`），脚本**不会杀任何已在跑的实例**。
加 `-Diag` 会设置 `HECATE_P2P_DIAG=1`，打开下文所说的分阶段计时插桩。

手动启动则仍然用 cmd（双击不会继承环境变量）：

```cmd
set HECATE_DHT_BOOTSTRAP=192.168.3.52:49737
set HECATE_DHT_PORT=49738
set HECATE_LOG_FILE=C:\hecate-logs\pub.log
start "" "%LOCALAPPDATA%\Programs\hecate-app\hecate-app.exe"
```

然后测加入耗时（脚本在**同一份日志内**做时间差，两台机器的时钟偏差不会污染结果）：

```powershell
pwsh -File scripts\compare-join-timing.ps1 -Pub C:\hecate-logs\pub.log -Sub C:\hecate-logs\sub.log `
  -PubLabel '主播机 (pub)' -SubLabel '观众机 (viewer)'
```

输出给出每台机器的 `room ready` → `peer connected`，并**只按耗时**判定：
**< 1 秒** = 亚秒级；1–5 秒 = 可接受；5–15 秒 = 偏慢（需要进一步定位）；**> 15 秒** = 明显偏慢。
判定文案刻意**不点原因**——即使走局域网引导，加入也可能要 ~10 秒。

标签**默认是中性**的（「机器 A」/「机器 B」）：脚本**拒绝猜**谁是主播，
因为两端都可能在推流，日志里唯一的线索（`p2p publish` 行）此时并不管用
（实测有一轮两端都在推流）。角色已知时用 `-PubLabel` / `-SubLabel` 指定；
标签与日志线索冲突时脚本会告警。

**慢加入到底慢在哪一段？** `compare-join-timing.ps1` 只告诉你「慢」，
不告诉你「哪一段卡住」。两端都用 `HECATE_P2P_DIAG=1` 启动
（`scripts\start-detached.ps1 -Diag` 会自动带上），把加入过程拆成四段：

| 阶段 | 插桩事件 | 测什么 |
|---|---|---|
| ① DHT 查询 | `dht-announce` / `dht-lookupAndUnannounce` / `dht-findPeer` 的 begin→end | DHT 查询耗时 |
| ② 发现 | `peer-discovered`（取自 hyperswarm 的 `_handlePeer`；hyperswarm 不发 `peer-add`） | 路由表里找到了对端 |
| ③ 建连 | `dht-connect-begin` → `dht-connect-open` / `-error` / `-close` | socket open（`dht.connect` 返回的是 duplex stream，不是 Promise） |
| ④ 连接建立 | `peer-connected` | 唯一算「连上了」的信号 |

```powershell
# 每台机器一份日志；脚本在**同一份日志内**做时间差
pwsh -File scripts\join-stage-timing.ps1 -LogFile D:\hecate-logs\sub-g1.log -Label 'G1 远端（加入方）'
```

插桩**默认关闭**（`HECATE_P2P_DIAG=1` 打开），而且只**旁路观察**、绝不消费
hyperswarm / dht-rpc 的数据流：挂到 query 的 `data` 事件、或调用 `query.finished()`，
会把流推进 flowing 模式、**直接破坏 peer 发现**（实测 46 s 一个 peer 都没发现），
所以只挂 `end`。

口径说明：证据报告里的 `peer-connected` 数值取日志的 `sinceStart`
（room-start → peer-connected）；脚本表格里的「[总]」是 room ready → peer connected，
两者相差约 8~10 ms（room-start 到 room ready 的间隔）。

**目前的证据口径**：局域网引导路径除了用**同机 30 实例**验证通过（9/9 断言，
见 `evidence/mesh30-lan-bootstrap-report.json`），也已用**两台机器**实测过
（见 `evidence/cross-machine-join-report.json`；这两个报告文件自 2026-12-25 起已归档到仓库外，
取法见[验证结论](verification.zh-CN.md#验证证据文件已归档到仓库外)）。早先那批无插桩的跨机轮次（r3~r7）
显示：**远端**机器作为加入方稳定需要 **~10.2 秒**（三轮 10199 / 10181 / 10174 ms），
而**本机**作为加入方只需 **67–76 ms**。**这条规律已被撤回**：带插桩的 16 轮复测
（g1~g8、h1~h8）显示，慢的那一端是**先启动的那一端**，与「在哪台机器」无关——
把启动顺序换过来（h 批次）后，慢的一端就跟着换到另一台机器。

分阶段计时显示，10 秒级等待在 **16 轮中的 13 轮**落在**阶段① DHT 查询**：
先启动的一端 `findPeer` 实测 **6035~6091 ms**、`announce` **3027~6090 ms**，
而阶段③ socket open 只有 **26~48 ms**，阶段②发现→建连 **23~52 ms**；
后启动的一端 16/16 轮都在 **78~977 ms** 内连上。
剩下 **3 轮（g1、g6、h1）阶段①很快**（findPeer 20~49 ms、announce 21~36 ms），
但先启动的那一端仍然到 **6677~11235 ms** 才报出连接、且自己没有任何发现/建连记录——
这段等待落在**被动侧的接入路径上，现有插桩没有事件覆盖**。
`findPeer` / `announce` **为什么**这么久**尚未坐实**（hyperdht / dht-rpc 源码层未确认），
而且历史上的 ~10.2 秒慢轮**没有在插桩下复现**（那次慢的是**后启动**的一端），
两者是否等价只是推断。这些轮次只覆盖自建的局域网引导节点，**不覆盖公网 DHT**。

### 局域网直连的两个必要条件

1. **必须显式声明 `firewalled=false`**。dht-rpc 的 IO 默认就是 `firewalled=true`
   （`node_modules/dht-rpc/lib/io.js`：`firewalled = true`、`this.firewalled = firewalled !== false`），
   此时 `dht.remoteAddress()` 恒为 null，对端会认为你被防火墙挡住而走 hole punch；
   自建拓扑里没有 relay 可用，结果就是 `connection timed out`。
   本项目在 `src/main/p2p.js` / `p2p-hub.js` 里把默认值固定成 `false`（局域网直连）。
2. **每个节点必须用互不冲突的 UDP 端口**（`HECATE_DHT_PORT`）。`remoteAddress()`
   要求 `nat.port === io.serverSocket.address().port`，端口被别的进程占用时地址就学习不到。

真在 NAT 后面（跨公网）时反过来要声明 `HECATE_DHT_FIREWALLED=1`：
节点会走公网 DHT 做打洞/中继，此时 `remoteAddress()` 仍可能是 null，
但 peer 依然能连上（见下文实测）。
