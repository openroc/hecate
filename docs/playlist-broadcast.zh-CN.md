# 本地视频轮播直播

## 本文覆盖什么

hecate 的一种新直播源：主播不打开摄像头，而是把本地目录下的视频文件连续轮播，
并作为普通直播流推给房间。

本文是该功能的**设计**。标注 *measured* 的结论都是在这台机器的真实 Electron 45 上
实测得到的；标注 *unverified* 的部分集中列在[§10](#10-仍未验证的部分)，
不得当作已证实的结论。

---

## 1. 目标与非目标

### 目标

主播开播时可以选择「本地轮播」而不是「摄像头」。随后：

1. 枚举用户选定目录（例如 `S:/share`）下的视频文件；
2. 连续播放这些文件，**流不中断**；
3. 把合成后的画面 + 声音推给房间，走的还是现有直播链路；
4. 直播中一直显示当前在播哪个文件。

摄像头路径必须保持现在的行为不变。

### 非目标

- 不在宿主机上转码。文件由 Chromium 解码，再由 `MediaRecorder` 重新编码成 WebM，
  和摄像头帧走同一条路。
- 不支持播放列表文件格式（`.m3u` / `.pls`）。**目录本身就是播放列表**。
- 不做多文件音频交叉淡入淡出。
- 不改动 `src/main/webm.js`（见[§9](#9-与现有-webm-链路的兼容性)）。

---

## 2. 架构总览

```
┌──────────────────────────── 主进程 ───────────────────────────┐
│                                                                │
│  media-source.js  （新增）                                     │
│    ├─ ipc 'media:pickDirectory'  → dialog.showOpenDialog       │
│    ├─ ipc 'media:listDirectory'  → 扫描 + 排序 + 分配 id       │
│    └─ protocol 'hecate-media://' → 提供文件字节                 │
│         · Range 请求（206）                                     │
│         · Access-Control-Allow-Origin: *                        │
│         · id → 绝对路径查表（URL 里不含路径）                   │
│                                                                │
│  index.js  （小改）                                             │
│    └─ registerSchemesAsPrivileged('hecate-media')              │
│                                                                │
│  webm.js  （不动）                                              │
└──────────────────────────────┬─────────────────────────────────┘
                               │ preload 桥接
┌──────────────────────────────┴─────────────────────────────────┐
│                            渲染层                              │
│                                                                │
│  lib/playlist.js  （新增）                                     │
│    class PlaylistPlayer                                        │
│      ├─ <video> 解码器（隐藏，crossorigin=anonymous）           │
│      ├─ AudioContext → MediaElementSource →                    │
│      │      MediaStreamAudioDestinationNode  → 音轨             │
│      ├─ <canvas>  → captureStream(30)        → 视频轨          │
│      ├─ Worker 定时器 → drawImage 循环（不用 rAF）              │
│      └─ 切换 / 跳过 / 循环逻辑                                  │
│                                                                │
│  components/BroadcastVideo.vue  （改）                          │
│    ├─ 源选择（摄像头 | 本地轮播）                               │
│    ├─ 目录选择 + 文件列表                                       │
│    └─ 直播中显示「正在播放」标签                                │
│                                                                │
│  lib/i18n.js  （改）→ 新增中英键                                 │
└────────────────────────────────────────────────────────────────┘
```

合成出的 `MediaStream`（canvas 视频轨 + WebAudio 音轨）交给 `BroadcastVideo.vue` 里
**现有的** `MediaRecorder`。下游全部不动：分片发布、P2P 传输、WebM 分帧器、
观众端 `MediaSource`。

---

## 3. 本设计所依据的实测事实

探针在 `.smoke/fileprobe/` 下（已被 git 忽略）。环境：Electron 45.8.2 /
Chromium 156.0.8078.159 / Windows；素材 `S:/share/八仙.mp4`
（H.264 High / AAC，1920×810，25 fps，2 小时 24 分，2.3 GB），切成两段 10 秒测试片。

| 编号 | 问题 | 结果 | 对设计的影响 |
|---|---|---|---|
| P1 | 渲染层到底能不能解码本地文件？ | 能。`probe://` 自定义协议 + `Range` → `206`，`Content-Range: bytes 0-1023/7533966`，`ACAO: *`；H.264/AAC MP4 解出 1920×810。 | 文件访问层用「自定义协议 + Range」。 |
| P2 | canvas 会不会被本地文件污染？ | 不会。因为响应带 `ACAO: *` 且元素带 `crossorigin="anonymous"`，`getImageData` 拿到了非零像素。 | `canvas.captureStream()` 的输出可以重新编码。 |
| P3 | 录制中切换源文件，`MediaRecorder` 会不会断？ | 不会。22 个分片 / 1.29 MB，轨道 `live`，无 `recorder.error`，新文件到 `readyState 4`。 | **recorder 绝不能重建。** 切文件只改 `video.src`。 |
| P4 | 同样切换下，WebAudio 音轨会不会死？ | 不会。切换前后 `audioTrackState` 都是 `live`，`AudioContext` 是 `running`。 | 整个直播共用一个 `MediaElementSource` 节点、一条音轨。 |
| P5 | 产出的 WebM 真的能解码吗？ | 能。`ffprobe` 读出 VP9 640×360（混音那份还有 Opus 48 kHz 立体声）；`ffmpeg -f null -` 报 **0 个真实解码错误**。 | 观众端 `SourceBuffer` 拿到的是合法 WebM。 |
| P6 | 混流里有声音吗？ | 有。`volumedetect` → `mean_volume -25.7 dB`、`max_volume -9.7 dB`。 | 声音真的上了线。 |
| P7 | `element.muted` / `element.volume = 0` 对音频图做什么？ | **两个都会把音频图静音**（峰值 0，未静音时 0.1297）。 | 绝不要静音或把音量设 0 的**解码器**元素。本机静音要靠不连接 `ac.destination` —— 见[§6.3](#63-音频)。 |
| P8 | 窗口在后台时流还转吗？ | 转，但驱动方式有讲究。窗口转后台后 `requestAnimationFrame` 从 57.6 掉到 22.1 fps；`setInterval` 和 **Worker** 定时器稳在 **30.1 fps**。窗口真正 `hidden` 时，Worker 驱动的循环画出 **30.2 fps**，产出 **3 分片/秒 / 129 KB/s**，产物文件含 **241 帧**，且 `videoPaused: false`。 | 用 **Worker** 定时器驱动 canvas，不要用 `rAF`。 |
| P9 | 录下来的产物字节合法吗？ | 合法。`switch-continuous.webm`（1.29 MB）、`audio-across-switch.webm`（1.47 MB）、`hidden-auto30.webm`（976 KB）、`manual-frames.webm`、`hidden-frames.webm` 都能被 `ffprobe` 解析；只有第一轮那两个文件是坏的（7 字节，base64 走 IPC 被截断，已改成传 `Uint8Array` 修好）。 | 探针的 IPC 传输已修复；生产环境走正常分片路径。 |

### 这些实测对设计的意义

最关键的是 **P3 + P4 合起来**：只要 `MediaRecorder` 和 `MediaElementSource` 节点
**整个直播只创建一次**，源文件怎么切都不会让视频轨或音轨死掉。这和摄像头功能早就撞到
的约束是同一条（"`MediaRecorder` 没有 `replaceTrack`，直播中不能重建"），轮播方案
只是恰好永远不重建任何东西。

---

## 4. 主进程：`src/main/media-source.js`（新增）

### 4.1 目录选择与枚举

两个 IPC 入口：

| IPC | 参数 | 返回 |
|---|---|---|
| `media:pickDirectory` | – | `{ ok, dir }` —— `dialog.showOpenDialog({ properties: ['openDirectory'] })`。用户取消 → `{ ok: false, cancelled: true }`。 |
| `media:listDirectory` | `{ dir }` | `{ ok, dir, files: [{ id, name, path, size }] }` |

`media:listDirectory` 同时接受**手输路径**（例如 `S:/share`），不强迫用户走文件对话框。
主播面板上给一个输入框加一个「浏览」按钮。

枚举规则：

- 扩展名白名单：`mp4 m4v mkv webm mov avi flv wmv mpg mpeg ts m2ts`。
- 只取普通文件，深度 1（不递归 —— 电影目录是平的，递归会让 UI 行为不可预期）。
- 按名称**自然排序**（`第2部` 排在 `第10部` 前面），不是字典序。
- 每个文件分配一个短的不透明 `id`（自增计数器转 base36）。id → 绝对路径的映射只存在
  主进程里。

### 4.2 `hecate-media://` 协议

注册方式：

```js
protocol.registerSchemesAsPrivileged([{
  scheme: 'hecate-media',
  privileges: {
    standard: true, secure: true, supportFetchAPI: true,
    stream: true, bypassCSP: true, corsEnabled: true,
  },
}])
```

`registerSchemesAsPrivileged` **必须在模块加载时调用**，即 `app.whenReady()` 之前，
否则 Electron 会抛错。因此 `src/main/index.js` 只多一行顶层调用。

`protocol.handle('hecate-media', …)` 提供 `hecate-media://f/<id>`：

- 用 id 查表得到绝对路径；id 不存在 → `404`。
- 响应带 `Content-Type: video/mp4`（或 `application/octet-stream`）、
  `Accept-Ranges: bytes`、`Access-Control-Allow-Origin: *`。
- 支持 `Range`，返回 `206` + `Content-Range` —— 必须支持，2.3 GB 的文件要能 seek，
  而且不能整块读进内存。
- **URL 里永远不含文件系统路径。** 没有用户提供的路径可穿越。这是有意为之：
  id 查表让目录穿越、`..` 序列、软链接/junction 逃逸在结构上不可能发生，
  而不是靠黑名单过滤。

id 表**不在每次枚举时清空**。原设计是「换了目录就清空」，实测发现这条规则有副作用：
渲染层只要再枚举一次别的目录（例如用户点「重新扫描」），正在播放的那个文件的 id 就失效了，
解码器立刻报错 → 整场轮播中断。改成的规则是：**id 一旦发出就一直有效**，
直到显式调用 `clearDirectory()`（停止轮播时）。id 是不透明的、只指向「用户明确列出来过」
的文件，留着不会越权。同一个目录重复枚举则沿用旧 id（`pathIndex` 查表）。

### 4.3 为什么不用 `file://`，也不关 `webSecurity`

- `file://` 给渲染层的是不透明 origin，会污染 canvas，
  `canvas.captureStream()` 的结果就没法重新编码（P2）。
- `webSecurity: false` 会把整个应用的同源策略一起关掉。

自定义协议保持 `webSecurity` 开启，同时仍然拿到 origin-clean 的 canvas（P2）。

---

## 5. 渲染层：`src/renderer/lib/playlist.js`（新增）

一个类负责轮播这一侧的全部事情。

```js
class PlaylistPlayer {
  // --- 生命周期 ---
  async load(files)          // 接收枚举结果并保存
  async start()              // 建图、启动解码器，返回 MediaStream
  stop()                     // 拆掉一切
  // --- 播放控制 ---
  async playFile(index)      // 把解码器指向某个文件并开始播
  next() / skip()            // 手动控制
  // --- 事件 ---
  onFileChange(cb)           // (name, index, total) → UI
  onError(cb)                // (code, detail) → UI
}
```

### 5.1 两个媒体元素，别搞混

这里有**两个** `<video>` 相关的源，弄混是最容易踩的坑：

| 元素 | 用途 | `muted` / `volume` |
|---|---|---|
| **解码器** `<video>`（隐藏） | 解码本地文件 | **绝不静音、绝不把音量设 0**（P7） |
| **舞台** `<video>`（现有，在 `BroadcastVideo.vue`） | 给主播看合成画面 | 可以随意静音 —— 它本身不带音频 |

静音**解码器**会掐掉整场直播的声音（P7）；静音**舞台**元素则毫无影响。

解码器元素要加 `crossorigin="anonymous"`，这样响应的 `ACAO: *` 才能保证 canvas 不被
污染（P2）。

### 5.2 画面链路

```
解码器 <video>  ──drawImage──▶  <canvas>  ──captureStream(30)──▶  视频轨
```

- canvas 尺寸：固定输出分辨率，默认 **1280×720**，源画面等比缩放内切（letterbox）。
  摄像头路径保持自己的 600×300。
- 用 `captureStream(30)` 的**自动**模式，不用 `captureStream(0)` + `requestFrame()`。
  两者都实测可用。**注意**：自动模式的容器帧率元数据未必「好看」——
  实测两份产物（自动模式与手动 `requestFrame`）的 `r_frame_rate` 都是 `1000/1`（可变帧率），
  所以**判断帧率要看「录制窗口内的实际帧数」，不要看这个字段**。
  实测：15 秒录制窗口产出 **422 帧 ≈ 28 fps**（画布由 Worker 按 30 fps 驱动）。
- **绘制循环由 `Worker` 定时器驱动，不用 `requestAnimationFrame`。**
  P8：窗口转后台后 `rAF` 掉到约 22 fps，Worker 定时器则稳在 30 fps，
  窗口真正隐藏时也能持续喂饱编码器。

### 5.3 音频

```
解码器 <video> ──createMediaElementSource──▶ node
                                                ├─▶ MediaStreamAudioDestinationNode ──▶ 音轨
                                                └─▶（可选）ac.destination
```

- `MediaElementAudioDestinationNode` 给出一条 live 音轨，源文件切换后依然是 live（P4）。
- 如果主播本机不想听到电影声音，就**不要**把 node 连到 `ac.destination` —— 不连，
  声音就只进直播流。（P5/P6 确认混音文件里有可听的 Opus；「本机静音」这一点来自
  「没连 `ac.destination`」，仍需端到端复测。）
- 如果希望本机也出声，就经一个 `GainNode` 连接，这样可以单独实现「静音预览」开关，
  而不用碰解码器元素。

### 5.4 轨道拼装

```js
const mixed = new MediaStream([
  ...canvasStream.getVideoTracks(),
  ...audioDest.stream.getAudioTracks(),
])
```

`mixed` 就是 `BroadcastVideo.vue` 里交给 `new MediaRecorder(mixed, …)` 的那个流。

---

## 6. 直播流程

### 6.1 选择源

开播前，工具条上多一个源选择器：

```
[ 摄像头 ▾ ]   ← 现有设备下拉框，不变
[ 本地轮播 ]   ← 新增
```

选「本地轮播」后展开一个面板：

- 路径输入框（预填上次用的目录，例如 `S:/share`）+ 「浏览」按钮；
- 枚举出的文件列表，带大小和总数；
- 将会播放的文件数量。

选「摄像头」则收起面板，恢复现在的行为。

摄像头与轮播**互斥**：选一个就重置另一个。轮播路径**完全不调用 `getUserMedia`**，
所以用轮播的主播**不需要摄像头权限**。

### 6.2 开播

```js
// BroadcastVideo.vue 内
if (this.sourceMode === 'playlist') {
    stream = await this.playlist.start()      // 合成 MediaStream
} else {
    stream = await tryGetUserMediaStream(...)  // 不变
}
const recorder = new MediaRecorder(stream, {
    mimeType: self.mimeType,                   // 不变：pickBroadcastMimeType()
    videoBitsPerSecond: this.videoBitrate,     // 摄像头 256000，轮播 1_500_000
    audioBitsPerSecond: 128000,
})
recorder.start(300)                            // 不变
```

`mimeType` 继续用 `pickBroadcastMimeType()`，保证主播端和所有观众端算出同一个
`video/webm;codecs=vp9,opus` —— 这是现有「录制端与播放端必须共用同一个 MIME 串」的规则。

码率按源区分，因为 256 kb/s 是给 600×300 摄像头预览选的，用在 1280×720 的电影上会很难看。

### 6.3 切换行为

触发条件：解码器元素触发 `ended`，或用户按「跳过」。

```
ended
  └─▶ canvas 涂黑（过渡帧）
  └─▶ 解码器.src = 下一个文件; 解码器.load()
  └─▶ 等 'loadeddata' → canvas 保持黑色，绘制恢复
  └─▶ 解码器.play()
  └─▶ emit onFileChange(name, index, total)
```

- **绝不碰 `MediaRecorder`。** 这正是重点（P3）。
- 音轨持续存活（P4）；新文件的声音一解码出来就接上。切换点有一小段静音 ——
  这是把两个文件首尾相接的固有代价，对电影轮播可以接受。
- 如果 `play()` 被拒（自动播放策略），回退路径：
  非静音尝试 → 等用户手势 → 重试；仍失败则 `err.playlistAutoplay` 并跳到下一个文件。
  *这条路径还没在真实应用上跑过，见[§10](#10-仍未验证的部分)。*

### 6.4 循环

播放列表到头回到开头。顺序就是[§4.1](#41-目录选择与枚举)里的自然排序枚举顺序。
「随机播放」明确**不在**首版范围内。

### 6.5 结束直播

`closeBroadcast()` 现在已经会停 recorder、等在途发送、然后清理流。轮播再加一步：
`playlist.stop()` 释放解码器元素、关闭 `AudioContext`、清空主进程里的 id 表。
现有 `MediaRecorder` 的收尾顺序不能变 —— 最后一片必须冲出去。

---

## 7. 错误处理

| 情况 | 行为 | i18n 键 |
|---|---|---|
| 目录不存在 / 读不了 | 列表为空，面板内联提示 | `err.playlistFolderUnreadable` |
| 目录里没有视频文件 | 内联提示，禁用开播按钮 | `err.playlistEmptyFolder` |
| 某个文件解码失败 | 跳过它，计数，在状态行显示 | `err.playlistFileFailed` |
| **所有**文件都解码失败 | 停止直播并报错 | `err.playlistAllFailed` |
| 播到一半文件被删 | 同「解码失败」 | `err.playlistFileFailed` |
| `play()` 被自动播放策略拒 | 提示需要用户手势，然后重试一次 | `err.playlistAutoplay` |
| 主进程 IPC 报错 | 通用错误提示 | `err.playlistFailed` |

解码失败的文件是**跳过，不是致命** —— 30 个文件的目录里坏一个，不能因此结束直播。
只有「全部失败」才停。

---

## 8. UI 与 i18n

新增键，**中英**两份表都要加
（`src/renderer/lib/i18n.js` 的两张表必须逐键对齐；当前各 189 个键）：

```
bv.source                 bv.sourceCamera       bv.sourcePlaylist
bv.pickFolder             bv.browseFolder       bv.folderHint
bv.playlistEmpty          bv.playlistFiles      bv.playlistSelected
bv.nowPlaying             bv.playlistSkip       bv.playlistEmptyHint
bv.localMonitor           bv.localMonitorOn     bv.localMonitorOff
bv.audioOutput            bv.audioOutputAuto
err.playlistFolderUnreadable  err.playlistEmptyFolder  err.playlistFileFailed
err.playlistAllFailed         err.playlistAutoplay     err.playlistFailed
err.audioOutputGone
```

轮播直播时，工具条显示当前文件名和进度的标签，紧挨着房间号标签：

```
[ 八仙.mp4  1/3 ]   [ room-1234 ]
```

主播还能按「跳过」跳到下一个文件，不必停播 —— 这条**已接线**（见 §18）：
直播中舞台左下角有一块「轮播控制」面板，标题行可折叠，里面是全部文件的可点列表
（点哪一行就切到哪个文件）和一个「跳过」按钮。

```
[ 轮播控制   点文件直接跳转，「跳过」播下一个        ▾ ]
[ 正在播：八仙.mp4                              [ 跳过 ] ]
[ 1  八仙.mp4   12.4 MB ]
[ 2  clipB.mp4    8.1 MB ]
[ 3  clipC.mp4    9.7 MB ]
```

新增的三个键（同样中英两表都加）：

```
bv.playlistLiveTitle          bv.playlistPickHint
err.playlistSwitchFailed
```

---

## 9. 与现有 WebM 链路的兼容性

**不改 `src/main/webm.js`。**

`WebMFramer` 按 Cluster 边界重新切分 `MediaRecorder` 的输出，好让迟到进房的人先拿到
初始化段、再拿到从关键帧开始的连续字节。轮播产出的东西来自**同一个** `MediaRecorder`、
**同一个** MIME 串，唯一区别是画面内容在文件边界处变了。Cluster 边界和关键帧位置是
VP9 编码器决定的，与源无关，所以分帧器的假设依然成立。

观众端同理：`sb.mode = "sequence"` 和现有的 `appendBuffer` 队列照常工作，因为字节流
仍然是**一条连续的 WebM 流**。源切换只是「画面变了」。

**这个文件当前有并行工作流在改。本设计不碰它，实现时也不许碰。**

---

## 10. 仍未验证的部分

以下是开放项，探针没有覆盖，**不得**当作已证实：

1. **切文件时观众端的端到端连续性 —— 已实测（等价链路）。结论：现有 WebM 链路在 Chromium 156 上
   **不可靠**（录制器冷启动必然产生大空档，卡不卡取决于产物内部结构）；MP4/fMP4 路线**稳定通过（12/12 轮）**。**
   - **WebM 侧**：用产品真实路径（真实 `playlist.js` → `captureStream` → `MediaRecorder`）重复录制多轮。
     每组实验的**第 1 轮（录制器冷启动）都卡死**：只呈现 9–11 帧、停在 0.31–0.33 s；
     同一进程内第 2–6 轮正常：呈现 256–265 帧，颜色时间线跨过 3 次文件切换。
     共 **4 组独立实验**（VP9 合成素材 2 组、VP8 合成素材 1 组、VP9 真实素材 1 组）都是这个形态。
   - 那 5 轮「能播」同时说明**「WebM 一定播不出画面」这个说法是错的** —— 同一份代码、同一台机器，
     同一容器，有时能播有时卡。
   - 能不能播取决于产物里**视频轨开头有没有大空档，以及该空档是否横跨 cluster 边界**
     （判据在 **38 个样本上零反例**，见 §13「观众端放不动的根因」）。冷启动的空档由 `MediaRecorder`
     的编码器预热产生，**产品控制不了** ⇒ 这条链路不可靠，且**不是调码率/帧率能解决的**。
   - **MP4/fMP4 侧**：合成素材 6/6 轮正常（呈现 230–257 帧）、真实素材（1920×810）6/6 轮正常，
     颜色时间线跨过 3 次切换点，无 SourceBuffer 报错。详见 §13「MP4/fMP4 路线实测」。
2. **长文件行为。** `S:/share/八仙.mp4` 是 2 小时 24 分 / 2.3 GB，探针用的是 10 秒片段。
   需要跑 30 分钟，确认内存平稳、分片稳定在 3 片/秒、解码器时钟与编码器时钟不累积漂移。
3. **真实应用里切换后 `play()` 的自动播放策略**。
4. **切换点的音画同步。** 音轨跨切换保持 live（P4），但边界处产生的偏移没测过。
5. **编码开销已量化（两轮独立测量，口径已统一）。** 同口径对照（产品真实路径、同一台机器、
   录制段与播放段分开测，源片相同）：
   - **真实素材（1920×810）**：MP4/H.264 录制段 **≈0.41 核**（gpu-process ≈0.27 / renderer ≈0.11
     → **硬件编码**）；VP9 录制段 **≈0.99 核**（renderer ≈0.82 → **软件编码**）。
     观众端解码播放段：MP4 ≈0.46 核 vs VP9 ≈0.64 核。
   - **合成小素材**：MP4 ≈0.39 核 vs VP9 ≈0.51 核。
   ⇒ 换成 H.264 后总占用降约 **0.58 核**，**渲染进程负载降约 87%**（0.82 → 0.11 核）。
   完整数据见 §13「编码开销与 GPU 加速」。
   **跨运行时复测（Chrome 159）**：同机同日用普通 Chrome 159.0.8154.112 复跑，
   MP4 录制段 ≈0.40 核（renderer ≈0.10 / gpu ≈0.26）、VP9 ≈0.94 核（renderer ≈0.81）
   —— 与 Electron 45（Chromium 156）几乎一致 ⇒ **换浏览器版本不改变结论**。见 §13「平台与版本覆盖实测」。
   **注意：这些旋钮（降分辨率/降帧率/换 VP8）只对 WebM 容器有意义；由于第 1 条已实测 WebM 链路不可靠，
   它们救不活现有链路 —— 降本要靠换成 MP4/fMP4 + H.264（硬件编码）。**
6. **GPU 加速：只有 H.264 / HEVC 有硬件编码器，本机没有 VP9 / VP8 / AV1 的。**
   `chrome://gpu` 官方口径 `Video Encode: Hardware accelerated`，但编码能力表只列 h264 与 hevc
   —— 与硬件一致（GTX 1080 / Pascal 的 NVENC 只有 H.264 和 HEVC）。
   **因此现有 VP9/WebM 链路无法靠 GPU 加速编码。** H.264 走硬件编码时录制段只要 ≈0.41 核
   （负载从 renderer 转移到 gpu-process），且 `MediaSource` 认 H.264-in-MP4（见第 9 条）。
7. **真实目录扫描已在真机跑过**：`S:/share` 扫出 1 个文件（`八仙.mp4`），
   坏目录返回 `stat failed: ENOENT`。但「成千上万个文件」的扫描性能仍未测（见第 9 条）。
8. **确认不连接 `ac.destination` 真的让主播本机静音**，同时流里的音频还在。
9. **换成 MP4/fMP4 以启用硬件编码 —— 已实测，路线可行且稳定（12/12 轮通过）。**
   Chromium 156 的 `MediaRecorder` 能直接产出 `video/mp4;codecs=avc1.42001f,mp4a.40.2`，
   产物是 moov 在头的分片 MP4（fMP4）；观众端 `MediaSource` 三种模式都连续出帧并跨过切换点，
   编码负载落在 gpu-process = 硬件编码。重复性：合成素材 6/6 轮、真实素材 6/6 轮均正常播放。
   详见 §13「MP4/fMP4 路线实测」。
   **产品侧接线本轮已完成**：MIME 候选表（MP4 排首位）、WebM 分帧器 → 容器感知分帧器、
   两端 mime 一致性、fMP4 的迟到观众补发（`ftyp + moov` + 从最近关键帧 `moof` 起）都已落地，
   并在真机上跑通了 WS 与 P2P 两条链路（见 §13「产品接线与端到端实测」）。
   另外 **MP4 的分片粒度 / 端到端延迟未测**：实测 MP4 约 2.2 s/片（WebM 约 0.3 s/片）。
10. **成千上万个文件的目录**下扫描性能。
11. **平台与版本覆盖 —— 部分实测（详见 §13「平台与版本覆盖实测」）。**
    - **macOS 的 MP4 支持：录制端 OK，观众端不稳。**
      macmini（macOS 12.7.6 / Intel Iris / Chrome 150）上 `MediaRecorder` 能录出
      1.9 MB / 8.94 s 的 H.264 fMP4，`chrome://gpu` 报 `Video Encode: Hardware accelerated`。
      但 ① **音频编码器平台不同**（Windows 写 AAC、macOS 写 Opus），写死
      `avc1.42001f,mp4a.40.2` 在 macOS 上必失败；② 观众端逐片 append 时
      **Chrome 的 demuxer 会间歇性丢 fragment**，`buffered` 断成两段 → 观众卡住
      （文件本身是好的：ffprobe 251 帧、无时间轴空洞）。
      ⇒ **MP4 路线在 macOS 上还不能算「已验证」。**
    - **Chrome 158+ 的 D3D12 硬件编码路径：本机测不了（不是没测，是测不了）。**
      `chrome://gpu` 显示 Chrome 自己套用了 workaround
      `disable_d3d12_video_encoder`（*Disable D3D12 video encoder on Windows versions older 11 24H2*），
      本机是 Windows 10 22H2 ⇒ **D3D12 视频编码路径在本机根本没有启用**。
      能证明的只有「硬件编码仍然成立」（Chrome 159 上 MP4 录制段 ≈0.40 核、负载在 gpu-process）。
      **验证 D3D12 路径本身需要 Windows 11 24H2 及以上 —— 本条仍然开放。**
    - 附带结论：**WebM 的冷启动卡死在独立 Chrome 159 上照样复现**（第 1 轮 STALL、第 2–6 轮 PLAY），
      而在 macOS 的 Chrome 150 上 **6/6 轮全 PLAY，未复现** ⇒ 该故障目前只在 Windows 上观察到。

---

## 11. 实施步骤

每一步都可独立验证。

| 步骤 | 内容 | 验证方式 |
|---|---|---|
| 1 | `src/main/media-source.js`：id 表、`media:listDirectory`、`media:pickDirectory`、带 Range 的 `hecate-media://`；在 `index.js` 里注册协议。 | IPC 返回文件列表；Range 请求返回 `206`。 |
| 2 | `src/renderer/lib/playlist.js`：解码器元素、`MediaElementSource` → destination node、canvas + `captureStream(30)`、**Worker 驱动**的绘制循环。 | 独立探针页：合成流里有一条 live 视频轨和一条 live 音轨。 |
| 3 | 切换与循环逻辑、黑色过渡帧、跳过处理。 | 跨切换录制产出连续分片且无 `recorder.error`（复跑 P3）。 |
| 4 | `BroadcastVideo.vue`：源选择、目录面板、文件列表、「正在播放」标签、按源区分码率、`closeBroadcast` 里拆解。 | 打包应用里手工过一遍 UI。 |
| 5 | `i18n.js`：新增中英键。 | 两张表键集一致（当前各 135，这里 +18）。 |
| 6 | 端到端：主播跑轮播，观众进房，切换点实时发生。 | 观众端跨切换继续播，`videoerror` 不出现。 |
| 7 | 长跑（≥30 分钟）真实 2 小时 24 分文件。 | 内存平稳，稳定 3 片/秒，观众端不卡。 |

第 1–3 步可以用一个独立探针页验证（`.smoke/fileprobe/` 已经用了这个模式），
不需要完整应用。

---

## 12. 涉及的文件

| 文件 | 改动 |
|---|---|
| `src/main/media-source.js` | **新增** —— 目录枚举 + `hecate-media://` |
| `src/main/index.js` | **改** —— 一行 `registerSchemesAsPrivileged`，require 新模块 |
| `src/preload/preload.js` | **改** —— 暴露 `mediaPickDirectory` / `mediaListDirectory` |
| `src/renderer/lib/playlist.js` | **新增** —— `PlaylistPlayer` |
| `src/renderer/components/BroadcastVideo.vue` | **改** —— 源选择、目录面板、正在播放标签、拆解 |
| `src/renderer/lib/i18n.js` | **改** —— 新增中英键 |
| `src/main/webm.js` | **不动**（并行工作流） |

---

## 13. 实施记录（第 1–3 步）

§11 的第 1–3 步已实施，并在真实 Electron 45.8.2 上跑过。
本轮另外补做了 §10 第 5 条的**编码开销量化**与**GPU 加速可行性**勘察，
并**实测了 §10 第 1 条与第 9 条**（观众端跨切换连续性、MP4/fMP4 路线）—— 见本节末尾三个小节。

### 现在有什么

| 部分 | 位置 | 说明 |
|---|---|---|
| 枚举 + id 表 + 协议 | `src/main/media-source.js` | `listDirectory()`、`pickDirectory()`、`clearDirectory()`，以及带 Range 的 `hecate-media://f/<id>`。 |
| 协议注册 | `src/main/index.js` | 模块级 require（让 `registerSchemesAsPrivileged` 在 ready 之前跑），并在 `app.whenReady()` 里、`createWindow()` 之前调 `installMediaProtocol()`。 |
| IPC 桥 | `src/preload/preload.js` | `mediaPickDirectory()` / `mediaListDirectory(dir)`。 |
| 播放器 | `src/renderer/lib/playlist.js` | `PlaylistPlayer`：隐藏解码器、`MediaElementSource` → `MediaStreamAudioDestinationNode` + 零增益本机监听支路、1280×720 画布、`captureStream(30)`、**Worker 驱动**的绘制循环、切换 / 循环 / 跳过、黑色过渡帧、解码失败跳过、单文件 15 秒加载超时。 |

第 4 步（`BroadcastVideo.vue` UI）和第 5 步（i18n 新键）**尚未实施**。

### 真机实测到什么

探针装置在 `.smoke/playlist/`（被 gitignore）。它复用**产品真实模块**：探针 `main.js` require 真实的
`src/main/media-source.js`，探针页 import 真实的 `src/renderer/lib/playlist.js`，探针 preload 包装真实的
`src/preload/preload.js` —— 避免「探针对、产品代码错」的假阳性。探针页用本地 HTTP 服务加载，
因为 `file://` 页面不能做 ESM import。

- `media:listDirectory` → 4 个文件，自然排序 `broken.mp4, clipA.mp4, clipB.mp4, clipC.mp4`；
  `S:/share` → 1 个文件；坏目录 → `{ ok: false, error: 'stat failed: ENOENT' }`。
- Range 请求 → `206`，`Content-Range: bytes 0-1023/538444`，`Content-Length: 1024`，
  `ACAO: *`，`content-type: video/mp4`；未知 id → `404`。
- `broken.mp4` → `playlistFileFailed`（跳过，不致命），随后正常播 `clipA`。
- 自动切换 `clipA → clipB → clipC`；`skip()` 立即切换；`playFile(files.length)` 回绕到 index 0。
- 合成流两条轨道全程 `live`，`AudioContext` 状态 `running`，画布中心 64×64 采样
  4096/4096 非零（`getImageData` 未抛 → 画布未被污染）。
- 录制产出 45 分片 / 2,661,740 B，无 `recorder.error`，MIME `video/webm;codecs=vp9,opus`。
- 产物校验：`ffprobe -count_frames` → VP9 1280×720，422 帧；`ffmpeg -f null -` → 真实解码错误 0 行；
  `volumedetect` → `mean_volume -30.1 dB`、`max_volume -14.7 dB`。
- `npm run build` 成功（21 modules）；`electron .` 启动 20 秒，日志出现
  `media-source: protocol hecate-media:// installed`，新模块无异常。

### 编码开销与 GPU 加速（本轮实测）

**测量装置**：仍在 `.smoke/playlist/`。外部采样器（`run-cpu2.ps1`）每秒采一次进程累计 CPU，
按 `Win32_Process` 命令行里的 `--type=` 把 Electron 进程分成 browser / renderer / gpu-process / utility，
再和探针写的阶段边界（`out\phases-<tag>.log`，墙钟 epoch ms）对齐，得到「每个阶段的总占用（核）」
和「分进程归属（核）」。单位是**占用的逻辑核数**（本机 40 核），1.0 核 = 一个核跑满。
探针页复用真实的 `playlist.js`，编码走的是产品同一条路径（canvas → `captureStream` → `MediaRecorder`）。

**（1）产品路径的真实构成**（VP9，1280×720@30，源 1920×810）

| 阶段 | 占用核数 | 含义 |
|---|---|---|
| `p1_idle` | 0.243 | 空闲 |
| `p2_decode_only` | 0.164 | 只解码，不绘制不录制 |
| `p3_draw720_norec` | 0.178 | 解码 + letterbox 缩放 + 画布绘制 |
| **`p4_draw720_rec`** | **1.114** | **产品真实路径：加 MediaRecorder(VP9)** |
| `p5_draw360_rec` | 0.460 | 同上但输出 640×360 |
| `p6_draw810_noscale` | 0.223 | 1920×810 原尺寸绘制，不缩放 |
| `p11_draw720_rec_hidden` | 1.069 | 同 `p4`，但窗口最小化 |

- `p4 − p3 = +0.936 核` → 几乎全部开销就是 VP9 **软件编码**。
- `p3 − p2 = +0.014 核` → 解码 + 缩放 + `captureStream` 几乎免费（解码走 NVDEC、缩放走 Skia Ganesh GL，本来就在 GPU 上）。
- `p6 − p3 = +0.045 核` → 不缩放、直接画 1920×810 反而**多** 0.045 核，说明瓶颈不在缩放/像素搬运。
- `p11 − p4 = −0.045 核` → 窗口最小化**不**省 CPU（Worker 定时器照跑，符合 §5.2 的设计）。

**（2）后端判定：看负载落在哪个进程，不看 API 返回值**

`VideoEncoder.isConfigSupported(..., {hardwareAcceleration:'prefer-hardware'})` 返回 true
**不代表**实际选了硬件编码器；`MediaRecorder.isTypeSupported` 返回 true 同理。真正的判据是
「负载落在哪个进程」：软件编码在 renderer 里烧 CPU，硬件编码会转移到 gpu-process。

| 轮次 | 编码 | 总核数 | renderer | gpu-process | browser | utility |
|---|---|---|---|---|---|---|
| r3-s1 | VP9 720p30 | **1.099** | **0.871** | 0.174 | 0.047 | 0.007 |
| r3-s2 | H.264(avc1) 720p30 | **0.408** | 0.132 | **0.245** | 0.030 | 0.001 |
| r3-s3 | VP9 360p30 | 0.460 | 0.336 | 0.095 | 0.028 | 0 |
| r3-s4 | H.264 360p30 | 0.323 | 0.159 | 0.112 | 0.052 | 0.001 |
| r3-s5 | VP9 720p15 | 0.615 | 0.526 | 0.054 | 0.031 | 0.005 |
| r3-s6 | WebCodecs avc prefer-hardware | 0.487 | 0.153 | 0.269 | 0.060 | 0.005 |
| r3-s7 | WebCodecs avc prefer-software | 0.444 | 0.322 | 0.105 | 0.017 | 0 |
| r3-s8 | WebCodecs vp9 prefer-software | 0.968 | 0.820 | 0.114 | 0.028 | 0.006 |
| r3-s9 | WebCodecs vp9 prefer-hardware | — | — | — | — | — |
| u1-u1 | **H.264-in-WebM** 720p30 | **0.393** | 0.090 | **0.293** | 0.103 | 0.021 |
| u1-u2 | HEVC(MP4) 720p30 | **0.381** | 0.069 | **0.269** | 0.038 | 0.005 |
| u1-u3 | AV1(MP4) 720p30 | **1.629** | **1.502** | 0.091 | 0.033 | 0.002 |
| u1-u4 | VP8-in-WebM 720p30 | 0.668 | 0.545 | 0.095 | 0.026 | 0.002 |

r3-s9 是 `supported: false`（本机没有 VP9 硬件编码器），所以那一行没有数值。

结论：VP9 路径 79%（0.871 / 1.099）的 CPU 在 renderer 进程 = 软件编码；H.264 路径 renderer 掉到 0.13、
负载搬到 gpu-process = 硬件编码。同规格差 **0.691 核**（VP9 1.099 → H.264 0.408）。

**独立复现（probe23 / 24，真实素材、录制段与播放段分开测）**：MP4/H.264 录制段 **≈0.41 核**
（renderer ≈0.11 / gpu ≈0.27），VP9 录制段 **≈0.99 核**（renderer ≈0.82）——
与上表的 0.408 / 1.099 在 0.1 核精度内一致。详见下文「重复性与 CPU 最终对照」。

**（3）本机到底支持哪些硬件编码**（`chrome://gpu` 官方口径 + WebCodecs 矩阵）

`chrome://gpu` → `Video Encode: Hardware accelerated`；但 **Video Acceleration Information → Encoding
只列 h264 与 hevc main**，没有 vp9 / vp8 / av1 —— 这与硬件一致：本机是 NVIDIA GTX 1080（Pascal，GP104），
NVENC 只有 H.264 与 HEVC。（同页还可见 `GL_RENDERER = ANGLE (NVIDIA GeForce GTX 1080 … Direct3D11)`、
`Driver D3D12 feature level : D3D 12.1`，但 ANGLE 本身 `supportsDx12: false`，实际走 D3D11 后端。）

| codec | prefer-hardware | prefer-software | no-preference |
|---|---|---|---|
| `vp09.00.10.08` | **false** | true | true |
| `vp8` | **false** | true | true |
| `avc1.42E01F` | **true** | true | true |
| `avc1.640028` | **true** | true | true |
| `hev1.1.6.L93.B0` | **true** | **false** | true |
| `av01.0.08M.08` | **false** | true | true |

HEVC 的 `prefer-software` 为 false 也印证了这一点：本机 HEVC 只有硬件路径。

**（4）为什么「用上硬件编码」不是改一行 MIME 就完事**

H.264 硬件编码产物确实录得出来（`video/webm;codecs=h264,opus` → ffprobe：h264 1280×720 / 339 帧 /
opus 200 帧），但观众端放不了：

| MIME | `MediaRecorder.isTypeSupported` | `MediaSource.isTypeSupported` |
|---|---|---|
| `video/webm;codecs=vp9,opus` | true | **true** |
| `video/webm;codecs=vp8,opus` | true | **true** |
| `video/webm;codecs=h264,opus` | true | **false** |
| `video/webm`（不写 codecs） | true | **false** |
| `video/mp4;codecs=hev1.1.6.L93.B0,mp4a.40.2` | true | true |
| `video/mp4;codecs=avc1.42001f,mp4a.40.2` | true | true |
| `video/mp4;codecs=av01.0.08M.08` | true | true |

用 probe8 录下来的真实产物做「观众端回放」（MediaSource → `addSourceBuffer(mime)` → `appendBuffer` → `<video>` 出帧）：

- VP9 产物：`readyState 4`、`videoWidth 1280`、`playing=true`、播到 1.95 s ✅
- VP8 产物：`readyState 4`、`videoWidth 1280`、`playing=true`、播到 1.96 s ✅
- **H.264-in-WebM 产物：连 `addSourceBuffer` 都调不出来**（`isTypeSupported=false`）❌

`src/main/webm.js` 的分帧器本身是**编码无关**的（只解析 EBML / Segment / Cluster / SimpleBlock，
不看 Tracks 里的 CodecID），所以结构上它切得动 H.264-in-WebM；卡点在观众端
`addSourceBuffer(self.mimeType)`。要吃下 H.264 硬件编码，就得把容器换成 MP4/fMP4 ——
那会同时动到 WebM 分帧器、P2P 分片格式和观众端 MediaSource，属于**架构级改动**。
**本轮已实测这条路可行**（见下文「MP4/fMP4 路线实测」：`MediaRecorder` 直接产出 fMP4，
观众端三种 MSE 模式都连续出帧并跨过切换点），但**产品侧接线尚未做**。

**（5）不改架构就能落地的降本旋钮**（WebM 容器不变，链路不变）
**⚠ 但这些旋钮救不了现有链路**：第 1 条已实测 WebM 链路**不可靠**（观众端可能永久卡死），
这些旋钮只在容器换掉之前有意义（降分辨率/降帧率/换编码都动不了簇边界）。

| 旋钮 | 总核数 | 对比产品路径 | 备注 |
|---|---|---|---|
| 现状：VP9 1280×720@30 | 1.099（r3-s1）/ 1.247（knob1-q1） | — | 软件编码 |
| **输出 640×360** | 0.460（r3-s3） | **−0.639 核** | 产物 ffprobe：VP9 640×360 / 357 帧 |
| **降到 15 fps** | 0.615（r3-s5） | **−0.484 核** | 产物 ffprobe：VP9 1280×720 / **175 帧**（≈15 fps，旋钮真实生效） |
| **VP8 代替 VP9** | 0.668（u1-u4）/ 0.758（knob1-q2） | **−0.43 ~ −0.58 核** | 同 WebM 容器；**产品真实路径实测会卡死**（probe20 第 1 轮：空档 308→737 ms 横跨簇边界，呈现 10 帧） |
| AV1 | 1.629（u1-u3） | **+0.53 核** | Chromium 只有软件 AV1，比 VP9 还贵，别用 |

**（6）本轮测量的口径与限制**

- 数值单位是「占用的逻辑核数」（本机 40 核），不是百分比；1.0 核 = 一个核跑满。
- 阶段对齐用墙钟 epoch ms，最大偏差 1.44 s（阶段本身 12.7–13.2 s），所以**只能读到 0.1 核量级**，
  不要当成亚秒精度的结论。原始 CSV / 阶段日志都归档在证据目录里。
- `kbps` 是近似值：字节数在 `rec.stop()` 之前统计，漏了最后一片 flush。
- 所有结论只覆盖**本机**（GTX 1080 / Pascal / ANGLE-D3D11 / Chromium 156）。
  Chrome 158 起 Windows 版改用 D3D12 视频编码 API，编码器能力表会变
  （https://developer.chrome.com/blog/d3d12-video-encoding ）；本机 Electron 45.8.2 = Chromium 156，
  仍走 Media Foundation(MFT) 路径。
- 探针口径修正（避免误判）：用 `new VideoFrame(canvas)` 做 WebCodecs 帧源时，画布回读会把主线程
  拖到约 1 fps，此时 hw / sw / vp9 三组同样低，**该口径不能用来比较编码器快慢**；
  改用 `MediaStreamTrackProcessor` 直接从视频轨取 VideoFrame 后恢复到 30 fps，
  本文的 WebCodecs 数字都来自修正后的口径。

### 观众端放不动的根因：WebM 的 cluster 边界撞上视频轨的时间轴空档（本轮实测）

**结论先说**：这不是码率、帧率或「PTS 缺口」的问题，是**容器结构**问题 —— 具体地说，
**视频轨的时间轴空档是否横跨 cluster 边界**。
判据：**空档横跨边界 → 卡住；空档完整落在一个簇内 → 能播**（在 **38 个样本上零反例**）。
这个条件**由 `MediaRecorder` 自己决定，产品控制不了** ⇒ 现有 WebM 链路是**不可靠**的，
而不是「必然播不出画面」—— 实测里同一份代码有时能播、有时卡死。

排查过程（每一轮只改一个变量；能播/不能播的判据是 `requestVideoFrameCallback` 的呈现帧数）：

| 轮次 | 文件 | 改了什么 | 观众端 MSE 结果 |
|---|---|---|---|
| probe13 | `rec-switch-span.webm` | 原样 | 呈现 **11** 帧，mediaTime 停在 0.32 s ❌ |
| probe13 | 同上 | `<video src=blob>` 直接播（绕过 MSE） | 呈现 **308** 帧，播到 10.98 s ✅ |
| probe14 r2 | `rec-switch2.webm`（产品真实路径重录） | — | 呈现 **9** 帧 ❌ |
| probe14 r4 | `remux-copy.webm` | `ffmpeg -c copy`（缺口原样保留） | 呈现 **226** 帧，跨过切换点 ✅ |
| probe15 B | `fix-cluster.webm` | 只把 Cluster size 改成显式 | 呈现 11 帧 ❌ |
| probe15 C | `fix-all.webm` | Segment + Cluster size 都显式 | 呈现 11 帧 ❌ |
| probe15 D | `live-copy.webm` | `ffmpeg -live 1`（Segment 仍 unknown） | 呈现 **286** 帧 ✅ |
| probe16 F | `recluster-1000.webm` | **只改 cluster 分组**（1 s 一簇），其余字节不变 | 呈现 **283** 帧 ✅ |
| probe16 G | `recluster-350.webm` | 只改 cluster 分组（350 ms 一簇） | 呈现 11 帧 ❌ |
| probe17 H | `videoalign-min350.webm` | 分组改成「每簇都以视频帧开头」 | 呈现 11 帧 ❌ |
| probe17 I | `videoalign-350.webm` | 一帧一簇（317 簇） | 呈现 11 帧 ❌ |
| probe18 J | `recluster-800.webm` | 只改 cluster 分组（800 ms 一簇） | 呈现 **285** 帧 ✅ |
| probe18 K | `recluster-700.webm` | 只改 cluster 分组（700 ms 一簇） | 呈现 11 帧 ❌ |

- **「PTS 缺口」被排除**：`ffmpeg -c copy` 保留完全相同的 0.32→0.749 缺口，却能播 226 帧并跨切换点。
  ⇒ 缺口本身不是原因。
- **「unknown-size」被排除**：把 Segment / Cluster 的 size 全改成显式，行为一点没变。
- **可检验的判据**（`out/predict3.js`）：把每个样本的视频轨时间轴切出来，找出所有 >200 ms 的
  空档，看**空档前最后一帧视频和空档后第一帧视频是不是在同一个 cluster 里**：

  > **空档横跨了 cluster 边界 → 观众端卡住；空档完整落在同一个 cluster 内 → 能播。**

  这个判据在**全部 38 个样本上零反例**。前 14 个是「同一份产物只改一个变量」的排查样本：

  | 文件 | 实测 | 空档（视频轨） | 空档前后的 cluster | 判据预测 |
  |---|---|---|---|---|
  | `rec-switch-span.webm` | 卡（11 帧） | 320→749 ms | c0 → c2 | 卡 ✅ |
  | `rec-switch2.webm` | 卡（9 帧） | 305→800 ms | c0 → c2 | 卡 ✅ |
  | `fix-cluster.webm` | 卡（11 帧） | 320→749 ms | c0 → c2 | 卡 ✅ |
  | `fix-all.webm` | 卡（11 帧） | 320→749 ms | c0 → c2 | 卡 ✅ |
  | `recluster-350.webm` | 卡（11 帧） | 320→749 ms | c0 → c2 | 卡 ✅ |
  | `recluster-700.webm` | 卡（11 帧） | 320→749 ms | c0 → c1 | 卡 ✅ |
  | `videoalign-min350.webm` | 卡（11 帧） | 320→749 ms | c0 → c1 | 卡 ✅ |
  | `videoalign-350.webm` | 卡（11 帧） | 320→749 ms | c10 → c11 | 卡 ✅ |
  | `remux-copy.webm` | 播（226 帧） | 320→749 ms | c0 → c0 | 播 ✅ |
  | `live-copy.webm` | 播（286 帧） | 320→749 ms | c0 → c0 | 播 ✅ |
  | `recluster-1000.webm` | 播（283 帧） | 320→749 ms | c0 → c0 | 播 ✅ |
  | `recluster-800.webm` | 播（285 帧） | 320→749 ms | c0 → c0 | 播 ✅ |
  | `rec-vp9-360p30.webm` | 播（263 帧） | 无空档 | — | 播 ✅ |
  | `remux-vp9-fps.webm` | 播（270 帧） | 无空档 | — | 播 ✅ |

  另外 24 个是**产品真实路径重复性样本**（probe19 / 20 / 22 / 24：真实 `playlist.js` 录制，
  每轮立刻用同一批分片做观众端 MSE 播放）—— 它们才是「同一套产品代码到底能不能播」的直接答案：

  | 轮次 | 编码 / 素材 | 实测 | 空档（视频轨） | 空档前后的 cluster | 判据预测 |
  |---|---|---|---|---|---|
  | probe19 r1 | VP9 / 合成 | 卡（10 帧） | 317→810 ms | c0 → c2 | 卡 ✅ |
  | probe19 r2–r6 | VP9 / 合成 | 播（256–263 帧） | 无 >200 ms 空档 | — | 播 ✅ |
  | probe20 r1 | VP8 / 合成 | 卡（10 帧） | 308→737 ms | c0 → c2 | 卡 ✅ |
  | probe20 r2–r6 | VP8 / 合成 | 播（257–263 帧） | 无 >200 ms 空档 | — | 播 ✅ |
  | probe22 r1 | VP9 / 合成 | 卡（9 帧） | 322→751 ms | c0 → c2 | 卡 ✅ |
  | probe22 r2–r6 | VP9 / 合成 | 播（258–264 帧） | 无 >200 ms 空档 | — | 播 ✅ |
  | probe24 r1 | VP9 / **真实素材** | 卡（11 帧） | 327→623 ms | c0 → c1 | 卡 ✅ |
  | probe24 r2–r6 | VP9 / **真实素材** | 播（258–265 帧） | 无 >200 ms 空档 | — | 播 ✅ |

  **关键规律**：4 组独立实验里，**每一组的第 1 轮（录制器冷启动）都卡死**，第 2–6 轮都不卡。
  冷启动那一轮的视频轨开头会有 **296–493 ms 的大空档**（编码器预热），后续轮次的空档只有
  15–67 ms（远小于 200 ms 阈值）。**产品在每次开播时都是冷启动** ⇒ 观众端在开播头几秒
  随时可能永久卡死。

  这解释了 800 ms 能播、700 ms 卡住：800 ms 分组下第 0 簇一路覆盖到 782 ms，
  320→749 ms 这个空档**完整落在同一个簇内**；700 ms 分组下第 0 簇只到 699 ms，
  空档**横跨 0/1 簇边界**。
- **这是相关性证据，不是机理**。判据能完美区分全部样本，但 Chromium 内部到底为什么
  会卡住，**没有定位到**；不能据此宣称「Chromium 的 WebM 解码器不支持跨簇空档」这类机理断言。
- 所有重写产物都做了 `ffprobe` 交叉验证：帧数 317、视频 PTS 与原文件**逐点一致**，
  所以这些变体之间只差「cluster 边界位置」这一个变量。
- 卡住时的读数很典型：呈现帧停在 11、`totalVideoFrames=11`、
  `buffered=[[0,0.355],[0.768,10.99]]`（数据全在缓冲区里）、`currentTime` 却走到 3.34 s
  —— 音频还在往前走，视频解码停住了。**只看 `currentTime` 会误判成「在播」**。
- 边界说明：这是**本机 Chromium 156 + VP9-in-WebM** 的实测结论；**不外推到 Chrome 158+**。

**对产品的含义**：cluster 边界和冷启动空档都是 `MediaRecorder` 自己写的，产品控制不了。
产品真实路径录出来的产物**冷启动那一次**开头就有这个大空档（4 组实验全部如此），
而这个空档**是否横跨簇边界**取决于 `MediaRecorder` 当次的写入时机 ⇒ 观众端可能一开播就永久卡死，
也可能不卡。**这条链路在 Chromium 156 上不可靠，不能拿来做默认方案。**

### MP4/fMP4 路线实测（§10 第 9 条）

Chromium 156 的 `MediaRecorder` **直接支持 MP4**，不需要任何外部工具：

- 录制：`mimeUsed = 'video/mp4;codecs=avc1.42001f,mp4a.40.2'`，4 个分片 / 142,743 B，`recorderError: null`。
- 产物结构（按 size 严格遍历顶层盒子）：`ftyp, moov, moof, mdat, moof, mdat, moof, mdat`
  → **分片 MP4（fMP4）**，moov 在开头，之后每片 `moof + mdat`。
  分片边界不总是落在 moof 边界上：chunk0=`ftyp`，chunk1=`moov`，
  chunk2=`moof,mdat,moof,mdat`，chunk3=`moof,mdat`。
- 观众端 MSE 三种模式**全部**连续出帧并跨过切换点：

| 变体 | 呈现帧 | maxMediaTime | buffered | 颜色时间线 | SourceBuffer 报错 |
|---|---|---|---|---|---|
| 逐片 append | 145 | 5.965 | `[[0,9.939]]` | black→blue@0.058→**green@2.994** | 无 |
| 整文件 append | 147 | — | — | green@3.027 | 无 |
| segments 模式 | 150 | — | — | green@3.027 | 无 |
| VP9/WebM 同轮对照 | 146 | — | — | green@3.001 / 3.042 | 无 |

- CPU 分进程归属（单轮对照，probe11）：`y1_record_mp4_avc` 总 **0.469 核**
  （browser 0.110 / **gpu-process 0.398** / utility 0.032 / renderer 0.071）
  → 负载在 GPU 进程 = **硬件编码**；同规格 VP9 是 0.535 核、其中 0.335 核在 renderer = 软件编码。
- 产物复核：ffprobe → avc1 1280×720、aac LC 48 kHz 2ch、duration 9.99 s。

**重复性与 CPU 最终对照（probe21 / 22 / 23 / 24）**

为了把「能不能播」和「CPU 多少」都测稳，又补了 4 组实验，每组 **6 轮**，
每轮分**录制段 / 播放段**两个独立阶段测 CPU（这样读到的才是编码开销，而不是编解码混在一起）：

| 实验 | 编码 | 素材 | 观众端 MSE | 录制段 CPU（总 / renderer / gpu） | 播放段 CPU（中位数） |
|---|---|---|---|---|---|
| probe21 | MP4/H.264 | 合成 3 片（跨 3 次切换） | **6/6 通过**，呈现 230–257 帧 | **≈0.39 核** / 0.07 / 0.29 | ≈0.41 核 |
| probe22 | WebM/VP9 | 合成 3 片（跨 3 次切换） | **1/6 卡死**（第 1 轮），5/6 呈现 258–264 帧 | ≈0.51 核 / **0.35** / 0.15 | ≈0.62 核 |
| probe23 | MP4/H.264 | **真实素材** 1920×810 | **6/6 通过**，呈现 241–257 帧 | **≈0.41 核** / 0.11 / **0.27** | ≈0.46 核 |
| probe24 | WebM/VP9 | **真实素材** 1920×810 | **1/6 卡死**（第 1 轮），5/6 呈现 258–265 帧 | ≈0.99 核 / **0.82** / 0.14 | ≈0.64 核 |

> 播放段一律取 6 轮的**中位数**：VP9 两组的第 1 个播放相（play1）被录制器收尾的空闲时间污染
> （z9 读到 0.055 核、z11 读到 0.077 核，明显不是真的播放开销），用中位数可避免被单个异常值带偏。

- 六个 MP4 产物的顶层盒子结构完全一致：`ftyp, moov, moof, mdat, moof, mdat, moof, mdat`；
  ffprobe → h264 Constrained Baseline 1280×720、241–266 帧、duration ≈9.0 s。
- **CPU 最终读数（真实素材、同口径、可信到 0.1 核量级）**：
  MP4/H.264 录制段 **≈0.41 核**（renderer ≈0.11）vs VP9 录制段 **≈0.99 核**（renderer ≈0.82）。
  ⇒ 总占用降 **≈0.58 核**，**渲染进程负载降约 87%**，负载从 renderer 搬到 gpu-process（硬件编码）。
  这独立复现了此前单独一轮的 1.099 核 / renderer 0.871 读数（0.99 与 1.10 在 0.1 核精度内一致）。
- **一个必须记下来的副作用**：MP4 模式下 `MediaRecorder` 的分片粒度比 WebM 粗得多 ——
  `rec.start(300)` 下 WebM 每 9 s 产出 **26–29 片**（约 0.3 s/片），MP4 只有 **4 片**（约 2.2 s/片）。
  ⇒ 换到 MP4 会**显著抬高端到端延迟**（可能到 2 s 量级）。要么调小 timeslice，
  要么在 fMP4 分帧器里按 `moof` 边界自己切 —— 这一条**尚未实测**，属于产品侧改动的设计输入。

### 平台与版本覆盖实测（Chrome 159 / macOS）

本节验证上一轮留下的「平台与版本覆盖」一项：**macOS 的 MP4 支持** 与
**Chrome 158+ 的 D3D12 硬件编码路径**。

#### 新装置：普通 Chrome + puppeteer-core（不再用 Electron harness）

Electron 捆绑自己的 Chromium（本机 45.8.2 = Chromium 156），换不了版本，也上不了 macOS。
所以本轮另起一套装置：

- 渲染层仍然是**产品的** `src/renderer/lib/playlist.js`（一行没改）；
- 主进程仍然是**产品的** `src/main/media-source.js`
  （`listDirectory` / `handleMediaRequest`，含 Range/206）；
- 只把 Electron 的 `protocol` / `ipcMain` 换成空实现（普通 Chrome 没有自定义协议），
  传输通道改由本地 HTTP + `fetch` 承担 ⇒ 这是**API 边界注入**，
  不是把产品逻辑复刻一份；`handleMediaRequest` 为此加了一行导出（纯为探针/测试复用）；
- 播放器取文件的 URL 用产品本来就有的 `options.scheme` 覆盖成
  `http://127.0.0.1:<port>/media`，服务端再还原成 `hecate-media://f/<id>` 语义。

#### Windows / Chrome 159.0.8154.112（Chrome for Testing Stable）

| 路线 | 6 轮结果 | 录制段 CPU（中位数） | 播放段 CPU（中位数） |
|---|---|---|---|
| MP4/H.264 `avc1.42001f,mp4a.40.2` | **6/6 PLAY**（呈现 229–252 帧，颜色跨 3 次切换） | **0.398 核**（renderer 0.097 / gpu-process 0.260） | 0.361 核 |
| WebM/VP9 | **第 1 轮 STALL**（呈现 10 帧，`buffered` 断成两段），第 2–6 轮 PLAY | **0.935 核**（renderer 0.806 / gpu-process 0.097） | 0.589 核 |

与同机同日 Electron 45（Chromium 156）的读数几乎一致（MP4 0.395 核 / VP9 1.002 核）⇒
**换浏览器版本不改变结论**；而且 **WebM 的冷启动卡死在独立 Chrome 159 上原样复现**
（第 1 轮空档 0.30–0.82 s，与 Electron 的形态一致）⇒ 它不是 Electron harness 的假象。

#### D3D12 视频编码路径：本机验证不了

`chrome://gpu` 里 Chrome 自己写着：

```
Applied Workarounds: disable_d3d12_video_encoder
Disable D3D12 video encoder on Windows versions older 11 24H2
```

本机是 **Windows 10 22H2（19045）** ⇒ Chrome **主动关掉了 D3D12 视频编码器**
（同页另有 `Driver D3D12 feature level: D3D 12.1`、`Video Encode: Hardware accelerated`）。
所以本机只能证明「**硬件编码仍然成立**」（Chrome 159 的 MP4 录制段 ≈0.40 核、负载在 gpu-process），
**不能**证明「走的是 D3D12 那条 API」。要验证 D3D12 路径本身，
需要 **Windows 11 24H2 及以上**的机器 —— 这一条仍然开放。

#### macOS（macmini：macOS 12.7.6 / Intel i5-4278U / Intel Iris / Chrome 150.0.7871.125，headless）

- **`MediaRecorder` 支持 MP4/H.264**：录出 1.9 MB / 8.94 s 的 H.264 1280×720 fMP4
  （顶层盒子 `ftyp,moov,moof,mdat×4`）⇒ **MP4 路线在 macOS 上录得出来**。
- `chrome://gpu`：**`Video Encode: Hardware accelerated`**（ANGLE_OPENGL / Intel Iris）。
- **音频编码器平台不同（产品必须按平台协商）**：Windows Chrome 把 **AAC** 写进 MP4，
  macOS Chrome 把 **Opus** 写进 MP4。写死 `avc1.42001f,mp4a.40.2` 在 macOS 上必然失败：
  有音轨时报 `Audio stream codec opus doesn't match SourceBuffer codecs`，
  没有音轨时报 `Initialization segment misses expected aac track`。
- **观众端会「掉片」**：把 macOS 录出的 fragment 逐片 append 给 MSE，
  6 轮里 5 轮 `buffered` 断成两段（如 `[[0,0.687],[3.529,7.143]]`）⇒ 观众卡在缺口处。
  但**文件本身是好的**：`ffprobe` 读出 251 帧、时间轴无空洞、`tfdt` 连续
  ⇒ 丢片发生在 **Chrome 的 demuxer 侧**；改用「整文件一次 append」也一样断，
  所以不是「分片切错」造成的。
  ⇒ **MP4 路线在 macOS 上「录得出来，但观众端还不稳」**，不能宣称已验证。
- **WebM/VP9 对照：6/6 轮全 PLAY**（呈现 241–243 帧）
  ⇒ **Windows 上「每组第 1 轮必卡」的冷启动故障在 macOS 上没有复现**（目前只在 Windows 上观察到）。
- **macOS 的 CPU 不可与 Windows 对比**：macmini 只能 headless（SSH 进不去图形会话：
  `Could not switch to audit session … Operation not permitted`）、无音频设备
  （媒体时钟要加 `--disable-audio-output` 才推进）、CPU 是 2013 年的 4 核 i5、
  呈现帧率只有几十帧。粗略信号：VP9 录制段 renderer ≈0.54 核 vs MP4 ≈0.09 核
  ⇒ 编码负载同样不在 renderer（与硬件编码一致），但**不作为硬件/软件编码的判定依据**。

### 最终方案结论（本轮）

| 方案 | CPU（真实素材，录制段） | 观众端 MSE（重复 6 轮） | 结论 |
|---|---|---|---|
| 现状：VP9 / WebM 1280×720@30 | ≈0.99 核（renderer ≈0.82 = 软件编码） | **1/6 永久卡死**（冷启动轮），5/6 正常 | **不可靠** |
| 降档 VP9 640×360@30 | 0.460 核（另测） | 同上（容器问题不变） | 不可靠 |
| VP8 / WebM | 0.668 核（另测） | **同样卡死**（probe20 第 1 轮，空档 308→737 ms 跨簇） | 不可靠 |
| **MP4/fMP4 + H.264（1280×720@30）** | **≈0.41 核（renderer ≈0.11 / gpu ≈0.27 = 硬件编码）** | **12/12 轮全部连续出帧并跨切换点** | **选定** |
| MP4 + HEVC | 0.381 核（另测） | 可播 | 备选（解码端兼容性更差） |
| MP4 + AV1 | 1.629 核（另测） | 可播 | 别用（Chromium 只有软件 AV1） |

**选定：产品广播链路切到 MP4/fMP4 + H.264（`avc1`），由 `MediaRecorder` 直接产出 fMP4。**

三条理由：

1. **稳定能播** —— §10 第 1 条实测：MP4 路线 **12/12 轮**全部连续出帧并跨过切换点；
   WebM 路线在 4 组实验里**每一组的冷启动轮都永久卡死**（不是调参问题，是容器结构问题）。
2. **更省 CPU** —— ≈0.41 核 vs ≈0.99 核，渲染进程负载降约 87%，
   负载从 renderer 搬到 gpu-process（硬件编码）；观众端解码也便宜一截（0.46 vs 0.64 核）。
3. **改动可控** —— 分片仍然是「原始字节逐片广播」，P2P 协议与观众端 MSE 主体逻辑不必重写。

> 这是**选定的工程方案**，不是「唯一可能的解」。理论上也可以在产品侧自己做 WebM 封装
> （绕开 `MediaRecorder` 的簇边界），但那要自己写 WebM muxer，工作量远大于改用 fMP4。

产品侧要改的地方（本轮**没有**动生产代码）：

| 位置 | 改动 |
|---|---|
| `src/renderer/lib/media.js` | `BROADCAST_MIME_CANDIDATES` 增加 `video/mp4;codecs=avc1.42001f,mp4a.40.2`，并排在 vp9 之前 |
| `src/renderer/components/BroadcastVideo.vue` | `pickBroadcastMimeType()` 两端各算一次，必须同步改（否则两端 mime 不一致） |
| `src/main/` 新增模块（**不动** `src/main/webm.js`） | WebM 分帧器 → fMP4 分帧器：init 段 = `ftyp + moov`；迟到观众从最近的 `moof` 起补发；按 `moof` 边界切分以压低延迟 |
| `src/main/index.js` | 广播分片本身不用改（仍是原始字节逐片转发） |

仍未验证 / 风险：

- **产品进程内的端到端还没跑**：本轮 MP4 证据 = 真实 `playlist.js` 录制 + 真实 MSE 消费，
  没有跑完整的 `ws → client.send` 广播分发与 `BroadcastVideo.vue` 的组件级播放。
- **MP4 分片粒度 / 端到端延迟**：实测 MP4 约 2.2 s/片（WebM 约 0.3 s/片），延迟影响未测。
- **非 Windows 平台**：macOS 上 `MediaRecorder` 能录出 MP4（已实测），但
  **音频编码器不同（macOS 是 Opus）+ 观众端会间歇性丢 fragment** ⇒ macOS 尚未验证可用（见 §13）。
- **Chrome 158+ 的 D3D12 视频编码路径**：本机（Windows 10 22H2）被 Chrome 的
  `disable_d3d12_video_encoder` workaround 主动禁用，**该路径无法在本机验证**，仍属开放项；
  能确认的只是「硬件编码仍然成立」（Chrome 159 上 MP4 录制段 ≈0.40 核、负载在 gpu-process）。
- fMP4 的 moov 在开头（不是尾置 faststart），迟到观众补发必须带 `ftyp + moov`。

### 产品接线与端到端实测（本轮）

本轮把「本地轮播」从「只有模块」接到「用户能启动的产品功能」，并在真机上跑通了三条观众路径。

**接线（生产代码）**

| 位置 | 改动 |
|---|---|
| `src/renderer/lib/media.js` | `BROADCAST_MIME_CANDIDATES` 首位改成 `video/mp4;codecs=avc1.42001f,mp4a.40.2`（两端同一张表 ⇒ mime 一致） |
| `src/renderer/components/BroadcastVideo.vue` | 舞台工具条加「摄像头 / 本地轮播」两个源按钮；轮播时显示目录面板（手填路径 + 「浏览」原生选择框 + 文件列表）；`openBroadcast()` 按源分流 —— 轮播**完全不调 `getUserMedia`**（不需要摄像头权限），码率 1.5 Mbps；摄像头 256 kb/s 不变 |
| `src/renderer/lib/i18n.js` | 新增 13 个 `bv.*` + 6 个 `err.*` 键（en/zh 键集一致） |
| `src/main/mp4-framer.js`（新） | fMP4 分帧器：init 段 = `ftyp + moov`；按 `moof`/`mdat` 切段；关键帧判定用 `trun`/`tfhd` 的 `is_non_sync` 位 |
| `src/main/container-framer.js`（新） | 容器自动判别（EBML 魔数 → WebM；`ftyp` → MP4），上层不再写死 WebM 魔数 |
| `src/main/index.js` | WS 房间改用 `ContainerFramer`；迟到观众补发 = `initSegment` + `joinTail()` |
| `src/main/p2p.js` | 中继自产 bootstrap 改用 `framer.bootstrap()`；容器判别不再写死 EBML/CLUSTER |
| `src/main/p2p-hub.js` | **主播侧的 bootstrap framer 从 `WebMFramer` 换成 `ContainerFramer`**（见下面的缺陷） |

**真机端到端实测**（本机 Windows 10 19045 / GTX 1080；主播与观众都是产品的真实实例；
观众端「出了画面」的判据 = `requestVideoFrameCallback` 帧数 + `getVideoPlaybackQuality()` + `buffered` 连续性）

| 路径 | 场景 | 结果 |
|---|---|---|
| WS（`HECATE_P2P=0`） | 观众**迟到**加入（主播已推流 30 s+） | 主进程补发 init（1252 B = `ftyp+moov`）+ 尾段（663 KB）；观众 **712 帧 / 1280×720 / dropped 3 / buffered `[0, 27.06]` 连续 / 无 appendBuffer 报错** |
| WS | 观众**先于**主播加入 | 观众直接收到原始分片（`ftyp` 与 `moov` 被拆成两次 append）；观众 **876 帧 / buffered `[0, 37.16]` 连续** ⇒ Chrome 的 MP4 demuxer 能跨 append 拼出初始化段 |
| P2P（默认链路） | 观众迟到加入（第二个产品实例，`--user-data-dir` 独立） | 主播补发 bootstrap 687 KB（`p2p sent bootstrap … upto seq=25`）；观众端 **644 帧 / buffered `[0, 30.49]` 连续 / 状态「Playing the live stream」** |

**接线过程中抓到的第三个真实缺陷**（前两个是探针抓的，见下一节）

`src/main/p2p-hub.js` 的主播侧 bootstrap framer **写死成 `WebMFramer`**：MP4 分片喂进去解析不出 init 段
⇒ `getBootstrap()` 永远返回 `null` ⇒ 迟到观众在 P2P 上**连上了却收不到任何画面**
（实测：主播 `initReqRecv=27` 但 `initAnsPub=0` / `initAnsPubNoData=27`；观众 `selfSeq` 停在 0、
`framesIn=97` 却一帧没解出来）。换成 `ContainerFramer` 后同一个实验立刻出画面。

另外 `Mp4Framer.keyframeTail()` 原来只返回**那一个**关键帧 fragment：补发时观众拿到的是「init + 1 个 fragment」，
和紧接着到来的直播分片在时间轴上对不上（MSE 会留空洞）。已改成「最后一个关键帧 fragment + 它之后的全部 fragment」
拼成连续字节。

**WebM 链路回归**：把主播侧 framer 换成 `ContainerFramer` 之后，用 6 个真实 WebM 产物对比
`WebMFramer` 与 `ContainerFramer` 的 `initSegment` / `lateJoinTail()` / `keyframeTail()` —— **逐字节完全一致**
（`.smoke/playlist/out/webm-framer-regress.js`）。

**fMP4 分帧器自测**：Chrome 159 与 Electron 45 两个真实产物 → init 段 1252 B、media 段切分正确、关键帧判定 `KKK`、
**init + 段重组与原文件逐字节一致**（`.smoke/playlist/out/mp4framer-selftest.js`）。

### 探针抓到的两个真实缺陷（以及因此改掉的规则）

1. **id 表被误清空。** 原「换目录就清表」规则会让渲染层枚举一次别的目录就使正在播放的
   文件 id 失效 —— 第一轮探针 4 个文件全部报「解码失败」，轮播根本没起来。规则已改，见 §4.2。
2. **`r_frame_rate` 表述错误。** 两种模式都是 `1000/1`，帧率只能看实际帧数。见 §5.2。

### 仍然没做的

§10 那张清单里，第 5 条（编码 CPU 开销）已量化并改写，第 6、7 条是 GPU 结论，
**第 1 条（真实观众端跨切换点继续播放）、第 9 条（MP4/fMP4 路线）与第 11 条（平台与版本覆盖）已实测**：
第 1 条的结论是现有 WebM 链路**不可靠**（4 组实验的冷启动轮全部卡死，其余轮正常），
第 9 条的结论是 MP4 路线**可行且稳定**（12/12 轮通过，CPU ≈0.41 核 / 硬件编码），
第 11 条的结论是**独立 Chrome 159 上硬件编码依然成立**、但 **D3D12 那条路被 Chrome 在本 OS 上主动禁用**
（测不了）、**macOS 能录出 MP4 但观众端还不稳**（音频 codec + demuxer 丢片）。

仍然没做的是：

- ~~**产品进程内的端到端**~~ → **本轮已完成**：WS 迟到观众 / WS 早加入观众 / P2P 迟到观众
  三条路径都实测出画面（见上一节「产品接线与端到端实测」）。
- ~~**fMP4 的迟到观众补发**~~ → **本轮已完成**：`ftyp + moov` 初始化段 + 从最近关键帧 `moof` 起补发，
  WS 与 P2P 两条链路都验过。
- ~~第 4、5 步（`BroadcastVideo.vue` UI、i18n 新键）~~ → **本轮已完成**。
- **MP4 分片粒度与端到端延迟**：实测约 2.2 s/片，延迟影响未测。
- §10 其余条目：2（2.3 GB 长文件的长时间跑；**源片本身已经是 2.15 GB 的真文件**，
  但没跑满 30 分钟）、3（真实应用 autoplay：开播链路未报 `playlistAutoplay`，
  但「切换文件之后」的自动播放没单独验）、4（切换点音画同步）、
  ~~8（主播本机静音）~~ → **已实现并实测**（见 §14）、10（成千上万个文件的目录扫描性能）。
- 平台与版本的剩余缺口：**D3D12 视频编码路径**（需要 Windows 11 24H2+ 的机器）、
  **macOS 的观众端可靠性**（音频 codec 协商 —— macOS 写 Opus 而候选表写 AAC，
  需要「主播把实际 mime 告知观众端」的信令改动；外加 demuxer 丢片）、
  以及 macOS 上的 macOS Chrome 159（目前只测了 150）。
- **P2P 中继（观众↔观众转发）场景未验**：本轮只验了「主播 → 观众」直连。
协议层有一处已知毛刺：畸形或无法满足的 `Range` 头目前会退回成普通的 `200` 全量响应，
而不是 `416 Range Not Satisfiable`。格式正确的 Range（也就是 seek 真正会用到的那种）
一律按 `206` 处理。

---

## 14. 本机监听：指定输出设备（2026-12-29 实现 + 实测）

### 需求

主播用「本地轮播」开播时，想在**本机**（而且是指定的那台设备，比如耳机 / 声卡）
听到轮播的声音；直播流里的声音照旧，不受任何影响。

### 平台能力实测（Electron 45.8.2 / Chromium 156.0.8078.159）

| 能力 | 结果 |
|---|---|
| `AudioContext.prototype.setSinkId` | **存在**（function） |
| `HTMLMediaElement.prototype.setSinkId` | 存在 |
| `navigator.mediaDevices.selectAudioOutput` | **undefined** —— Electron 没有原生选设备弹窗，下拉框必须自己建 |
| `enumerateDevices()` 里的 `audiooutput` | 13 个，**label 全部非空**（audiooutput 不需要授权就能读到设备名） |
| `ac.setSinkId(<每一个 deviceId>)` | 13/13 成功，`ac.sinkId` 回读与目标一致 |
| 切 sink 会不会掐掉直播音轨 | **不会**（录制字节数前后一致，轨 `readyState` 一直 `live`） |
| 开关本机监听会不会掐掉直播音轨 | **不会** |

### 实现

音频图本来就是两条支路（见 §5.3）：

```
解码器 <video> ──MediaElementSource──▶ node
                                          ├─▶ MediaStreamAudioDestinationNode ──▶ 音轨（进直播）
                                          └─▶ monitorGain ──▶ ac.destination ──▶ 本机监听
```

本机监听只动**第二条支路**：`monitorGain` 的增益（0/1）决定出不出声，
`ac.setSinkId()` 决定声音落到哪台设备。**绝不碰解码器元素的 `muted` / `volume`**（P7：
那样会把整场直播的声音掐掉）。

| 文件 | 改动 |
|---|---|
| `src/renderer/lib/playlist.js` | 新增 `setSinkDevice(deviceId)`（走 `ac.setSinkId`）、`setLocalAudio(enabled)`；`resume()` 统一改成 `_resumeWithTimeout(1500)`；`getState()` 增加 `sinkId` / `sinkDeviceId` |
| `src/renderer/lib/media.js` | 新增 `listAudioOutputs()`（枚举 `audiooutput`，label 直接可读） |
| `src/renderer/components/BroadcastVideo.vue` | 舞台工具条加「本机监听」开关 + 输出设备下拉（仅轮播源；**开播前开播后都可见**）；选择记在 `localStorage`（`hecate.audioOutputId` / `hecate.audioOutputLabel` / `hecate.localAudio`）；设备热插拔时重新枚举，选中设备消失则退回系统默认并提示 `err.audioOutputGone` |
| `src/renderer/lib/i18n.js` | `bv.localMonitor` / `bv.localMonitorOn` / `bv.localMonitorOff` / `bv.audioOutput` / `bv.audioOutputAuto` / `err.audioOutputGone`（中英各一份） |

两个必须记住的坑：

1. **自动播放策略**：没有用户手势时 `ac.resume()` 的 promise 可能永远不落地
   （探针里直接挂死过一次）。所以 `resume()` 一律走有界等待，
   并且「打开本机监听」这个点击手势里再 `resumeAudio()` 一次。
2. **`setSinkId` 只改 `ac.destination` 的落点**，进直播那条
   `MediaStreamAudioDestinationNode` 音轨完全不受影响 —— 这正是本功能能安全存在的前提。

### 端到端实测（用生产模块，不复刻）

探针在 `.smoke/monitorprobe/`：页面直接 `import` 真实的 `src/renderer/lib/playlist.js`，
主进程 `require` 真实的 `src/main/media-source.js`（`hecate-media://` 协议 + 目录枚举），
用 ffmpeg 生成的 8 秒测试片（320×180 + 440 Hz 正弦，音量 0.05）当片源。

| 检查 | 结果 |
|---|---|
| `setSinkDevice()` 有没有真的切过去 | `ac.sinkId` 变成目标 deviceId（`Voicemeeter In 1`），切回 `default` 也成功 |
| 直播音轨有没有被切 sink 弄坏 | 四个阶段（基线 / 切 sink 后 / 开监听后 / 切回默认后）录制分片拼成一条 webm，`volumedetect` 逐段量：**mean −47.1 dB / max −43.7 dB，四段完全一致** |
| 本机监听支路有没有真的有声 | 接在 `monitorGain` 后面的 AnalyserNode：增益 0 时 RMS = **0**，增益 1 时 RMS = **0.00438**（≈ −47 dBFS，与录制电平一致） |
| 轨道有没有断 | audio/video 轨全程 `live`，`AudioContext` 全程 `running` |

### 还没做的

- 只在 Windows / Electron 45.8.2 上实测过，**macOS 未验**。
- 设备被拔出瞬间的音频连续性没测（当前行为：退回系统默认 + 提示 `err.audioOutputGone`）。
## 15. MKV「有画面没声音」的诊断与处理（2026-12-29）

### 症状

轮播 `S:\share\Incredibles.2.2018.1080p.WEB-DL.DD5.1.H264-FGT\*.mkv` 时，
画面正常推进，**完全没有声音**——本机监听无声，观众端也无声。

### 实测结论：Chromium 没有 AC-3 解码器

探针在 `.smoke/mkvprobe/`，直接 `import` 生产模块 `src/renderer/lib/playlist.js`，
主进程 `require` 真实的 `src/main/media-source.js`。

| 检查 | 结果 |
|---|---|
| 源文件音轨 | **AC-3 / Dolby Digital（6ch 5.1(side), 48 kHz, 384 kb/s）** |
| 视频轨 | H.264 High 1920×804, 23.976 fps，播放正常（readyState 4，时间推进正常） |
| `canPlayType('video/x-matroska')` | `maybe`（容器能解） |
| `canPlayType('video/x-matroska;codecs="avc1.640028,ac-3"')` | `''`（**音轨解不了**） |
| `MediaSource.isTypeSupported('audio/mp4;codecs="ac-3"')` | `false`（`ec-3` 同样 false） |
| 对照：`audio/webm;codecs="opus"` | `true` |

关键在于：**元素压根不产生音频轨**（不是「有轨但静音」）。
`video.captureStream().getAudioTracks().length === 0` ⇒ WebAudio 图里没有信号
⇒ 直播流里那一条音轨是**数字静音**。

内容级证据（`volumedetect` 打在合成出来的直播流 webm 上）：

| 文件 | 直播流音频内容级 |
|---|---|
| 源文件（AC-3 5.1） | **mean −91.0 dB / max −91.0 dB**（全零） |
| 对照组（AAC 立体声，同一容器、同一生产链路） | mean −50.1 dB / max −46.8 dB（有声） |

⇒ 结论：**不是链路坏，是编码解不了**。观众端同样一点声音都没有（静音在源侧就已经产生了）。

补充平台信号：`webkitAudioDecodedByteCount` 存在（true），但 `audioTracks` API 不存在、
`mozHasAudio` 不存在——所以「有没有音轨」不能靠这些标志位判断。

### 修法一：应用内明确告警（应用不再默默静音直播）

| 文件 | 改动 |
|---|---|
| `src/renderer/lib/playlist.js` | 新增 `currentHasAudio`；新增 `_detectAudioTrack()`（用 `video.captureStream().getAudioTracks()` 的条数判断）；`playFile()` 在 `_emitFileChange()` 之后检测，为 false 时发 `playlistNoAudio` 错误；`getState()` 暴露 `currentHasAudio` |
| `src/renderer/components/BroadcastVideo.vue` | 舞台工具条常驻警告 chip（喇叭叉号图标）；`onError` 收到 `playlistNoAudio` 时置位并同时发 toast；切文件 / 停轮播时复位；新增 `.stage-chip-warn` 样式 |
| `src/renderer/lib/i18n.js` | 新增 `bv.playlistSilent` / `bv.playlistSilentTip` / `err.playlistNoAudio`（中英各一份） |

设计要点：

1. **判定口径用 `captureStream()` 的音轨条数**，不用 `canPlayType`——后者需要先解析
   容器头才知道内嵌 codec，而 captureStream 的计数**实测会跟着文件刷新**
   （AAC→1 条、AC-3→0 条、切回 AAC→1 条）。
2. **在文件真正播起来之后才检测**（等 600 ms → 2000 ms 两次复查），避免「太早查、
   轨还没建出来」造成误报。
3. **测不出来就不下结论**：平台不支持采集时返回 `null`，既不告警也不假装有声音。
4. **告警文案是「没有可解码的音轨」**，而不是直接断言「AC-3」——0 条轨也可能来自
   本来就没音轨的文件，文案必须留余地。
5. **告警形态是 toast + 常驻 chip**：toast 3.2 秒就没了，而「直播在静音」这件事必须
   常驻可见。

端到端验证（用改后的生产 `playlist.js`）：AC-3 文件 → 事件流里出现
`{event:'error', code:'playlistNoAudio'}`、`currentHasAudio=false`、音轨 0 条、monitor RMS 0；
AAC 对照组 → 无告警、`currentHasAudio=true`、音轨 1 条、monitor RMS 0.00315 ⇒ **无误报**。

### 修法二：转码出可播版本

```powershell
& 'S:\win-apps\ffmpeg-5.1\bin\ffmpeg.exe' -y -v error -stats `
  -i '<源文件>' -map 0:v -map 0:a -c:v copy -c:a aac -ac 2 -b:a 192k '<输出>'
```

- `-c:v copy` 视频不重编码 ⇒ 快、画质无损（实测 18.8x realtime，87 分钟片子约 6 分钟转完）。
- `-map 0:v:0 -map 0:a:0` 只取主视频轨（跳过 MKV 里的 mjpeg 封面轨）和第一条音轨。
- **输出写到独立目录** `<目录>-aac`，**不要写回原目录**：否则轮播会把没声音的原文件
  也排进播放列表。

本例产物：`S:\share\hecate-aac\Incredibles.2.2018.1080p.WEB-DL.H264-FGT.aac2ch.mkv`
（3,054,669,910 B，aac 48 kHz 2ch，内容级 mean −33.6 dB / max −11.0 dB ⇒ 有声）。

批量转码脚本：`scripts/fix-audio-codec.ps1`（UTF-8 BOM，PowerShell 5.1 可直接跑）。

```powershell
powershell -NoProfile -File scripts\fix-audio-codec.ps1 -Dir 'S:\share\某目录'
powershell -NoProfile -File scripts\fix-audio-codec.ps1 -Dir 'S:\share\Movies' -Recurse
```

脚本逻辑：扫目录 → `ffprobe -select_streams a:0` 读音轨 codec → 命中黑名单
（`ac3 / eac3 / dts / truehd / mlp / pcm_s24 / pcm_s32 / pcm_f32 / pcm_f64 / vorbis`）
才转 → 输出到 `<目录>-aac`；参数 `-Dir`（必填）`-OutDir` `-Recurse` `-Bitrate` `-Ffmpeg`。

**应用侧不做自动转码、不做自动跳过**：那会改变「播什么」的语义，而且要把 ffmpeg
打进应用体积。应用只负责「明确告警 + 给出脚本」，处置权在使用者手上。

### 附带发现：源文件本身就是不完整拷贝

该 MKV **容器头声明 duration 7069.248 s（1:57:49），但媒体数据只到 5246.5 s（1:27:26）**：

- 视频包最后一个 pts = 5246.371，音频包最后一个 pts = 5246.528；
- ffmpeg 报 `File ended prematurely`；
- 请求 6000 s 处的包，实际只返回到 ~5242 s。

按实际码率 4.84 Mbps 推算，完整文件约 4.28 GB，现存 3.17 GB（约 74%）⇒ **缺最后约 30 分钟**。
转码产物同样只到 5246.581 s。**这不是 hecate 的问题**，但会让「播完」看起来像「播一半就断」。

### 还没做的

- 应用侧不自动转码（见上）。
- macOS / 其它 Chromium 版本未验 AC-3 行为（结论来自 Electron 45.8.2 / Chromium 156）。
- `_detectAudioTrack()` 用 `captureStream()`，会额外建一到两个采集汇；切文件密集时
  有轻微开销，未做压力测试。

---

## 16. 码流显示（2026-12-29）

诉求：**「支持显示直播,或轮播时视频的码流」** —— 界面上要能看见当前直播/轮播的码流。

### 16.1 展示口径：四种码率必须分开标

| 名称 | 是什么 | 怎么来的 | 谁看得到 |
| --- | --- | --- | --- |
| **出流码率** | 真正推出去的那条流的码率（观众收到的就是这个） | MediaRecorder 分片的实际字节 ÷ 时间（**实测**，含容器开销） | 主播端 |
| **收流码率** | 收到的分片的码率 | 收到的分片字节 ÷ 时间（**实测**） | 观众端 |
| **源码率** | 轮播文件本身被解码出来的码率 | 解码器字节计数 `webkitVideoDecodedByteCount` / `webkitAudioDecodedByteCount` 的增量 ÷ 媒体时间（**实测**） | 主播端（轮播源） |
| **目标码率** | 录制器的编码目标 | `videoBitsPerSecond` / `audioBitsPerSecond`（**配置值，不是实测**） | 主播端 tooltip |

界面上：工具条有一个 chip（信号图标），**只在有实测码率时渲染**，**一行摘要**（`Out 1.62 Mbps` / `In 1.62 Mbps`），
**悬停 tooltip 多行**（出流 / 收流 / 目标 / 源码率 / 分辨率帧率 / 编码格式）。

为什么必须分开：观众端收到的字节数 ≠ 源文件码率 ≠ 录制器配置值。混着标就是在骗人。

### 16.2 改了哪些文件

| 文件 | 改了什么 |
| --- | --- |
| `src/renderer/lib/playlist.js` | 码率计量器：`_startBitrateMeter` / `_stopBitrateMeter` / `_resetBitrateBaseline` / `_sampleBitrate`；`getState()` 增 `bitrate` |
| `src/renderer/components/BroadcastVideo.vue` | `pushSample` / `rateFromSamples` / `startStatsTimer` / `stopStatsTimer` / `updateStats` / `formatBitrate`；computed `bitrateSummary` / `bitrateTip`；模板加 `.stage-chip-stat` |
| `src/renderer/components/AppIcon.vue` | 新增 `signal` 图标（4 格信号） |
| `src/renderer/lib/i18n.js` | 新增 10 个 `bv.bitrate*` 键（中英各一份） |

### 16.3 数值验证（全部内容级实测，不是推断）

**验证 A —— 源码率 vs ffprobe 同一文件同一时段**

小夹具（8.023 s，AAC MKV，320×180@15）：解码字节计数的终值与 ffprobe 分包求和
**完全一致**（视频 23,999 B、音频 60,174 B）⇒ 计量口径本身是准的。

大文件（`S:\share\hecate-aac\Incredibles.2.2018.1080p.WEB-DL.H264-FGT.aac2ch.mkv`，
3,054,669,910 B，1920×804@23.976，AAC 48 kHz 2ch）：

| 量 | 探针实测 | ffprobe 实测 | 误差 |
| --- | --- | --- | --- |
| 视频码率 | 2,640,601 bps | 2,648,175 bps | **−0.3%** |
| 音频码率 | 196,389 bps | 194,588 bps | **+0.9%** |
| 帧率 | 23.968 | 23.976 | **−0.03%** |

（探针窗口 media 3.10–62.72 s；ffprobe 窗口 [0,60] s，`-show_entries packet=size` 分包求和。）

**验证 B —— 出流码率 vs 录制产物**

| 次 | 探针自算（分片字节 ÷ 时间） | 产物（ffmpeg 解码出的时长） | 误差 |
| --- | --- | --- | --- |
| 大文件 | 995,965 bps | 1,867,509 B ÷ 15.03 s = 993,616 bps | **+0.24%** |
| 小文件 | 982,032 bps | 1,841,359 B ÷ 15.03 s = 980,178 bps | **+0.19%** |

**验证 C —— 界面（DOM 级断言，不是看图猜）**

把**真实的** `BroadcastVideo.vue` 挂起来喂实测数据，读回 `.stage-chip-stat` 的文字与 tooltip：

| 场景 | chip 文字 | tooltip |
| --- | --- | --- |
| 主播端 / 轮播源 | `Out 1.62 Mbps` | 出流(实测) + 目标码率(配置值) + 源码率(实测 2.64 Mbps / 196 kbps) + `1920×804 @ 23.97 fps` + 容器/编码格式(配置目标) |
| 主播端 / 摄像头源 | `Out 1.62 Mbps` | 同上但**没有源码率**（摄像头是未编码的原始采集，拿不到码率） |
| 观众端 | `In 1.62 Mbps` | `Inbound bitrate (measured from received chunks)` + 容器/编码格式(配置目标) |
| 观众端 / 还没收到数据 | *chip 不渲染* | — |

### 16.4 读数为什么会跳

视频是 VBR 的：电影里一段静止画面，码率能从 4 Mbps 掉到 34 kbps。
实测证据：ffprobe 对同一文件逐秒求和，45–48 s 那四秒就是 **34 kbps**（画面几乎不动），
所以界面上那一段读数掉到 0.8–1.3 Mbps 是**内容本身**，不是测错。

因此：

- 源码率显示的是**最近约 6 秒的时间加权平均**（不是某一秒的瞬时值，也不是对每秒码率求算术平均）；
- 出流 / 收流显示的是**最近 6 秒窗口内分片字节 ÷ 实际时间**，窗口不足 1.5 s 或已经停流则**不显示**，
  不拿一个数糊弄人。

### 16.5 口径边界（哪些是「实测」，哪些不是）

- **源码率 / 出流 / 收流是实测**；**目标码率是配置值**；tooltip 里逐行写明，不会混。
- tooltip 的「容器 / 编码格式」行是**配置目标**（`MediaRecorder` / `MediaSource` 用的那个
  `mimeType` 字符串），**不是**对实际输出码流做的探测 —— 这一行不构成「实际编码格式已确认」的证据。
- **收流码率不会被 WS 与 P2P 双通道重复计**：同一个窗口里 `startTransport()` 只选一条链路
  （`p2pAvailable()` 是 preload 级的窗口级开关），所以 `ws.onmessage` 与 `p2pOnMedia` 不可能
  同时喂同一个实例的 `inSamples`。唯一的例外是显式开启 `HECATE_P2P_FORWARD_WS=1`
  （P2P 收来的分片额外转发一份到 WS 房间）时，两条链路会同时有数据；该开关默认关闭。
- 验证 B 里的录制用的是探针默认的 MediaRecorder 参数，**不是**生产的 1.5 Mbps 配置，
  所以 B 只能说明**计量公式**准确，不能声称「生产配置下的出流码率已验证」。

### 16.6 还没做的

- **没在真实应用窗口里点过**：组件级 UI 探针只验了 DOM 文本；真实窗口里的观感
  （chip 的位置、换行、hover 提示）未人工复核。
- macOS / 其它 Chromium 版本未验 `webkitVideoDecodedByteCount` 是否存在
  （不存在时整个字段留空，不显示，不猜）。

---

## 17. Peer 面板：已连接的节点 + 每个节点的带宽统计（2026-12-30）

本轮做了两件事：顶栏 About 按钮改成纯图标；主播端和观众端都加上「已连接的节点列表 +
每个节点的收发带宽」面板。

### 17.1 左上角 About 按钮改成纯图标

`src/renderer/App.vue` 顶栏的 About 按钮去掉了「About」文字，只留 `info` 图标：

- class 由 `btn btn-ghost btn-about` 改成 `btn btn-icon btn-ghost btn-about`；
- 删掉 `<span>{{ t('about.entry') }}</span>`，i18n 里的 `about.entry`（中英各一条）一并删除；
- **保留** `:title="t('about.title')"` —— 鼠标悬停仍有「关于 hecate / About hecate」提示，
  文字信息没有丢，只是不再常驻占位。

DOM 级断言（挂载真实的 `App.vue`，直接读按钮）：

| 项 | 实测 |
| --- | --- |
| 按钮文字 | `""`（长度 0） |
| 子元素 | 只有 `svg`（1 条 path） |
| title | `About hecate`（英文界面） |
| 对照：设置按钮 | 同样文字长度 0、1 条 path —— 两枚纯图标按钮形态一致 |

### 17.2 面板

舞台工具条上多了一枚 `users` 图标芯片：**节点 {count}**（英文界面 `Peers {count}`）。

- **进房即显示**，哪怕一个节点都没有也显示「节点 0」——这样能一眼分清
  「房间里还没人」和「这个功能没工作」；链路还没建起来时（transport = none）不渲染芯片。
- 默认收起，点芯片展开面板（再点收起）。
- 面板头部：标题 + 链路标签（`P2P` / `WebSocket`）。
- 每一行：节点标识 / 角色标签 / `↑ 发出` `↓ 收到` / `累计 ↑x ↑y`。
  角色标签有四种：**本机**（WS 链路里服务器把自己也列进去了）、**主播**、**观众**、
  **握手中**（连接已建立但还没完成状态交换）。
- 节点标识：P2P 是 16 位十六进制 id，显示前 8 位加省略号（`a1b2c3d4…`）；
  WS 是 uid，超长截断。
- 一个节点都没有时面板里显示「还没有连上任何节点」。

### 17.3 字节从哪来：两条链路，两套来源

渲染层只拿**累计字节**，速率统一在渲染层差分出来（时间基准只有一处，两边不会各算一套口径）。

**P2P 链路**（主力）

- `src/main/p2p.js`：每条 hyperswarm 连接（peer）记 `bytesIn` / `bytesOut`，
  口径是**线缆字节**（含 14 字节帧头）。入向按 `FRAME_HEADER + 载荷长度` 累加，
  出向按 `conn.write(frame)` 的 `frame.byteLength` 累加（本身已含帧头）——
  两边同口径，不存在「入向少 14 字节/帧」的系统性偏低。
- `diagnostics().peerStates[]` 暴露 `bytesIn` / `bytesOut` / `stateSeen`；
- `src/main/p2p-hub.js` 的 `peerStats(roomId)` 把它们整理成
  `{ transport:'p2p', role, peers:[{id, role, hop, rtt, stateSeen, bytesIn, bytesOut}] }`；
- `src/main/index.js` 的 IPC `peer:stats` 转发；`src/preload/preload.js` 暴露
  `peerStats(roomId)`；渲染层**每秒轮询一次**。

**WS 链路**（回退 / 对照）

- WS 服务器住在**主播进程**里，观众在别的进程，自己看不见房间里还有谁 —— 只有服务器知道。
- 所以服务器给每个客户端记 `bytesIn` / `bytesOut`，并**每 2 秒**往房间里推一条
  JSON **文本**帧：`{ type:'hecate-peers', roomId, peers:[{uid, bytesIn, bytesOut, connectedAt}] }`。
- 媒体是**二进制**帧，渲染层按类型分流：`typeof message.data === 'string'` → 控制消息，
  否则 → 媒体进 MSE。（老版本渲染层没有这个分支，会把 peer 列表当媒体喂给 MSE，
  所以这条控制帧是**协议变更，两端必须同版本**。）

### 17.4 速率怎么算

渲染层 `src/renderer/lib/peer-stats.js`：

- 窗口 = 最近 **6 秒**；
- **排除最老的一片**（那片跨在窗口边界上，算进来会把速率压低）；
- 窗口跨度不足 **1.5 秒** → 不给数（显示「测量中…」，不编一个假数）；
- 差分得到的是 **bit/s**，与出流 / 收流码率共用同一个格式化函数；
- 累计字节**归零**视为对端重连（新的连接 = 新的计数器），旧样本作废，
  否则速率会算出负数。

### 17.5 验证（全部内容级）

**A. UI DOM 断言**（挂载真实的 `BroadcastVideo.vue` / `App.vue`，读 DOM 文本，不看图）

| 场景 | 实测 |
| --- | --- |
| 主播端 P2P，0 个节点 | 芯片文字 `Peers 0`（面板里是「还没有连上任何节点」）——**进房就有芯片**，能分清「没人」和「功能没工作」 |
| 链路还没建起来（transport = none） | 芯片不渲染 |
| 主播端 P2P，2 个节点 | 芯片文字 `Peers 2`；面板**默认不渲染**；点开后 2 行，角色分别是 `viewer` / `handshaking`，标识 `a1b2c3d4…` / `ffeeddcc…` |
| 速率数值（假时钟，4 个采样点） | 期望 ↑1.60 Mbps / ↓800 kbps，实测 **↑ 1.60 Mbps ↓ 800 kbps**（完全一致） |
| WS 控制帧 | 链路标签变 `WebSocket`；`uid` 等于自己的那行角色是 `this node` |
| 计数器归零 | 累计字节归 `0 B`，速率回到 `measuring…`（旧样本已作废） |
| 无关 / 非法控制消息 | peer 列表长度不变，不抛异常 |

**B. WS 链路端到端字节对账**（真实主进程 WS 服务器 + 两个 node 客户端）

客户端 A 向服务器发 123,456 B 二进制分片，客户端 B 收到，然后从服务器下发的
`hecate-peers` 控制帧里把每个 peer 的计数读回来对账：

| 断言 | 实测 |
| --- | --- |
| B 实际收到 | 123,456 B（= 发出量） |
| A 的 `bytesIn` | 123,456 B |
| B 的 `bytesOut` | 123,456 B |
| A 的 `bytesOut` / B 的 `bytesIn` | 0 B（没互相发过） |
| 两端都收到控制帧 | 各 3 帧，`type = hecate-peers` |
| 两端看到的 peer 列表 | 一致（都是 clientA + clientB） |

**C. P2P 链路端到端字节对账**（本机自建 DHT 引导节点 + 两个进程，一条真实 hyperswarm 连接）

主播发 10 片 × 5,000 B 载荷（媒体线缆字节 = 50,000 + 10×14 = **50,140 B**）：

| 量 | 实测 |
| --- | --- |
| 观众侧 peer `bytesIn` | 50,869 B |
| 主播侧 peer `bytesOut` | 50,781 B |
| 两者差 | 88 B（控制帧，见 §17.6） |
| 观众侧收到的媒体载荷 | 50,000 B（10 片全到） |
| 角色识别 | 主播侧看到对方 `role=peer`，观众侧看到对方 `role=pub` |

**D. 控制帧不污染媒体流**

喂一个 JSON 文本帧 → 媒体队列 `datalist` 长度**不变**（0 → 0），peer 列表已更新；
再喂一个二进制帧 → `datalist` 变 1。说明分流生效。

### 17.6 口径边界

- **两条链路的字节口径不同，不要跨链路相加比较**：P2P 是应用层线缆字节（含 14 B 帧头），
  WS 是 WebSocket 消息负载字节（不含 WS 自身的协议开销）。
- **P2P 两侧差几十字节是正常的**：入向计的是收到的**所有**帧（含控制帧），
  出向计的是经 `_writeFrame` 写出的帧，而候选列表那条帧走的是 `conn.write`、不计入出向 ——
  实测差 88 B。
- 速率是**最近约 6 秒的平均**，不是瞬时值；内容本身有起伏时读数会跟着动。
- WS 链路的 peer 列表是**服务器推**的：服务器进程不在了就没有列表。
- 累计字节是**单调计数器**，对端重连后从头计。

### 17.7 还没做的

- **没在真实应用窗口里人工复核**面板的观感（位置、换行、hover 提示）——组件级探针只断言了 DOM 文本。
- P2P 侧只在**本机双进程 + 自建 DHT**下实测过，**没有跨公网多 peer 的实测**。
- 本轮**改了 `src/main/`**（`index.js` / `p2p.js` / `p2p-hub.js`），
  因为每条 hyperswarm 连接、每个 WS 客户端的字节数只有主进程数得出来。
  这些改动**未提交**，请在合入前确认没有和别的会话的改动打架。

## 18. 直播中的「跳过 + 列表点选」（2026-12-30）

### 18.1 需求与边界

主播在轮播直播**进行中**就能直接点列表跳到任意视频，或按「跳过」跳到下一个，不必停播。

- **只做 UI 接线 + UI 侧重试机制**，**不改 `src/renderer/lib/playlist.js`**：
  引擎层 `playFile(index)` / `next()` / `skip()` 已经够用（§6.3 有背书）。
- 改动文件：`src/renderer/components/BroadcastVideo.vue`、`src/renderer/lib/i18n.js`。

### 18.2 面板长什么样

舞台左下角一块 `.pl-panel-live`，**仅**在 `mode === 'server' && isBroadcast && sourceMode === 'playlist'`
时出现（即轮播直播中才有；普通 WebM 直播看不到这块面板）。

```
[ 轮播控制   点文件直接跳转，「跳过」播下一个                        ▾ ]
[ 正在播：八仙.mp4                                          [ 跳过 ] ]
[ 1  八仙.mp4   12.4 MB ]   ← 当前正在播的这一行高亮
[ 2  clipB.mp4    8.1 MB ]
[ 3  clipC.mp4    9.7 MB ]
```

| 元素 | 行为 |
| --- | --- |
| `.pl-title-btn` | 标题行按钮，点一下折叠/展开（唯一能写 `playlistPanelOpen` 的地方） |
| `.pl-now` | 当前文件名（`bv.playlistNowPlaying`）+ 「跳过」按钮 `.pl-btn` |
| `.pl-file-btn` | 每行一个**真 `<button>`**（不是 div）：序号 / 文件名 / 大小 |

- 当前正在播的那一行带 `.is-current` 高亮，跟着引擎的 `index` 走。
- 切换进行中：列表行和「跳过」按钮全部 `disabled`（`playlistSwitching`）。
- 点**当前正在播**的那一行 = 不做任何事（不发请求、不切）。

### 18.3 切换是怎么做的（为什么不能只调一次 `playFile`）

引擎侧有两道门，直接调一次是不够的：

1. **正在切换中**（`_switching`）时再调 `playFile` → 这次请求会被**直接丢掉**；
2. 目标文件解不出来 → 引擎**自动跳下一个**（不是我们要的那个）。

所以 UI 侧用「**重发 + 轮询**」：

```
每 250 ms：重发 player.playFile(target)，并轮询 player.getState().index === target
```

- **超时窗口 20 s，必须盖过引擎自己的 `loadTimeout`（15 s）**，否则「大文件加载慢一点」会被误判成切换失败。
- **失败判定按 `detail.index` 对齐目标**：只有引擎报的 `detail.index === playlistSwitchTarget`
  且错误码是 `playlistFileFailed` / `playlistAllFailed` 时，才算**这次**切换失败，
  置 `playlistSwitchFailed` 并 `$emit('error', 'err.playlistSwitchFailed')`。
- 引擎**自己**按播放进度推进到下一个文件（`onFileChange`）时，只更新
  `playlistIndex` / `playlistTotal`，**不**发起任何切换请求。

### 18.4 `markRaw`：播放器实例不能进响应式

`playlistPlayer` 里装着 `<video>` 元素和 `AudioContext`。放进 Vue 的 `data`，Vue 会给它套一层
Proxy，于是 `video.src = url` / `video.load()` 这类**平台对象调用**带着 Proxy 当 `this` →
Chromium 直接抛 `Illegal invocation`。所以：

```js
self.playlistPlayer = markRaw(player)   // 引擎对象不进响应式
```

实测：整个直播 + 多次切换全程**没有** `Illegal invocation`，也没有未捕获异常。

### 18.5 实测（全部内容级，不看图）

环境：3 个 13.9 MB 的 mp4（`.smoke/plswitch/media/{a,b,c}.mp4`）、
源码实例 `electron.exe H:\code\hecate-app --remote-debugging-port=9441`、
`HECATE_ROOM_ID=PLSW1`、`HECATE_WS_PORT=7799`、`HECATE_P2P=0`。
点击用 CDP 合成点击（`trusted:false`）注入，同时装全局点击记录器。

| 动作 | 合成点击数 | 切换请求数 | 引擎 index | 当前文件 |
| --- | --- | --- | --- | --- |
| 点列表第 2 行（b.mp4） | 1 | 1（`HE:PL switch -> 2/3` → `ok -> 1`） | 2 → 1 | c.mp4 → b.mp4 |
| 点「跳过」 | 1 | 1（`-> 3/3` → `ok -> 2`） | 1 → 2 | b.mp4 → c.mp4 |
| 点当前正在播的那一行 | 1 | **0** | 不变 | 不变 |

DOM 断言：`.pl-panel-live` 存在，3 行**全是** `<button>`，行文
`1 a.mp4 13.9 MB` / `2 b.mp4 13.9 MB` / `3 c.mp4 13.9 MB`；
`currentRow`（高亮行）与 `uiIndex`、`engine.index` 三者一致。

切换之后链路仍然活着：`stageTracks = [audio live, video live]`、`stageActive = true`、
`readyState = 4`、`paused = false`、`audioState = running`、`currentHasAudio = true`；
出流字节在 3 s 内从 727935 涨到 747719（`outBytes` 增长 = 真的在推流）。

**引擎自动轮播**：`playlist file -> 3/3 c.mp4`、`playlist file -> 1/3 a.mp4` 这类日志出现时
**没有**对应的切换请求 —— 那是引擎按播放进度自己往前走并绕回一圈，
所以「index 自己变了」不等于「UI 发了请求」。

### 18.6 第一轮那组"多出来的请求"是什么

- 第一轮实例（**没装**点击记录器）观测到：面板自行折叠 + 4 次切换请求（`1/3`、`2/3`、`3/3`、`2/3`）。
- 第二轮干净实例加了全局点击记录器（capture 阶段记录 `e.isTrusted`）后，这些"多出来的"请求
  **逐条对应 `trusted:true` 的真实鼠标点击**（Skip ×2、b.mp4、a.mp4、c.mp4）；
  面板折叠对应一次真实点击折叠箭头（`▾`）。
- 代码侧佐证：应用里**没有**自动折叠 / 自动切换的路径 ——
  `playlistPanelOpen` 全仓只有标题按钮 `@click` 一处写入；
  `switchPlaylistTo` 只有列表行和「跳过」两个调用点。
- **口径**：第二轮把成因查清了；第一轮那台实例没有记录器、无法回溯，**不对它下结论**。

### 18.7 口径边界（哪些是实测，哪些没测）

**实测**：正常路径（点选 / 跳过 / 点当前行）、DOM 结构、索引一致性、
切换后轨道存活与出流增长、无 `Illegal invocation`。

**没测**：

- **失败路径**（目标文件解不出来 → `detail.index === target` 判定 → 报错提示）：
  本轮没有坏文件样本，这条分支**没跑过**。
- **20 s 超时路径**同理没跑过。
- **观众端（peer）在切换瞬间的观感**（是否黑屏 / 卡顿）没测。
- 切到**无音轨**文件时的告警沿用引擎既有逻辑（§15），本轮没专门测。
- 没有按界面观感逐项人工复核面板（位置 / 换行 / hover）。

### 18.8 新增的 i18n 键

中英两表**逐键对齐**校验通过，当前各 **189** 键：

```
bv.playlistLiveTitle          bv.playlistPickHint
err.playlistSwitchFailed
```


## 19. 轮播面板的控件规格统一（2026-12-30）

### 19.1 需求与边界

反馈：新增的轮播控件全都堆在播放器下面，**高矮胖瘦不一**，看着像几种不同控件拼起来的。

选定改法（用户确认）：

- **面板位置不动** —— 仍是 `.pl-panel` 的 `left:12px / right:12px / bottom:56px` 浮层，贴着舞台底部工具条；
  本轮**只统一控件规格与视觉**，不动结构、不改位置。
- 改动文件：仅 `src/renderer/components/BroadcastVideo.vue`（CSS + 两个 aria 属性）。
  **不涉及** i18n（键数仍是 189）、**不涉及**引擎 `src/renderer/lib/playlist.js`、不动版本号。

### 19.2 做法：四个 CSS 变量统一规格

变量定义在 `.pl-panel` 上，面板上所有控件共用同一套值：

| 变量 | 值 | 作用 |
| --- | --- | --- |
| `--pl-ctl-h` | `28px` | 控件高度（标题行 / 正在播行 / 跳过 / 列表行） |
| `--pl-ctl-radius` | `8px` | 圆角 |
| `--pl-ctl-font` | `12px` | 控件正文字号 |
| `--pl-ctl-inset` | `8px` | 内容左内缩（标题行 / 正在播行 / 列表行对齐用） |

配套调整：

- 边框、hover、`:focus-visible` 描边、当前态、禁用态**各只有一套写法**（之前散在多处的写法合并到控件基类上）。
- **没有用负外边距去「顶」齐**，所以列表不会横向溢出（实测 `scrollWidth === clientWidth`）。
- 标题行从「像标题的 div」改成**真 `<button>`**（`border: 1px solid transparent` + hover `var(--surface-2)` + focus 描边），
  并补 `aria-expanded`（`true` / `false`）。
- 列表行补 `aria-current="true"`（**只有当前行有**，其余行是 `null`）。
- 「跳过」用强调色（accent 描边 + accent-soft 底 + accent 字 + 字重 500），和普通列表行拉开层级。
- 序号列改成 `flex: none; width: 16px` 等宽右对齐，各行序号对得齐；文件大小 `flex: none`，不再被挤。

### 19.3 实测（内容级，不看图）

环境同 §18.5（3 个 13.9 MB 的 mp4、源码实例 + CDP 9441、`HECATE_ROOM_ID=PLSW1`、`HECATE_WS_PORT=7799`）。
采样四组：**宽 843 / 窄 520 × 暗色 / 亮色**。

**高度**（改前为此前一轮测得的数值）：

| 控件 | 改前 | 改后（四组一致） |
| --- | --- | --- |
| 标题行 `.pl-title-btn` | 24px | **28px** |
| 正在播行 `.pl-now` | 无固定高 | **28px** |
| 跳过 `.pl-btn` | 30px | **28px** |
| 列表行 `.pl-file-btn` | 20px | **28px** |

**改后实测数值**：

| 项 | 宽 843 | 窄 520 |
| --- | --- | --- |
| 面板 `.pl-panel-live` | 460 × 176，padding 10px，圆角 12px | 458 × 176，同上 |
| 标题行按钮 | 438 × 28，圆角 8px，文字 12.5px/600 | 同上 |
| 正在播行 | h = 28 | h = 28 |
| 跳过按钮 | 49 × 28，12px/500 | 同上 |
| 列表行 | 438 × 28，12px，圆角 8px | 436 × 28 |
| 序号列 | 16px 等宽右对齐 | 同上 |

**对齐 / 溢出 / 可访问性**（四组全部相同）：

- `.pl-list`：`scrollWidth === clientWidth`（438/438、436/436）→ **没有横向滚动条**；
  面板自身 `scrollWidth === clientWidth`（458/458、456/456）。
- 左对齐：标题文字 x = 51（按钮内缩 8px + 边框 1px）、「正在播」文字左内缩 8px、文件名 x = 77。
- `aria-expanded = "true"`；`aria-current` = `["true", null, null]`（只有当前行有值）。

**亮色主题**：面板底 `rgb(255,255,255)` / 边框 `rgb(231,231,227)`；跳过按钮底 `rgb(238,242,255)`、
描边与文字 `rgb(47,91,255)`。

**长文件名**：把首个文件名替换成超长串后，`scrollWidth 404 > clientWidth 342`，
`text-overflow: ellipsis` 生效，列表**没有**出现横向滚动条。

**开播前的目录面板**（与直播面板共用外壳，本轮也受 `.pl-panel` 改动影响）复核：
输入框 357 × 28、按钮 73 × 28、圆角均 8px、列表无横向溢出；
该面板里的文件行**不是按钮**（只是文本行，高 18px），因此保持紧凑排布。

### 19.4 口径边界（哪些是实测，哪些没测）

**实测**：上表全部数值（DOM 断言 + 计算样式采样）、四组主题 / 宽度组合的溢出与对齐、aria 属性、
超长名截断、开播前面板未跑版。

**没测**：

- **没有人工按观感复核**（位置、换行、hover 观感）—— 本轮判定口径是内容级，不看图。
- 窄窗口（520px）是 **CDP 视口模拟**（`Emulation.setDeviceMetricsOverride`），
  **不是**把 Electron 窗口真的拖窄；真实窗口 resize 下的表现没测。
- 超长文件名是**注入文本**验证截断，不是真的放了一个超长名文件。
- hover / `:focus-visible` 只做了样式层断言，没有用真实鼠标逐个走一遍。
- 真实窗口的缩放（Windows 显示缩放 125% / 150%）下有没有 1px 错位，没测。

## 20. 底栏控件归位、画面四角分工、码流常驻（2026-12-30）

### 20.1 需求与做法

四条反馈一起做：

| # | 需求 | 做法 |
| --- | --- | --- |
| 1 | 轮播控制、音频设备选择移到底栏「结束并返回」右侧，底栏几个按钮大小一致 | 控件用 `<Teleport defer>` 落到 `App.vue` 的 `#room-foot-host`（排在「结束并返回」之后）；底栏所有控件高度统一走 `--foot-h: 34px` |
| 2 | 码流用最近约 20 秒平均、并且持续显示 | 采样窗口 6 s → 20 s；`rateFromSamples` 不再返回 `null`（算不出按 0 算）；芯片的显示绑「在不在播」而不是「有没有算出数」 |
| 3 | 频道 id 移到右上、peers 按钮移到右下 | 频道 id 移到画面右上角浮层；工具条右侧那组芯片（摄像头名 / 静音告警 / 码率 / peers）合成一个 `.stage-bar-right` 组整体靠右，peers 是组内最后一个 → 落在画面右下角 |
| 4 | 主播房间「正在播」移到播放器左上 | 移到画面左上角浮层 `.stage-tl` |

改动文件：`src/renderer/components/BroadcastVideo.vue`、`src/renderer/App.vue`、
`src/renderer/assets/styles.css`。**不涉及** i18n（键数仍是 189）、**不涉及**引擎
`src/renderer/lib/playlist.js`、不动版本号。

### 20.2 为什么用 Teleport 而不是把状态上抛

「轮播控制」开关和「本机监听 + 输出设备」的状态、事件全在 `BroadcastVideo` 里
（`playlistPanelOpen` / `sinkDeviceId` / `audioOutputs` / `localAudio` …，四个事件）。
搬到 `App.vue` 要把十几项状态和四五个事件来回倒，收益只是换个渲染位置、代价很大。

`<Teleport defer to="#room-foot-host">` 让控件**物理上**待在底栏（排版跟「结束并返回」
一致），状态和事件原地不动。`defer` 是必需的：底栏容器在 DOM 里排在 `BroadcastVideo`
之后，同一轮渲染时尚不存在。

底栏统一高度用 `--foot-h`（定义在 `.room-foot` 上，会继承到 Teleport 过去的内容）：
`.room-foot .btn { height: var(--foot-h) }` + `.room-foot .btn-icon { width/height: var(--foot-h) }`
（`.btn-icon` 全局是 32×32，比 `.btn` 矮，不覆盖就永远差 2px）。
音频输出设备下拉是个 `<label>`，自己做成 `.btn` 的外观并占同样的高度。

### 20.3 码流：20 秒平均 + 持续显示

- `pushSample` 的滚动窗口 6000 ms → **20000 ms**；
- `rateFromSamples` 的窗口同样 20 秒，**永不返回 `null`**：
  数据不足、流停了（最后一片超过 3 秒没更新）、窗口跨度不足 1.5 秒，一律按 **0** 算；
- `formatBitrate(0)` 现在返回 `"0 bps"`（以前 `bps <= 0` 返回空串 —— 空串会让芯片看着像
  「什么都没显示」）；
- 摘要与提示里的判断从「真值」改成「字段在不在」：0 也得占一行；
- `updateStats` 里出流只在主播端、收流只在观众端（另一边留 `null`），
  否则观众端提示里会冒出一行「出流 0 bps」；
- 芯片的 `v-if` 从 `streamStats` 改成新计算属性 `showBitrateChip`：
  主播端绑 `isBroadcast`、观众端绑 `status === 'receiving' || 'playing'`。
  之前绑 `streamStats`（统计一停就变 `null`）→ 芯片整个消失，这就是「码流时有时无」。

### 20.4 顺带修掉的一个 bug（要求 4 依赖它）

「正在播」之前**从来没显示过**：`startPlaylistSource()` 里 `await player.start()` 期间引擎
已经回调了 `onFileChange`（`playlistIndex` / `playlistTotal` 被设上），
随后同一函数里的一句 `self.playlistNowPlaying = ''` 又把刚设上的文件名抹掉了。
改成**在 `player.load()` 之前**清（清上一场残留），并在 `start()` 之后不再清。

### 20.5 实测（内容级，不看图）

环境同 §19.3（源码实例 + CDP 9441，`HECATE_ROOM_ID=PLSW1`、`HECATE_WS_PORT=7799`，
轮播目录 `S:\share\list2`、13 个文件）。采样四组：**宽 843 / 窄 520 × 暗色 / 亮色**；
观众端另起一个实例（CDP 9442，自动加入同一房间）。

**底栏控件（四组完全一致）**：

| 控件 | x | 宽 × 高 |
| --- | --- | --- |
| 开始/停止直播 `.btn-primary` | 18 | 145 × **34** |
| 结束并返回 `.btn` | 173 | 143 × **34** |
| 轮播控制 `.foot-ctl-btn` | 326 | 158 × **34** |
| 本机监听开关 `.foot-ctl-icon` | 494 | 34 × **34** |
| 音频输出设备 `.foot-select` | 538 | 206 × **34** |

- 五个控件高度**全部 34px**（`allSameHeight: true`），圆角 10px（图标按钮 9px）；
- 顺序实测「轮播控制 x=326 > 结束并返回 x=173」→ 确实排在它右侧；
- 底栏 `scrollWidth === clientWidth` → **没有横向滚动条**；
  窄 520 时底栏折行成两行（高度 34 → **78**），仍无横向滚动条。

**画面四角（相对 `.stage` 的坐标，四组一致）**：

| 元素 | 实测 |
| --- | --- |
| 左上「正在播」 `.stage-tl .stage-chip` | x = 13, y = 13，文字 `Now playing: 111.mp4` |
| 右上频道 id `.stage-tr .stage-chip` | x = 744, y = 13，距右边 13px，文字 `PLSW1` |
| 右下 peers 按钮 `.stage-peer-toggle` | 距右边 13px、距底 17px，文字 `Peers 1` |
| 码率芯片（工具条右侧组内） | 距右边 103px，文字 `Out 1.29 Mbps · Source 1.45 Mbps` |

角落芯片有深色底衬（`rgba(0,0,0,0.45)`），长文件名按 ellipsis 截断（上限 460px）。

**码流常驻**：

- 主播端开播后一直显示 `Out 1.29 Mbps · Source 1.45 Mbps`（四组一致）；
  悬停提示五行齐全（出流实测 / 编码器目标 / 源码率 / 分辨率 / 容器格式）。
- 观众端：刚进房时显示 `In 0 bps`（**芯片在，数字是 0**，不是消失），
  20 秒后变成 `In 799 kbps` —— 说明 20 秒平均在收流侧同样生效。

**观众端底栏**：只有「Leave room」一个按钮（123 × **34**），`#room-foot-host` 不存在
（`hostExists: false`）、`.foot-ctl` 不渲染 → Teleport 没有落到观众端。

### 20.6 口径边界（哪些是实测，哪些没测）

**实测**：上表全部数值（DOM 断言 + 计算样式采样）、四组主题 / 宽度组合的底栏等高与顺序、
角落坐标、码率芯片的常驻与数值变化、观众端底栏不含 Teleport 内容。

**没测**：

- **没有人工按观感复核**（位置、换行、hover 观感）—— 本轮判定口径是内容级，不看图。
- 窄窗口（520px）是 **CDP 视口模拟**（`Emulation.setDeviceMetricsOverride`），
  **不是**把 Electron 窗口真的拖窄；真实窗口 resize 下的表现没测。
- 观众端只测了**宽 843 / 亮色**一组，暗色与窄窗口没测。
- 「In 0 bps」是观众刚进房、还没收到分片时的状态；**没有**测「流断掉之后」是否回到 0
  （代码里按「最后一片超过 3 秒没更新 → 0」实现，但没实测到断流场景）。
- hover / `:focus-visible` 只做了样式层断言，没有用真实鼠标逐个走一遍。
- Windows 显示缩放（125% / 150%）下的 1px 错位没测。



## 21. 开播前的源切换控件挪到底栏「开始直播」左侧（2026-12-30）

### 21.1 需求

进入 create a room 后，播放区域**左下角**的「摄像头 / 选择摄像头」下拉，以及
「选择轮播」按钮，都挪到底栏，排在 **"Start streaming" 按钮的左侧**。

### 21.2 做法

- 画面工具条 `.stage-bar` 里的源切换组（`.stage-source`：摄像头 / 本地轮播两个按钮）
  和摄像头设备下拉（`.stage-device`）**整块删掉**，改写成
  `<Teleport defer to="#room-start-host">` 里的 `.foot-src`（一个按钮 + 一个按钮 +
  摄像头下拉）；
- `App.vue` 的 `.room-foot` 里新增落点
  `<span id="room-start-host" class="room-foot-host room-foot-host-start">`，
  **排在「开始/停止直播」按钮之前** —— 底栏是 flex，DOM 顺序即视觉顺序，
  所以「排在前面」就是「在它的左侧」；
- 状态（`sourceMode` / `cameraDeviceId` / `cameraOptions`）**没有上抛**，
  沿用 §20 的做法：控件物理上搬到底栏，状态和事件原地不动；
- 外观复用底栏已有的 `.foot-ctl-btn` / `.foot-select` / `.foot-select-el`，
  高度统一走 `--foot-h`（34px）；全局 `.device-select` 的白字被 `.foot-select-el`
  覆盖成 `--ink`（那个白字是给画面上深色浮层准备的）；
- `styles.css` 里已经没人用的 `.stage-device` 规则删掉。

### 21.3 开播后为什么是「保留但禁用」，不是「消失」

> **本节结论已被 §24 取代**：§24 按用户要求改成「开播后整组隐藏」，本节保留为历史记录。

原来这组控件在画面工具条里是**开播后直接消失**（源在 `recorder.start()` 时就锁死了，
换源只能停掉重建 recorder，观众端会花屏）。照搬这个行为会出一个小问题：
这组控件现在紧挨着「开始/停止直播」按钮，一旦消失，主按钮会在**开播瞬间横向跳
两百多像素**。

所以改成：**开播后保留在原地，但 `disabled`**，标题改成
「直播中不能切换源」/ "Source is locked while streaming"，透明度 0.45（沿用全局
`.btn:disabled`）。既守住了「直播中不能换源」，主按钮位置也不动
（实测 `Start/Stop` 按钮 x 始终是 319）。

> **已过时**：当时的顾虑是「控件消失会让主按钮横向跳两百多像素」。§23 把动作按钮
> 挪到底栏右端并用 `margin-left: auto` 贴右之后，这个顾虑不再成立；§24 据此把
> 控件改成**整组隐藏**。

### 21.4 实测（内容级，不看图）

源码实例 + CDP 9441（`HECATE_ROOM_ID=PLSW1`、`HECATE_WS_PORT=7799`、`HECATE_AUTO_BROADCAST=0`）。
采样四组：**宽 1200 / 窄 520 × 暗色 / 亮色**。

**底栏 DOM 顺序与坐标（宽 1200，四组一致）**：

| 元素 | x | 宽 × 高 |
| --- | --- | --- |
| `#room-start-host`（源切换组落点） | 18 | 291 × 34 |
| 摄像头按钮 `.foot-ctl-btn` | 18 | 34 × **34** |
| 本地轮播按钮 `.foot-ctl-btn` | 62 | 34 × **34** |
| 摄像头设备下拉 `.foot-select` | 106 | 212 × **34** |
| 开始/停止直播 `.btn-primary` | 319 | 146 × **34** |
| 结束并返回 `.btn` | 476 | 143 × **34** |
| `#room-foot-host`（轮播控制等） | 629 | 0 × 0 |

- 判定：`allLeftOfStart: true`（两个源切换按钮的右边界都 ≤ 开始按钮的 x=319）、
  `camSelectLeftOfStart: true`（下拉右边界 309 ≤ 319）、
  `sameRowAsStart: true`（与开始按钮同一行）；
- 高度：`heights = [34, 34, 34, 34]`，`allSameHeight: true`；
- 底栏 `scrollWidth === clientWidth` → **没有横向滚动条**；窄 520 时
  「结束并返回」折到第二行（x=18），仍无横向滚动条；
- **画面工具条里已经空了**：`.stage-bar` 的子节点只剩
  `BUTTON.stage-btn`（最大化）和 `DIV.stage-bar-right`；
  `stageSrcBtns: 0` / `stageDevice: 0` / `selects: 0`；
  源切换控件与 `.stage` 的矩形**不相交**（`inStage: [false, false]`）。

**摄像头下拉的内容**：`System default` / `Full HD webcam (1bcf:2283)` /
`OBS Virtual Camera`（3 项，`disabled: false`）。

**切到「本地轮播」**：轮播按钮 `is-on`（accent 配色）、摄像头按钮取消高亮、
摄像头下拉**消失**（`selectPresent: false`）、画面里出现目录面板 `.pl-panel`；
切回「摄像头」下拉恢复。

**开播之后**：

- 两个源切换按钮仍在底栏，`disabled: true`，标题变为
  「直播中不能切换源」（英文界面 "Source is locked while streaming"），
  `opacity: 0.45`；摄像头下拉 `disabled: true`、外层 `.foot-select` 透明度 0.45；
- 「开始直播」→「停止直播」，**按钮 x 仍是 319**（控件没有消失 → 主按钮不跳位）。

> **已过时**：§24 起，开播后这组控件不再「保留但禁用」，而是**整组隐藏**
> （`.foot-src` 连同摄像头设备下拉一起从底栏消失）。

**中英文案**（切换界面语言实测）：中文 `摄像头` / `本地轮播` / `系统默认` /
`开始直播` / `结束并返回` / `直播中不能切换源`；英文 `Camera` / `Local playlist` /
`System default` / `Start streaming` / `End and return` /
`Source is locked while streaming`。

**真实入口复核（首页点「Create a room」）**：

前面几组采样走的是 `HECATE_ROOM_ID` 自动化进房。这条走**真实入口**：先点
「结束并返回」退回首页，再真实点击首页的「Create a room」卡片
（`Create a room / Generate a room code and stream your camera`），
生成随机房间码 `YRGZFN` 进房。底栏量到：`#room-start-host` x=18、
摄像头按钮 x=18、本地轮播按钮 x=62、摄像头下拉 x=106（右边界 284）、
`Start streaming` x=319、`End and return` x=476；
`allLeftOfStart` / `camSelectLeftOfStart` / `sameRowAsStart` 均为 true，
高度 `[34, 34, 34, 34]`，画面工具条残留 `0 / 0 / 0`，底栏无横向滚动条。

**i18n**：新增 1 个键 `bv.sourceLocked`（中英各一），两表 **190 / 190** 对齐
（`node .smoke/i18n-check.js` → `ALIGNED`）。

### 21.5 口径边界（哪些是实测，哪些没测）

**实测**：上表全部坐标与高度、四组（宽/窄 × 暗/亮）的位置与等高判定、
画面工具条无残留、源切换与画面矩形不相交、两种源模式的切换行为、
开播后的禁用态与主按钮不跳位、中英文案。

**没测**：

- **观众端没有复测**（本轮改动只在主播端底栏；观众端的 `.room-foot` 里没有
  `#room-start-host`，且 Teleport 有 `mode === 'server'` 守卫 —— 但这一条
  **没有在本轮实测**，属于代码层判断）；
- **没有人工按观感复核**（位置、hover 观感）—— 本轮判定口径是内容级，不看图；
- 窄窗口（520px）是 **CDP 视口模拟**（`Emulation.setDeviceMetricsOverride`），
  **不是**把 Electron 窗口真的拖窄；
- hover / `:focus-visible` 只做了样式层断言，没有用真实鼠标逐个走一遍；
- Windows 显示缩放（125% / 150%）下的 1px 错位没测；
- 没有重新打包安装包（`dist_electron_v036` 里的 0.3.6 安装包是**这次改动之前**的产物）。
- 截图已生成（`.smoke/plswitch/shot-foot.png`、`shot-full.png`）供人工核对，
  但本轮**没有**逐张目视复核（判定口径是内容级测量，本模型读不了图）。

## 22. 播放区域的摄像头名挪到左上角，左上角改成统一的「当前源信息」芯片（2026-12-30）

### 22.1 需求

播放区域（画面工具条右侧那组芯片）里的 "Full HD webcam (1bcf:2283)" 挪到**左上角**；
左上角原来那枚「正在播：xxx」芯片改成**统一的当前源信息**芯片 ——
摄像头直播时显示摄像头信息，轮播时显示轮播当前的信息。

### 22.2 做法

- 删掉 `.stage-bar-right` 里那枚摄像头名芯片（`<span class="stage-chip">{{ cameraName }}</span>`）；
- `.stage-tl`（画面左上角）里原来的「正在播」芯片换成统一芯片，渲染条件与文案
  都由新 computed `sourceChip` 决定：

  | 源 | 芯片图标 | 芯片文字 | title |
  | --- | --- | --- | --- |
  | 摄像头直播 | `camera` | 实际在用的摄像头名 | 同文字 |
  | 轮播直播 | `play` | `bv.playlistNowPlaying`（本地化「正在播：{name}」/ "Now playing: {name}") | 同文字 |

  摄像头名取 `cameraName`（真正在采集的那台设备的 label，降级回默认设备时也如实显示）；
  轮播取 `playlistNowPlaying`（`onFileChange` 里赋值，切文件时自动跟着变）；
- 新增 computed `sourceChip`：只在**主播端且直播中**返回内容，其余情况返回 `null`
  （不开播时画面上还没有「在播的是什么」可言）；
- 新增 CSS `.stage-chip-src`（inline-flex + gap 5px）与 `.stage-chip-src-text`
  （`min-width:0` + ellipsis）。`.stage-chip` 本身不是 flex 容器，截断必须落在文字节点上，
  否则长文件名会把芯片顶开；
- **没有新增 i18n 键**：轮播前缀复用既有的 `bv.playlistNowPlaying`，中英两表仍是
  **190 / 190** 对齐（`node .smoke/i18n-check.js` → `ALIGNED`）。

### 22.3 实测（内容级，不看图）

源码实例 + CDP 9441（`HECATE_ROOM_ID=PLSW1`、`HECATE_WS_PORT=7799`、`HECATE_AUTO_BROADCAST=0`）。

**摄像头直播**（自动化进房 `PLSW1` → 点「开始直播」）：

- 芯片 class = `stage-chip stage-chip-src`，文字 `Full HD webcam (1bcf:2283)`，
  title 同文字，图标 SVG = 摄像头（`<rect x="2" y="6" width="13" height="12" rx="2">…`）；
- 位置 x=31 / y=135（舞台左上角，`stage.x=18`、`stage.y=122`，即相对舞台左上角
  `dx=13 / dy=13` —— `.stage-corner` 的 `left/top: 12px` 加 1px 边框），宽 202 × 高 25；
- **工具条右侧那组芯片里已经没有摄像头名**：剩下的只有
  `Out 0 bps` / `Peers 1`，`barRightHasCameraName: false`。

**摄像头直播 · 真实入口复核**（首页点「Create a room」卡片 → 生成随机房间码 `HSQWP1`
→ 点「开始直播」）：芯片文字 `Full HD webcam (1bcf:2283)`、title 同文字、
`iconIsCamera: true`（SVG 里是摄像头那条 `<rect x="2" y="6" width="13" height="12">`），
坐标 x=31 / y=135 / 202 × 25，相对舞台 `dx=13 / dy=13`，
工具条右侧仍为 `出流 0 bps` / `节点 1`、`barRightHasCameraName: false`。

**轮播直播**（重载后切「本地轮播」→ 填目录 `.smoke/plswitch/media`（3 个 mp4）→ 开播）：

- 芯片文字 `Now playing: a.mp4`（英文）/ `正在播：a.mp4`（中文），title 同文字，
  图标 SVG = 播放三角（`<path d="M7 4.5v15l12-7.5z">`）；
- 位置 x=31 / y=135，宽 116 × 高 25（中文）/ 152 × 25（英文），
  `atTopLeft: true`；
- 轮播面板里的 `.pl-now-name` 同时显示 `Now playing: a.mp4` / `正在播：a.mp4`，
  两处一致；
- 工具条右侧仍然只剩 `Out 0 bps · Source 1.69 Mbps` / `Peers 1`。

**轮播直播 · 真实入口复核**（首页点「Create a room」卡片 → 随机房间码 `XFG84D`
→ 切「本地轮播」→ 填目录（3 个 mp4）→ 开播）：芯片文字 `正在播：a.mp4`、
title 同文字、`iconIsPlay: true`（SVG 里是播放三角那条 path），
坐标 x=31 / y=135 / 116 × 25，相对舞台 `dx=13 / dy=13`，
`.pl-now-name` 同样是 `正在播：a.mp4`，工具条右侧仍是
`出流 0 bps · 源码率 1.70 Mbps` / `节点 1`。

**主题与窗口宽度矩阵**（宽 1074 / 窄 520 × 暗色 / 亮色，共 4 组）：

- 四组芯片都在场，文字都是 `正在播：a.mp4`；
- `insideStage: true`（芯片矩形完全在舞台内），`chipRight=147 < stageRight=502`（窄档）；
- `overlapsStageBar: false`（不压底部工具条）；
- 亮/暗两档计算样式一致：`color: rgb(255,255,255)`、`background: rgba(0,0,0,0.45)`、
  `border-color: rgba(255,255,255,0.28)` —— 这是 `.stage-corner .stage-chip` 的既有底衬
  （压在画面上的信息芯片要压一层深底才看得清），本次没有改。

### 22.4 口径边界（哪些是实测，哪些没测）

**实测**：两种源模式下芯片的文字 / title / 图标 / 坐标 / 尺寸；
左上角定位判定（含相对舞台左上角 `dx=13 / dy=13`）；工具条右侧不再出现摄像头名；
摄像头模式的**真实入口**复核（首页点「Create a room」→ 随机房间码 `HSQWP1` → 开播）；
轮播模式的**真实入口**复核（首页点「Create a room」→ 随机房间码 `XFG84D` → 切轮播 → 开播）；
四种（宽 / 窄 × 暗 / 亮）组合下芯片都在舞台内、不压工具条；
中英文文案（`Now playing: a.mp4` / `正在播：a.mp4`）。

**没测**：

- **观众端没有复测** —— `sourceChip` 对 `mode !== 'server'` 直接返回 `null`，
  这是代码层判断，未在本轮实测；
- **没有人工按观感复核**（芯片与画面内容的对比度、hover 观感）；
- 窄窗口（520px）是 **CDP 视口模拟**（`Emulation.setDeviceMetricsOverride`），
  **不是**真的把 Electron 窗口拖窄；
- 摄像头名极长时的截断（ellipsis）只做了样式层断言，没有用超长设备名实测；
- Windows 显示缩放（125% / 150%）下的 1px 错位没测；
- 没有重新打包安装包（`dist_electron_v036` 里的 0.3.6 安装包仍然是本轮改动之前的产物）；
- 截图已生成（`.smoke/plswitch/shot-chip-cam.png`、`shot-chip-pl.png`）供人工核对，
  但本轮**没有**逐张目视复核（判定口径是内容级测量，本模型读不了图）。

## 23. 底栏重排：源切换按钮对调、动作按钮移到右端、开始/结束互斥显示（2026-12-30）

### 23.1 需求（用户原话）

> 进入"create a room", 左下 选择摄像头按钮和轮播按钮调换位置; "start streaming" "end and return" 这两个按钮移到右侧, 且不用同时展示 没有开始直播回放显示"start ...", 隐藏"end...". 开始直播轮播后, 隐藏"start...", 显示"end...."

拆成三件事：

1. 底栏左端的源切换组里，「选择摄像头」与「轮播」两个图标按钮**左右位置对调**；
2. 「Start streaming」与「End and return」两个按钮**移到底栏右端**；
3. 两个按钮**不同时展示**：未开播只显示 "Start ..."，开播后（摄像头源或轮播源都算）
   隐藏 "Start ..."、显示 "End ..."。

### 23.2 做法

**① 源切换两个图标按钮对调**（`src/renderer/components/BroadcastVideo.vue`）

Teleport 到 `#room-start-host` 的 `.foot-src` 里，两个图标按钮的 DOM 顺序由
「摄像头 → 轮播」改成「**轮播 → 摄像头**」。摄像头设备下拉（`.foot-select`）
**紧跟在摄像头按钮后面**：它只在摄像头源下出现，挨着摄像头按钮才读得出
「这个下拉选的是哪个源」（对调后它离摄像头按钮更近了，语义更清楚）。

**② 动作按钮移到右端**（`src/renderer/App.vue` + `src/renderer/assets/styles.css`）

底栏 `.room-foot` 的 DOM 顺序改成：

```
#room-start-host（源切换组） → #room-foot-host（轮播控制 / 本机监听 / 音频输出） → .room-foot-action（动作按钮）
```

靠 `.room-foot-action { margin-left: auto; }` 把动作按钮顶到最右端。
**auto 外边距必须挂在按钮自己身上**，不能另做一个常驻占位元素 ——
因为这两个按钮互斥显示（同一时刻只有一个在 DOM 里），占位元素会在
「开始直播」换成「结束并返回」时留下一个空洞。

> 顺带改了 §21 的一条约定：当时定的是「`#room-foot-host` 排在『结束并返回』的**右侧**」。
> 本轮把动作按钮移到右端后，这条关系反过来了（`#room-foot-host` 变成在动作按钮**左侧**），
> 代码注释与文档已同步更新。

**③ 两个按钮互斥显示**（`src/renderer/App.vue`）

```html
<button v-if="!broadcasting" class="btn btn-primary room-foot-action" @click="toggleBroadcast">…开始直播…</button>
<button v-else              class="btn room-foot-action"                     @click="leaveToHome">…结束并返回…</button>
```

- 主按钮不再有 `:disabled="broadcasting"`（直播中它根本不渲染，禁用态没有意义）；
- 文案也不再在 `room.start` / `room.stop` 之间切换 —— `room.stop`（"Stop streaming" /
  "停止直播"）这个 i18n 键现在**界面里已经没有引用**了，键本身保留在两张表里，
  中英两表仍是 **190 / 190** 对齐（`node .smoke/i18n-check.js` → `ALIGNED`）；
- 「结束并返回」走 `leaveToHome()`：先 `bv.closeBroadcast()` 停播、再 `stopTransport()`、
  最后回首页。**直播中仍然有办法把直播停下来**，代价是「停播但留在房间里」这条路没有了。

### 23.3 实测（内容级，不看图）

源码实例 + CDP 9441（`HECATE_ROOM_ID=PLSW1`、`HECATE_WS_PORT=7799`、`HECATE_AUTO_BROADCAST=0`）。
脚本 `.smoke/plswitch/pl-foot-layout.js`，原始输出 `.smoke/plswitch/out-foot-layout.json`。

**底栏 DOM 顺序**

| 状态 | `.room-foot` 子元素顺序 |
| --- | --- |
| 未开播 | `room-start-host` → `room-foot-host` → `btn btn-primary room-foot-action` |
| 开播中 | `room-start-host` → `room-foot-host` → `btn room-foot-action` |

**① 源切换按钮顺序**（未开播，摄像头源）

- 第一个图标按钮：`title="Local playlist"`、图标 = 播放三角、x=18 / w=34 / right=52；
- 第二个图标按钮：`title="Camera"`、图标 = 摄像头、x=62 / w=34 / right=96、`is-on`；
- 摄像头设备下拉：`selectAfterCameraBtn: true`（x=117，紧跟在摄像头按钮 right=96 之后）；
- 切到轮播源后：`is-on` 落到轮播按钮上，下拉整组消失（`selectPresent: false`）。

**② 动作按钮在最右端**

- 未开播（摄像头源）：按钮 x=679 / right=825，底栏 right=825 → `actionFlushRight: true`，
  计算样式 `margin-left: 349.484px`（auto 生效）；
- 轮播源未开播：`margin-left: 312.484px`；轮播开播中：`147.688px`；
  摄像头开播中：`352.469px` —— 始终右对齐（`actionFlushRight: true`）。

**③ 互斥显示**

- `actionCount` 恒为 **1**（四个快照全是 1），底栏里不会同时出现两个按钮；
- 未开播：按钮文字 `Start streaming`；
- 轮播开播后：按钮文字 `End and return`（`btn` 而非 `btn btn-primary`）；
- 点「结束并返回」→ 回到首页（`backHome: true` / `view: home`），
  重新进房切回摄像头源开播 → 按钮仍是 `End and return`；
- **中文界面复核**：未开播 `开始直播`，开播中 `结束并返回`，各 1 个
  （`.smoke/plswitch/pl-foot-zh.js`）。

**附带确认**：开播中源切换两个按钮仍是 `disabled: true`、`title` 变成
`Source is locked while streaming`（§21 的约定没被这次重排破坏）。

### 23.4 口径边界（哪些是实测，哪些没测）

**实测**：底栏 DOM 顺序；两个源按钮的左右位置（图标 + title + 坐标）与下拉的位置关系；
动作按钮右端对齐（矩形 + `margin-left` 计算值）；互斥显示（按钮数量 + 文案，中英文，
摄像头源与轮播源各测一遍）；点「结束并返回」确实停播并回首页；开播中源按钮仍禁用。

> **已过时**：最后半句「开播中源按钮仍禁用」被 §24 取代 —— 现在是**开播后整组隐藏**。

**没测**：

- **没有人工按观感复核**（按钮是否真的"看着在右下角"、间距是否舒服）——
  判定口径是内容级测量，截图只用来交付给用户肉眼核对；
- **窄窗口只做了 CDP 视口模拟**（`Emulation.setDeviceMetricsOverride` 520 × 900，
  **不是**真的把 Electron 窗口拖窄）：这档下底栏没有换行（`footWrapped: false`），
  动作按钮仍贴着右边缘（`actionFlushRight: true`，actionRight=502=footRight=502）；
  真正窄到放不下时的换行表现没有测；
- 没有重新打包安装包（`dist_electron_v036` 里的 0.3.6 安装包仍然是本轮改动之前的产物）；
- 截图 `.smoke/plswitch/shot-foot-idle.png`（未开播）、`shot-foot-broadcast.png`（开播中）
  已生成供人工核对，本轮**没有**逐张目视复核。

### 23.5 补记：真实入口复核与窄窗口复核

**真实入口复核**（`.smoke/plswitch/pl-foot-real.js`）：从房间点头部返回按钮回首页 →
点「Create a room」卡片 → 生成随机房间码 **182ND4**（中文界面）：

- 未开播：底栏子元素顺序 `room-start-host` → `room-foot-host` → `btn btn-primary room-foot-action`；
  源按钮第一个是「本地轮播」(play, x=18)、第二个是「摄像头」(camera, x=62, `is-on`)；
  摄像头下拉在场；动作按钮文字 `开始直播`，`actionCount: 1`，
  按钮 right=825 = 底栏 right=825（`actionFlushRight: true`）；
- 点「开始直播」→ 动作按钮换成 `结束并返回`（class 变 `btn room-foot-action`），
  `actionCount` 仍是 1，right=825 = 底栏 right=825；源按钮 title 变为「直播中不能切换源」。

**窄窗口复核**（`.smoke/plswitch/pl-foot-narrow.js` + `pl-foot-narrow-measure.js`，
宽 843 / 窄 520 × 暗 / 亮共 4 组，开播中状态）：

| 视口 | 主题 | 按钮文字 | 按钮数 | 右端对齐 | 底栏换行 |
| --- | --- | --- | --- | --- | --- |
| 843 | 暗 | 结束并返回 | 1 | true（right 825 = 底栏 825） | false（高 34） |
| 843 | 亮 | 结束并返回 | 1 | true | false |
| 520 | 暗 | 结束并返回 | 1 | true（right 502 = 底栏 502） | false |
| 520 | 亮 | 结束并返回 | 1 | true | false |

窄档下底栏仍然排在一行里（源切换 291px + 动作按钮 120px 放得下），
动作按钮靠 `margin-left: auto` 贴在右边缘。**这是 CDP 视口模拟，不是真的把窗口拖窄。**

## 24. 轮播列表默认收起、开播后隐藏源切换、画面放大改屏幕全屏

用户需求（原话，2026-12-30）：

> 轮播开始后会自动弹出轮播内容的列表, 这个默认不弹出; 开始直播或者轮播后, 左下的,
> 轮播按钮,和摄像头选择按钮,可以隐藏不显示; 修改页面最大化为屏幕最大化;

拆成三件事：(1) 轮播开播后**不再自动弹出**轮播内容列表；(2) 开播后（摄像头源或轮播源）
底栏左端的**源切换组整组隐藏**；(3) 画面上的「放大」从**页内最大化**改成**屏幕全屏**。

### 24.1 实现

**(1) 轮播列表默认收起**

- `BroadcastVideo.vue` 的 `playlistPanelOpen` 初值由 `true` 改成 `false`；
- 直播面板 `.pl-panel-live` 的 `v-if` 不动（仍是
  `isBroadcast && playlist && playlistPanelOpen`），只是初值变了；
- **底栏的「轮播控制」按钮保留**（`v-if="isBroadcast"`），仍可手动展开/收起，
  按钮文案随状态在 `Playlist control ▸` / `▾` 之间切换，`aria-expanded` 同步；
- 轮播**开播前**的目录面板（`.pl-panel`，选文件用的）不受影响。

**(2) 开播后隐藏源切换组**

- `BroadcastVideo.vue` 里源切换组的 `<Teleport>` 守卫由 `v-if="mode === 'server'"`
  改成 `v-if="mode === 'server' && !isBroadcast"` —— 整个 `.foot-src`（轮播按钮 +
  摄像头按钮 + 摄像头设备下拉）一起从底栏消失；
- 判定用的是 **`isBroadcast`（已经开播）**，不是「当前切到了轮播」：
  如果按「切到轮播就隐藏」，用户在**开播前**切到轮播后就再也换不回摄像头源了；
- 底栏左端因此会空出来，但动作按钮是 `margin-left: auto` 贴右端的，
  位置不受影响（实测动作按钮仍与底栏右缘对齐）；
- `bv.sourceLocked` 这个键（"直播中不能切换源"）**没有删**：按钮 title 绑定里
  仍然保留防御性的 disabled/title 逻辑，只是元素在开播后不再渲染。

**(3) 画面放大改屏幕全屏**

> **本小节已被 §25 取代**：§24 是「整段 `.room` 全屏（标题栏、底栏留在屏内）」，
> §25 改成「只把画面 `.stage` 全屏，标题栏和底栏都不在屏内、背景纯黑」。本小节保留
> 为历史记录。

- `App.vue`：
  - 两个房间 section 加 `ref="roomEl"`，class 绑定改成 `{ 'is-max': roomMax }`；
  - data 由 `maximized: false` 拆成 `fullscreen: false` + `roomMax: false`，
    `maximized` 变成 computed：`this.fullscreen || this.roomMax`
    （只用来驱动放大/还原按钮的图标与 title）；
  - `toggleMax()` 重写：已在全屏 → `document.exitFullscreen()`；否则对
    `this.$refs.roomEl` 调 `requestFullscreen()`；两者都不可用时才退回
    `roomMax`（旧的页内最大化）。**页内最大化状态下再点同一个按钮是「还原」**，
    不会再顶进全屏；
  - 新增 `onFullscreenChange()`：监听 `document` 的 `fullscreenchange`，
    同步 `fullscreen`（用户按 Esc、主进程切走都会触发），并在进全屏时清掉
    `roomMax`；
  - 新增 `exitFullscreen()`：`enterPublish` / `enterWatch` / `leaveToHome` 时调用，
    避免把旧页面留在屏幕上；
- `styles.css`：新增 `.room:fullscreen { background: var(--bg); width: 100%; height: 100%; }`；
  旧的 `.room.is-max` 规则保留（兜底路径还在用）；
- `BroadcastVideo.vue`：`.stage` 上的 `:class="{ 'is-max': maximized }"` 删除
  （这个 class 没有对应样式，是残留）。

**为什么全屏的是 `.room` 而不是 `.stage`（画面）**：`.room` 段里还有标题栏
（返回按钮）和底栏（「结束并返回」）。主播全屏之后仍然需要能停播、能退出 ——
只全屏画面会把这些控件一起关在屏幕外。

### 24.2 实测（内容级，不看图）

源码实例 + CDP 9441（`HECATE_ROOM_ID=PLSW1`、`HECATE_WS_PORT=7799`、`HECATE_AUTO_BROADCAST=0`），
脚本 `.smoke/plswitch/pl-hide-panel.js`、`.smoke/plswitch/pl-fullscreen.js`、
`.smoke/plswitch/pl-fs-broadcast.js`。

**① 源切换组隐藏（摄像头源与轮播源各测一遍）**：

| 状态 | `.foot-src` 在场 | 源按钮数 | 摄像头下拉 | `#room-start-host` 子节点数 |
| --- | --- | --- | --- | --- |
| 未开播 | true | 2 | 在场 | 1 |
| 摄像头开播 | false | 0 | 不在场 | 0 |
| 轮播开播 | false | 0 | 不在场 | 0 |

动作按钮不受影响：未开播 `Start streaming`，开播后 `End and return`，仍是 1 个；
右端对齐 `actionFlushRight: true`（action right = 1182 = 底栏 right = 1182）。

**② 轮播列表默认收起，但底栏按钮能手动展开**：

| 时刻 | `.pl-panel-live` | 列表行数 | 底栏按钮文案 | `aria-expanded` |
| --- | --- | --- | --- | --- |
| 轮播刚开播 | **false** | 0 | `Playlist control ▸` | `false` |
| 点「轮播控制」 | true | 3 | `Playlist control ▾` | `true` |
| 再点一次 | false | 0 | `Playlist control ▸` | `false` |

**③ 屏幕全屏（真实鼠标事件，`requestFullscreen` 需要用户手势）**：

> **已被 §25 取代**：§25 起 fullscreen 元素是 `.stage`（画面），标题栏 / 底栏不在屏内。

| 步骤 | `document.fullscreenElement` | 视口 (innerWidth × innerHeight) | 标题栏 | 底栏 | 放大按钮 title |
| --- | --- | --- | --- | --- | --- |
| 点之前 | null | 1200 × 900 | 可见 | 可见 | `Maximize` |
| 真实鼠标点击放大按钮 | `.room`（`fullscreenIsRoom: true`） | **2560 × 1440** | 可见 | 可见 | `Restore` |
| 再点同一按钮（合成 click） | null | 1200 × 900 | 可见 | 可见 | `Maximize` |
| 进全屏后按 Esc | null | 1200 × 900 | 可见 | 可见 | `Maximize` |

- 2560 × 1440 就是本机屏幕分辨率（`[System.Windows.Forms.Screen]::AllScreens`：
  只有一块 `2560 × 1440` 的主屏，工作区 `2560 × 1410`），即**整屏铺满**；
- **一个坑**：开发模式下 Electron 会自动打开 DevTools 并停靠在右侧，占掉约 357px，
  于是全屏时视口是 `2203 × 1440` 而不是 `2560 × 1440`。把 DevTools 面板关掉后
  再测才是整屏。测全屏宽度时务必先关 DevTools，否则会误判成「没铺满」。

**④ 广播中进全屏仍能停播**（`pl-fs-broadcast.js`，全程真实鼠标事件）：

- 开播后进全屏：源切换组仍然隐藏（`srcButtonCount: 0`、`selectPresent: false`），
  底栏动作按钮 `End and return` 可见且可点；
- 在全屏里真实鼠标点「End and return」（结束并返回）→ 停播、**退出全屏**
  （`fullscreenElement: null`）、回到首页（`inRoom: false`）。

### 24.3 口径边界（哪些是实测，哪些没测）

**实测**：轮播列表默认收起 + 手动展开/收起；开播后源切换组与摄像头下拉隐藏
（摄像头源、轮播源两档）；动作按钮右端对齐不受影响；全屏进入/退出（按钮二次点击、
Esc 两种）；全屏时视口 = 屏幕分辨率、标题栏与底栏仍在；广播中在全屏里点
「结束并返回」能停播回首页；i18n 中英两表逐键对齐（`node .smoke/i18n-check.js`
→ `ALIGNED`，190/190，本轮**没有新增任何键**）；`npx eslint` 对改动文件 0 error；
`npm run build` 通过。

**没测**：

- **没有人工按观感复核**（全屏后画面铺满的实际观感、底栏在 2560 宽下的疏密）——
  判定口径是内容级测量；收口时补了三张截图（`.smoke/plswitch/shot24/`：
  `shot-foot-idle.png` 未开播底栏、`shot-foot-broadcast.png` 开播中底栏、
  `shot-fullscreen.png` 全屏整屏），但**没有逐张目视复核**，需要用户肉眼核对；
- 全屏用的是 **DOM Fullscreen API**（不是 Electron 窗口级 `maximize`）：
  Windows 上是系统级真全屏（任务栏和别的应用都被遮住），但不是「窗口最大化」，
  没有多窗口平铺；多显示器 / 副屏热插拔没测；
- 中文界面下的全屏链路没重跑（测量时界面是英文）：文案沿用既有 i18n 键
  `bv.maximize` = 最大化 / `bv.restore` = 还原，本轮没改这两个键；
- 兜底路径（页内最大化）**没有实测**：Electron 里 `requestFullscreen` 总是可用，
  兜底分支只在不支持 Fullscreen API 的环境才会走到；本轮只补了「页内最大化
  状态下再点按钮 = 还原」这条分支；
- 全屏状态下拖拽画面、调整窗口等交互没测；
- 没有重新打包安装包（`dist_electron_v036` 里的 0.3.6 安装包早于本轮及前几轮改动）。

## 25. 真全屏：只全屏画面，隐藏标题栏与底栏，背景纯黑

用户需求（原话，2026-12-30，接在 §24 之后）：

> 屏幕最大化时 上面"room..."这一行隐藏掉, 下面"end..." 这一样也隐藏掉, 背景默认黑色,
> 实现真全屏

即：§24 把整段 `.room` 放进全屏（标题栏和底栏留在屏内）**不够**——用户要的是
**画面独占整屏**，界面上的「room…」那一行（房间码 / 返回 / peers）和
「End and return」那一行都不在屏内，画面之外是纯黑。

### 25.1 实现

- **全屏目标从 `.room` 改成 `.stage`**（画面舞台）：
  `App.vue` 的 `toggleMax()` 里
  ```js
  const room = this.$refs.roomEl
  const el = room && room.querySelector ? room.querySelector('.stage') : null
  ```
  然后对 `.stage` 调 `requestFullscreen()`。`.room-head`（room 码那行）和
  `.room-foot`（「结束并返回」那行）都在 `.room` 里、**不在** `.stage` 里，
  所以全屏时自动不在屏内；顶栏（品牌 / 窗口按钮）同理。
- **背景纯黑**：`styles.css` 里把 §24 加的 `.room:fullscreen` 规则换成
  ```css
  .stage:fullscreen { background: #000; width: 100%; height: 100%; }
  .stage:fullscreen video { background: #000; }
  ```
  视频是 `object-fit: contain`，画面比例和屏幕不一致时上下会留出黑边
  （letterbox），这两条规则保证黑边是**纯黑**而不是主题底色。
- 放大/还原按钮（`.stage-bar` 左下角那个）**留在屏内**——它是全屏状态下
  唯一的退出入口之一；Esc 是另一个。
- §24 的其它部分（轮播列表默认收起、开播后隐藏源切换组）不受影响。

### 25.2 代价（明确的取舍）

全屏后**看不到「结束并返回」按钮**：主播在全屏状态下没法点停播、没法点回首页。
退出全屏只有两条路：按 **Esc**，或点画面左下角的**还原按钮**。
这是用户明确要求的效果（把界面整行藏掉），不是 bug，但要知道。

### 25.3 实测（内容级，不看图）

源码实例 + CDP 9441，脚本 `.smoke/plswitch/pl-fs-stage.js`
（`broadcast` 参数 = 先开播摄像头源再进全屏）。

**进入全屏后**：

| 项 | 实测值 |
| --- | --- |
| `document.fullscreenElement` | `stage`（`fullscreenIsStage: true`） |
| 视口 innerWidth × innerHeight | **2560 × 1440**（= 屏幕分辨率） |
| `.stage` 矩形 | x=0, y=0, **2560 × 1440**（贴满整屏） |
| `.stage` 计算背景 | `rgb(0, 0, 0)`（纯黑） |
| `.stage video` 计算背景 | `rgb(0, 0, 0)`（letterbox 也是纯黑） |
| `.room-head` 在 fullscreen 元素内？ | false |
| `.room-foot` 在 fullscreen 元素内？ | false |
| `.topbar` 在 fullscreen 元素内？ | false |
| 放大按钮 title | `Maximize` → `Restore` |

**Esc 退出**：fullscreen 元素回到 null，视口回到 1200 × 900，`.stage` 矩形回到
18,122 / 1164×682，背景回到 `rgb(13, 15, 18)`（主题底色）。

**整屏截图的横向行带采样**（`.smoke/plswitch/fs-stage-bc-fullscreen.png`，
2560 × 1440，开播中摄像头画面）：

| 行带 | 平均色 | 说明 |
| --- | --- | --- |
| 0–25 | (6, 7, 8) | 顶部黑边 + 画面浮层工具条 |
| 30–60 | (0, 0, 0) | **纯黑**上黑边 |
| 700–740 | (63, 41, 29) | 摄像头画面 |
| 1340–1380 | (93, 72, 56) | 摄像头画面 |
| 1400–1439 | (2, 2, 2) | **纯黑**下黑边 |

摄像头是 600×300（2:1），屏幕是 16:9，`object-fit: contain` 下上下各留约 80px
黑边 —— 行带采样与这个几何吻合，且**没有出现任何一行界面 chrome**
（标题栏 / 底栏 / 顶栏都不在截图里）。

**补记一：全屏内点「还原按钮」能退出**（`.smoke/plswitch/pl-fs-restore.js`）：进全屏后
还原按钮在 (28, 1412)（画面左下角），真实鼠标点它 → `fullscreenElement: null`，
视口回到 1200×900。所以全屏状态下有**两条**退出路径：Esc 与画面浮层的还原按钮。

**补记二：观众端（观看视图）同样成立**（`.smoke/plswitch/start-watch.ps1` 起 9442 实例
加入 PLSW1）：全屏元素同样是 `stage`，标题栏 / 底栏 / 顶栏都不在 fullscreen 元素内，
背景 `rgb(0, 0, 0)`，Esc 退出正常。（该实例的视口量到 2203×1440，是因为它自己的
DevTools 面板停靠在右侧 —— 与 §24.2 的坑同源。）

### 25.4 口径边界（哪些是实测，哪些没测）

**实测**：全屏元素是 `.stage`；视口与 `.stage` 都是 2560×1440 贴满整屏；
背景与视频 letterbox 都是纯黑；标题栏 / 底栏 / 顶栏都不在 fullscreen 元素内
（截图行带采样佐证）；Esc 退出；全屏内点还原按钮也能退出；观众端同样成立；
放大按钮图标切换。

**没测**：

- **没有人工按观感复核**（全屏后画面观感、是否想改成 `object-fit: cover` 铺满不留黑边）——
  截图 `.smoke/plswitch/fs-stage-bc-fullscreen.png` 已交付用户肉眼核对，
  **未逐张目视复核**；
- 全屏状态下停播没测也没法测：停播按钮全屏时不在屏内（§25.2），只能先退出全屏再停播；
- 全屏状态下拖拽画面、调整窗口、点画面浮层工具条（静音 / 还原）没测；
- 中文界面下的全屏文案没重跑（沿用既有键 `bv.maximize` / `bv.restore`）；
- 多显示器 / 副屏热插拔没测；
- 没有重新打包安装包（`dist_electron_v036` 里的 0.3.6 安装包仍早于本轮及之前各轮改动）。
## 26. 真全屏只留左下角「还原」按钮，其余画面浮层全隐藏（浅色主题白边修复）

### 26.1 需求

§25 把全屏做成了「只全屏画面」，但画面上的浮层还在：静音按钮、码率 / peers
芯片组、左上角「当前源信息」芯片、右上角频道 id 芯片、peer 面板、轮播目录面板。

本节的口径：**全屏时只保留画面左下角的一颗「还原」按钮，其余画面浮层全部隐藏**。

顺带修掉用户报的一个问题：**白色主题下最大化后有白边**。

### 26.2 实现（为什么用 CSS 的 `:fullscreen`）

全屏元素是 `.stage`（§25 的结论），上面这些浮层**全是 `.stage` 的子元素**，
所以一条 `.stage:fullscreen …` 选择器就能盖住，主播端和观众端也不用各写一遍逻辑，
组件逻辑一行没动。

两个前提要先做扎实：

1. **静音按钮需要稳定类名**。它原来只有 `.stage-btn` + 条件 class `is-off`
   （`is-off` 只在静音时才在），没法稳定定位。新增 `.stage-btn-mute`；
   放大 / 还原按钮新增 `.stage-btn-max`（全屏时它是唯一的出口，要能精确认出）。
2. **`:fullscreen` 只匹配全屏元素自己**，也就是 `.stage`。所以隐藏子孙必须写成
   「`.stage:fullscreen` + 子孙选择器」的形式，不能写成 `:fullscreen .stage-bar-right`。

隐藏清单与保留项：

| 浮层 | 全屏时的处置 |
| --- | --- |
| `.stage-btn-mute` 静音按钮（只有观众端有） | 隐藏 |
| `.stage-bar-right` 码率 / peers / 静音告警芯片组 | 隐藏 |
| `.stage-tl` 左上角「当前源信息」芯片 | 隐藏 |
| `.stage-tr` 右上角频道 id 芯片 | 隐藏 |
| `.stage-peer-panel` peer 面板 | 隐藏 |
| `.pl-panel` / `.pl-panel-live` 轮播目录面板 | 隐藏 |
| `.stage-bar` 自己的渐变底（横在画面底部的黑带） | 去掉 |
| `.stage-btn-max` 还原按钮（画面左下角） | **保留** —— 全屏唯一的出口 |
| `.stage-empty` 空状态提示（「还没收到画面」） | **保留** |

`.stage-empty` 保留的理由：它是内容提示而不是界面 chrome，而且正常观看时根本不存在
（`showEmpty` 只在没流时为真）。留着免得全屏下黑屏一片让人以为程序卡死。

### 26.3 浅色主题白边的成因与修复

**成因**：`.stage` 平时带 `border: 1px solid var(--border)` 和 `border-radius: var(--radius-lg)`。
边框色跟着主题走 —— 浅色主题下 `--border` 是 `#e7e7e3`（近乎白）。全屏时 `.stage`
铺满整屏，这条 1px 浅色描边就贴在屏幕四周，成了用户看到的「白边」；圆角同理，
四角被切掉，露出来的是 Chromium 的 `::backdrop`。

**修复**：全屏态下去掉 `border` 与 `border-radius`，并把 `::backdrop` 也钉成黑色
（浅色主题下 `body` 背景是 `rgb(251,251,250)`，backdrop 一旦透出来就是一圈白）。

**实测佐证**（`.smoke/plswitch/pl-fs-edge.js`，解码 PNG 取真实像素）：

| 采样点 | 修复前（浅色主题） | 修复后 |
| --- | --- | --- |
| 上边 (1280, 0) | **(231, 231, 227)** ← 白描边 | (0, 0, 0) |
| 左边 (0, 720) | **(231, 231, 227)** ← 白描边 | (0, 0, 0) |
| 右下角 (2559, 1439) | (0, 0, 0) | (0, 0, 0) |
| `.stage` 计算 border | `1px solid rgb(231, 231, 227)` | `0px none` |
| `.stage` 计算 radius | `14px` | `0px` |

修复后 2560×1440 全屏下的**全部边缘采样点**（四角 + 四边 + 中心，共 19 个点）
均为 `(0, 0, 0)`，非黑采样点为空；深色主题回归同样全黑。

### 26.4 内容级实测（主播端 + 观众端 × 深色 / 浅色）

脚本：`.smoke/plswitch/pl-fs-clean.js`（进全屏 → 逐项断言各浮层的计算样式与可见矩形
→ 截全屏图 → 真实鼠标点「还原」按钮 → 断言退出全屏）。

**主播端（9441，开播中，peers 面板已展开）**：

| 项 | 全屏前 | 全屏后 |
| --- | --- | --- |
| `document.fullscreenElement` | null | `stage` |
| 视口 | 1200 × 900 | **2560 × 1440** |
| `.stage` 背景 / `.stage-bar` 渐变底 | `rgb(13,15,18)` / 有渐变 | `rgb(0,0,0)` / **none** |
| `.stage-bar-right` 芯片组 | `display: flex`，有可见矩形 | **`display: none`**，矩形 0×0 |
| `.stage-tl` 左上芯片 | `display: flex`，有可见矩形 | **`display: none`**，矩形 0×0 |
| `.stage-tr` 右上芯片 | `display: flex`，有可见矩形 | **`display: none`**，矩形 0×0 |
| `.stage-peer-panel` | `display: block`，400×105 | **`display: none`**，矩形 0×0 |
| 还原按钮 | title `Maximize`，(31,761) | title `Restore`，**(12,1398)** 左下角，`display: flex` 有可见矩形 |

**观众端（9442，peers 面板已展开）**：额外覆盖了只有观众端才有的静音按钮 ——
全屏前 `.stage-btn-mute` `display: flex`（31,761），全屏后 **`display: none`**，矩形 0×0。

**还原按钮点击退出全屏**：全屏内真实鼠标点 (27, 1413) → `fullscreenElement: null`，
视口回到 1200×900，各浮层恢复显示（芯片组 `flex`、peer 面板 `block`）。

**浅色主题复测**：主播端与观众端各跑一遍，全部浮层同样是 `display: none`，
还原按钮同样落在左下角 (12,1398) 且点击后退出全屏；边缘像素全黑。

**全屏态「可见元素」全枚举**（`.smoke/plswitch/pl-fs-only.js`）：不逐个点名查，
而是把全屏元素的所有后代都枚举一遍，再按「计算样式可见 且 矩形非空」筛：

| 端 | 全屏态下可见的元素 |
| --- | --- |
| 观众端（9442） | `video`（2560×1440）、`.stage-bar`（其内部可见的只有还原按钮）、还原按钮 (12,1398) 30×30 及其图标 |
| 主播端（9441） | 同上，另外还有 `.stage-empty`（「Camera is off」）及其图标与文字 —— 即没流时的空状态 |

也就是说，画面上剩下的**界面元素只有「还原」按钮**，其余可见节点是 video 本身，
以及没流时的空状态内容。

轮播面板在模板里位于 `.stage` 内部（`.pl-panel` / `.pl-panel-live` 与
`.stage-peer-panel` 同级），所以 `.stage:fullscreen .pl-panel, .stage:fullscreen .pl-panel-live`
这条规则对它们确实生效。

### 26.5 口径边界（哪些是实测，哪些没测）

**实测**：全屏时各浮层的计算 `display` 为 `none` 且无可见矩形（主播端 + 观众端，
深色 + 浅色）；全屏元素的后代可见元素全枚举后，画面上只剩「还原」按钮这一颗
界面元素（其余是 video 本身与没流时的空状态内容）；还原按钮在全屏中位于左下角、
可见、可点，点击后退出全屏；全屏态 `.stage` 的 border / radius 归零；浅色主题边缘像素由
`(231,231,227)` 变为 `(0,0,0)`；深色主题无回归。

**没测**：

- **没有人工按观感复核**（全屏后画面观感、还原按钮的观感位置）——
  截图 `.smoke/plswitch/fs-clean-light-fullscreen.png` 等已交付用户肉眼核对，
  **未逐张目视复核**；
- 全屏中静音按钮被隐藏后，如何静音未验证（点画面本身会切换静音，这一条未专门测）；
- 全屏中 peer 面板被隐藏后，如何再看 peer 列表未验证；
- 轮播目录面板（`.pl-panel` / `.pl-panel-live`）在全屏态的隐藏只有 CSS 规则层面的保证，
  **未在「轮播源 + 面板展开」的状态下单独实测**（本轮实测的实例用的是摄像头源）；
- 多显示器 / 副屏热插拔没测；
- 没有重新打包安装包（`dist_electron_v036` 里的 0.3.6 安装包仍早于本轮及之前各轮改动）。
