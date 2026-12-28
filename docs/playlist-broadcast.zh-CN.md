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
（`src/renderer/lib/i18n.js` 的两张表必须逐键对齐；当前各 135 个键）：

```
bv.source                 bv.sourceCamera       bv.sourcePlaylist
bv.pickFolder             bv.browseFolder       bv.folderHint
bv.playlistEmpty          bv.playlistFiles      bv.playlistSelected
bv.nowPlaying             bv.playlistSkip       bv.playlistEmptyHint
err.playlistFolderUnreadable  err.playlistEmptyFolder  err.playlistFileFailed
err.playlistAllFailed         err.playlistAutoplay     err.playlistFailed
```

轮播直播时，工具条显示当前文件名和进度的标签，紧挨着房间号标签：

```
[ 八仙.mp4  1/3 ]   [ room-1234 ]
```

主播还能按「跳过」跳到下一个文件，不必停播。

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
  但「切换文件之后」的自动播放没单独验）、4（切换点音画同步）、8（主播本机静音）、
  10（成千上万个文件的目录扫描性能）。
- 平台与版本的剩余缺口：**D3D12 视频编码路径**（需要 Windows 11 24H2+ 的机器）、
  **macOS 的观众端可靠性**（音频 codec 协商 —— macOS 写 Opus 而候选表写 AAC，
  需要「主播把实际 mime 告知观众端」的信令改动；外加 demuxer 丢片）、
  以及 macOS 上的 macOS Chrome 159（目前只测了 150）。
- **P2P 中继（观众↔观众转发）场景未验**：本轮只验了「主播 → 观众」直连。
协议层有一处已知毛刺：畸形或无法满足的 `Range` 头目前会退回成普通的 `200` 全量响应，
而不是 `416 Range Not Satisfiable`。格式正确的 Range（也就是 seek 真正会用到的那种）
一律按 `206` 处理。
