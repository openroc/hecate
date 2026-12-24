# hecate-app

hecate 直播原型。2022 年原型是 vue-cli 5 + Electron 13，2026-12 迁移到 **Vite 8 + Electron 45 + Vue 3.5**；
直播底层从「Web 服务中继」改成 **P2P（hyperswarm + hyperdht）**：媒体分片由主进程直接写到同 topic 的
hyperswarm peer 连接上，不经过任何 http/flv 服务。载荷格式沿用实测可行的
**MediaRecorder → WebM 分帧 → MediaSource(MSE)** 方案。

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
```

## 直播链路（P2P）

```
录制端 MediaRecorder --IPC--> 主进程 P2PHub --hyperswarm 连接--> 同 topic peer
                                                                  |
                                                     观众端主进程 --IPC--> MediaSource(MSE)
```

- 房间号 `roomId` 经 `sha256` 得 32 字节 topic，hyperswarm 在该 topic 上发现 peer 并直接建连。
- 主进程拿到 hyperswarm 的 connection 后，**直接把媒体分片写进去**（`src/main/p2p.js` 的 `broadcastMedia`），
  没有任何 http/flv 中转。
- 帧格式为长度前缀：`1 字节类型 + 4 字节 uint32BE 长度 + 负载`（`0x01` = 媒体分片）。
  hyperswarm 的 connection 是字节流，一次 data 事件可能合并多帧、也可能把一帧劈开，必须按长度切帧。
- 同一进程内的多个房间**共享同一个 HyperDHT 实例**（每个房间自建 DHT 会去抢同一个 UDP 端口而 EADDRINUSE）。
- 旧的 WebSocket 服务仍然保留为回退/对照链路：渲染层默认走 P2P，`HECATE_P2P=0` 可切回 WS；
  `HECATE_P2P_FORWARD_WS=1` 会让 P2P 收到的分片同时往 WS 房间推一份。

### DHT 引导节点：默认走公网，自建节点是可选项

**默认使用 hyperdht 内置的公网引导节点**（`node1/2/3.hyperdht.org:49737`，
即 `88.99.3.86` / `142.93.90.113` / `138.68.147.8`）。不设置 `HECATE_DHT_BOOTSTRAP` 时，
`P2PHub` 不给 hyperdht 传 `bootstrap` 参数，由 hyperdht 自己用这组公网节点，
启动日志会打印 `p2p dht ready bootstrap=public(hyperdht built-in: …)`。

注意：**域名 `bootstrap.hyperdht.io` 在部分网络里是 NXDOMAIN**（用 DoH 查证过），
所以只能走 IP；hyperdht 内置列表本身就是 `IP@域名:端口` 形式，
IP 优先、域名兜底，可以直接用。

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

`p2p-test.js` 会打印 DHT 诊断（NAT 地址、remoteAddress、punches 统计）并对收到的字节做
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
- 直播为 WebM/VP9+MSE 方案，浏览器（非 Electron）无法直接消费，仍需 2026-12 评估过的档位 C（mpegts.js/flv.js）才适合普通浏览器收流。
- 中途加入的观众从「最近的含关键帧 Cluster」开始播放，极端情况下比直播边缘落后几秒。
- 打包只验证过 Windows 目录版（`--win --dir`）；NSIS 安装包、代码签名、macOS/Linux 打包未验证。
- 远端观众端目前固定用 Electron 36；Electron 30 会在 macOS 11 上加载原生模块时崩溃。
