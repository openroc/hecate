# hecate-app 核心架构、主要模块与数据流程

> 基于当前代码（v0.3.0）梳理。返回：[文档索引](README.md) · [README.zh-CN.md](../README.zh-CN.md)

## 一、项目定位与技术栈

`hecate-app`（v0.3.0）是一个 Electron 直播原型：**同一窗口只承担一种身份**（主播或观众），媒体经 `MediaRecorder` 分片后由主进程通过 **hyperswarm + hyperdht P2P** 直发给同房间 peer，观众端用 **MediaSource (MSE)** 解码播放；另保留一套 WebSocket 服务作为回退/对照链路。

| 层 | 技术 |
|---|---|
| 主进程 | CommonJS，`src/main/index.js`，Electron 45 + `ws` + `hyperswarm`/`hyperdht` + `log4js` |
| 桥接层 | `src/preload/preload.js`，`contextBridge` 暴露 `window.main`，`contextIsolation: true` |
| 渲染层 | Vite 8 + Vue 3.5，`src/renderer/`，自建 CSS 设计系统（不引入 bootstrap CSS/JS） |
| 打包 | `electron-builder --win`，`vite.config.mjs` 目标 `chrome156` |

---

## 二、核心架构（三层进程模型）

```
┌─────────────────────────── Renderer (Vue 3) ───────────────────────────┐
│ App.vue  视图状态机 home | publish | watch + 设置/关于浮层 + 自绘窗口边框 │
│   └─ BroadcastVideo.vue  采集/轮播源、MediaRecorder、MSE 播放、传输选择   │
│        ├─ lib/media.js       设备枚举、MIME 候选表、WS URI               │
│        ├─ lib/playlist.js    PlaylistPlayer（canvas+WebAudio 合成流）    │
│        └─ lib/roomcode.js / i18n.js / theme.js / theme-core.js         │
└───────────────▲──────────────────────────────┬──────────────────────────┘
                │ P2P_MEDIA / P2P_RESET / WINDOW_STATE
                │ p2pJoin / p2pPublish / media:* / settings:* / win:*
┌───────────────┴────────────── preload (contextBridge) ──────────────────┘
┌─────────────────────────────── Main Process ────────────────────────────┐
│ index.js          窗口、模块级 IPC、WS 服务、启动编排、设置注入            │
│ p2p-hub.js        P2PHub：房间管理、共享 DHT、订阅者分发、bootstrap 供给   │
│ p2p.js            P2PRoom（~6370 行）：帧协议、树形中继、选举、补发、防环   │
│ container-framer 按魔数判别 WebM/MP4 → webm.js / mp4-framer.js           │
│ media-source.js   目录枚举 + hecate-media:// 私有协议（Range 支持）        │
│ settings.js / log.js / p2p-diag.js                                      │
└─────────────────────────────────────────────────────────────────────────┘
```

关键架构约束：

- **单一 DHT 实例**：同进程多房间共享一个 `HyperDHT`（由 `P2PHub._ensureDht()` 懒创建，启动时 `hub.start()` 提前建好），否则多房间争抢同一 UDP 端口会 `EADDRINUSE`。DHT 配置保存后需**重启生效**。
- **统一房间寻址**：房间码经 `normalizeRoomInput()` 归一化，topic = `sha256(secret + '\0' + name)`（无 secret 时退化为 `sha256(name)`）。
- **容器无关**：`ContainerFramer` 按魔数（`1A 45 DF A3` → WebM，`ftyp` → MP4/fMP4）自动分发，WS 房间、P2P 主播 bootstrap、中继 framer 都走同一抽象。

---

## 三、主要模块功能

### 主进程

| 文件 | 职责 |
|---|---|
| `src/main/index.js` | 模块级加载 `hecate.config.json` 与 `settings.resolveSettings()`→`applyToEnv()`；启动 `ws` 服务（默认 7777，按 `roomId` 分房间广播 + 迟到补发）；注册全部 `ipcMain.handle`；创建无边框 `BrowserWindow`；`whenReady` 后安装媒体协议并异步 `hub.start()` |
| `src/main/p2p-hub.js` | `P2PHub` 管理 `roomId → { room, framer, subscribers }`；把 `room.on('media')` 转成 `P2P_MEDIA`，bootstrap 包先发 `P2P_RESET`；向 `P2PRoom` 注入 `getBootstrap`；提供 `bootstrapInfo()` 与 `diagnostics()`；DHT 状态机 `idle/starting/live/failed`（以路由表 `known > 0` 为准，而非 `dht.bootstrapped`） |
| `src/main/p2p.js` | 核心传输协议 `P2PRoom`（~6370 行）：Hyperswarm topic 加入/发现、14 字节帧头（`type\|flags\|seq(u64)\|len(u32)`）与每连接独立 `FrameParser`、10 种帧类型（`MEDIA / REQ / STATE / PING / PONG / CANDIDATES / REPLACE / PROPOSE / PROPOSE_RESULT / PROPOSE_ROUTED`）、按 `hop` 的上游树选举、两阶段父边提交、祖先 Bloom/精确集合防环、候选拨号与连接替换、200 包/5s 补发缓存、PING/PONG 保活与序号同步 |
| `src/main/container-framer.js`, `webm.js`, `mp4-framer.js` | 重切媒体分片到容器边界：WebM 定位 EBML/Cluster 与关键帧；fMP4 等 `moov` 到齐拼出 `ftyp+moov` 初始化段，按 `moof+mdat` 切 fragment 并判关键帧。`initSegment` / `keyframeTail()` / `joinTail()` 供迟到观众补发 |
| `src/main/media-source.js` | 轮播源底座：`media:pickDirectory`、`media:listDirectory`（一层视频白名单、自然排序、不透明 id 映射表，URL 不含磁盘路径，id 不随换目录失效）；`hecate-media://f/<id>` 协议支持 `Range→206` + `ACAO:*`，避免污染 canvas |
| `src/main/settings.js` | `userData/hecate.settings.json` 持久化与唯一解析点 `resolveSettings()`，优先级 `external > settings > config > default`（显式留空也算保存过），结构化校验错误码 |
| `src/main/log.js`, `p2p-diag.js` | log4js 日志（EPIPE 吞掉、可选文件输出）；`HECATE_P2P_DIAG=1` 开启 DHT/swarm 阶段耗时插桩 |

### Preload 与渲染层

| 文件 | 职责 |
|---|---|
| `src/preload/preload.js` | 读 `additionalArguments` 中的 WS 地址、`p2pEnabled`、自动化钩子；按 id 精确管理 `p2pOnMedia` / `p2pOnReset` / `winOnState` 监听器，防止组件重建留下僵尸回调 |
| `src/renderer/App.vue` | `home/publish/watch` 三态互斥状态机；设置/关于浮层（不卸载房间组件）；轮询 `p2pBootstrapInfo`（3s）与 `p2pDiagnostics`（2s）；窗口最小化/最大化/自绘 8 向缩放边 |
| `src/renderer/components/BroadcastVideo.vue` | 主播端：摄像头选择（热插拔、偏好记忆）或本地轮播目录/文件列表，`MediaRecorder.start(300)` 分片；观众端：`MediaSource` + `SourceBuffer(mode='sequence')` 队列 append、状态 `joining→buffering→receiving→playing`、卡住 seek 到直播边缘；`startTransport()` 优先 P2P、否则 WS |
| `src/renderer/lib/playlist.js` | `PlaylistPlayer`：隐藏 `<video>` 解码器（`crossorigin=anonymous`、不 muted）→ `canvas.drawImage` + `captureStream(30)` → 视频轨；`AudioContext → MediaElementSource → MediaStreamAudioDestinationNode` → 音轨；Worker `setInterval` 驱动绘制（后台不掉帧）；只切 `video.src`，整场不重建 recorder/音频节点 |
| `src/renderer/lib/media.js` | 设备枚举/探测、视频约束、共享 MIME 候选表（首选 `video/mp4;codecs=avc1.42001f,mp4a.40.2`，次选 WebM/VP9/VP8）、WS URI 构造 |
| `roomcode.js` / `i18n.js` / `theme.js` / `theme-core.js` | 6 位 Crockford base32 房间码与归一化；en/zh 字典与响应式语言；light/dark/system 主题（`theme-core.js` 由 Vite 插件内联进 `index.html` 首帧生效，切换后同步 `setWindowBackground`） |

---

## 四、主要数据流程

### 1. 主播开播 → 观众播放（P2P 主链路）

```
【主播】
摄像机 getUserMedia ─┐
                     ├─► MediaRecorder(300ms) ─► Blob.arrayBuffer()
PlaylistPlayer ──────┘         (MP4 1.5Mbps / 摄像头 256kbps)   │
   hecate-media://f/<id> (主进程 Range 读磁盘)                    ▼
                                            ipcRenderer.invoke('p2p:publish')
                                                      │
                    ┌───────── Main: P2PHub.publish() ─┴─────────┐
                    │ 1. ContainerFramer.push(buf)  (更新 init/tail)│
                    │ 2. P2PRoom.publishMedia(buf) 分配全局递增 seq │
                    │    → encodeFrame(0x01, flags=0, seq, buf)    │
                    │    → _cachePut(seq) + 写向 _pushTargets()    │
                    │ 3. 可选 forward 到 WS 房间                    │
                    └─────────────── hyperswarm conn ─────────────┘
                                            │
【观众（或中继节点）】                        ▼
P2PRoom._handleFrame → _handleMedia:
  连续性判断 seq == selfSeq+1 → _advance() → emit('media')
  seq > selfSeq+1 → 记缺口 + FRAME_REQ 向上游补包 (FLAG_FILL)
  seq <= selfSeq → 丢弃；_forward() 按节点级 seq 去重后推给下游
        │
        ▼
P2PHub: bootstrap 先发 P2P_RESET，再 wc.send('P2P_MEDIA', {roomId, data})
        │
        ▼
preload: 独立 ArrayBuffer → p2pOnMedia 回调（按 roomId 过滤）
        │
        ▼
BroadcastVideo: Blob → pendingQueue → SourceBuffer.appendBuffer()
        → updateend → drainPending/tryPlay → <video> playing 状态
```

### 2. 迟到加入 / bootstrap 补发流程

1. 观众 `p2p:join` → `P2PHub._room()` 创建/复用 `P2PRoom`，加入 DHT topic，开始发现 peer。
2. **两条触发路径**：
   - `room.on('peer')`：主播侧主动用 `getBootstrap()` 取 `ContainerFramer.initSegment + joinTail()` 调 `sendBootstrap()`；
   - 观众侧主动发 `FRAME_REQ(wantInit=1)`，中继登记 `pendingBootstrap` 并尝试自产/缓存/转发上游，只有主播能产出真正的 init 段。
3. 收到 `FLAG_BOOTSTRAP` 帧：中继转发给等待下游；本节点 `_relayFramerFeed(payload, true)` 重置 framer、`selfSeq` 推进到 watermark（`seqHasHoles = true`，PING 里如实上报 `seqKind=1`），发出 `media{ bootstrap: true }`。
4. `P2PHub` 先推 `P2P_RESET` 再推媒体；渲染层 `resetMediaSource()` 重建 `MediaSource`，避免把两段不同起点的流拼在一起导致解码失败。
5. MP4 的 `joinTail()` 用 `keyframeTail()`（最后一个关键帧 fragment 起至末尾），WebM 用 `lateJoinTail()`（最近关键帧 Cluster 起的连续字节）。

### 3. P2P 树形中继与控制面

- **上游选举**：按 `hop`（到主播距离）选更近者，STATE/PING/PONG 携带 `peerId | parentId | role | hop | children | freeSlots | ancestorBloom/祖先集合`；父边经 `PROPOSE → PROPOSE_RESULT`（或中转 `PROPOSE_ROUTED` 到主播裁决）两阶段提交，配合祖先集合防环。
- **连接管理**：每房间最多 7 条连接（含宽限 1），超出时剔除既非上游也非下游的冗余连接；媒体关系 < 4 时定期 `swarm.flush()` 继续发现 peer；候选交换 `FRAME_CANDIDATES` 与替换通知 `FRAME_REPLACE` 支撑规模扩展与退网重连。
- **保活**：每 3s PING/PONG，同时完成存活检测、连续序号同步、拓扑刷新；每 5s 补发缓存按时间+200 包窗口淘汰。

### 4. WebSocket 回退链路（`HECATE_P2P=0` 或 `HECATE_P2P_FORWARD_WS=1`）

渲染层直连 `ws://host:port/<uid>/<roomId>/`，二进制分片到 `wss` → `getRoom(roomId)` → `ContainerFramer.push()` + 同房间广播（不回发发送者）；迟到观众连接时先收 `initSegment` 与 `joinTail()`。30s ping/pong 心跳。

### 5. 本地轮播源数据流程（v0.3.0 新增）

`media:pickDirectory` / `media:listDirectory` 返回 `{id, name, path, size}` → `PlaylistPlayer.load()` → `hecate-media://f/<id>` → 主进程 `handleMediaRequest()` 查 id 表并流式返回 `206/200` → 隐藏 `<video>` 解码 → Worker 定时 `drawImage` 到 canvas + WebAudio 合成 → `MediaStream` 交给唯一 `MediaRecorder` → 后续与摄像头链路完全共用。

### 6. 配置/UI 辅助流程

- 设置：`settings:get` 返回 `saved/effective/source/overridden` → 用户保存 `settings:save` → 需 `app:relaunch` 重启生效；语言/主题则纯渲染层 `localStorage`，立即生效并通过 `app:setBackground` 同步无边框窗口底色。
- 窗口控制：无边框窗口的自绘按钮与 8 条缩放边通过 `win:minimize/toggle-maximize/close/resize-*` 改 `BrowserWindow` bounds；主进程 `WINDOW_STATE` 事件回推最大化图标状态。

---

## 五、阅读代码时的注意事项

- `README.md` 与 `docs/protocol.md` 部分内容滞后于 v0.3.0 代码：协议帧实际已有 **10 种**（0x01–0x0a，含候选/替换/两阶段提交），MIME 候选表已**改为 MP4/H.264 优先**；最新变更以 `docs/playlist-broadcast.md` 与 `docs/release-notes-v0.3.0.md` 为准。
- `BroadcastVideo.vue` 中构造 `Blob` 时仍标注 `type: 'video/webm'`（在 `handleDataPushed` 与 `p2pOnMedia` 回调处），而 `sourceOpen()` 用 `mimeType` 建 `SourceBuffer`；MP4 流下这个 Blob 类型属于残留标注。
- `src/main/p2p.js` 集中承载了多轮规模实验的开关（`P2P_REPLACE`、`P2P_CAPACITY`、`P2P_HOP_MODE`、`P2P_ANCESTOR_GUARD` 等），是理解协议演进的关键文件。
