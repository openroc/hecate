# 排错与已知限制

实际遇到过的故障模式，以及目前仍未验证的部分。

> 文档索引：[docs/README.zh-CN.md](README.zh-CN.md) · English: [docs/README.md](README.md)

## 排错

- **主进程弹「A JavaScript error occurred in the main process / EPIPE」**：
  把 Electron 的输出接进一个会提前结束的管道（例如 `... | Select-Object -First 1`）时，
  log4js 的 stdout appender 写 socket 会抛 EPIPE，未捕获异常会让 Electron 弹窗。
  已在 `src/main/log.js` 里显式吞掉 stdout 的 `EPIPE`（其余错误照常抛出）。
- **远端机器上 Electron 启动即 SIGSEGV**：多半是原生模块在当前 Electron 版本上崩
  （macOS 11 + Electron 30 加载 `sodium-native` 必崩，Electron 36 正常）。
- **`p2p publish room=… 0 peer(s)`**：多半是 DHT 端口冲突或 `firewalled` 声明问题，见 [局域网直连的两个必要条件](dht-bootstrap.zh-CN.md#局域网直连的两个必要条件)。
- **摄像头探测脚本整个挂住、不输出任何东西**：`session.defaultSession` 在 `app.whenReady()` 之前访问会抛异常，
  Electron 会弹一个模态错误框把进程卡住（看起来像「挂死」）。
  权限回调要放进 `app.whenReady()` 里注册；示例见 `scripts/cam-probe/probe.js`。

## 已知限制

- P2P 依赖 DHT 引导节点；默认用 hyperdht 内置公网节点，若公网不可达再自建（见 [DHT 引导节点](dht-bootstrap.zh-CN.md)）。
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
- 打包产物**未签名**（Windows 会显示「未知发布者」）、仍是默认 Electron 图标；
  NSIS 安装包现已产出为 `hecate-app-Setup-0.1.0.exe`（见 `dist_electron/`），
  但**尚未**安装并重新做端到端验证。
