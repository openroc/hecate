'use strict'

//
// 主进程：Electron 45 + 内置 WebSocket 直播服务
//
// 迁移说明（2022 原型 → 当前）：
//  - 统一为 CommonJS，不再混用 ESM import 与 require；
//  - 去掉 vue-cli-plugin-electron-builder 的 createProtocol 与 webpack 注入的 __static；
//  - 去掉 process.env.WEBPACK_DEV_SERVER_URL，改用 VITE_DEV_SERVER_URL；
//  - ipcMain.handle 移到模块级，避免每开一个窗口就重复注册一次 handle；
//  - 补上 globalShortcut 的 import；
//  - DevTools 只在开发模式打开；
//  - WebSocket 广播按 roomId 分组，不再把所有客户端一锅端。
//

const path = require('path')
const fs = require('fs')
const crypto = require('crypto')

// ---------------------------------------------------------------------------
// 可选的本地配置文件
//
// 环境变量在「用 open/launchctl 启动 GUI 应用」时传不进去（macOS 的 launchd
// 会话拿不到 ssh 里 setenv 的值），所以额外支持一个同目录的 JSON 配置文件：
//   <app 目录>/hecate.config.json  （或用 HECATE_CONFIG 指定别的路径）
// 里面的键值会写进 process.env（已存在的环境变量优先，不覆盖）。
// 必须在 require('./log') 之前执行，日志文件（HECATE_LOG_FILE）才读得到。
// ---------------------------------------------------------------------------

// 启动时**外部**注入的环境变量（脚本化 / 自动化会用到）。
// 后面用它区分「外部显式指定」和「配置文件读进来的」，决定设置页的优先级。
const EXTERNAL_ENV = Object.freeze({ ...process.env })

/** 同目录 hecate.config.json 读出来的原始内容（设置项优先级判断要用） */
let CONFIG_FILE = {}

;(function loadLocalConfig() {
    // 依次尝试：显式指定 → 应用根目录 → src 目录
    const candidates = [
        process.env.HECATE_CONFIG,
        path.join(__dirname, '..', '..', 'hecate.config.json'),
        path.join(__dirname, '..', 'hecate.config.json')
    ].filter(Boolean)
    for (const file of candidates) {
        try {
            const raw = fs.readFileSync(file, 'utf8')
            const cfg = JSON.parse(raw)
            for (const [k, v] of Object.entries(cfg)) {
                if (process.env[k] === undefined) process.env[k] = String(v)
            }
            CONFIG_FILE = cfg
            return
        } catch (err) {
            // 找不到或解析失败就试下一个
        }
    }
})()

const { app, ipcMain, globalShortcut, BrowserWindow, clipboard, nativeTheme } = require('electron')

const { logger, setLoggerLevel } = require('./log')
const { addShortKeys } = require('./misc')
const { ContainerFramer } = require('./container-framer')
const { P2PHub } = require('./p2p-hub')
const { parseBootstrap } = require('./p2p')
const settingsStore = require('./settings')
// 本地视频轮播源：目录枚举 + `hecate-media://` 协议。
// 必须在**模块级** require —— 本模块在加载时就要调用 registerSchemesAsPrivileged，
// 而它要求在 app ready 之前生效。
const mediaSource = require('./media-source')

const WebSocket = require('ws')

setLoggerLevel(process.env.LOG_LEVEL || 'debug')

// ---------------------------------------------------------------------------
// 用户设置 -> 环境变量
//
// 优先级（从高到低）：
//  1. 外部注入的环境变量（脚本化启动时传的 HECATE_DHT_BOOTSTRAP 等）——
//     这些是「调用方明确指定」的，不能被设置页覆盖；
//  2. 设置页保存的值（userData/hecate.settings.json）——
//     **用户显式留空也算保存过**（留空 = 用默认公网节点），
//     所以它能覆盖下面那条旧配置文件；
//  3. hecate.config.json（同目录配置文件，上面 loadLocalConfig 已处理）；
//  4. 内置默认值（公网引导节点等）。
//
// 解析只有这一处（resolveSettings），UI 展示的「当前生效值」和真正跑起来用的
// 值来自同一次解析，不会出现「界面显示一套、实际跑另一套」。
//
// 设置改动**重启后生效**（用户 2026-12-25 选定）：
// DHT 是进程内懒创建的共享单例，换引导节点等于换一整个 DHT 实例，
// 在直播过程中重建会打断正在进行的房间，所以不做运行期热切换。
// ---------------------------------------------------------------------------
const SAVED_SETTINGS = settingsStore.readSettingsFile(app)
const CONFIG_ENV = {}
for (const [, def] of Object.entries(settingsStore.FIELDS)) {
    if (EXTERNAL_ENV[def.key] !== undefined) continue
    if (CONFIG_FILE[def.key] !== undefined) CONFIG_ENV[def.key] = String(CONFIG_FILE[def.key])
}
const SETTINGS_RESOLUTION = settingsStore.resolveSettings({
    saved: SAVED_SETTINGS.values,
    present: SAVED_SETTINGS.present,
    external: EXTERNAL_ENV,
    config: CONFIG_ENV,
})
settingsStore.applyToEnv(SETTINGS_RESOLUTION, process.env)

// ---------------------------------------------------------------------------
// 直播分帧
//
// MediaRecorder 的分片边界不落在容器的片段边界上（实测第 2 片以 `43 c3 82`
// 开头，第 4 片甚至把 Cluster ID `1f 43 b6 75` 劈成两半）。
// 迟到加入的观众如果先收到初始化段、再收到「从 Cluster 中间开始」的分片，
// Chromium 的 WebM 解析器还停在「等待 Cluster」状态，会直接报解码错误。
//
// 所以这里按**片段边界**重新分帧：
//  - room.framer 持续吃进分片，定位每个 Cluster 的起止并标记关键帧；
//  - 新客户端接入时补发「初始化段 + 从最近关键帧 Cluster 开始的连续字节」，
//    它的开头一定是一个完整的 Cluster ID，解析器可以正常进入 Cluster 状态。
//
// 容器有两种（ContainerFramer 按魔数自动判别）：
//  - WebM/VP9：旧的摄像头链路（src/main/webm.js）
//  - MP4/H.264：新的轮播链路（src/main/mp4-framer.js），初始化段 = ftyp + moov，
//    而 MediaRecorder 的第 1 片往往只有 36 B 的 ftyp、moov 在第 2 片 ——
//    所以初始化段必须**等 moov 到齐**才拼得出来。
//
// 实时广播仍是「原始字节逐片转发」（零延迟，与探针实测一致）；
// framer 只用于迟到观众的补发。
// ---------------------------------------------------------------------------

/** 诊断用：设置 HECATE_DUMP_DIR=<目录> 后把每个分片落盘，便于离线分析 */
const DUMP_DIR = process.env.HECATE_DUMP_DIR || ''

// ---------------------------------------------------------------------------
// WebSocket 直播服务
// ---------------------------------------------------------------------------

const WS_PORT = Number.parseInt(process.env.HECATE_WS_PORT || '7777', 10)
const WS_HOST = process.env.HECATE_WS_HOST || '0.0.0.0'
/** 渲染层连接用的地址；跨机收流时把它设成对方能访问到的地址 */
const WS_ADVERTISE_HOST = process.env.HECATE_WS_ADVERTISE_HOST || '127.0.0.1'

const wss = new WebSocket.Server({ host: WS_HOST, port: WS_PORT })

/** roomId -> { clients:Set<ws>, framer:ContainerFramer, dumpIndex:number } */
const rooms = new Map()

function getRoom(roomId) {
  let room = rooms.get(roomId)
  if (!room) {
    room = { clients: new Set(), framer: new ContainerFramer(), dumpIndex: 0, id: roomId }
    rooms.set(roomId, room)
  }
  return room
}

/** ws://host:port/<uid>/<roomId>/ -> { uid, roomId } */
function parseTarget(url) {
  const parts = String(url || '')
    .split('/')
    .filter(Boolean)
  return {
    uid: parts[0] || 'unknown',
    roomId: parts[1] || 'default',
  }
}

wss.on('connection', (ws, req) => {
  const { uid, roomId } = parseTarget(req.url)
  const room = getRoom(roomId)

  room.clients.add(ws)
  ws.roomId = roomId
  ws.uid = uid
  ws.isAlive = true
  // per-client 字节记账（peer 面板用）：
  //   bytesIn  = 这个客户端发给我的字节（主播端就是它推上来的媒体分片）
  //   bytesOut = 我发给它的字节（观众端就是它收到的媒体分片）
  ws.bytesIn = 0
  ws.bytesOut = 0
  ws.connectedAt = Date.now()

  logger.info(`ws connected uid=${uid} room=${roomId} from=${req.socket.remoteAddress} clients=${room.clients.size}`)

  // 迟到加入的观众：补发「初始化段 + 从最近关键帧片段开始的连续字节」。
  // WebM 的尾段开头一定是完整的 Cluster ID（1f 43 b6 75），客户端的 WebM 解析器
  // 才能从「等待 Cluster」状态正常进入 Cluster 状态；
  // MP4 的尾段是一个完整的 fragment（moof + mdat），初始化段是 ftyp + moov。
  const init = room.framer.initSegment
  if (init) {
    ws.send(init)
    ws.bytesOut += init.byteLength
    logger.info(`sent init segment to uid=${uid} room=${roomId} (${init.byteLength} B, ${room.framer.kind})`)
  }
  const tail = room.framer.joinTail()
  if (tail && tail.byteLength > 0) {
    ws.send(tail)
    ws.bytesOut += tail.byteLength
    logger.info(`sent live tail to uid=${uid} room=${roomId} (${tail.byteLength} B)`)
  }

  ws.on('pong', () => {
    ws.isAlive = true
  })

  ws.on('message', (message, isBinary) => {
    if (!isBinary) return

    const buf = Buffer.isBuffer(message) ? message : Buffer.from(message)
    ws.bytesIn += buf.byteLength

    // 按容器片段边界分帧：定位初始化段、片段起止与关键帧
    // （WebM 是 Cluster，MP4 是 moof+mdat；容器由魔数自动判别）
    room.framer.push(buf)

    if (DUMP_DIR) {
      try {
        const name = `chunk-${String(room.dumpIndex++).padStart(3, '0')}.bin`
        fs.writeFileSync(path.join(DUMP_DIR, name), buf)
      } catch (err) {
        logger.warn(`dump failed: ${err.message}`)
      }
    }

    // 只在同一个 room 内广播，且不回发给发送者
    let sent = 0
    for (const client of room.clients) {
      if (client === ws) continue
      if (client.readyState !== WebSocket.OPEN) continue
      try {
        client.send(buf)
        client.bytesOut += buf.byteLength
        sent += 1
      } catch (err) {
        logger.warn(`broadcast failed: ${err.message}`)
      }
    }
    logger.debug(`broadcast room=${roomId} ${buf.byteLength} B -> ${sent} client(s)`)
  })

  ws.on('close', () => {
    room.clients.delete(ws)
    logger.info(`ws closed uid=${uid} room=${roomId} clients=${room.clients.size}`)
    if (room.clients.size === 0) {
      rooms.delete(roomId)
    }
  })

  ws.on('error', (err) => {
    logger.warn(`ws error: ${err.message}`)
  })
})

const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.terminate()
      return
    }
    ws.isAlive = false
    try {
      ws.ping()
    } catch (err) {
      logger.warn(`ping failed: ${err.message}`)
    }
  })
}, 30000)

wss.on('error', (err) => {
  logger.error(`wss error: ${err.message}`)
})

/**
 * 每 2 秒把房间里的客户端列表推给该房间的每个客户端（peer 面板用）。
 *
 * 为什么需要这条控制消息：WS 链路里**服务器就住在主播进程内**，
 * 观众是另一个进程，它自己看不见房间里还有谁 —— 只有服务器知道。
 * 所以服务器必须把 peer 列表（含每个客户端的累计收发字节）推下去。
 *
 * 消息形态：JSON **文本**帧（type = 'hecate-peers'）。
 * 媒体是**二进制**帧，渲染层按类型分流（字符串 -> 控制消息，二进制 -> 媒体），
 * 所以这条消息不会混进媒体流里。
 */
const PEER_PUSH_INTERVAL = 2000
function peerSnapshot(room) {
  return {
    type: 'hecate-peers',
    roomId: room.id || '',
    peers: [...room.clients].map((c) => ({
      uid: c.uid,
      bytesIn: c.bytesIn || 0,
      bytesOut: c.bytesOut || 0,
      connectedAt: c.connectedAt || 0,
    })),
  }
}

const peerPushTimer = setInterval(() => {
  for (const [, room] of rooms) {
    if (room.clients.size === 0) continue
    let payload
    try {
      payload = JSON.stringify(peerSnapshot(room))
    } catch (err) {
      logger.warn(`peer snapshot failed: ${err.message}`)
      continue
    }
    for (const client of room.clients) {
      if (client.readyState !== WebSocket.OPEN) continue
      try {
        client.send(payload)
      } catch (err) {
        logger.warn(`peer push failed: ${err.message}`)
      }
    }
  }
}, PEER_PUSH_INTERVAL)

wss.on('close', () => {
  clearInterval(heartbeatTimer)
  clearInterval(peerPushTimer)
})

logger.info(`wss up on ${WS_HOST}:${WS_PORT} (advertise ${WS_ADVERTISE_HOST})`)

// ---------------------------------------------------------------------------
// P2P 直播（hyperswarm + hyperdht）
//
// 这是直播的主链路：媒体分片不经过任何 http/flv 服务，
// 而是主进程直接写到同 topic 的 hyperswarm peer 连接上。
// 下面的 WebSocket 服务保留为回退/对照链路（渲染层可用 HECATE_P2P=0 切回）。
//
// 环境变量：
//   HECATE_P2P=0            关闭 P2P（只留 WS 链路）
//   HECATE_DHT_BOOTSTRAP    引导节点，形如 192.168.3.52:49737（逗号分隔多个）。
//                          不设置时用 hyperdht 内置的**公网**引导节点
//                          （node1/2/3.hyperdht.org:49737，即 88.99.3.86 /
//                          142.93.90.113 / 138.68.147.8）。
//                          局域网内想自建引导节点时才设置成自建节点的地址。
//   HECATE_DHT_PORT         本机 DHT 的 UDP 端口（局域网内各节点必须互不相同）
//   HECATE_DHT_FIREWALLED=1 声明本机被防火墙挡住（默认 0，即声明可直连；
//                          真跨公网 NAT 时才置 1，让 hyperdht 走 hole punch/relay）
//   HECATE_DHT_HOST         DHT 绑定的网卡地址
//   HECATE_DHT_BOOTSTRAP_TIMEOUT_MS
//                          引导超时（毫秒，默认 20000）：DHT 启动后超过这个时间
//                          还没连上引导节点，界面就显示「引导失败」而不是一直「引导中」
// ---------------------------------------------------------------------------

const P2P_ENABLED = process.env.HECATE_P2P !== '0'
const P2P_BOOTSTRAP = parseBootstrap(process.env.HECATE_DHT_BOOTSTRAP || '')
const P2P_PORT = Number.parseInt(process.env.HECATE_DHT_PORT || '0', 10) || 0
const P2P_FIREWALLED = process.env.HECATE_DHT_FIREWALLED === '1'
const P2P_HOST = process.env.HECATE_DHT_HOST || ''
const P2P_BOOTSTRAP_TIMEOUT_MS =
  Number.parseInt(process.env.HECATE_DHT_BOOTSTRAP_TIMEOUT_MS || '20000', 10) || 20000

/**
 * 旧 WS 链路作为回退：P2P 链路收到媒体时同时也往 WS 房间推一份。
 * 只在显式设置 HECATE_P2P_FORWARD_WS=1 时才开启，避免默认双发。
 */
const hub = new P2PHub({
  bootstrap: P2P_BOOTSTRAP,
  dhtPort: P2P_PORT,
  firewalled: P2P_FIREWALLED,
  ephemeral: false,
  host: P2P_HOST,
  bootstrapTimeoutMs: P2P_BOOTSTRAP_TIMEOUT_MS,
  logger,
  forward:
    process.env.HECATE_P2P_FORWARD_WS === '1'
      ? (roomId, buf) => {
          const room = rooms.get(roomId)
          if (!room) return
          for (const client of room.clients) {
            if (client.readyState !== WebSocket.OPEN) continue
            try {
              client.send(buf)
              client.bytesOut += buf.byteLength
            } catch (err) {
              logger.warn(`ws forward failed: ${err.message}`)
            }
          }
        }
      : undefined
})

logger.info(
  `p2p hub enabled=${P2P_ENABLED} bootstrap=${P2P_BOOTSTRAP.map((b) => `${b.host}:${b.port}`).join(',') || '(none)'} dhtPort=${P2P_PORT || 'auto'} firewalled=${P2P_FIREWALLED}`
)

// ---------------------------------------------------------------------------
// IPC：主进程 -> 渲染层
// ---------------------------------------------------------------------------

ipcMain.handle('broadcastVideo', (event, data) => {
  try {
    if (!data || !data.data) {
      logger.warn('broadcastVideo: empty payload')
      return
    }
    const buf = Buffer.from(data.data)
    const hash = crypto.createHash('sha256').update(buf).digest('hex')
    if (data.hash && data.hash !== hash) {
      logger.warn('broadcastVideo: hash mismatch', data.id, data.seq)
      return
    }
    event.sender.send('BROADCAST_DATA', data)
  } catch (err) {
    logger.error(`broadcastVideo failed: ${err.message}`)
  }
})

// ---------------------------------------------------------------------------
// IPC：渲染层 <-> P2P
// ---------------------------------------------------------------------------

ipcMain.handle('p2p:join', async (event, payload) => {
  const roomId = String((payload && payload.roomId) || '').trim()
  if (!roomId) return { ok: false, error: 'empty room id' }
  try {
    const res = await hub.join(roomId, event.sender)
    logger.info(`p2p join room=${roomId} subs=${hub.diagnostics(roomId).subscribers}`)
    return res
  } catch (err) {
    logger.error(`p2p join failed room=${roomId}: ${err.message}`)
    return { ok: false, error: err.message }
  }
})

ipcMain.handle('p2p:leave', (event, payload) => {
  const roomId = String((payload && payload.roomId) || '').trim()
  if (!roomId) return { ok: false, error: 'empty room id' }
  return hub.leave(roomId, event.sender)
})

ipcMain.handle('p2p:publish', async (event, payload) => {
  const roomId = String((payload && payload.roomId) || '').trim()
  if (!roomId) return { ok: false, error: 'empty room id' }
  try {
    const buf = Buffer.from(payload.data)
    const res = await hub.publish(roomId, buf)
    return { ok: true, peers: res.sent, seq: res.seq, bytes: buf.byteLength }
  } catch (err) {
    logger.error(`p2p publish failed room=${roomId}: ${err.message}`)
    return { ok: false, error: err.message }
  }
})

ipcMain.handle('p2p:diagnostics', (event, payload) => {
  const roomId = String((payload && payload.roomId) || '').trim()
  return { ok: true, diagnostics: hub.diagnostics(roomId) }
})

/**
 * 发送一条弹幕（观众端聊天）。
 *
 * 只走 P2P 链路。WS 回退链路不支持弹幕：服务器的 `ws.on('message')`
 * 对非二进制帧直接 return，观众 -> 服务器方向的文本通道根本走不通
 * （见本文件里 `if (!isBinary) return` 那段）。
 */
ipcMain.handle('p2p:chat', async (event, payload) => {
  const roomId = String((payload && payload.roomId) || '').trim()
  if (!roomId) return { ok: false, error: 'empty room id' }
  try {
    const res = await hub.chat(roomId, payload && payload.nickname, payload && payload.text)
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || 'chat rejected' }
    }
    return { ok: true, id: res.key }
  } catch (err) {
    logger.error(`p2p chat failed room=${roomId}: ${err.message}`)
    return { ok: false, error: err.message }
  }
})

/**
 * peer 面板的数据源：房间里连着的节点 + 每个节点的累计收发字节。
 *
 * 两条链路各给各的：
 *  - P2P：本进程里的 hub 直接知道每条 hyperswarm 连接的收发字节；
 *  - WS ：服务器在本进程内时也能看到（主播端就在服务器进程里）；
 *         观众在**别的进程**，它拿不到本进程的房间，只能靠服务器推下去的
 *         'hecate-peers' 控制消息（渲染层两条路都收）。
 *
 * 这里只给**累计字节**，速率由渲染层做差分（时间基准只有一处，避免两边口径打架）。
 */
ipcMain.handle('peer:stats', (event, payload) => {
  const roomId = String((payload && payload.roomId) || '').trim()
  if (!roomId) return { ok: false, transport: 'none', peers: [] }
  try {
    const p2p = hub.peerStats(roomId)
    if (p2p) return { ok: true, transport: 'p2p', role: p2p.role, peers: p2p.peers }
    const room = rooms.get(roomId)
    if (room) {
      return { ok: true, transport: 'ws', role: '', peers: peerSnapshot(room).peers }
    }
    return { ok: true, transport: 'none', role: '', peers: [] }
  } catch (err) {
    logger.warn(`peer stats failed room=${roomId}: ${err.message}`)
    return { ok: false, transport: 'none', peers: [] }
  }
})

// 当前使用的 bootstrap（公网 / 自建）及其 IP，供界面显示
ipcMain.handle('p2p:bootstrapInfo', async () => {
  try {
    const info = await hub.bootstrapInfo()
    return { ok: true, ...info }
  } catch (err) {
    logger.error(`p2p bootstrapInfo failed: ${err.message}`)
    return { ok: false, error: err.message }
  }
})

// ---------------------------------------------------------------------------
// IPC：设置页
// ---------------------------------------------------------------------------

/**
 * 读取设置。
 * 返回四份信息：
 *  - saved：设置文件里保存的值（设置页表单回填用）
 *  - effective：本次运行**实际生效**的值（可能被外部环境变量覆盖）
 *  - source：每项的来源：external / settings / config / default
 *  - overridden：哪些项被外部环境变量覆盖了（设置页要提示用户）
 */
ipcMain.handle('settings:get', () => {
    try {
        const saved = settingsStore.readSettings(app)
        const { effective, source } = SETTINGS_RESOLUTION
        const overridden = []
        for (const name of Object.keys(settingsStore.FIELDS)) {
            if (source[name] === 'external') overridden.push(name)
        }
        return {
            ok: true,
            saved,
            effective,
            source,
            overridden,
            file: settingsStore.settingsPath(app),
        }
    } catch (err) {
        logger.error(`settings:get failed: ${err.message}`)
        return { ok: false, error: err.message }
    }
})

/** 保存设置（保存后重启生效） */
ipcMain.handle('settings:save', (event, payload) => {
    const patch = (payload && payload.settings) || {}
    const errors = settingsStore.validateSettings(patch)
    // 校验错误是结构化的（错误码 + 参数），由渲染层按当前语言翻译
    if (errors.length) return { ok: false, errors }
    const res = settingsStore.writeSettings(app, patch)
    if (!res.ok) {
        logger.error(`settings:save failed: ${res.error}`)
        return { ok: false, error: res.error }
    }
    logger.info(`settings saved ${JSON.stringify(res.settings)} file=${res.file} (restart required)`)
    return { ok: true, settings: res.settings, file: res.file, restartRequired: true }
})

/** 重启应用（设置保存后用它一键生效） */
ipcMain.handle('app:relaunch', () => {
    logger.info('relaunch requested from renderer')
    app.relaunch()
    app.exit(0)
    return { ok: true }
})

/** 主题文件（放在 userData 下）：记录用户上次选的**偏好值**，
 *  只用于给无边框窗口的底色定初值；真正的来源是渲染层的 localStorage。
 *
 *  存的是偏好值（light / dark / system）而不是解析值：存解析值的话，
 *  「跟随系统」这一档下次启动就被写死成当时解析出来的颜色了。 */
const THEME_FILE = 'hecate.theme'

/** 合法的偏好值 */
const THEME_PREFS = new Set(['light', 'dark', 'system'])

/** 两套主题的窗口底色（与 styles.css 的 --bg 保持一致） */
const WINDOW_BG = { dark: '#0e0f13', light: '#fbfbfa' }

/** 读上次选的偏好值（读不到 / 值非法返回 null） */
function readThemeFile() {
  try {
    const v = fs.readFileSync(path.join(app.getPath('userData'), THEME_FILE), 'utf8').trim()
    return THEME_PREFS.has(v) ? v : null
  } catch (e) {
    return null
  }
}

/** 写上次选的偏好值（存不了也不影响窗口底色） */
function writeThemeFile(pref) {
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), THEME_FILE), pref)
  } catch (e) {
    // 忽略
  }
}

/** 偏好值 → 窗口底色用的解析值（'system' 看系统主题） */
function resolveThemeForWindow(pref) {
  if (pref === 'dark') return 'dark'
  if (pref === 'system') return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  return 'light'
}

ipcMain.handle('app:setBackground', (event, payload) => {
  const pref = payload && payload.pref
  const resolved = payload && payload.resolved
  if (!THEME_PREFS.has(pref)) return false
  const theme = resolved === 'dark' ? 'dark' : 'light'
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed()) return false
  win.setBackgroundColor(WINDOW_BG[theme])
  writeThemeFile(pref)
  return true
})

/** 写剪贴板（复制房间链接用） */
ipcMain.handle('app:clipboardWrite', (event, payload) => {
    try {
        const text = String((payload && payload.text) || '')
        clipboard.writeText(text)
        return { ok: true }
    } catch (err) {
        logger.error(`clipboardWrite failed: ${err.message}`)
        return { ok: false, error: err.message }
    }
})

/**
 * 应用版本信息（About 页面用）。
 *
 * 版本号取 app.getVersion()：打包后它读的就是 package.json 里的 version，
 * 所以「关于」页面显示的版本永远等于安装包版本，不依赖界面里手写的常量。
 */
ipcMain.handle('app:version', () => {
  return {
    ok: true,
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  }
})

// ---------------------------------------------------------------------------
// IPC：窗口控制（无边框窗口，自绘最小化 / 最大化 / 关闭 + 自绘缩放边）
// ---------------------------------------------------------------------------

/** 缩放拖动中的状态：{ winId, edge, start, cursor } */
let resizeState = null

ipcMain.handle('win:minimize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false }
    win.minimize()
    return { ok: true }
})

ipcMain.handle('win:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false }
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return { ok: true, isMaximized: win.isMaximized() }
})

ipcMain.handle('win:close', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: false }
    win.close()
    return { ok: true }
})

ipcMain.handle('win:state', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return { ok: true, isMaximized: false }
    return { ok: true, isMaximized: win.isMaximized() }
})

/**
 * 开始缩放：记下窗口初始位置与光标位置。
 * 之后每次 mousemove 用「光标位移」去改窗口 bounds。
 */
ipcMain.handle('win:resize-start', (event, payload) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isMaximized()) return { ok: false }
    const edge = String((payload && payload.edge) || '')
    if (!edge) return { ok: false }
    resizeState = {
        winId: win.id,
        edge,
        start: win.getBounds(),
        cursor: { x: Number(payload.x) || 0, y: Number(payload.y) || 0 },
    }
    return { ok: true }
})

ipcMain.handle('win:resize-move', (event, payload) => {
    if (!resizeState) return { ok: false }
    const win = BrowserWindow.fromId(resizeState.winId)
    if (!win || win.isDestroyed()) return { ok: false }
    const cx = Number(payload && payload.x)
    const cy = Number(payload && payload.y)
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return { ok: false }

    const dx = cx - resizeState.cursor.x
    const dy = cy - resizeState.cursor.y
    const b = resizeState.start
    const minW = win.getMinimumSize()[0] || 960
    const minH = win.getMinimumSize()[1] || 600

    let x = b.x
    let y = b.y
    let width = b.width
    let height = b.height

    if (resizeState.edge.includes('e')) width = Math.max(minW, b.width + dx)
    if (resizeState.edge.includes('s')) height = Math.max(minH, b.height + dy)
    if (resizeState.edge.includes('w')) {
        width = Math.max(minW, b.width - dx)
        x = b.x + (b.width - width)
    }
    if (resizeState.edge.includes('n')) {
        height = Math.max(minH, b.height - dy)
        y = b.y + (b.height - height)
    }

    win.setBounds({ x, y, width, height })
    return { ok: true }
})

ipcMain.handle('win:resize-end', () => {
    resizeState = null
    return { ok: true }
})

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function resolveRendererEntry() {
  const devServerUrl = process.env.VITE_DEV_SERVER_URL
  if (devServerUrl) {
    return { type: 'url', value: devServerUrl }
  }
  return { type: 'file', value: path.join(__dirname, '..', '..', 'dist', 'index.html') }
}

function resolvePreloadPath() {
  // __dirname = <app>/src/main
  return path.join(__dirname, '..', 'preload', 'preload.js')
}

/**
 * 应用图标。
 * 打包后 exe 自带图标（electron-builder 用 build/icon.ico）；
 * 这里只在开发态（源码目录跑 electron .）显式指定窗口图标。
 */
function resolveWindowIcon() {
    const icon = path.join(__dirname, '..', '..', 'build', 'icon.png')
    try {
        if (fs.existsSync(icon)) return icon
    } catch (err) {
        /* 读不到就用默认图标 */
    }
    return undefined
}

async function createWindow() {
  const isDev = !app.isPackaged

  const win = new BrowserWindow({
    width: 1200,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    // 无边框窗口：去掉系统标题栏与窗口边框，界面自己画标题栏
    //（顶栏右侧是最小化 / 最大化 / 关闭）。
    // 代价是 Windows 不再提供原生缩放边框，所以渲染层画了 8 条自绘缩放边
    //（见 App.vue 的 .rz-* 与主进程的 win:resize-* IPC）。
    frame: false,
    // Windows 11 会给无边框窗口画圆角与阴影，这里关掉，做到真正贴边无框
    roundedCorners: false,
    // 窗口底色：先用「上次选的偏好」定初值（渲染层每次切换都会写这个文件），
    // 读不到就按浅色兜底——渲染层的默认也是浅色，这样开窗的第一帧和界面是一致的，
    // 不会出现「深色底窗口里先闪一帧浅色界面」；渲染层起来后还会再覆盖一次。
    backgroundColor: WINDOW_BG[resolveThemeForWindow(readThemeFile())],
    icon: resolveWindowIcon(),
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // 保持与 Electron 13 原型一致的非沙箱 preload，才能读到 process.argv
      sandbox: false,
      preload: resolvePreloadPath(),
      additionalArguments: [
        `--hecate-ws-host=${WS_ADVERTISE_HOST}`,
        `--hecate-ws-port=${WS_PORT}`,
        `--hecate-p2p=${P2P_ENABLED ? '1' : '0'}`,
        // 自动化钩子：脚本化跑端到端验证时用（见 README「自动化验证」）
        `--hecate-room-id=${process.env.HECATE_ROOM_ID || ''}`,
        `--hecate-join-room-id=${process.env.HECATE_JOIN_ROOM_ID || ''}`,
        `--hecate-auto-broadcast=${process.env.HECATE_AUTO_BROADCAST === '1' ? '1' : '0'}`,
      ],
    },
  })

  win.once('ready-to-show', () => {
    win.show()
  })

  // 最大化 / 还原状态变化时通知渲染层（按钮图标要跟着换）
  const pushWindowState = () => {
    if (win.isDestroyed()) return
    win.webContents.send('WINDOW_STATE', { isMaximized: win.isMaximized() })
  }
  win.on('maximize', pushWindowState)
  win.on('unmaximize', pushWindowState)
  win.on('enter-full-screen', pushWindowState)
  win.on('leave-full-screen', pushWindowState)

  // 渲染层 console 转发到主进程日志，便于无 DevTools 时排查
  win.webContents.on('console-message', (...args) => {
    const first = args[0]
    const info =
      first && typeof first === 'object' && 'message' in first
        ? first
        : { message: args[2], lineNumber: args[3], sourceId: args[4] }
    logger.info(`[renderer] ${info.message} (${info.sourceId || '?'}:${info.lineNumber || 0})`)
  })

  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error(`render process gone: ${details.reason}`)
  })

  // 窗口关闭时，把它从所有 P2P 房间的订阅者里摘掉
  win.webContents.on('destroyed', () => {
    hub.removeSubscriber(win.webContents)
  })

  addShortKeys('Control+F1', () => {
    if (isDev) win.webContents.openDevTools()
  })

  win.removeMenu()

  const entry = resolveRendererEntry()
  if (entry.type === 'url') {
    await win.loadURL(entry.value)
  } else {
    await win.loadFile(entry.value)
  }

  if (isDev) {
    win.webContents.openDevTools()
  }

  return win
}

app.whenReady().then(async () => {
  // 自定义协议处理器必须在 ready 之后注册（protocol.handle 在 ready 前注册会抛错）
  mediaSource.installMediaProtocol()

  await createWindow()

  // 启动即建 DHT：加入房间之前界面就能显示真实的引导状态，
  // 不会再出现「配置了公网节点却显示成连不上」的情况。
  // 不阻塞窗口启动，失败也不会影响后续加入房间（hub.start 内部会重置重试）。
  if (P2P_ENABLED) hub.start().catch(() => {})

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  hub.destroy().catch(() => {})
})

app.on('window-all-closed', () => {
  app.quit()
})

// 诊断用：设置 HECATE_AUTO_QUIT_MS=<毫秒> 后自动退出，便于脚本化冒烟
if (process.env.HECATE_AUTO_QUIT_MS) {
  const delay = Number.parseInt(process.env.HECATE_AUTO_QUIT_MS, 10)
  if (delay > 0) {
    setTimeout(() => {
      logger.info(`auto quit after ${delay} ms`)
      app.quit()
    }, delay)
  }
}
