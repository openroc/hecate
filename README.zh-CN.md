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

## 界面

窗口是一个**三态状态机**（`home` → `publish` | `watch`）外加一个**设置浮层**。
任何时刻只挂载**一个** `BroadcastVideo` 实例，所以两种身份在结构上互斥：
主播不能同时是观众，应用也不可能同时待在两个房间里。

| 视图 | 内容 |
| --- | --- |
| **首页** | 两张角色卡：*创建直播间* / *加入直播间*，外加一句「同一时间只能处于一种身份」 |
| **创建直播间** | 房间码、复制邀请链接、已连接 peer 数、本地摄像头预览、*开始直播* / *停止直播* 与 *结束并返回* |
| **加入直播间** | 房间码输入框，随后是远端画面 + *静音* / *离开直播间*，以及实时状态行 |
| **设置浮层** | 引导节点、本机 DHT 端口、firewalled 开关、界面语言切换、当前生效值及其来源，*保存* / *重启应用生效* |

设置是**页面内的浮层**（`position: absolute`，`z-index: 30`），不是第四个视图：
做成第四个视图会卸载房间组件，从而断掉 P2P 链路和正在进行的推流。
实测：浮层打开期间播放照常推进（6 秒内 `t=112.56 → 119.29`）。

**外观**：采用用户选定的「A 极简白」。底色 `#fbfbfa`、卡片 `#ffffff`、正文 `#16161a`、
单一蓝色强调 `#2f5bff`、描边 `#e7e7e3`、无阴影、圆角 10/14px。
图标是内联 SVG（`src/renderer/components/AppIcon.vue`），打包版不依赖图标字体或 CDN。

**无边框窗口与窗口按钮**：原生标题栏和系统窗框被去掉（`frame: false`、`roundedCorners: false`），
所以顶栏就是标题栏。顶栏是拖拽区（`-webkit-app-region: drag`），里面的可交互元素
（`button`、`input`、状态胶囊、窗口按钮）都用 `no-drag` 退回去。
「设置」右侧是三个自绘窗口按钮：最小化 / 最大化·还原 / 关闭，关闭按钮悬停变红（同 Windows 习惯）。
按钮状态由主进程推送的 `WINDOW_STATE` 事件驱动（`maximize` / `unmaximize` /
`enter-full-screen` / `leave-full-screen`），不做轮询；双击顶栏可以切换最大化。

无边框窗口没有系统缩放边框，所以渲染层自己画了 8 条缩放边
（`.rz`：n/s/e/w/ne/nw/se/sw）。按住边会把光标位置发给主进程，
主进程按光标位移调 `win.setBounds()`，并按最小尺寸（960×600）夹住。
打包版实测：东边 +120px 拖动，视口从 1200 变成 1320；再往回拖 600px，
正好停在 960 的下限。

打包版实测：OS 窗口没有系统菜单（`WS_SYSMENU` 未设置），客户区也没有可见描边——
顶栏从窗口第一个像素就开始，外面只剩 Windows 常规的投影。

对照实验：同进程开两个白底 400×300 窗口，一个 `frame: true`、一个 `frame: false`，
按 `DwmExtendedFrameBounds`（真实可见边界）逐像素采样内外各 4 px。
`frame: true` 的窗口在可见边界内侧第一行是 `(0,0,0)` 的原生标题栏带；
`frame: false` 的窗口同一位置直接就是内容色 `(255,255,255)`。
两个窗口外侧都是同样的投影过渡（一像素 `(42,42,42)` / `(49,49,49)`，再外侧是桌面背景），
没有多出一条描边线。

**应用图标**：左上角显示的是应用图标，不再是文字。
设计只有一个来源：`src/renderer/assets/hecate-icon.svg`（512×512：圆角方块徽章 +
蓝色渐变 `#5b81ff → #1d3ccc`，中间是白色的广播标记——一个圆点加两道弧）。
`scripts/make-icon.js` 用 Electron 自带的 Chromium 渲染这张 SVG，产出
`build/icon.png`（512×512）、多尺寸 `build/icon.ico`（16/32/48/64/128/256，手写 ICO 容器）
和 `public/favicon.ico`。打包后 exe 通过 `build.win.icon` 取图标；开发态窗口图标指向 `build/icon.png`。

**视频最大化**：舞台工具条上的按钮在「常规 / 最大化」之间切换。
最大化**隐藏房间头部**，让画面吃掉剩余空间；**刻意不用** `position: fixed`，
这样顶栏和 *结束并返回* / *离开直播间* 按钮始终可点。
打包版实测（视口 1184×827）：`.room-head` 从 `h=37` 变为 `display:none`，
`.stage` 从 `640` 长到 `703` px，`.topbar` 保持 `h=57`，
观众端播放位置持续推进（`t=67.43`）。

**房间码**：6 位 Crockford base32（`0123456789ABCDEFGHJKMNPQRSTVWXYZ`，去掉 I/L/O/U），
用 `crypto.getRandomValues` 生成，32⁶ ≈ 10.7 亿种组合。
`normalizeRoomInput()` 会去空白、去 `hecate://` 前缀、把 6 位短码转大写，
其它长度原样保留（所以 `r1` 这类旧房间名照旧可用）；`#secret` 后缀不参与大小写转换。
主播端与观众端调用的是同一个函数，所以手输 `audpbg` 能和 `HECATE_ROOM_ID=audpbg` 对上。

### 设置

设置存放在 `<userData>/hecate.settings.json`（用 userData 是因为装到 Program Files 后 exe 同级目录不可写）。

| 设置项 | 对应环境变量 | 默认 |
| --- | --- | --- |
| 引导节点地址 | `HECATE_DHT_BOOTSTRAP` | 留空 = hyperdht 内置公网节点 |
| 本机 DHT 端口 | `HECATE_DHT_PORT` | 留空 = 自动 |
| 声明本机被防火墙挡住 | `HECATE_DHT_FIREWALLED` | 关闭 |
| 界面语言 | —（渲染层 `localStorage`，见下） | 英文 |

**优先级**（从高到低），解析只发生在一处（`src/main/settings.js` 的 `resolveSettings()`），
因此设置页显示的「当前生效值」和进程实际运行的值不可能不一致：

| 级别 | 来源 | 含义 |
| --- | --- | --- |
| 1 | `external` | 启动时注入的环境变量——脚本化调用方明确指定的值不该被 GUI 改掉 |
| 2 | `settings` | 设置页保存过的值。**显式留空也算保存过**（「留空 = 用默认公网节点」），所以判据是「键在不在」而不是「值是不是空」 |
| 3 | `config` | 同目录的 `hecate.config.json`（旧的文件配置途径） |
| 4 | `default` | 内置默认值 |

每项都会标出自己的来源（*来自启动参数* / *来自设置页* / *来自 hecate.config.json* / *默认值*），
被启动参数覆盖的项会单独列出。

**设置保存后重启生效**，不做运行期热切换：DHT 是进程内懒创建的共享单例，
换引导节点等于换一整个 DHT 实例，在直播过程中重建会打断正在进行的房间。
所以设置页只负责持久化，并提供 *重启应用生效* 按钮。

### 界面语言

界面**默认英文**，可在设置浮层里（*界面语言*）在 **English** 与 **中文** 之间切换。切换**立即生效**、不需要重启——这是上面那条规则唯一的例外。

| 项目 | 行为 |
| --- | --- |
| 默认值 | `en`（英文）。没有保存记录、或保存的值不可读时，一律回落英文 |
| 存放位置 | 渲染层的 `localStorage` 键 `hecate.lang`——**刻意不进入** `external > settings > config > default` 那条优先级链：语言是渲染层的事，写进 `process.env` 没有意义 |
| 覆盖范围 | 渲染层所有面向用户的文案：视图、按钮、占位符、状态行、空状态、悬浮提示与校验错误 |
| `<html lang>` | 随之同步（`en` / `zh-CN`），让辅助技术与 CSS `:lang()` 规则跟随当前语言 |
| 房间中切换 | 只是重新渲染。房间组件**不会**被卸载，P2P 连接与正在进行的推流都不受影响 |

翻译表在 `src/renderer/lib/i18n.js`——手写的 `en` / `zh` 字典加一个响应式 `lang` 状态，因此模板里的 `{{ t('key') }}` 在语言变化时会立即重渲染。没有引入第三方 i18n 依赖，以保持 Electron 打包体积小、构建无需额外配置。

主进程抛出的校验错误过去是中文句子，现在改为结构化的 `{ code, value }`（`err.bootstrapHostMissing`、`err.bootstrapPortInvalid`、`err.dhtPortInvalid`），由渲染层按当前语言翻译：同一条错误在英文下是 `Bootstrap node "abc:99999" has an invalid port`，在中文下是 `引导节点「abc:99999」的端口无效`。来自系统的错误（例如写盘失败）仍原样显示。

### 状态语义

观众端状态行区分三个容易混淆的状态：

| 状态 | 含义 |
| --- | --- |
| 已连接，等待直播数据… | `MediaSource` 通道已打开——**这不代表收到了媒体** |
| 已收到媒体，等待播放… | 已经写入至少一个非空媒体分片 |
| 正在播放直播 | 浏览器确实解码并开始播放（`<video>` 触发了 `playing`） |

此前状态在 `MediaSource` 打开时就置为「正在接收」，于是没收到流也会报成功。
现在状态机是 `joining → buffering → receiving → playing`，绿点只在后两种状态亮起。

## 打包

```powershell
npm run dist      # electron-builder --win -> dist_electron/
npm run dist:dir  # 只出免安装目录，便于验证打包内容
```

每次打包建议换一个输出目录（`--config.directories.output=dist_electron_<n>`）：
正在运行的实例会占住上一个目录，electron-builder 会因 EBUSY 失败。
这些目录都在 git 忽略列表里（`/dist_electron_*`）。

`build/` 下的图标文件是入库的，新克隆的仓库可以直接打包；
只有改了设计源才需要重新生成：

```powershell
npx electron scripts/make-icon.js   # -> build/icon.png + build/icon.ico + public/favicon.ico
```

## 目录结构

```
index.html                 Vite 渲染层入口
vite.config.mjs            构建配置（alias @ -> src、base、target chrome156）
eslint.config.js           ESLint 10 flat config
src/main/                  主进程（CommonJS）：窗口、IPC、P2P 直播
src/main/p2p.js            P2P 传输层：topic 房间、长度前缀帧协议、hyperswarm 广播
src/main/p2p-hub.js        P2P 中枢：房间管理、WebM 分帧、订阅者转发、迟到补发
src/main/p2p-diag.js       加入过程分阶段计时插桩（HECATE_P2P_DIAG=1 才打开，默认关闭）
src/main/webm.js           WebM 分帧器：定位 Cluster 边界、关键帧，切初始化段
src/main/settings.js       userData 里的用户设置：引导节点 / DHT 端口 / firewalled，以及唯一的解析点
src/preload/preload.js     preload（CommonJS，仅依赖 electron）
src/renderer/              Vue 渲染层
src/renderer/App.vue       视图状态机（首页 / 创建 / 加入）+ 设置浮层
src/renderer/components/AppIcon.vue         内联 SVG 图标集（离线，不依赖图标字体 / CDN）
src/renderer/components/BroadcastVideo.vue  视频舞台（主播预览 / 观众播放）
src/renderer/assets/styles.css              设计系统（「A 极简白」）
src/renderer/assets/hecate-icon.svg        应用图标（唯一设计源，渲染层与打包 exe 共用）
src/renderer/lib/roomcode.js                6 位房间码（Crockford base32）与归一化
src/renderer/lib/i18n.js                 界面词典（en / zh）与响应式语言状态
public/                    静态资源（favicon）
build/                     生成的应用图标（icon.png 512x512 / icon.ico 多尺寸），入库
scripts/                   dev-electron.js / install-electron.js
scripts/make-icon.js       渲染 SVG 应用图标 -> build/icon.png + build/icon.ico + public/favicon.ico
scripts/dht-node.js        自建 DHT 引导节点（局域网内做 peer 发现）
scripts/start-detached.ps1 脱离当前会话启动 hecate-app（SSH 会话结束后进程仍存活）
scripts/join-stage-timing.ps1 从插桩日志里把加入耗时拆成 ① DHT 查询 / ② 发现 / ③ 建连 / ④ 连接建立
scripts/p2p-test.js        P2P 收发验证 CLI（pub/sub）
scripts/p2p-relay-test.js  转发链确定性测试（内存管道连 pub→mid→leaf，不依赖网络）
scripts/p2p-mesh-test.js    同机 N peer 组网测试（拓扑/覆盖率/连续性/帧层故障注入，9 组硬断言）
scripts/p2p-mesh-recovery-test.js  同机 N peer 掉线/重新组网测试（随机掉线、重新入网、追平、树重建，57 组硬断言）
scripts/settings-priority.js    设置优先级自测（20 条断言：默认 / 留空覆盖配置 / 设置页优先 / 外部变量优先）
scripts/ui-cdp.js               用 CDP 驱动窗口做 UI 检查（渲染文本 / 点击 / 填值 / 几何 / 截图）
scripts/i18n-check.json         语言切换的 CDP 回归序列（37 步）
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
| `0x03 FRAME_STATE` | 建链后互换状态。`seq` = 我已连续收到的最大序号，负载 = `peerId(8) \| parentId(8) \| role(1) \| hop(2)` |
| `0x04 FRAME_PING` | 保活请求。`seq` = 我已连续收到的最大序号，负载 = `nonce(8) \| peerId(8) \| parentId(8) \| hop(2) \| role(1) \| seqKind(1)` |
| `0x05 FRAME_PONG` | 保活应答，负载与 PING 相同（`nonce` 原样回带） |

`parentId` 里放的是**「我选的 parent 的 peerId」**，于是「对端把 parentId 设成我」= 对端选了我做上游 = 对端是我的下游。
`hop`（u16BE，offset 17）是**到主播的跳数**：主播是 0，选了上游之后自己是「上游 hop + 1」，还不知道自己在树上的位置时是 `HOP_UNKNOWN = 0xffff`。

**树形拓扑**：每个 peer 只有一个上游（parent），可以有多个下游。
上游选举**按 hop**（到唯一数据源——主播——的距离）选：主播视作 hop 0，
候选里 hop 最小者胜出（相同则比 peerId）；hop 未知的对端不能当上游，换上游只接受**严格更靠近主播**的。
双方用同一条规则算，A 选 B 要求 `B.hop + 1 < A.hop`，B 选 A 要求 `A.hop + 1 < B.hop`，两者不可能同时成立，
所以**不会互选成环**、树根必然是主播；选举与 STATE 到达之间的竞态另有兜底
（对端已把我当上游 ⇒ 我不能同时是它的上游）。
> 早期版本用「谁有上游 / 谁的序号大」做排序键，那是**关系型**排序，两边各算各的会互选成环
> （30 peer 实测基线出现过 22 个环，环里的 peer 谁也拿不到直播数据），已改成 hop。

**补发**：每个节点在窗口内缓存已收的包（默认最近 200 个包且不超过 5 秒），
收到 `REQ` 就用缓存里的包回应；缓存里没有的继续往上游要。
主播是唯一能给出「init 段 + 关键帧尾巴」的角色（`BOOTSTRAP` 包），中继会把 `wantInit` 请求往上游转。

**连接数**：每个房间最多保持 **7** 条 peer 连接（超出时踢掉既不是上游也不是下游的冗余连接：
优先踢「已选了别人做上游」的，其中 hop 大的（离主播更远的）先踢，**hop 未知的最后踢**——它可能马上要进树；
主播的连接永不踢）；**媒体关系（上游 + 下游）少于 4** 时，房间会定时 `swarm.flush()` 继续在 DHT 里找 peer。

**迟到加入**：主播在 peer 连上来的那一刻单独给它发 `BOOTSTRAP`（init 段 + 从最近关键帧 Cluster 开始的连续字节）。
渲染层收到 `BOOTSTRAP` 时会收到 `P2P_RESET`，先重建 `MediaSource` 再追加新流，否则两段流拼在一起必然解不出来。

**保活（keep alive）与包序号同步**：每条连接每 3 秒互发一次 `PING`，对端立即回 `PONG`。
一次往返同时干三件事：

- **保活**：确认连接还活着（顺带量 RTT），并回收死连接。
  只有**回应过 `PING`**（说明它支持这套协议）且「ping 一直没回音 + 完全没有入站流量」超过 15 秒的连接才会被断开，
  旧版本 peer 不回 `PING` 时**不会**被误杀（交给传输层处理）。
- **同步包序号**：`PING`/`PONG` 的帧头 `seq` 就是「我已连续收到的最大包序号」。
  `STATE` 只在「序号推进 / hop 变化」时才广播，直播空闲期不会刷新；保活把这个数字持续同步过来，
  所以「谁比我新」「谁还缺这个包」的判断不会因为空闲而过期。
- **同步拓扑状态**：`hop` / `role` / `parentId` 随保活一起刷新，**上游选举不必等下一次 `STATE`**。

负载里的 `seqKind` 表示这个序号的性质：`0` = 连续收到的进度，`1` = 来自 `BOOTSTRAP` 的水位线（其下可能有洞）。
把水位线当成「对方内容齐全」会误判，所以如实同步。

**包序号同步的用途**：对端报上来的序号比我小，说明它落后了。
正常发现缺口的路径是「下一个直播包到达时序号跳变」，直播空闲时这条路不触发；
保活给了持续信号，于是上游对**连续两轮没动过**的下游，按它报上来的序号主动补它缺的那几片
（一次最多 16 片、只推缓存里还留着的、已推过的区间不重复推、对方序号为 0 时不推——
刚连上的 peer 还在等 `BOOTSTRAP`，用 `FILL` 抢跑会把「没有 init 段的裸分片」喂给渲染层；
对方报的是 `BOOTSTRAP` 水位线（`seqKind = 1`）时也不推——那不是连续进度，拿它算补发区间没有意义）。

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
- `路由表 N 节点`——DHT 路由表（`dht.toArray()`），**不等于**引导节点列表，
  指的是 DHT 当前已知的节点。
- 还没加入房间时 DHT 是懒创建的、根本没起来，这一行显示
  `Bootstrap（公网）：… · DHT 未启动（加入房间后启动）`，只列出配置节点、不谎称已连上。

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
（见 `evidence/cross-machine-join-report.json`）。早先那批无插桩的跨机轮次（r3~r7）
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

其中 `HECATE_DHT_BOOTSTRAP` / `HECATE_DHT_PORT` / `HECATE_DHT_FIREWALLED` 三项
也可以在**设置页**里改（GUI 用户不必再靠环境变量），但优先级不同：
**启动时的环境变量 > 设置页保存值 > `hecate.config.json` > 默认值**，
详见上文「设置」一节。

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
注意：设置页保存的值**会覆盖配置文件里的同名项**
（除非启动时已经用环境变量显式指定），完整优先级见上文「设置」一节。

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
| 转发链逻辑（不依赖网络） | 已验证：`node scripts/p2p-relay-test.js` 用内存管道连 `pub → mid → leaf`（pub 与 leaf **不直连**），**9 组断言**（48 条检查）全过：上游选举、序号在链上原样保留、字节一致、连续性推进、缺口→索要→补发、过期包识别、迟到 bootstrap 不让序号倒退、连接数上限 7，以及**保活**（PING/PONG 互发、靠保活同步包序号/角色/hop、不回 PING 的旧 peer 不被回收、回应过 PING 后失联的连接被回收、bootstrap 水位线不会被当成卡住的连续序号） |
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

`sha256` 一列是文件**在 git 里存下来的样子**（LF）的哈希。Windows 上 `core.autocrlf=true` 的 checkout
会把文本文件改写成 CRLF，所以要比对请用 `git cat-file blob HEAD:evidence/<file>`，不要直接拿 checkout 出来的副本算。

| 文件 | 内容 | sha256 |
| --- | --- | --- |
| `evidence/cam-real-sub.webm` | 真摄像头经 P2P 收到的原始流（68 片 / 1,564,909 B） | `98b5a3e38cfd33f603355ec050bb0c0410a48dde1cdf7e79381fbfa4495f8a2f` |
| `evidence/pubdht-public-dht.webm` | 公网 DHT 引导下的跨机收流原始流（426 片 / 4,415,058 B） | `3a0c48973e7e7fade823c6c3d0e4be182470727b6e7fe8369e16c2d88721d79d` |
| `evidence/cam-real-publisher-screen.png` | 真摄像头开播端本机截图 | `6748013f23617a7ec2b76c49848e211015313784c4e00357d42b118a3dfbb667` |
| `evidence/play-pubdht3.png` | mac13 应用内播放截图 | `3a60587dea71efe685d6c36ff1f2585d6d9cfcc4b2e095bd6fc9c81db2ebcf55` |
| `evidence/seq-latejoin-fakecam.webm` | 新协议下迟到加入（假摄像头开播）收到的流，68 片 / 699,579 B | `f1afa946fa8b29dd4b76579548a76b92284e911c1fedb332339e1b465e39bd46` |
| `evidence/seq-latejoin-realcam.webm` | 新协议下迟到加入（**真**摄像头开播）收到的流，56 片 / 1,342,345 B | `ae7b50d234bb768e12417a7ac44f03474c9cc890705982dbe28e3b120e66568a` |
| `evidence/mesh30-report.json` | 30 peer 组网报告（房间 `mesh30k#k9`，保活开）——9/9 断言全过 | `b6f2438ff47501ac87f1a5e08d98dcb709024f3498c73b3a8a8e21abedb3018f` |
| `evidence/mesh-recovery-report.json` | 30 peer 掉线恢复报告（房间 `meshrec30r#k9`，保活开）——57/57 断言全过 | `aa7848f125345b4616c292c0591c292508da9d86c42e1a5d37b4a63015a35fa0` |
| `evidence/mesh-recovery-keepalive-off-report.json` | 同一场景、**关掉保活**（房间 `meshrec30off#k9`）——57/57 断言全过，且 bootstrap 水位线模式照样出现（这就是归因证据） | `78b7ffe0d0b72ce0e7c991658257592c328bc07861140e9b8772ed65243f1345` |
| `evidence/candidate-exchange-report.json` | 候选交换 A/B 对照报告（房间 `cand30-on#k9` / `cand30-off#k9`，同种子 20261224）——17/17 断言全过 | `da01668e59ae1738cf91d5a0955dab20b7614ed16c2a60eda39f01f5d62e63b0` |
| `evidence/mesh30-lan-bootstrap-report.json` | 30 peer 走**局域网**引导地址 `192.168.3.52:49737` 的组网报告（房间 `lanchk30#k9`）——9/9 断言全过，覆盖率 29/29、内容一致 29/29。口径：仍是**同机**（同一 IP/NAT），证明的是「局域网引导这条路能跑通」，**不是**跨机提速幅度 | `169086b2e19b5016db236d65e4ad1e3c7d37b93d3ea3a55f288df15df84490b6` |
| `evidence/cross-machine-join-report.json` | **跨机**加入耗时报告（本机 192.168.3.52 / 远端 192.168.3.2，同一局域网，自建隔离引导节点）——第一部分：5 轮无插桩（r3~r7）；第二部分（`stage2Instrumented`）：16 轮带插桩（g1~g8、h1~h8），把加入拆成 ① DHT 查询 / ② 发现 / ③ 建连 / ④ 连接建立。10 秒级等待在 **16 轮中的 13 轮**落在阶段①（`findPeer` ms=6035~6091、`announce` ms=3027~6090），阶段③ socket open 只有 26~48 ms；后启动的一端 16/16 轮都在 78~977 ms。慢的一端是**先启动的一端**——「远端机器慢」那条规律已列入 `withdrawn`。另 **3 轮（g1、g6、h1）阶段①很快**，但先启动的一端仍迟 6677~11235 ms 且自己无发现/建连记录（被动侧接入路径，插桩未覆盖）。口径：**不跨 NAT**；`findPeer` / `announce` 慢的**成因未坐实**；历史 ~10.2 秒慢轮**没有在插桩下复现**；**未覆盖公网 DHT** | `cf80d63962f7d925b4b7df3361baaf4417c64313b25f44adb81684ffdf94419a` |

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
node scripts\p2p-mesh-test.js --peers 30 --room mesh30k#k9 --bootstrap 127.0.0.1:49737 `
  --port-base 49980 --publish-count 30 --interval 400 --settle-ms 150000 --chunk-size 20000 `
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
| 注入丢包造成的缺口被补发修复 | 通过 | 受害者 #13 丢 seq=1，收到**携带 seq=1 的 FILL 帧**（共 3 个补发帧），最终 missing=[] |
| 两段帧层注入都命中 | 通过 | 下游丢包 1 次(seq=1) + 上游丢包 1 次(seq=4) |
| 过期包被识别且不触发 bootstrap 兜底 | 通过 | stale +3 == 注入 3 次，窗口内 bootstrapRecv +0 |

实测数据（`evidence/mesh30-report.json`，房间 `mesh30k#k9`，**保活已开启**）：

| 指标 | 结果 |
| --- | --- |
| 组网稳定耗时 | 55.4 s（提前收敛） |
| 覆盖率 / 内容一致 | 29/29 完整、29/29 sha256 一致（主播 sha256 `7bf6e0ec…`） |
| 转发拓扑 | 29 个观众都有上游：上游=主播 **7**、**上游=其它观众 22**（说明这 22 个观众是经观众接力收到的，不是直连主播） |
| 转发节点数 / 最大树深 | 7 / 2（深度分布 1:7、2:22） |
| 连接抖动 | 连接事件 3166、断开 2976；15 个 peer 记录到触到 `MAX_PEERS=7`（16 个 peer 曾达到 7 条连接） |
| 帧层注入①（下游丢包） | #2 → #13 丢掉 seq=1 |
| 帧层注入②（上游丢包） | #0 → #2 丢掉 seq=4（目标是「已经补发过别人」的 #2） |
| 缺口修复 | #13 gaps+2，收到 3 个补发帧（其中含 seq=1），最终 0 缺包 |
| 同一 peer 双向 | #2 既缺过包（gaps+1）也补发过别人（filled+2） |
| 过期包过滤 | 对 #0 重发旧包 seq=29 共 3 次 → stale 0→3，bootstrapRecv 0→0 |

> 本轮数字是**上游选举改成「按 hop（到主播的跳数）」之后**、并且**加上保活（PING/PONG）之后**重跑的。
> 改动前那轮树深是 4、转发节点 17；改成 hop 后树收敛得更平（深 2、转发节点 7），
> 原因是选上游只看「到主播的距离」，不再被「谁的序号大」「谁有上游」这类抖动因素左右。
> 详见下一节「掉线与重新组网」里对两个真实协议缺陷的说明。

关于 `MAX_PEERS = 7`（**本轮没有为让测试通过而调高**）：
主播最多直连 7 个 peer，其余 22 个观众只能经观众接力成链，于是出现最大树深 2 的转发树，
以及 3166 次连接事件 / 2976 次断开的抖动。这是当前上限下的真实行为，不是缺陷结论；
要让 30 人同房间的树更扁平，需要把连接上限作为**独立规格变更**单独评估（本次未做）。

⚠️ 口径：
- **30 个 peer 都在同一台机器上**，共享同一个 IP / 同一个 NAT，因此验证的是
  「协议层的多观众转发 / 补发 / 过期过滤」，**不构成跨机或跨 NAT 的结论**；
- 这里用的是**本机自建 DHT 引导节点**（127.0.0.1:49737），与上文「公网 DHT 引导」是两件事，不要混用；
- 本轮只验证协议行为，**没有**验证 30 人场景下的解码 / MSE 播放 / 画面正确性；
- 分片是合成数据，**没有**用真实摄像头（真实摄像头的结论见上文）；
- 故障注入是**帧层**的（monkey-patch `_writeFrame`，直接丢掉某一条帧），
  不是 TCP/`tc` 丢包，因此不覆盖真实网络丢包场景。

## 掉线与重新组网结论（30 peer 同机，随机掉线，2026-12-24）

口径：**同一台机器**上起 30 个 peer 实例（同一 IP / 同一 NAT），用**本机自建 DHT 引导节点**组网。
这是**同机 30 实例组网**，**不是跨机、也不是跨 NAT**。分片是合成数据（每片 20,000 B、间隔 400 ms），
只验证协议行为（掉线、重新入网、转发树重建、缺口补齐 / bootstrap 重同步），不涉及解码与画面。

### 掉线与恢复是怎么定义的

- **掉线 = 拆传输层**：`swarm.leave(topic)`（不再被 DHT 发现）+ 断开全部连接，
  **房间状态保留**（peerId / selfSeq / 补发缓存），所以恢复后它还是「原来那个观众」，
  而不是从零开始的陌生 peer；
- **不销毁 DHT**：`swarm.destroy()` 会连带 `dht.destroy()`，会把同进程里别的房间一起打死，
  销毁后的 DHT 也没法再用于重新入网；因此改成 `leave(topic)` + 断连 + `swarm.suspended`；
- **主播（idx 0）不掉线**——整条流依赖它，掉主播是另一个场景；
- 随机掉线用**固定种子 20261224**（种子写进报告），每轮随机挑 5 个观众，
  本轮跑 **4 轮**，掉线时长依次是 3 s / 12 s / 3 s / 12 s；
- 掉线者**没有下游**时，「原下游重选举」这一项记为**未触发（SKIP）**，不算通过；
- 本轮**开启了保活**（每 3 s 一次 PING，peer 超时 15 s）——见下一小节。

### 保活与包序号同步（本轮新增）

- 新增两种帧：`PING (0x04)` / `PONG (0x05)`，载荷 28 字节：
  `nonce(8) | peerId(8) | parentId(8) | hop(2, u16 BE) | role(1) | seqKind(1)`；
- **帧头的 `seq` 字段承载「我已连续收到的最大包序号」**，于是一次保活往返就把
  存活确认、包序号、角色、跳数、上游**一次性同步**过去；
- `seqKind` 区分**连续进度**和**bootstrap 水位线**：bootstrap 跳跃不是进度，
  绝不能把水位线当成「卡住的连续序号」；
- **超时回收的前提是对方至少回应过一次 PING**（`pongSeen`）：不支持 PING 的旧版本 peer
  交给传输层处理，**绝不会被保活逻辑误杀**。只有在「回应过 PING + PING 无回音 +
  完全无入站流量」三条同时成立、且超过阈值时才回收这条连接；
- 保活间隔 3 s、peer 超时 15 s；`MAX_PEERS = 7` **未抬高**；
- 回归网（`scripts/p2p-relay-test.js`，**9 组断言 / 48 条检查**）覆盖了上面每一条，
  包括两个「旧 peer」场景：不回 PING 的 peer 不被回收；回应过 PING 后失联的连接被回收。

### 掉线失败是保活引起的吗？A/B/C 对照实验

之前这一场景跑出过 1 条 FAIL，所以「保活是不是把网搞坏了」必须**回答**，不能靠假设。
单次失败无法归因，于是先给脚本加了能钉死机制的字段（`seqHasHoles`、`bootstrapRecv`、
`pendingFill`、`proactiveFill`、`peerAhead` 等），再用**同一个种子**分别把保活**开**与
**关**多次重跑：

| 运行 | 保活 | 结果 |
| --- | --- | --- |
| 首次尝试（房间 `meshrec30k#k9`） | 开 | 1 条 FAIL——观众覆盖断言不通过 |
| 对照 A（房间 `meshrec30m#k9`） | 开（3 s） | 27/27 通过 |
| 对照 B（房间 `meshrec30n#k9`） | 关（`--keepalive-ms 600000`，等价于不启用） | 27/27 通过——**那一轮没有报 FAIL** |
| 对照 C（房间 `meshrec30p#k9`） | 开、6 轮 | 6 条 FAIL——覆盖断言再次不通过 |

（上表这几组对照跑的是**断言改造前**的框架，所以是 27 组而不是 57 组；
它们是诊断性对照，不属于最终 57/57 的那份产物，且原始日志是一次性的、已经回收。）

因为「那一轮没报 FAIL」只是比「该模式没有出现」**更弱**的结论，所以归因又用**当前脚本、
当前断言**重测了一遍，让结论落在一份**可复现的产物**上，而不是落在日志已回收的诊断跑上：

```powershell
# 同一个种子、同一套掉线计划，保活等价于关闭（600000 ms）
node scripts\p2p-mesh-recovery-test.js --peers 30 --room meshrec30off#k9 `
  --bootstrap 127.0.0.1:49737 --port-base 50360 --settle-ms 60000 --interval 400 `
  --chunk-size 20000 --drop-count 5 --outage-ms 3000,12000,3000,12000 --seed 20261224 `
  --recover-ms 60000 --catchup-ms 60000 --keepalive-ms 600000 --out evidence\mesh-recovery-keepalive-off-report.json
```

`evidence/mesh-recovery-keepalive-off-report.json`——**保活关闭，57/57 断言全过**，
而归因数据显示**同样的模式照样出现**：

| 轮次 | 在线观众完整 | 不完整 | 每段缺口的归因 |
| --- | --- | --- | --- |
| 第 1 轮（3 s） | 24/24 | 0 | — |
| 第 2 轮（12 s） | 24/24 | 0 | — |
| 第 3 轮（3 s） | 19/24 | 5 | 5 个全是 `historical:bootstrap-watermark`（`bootstrapRecv=1`、`seqHasHoles=true`），区间 26-67 / 27-67 / 63-67 / 26-66 |
| 第 4 轮（12 s） | 19/24 | 5 | 5 个全是 `historical:bootstrap-watermark`，区间同上 |

**结论：与保活无因果关系。** 保活**关闭**时**同一类**历史 bootstrap 水位线缺口照样出现
（具体区间逐轮而异：这次是 26-67 / 27-67 / 63-67 / 26-66，保活开启那次是 26-68 / 27-68），
因此它不可能是保活帧造成的。机制在两轮的数据里都看得见：所有内容不完整的在线观众都满足
`seqHasHoles = true` 且 `bootstrapRecv ≥ 1`，缺失区间在观众之间**完全相同且连续**。
这正是 **bootstrap 水位线沿转发链被下游继承**：bootstrap 把连续序号推到水位线并跳过缺失媒体，
而已经跳过那段的中继**永远无法**再把它投递给自己的下游。
这是「直播流必须连续」这一设计的必然结果，不是掉线造成的丢流——而且正如断言命名所示，
这类缺口是**可归因**的，不是「无法解释的丢包」。

### 复现命令

```powershell
# 一台机器上起 DHT 引导节点
node scripts\dht-node.js --host 127.0.0.1 --port 49737

# 30 peer 随机掉线 → 重新组网（脚本内置硬断言，任一条不过就非零退出）
node scripts\p2p-mesh-recovery-test.js --peers 30 --room meshrec30r#k9 `
  --bootstrap 127.0.0.1:49737 --port-base 50260 --settle-ms 180000 --interval 400 `
  --chunk-size 20000 --drop-count 5 --outage-ms 3000,12000,3000,12000 --seed 20261224 `
  --recover-ms 60000 --catchup-ms 60000 --keepalive-ms 3000 --out evidence\mesh-recovery-report.json
```

脚本内置 **57 组硬断言**（3 条基线 + 每轮 13 条 × 4 轮 + 2 条收尾），本轮 **57 组全过，
0 FAIL、0 SKIP**：

| 断言（每轮 4 轮同构） | 结果 | 证据 |
| --- | --- | --- |
| 基线组网健康 | 通过 | 门禁 1 ms 通过：主播连接 7 / 下游 7，无上游 0，成环 0，根非主播 0 |
| 基线数据齐 | 通过 | 数据门禁 500 ms，29/29 观众收到数据；基线完整 29/29、不一致 0 片 |
| **【内容一致性】** 掉线期间其余观众**错包为 0** | 通过 | 四轮在线观众的错包均为 0（完整度依次 24/24、24/24、20/24、20/24） |
| 其余观众的**每一段缺口都可归因** | 通过 | 四轮「无法归因」的缺口段均为 0；不完整的观众全部是 `historical:bootstrap-watermark` |
| **【回归】** 历史缺口段数 ≤ 收到的 bootstrap 帧数 | 通过 | 每个不完整观众的历史缺口段都有 ≥1 个 bootstrap 帧可解释，无「水位线解释不了」的丢包 |
| 掉线 peer 重新入网 | 通过 | 531 / 546 / 506 / 532 ms（从恢复传输层算起） |
| 掉线 peer 追平直播边缘 | 通过 | 1034 / 5115 / 1016 / 4638 ms；判据是**真的收到了新分片**，不是只看 `selfSeq` |
| 恢复后转发树重建 | 通过 | 每轮都是 有上游 29/29、成环 []、根非主播 [] |
| 恢复后内容一致（sha256） | 通过 | 每轮不一致均为 0 片 |
| 原下游失去原上游并重挂 | 通过 | 6 / 1 / 6 / 1 个原下游：掉线期间失联，恢复后挂到有效上游 |
| 原下游恢复后没收到内容不一致的帧 | 通过 | 重挂成功的原下游中，不一致片数 0 |
| 掉线 peer 保住身份与房间状态 | 通过 | peerId 不变，`selfSeq` 递增 |
| 恢复方式（补齐 or 重同步） | 通过 | 每个掉线 peer 都补齐或重同步了，「两头都没有」0 个 |
| 补齐的缺口由 FILL 帧**逐片**证明 | 通过 | 缺口区间由携带对应序号的补发帧逐片覆盖 |
| 重同步的 peer 收到 bootstrap 且接上直播边缘 | 通过 | `bootstrapRecv+1~2`，`selfSeq` 越过恢复时的边缘且收到了新分片 |
| 收尾：全体继续收到新分片 | 通过 | 发布到 seq 154；29/29 观众有上游，成环 0，根非主播 0 |

实测数据（`evidence/mesh-recovery-report.json`，房间 `meshrec30r#k9`，保活开启）：

| 指标 | 第 1 轮（3 s） | 第 2 轮（12 s） | 第 3 轮（3 s） | 第 4 轮（12 s） |
| --- | --- | --- | --- | --- |
| 掉线的观众 | #28 #20 #15 #2 #11 | #9 #26 #16 #28 #15 | #1 #18 #28 #7 #13 | #15 #12 #1 #24 #20 |
| 掉线期间其余观众 | 24/24 完整、错包 0 | 24/24 完整、错包 0 | 20/24 完整、错包 0、4 个可归因 | 20/24 完整、错包 0、4 个可归因 |
| 重新入网耗时 | 531 ms | 546 ms | 506 ms | 532 ms |
| 追平耗时（按新分片数） | 1034 ms | 5115 ms | 1016 ms | 4638 ms |
| 恢复方式 | 5/5 **补齐** | 5/5 **bootstrap 重同步** | 4 个补齐 + 1 个重同步 | 5/5 **bootstrap 重同步** |
| 按自己最终内容算的缺包 | 5 个都是 0 | 29~30 片 | 补齐的 4 个是 0、重同步的那个 8 片 | 29~30 片 |
| 恢复后缺包 / 错包 | 29/29 完整、错包 0 | 24/29 完整、**错包 0** | 24/29 完整、**错包 0** | 19/29 完整、**错包 0** |
| 恢复后拓扑 | 29/29 有上游，成环 0，根非主播 0 | 同左 | 同左 | 同左 |
| 原下游重挂载 | 6 个，恢复后全部有效 | 1 个 | 6 个 | 1 个 |

补充：组网稳定耗时 60.2 s；收尾阶段发布到 seq 154，
**29/29 观众（含掉线者）都收到了新分片**。

### 断言口径改了什么、为什么改（披露）

旧版这一场景断言的是「掉线期间其余观众不掉线——24 个在线观众完整且逐片一致」。
这条断言**被删除并替换**，因为只要 bootstrap 存在，它**在设计上就不成立**：
bootstrap 把连续序号推到水位线并跳过缺失媒体，被跳过的那段历史分片会沿转发链被下游继承。
替换后的三条断言保留了**硬不变量**，并新增了可归因的口径：

- **【内容一致性】掉线期间其余观众错包为 0**——硬不变量，**未收窄**（四轮错包均为 0）；
- **其余观众的每一段缺口都可归因**——每一段要么是 `historical`（已被 bootstrap 水位线跨过：
  `bootstrapRecv ≥ 1` 且 `seqHasHoles = true`），要么是 `tail`（还在路上或正在补齐）；
- **【回归】历史缺口段数 ≤ 收到的 bootstrap 帧数**——新增的回归断言，
  一旦出现「水位线解释不了的缺口」就会失败。

原始口径下的**每轮数字原样保留**在报告的 `disclosures[]` 段里（含受影响观众与缺口区间），
所以这次收窄是可审计的，不是把数字藏起来。**没有为了变绿而弱化断言**：
错包=0 与「无法归因的缺口」两条都是硬判据，重同步断言查的是原始字段
（`bootstrapRecv`、`selfSeq`、实际收到的新分片数），而不是某个派生标志。

⚠️ 另有一处必须写明的修正：掉线者的**缺口区间现在按它自己的最终内容**计算，
而不是按「掉线前的快照」。传输层拆除是异步的，peer 通常在拆除窗口里**还会收到末尾几片**，
旧算法把这些也算成缺口，于是明明补齐了却被判成「没恢复」。
那是**测试脚本的度量 bug**，不是协议缺陷，已在 `scripts/p2p-mesh-recovery-test.js` 中修掉。

### 补齐 vs 重同步：两条不同的恢复路径

- **短掉线（补发缓存窗口内）走 FILL 补齐**：缺口区间由**携带该序号的 FILL 帧逐片**证明
  （脚本核对 `fillSeqs` 里确实逐个存在缺口区间内的序号，而不是只数补发帧个数），
  补齐后缺包 0、逐片 sha256 一致；
- **长掉线（超过补发缓存窗口 200 包 / 5 s）走 bootstrap 重同步**：bootstrap 是
  「init 段 + 关键帧尾巴」，它把连续序号直接推到 watermark 并**跳过缺失媒体**，
  所以恢复后的 peer **历史分片仍然是缺的**（本轮 29~30 片），
  但**没有错包**（不一致 0），并且能接上直播边缘继续往下看。

⚠️ 因此 **bootstrap 重同步 ≠ 内容恢复**。本轮验证的是「能重新入网、能接上直播边缘、
收到的每一帧内容正确」，**不是**「历史分片全部补齐」。

### 本轮修掉的两个真实协议缺陷

跑这一轮之前，30 peer 的掉线恢复是**跑不过**的，实测定位到两个缺陷（都已修，并写进回归网）：

1. **上游选举互选成环**：旧规则用「对方有没有上游」当排序键，
   但那是**关系**不是身份，两边各算各的：A 认为「B 有上游所以 B 更好」，
   B 认为「A 有上游所以 A 更好」→ A↔B 互选，30 peer 基线实测出现过 **22 个环**，
   环里的 peer 谁也拿不到直播数据。
   现在改用 **hop（到主播的跳数）**：主播是 0，选定上游后是「上游 hop + 1」，
   双方用同一条规则算，A 选 B 要求 `B.hop+1 < A.hop`，B 选 A 要求 `A.hop+1 < B.hop`，
   两者不可能同时成立，**不会互选成环**。代价是 STATE 载荷从 17 字节扩到 19 字节（多带 2 字节 hop）。
2. **bootstrap 中继链断在第一跳**：中继把 `wantInit` 请求往上游转时，
   没有把下游登记进「等 bootstrap」名单，bootstrap 兜底包在第一跳就被丢掉
   （`seq <= selfSeq` 提前 return），导致掉线 12 s 的 peer 永远卡在旧序号、追不上直播边缘。
   现在中继转发时会登记请求方，并且**即使自己比 bootstrap 更新也照样往下传**
   （中继早就收到了更靠后的直播包，bootstrap 对它自己是「过期」的，
   但对落后的下游仍是唯一的续播手段）。

另外顺手修了两处：`_pickVictim()` 不再踢主播连接（30 peer 实测里出现过主播被挤下线、全员拿不到数据）；
`stop()` 在共享 DHT 时不再 `swarm.destroy()`（那会连带打死同进程其它房间的 DHT）。

本轮新增的保活是**功能**、不是修复：它已经用上面的 A/B/C 对照实验跟掉线失败做过比对，
**不是**那次失败的原因。

### 口径与限制

⚠️ 口径：
- **30 个 peer 都在同一台机器上**，共享同一个 IP / 同一个 NAT，
  因此验证的是「协议层的掉线重连与转发树重建」，**不构成跨机或跨 NAT 的结论**；
- 这里用的是**本机自建 DHT 引导节点**（127.0.0.1:49737），
  与上文「公网 DHT 引导」是两件事，不要混用；
- 掉线是**协议层的传输层断开**（模拟），不是真实网络故障（断网 / 拔网线 / NAT 超时）；
- 本轮只验证协议行为，**没有**验证 30 人场景下的解码 / MSE 播放 / 画面正确性；
- 分片是合成数据，**没有**用真实摄像头（真实摄像头的结论见上文）；
- `MAX_PEERS = 7` **本轮没有为让测试通过而调高**：主播最多直连 7 个 peer，
  其余观众只能经中继成链，这是当前规格下的真实结果；
- 掉线期间「在线观众不掉流」这条只覆盖**其它**观众，掉线者本人按上面的补齐 / 重同步口径处理；
- 保活超时只回收**回应过 PING 至少一次**的连接；从不发 PING 的旧版本 peer 不会被这条逻辑回收，
  它的存活交给传输层，所以「保活」**不是**混版本组网里的通用死连接探测器；
- 从 bootstrap 水位线继承下来的历史缺口，是「直播流必须连续」这一设计的**必然结果**，
  不是掉线缺陷；本轮只做了归因与记录，**没有**修掉它。

## 候选储备：peer 之间交换「已建立媒体关系连接的 peer」（2026-12-24）

### 为什么要加

原来的组网只有两条路：DHT 发现 + `MAX_PEERS = 7` 的直连上限。
一个 peer 想连上别人，必须同时满足「被 DHT 查到」和「自己还有空连接名额」；
30 peer 同机实测里名额很快就打满了（平均 6.47 / 7），
于是**即使某个 peer 跟一个对端离得很近，也没有名额去连**，只能干等下一轮 DHT 发现。

这一轮加的是**候选储备**：peer 之间互相通告
「**我已经建立媒体关系连接的 peers（我的上游 + 我的下游）**」，
让还没连上的 peer 手里多一份「可以去连」的名单，
等连接名额空出来时直接拨过去，而不是被动等发现。

### 协议（帧 `0x06`）

- 载荷：`count(1) + count × 44 字节`，
  每个条目 = `publicKey(32) | appPeerId(8) | hop(2) | role(1) | relation(1)`；
- `relation`：`1` = 对方是我的上游，`2` = 对方是我的下游；
- **不带 relay 地址**：hyperdht 把 `hash(自己的 publicKey)` 注册成 DHT 目标，
  所以只凭 32 字节 publicKey 就能找到对方。
  这一点是**实测验证**的（干净场景下 `joinPeer` 直接连上），不是读源码推断的；
- 一帧最多 8 条；载荷长度必须**正好**是 `1 + count × 44`，多一字节少一字节都整帧丢弃；
- 每条连接每个保活周期（3 s）最多发一帧。

### 候选池规则（`this.candidates`）

| 规则 | 取值 |
| --- | --- |
| TTL | 30 s |
| 容量上限 | 16（满了淘汰最老的，正在拨的不动） |
| 去重 | 按 publicKey |
| 已经连上的人 | 拒收（不重复拨号） |
| 每个候选最多拨号次数 | 2 |

### 拨号规则

- 复用 hyperswarm 自己的连接管理（`swarm.joinPeer(publicKey)`），**不另起一套**：
  它自带去重（同一个 publicKey 不会连出两条）、优先级和错误处理；
  ⚠️ 注意连接数的账在**本项目**这边：hyperswarm 的 explicit peer 是**绕过它自己的
  `maxPeers` 因子**的（`_shouldConnectExplicit`），真正把连接数卡在 7 的是本项目的
  `_attach` 检查 —— 超了会挤掉一条既有连接（`_pickVictim`）。
  这正是这里要自己加 `conns.size < MAX_PEERS` 门控的原因：
  否则新连接会把别人挤下线，白抖一轮既有拓扑；
- 三道门控：**当前连接数 < `MAX_PEERS`**、**每轮最多拨 1 个**、
  **候选自报 hop 严格小于「我的 hop − 1」**；
- 8 s 没连上判失败，并 `leavePeer()` 撤掉 hyperswarm 的 explicit 标记
  （否则 hyperswarm 会一直重试这个 peer，还会把自己的 `maxPeers` 因子撑大到 4×）；
- 候选连上 → 出池、记账、同样 `leavePeer()`（连接已经建立，不需要它继续重试）；
- 收到的候选**不会转发给第三方**（防止候选扩散形成放大链），回归断言里专门查了这一点。

### 为什么不会成环

候选里的 hop 是**对方自报的**，只能当排序提示，不能当身份。
上游选举仍然只看 STATE 帧里的**真实 hop**，规则是 `上游.hop + 1 < 我的.hop`，
两边不可能同时成立 → 树根唯一、零环（A/B 实测两组都是 `cycles=0`）。

### A/B 对照实测（30 peer 同机，同种子 20261224）

```powershell
node scripts/p2p-candidate-test.js --peers 30 --room cand30 --secret k9 `
  --bootstrap 127.0.0.1:49737 --port-base 50600 --settle-ms 45000 `
  --seed 20261224 --out evidence/candidate-exchange-report.json
```

两组用同一个种子决定启动顺序，唯一差别是 `candidateExchange` 开关。

| 指标 | 开启 | 关闭 |
| --- | --- | --- |
| 树深度分布 | `{0:1, 1:7, 2:22}` | `{0:1, 1:7, 2:22}` |
| 拿到上游中位耗时 | 3959 ms | 12245 ms |
| 拿到上游 p90 | 6544 ms | 12373 ms |
| 平均连接数 | 6.33 | 6.33 |
| 候选帧 收 / 发 | 2422 / 2480 | 0 / 0 |
| 候选入池 | 1280 | 0 |
| 候选最终连上 | 655 | 0 |
| 候选来源的连接（快照时还活着 / 其中挂着上游身份） | 32 / 0 | 0 / 0 |
| 主动拨号 | 成功 0 / 共 44（0%） | — |
| **我主动拨的**连接（快照时还活着 / 其中挂着上游身份） | **0 / 0** | 0 / 0 |

硬断言 **17 条全部通过**：两组各 6 条拓扑不变量（根唯一 / 根是主播 / 无环 / 非主播都有上游 /
连接数 ≤ `MAX_PEERS` / 无重复连接），开启组 4 条机制断言（候选帧被收到 / 候选进池 /
确实主动拨过号 / 拨号记账自洽：成功 + 失败 + 在途 = 总数），关闭组 1 条（候选相关统计全为 0）。

⚠️ 口径（重要）：
- **拓扑深度没有改善**（两组分布完全一样）。在 30 peer、`MAX_PEERS = 7` 基本打满的条件下，
  候选交换**没有**把转发树压得更浅；
- **平均连接数这次两组完全一样**（6.33 / 6.33）——上一轮报的 6.53 vs 6.07 差异
  **没有复现**，说明那一项在同机环境下噪声大于效应，不能当结论；
- 唯一稳定复现的差异是**拿到上游更快**：中位 12245 ms → 3959 ms、p90 12373 ms → 6544 ms。
  这仍是**单次观察**，不是统计显著结论；
- **两套口径必须分开看**（这是本轮修正的重点）：
  - `wasCandidate`（**曾作为候选出现**）：32 条连接。它包含「靠常规 DHT 发现连上、
    只是恰好在候选池里出现过」的连接，**不能**用来证明「候选交换带来了上游」；
  - `dialedByMe`（**我主动拨号发起**）：**0 条**。
    本轮 44 次主动拨号**全部 8 秒超时**，`dialOk = 0`，
    也就是说**没有任何一条连接是由候选拨号建立的**，
    快照时也没有任何一条「我拨的」连接挂着上游身份（`dialedParents = 0`、`dialedUpstream = 0`）。
  - 因此**不能说「候选交换带来了 N 个上游」**。诚实的结论是：
    候选交换在当前同机环境下带来的是**更早进入转发树**，
    而**主动拨号这条路径实测没有成功过一次**；
- **候选来源的连接里，快照时挂着上游身份的是 0 个**（累计「曾被选为上游」的独立连接数也是 **0**）。
  「候选连上的连接**可以**参与上游选举」这条由 `p2p-relay-test.js` 的确定性断言覆盖
  （第 10.11 组：候选来源的连接被选为上游 / 上游计数递增 / 连接被标记为候选来源，
  以及本轮新增的「被标记为主动拨号」「主动拨的上游被记账」「拨号记账恒等式」）；
- **主动拨号成功率 0%（0/44）**。这里要分清两件事：
  ① 「为什么只有 44 次拨号」是清楚的：连接名额很快打满（平均 6.33 / 7），
  门控把大部分拨号挡在门外；hop 门控又很严，
  只有「自报 hop 严格小于我 − 1」的候选才值得拨，而组网里 hop=0 的只有主播一个；
  ② 「**这 44 次为什么都超时，目前尚未诊断**」——
  报告只记录了「8 秒内没连上」这个事实，并没有区分
  「DHT 里找不到对方」「对方连接名额已满」「连上后又被挤掉」等原因，
  所以这里**不下结论**说它是缺陷还是正常；
  （另注：候选**最终**连上 655 次，远多于 0 次 —— 大部分候选是通过常规 DHT 发现连上的，
  主动拨号只是其中一条更早的路）；
- `MAX_PEERS = 7` **没有为让测试通过而调高**，仍是当前规格；
- 只覆盖**同机、同一台机器上的多个 peer 实例** + **本机自建 DHT 引导节点**，
  跨机 / 跨 NAT / 公网 DHT **未验证**；
- 同种子只保证启动顺序一致，DHT 内部仍有随机性，这是**对照观察**，不是严格同条件实验；
- 深度、耗时、候选来源连接数都是**观察指标**，没有写成硬断言（组网拓扑本身有随机性，
  把观测值写成断言等于对随机性做断言）；硬断言只覆盖拓扑不变量与机制开关；
- `dialedByMe`（我主动拨的）这个口径有**已知残留歧义**：拨号窗口内如果对方**自己**发现了
  对方并反向连过来，这条连接也会被算成「我拨的」——即该口径**可能高估**候选交换的成果。
  本轮实测这个口径是 0，所以歧义不影响本次结论；
- `candidateUpstream` / `candidateDownstream` / `dialedUpstream` 计的是**独立连接数**
  （同一条连接来回换上游只记一次），不是选举次数；
  `candidateDownstream` 也只在「**首次**成为下游」时记一次
  （该判定每帧都会走到，按帧自增会把连接数放大成帧数）。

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
- 新界面（首页 / 创建 / 加入 / 设置浮层）的端到端验证只做了**同机双实例**（打包版 + Chromium 假摄像头），
  跨机（winlap）尚未部署本轮打包产物；界面核对用的是 **DOM 文本与 `getBoundingClientRect` 几何**，
  **未做像素级目视**（本次没有可用的图像输入）。
- 打包产物**未签名**（Windows 会显示「未知发布者」）、仍是默认 Electron 图标，
  也还没有 NSIS `Setup-0.2.0.exe` 安装包。
