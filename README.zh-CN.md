# hecate-app

hecate 直播原型。2022 年原型是 vue-cli 5 + Electron 13，2026-12 迁移到 **Vite 8 + Electron 45 + Vue 3.5**；
直播底层从「Web 服务中继」改成 **P2P（hyperswarm + hyperdht）**：媒体分片由主进程直接写到同 topic 的
hyperswarm peer 连接上，不经过任何 http/flv 服务。载荷格式沿用实测可行的
**MediaRecorder → WebM 分帧 → MediaSource(MSE)** 方案。

![hecate-app window](screenshots/Screenshot-hecate-main-cn.jpg)

> English version: [README.md](README.md)

![hecate-app window](screenshots/Screenshot-hecate-main-en.jpg)

## 功能

- **身份互斥** —— 同一个窗口要么开播、要么看播，不能同时。
- **P2P 直连** —— 媒体分片直接写进同房间 topic 的 hyperswarm peer 连接，中间没有 http/flv 服务。
- **6 位房间码** —— Crockford base32，可以复制成邀请链接分享。
- **迟到入网** —— 中途进房的观众从最近一个含关键帧的 Cluster 起播。
- **观众互转** —— 观众之间互相转发，主播不是唯一数据源。
- **观众端弹幕** —— 观众发的一条短消息会在房间里其他观众的舞台上滚过（仅 P2P 链路）。
- **中英界面** —— 在设置浮层里切换，立即生效。
- **明暗主题** —— 浅色 / 深色，或跟随系统，在设置浮层里切换，立即生效。
- **无边框原生窗口** —— 自绘标题栏、拖拽区、缩放边，以及最小化 / 最大化 / 关闭。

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

## 使用

### 界面

| 视图 | 内容 |
| --- | --- |
| **首页** | 两张角色卡：*创建直播间* / *加入直播间*，外加一句「同一时间只能处于一种身份」 |
| **创建直播间** | 房间码、复制邀请链接、已连接 peer 数、本地摄像头预览、*开始直播* / *停止直播* 与 *结束并返回* |
| **加入直播间** | 房间码输入框，随后是远端画面 + *静音* / *离开直播间*，以及实时状态行 |
| **设置浮层** | 引导节点、本机 DHT 端口、firewalled 开关、界面语言、界面主题、当前生效值及其来源，*保存* / *重启应用生效* |

设置浮层是**页面内的浮层**，不是第四个视图：打开它不会卸载房间组件，也不会打断正在进行的推流。

### 创建直播间并开播

1. 首页选 **创建直播间**，应用生成 6 位房间码。
2. **复制邀请链接** 把 `hecate://<房间码>` 复制给观众。
3. 出现本地摄像头预览：*开始直播* 开始推流，*停止直播* 只停流不退出房间，*结束并返回* 退出房间回到首页。
4. 已连接 peer 数显示当前房间里看到多少观众。

### 加入直播间并观看

1. 选 **加入直播间**，输入 6 位房间码（`hecate://` 链接也可以）。
2. 状态行会告诉你当前是「通道已打开」「已收到媒体」还是「正在播放」（见下）。
3. 远端画面在视频舞台播放，舞台工具条有 *静音* 与 *离开直播间*。

### 观众端弹幕

在 P2P 房间里，每个观众都能发一条短消息，在其他观众的舞台上滚过。点舞台左下角的 **说点什么…**，填昵称和内容，按 **发送**（或回车）。昵称存在 `localStorage` 的 `hecate.nick`。

舞台工具条上还有一颗**弹幕开关**：一键关闭 / 开启画面上的弹幕。关掉只是不显示——弹幕照样收、也照样能发；这个选择存在 `localStorage` 的 `hecate.danmaku`。

弹幕复用媒体的那棵转发树，但使用独立帧类型，因此不干扰视频流，丢一条弹幕也不会造成画面缺口。限流是 10 秒 5 条，发太快时界面会如实提示。WS 回退链路不支持弹幕，界面会明示而不是静默失效。

**混版本房间**：弹幕帧是 0.3.7 之后新增的帧类型，老版本节点收到它会静默丢弃（不显示也不转发）。支持弹幕的节点会在状态帧里声明自己的能力位，所以新节点**只对声明支持的对端发弹幕帧**，不会出现「我发了、别人没收到」。房间里一个支持弹幕的节点都没有时，发送会被明确拒绝，界面提示「房间内没有支持弹幕的节点（其他人可能用的是旧版本）」。视频播放完全不受影响。细节见 [docs/protocol.zh-CN.md](docs/protocol.zh-CN.md)。

### 房间码

6 位 Crockford base32（`0123456789ABCDEFGHJKMNPQRSTVWXYZ`，去掉 I/L/O/U），用 `crypto.getRandomValues` 生成，
32⁶ ≈ 10.7 亿种组合。`normalizeRoomInput()` 会去空白、去 `hecate://` 前缀、把 6 位短码转大写，
所以手输 `audpbg` 能和 `HECATE_ROOM_ID=audpbg` 对上；`#secret` 后缀不参与大小写转换。细节见 [docs/ui.zh-CN.md](docs/ui.zh-CN.md)。

### 设置

| 设置项 | 对应环境变量 | 默认 |
| --- | --- | --- |
| 引导节点地址 | `HECATE_DHT_BOOTSTRAP` | 留空 = hyperdht 内置公网节点 |
| 本机 DHT 端口 | `HECATE_DHT_PORT` | 留空 = 自动 |
| 声明本机被防火墙挡住 | `HECATE_DHT_FIREWALLED` | 关闭 |
| 界面语言 | — | 英文 |
| 界面主题 | — | 浅色 |

取值只在一处解析（`src/main/settings.js` 的 `resolveSettings()`），从高到低：**external**（启动时注入的环境变量）
→ **settings**（设置页保存过的值，显式留空也算保存过）→ **config**（同目录的 `hecate.config.json`）→ **default**（内置默认值）。
每项都会标出自己的来源。

DHT 相关设置**重启后生效**（DHT 是进程内懒创建的共享单例）；界面语言与主题**立即生效**，存在渲染层的
`localStorage`（`hecate.lang`、`hecate.theme`）。

### 主题

界面默认**浅色**。在设置浮层里可以切到**深色**，或选**跟随系统**——跟随系统会实时跟随操作系统的明暗设置。
选择会被记住，切换立即生效，不需要重启，也不会打断正在进行的推流或播放。细节见 [docs/ui.zh-CN.md](docs/ui.zh-CN.md)。

### 状态行

| 状态 | 含义 |
| --- | --- |
| 已连接，等待直播数据… | `MediaSource` 通道已打开——**这不代表收到了媒体** |
| 已收到媒体，等待播放… | 已经写入至少一个非空媒体分片 |
| 正在播放直播 | 浏览器确实解码并开始播放（`<video>` 触发了 `playing`） |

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
src/main/p2p-chat.js       弹幕协议：载荷编解码、校验、限流、三套 LRU 去重
src/main/p2p-diag.js       加入过程分阶段计时插桩（HECATE_P2P_DIAG=1 才打开，默认关闭）
src/main/webm.js           WebM 分帧器：定位 Cluster 边界、关键帧，切初始化段
src/main/settings.js       userData 里的用户设置：引导节点 / DHT 端口 / firewalled，以及唯一的解析点
src/preload/preload.js     preload（CommonJS，仅依赖 electron）
src/renderer/              Vue 渲染层
src/renderer/App.vue       视图状态机（首页 / 创建 / 加入）+ 设置浮层
src/renderer/components/AppIcon.vue         内联 SVG 图标集（离线，不依赖图标字体 / CDN）
src/renderer/components/BroadcastVideo.vue  视频舞台（主播预览 / 观众播放）
src/renderer/components/DanmakuLayer.vue    弹幕层（滚动的弹幕行 + 输入条）
src/renderer/assets/styles.css              设计系统（「A 极简白」）
src/renderer/assets/hecate-icon.svg        应用图标（唯一设计源，渲染层与打包 exe 共用）
src/renderer/lib/roomcode.js                6 位房间码（Crockford base32）与归一化
src/renderer/lib/i18n.js                 界面词典（en / zh）与响应式语言状态
src/renderer/lib/theme.js                浅色 / 深色 / 跟随系统主题与响应式主题状态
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
scripts/p2p-chat-test.js           弹幕测试（101 条硬断言：协议单测 + 内存树路由 + 真实多 peer 组网 + 混版本组网）
scripts/settings-priority.js    设置优先级自测（20 条断言：默认 / 留空覆盖配置 / 设置页优先 / 外部变量优先）
scripts/ui-cdp.js               用 CDP 驱动窗口做 UI 检查（渲染文本 / 点击 / 填值 / 几何 / 截图）
scripts/pixel-probe.js          从 CDP 截图里取真实像素颜色（在进程内解码 PNG）
scripts/contrast-check.js       两套配色的 WCAG 对比度自测（有组合不达标即非零退出）
scripts/contrast-pairs.js       成对核对：深色下不允许有文字比浅色下更难读
scripts/text-contrast-pixels.js 直接从渲染像素里量某个选择器的实测对比度
scripts/i18n-check.json         语言切换的 CDP 回归序列（37 步）
scripts/theme-check.json        主题切换的 CDP 回归序列（默认 / 深色 / 跟随系统 / 持久化）
```

## 文档

README 只讲这是什么、怎么用；内部实现与开发过程都放在 [`docs/`](docs/README.zh-CN.md) 下：

| 文档 | English | 内容 |
| --- | --- | --- |
| [界面实现细节](docs/ui.zh-CN.md) | [English](docs/ui.md) | 无边框窗口、图标生成链路、设置解析点、i18n 层、明暗主题、状态机 |
| [P2P 直播链路与转发](docs/protocol.zh-CN.md) | [English](docs/protocol.md) | 帧格式、转发树、房间鉴权、WebM 分帧器 |
| [DHT 引导节点](docs/dht-bootstrap.zh-CN.md) | [English](docs/dht-bootstrap.md) | 公网与自建引导、局域网直连、加入过程计时 |
| [关键帧、Cluster 与媒体缓存](docs/keyframes-and-cache.zh-CN.md) | [English](docs/keyframes-and-cache.md) | 实测 GOP、Cluster 与关键帧的区别、迟到补发的起点、缓存窗口与等待时间去向 |
| [配置与验证脚本](docs/configuration.zh-CN.md) | [English](docs/configuration.md) | 环境变量、配置文件、自动化钩子、不开 GUI 的验证 |
| [验证结论（2026-12-24）](docs/verification.zh-CN.md) | [English](docs/verification.md) | 跨机实测、30 peer 组网、掉线/恢复、候选储备、证据 sha256 |
| [排错与已知限制](docs/troubleshooting.zh-CN.md) | [English](docs/troubleshooting.md) | 实际遇到过的故障与仍未验证的部分 |
