# 界面实现细节

README 里描述的界面背后的实现与实测记录：无边框窗口、图标生成链路、设置解析点、i18n 层、明暗主题、观众端状态机。

> 文档索引：[docs/README.zh-CN.md](README.zh-CN.md) · English: [docs/README.md](README.md)

## 界面

窗口是一个**三态状态机**（`home` → `publish` | `watch`）外加一个**设置浮层**。
任何时刻只挂载**一个** `BroadcastVideo` 实例，所以两种身份在结构上互斥：
主播不能同时是观众，应用也不可能同时待在两个房间里。

| 视图 | 内容 |
| --- | --- |
| **首页** | 两张角色卡：*创建直播间* / *加入直播间*，外加一句「同一时间只能处于一种身份」 |
| **创建直播间** | 房间码、复制邀请链接、已连接 peer 数、本地摄像头预览、*开始直播* / *停止直播* 与 *结束并返回* |
| **加入直播间** | 房间码输入框，随后是远端画面 + *静音* / *离开直播间*，以及实时状态行 |
| **设置浮层** | 引导节点、本机 DHT 端口、firewalled 开关、界面语言切换、主题切换、当前生效值及其来源，*保存* / *重启应用生效* |

设置是**页面内的浮层**（`position: absolute`，`z-index: 30`），不是第四个视图：
做成第四个视图会卸载房间组件，从而断掉 P2P 链路和正在进行的推流。
实测：浮层打开期间播放照常推进（6 秒内 `t=112.56 → 119.29`）。

**外观**：采用用户选定的「A 极简白」。底色 `#fbfbfa`、卡片 `#ffffff`、正文 `#16161a`、
单一蓝色强调 `#2f5bff`、描边 `#e7e7e3`、无阴影、圆角 10/14px。
图标是内联 SVG（`src/renderer/components/AppIcon.vue`），打包版不依赖图标字体或 CDN。
后来在同一套设计系统上补了一套深色调色板，见[主题](#主题)。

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
| 界面主题 | —（渲染层 `localStorage`，见下） | 浅色 |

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

### 主题

界面**默认浅色**（就是原来的「A 极简白」），可在设置浮层里（*主题*）切换到**深色**，或者选**跟随系统**。
和语言一样，切换**立即生效**、不需要重启；房间组件不会被卸载，正在进行的推流与播放都不受影响。

| 项目 | 行为 |
| --- | --- |
| 可选档位 | `light` / `dark` / `system` |
| 默认值 | `light`——没选过的用户看到的仍然是原来的白色外观 |
| 存放位置 | 渲染层的 `localStorage` 键 `hecate.theme`，存的是**偏好值**；实际生效的解析值（`light`/`dark`）由它推导出来，写到 `<html data-theme>` 上 |
| `system` | 通过 `matchMedia('(prefers-color-scheme: dark)')` 解析，并订阅 `change` 事件：操作系统切主题后应用立刻跟着变 |
| 房间中切换 | 只是重新渲染。房间组件**不会**被卸载，P2P 连接与正在进行的推流都不受影响 |

**一套样式表，两套配色。** `src/renderer/assets/styles.css` 把整个设计系统都写成了 CSS 变量，
深色主题只是一段 `:root[data-theme='dark']` 覆盖块——没有第二套样式表，也没有复制粘贴的规则：

```
:root[data-theme='dark'] {
  --bg: #0e0f13;  --surface: #171920;  --surface-2: #20232c;
  --ink: #e9ebf0; --ink-2: #b6bac6;     --muted: #8b90a0;
  --accent: #4d78ff;  --danger: #f07171;  --success: #4ec79a;  --warning: #e2a95c;
  ...
}
```

原本写死成浅色的地方都先提成了变量（danger 按钮的描边与悬停、live/warn 状态胶囊的描边、
info 提示条、toast、开关圆钮、分段控件选中底色），否则那几处会在深色主题里仍然是浅色的。

**首帧。** `index.html` 的 `<head>` 里有一段内联脚本，在第一次绘制前就把 `data-theme` 写上，
这样深色主题的用户启动时不会闪一下白底；它读同一个 `localStorage` 键，出错就回落 `light`。
这段脚本在 Vite 构建后仍然保留（已在 `dist/index.html` 里确认，位于 CSS `<link>` 之前）。

**窗口底色。** 无边框窗口在页面没画到的地方会露出窗口底色，所以它也得跟着主题走。
主进程启动时用 `nativeTheme.shouldUseDarkColors ? '#0e0f13' : '#fbfbfa'` 定初值，
随后渲染层把解析后的主题通过 `app:setBackground` IPC 推过去（`window.main.setWindowBackground(resolved)`），
由主进程调用 `win.setBackgroundColor()`。主进程读不到渲染层的 `localStorage`，所以这次推送才是最终依据。

**对比度。** 深色调色板是按公式算出来的，不是凭眼睛挑的。`scripts/contrast-check.js` 会把两套配色里
每一组有意义的「前景 / 背景」组合按 WCAG 相对亮度公式算一遍，任何一组低于阈值就以非零码退出
（正文 4.5:1、色块 3:1、选中分段与其轨道 1.5:1）。这个脚本已入库，改配色随时可以重跑。
有三个值是脚本判定后改的：

| 值 | 改前 | 改后 | 比值 |
| --- | --- | --- | --- |
| `--faint`（深色） | `#6a6f7e` | `#7b8292` | 在 `--surface` 上 3.50:1 → 4.56:1 |
| `--placeholder`（浅色） | `#9a9aa4` | `#757575` | 在 `--surface` 上 2.79:1 → 4.61:1 |
| `--accent`（深色） | `#4d78ff` | `#3f5fe6` | 白字压强调色 3.86:1 → 5.26:1 |

浅色 placeholder 这一项值得说明：浅色主题原本**没有**自己的 placeholder 规则（走浏览器默认值），
第一轮做主题时把它统一接到了 `var(--faint)` = `#9a9aa4`，结果**比浏览器默认还差**——
所以后来给 placeholder 单独留了 `--placeholder` 变量并换成上面的值。
深色还有两个值出于同样理由被调高：`--accent-desc-ink`（主角色卡的描述文字）
深色下用 `rgba(255,255,255,0.92)` 而不是浅色的 `0.82`（在强调色上 4.72:1）；
`--seg-on-bg` 从 `#313644` 换成 `#454e63`，让选中的分段能从轨道里跳出来
（1.30:1 → 1.89:1，选中文字本身 6.98:1）。

随后对深色截图做了一轮视觉核对，标题、标签、说明文字、占位符、分段按钮与开关都清晰可读，
没有暗字压暗底或亮字压亮底的情况。

用 CDP 序列 `scripts/theme-check.json` 在全新 profile 上实测：

| 操作 | 结果 |
| --- | --- |
| 首次启动 | `theme=light`、`stored=null`、页面底色 `rgb(251, 251, 250)` |
| 点*深色* | `theme=dark`、`stored=dark`、`colorScheme=dark`、页面底色 `rgb(14, 15, 19)`、正文色 `rgb(233, 235, 240)`、顶栏 `rgb(23, 25, 32)`、卡片 `rgb(23, 25, 32)`、选中分段 `rgb(49, 54, 68)` |
| 点*跟随系统* | `stored=system`，系统偏深色时解析为 `dark` |
| 系统切成浅色 | `theme=light`、`prefersDark=false`、页面底色 `rgb(251, 251, 250)`——`matchMedia` 监听实时跟随 |
| 点*浅色* | `stored=light`、页面底色 `rgb(251, 251, 250)`、卡片 `rgb(255, 255, 255)` |
| 刷新 | `stored=light` 依然生效——选择能跨重启保留 |

对渲染截图做的像素取样（`scripts/pixel-probe.js`，在进程内解码 PNG）与计算样式一致：
页面底色 `rgb(251, 251, 250)` → `rgb(14, 15, 19)`，顶栏 `rgb(255, 255, 255)` → `rgb(23, 25, 32)`，
深色下主角色卡为 `rgb(63, 95, 230)`。

### 状态语义

观众端状态行区分三个容易混淆的状态：

| 状态 | 含义 |
| --- | --- |
| 已连接，等待直播数据… | `MediaSource` 通道已打开——**这不代表收到了媒体** |
| 已收到媒体，等待播放… | 已经写入至少一个非空媒体分片 |
| 正在播放直播 | 浏览器确实解码并开始播放（`<video>` 触发了 `playing`） |

此前状态在 `MediaSource` 打开时就置为「正在接收」，于是没收到流也会报成功。
现在状态机是 `joining → buffering → receiving → playing`，绿点只在后两种状态亮起。
