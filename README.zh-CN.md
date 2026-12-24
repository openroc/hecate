# hecate-app

hecate 直播原型。2022 年原型是 vue-cli 5 + Electron 13，2026-12 迁移到 **Vite 8 + Electron 45 + Vue 3.5**；
直播底层从「Web 服务中继」改成 **P2P（hyperswarm + hyperdht）**：媒体分片由主进程直接写到同 topic 的
hyperswarm peer 连接上，不经过任何 http/flv 服务。载荷格式沿用实测可行的
**MediaRecorder → WebM 分帧 → MediaSource(MSE)** 方案。

> English version: [README.md](README.md)

## 环境要求

- Node >= 22.12（开发机实测 24.23）
- npm（registry 指向 npmmirror）

## 安装

```powershell
npm install
```

npm 会跳过 Electron 二进制下载，`postinstall` 里的 `scripts/install-electron.js` 会补一次（默认走 npmmirror 镜像）。若失败可手动执行：

```powershell
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
node node_modules\electron\install.js
```

## 开发

```powershell
npm run dev
```

先起 Vite dev server（127.0.0.1:5173），再拉起 Electron；主进程通过 `VITE_DEV_SERVER_URL` 加载 dev server。

## 构建与运行

```powershell
npm run build     # vite build -> dist/
npm run start     # electron . （生产模式，加载 dist/index.html）
npm run lint      # eslint（flat config）
```

## 打包

```powershell
npm run dist      # electron-builder --win -> dist_electron/
npm run dist:dir  # 只出免安装目录，便于验证打包内容
```

## 目录结构

```
index.html                 Vite 渲染层入口
vite.config.mjs            构建配置（alias @ -> src、base、target chrome156）
eslint.config.js           ESLint 10 flat config
src/main/                  主进程（CommonJS）：窗口、IPC、P2P 直播
src/main/p2p.js            P2P 传输层：topic 房间、长度前缀帧协议、hyperswarm 广播
src/main/p2p-hub.js        P2P 中枢：房间管理、WebM 分帧、订阅者转发、迟到补发
src/main/webm.js           WebM 分帧器：定位 Cluster 边界、关键帧，切初始化段
src/preload/preload.js     preload（CommonJS，仅依赖 electron）
src/renderer/              Vue 渲染层
public/                    静态资源（favicon）
scripts/                   dev-electron.js / install-electron.js
scripts/dht-node.js        自建 DHT 引导节点（局域网内做 peer 发现）
scripts/p2p-test.js        P2P 收发验证 CLI（pub/sub）
scripts/p2p-relay-test.js  转发链确定性测试（内存管道连 pub→mid→leaf，不依赖网络）
scripts/p2p-mesh-test.js    同机 N peer 组网测试（拓扑/覆盖率/连续性/帧层故障注入，9 组硬断言）
```

## 直播链路（P2P）

```
录制端 MediaRecorder --IPC--> 主进程 P2PHub --hyperswarm 连接--> 同 topic peer
                                                                  |
                                                     观众端主进程 --IPC--> MediaSource(MSE)
```

- 房间号 `roomId` 经 `sha256` 得 32 字节 topic，hyperswarm 在该 topic 上发现 peer 并直接建连。
  带密钥时用 `sha256(secret + '\0' + roomId)`，见下文「房间鉴权」。
- 主进程拿到 hyperswarm 的 connection 后，**直接把媒体分片写进去**（`src/main/p2p.js` 的 `publishMedia`），
  没有任何 http/flv 中转。
- 帧格式为长度前缀，统一 14 字节帧头：`1 字节类型 + 1 字节 flags + 8 字节 uint64BE 包序号 + 4 字节 uint32BE 长度 + 负载`。
  hyperswarm 的 connection 是字节流，一次 data 事件可能合并多帧、也可能把一帧劈开，必须按长度切帧；
  **每条连接一个独立的解析器**（共用一个解析器会让多条连接的字节交错、解析出垃圾）。
- 同一进程内的多个房间**共享同一个 HyperDHT 实例**（每个房间自建 DHT 会去抢同一个 UDP 端口而 EADDRINUSE）。
- 旧的 WebSocket 服务仍然保留为回退/对照链路：渲染层默认走 P2P，`HECATE_P2P=0` 可切回 WS；
  `HECATE_P2P_FORWARD_WS=1` 会让 P2P 收到的分片同时往 WS 房间推一份。

### 观众互转：包序号 + 树形转发

主播只负责源头；观众之间可以互相转发，谁离主播近谁就当中继。

**包序号（package number）**：主播给每个媒体分片分配一个**房间级全局递增**的序号，
转发链上**原样保留**（不重新编号），所以任意两个 peer 都能比较序号：

- `seq == selfSeq + 1` → 连续，交给渲染层（MediaSource 只收到连续的字节，不会解不出画面）；
- `seq > selfSeq + 1` → 有缺口，记下来并向上游发 `REQ` 索要；
- `seq <= selfSeq` → 过期/重复包，直接丢弃（不会污染连续性）。

**帧类型**

| 类型 | 含义 |
| --- | --- |
| `0x01 FRAME_MEDIA` | 媒体包。`seq` = 包序号；`flags` bit0 = `FILL`（补发包，不推进连续性）、bit1 = `BOOTSTRAP`（init 段 + 关键帧尾巴的兜底包） |
| `0x02 FRAME_REQ` | 索要数据包。`seq` = 想要的起始序号，负载 = `count(u32) \| wantInit(u8)` |
| `0x03 FRAME_STATE` | 建链后互换状态。`seq` = 我已连续收到的最大序号，负载 = `peerId(8) \| parentId(8) \| role(1)` |

`parentId` 里放的是**「我选的 parent 的 peerId」**，于是「对端把 parentId 设成我」= 对端选了我做上游 = 对端是我的下游。

**树形拓扑**：每个 peer 只有一个上游（parent = 与我相连、序号最大的那个），可以有多个下游。
数据只从序号大的流向序号小的（`seq` 严格递减 => 不可能成环）。
上游选举优先级：主播 > 序号更大 > 建连更早 > peerId 更小（最后一条保证不会出现互选成环）。

**补发**：每个节点在窗口内缓存已收的包（默认最近 200 个包且不超过 5 秒），
收到 `REQ` 就用缓存里的包回应；缓存里没有的继续往上游要。
主播是唯一能给出「init 段 + 关键帧尾巴」的角色（`BOOTSTRAP` 包），中继会把 `wantInit` 请求往上游转。

**连接数**：每个房间最多保持 **7** 条 peer 连接（超出时踢掉既不是上游也不是下游、序号最小的那个）；
**媒体关系（上游 + 下游）少于 4** 时，房间会定时 `swarm.flush()` 继续在 DHT 里找 peer。

**迟到加入**：主播在 peer 连上来的那一刻单独给它发 `BOOTSTRAP`（init 段 + 从最近关键帧 Cluster 开始的连续字节）。
渲染层收到 `BOOTSTRAP` 时会收到 `P2P_RESET`，先重建 `MediaSource` 再追加新流，否则两段流拼在一起必然解不出来。

### 房间鉴权

topic 的派生带上了密钥：

```
房间码 = 名称#密钥        （例：live#s3cr3t）
topic  = sha256(密钥 + '\0' + 名称)
```

密钥也可以由环境变量 `HECATE_ROOM_SECRET` 统一提供，房间码里的 `#密钥` 优先级更高。
**没有密钥时退回 `sha256(名称)`**（兼容旧行为），此时公网 DHT 上任何知道房间号的人都能加入，
日志里会打警告。帧内容本身不加密（每一跳对链路上的 peer 是明文）。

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

### 为什么需要 `src/main/webm.js`

MediaRecorder 的分片边界不落在 Cluster 边界上
（实测第 2 片以 `43 c3 82` 开头，第 4 片甚至把 Cluster ID `1f 43 b6 75` 劈成两半）。
中途加入的观众如果先收到初始化段、再收到「从 Cluster 中间开始」的分片，
Chromium 的 WebM 解析器还停在「等待 Cluster」状态，会直接报解码错误
（`video error code 3`）。

所以主进程按 Cluster 边界重新分帧：新客户端接入时补发
→「初始化段 + 从最近关键帧 Cluster 开始的连续字节」，这段字节的开头一定是一个
完整的 Cluster ID，解析器可以正常进入 Cluster 状态。P2P 链路同样依赖这套补发逻辑
（`P2PHub` 在 `peer` 事件里单独给新 peer 补 init + tail）。

## 主进程环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HECATE_P2P` | 1 | `0` = 关闭 P2P，只留 WebSocket 链路 |
| `HECATE_DHT_BOOTSTRAP` | 空 = **公网节点** | 覆盖 DHT 引导节点，形如 `192.168.3.52:49737`，逗号分隔多个；不设置就用 hyperdht 内置公网节点 |
| `HECATE_DHT_PORT` | 0（自动） | 本机 DHT 的 UDP 端口；同一局域网内各节点必须互不相同 |
| `HECATE_DHT_FIREWALLED` | 0 | `1` = 声明本机被防火墙挡住（局域网直连用 0；真在 NAT 后面用 1，走打洞/中继） |
| `HECATE_DHT_HOST` | 空 | DHT 绑定的网卡地址 |
| `HECATE_P2P_FORWARD_WS` | 0 | `1` = P2P 收到的分片同时转发到 WS 房间 |
| `HECATE_WS_PORT` | 7777 | WebSocket 服务端口（回退链路） |
| `HECATE_WS_HOST` | 0.0.0.0 | WebSocket 监听地址 |
| `HECATE_WS_ADVERTISE_HOST` | 127.0.0.1 | 下发给渲染层的连接地址（WS 链路跨机收流时改） |
| `HECATE_AUTO_QUIT_MS` | 空 | 诊断用，毫秒后自动退出 |
| `HECATE_DUMP_DIR` | 空 | 诊断用，把每个媒体分片落盘到该目录，便于离线分析 WebM 结构 |
| `HECATE_LOG_FILE` | 空 | 把日志同时写到该文件（远端用 `open` 启动 GUI 应用时 stdout 拿不到，只能靠文件回看） |
| `HECATE_CONFIG` | 空 | 指定 JSON 配置文件路径；默认读应用根目录下的 `hecate.config.json` |
| `LOG_LEVEL` | debug | log4js 日志级别 |

### 配置文件（GUI 启动场景）

macOS 上用 `open`/`launchctl` 启动 GUI 应用时，ssh 里 `export` 的环境变量传不进去
（launchd 会话拿不到 ssh 的 env），所以支持一个同目录的 JSON 配置文件：
`<应用目录>/hecate.config.json`，键名与上表的环境变量同名，值写字符串：

```json
{
  "HECATE_DHT_BOOTSTRAP": "192.168.3.52:49737",
  "HECATE_DHT_PORT": "49739",
  "HECATE_JOIN_ROOM_ID": "cross-app6",
  "HECATE_LOG_FILE": "/Users/roc/Agents/hecate-app/sub6.log"
}
```

已在 `src/main/index.js` 顶部读取（必须早于 `require('./log')`，日志文件才读得到），
已存在的环境变量优先，不被配置文件覆盖。

### 自动化钩子（脚本化跑端到端验证）

| 变量 | 说明 |
| --- | --- |
| `HECATE_ROOM_ID` | 启动即用这个房间号开直播间 |
| `HECATE_JOIN_ROOM_ID` | 启动即加入这个房间（观众端） |
| `HECATE_AUTO_BROADCAST` | `1` = 启动即开始录制开播 |

配合 Chromium 的假摄像头开关即可无人值守跑通链路：

```powershell
$env:HECATE_DHT_BOOTSTRAP='192.168.3.52:49737'
$env:HECATE_DHT_PORT='49738'
$env:HECATE_ROOM_ID='demo'
$env:HECATE_AUTO_BROADCAST='1'
$env:HECATE_AUTO_QUIT_MS='30000'
node_modules\electron\dist\electron.exe . --use-fake-device-for-media-stream --use-fake-ui-for-media-stream
```

观众端用同一套环境变量换 `HECATE_JOIN_ROOM_ID` 与 `HECATE_DHT_PORT`（端口要错开）即可。

### 底层连通性验证（不开 GUI）

```powershell
# 一台机器上起 DHT 引导节点
node scripts\dht-node.js --host 192.168.3.52 --port 49737

# 订阅端
node scripts\p2p-test.js --role sub --room demo --bootstrap 192.168.3.52:49737 --dht-port 49739 --duration 30000 --out received.webm

# 发布端
node scripts\p2p-test.js --role pub --room demo --bootstrap 192.168.3.52:49737 --dht-port 49738 --dir dump --interval 300 --duration 30000
```

→ `p2p-test.js` 会打印 DHT 诊断（NAT 地址、remoteAddress、punches 统计）并对收到的字节做
WebM 结构校验与 sha256 比对。

**不传 `--bootstrap` 就用 hyperdht 内置的公网节点**；在 NAT 后面时加 `--firewalled true`：

```powershell
# 公网 DHT 订阅端（不传 --bootstrap）
node scripts\p2p-test.js --role sub --room demo --dht-port 49739 --firewalled true --duration 60000 --out received.webm
```

## 跨机验证结论（2026-12-24）

同一局域网两台机器实测通过（Windows 192.168.3.52 开播 → mac13 192.168.3.9 收流）：

| 环节 | 结论 |
| --- | --- |
| 底层字节一致（Node 对端） | 已验证：108 片 / 1,132,083 B，sha256 双方一致 |
| 远端解码（ffmpeg） | 已验证：vp9 640x320 + opus，716 帧 / 36.18 s |
| 远端 **应用内** Chromium/MSE 播放 | 已验证：mac13 上 Electron 36 跑本应用，`client>> playback t=… err=0 size=640x320 transport=p2p`，播放进度随真实时间推进 |
| 打包后原生依赖 | 已验证：`electron-builder --win --dir` 产物里 sodium-native 被解包到 `app.asar.unpacked`，打包版开播后对端收到 84 片 / 889,310 B |

### 公网 DHT 引导（同一 NAT 内的两台机器）

两端都**不设** `HECATE_DHT_BOOTSTRAP`（直接用 hyperdht 内置公网节点），
并设 `HECATE_DHT_FIREWALLED=1`（都在 NAT 后面）：

| 环节 | 结论 |
| --- | --- |
| 公网 DHT 可达 | 已验证：两端 `bootstrapped=true`，NAT 地址 `111.197.252.228:<port>` |
| 跨机发现与传输（Node 对端） | 已验证：mac13 收到 **426 片 / 4,415,058 B**，init 189 B、2 Cluster、2 关键帧、无解析告警，sha256 `3a0c4897…` |
| 远端解码（ffmpeg） | 已验证：vp9 640x320 + opus 48 kHz，**2779 帧 / 2 分 19 秒**可解 |
| 远端 **应用内** Chromium/MSE 播放 | 已验证：mac13 Electron 36 订阅端 `client>> playback t=1.29 → 9.29 buffered 同步推进 err=0 size=640x320 transport=p2p` |

⚠️ 口径：这两台机器（Windows 192.168.3.52、mac13 192.168.3.9）在**同一台路由器后面、
共用同一个公网 IP**（111.197.252.228），所以验证的是「经公网 DHT 做发现 + 打洞/中继成功」，
不是「两台不同 NAT 之间的连通性」。**不同 NAT 之间的场景尚未验证。**

### 观众互转（包序号 + 树形转发）

| 环节 | 结论 |
| --- | --- |
| 转发链逻辑（不依赖网络） | 已验证：`node scripts/p2p-relay-test.js` 用内存管道连 `pub → mid → leaf`（pub 与 leaf **不直连**），**8 组断言**全过：上游选举、序号在链上原样保留、字节一致、连续性推进、缺口→索要→补发、过期包识别、迟到 bootstrap 不让序号倒退、连接数上限 7 |
| 真实 DHT 上的观众中继 | 已验证：本机一个主播 + **两个**观众同房间，第二个观众的 `parent` 是**第一个观众**（不是主播），数据经观众中继送达；两端各收 23 片 / 1,564,909 B，sha256 与发送侧一致（`98b5a3e3…`），`selfSeq=23` 连续、`gaps=0`、`stale=0` |
| 应用级（主播 + 迟到加入的订阅端） | 已验证：Electron 应用开播后 12 秒加入的订阅端先收到 `BOOTSTRAP`（1172 B，upto seq=31），再收 68 片直播包，`selfSeq=98`、`gaps=0`；收到的流 ffmpeg 解出 **437 帧 / 22.10 s**，`signalstats` YMIN 0 / YMAX 255 / YDIF 4.7（有画面变化） |
| 房间密钥 | 已验证：不同密钥 -> 不同 topic；相同密钥 -> 相同 topic；无密钥时退回旧行为 |
| 同机 30 peer 大规模组网 | 已验证：见下文「多用户组网结论（30 peer 同机，2026-12-24）」——同机 30 实例同房间，覆盖率 29/29、sha256 全一致、9 组硬断言全过（口径：**同机**，非跨 NAT） |
| 真实摄像头在新协议下 | 已验证：Electron 用真摄像头（`Full HD webcam (1bcf:2283)`，600x300@30）开播，订阅端先收 `BOOTSTRAP`（4002 B，upto seq=15）再收 56 片直播包，`selfSeq=70`、`gaps=0`、`stale=0`；ffmpeg 解出 **481 帧 / 17.94 s**，`signalstats` YMIN 6 / YAVG 125 / YMAX 255 / YDIF 4.53 |

⚠️ 口径：本轮的转发验证都在**同一台机器**（本机 127.0.0.1）或同一局域网内完成，
跨 NAT 场景下「主播不可直连、只能靠观众接力」的真实链路**尚未验证**；
→「媒体关系数少于 4 就继续找 peer」这条依赖 DHT 的行为只做了代码实现，没有构造出对应的网络条件来验证。

⚠️ 口径（协议版本）：上面两节「公网 DHT 引导」「真实摄像头采集」的历史结论是在**旧帧格式**
（5 字节帧头、没有包序号、没有转发）下测出来的；换成带包序号的新协议后，
只在本机重新验证过（见本节）。**mac13 上还没有部署新协议并复测。**
（下文「多用户组网结论」是**新协议**下、在**同机 30 实例**上测的，不涉及 mac13。）

### 真实摄像头采集

| 环节 | 结论 |
| --- | --- |
| 设备存在 | 已验证：PnP 里是 `Full HD webcam`（USB `VID_1BCF&PID_2283`） |
| Electron 内真实取流 | 已验证：独立探测脚本拿到轨道 label `Full HD webcam (1bcf:2283)`、640x480@30、帧像素非平面（mean 111.5 / std 74.6） |
| 应用内开播用真摄像头 | 已验证：应用日志 `[renderer] HE:CAM video label=Full HD webcam (1bcf:2283) … size=600x300 fps=30`，**不是** `fake_device_0` |
| 真摄像头 → P2P → 收流 | 已验证：本机订阅端收到 **68 片 / 1,564,909 B**，init 218 B、2 Cluster、2 关键帧、无解析告警 |
| 收到的画面确实有内容 | 已验证：ffmpeg `signalstats` 给出 YMIN 6 / YLOW 34 / YAVG 127 / YHIGH 224 / YMAX 255（不是纯色），YDIF 在 0.01–2.1 之间变动（有运动） |

补充：Chromium 的假摄像头（`--use-fake-device-for-media-stream`）轨道 label 是
`fake_device_0`、帧率 20，所以只要看到 `Full HD webcam` 就说明走的是真实设备。

### 验证证据文件（`evidence/`）

| 文件 | 内容 | sha256 |
| --- | --- | --- |
| `evidence/cam-real-sub.webm` | 真摄像头经 P2P 收到的原始流（68 片 / 1,564,909 B） | `98b5a3e38cfd33f603355ec050bb0c0410a48dde1cdf7e79381fbfa4495f8a2f` |
| `evidence/pubdht-public-dht.webm` | 公网 DHT 引导下的跨机收流原始流（426 片 / 4,415,058 B） | `3a0c48973e7e7fade823c6c3d0e4be182470727b6e7fe8369e16c2d88721d79d` |
| `evidence/cam-real-publisher-screen.png` | 真摄像头开播端本机截图 | `6748013f23617a7ec2b76c49848e211015313784c4e00357d42b118a3dfbb667` |
| `evidence/play-pubdht3.png` | mac13 应用内播放截图 | `3a60587dea71efe685d6c36ff1f2585d6d9cfcc4b2e095bd6fc9c81db2ebcf55` |
| `evidence/seq-latejoin-fakecam.webm` | 新协议下迟到加入（假摄像头开播）收到的流，68 片 / 699,579 B | `f1afa946fa8b29dd4b76579548a76b92284e911c1fedb332339e1b465e39bd46` |
| `evidence/seq-latejoin-realcam.webm` | 新协议下迟到加入（**真**摄像头开播）收到的流，56 片 / 1,342,345 B | `ae7b50d234bb768e12417a7ac44f03474c9cc890705982dbe28e3b120e66568a` |

两份 `.webm` 是字节级证据（可用 `sha256sum` 与对端比对），两份 `.png` 只作参考，**未做逐像素校验**；
播放能力的正向证据是订阅端日志里的 `client>> playback … err=0`。

远端机器选型踩坑（都记在这里免得重复试）：

- mac13 = macOS 11.7.10：Electron 38/44 会 `dyld: Library not loaded: QuickLookUI.framework`（该框架 macOS 12 才有），
  所以只能跑更老的 Electron。
- Electron 30 在 mac13 上 **加载 `sodium-native` 直接 SIGSEGV**（崩在 `node_module_register` 的原生模块注册阶段，
  `EXC_BAD_ACCESS`），最小复现是「Electron + `require('sodium-native')`」。
  **Electron 36 同一台机器正常**（`SODIUM-OK`），本项目远端验证就用 Electron 36。
- macmini = macOS 12.7.6：Electron 45 报 `dyld: Symbol not found: (_OBJC_CLASS_$_SMAppService)`（macOS 13 才有），且无 GUI 会话。
- 用 `open` 启动时窗口在图形会话里前台，Chromium 才不会节流媒体时钟；
  从 ssh 直接跑 Electron 时窗口不可见，播放进度会卡在某个时间点（`buffered` 仍在增长，`err=0`）。

## 多用户组网结论（30 peer 同机，2026-12-24）

口径：**同一台机器**上起 30 个 peer 实例（同一 IP / 同一 NAT），用**本机自建 DHT 引导节点**组网。
这是**同机 30 实例组网**，**不是跨机、也不是跨 NAT**。分片是合成数据（每片 20,000 B，共 30 片、间隔 400 ms），
只验证协议行为（转发树、覆盖率、补发、过期过滤），不涉及解码与画面。

```powershell
# 一台机器上起 DHT 引导节点
node scripts\dht-node.js --host 127.0.0.1 --port 49737

# 30 peer 同房间组网（脚本内置硬断言，任一条不过就非零退出）
node scripts\p2p-mesh-test.js --peers 30 --room mesh30e#k9 --bootstrap 127.0.0.1:49737 `
  --port-base 49800 --publish-count 30 --interval 400 --settle-ms 150000 --chunk-size 20000 `
  --out evidence\mesh30-report.json
```

脚本内置 **9 组硬断言**，本轮 **9 组全过**：

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| 每个观众有且仅有一个上游，且上游在组网内 | 通过 | 29/29 观众都有上游，上游全部落在 30 个实例内 |
| 转发树无环 | 通过 | 沿 parentId 回溯无成环 |
| 所有上游链的根都是主播 | 通过 | 根集合 = {主播} |
| 覆盖率 100% | 通过 | 29/29 观众收齐 30 片；部分 0、零收 0 |
| 内容一致（sha256） | 通过 | 29/29 与主播 sha256 相同 |
| 同一个 peer 上 gaps>0 且 filled>0 | 通过 | #2：gaps+1 / filled+2（构造式，见下） |
| 注入丢包造成的缺口被补发修复 | 通过 | 受害者 #10 丢 seq=1，收到**携带 seq=1 的 FILL 帧**（共 6 个补发帧），最终 missing=[] |
| 两段帧层注入都命中 | 通过 | 下游丢包 1 次(seq=1) + 上游丢包 1 次(seq=4) |
| 过期包被识别且不触发 bootstrap 兜底 | 通过 | stale +3 == 注入 3 次，窗口内 bootstrapRecv +0 |

实测数据（`evidence/mesh30-report.json`）：

| 指标 | 结果 |
| --- | --- |
| 组网稳定耗时 | 61.4 s（提前收敛） |
| 覆盖率 / 内容一致 | 29/29 完整、29/29 sha256 一致（主播 sha256 `7bf6e0ec…`） |
| 转发拓扑 | 29 个观众都有上游：上游=主播 **7**、**上游=其它观众 22**（说明这 22 个观众是经观众接力收到的，不是直连主播） |
| 转发节点数 / 最大树深 | 17 / 4（深度分布 1:7、2:12、3:8、4:2） |
| 连接抖动 | 连接事件 3192、断开 3010；14 个 peer 曾触到 `MAX_PEERS=7` |
| 帧层注入①（下游丢包） | #2 → #10 丢掉 seq=1 |
| 帧层注入②（上游丢包） | #0 → #2 丢掉 seq=4（目标是「已经补发过别人」的 #2） |
| 缺口修复 | #10 gaps+3，收到 6 个补发帧（其中含 seq=1），最终 0 缺包 |
| 同一 peer 双向 | #2 既缺过包（gaps+1）也补发过别人（filled+2） |
| 过期包过滤 | 对 #0 重发旧包 seq=29 共 3 次 → stale 0→3，bootstrapRecv 0→0 |

关于 `MAX_PEERS = 7`（**本轮没有为让测试通过而调高**）：
主播最多直连 7 个 peer，其余 22 个观众只能经观众接力成链，于是出现最大树深 4 的转发树，
以及 3192 次连接事件 / 3010 次断开的抖动。这是当前上限下的真实行为，不是缺陷结论；
要让 30 人同房间的树更扁平，需要把连接上限作为**独立规格变更**单独评估（本次未做）。

⚠️ 口径：
- **30 个 peer 都在同一台机器上**，共享同一个 IP / 同一个 NAT，因此验证的是
  「协议层的多观众转发 / 补发 / 过期过滤」，**不构成跨机或跨 NAT 的结论**；
- 这里用的是**本机自建 DHT 引导节点**（127.0.0.1:49737），与上文「公网 DHT 引导」是两件事，不要混用；
- 本轮只验证协议行为，**没有**验证 30 人场景下的解码 / MSE 播放 / 画面正确性；
- 分片是合成数据，**没有**用真实摄像头（真实摄像头的结论见上文）；
- 故障注入是**帧层**的（monkey-patch `_writeFrame`，直接丢掉某一条帧），
  不是 TCP/`tc` 丢包，因此不覆盖真实网络丢包场景。

## 排错

- **主进程弹「A JavaScript error occurred in the main process / EPIPE」**：
  把 Electron 的输出接进一个会提前结束的管道（例如 `... | Select-Object -First 1`）时，
  log4js 的 stdout appender 写 socket 会抛 EPIPE，未捕获异常会让 Electron 弹窗。
  已在 `src/main/log.js` 里显式吞掉 stdout 的 `EPIPE`（其余错误照常抛出）。
- **远端机器上 Electron 启动即 SIGSEGV**：多半是原生模块在当前 Electron 版本上崩
  （macOS 11 + Electron 30 加载 `sodium-native` 必崩，Electron 36 正常）。
- **`p2p publish room=… 0 peer(s)`**：多半是 DHT 端口冲突或 `firewalled` 声明问题，见上文两条必要条件。
- **摄像头探测脚本整个挂住、不输出任何东西**：`session.defaultSession` 在 `app.whenReady()` 之前访问会抛异常，
  Electron 会弹一个模态错误框把进程卡住（看起来像「挂死」）。
  权限回调要放进 `app.whenReady()` 里注册；示例见 `scripts/cam-probe/probe.js`。

## 已知限制

- P2P 依赖 DHT 引导节点；默认用 hyperdht 内置公网节点，若公网不可达再自建（见上）。
- 公网 DHT 已实测走通，但**两台机器在同一台路由器后面（同一公网 IP）**；
  两个**不同 NAT** 之间的连通性、以及纯中继（无打洞）路径尚未验证。
- 只验证过同一局域网内的直连与「同 NAT 内的公网 DHT 发现 + 打洞」；
  真正跨运营商的大 NAT 仍需另行验证。
- 30 peer 大规模组网只在**同一台机器**上验证过（同一 IP / 同一 NAT、自建 DHT 引导），
  跨机 / 跨 NAT 的 30 人场景**未验证**；该规模下的解码与播放也**未验证**。
- 直播为 WebM/VP9+MSE 方案，浏览器（非 Electron）无法直接消费，仍需 2026-12 评估过的档位 C（mpegts.js/flv.js）才适合普通浏览器收流。
- 中途加入的观众从「最近的含关键帧 Cluster」开始播放，极端情况下比直播边缘落后几秒。
- 打包只验证过 Windows 目录版（`--win --dir`）；NSIS 安装包、代码签名、macOS/Linux 打包未验证。
- 远端观众端目前固定用 Electron 36；Electron 30 会在 macOS 11 上加载原生模块时崩溃。
