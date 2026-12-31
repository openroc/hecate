'use strict'
//
// P2P 直播中枢：把渲染层送来的媒体分片，直接写到 hyperswarm 的 peer 连接上，
// 并把从远端 peer 收到的分片转回渲染层（渲染层仍用 MSE 解码）。
//
// 数据流：
//   主播端：renderer --IPC--> hub.publish() --P2P帧--> swarm conn --> 远端
//   观众端：远端 --P2P帧--> swarm conn --> hub --IPC--> renderer --> MSE
//
// 迟到加入的处理和 WS 版一致：连上来的那一刻，主播端单独给它补发
// 「初始化段 + 从最近关键帧 Cluster 开始的连续字节」。
//
// 重要：同一进程里的多个房间共享同一个 HyperDHT 实例。
// 每个 P2PRoom 都自建 DHT 的话，第二个房间会去绑同一个 UDP 端口，
// 直接 EADDRINUSE（hyperswarm 的 topic 房间是逻辑隔离的，DHT 才是网络层资源）。
//

const HyperDHT = require('hyperdht')
const dns = require('dns').promises
const net = require('net')

const { P2PRoom, publicBootstrapNodes } = require('./p2p')
// 主播侧的「迟到观众补发」要用容器无关的分帧器：
// WebM（摄像头链路）和 MP4（本地轮播链路）的初始化段/尾段格式完全不同，
// 写死 WebMFramer 的话，MP4 流永远解析不出 init 段 -> 迟到观众在 P2P 上
// 拿不到 bootstrap（表现为「连上了但一直没有任何画面」）。
const { ContainerFramer } = require('./container-framer')

const noop = () => {}

/** 去掉 `ip@hostname` 里的 @hostname 部分，只留 IP（或原样的主机名） */
function stripAt(host) {
  const s = String(host || '')
  const at = s.indexOf('@')
  return at >= 0 ? s.slice(0, at) : s
}

/**
 * 主机名 -> IP。
 * 已经是 IP 就原样返回；解析失败时回退到原字符串（不返回空、不抛错）。
 */
async function resolveIp(host) {
  const s = stripAt(host)
  if (!s) return ''
  if (net.isIP(s)) return s
  try {
    const res = await dns.lookup(s)
    return res && res.address ? res.address : s
  } catch {
    return s
  }
}

/** roomId -> { room:P2PRoom, framer:ContainerFramer, subscribers:Set<webContents> } */
class P2PHub {
  /**
   * @param {object} [opts]
   * @param {Array<{host:string,port:number}>} [opts.bootstrap] DHT 引导节点
   * @param {number} [opts.dhtPort] 本机 DHT UDP 端口（0 = 自动）
   * @param {boolean} [opts.firewalled] 是否声明自己被防火墙挡住（默认 false，局域网直连）
   * @param {boolean} [opts.ephemeral] 默认 false：持久节点地址稳定
   * @param {string} [opts.host] 绑定的网卡地址
   * @param {(roomId:string, buf:Buffer)=>void} [opts.forward] 额外转发（例如旧的 WS 回退链路）
   * @param {object} [opts.logger]
   */
  constructor(opts = {}) {
    this.bootstrap = opts.bootstrap || []
    this.dhtPort = opts.dhtPort || 0
    this.firewalled = opts.firewalled === undefined ? false : !!opts.firewalled
    this.ephemeral = opts.ephemeral === undefined ? false : !!opts.ephemeral
    this.host = opts.host || ''
    this.forward = opts.forward || noop
    this.logger = opts.logger || { info: noop, warn: noop, debug: noop, error: noop }
    this.rooms = new Map()
    this.dht = null
    this._dhtPromise = null
    // DHT 状态机：idle（未启动）→ starting（引导中）→ live（已连上）/ failed（失败）。
    // 界面靠它区分「还没启动」和「引导不上」，避免把前者误读成故障。
    // 状态是**算出来的**（见 _dhtState），这里只存判据所需的原始量。
    this.dhtError = null
    this.dhtStartedAt = 0
    this.bootstrapTimeoutMs = Number(opts.bootstrapTimeoutMs) || 20000
  }

  /** 全进程共享的 DHT（懒创建，但可以在启动时提前建） */
  async _ensureDht() {
    if (!this._dhtPromise) {
      this._dhtPromise = (async () => {
        const dhtOpts = {
          // 局域网直连：必须声明自己不是 firewalled，
          // 否则对端会走 hole punch 分支，而自建拓扑里没有 relay。
          firewalled: this.firewalled,
          ephemeral: this.ephemeral
        }
        if (this.bootstrap.length) dhtOpts.bootstrap = this.bootstrap
        if (this.dhtPort) dhtOpts.port = this.dhtPort
        if (this.host) dhtOpts.host = this.host
        this.dhtStartedAt = Date.now()
        const dht = new HyperDHT(dhtOpts)
        // 注意：hyperdht 的 'ready' 事件 / dht.bootstrapped **不等于**「连上了引导节点」。
        // 实测（dht-rpc/index.js:404-414）：引导查询**结束**后它就把 bootstrapped 置 true
        // 并发 'ready'，哪怕一个节点都没联系上（引导节点不可达时路由表仍是空的）。
        // 真正可信的判据是「路由表里有没有节点」，见 _dhtKnownNodes()。
        dht.on('ready', () => {
            this.logger.info(
                `p2p dht bootstrap attempt finished (known nodes=${this._dhtKnownNodes(dht).length})`
            )
        })
        dht.on('nat-update', (host, port) =>
          this.logger.info(`p2p nat-update host=${host} port=${port}`)
        )
        this.dht = dht
        this.dhtError = null
        // bootstrap 为空时不传该参数 -> hyperdht 用内置的公网引导节点
        const label = this.bootstrap.length
          ? this.bootstrap.map((b) => `${b.host}:${b.port}`).join(',')
          : 'public(hyperdht built-in: node1/2/3.hyperdht.org:49737)'
        this.logger.info(
          `p2p dht ready bootstrap=${label} port=${this.dhtPort || 'auto'} firewalled=${this.firewalled}`
        )
        return dht
      })()
    }
    return this._dhtPromise
  }

  /**
   * 启动 DHT（不阻塞窗口启动）。
   *
   * 之前 DHT 是「加入房间时才懒创建」的：入房前界面拿不到 live 状态，
   * 只能显示「未启动」，配着警告色很容易被读成「连不上引导节点」。
   * 现在启动即建，界面立刻能反映真实状态。
   */
  async start() {
    if (this.dht || this._dhtPromise) return
    this.dhtError = null
    try {
      await this._ensureDht()
    } catch (err) {
      // 失败不能污染后续加房：清掉 promise，加入房间时还能再试一次
      this._dhtPromise = null
      this.dhtError = err && err.message ? err.message : String(err)
      this.logger.error(`p2p dht start failed: ${this.dhtError}`)
    }
  }

  /** 取（必要时创建）一个房间并开始加入 topic */
  async _room(roomId) {
    let entry = this.rooms.get(roomId)
    if (entry) {
      // 可能正在创建中，等它建好
      if (entry.ready) await entry.ready
      return entry
    }

    // 先把占位 entry 放进 map，避免并发调用各建一个房间
    entry = { room: null, framer: new ContainerFramer(), subscribers: new Set(), ready: null }
    this.rooms.set(roomId, entry)
    entry.ready = this._createRoom(roomId, entry)
    await entry.ready
    return entry
  }

  /** 真正创建房间（内部调用） */
  async _createRoom(roomId, entry) {
    const dht = await this._ensureDht()
    const room = new P2PRoom(roomId, {
      dht,
      role: 'peer',
      // 诊断插桩的日志要走同一个 logger（默认关闭，HECATE_P2P_DIAG=1 打开）
      logger: this.logger,
      // 主播侧提供「init 段 + 关键帧尾巴」：中继没有这个能力，
      // 会把 wantInit 请求往上游转，直到传到主播。
      //
      // 尾段的取法按容器走（joinTail）：WebM 是「最近的 Cluster」，
      // MP4 是「从最近的关键帧 fragment 开始」（fragment 第一个 sample
      // 必须是同步 sample，否则观众会花屏）。
      getBootstrap: () => {
        const init = entry.framer.initSegment
        const tail = entry.framer.joinTail()
        if (!init && !tail) return null
        const parts = []
        if (init) parts.push(init)
        if (tail) parts.push(tail)
        return { bytes: Buffer.concat(parts), watermark: room.outSeq }
      }
    })
    entry.room = room

    room.on('ready', () => {
      this.logger.info(`p2p room ready id=${roomId} topic=${room.topic.toString('hex').slice(0, 16)}`)
    })

    room.on('peer', ({ conn, peerInfo }) => {
      const id = peerInfo && peerInfo.id ? peerInfo.id.toString('hex').slice(0, 16) : '?'
      this.logger.info(`p2p peer connected room=${roomId} peer=${id}`)

      // 迟到加入：主播端单独给它补发「初始化段 + 从最近关键帧 Cluster 开始的连续字节」。
      // 注意：framer 里没有 init 说明本机还没开播过，不需要补发。
      if (room.role === 'pub') {
        const boot = room.getBootstrap ? room.getBootstrap() : null
        if (boot && boot.bytes && boot.bytes.byteLength > 0) {
          room.sendBootstrap(conn, boot.bytes, boot.watermark)
          this.logger.info(
            `p2p sent bootstrap room=${roomId} peer=${id} (${boot.bytes.byteLength} B, upto seq=${boot.watermark})`
          )
        }
      }
    })

    room.on('peer-closed', (peerInfo) => {
      const id = peerInfo && peerInfo.id ? peerInfo.id.toString('hex').slice(0, 16) : '?'
      this.logger.info(`p2p peer closed room=${roomId} peer=${id}`)
    })

    room.on('conn-error', (err) => {
      this.logger.warn(`p2p conn error room=${roomId}: ${err.message}`)
    })

    // 远端来的媒体分片 -> 转发给本房间的订阅者（渲染层）。
    // 只有「连续」的包才会走到这里（room 内部维护 selfSeq 连续性），
    // 所以渲染层拿到的字节顺序始终是连续的。
    room.on('media', (m) => {
      const buf = Buffer.isBuffer(m.payload) ? m.payload : Buffer.from(m.payload)
      for (const wc of entry.subscribers) {
        try {
          // bootstrap（init 段 + 关键帧尾巴）意味着流被重置，
          // 渲染层要先重建 MediaSource，否则会把两段流拼在一起解不出来。
          if (m.bootstrap) {
            try { wc.send('P2P_RESET', { roomId }) } catch { /* ignore */ }
          }
          wc.send('P2P_MEDIA', { roomId, data: buf })
        } catch (err) {
          this.logger.warn(`p2p forward failed room=${roomId}: ${err.message}`)
        }
      }
    })

    // 远端来的弹幕 -> 转发给本房间的订阅者（渲染层）。
    //
    // 只送**这个节点真正呈现过**的那条（room 内部做了去重）：
    // 弹幕沿树向上冒到根再向下扇出，同一条消息会经过每个节点多次，
    // room 的 delivered 表保证一条消息在同一个节点只呈现一次。
    room.on('chat', (m) => {
      const payload = {
        roomId,
        id: m.key,
        nickname: m.nickname,
        text: m.text,
        sentAt: m.sentAt,
        originId: m.originId.toString('hex'),
      }
      for (const wc of entry.subscribers) {
        try {
          wc.send('P2P_CHAT', payload)
        } catch (err) {
          this.logger.warn(`p2p chat forward failed room=${roomId}: ${err.message}`)
        }
      }
    })

    try {
      await room.start()
    } catch (err) {
      this.logger.error(`p2p room start failed room=${roomId}: ${err.message}`)
      throw err
    }

    return entry
  }

  /**
   * 主播 / 观众发一条弹幕。
   *
   * 弹幕**不走** WS 回退链路：服务器那条通道的观众->服务器方向是死路
   * （index.js 的 `if (!isBinary) return` 直接把文本帧丢了），
   * 所以本轮只实现 P2P 链路，界面会明示「WS 模式不支持弹幕」。
   *
   * @returns {{ok:boolean, error?:string, key?:string}}
   */
  async chat(roomId, nickname, text) {
    const entry = await this._room(roomId)
    const res = entry.room.publishChat(nickname, text)
    if (!res.ok) {
      this.logger.warn(`p2p chat rejected room=${roomId}: ${res.error}`)
      return res
    }
    this.logger.debug(`p2p chat room=${roomId} key=${res.key} -> forwarded`)
    return res
  }

  /** 渲染层加入房间（既可以看，也可以开） */
  async join(roomId, webContents) {
    const entry = await this._room(roomId)
    if (webContents) entry.subscribers.add(webContents)
    return { ok: true, diagnostics: entry.room.diagnostics() }
  }

  /** 渲染层离开房间 */
  leave(roomId, webContents) {
    const entry = this.rooms.get(roomId)
    if (!entry) return { ok: true }
    if (webContents) entry.subscribers.delete(webContents)
    if (entry.subscribers.size === 0) {
      if (entry.room) entry.room.stop().catch(() => {})
      this.rooms.delete(roomId)
      this.logger.info(`p2p room closed id=${roomId}`)
    }
    return { ok: true }
  }

  /** 窗口关闭时清理它的全部订阅 */
  removeSubscriber(webContents) {
    if (!webContents) return
    for (const [roomId, entry] of this.rooms) {
      if (entry.subscribers.delete(webContents) && entry.subscribers.size === 0) {
        if (entry.room) entry.room.stop().catch(() => {})
        this.rooms.delete(roomId)
        this.logger.info(`p2p room closed id=${roomId} (window gone)`)
      }
    }
  }

  /**
   * 主播端：把一个媒体分片广播给所有已连上的 peer。
   * 包序号在 room 里分配（房间级全局递增），转发链上原样保留。
   * @returns {{seq:number, sent:number}}
   */
  async publish(roomId, data) {
    const entry = await this._room(roomId)
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    // framer 与广播必须同步：framer 里记的是「已经广播出去」的字节，
    // 这样迟到者拿到的 tail 才不会和新分片重叠。
    entry.framer.push(buf)
    const res = entry.room.publishMedia(buf)
    // WS 回退链路：publish 走的一定是「直播中的连续包」，补发包/兜底包不会到这里
    this.forward(roomId, buf)
    this.logger.debug(
      `p2p publish room=${roomId} ${buf.byteLength} B seq=${res.seq} -> ${res.sent} peer(s)`
    )
    return res
  }

  /**
   * 当前使用的 bootstrap 信息（给 UI 显示）。
   *
   * 两种模式：
   *  - custom：设置了 HECATE_DHT_BOOTSTRAP，用的是自建引导节点；
   *  - public：没设置，用的是 hyperdht 内置的公网引导节点。
   *
   * live 部分是**运行态**（DHT 已在启动时建好，加入房间也不会重建）：
   * 没有 DHT 时 live = null。
   *
   * state 是给界面用的**明确状态**，四取一：
   *  - idle：还没启动 DHT（例如 P2P 被关闭）；
   *  - starting：DHT 已建、正在引导；
   *  - live：已连上引导节点；
   *  - failed：启动失败，或超过 bootstrapTimeoutMs 仍没引导上。
   *
   * 注意区分两类节点：
   *  - configured：本机配置要用的引导节点（公网 3 个 / 自建 N 个）；
   *  - live.connected：DHT 路由表里实际连上的节点（不一定是引导节点）。
   */
  async bootstrapInfo() {
    const custom = this.bootstrap.length > 0
    const raw = custom
      ? this.bootstrap.map((b) => ({ host: b.host, hostname: '', port: b.port }))
      : publicBootstrapNodes()

    const configured = await Promise.all(
      raw.map(async (n) => ({
        ip: await resolveIp(n.host),
        host: stripAt(n.host),
        hostname: n.hostname || '',
        port: n.port,
      }))
    )

    let live = null
    const dht = this.dht
    if (dht) {
      let connected
      try {
        connected = typeof dht.toArray === 'function' ? dht.toArray() : []
      } catch {
        connected = []
      }
      const known = this._dhtKnownNodes(dht)
      live = {
        bootstrapped: !!dht.bootstrapped,
        // known：路由表里已知的节点数。> 0 才代表「真的连上了引导节点」。
        // bootstrapped 只是「首次引导查询结束」，不能当连接成功的判据。
        known: known.length,
        firewalled: !!dht.firewalled,
        local: this._localAddress(dht),
        connected: connected.slice(0, 8).map((n) => ({
          ip: stripAt(n.host),
          port: n.port,
        })),
      }
    }

    const state = this._dhtState(live)
    return {
      mode: custom ? 'custom' : 'public',
      configured,
      live,
      state,
      // error：硬错误（建 DHT 失败）；timeout：只是引导超时，没有异常对象
      error: this.dhtError || null,
      timeout: state === 'failed' && !this.dhtError,
      timeoutMs: this.bootstrapTimeoutMs,
    }
  }

  /**
   * 把运行态收敛成一个明确状态：idle / starting / live / failed
   *
   * 判据（实测过，别再用 dht.bootstrapped）：
   *  - 硬错误（建 DHT 抛异常）-> failed
   *  - DHT 都没建 -> idle
   *  - 路由表里有节点 -> live（真的连上引导节点了）
   *  - 建了但路由表一直空 -> starting；超过 bootstrapTimeoutMs -> failed
   */
  _dhtState(live) {
    if (this.dhtError) return 'failed'
    if (!live) return 'idle'
    if (live.known > 0) return 'live'
    // DHT 已建但还没引导上：超过超时窗口就判定为失败（而不是一直「引导中」）
    if (this.dhtStartedAt && Date.now() - this.dhtStartedAt > this.bootstrapTimeoutMs) {
      return 'failed'
    }
    return 'starting'
  }

  /**
   * DHT 路由表里已知的节点（= 能证明「已经连上引导节点」的依据）。
   *
   * dht.table 是 kademlia-routing-table，toArray() 返回已知节点。
   * 引导节点不可达时这张表是空的 —— 这正是我们要的判据。
   */
  _dhtKnownNodes(dht) {
    try {
      if (dht && dht.table && typeof dht.table.toArray === 'function') {
        const list = dht.table.toArray()
        return Array.isArray(list) ? list : []
      }
    } catch {
      /* ignore */
    }
    return []
  }

  /** 本机 DHT 对外地址：优先 NAT 探测结果，退回 socket 的远端地址 */
  _localAddress(dht) {
    try {
      if (dht.host && dht.port && dht.host !== '0.0.0.0') {
        return { ip: dht.host, port: dht.port }
      }
      const ra = typeof dht.remoteAddress === 'function' ? dht.remoteAddress() : null
      if (ra && ra.address) return { ip: ra.address, port: ra.port }
    } catch {
      /* ignore */
    }
    if (dht.port) return { ip: '', port: dht.port }
    return null
  }

  /** 房间诊断信息 */
  diagnostics(roomId) {
    const entry = this.rooms.get(roomId)
    if (!entry || !entry.room) return null
    // clusters/keyframes 是「分段统计」：WebM 的分段单位是 Cluster，
    // MP4 的分段单位是 fragment（moof+mdat），口径一致但容器不同。
    const st = entry.framer.stats ? entry.framer.stats() : { kind: '', segments: 0, keyframes: 0 }
    return {
      ...entry.room.diagnostics(),
      subscribers: entry.subscribers.size,
      initBytes: entry.framer.initSegment ? entry.framer.initSegment.byteLength : 0,
      container: st.kind || '',
      clusters: st.segments,
      keyframes: st.keyframes
    }
  }

  /**
   * 房间里的 peer 列表 + 每个 peer 的累计收发字节（界面上的 peer 面板用）。
   *
   * 字节口径：**线缆字节**（含帧头），与 p2p.js 里 peer.bytesIn/bytesOut 一致。
   * 速率由渲染层按累计值做差分得到（这里只给累计值，避免两边各算一套口径）。
   *
   * 没加入房间时返回 null（不是空列表：空列表会被误读成「房间在，但没有 peer」）。
   */
  peerStats(roomId) {
    const entry = this.rooms.get(roomId)
    if (!entry || !entry.room) return null
    const diag = entry.room.diagnostics()
    const peers = (diag.peerStates || []).map((p) => ({
      id: p.id || p.pk || '?',
      role: p.role || '',
      hop: p.hop,
      rtt: p.rtt || 0,
      stateSeen: !!p.stateSeen,
      lastSeen: p.lastSeen || 0,
      bytesIn: p.bytesIn || 0,
      bytesOut: p.bytesOut || 0,
    }))
    return { transport: 'p2p', role: diag.role || '', peers }
  }

  /** 关闭所有房间与共享 DHT */
  async destroy() {
    for (const [, entry] of this.rooms) {
      try {
        await entry.room.stop()
      } catch (err) {
        this.logger.warn(`p2p stop failed: ${err.message}`)
      }
    }
    this.rooms.clear()
    if (this.dht) {
      try {
        await this.dht.destroy()
      } catch (err) {
        this.logger.warn(`p2p dht destroy failed: ${err.message}`)
      }
      this.dht = null
      this._dhtPromise = null
    }
    this.dhtError = null
    this.dhtStartedAt = 0
  }
}

module.exports = { P2PHub }
