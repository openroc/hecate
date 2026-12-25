# 关键帧、Cluster 与媒体缓存

迟到加入的观众要等多久才能看到画面，所谓「5 秒缓存窗口」到底覆盖了什么，以及这段等待里哪一部分是可以缩短的。下面的每个数字要么是在录下来的流上实测的（ffprobe + 直接解析 EBML），要么是从源码里读出来的；测量方法见[复现方法](#复现方法)。

> 文档索引：[docs/README.zh-CN.md](README.zh-CN.md) · English: [docs/README.md](README.md)

> **样本文件在哪：** 下面用到的 `evidence/*.webm` 样本已于 2026-12-25 从仓库里移除（几 MB 的二进制文件），归档到了仓库外。
> 字节没有改动，所以本文的每个数字仍然成立；本地归档路径和从 git 历史还原的命令见[验证结论](verification.zh-CN.md#验证证据文件已归档到仓库外)。

## 摘要

- **缓存不在「看到第一帧画面」这条路径上。** 迟到加入的观众由主播的 WebM 解析器供流（`src/main/p2p-hub.js:133-141`），不是由包缓存供流。缓存只用来回答 `FILL` 请求——补发路上丢掉的那些分片。
- **缓存窗口是约 5 秒，不是 200 个包。** 分片固定 300 ms，200 个包相当于 60 秒，时间窗口总是先到。实际深度：**16–17 个分片 ≈ 160 KB**（按实测码率 31.8 KB/s）。
- **Cluster 不是关键帧。** Chromium 每隔约 195–305 ms（分片边界与关键帧边界）开一个新 Cluster，而关键帧之间的间隔是 0.55 s … 3.37 s。`evidence/cam-real-sub.webm` 的 76 个 Cluster 里，只有 7 个是从关键帧开始的。
- **当前迟到补发的尾巴是从「最后一个 Cluster」开始的，不是从关键帧开始。** `src/main/webm.js:194` 与 `:231` 读的是块的**轨道号**字节，而不是**标志位**字节，于是每个 Cluster 都被标成「含关键帧的 Cluster」。实测 7 个流里有 4 个的尾巴不是从关键帧开始（其中 2 个的尾巴里根本没有视频帧），观众要等下一个关键帧——最多**一个 GOP（0.6 s … 3.37 s）**。
- **主要等待发生在节点发现，不在解码。** 16 轮跨机插桩实测里，先启动的一端等到 `peer-connected` 花了 **6.7–12.2 s**，其中 13/16 轮卡在 DHT 查询阶段（`findPeer` 6035–6091 ms）；真正建 socket 只用 26–48 ms。

本轮没有改动任何源码；第 5 节的标志位问题只是记录，不是补丁。

## 流是怎么组成的

```
渲染层  MediaRecorder(rec.start(300))  --IPC-->  主进程  P2PHub/P2PRoom  --hyperswarm-->  其他节点
            每 300 ms 一个分片                        每个分片一个序号
```

- 主播用 `MediaRecorder` + `recorder.start(300)` 录制（`src/renderer/components/BroadcastVideo.vue:280-293`），所以一个分片就是 300 ms 的流切片。主进程给每个分片分配房间内全局递增的序号并推给下游（`publishMedia`，`src/main/p2p.js:1882-1895`）。
- 分片就是原始 WebM 字节。Chromium 会在关键帧处开新的 **Cluster**，在摄像头采集的流里还会按约 300 ms 的分片节奏开（实测那里 Cluster 间隔 195–305 ms；纯 canvas 采集里 Cluster 与关键帧边界重合，都是 3.37 s）。所以 Cluster 的节奏**不等于**关键帧的节奏——见 [Cluster 不是关键帧](#cluster-不是关键帧)。
- 浏览器端的播放缓冲是另一回事：观众会把 `currentTime - 10` 之前的内容裁掉（`src/renderer/components/BroadcastVideo.vue:559-580`），也就是 MSE 里保留约 10 s。它和 P2P 那个 5 秒缓存没有关系。

## 关键帧：实测 GOP

样本除注明 VP8 外都是 VP9。「GOP」指相邻两个关键帧之间的距离。

| 样本 | 来源 | 视频包数 | 关键帧数 | 平均 GOP | 中位 GOP | 最大 GOP |
| --- | --- | --- | --- | --- | --- | --- |
| `evidence/pubdht-public-dht.webm` | 应用实流，公网 DHT 跨机 | 2784 | 252 | 0.553 s | 0.598 s | 0.707 s |
| `evidence/seq-latejoin-fakecam.webm` | 应用实流，迟到加入，假摄像头 | 442 | 40 | 0.555 s | 0.597 s | 0.660 s |
| `evidence/cam-real-sub.webm` | 应用实流，真摄像头经 P2P | 673 | 7 | 3.365 s | 3.360 s | 3.376 s |
| `evidence/seq-latejoin-realcam.webm` | 应用实流，迟到加入，真摄像头 | 538 | 5 | 3.368 s | 3.376 s | 3.377 s |
| 本机录制，真摄像头 | Electron `MediaRecorder`，摄像头 + 音频 | 280 | 25 | 0.575 s | 0.597 s | 0.709 s |
| 本机录制，假设备 | Electron `MediaRecorder`，摄像头 + 音频 | 280 | 25 | 0.575 s | 0.599 s | 0.705 s |
| 本机录制，纯 canvas | Electron `MediaRecorder`，canvas 30 fps | 420 | 5 | 3.367 s | 3.370 s | 3.376 s |
| 本机录制，纯 canvas，VP8 | Electron `MediaRecorder`，`vp8,opus` | 420 | 5 | 3.370 s | 3.370 s | 3.374 s |
| 本机录制，纯 canvas，VP9 | Electron `MediaRecorder`，`vp9,opus` | 420 | 8 | 1.924 s | 2.136 s | 3.377 s |

数字说明：

- **GOP 由浏览器编码器决定，不由本应用决定。** 同一种采集方式，本机是 0.575 s，而产出 `evidence/cam-real-sub.webm` 的那台机器是 3.365 s——不同 Chromium 版本的编码器配置（以及采集源）不一样。
- **要按最坏情况算。** 从非关键帧画面入网的观众必须等到下一个关键帧才能解码，所以画面落后直播边缘最多一个 GOP：摄像头+音频的采集是 0.6 s，真摄像头证据流是 **3.37 s**。
- **不存在「画面变化剧烈就多插一个关键帧」。** 静止 canvas、运动 canvas、噪声 canvas 实测都是 3.367–3.370 s 的 GOP，这里的编码器不会跟着内容变。
- 纯 canvas 采集恰好是**每 GOP 101 帧**（30 fps 下 3.367 s）。

## Cluster 不是关键帧

Chromium 会写两种块结构，关键帧解析必须同时支持：

| 结构 | 实测出现在 | 关键帧怎么标 |
| --- | --- | --- |
| `SimpleBlock`（`0xA3`） | 全部应用实流与摄像头采集 | 块的**标志位**字节（`0x80` 位），位置在 `contentStart + trackVintLen + 2` |
| `BlockGroup`（`0xA0`）+ `Block`（`0xA1`） | 纯 canvas 采集 | **没有 `ReferenceBlock`（`0xFB`）子元素**——实测所有块的标志位字节都是 `0x00`，即关键帧位**根本没有置上** |

因为 Cluster 开得比关键帧密得多——摄像头采集里每 195–305 ms 一个，而关键帧是 0.55–3.37 s 一个——多数 Cluster 并不是从关键帧开始的：

| 样本 | Cluster 数 | 含关键帧的 Cluster | **以关键帧开头**的 Cluster | 不含视频块的 Cluster | Cluster 平均间隔 |
| --- | --- | --- | --- | --- | --- |
| `evidence/pubdht-public-dht.webm` | 717 | 252 | 252 | 58 | 194 ms |
| `evidence/seq-latejoin-fakecam.webm` | 114 | 40 | 40 | 24 | 194 ms |
| `evidence/cam-real-sub.webm` | 76 | 7 | 7 | 1 | 299 ms |
| `evidence/seq-latejoin-realcam.webm` | 59 | 5 | 5 | 0 | 305 ms |
| 本机录制，真摄像头 | 71 | 25 | 25 | 19 | 197 ms |
| 本机录制，假设备 | 71 | 25 | 25 | 0 | 197 ms |
| 本机录制，纯 canvas | 5 | 5 | 5 | 0 | 3.37 s |

（纯 canvas 采集是例外：GOP 3.37 s 而 Cluster 也是 3.37 s，两者正好重合。）

## 迟到加入路径实际发了什么

```
新节点连上
  -> p2p-hub.js:149-163   room.on('peer') -> getBootstrap()
  -> p2p-hub.js:133-141   初始化段 + framer.lateJoinTail()
  -> webm.js:282-289      从「最后一个关键帧 Cluster」到缓冲区末尾的连续字节
  -> p2p.js:1346          sendBootstrap(conn, bytes, watermark)
```

意图是「从最近的关键帧开始」，但实现并不是这样：

- `src/main/webm.js:194`（SimpleBlock）与 `:231`（BlockGroup 里的 Block）判断的是 `this.buf[contentStart] & 0x80`。`contentStart` 是块负载的**第一个字节**，也就是轨道号 VINT——轨道号小于 127 时是 `0x80 | track`。它的 `0x80` 位**恒为 1**，于是**任何含块的 Cluster 都被标成 `keyframe: true`**。真正的标志位字节还要往后两个（`contentStart + trackVintLen + 2`）。
- 用仓库现成的 `WebMFramer` 实测：它标成关键帧 Cluster 的数量，在**全部七个**流里都等于 Cluster 总数（717/717、114/114、76/76、59/59、71/71、71/71、5/5）。
- 后果是 `lastKeyframeClusterStart()`（`webm.js:260-269`）返回的是**最后一个** Cluster，`lateJoinTail()` 也就从那里开始。这段尾巴就是那一个 Cluster——实测 0.98 KB 到 4.25 KB，即 300 ms 分片的 0.03 到 0.4 倍——贴着直播边缘，而且**不一定从关键帧开始**：

| 样本 | 现有点代码选出的尾巴 | 该尾巴的第一个视频帧 | 从关键帧开始的尾巴 |
| --- | --- | --- | --- |
| `evidence/pubdht-public-dht.webm` | 最后一个 Cluster | 根本没有视频帧（纯音频 Cluster） | 早 180 ms，从关键帧开始 |
| `evidence/cam-real-sub.webm` | 最后一个 Cluster | 根本没有视频帧（纯音频 Cluster） | 早 2.22 s，从关键帧开始 |
| `evidence/seq-latejoin-realcam.webm` | 最后一个 Cluster | **不是**关键帧 | 早 2.34 s，从关键帧开始 |
| 本机录制，假设备 | 最后一个 Cluster | **不是**关键帧 | 早 60 ms，从关键帧开始 |
| `evidence/seq-latejoin-fakecam.webm` | 最后一个 Cluster | 是关键帧 | 同一个 Cluster |
| 本机录制，真摄像头 | 最后一个 Cluster | 是关键帧 | 同一个 Cluster |
| 本机录制，纯 canvas | 最后一个 Cluster | 是关键帧 | 同一个 Cluster |

也就是说，7 个实测流里有 4 个，迟到观众是从非关键帧画面开始的（其中 2 个的尾巴里根本没有视频帧），必须等下一个关键帧：**最多一个 GOP，摄像头+音频的采集是 0.6 s，真摄像头证据流最多 3.37 s**。所以 `docs/protocol.md` 里「starting from the most recent keyframe Cluster」描述的是**意图**，不是当前行为。

两点补充：

- `prune()`（`webm.js:238-253`）从最后一个被标记的 Cluster 起保留解析缓冲区。因为每个 Cluster 都被标记，解析器内存里实际上只留最后一个 Cluster——占用是有界的，但也意味着它没有更早的关键帧 Cluster 可以退守。
- 尾巴是**字节**区间，所以迟到观众还得重建 `MediaSource`（`P2P_RESET`）；这是既有行为，不受上述问题影响。

## 缓存：范围、窗口、用途

| 属性 | 值 | 出处 |
| --- | --- | --- |
| 存储 | **每个房间一份**，主播与该房间所有节点共用 | `src/main/p2p.js:328`、`:332`、`:334` |
| 数量窗口 | 200 个包 | `src/main/p2p.js:89` |
| 时间窗口 | 5000 ms | `src/main/p2p.js:91` |
| 谁写入 | 自己发布的分片、收到的分片、收到的 `FILL` 分片 | `:1888`、`:1637`、`:1621` |
| 服务于 | 只服务 `FILL` 补发（每个请求最多 16 个包） | `:1802-1813`，请求方在 `:1715` 要 16 个 |

两个窗口在实际里的含义：

- **数量窗口永远不生效。** 一个分片 300 ms，200 个包就是 60 秒媒体，5 秒的时间窗口总是先到。实际缓存深度是**约 5 秒 ≈ 16–17 个分片**。
- **这个窗口有多大。** `evidence/pubdht-public-dht.webm` 是 426 个分片、4,415,058 B、139 s，即 31.8 KB/s、约 10.4 KB/分片，所以 5 秒缓存约 **160 KB**（31.8 KB/s × 5 s）。缓存是每房间一份，不是每个 peer 一份。
- **时间是按首次写入算的。** `_cachePut`（`p2p.js:1355-1360`）在序号已缓存时直接返回，所以**重复投递的分片不会刷新时间戳**。
- **淘汰只在写入时触发。** `_pruneCache`（`:1905-1920`）由 `_cachePut` 调用，所以房间停止收流后，最后这个窗口的缓存会一直留着，直到下一个分片到来。
- **迟到加入路径完全不读缓存。** 补发字节来自 WebM 解析器（`p2p-hub.js:133-141`），直接写给新连接（`p2p.js:1346`）。

## 缺口、`FILL` 与 4 秒切换

```
收到 seq > selfSeq + 1 的分片  -> _noteGap()   -> 向上游发 REQ（300 ms 去抖）
缺口持续超过 4 s                -> _requestBootstrap() -> 向上游要「初始化段 + 关键帧尾巴」
```

- `_noteGap`（`p2p.js:1699-1716`）记录缺口，并向上游要 16 个分片，去抖时间 `REQ_DEBOUNCE_MS = 300`（`:93`）。
- 缺口超过 `GAP_TIMEOUT_MS = 4000`（`:95`）还没补上，房间就放弃 `FILL`，改要 bootstrap（`_requestBootstrap`，`:1746-1771`）——而 bootstrap 只有主播能给。
- `_handleReq`（`:1774-1814`）先用缓存回答，剩下的再向上游要。

4 秒切换与 5 秒缓存窗口是一对：只有系统还愿意用 `FILL` 时缓存才有意义，也就是缺口出现后的头 4–5 秒。所以**只调大 `CACHE_MAX_AGE_MS`、不同时动 `GAP_TIMEOUT_MS`，几乎什么也换不来**——4 秒之后房间照样切到 bootstrap 路径。

## 「看到第一帧」的等待到底花在哪

来自 `evidence/cross-machine-join-report.json`（16 轮跨机插桩实测，局域网，自建引导节点）：

- **先启动**的一端等到 `peer-connected` 要 **6677–12245 ms**；后启动的一端只要 **78–977 ms**。
- **16 轮里有 13 轮**卡在阶段① DHT 查询：`findPeer` 6035–6091 ms、`announce` 3027–6090 ms。阶段③（打开 socket）只有 26–48 ms。
- 有 3 轮（g1/g6/h1）阶段①很快，但那一端仍然落后 6677–11235 ms；报告把等待点标为**未定位**。

所以等待的顺序是：DHT 发现（数秒）→ 建连 → bootstrap 字节 → **等下一个关键帧（最多一个 GOP）**。缓存完全不在这条链上。

## 真正有帮助的改动

按实测收益从大到小：

1. **修关键帧标志位的读取**（`src/main/webm.js`：读 `contentStart + trackVintLen + 2` 的标志位字节，并把「没有 `ReferenceBlock` 的 BlockGroup」当作关键帧）。这样迟到补发的尾巴会从关键帧开始，去掉「等下一个关键帧」这一段——在真摄像头流上最多省 3.37 s。**本轮未改动。**
2. **缩短 GOP**（如果编码器允许）：迟到观众的内容落后上限就是一个 GOP，GOP 减半，最坏落后也减半，代价是码率。
3. **缩短节点发现时间**：DHT 查询 3–6 s，压过了其它一切。这是发现问题，不是媒体问题。
4. **加大缓存不会让画面更早出现。** 它只减少丢包时的跳变，而且必须和 `GAP_TIMEOUT_MS` 一起改才有意义。

## 复现方法

关键帧数与 GOP，直接用 ffprobe：

```powershell
ffprobe -v error -select_streams v:0 -show_entries packet=pts_time,flags -of csv=p=0 <file.webm>
# 取 flags 列含 K 的行，它们 pts 之间的间隔就是 GOP
```

Cluster 结构与关键帧 Cluster（需要自己写一个 EBML 解析器，两种块结构见 [Cluster 不是关键帧](#cluster-不是关键帧)）：

```text
遍历 Segment 的每个 Cluster 子元素：
  读它的 Timecode (0xE7)
  每个 SimpleBlock (0xA3)：flags = 负载[vintLen + 2]；flags & 0x80 即关键帧
  每个 BlockGroup (0xA0)：没有 ReferenceBlock (0xFB) 子元素即关键帧
```

可以直接拿仓库现成的解析器跑录下来的流：

```js
const { WebMFramer } = require('./src/main/webm.js')
const framer = new WebMFramer()
framer.push(require('fs').readFileSync(process.argv[2]))
console.log(framer.clusters.length, framer.lastKeyframeClusterStart(), framer.lateJoinTail().length)
```

上面用到的样本：四个 `evidence/*.webm`（经 P2P 收到的原始流；已归档到仓库外，见[验证结论](verification.zh-CN.md#验证证据文件已归档到仓库外)），以及本机用 Electron `MediaRecorder` 录的样本（canvas / 假设备 / 真摄像头，VP8 与 VP9）。

## 已知注意事项

- 本机样本来自这台机器的 Electron 版本，`evidence/` 的流来自跨机实测；不同 Chromium 版本给出的 GOP 不同，所以两组数据要分开看，不要一起平均。
- `evidence/` 的流是收包后重新拼起来的字节流，分片边界就是收到的分片边界；其中几个文件的最后一个分片是截断的（所以 ffprobe 与 EBML 解析在最后一个关键帧计数上会差 1）。
- 第 5 节的标志位结论是把仓库现成的 `WebMFramer` 跑在录下来的文件上得到的；它没有说明有丢包时直播流的行为，这部分本次没有实测。
