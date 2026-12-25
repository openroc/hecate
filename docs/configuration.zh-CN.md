# 配置与验证脚本

主进程环境变量、配置文件、自动化钩子，以及不开 GUI 的连通性验证。

> 文档索引：[docs/README.zh-CN.md](README.zh-CN.md) · English: [docs/README.md](README.md)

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
详见 [界面实现细节 → 设置](ui.zh-CN.md#设置)。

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
（除非启动时已经用环境变量显式指定），完整优先级见 [界面实现细节 → 设置](ui.zh-CN.md#设置)。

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
