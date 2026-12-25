'use strict'
//
// P2P 直播层：hyperswarm + hyperdht，支持「包序号 + 观众互转」的树形转发。
//
// ── 房间与鉴权 ──────────────────────────────────────────────
// 房间码形如 `名称#密钥`；密钥也可以由 HECATE_ROOM_SECRET 提供。
// topic = sha256(secret + '\0' + 名称)，没有密钥时退回 sha256(名称)（兼容旧行为，
// 但公网 DHT 上任何知道房间号的人都能进来，日志里会打警告）。
//
// ── 帧格式 ────────────────────────────────────────────────
// 统一帧头 14 字节：type(1) | flags(1) | seq(u64BE) | len(u32BE) | payload
//   0x01 FRAME_MEDIA  seq = 包序号（房间级全局递增，主播分配，转发时原样保留）
//                     flags bit0 = FILL（补发包，不推进本节点连续性）
//                     flags bit1 = BOOTSTRAP（init 段 + 关键帧尾巴的兜底包）
//   0x02 FRAME_REQ    seq = 想要的起始序号，payload = count(u32BE) | wantInit(u8)
//   0x03 FRAME_STATE  seq = 我已连续收到的最大序号，
//                     payload = peerId(8) | parentId(8) | role(1) | hop(2, u16BE)
//   0x04 FRAME_PING   seq = 我已连续收到的最大序号（**包序号在这里同步**），
//                     payload = nonce(8) | peerId(8) | parentId(8) | hop(2) | role(1) | seqKind(1)
//   0x05 FRAME_PONG   同 PING 的载荷（nonce 原样回带），是对 PING 的应答
//
// ── keep alive（保活 + 应答 + 状态同步）─────────────────────
// 每条连接周期性互发 PING，对端立刻回 PONG；一次往返同时完成三件事：
//   1. **保活**：确认连接还活着（顺便量 RTT）；
//   2. **同步包序号**：帧头 seq 就是「我已连续收到的最大包序号」，
//      所以即使直播处于空闲期（没有新分片、STATE 不会广播），
//      对端的包序号也保持新鲜（用于判断「谁比我新 / 谁还缺这个包」）；
//   3. **同步拓扑状态**：hop / role / parentId 随保活一起刷新，
//      上游选举不必等下一次 STATE。
// 「旧版本 peer 不回 PING」是允许的：只有**回应过 PING**（说明它支持这套协议）
// 的连接才会被超时回收，旧 peer 交给传输层处理，不会被误杀。
//
// 包序号是**房间级全局有序**的：只有主播分配序号，转发链上原样传递，
// 所以任意两个 peer 都能比较序号、判断连续性、判断是否过期。
//
// ── 树形转发 ──────────────────────────────────────────────
// 每个 peer 只有一个上游（parent），可以有多个下游（child）。
// 上游按「到主播的跳数（hop）」选举：hop 沿上游方向严格递减，
// 因此不可能成环，树根必然是主播（唯一数据源）。
// 数据只从上游流向下游；序号是房间级全局递增的，用于连续性与过期判断。
//
// ── 为什么每个连接要独立的解析器 ──────────────────────────
// hyperswarm 的 connection 是字节流，一次 data 事件可能合并多帧、
// 也可能把一帧劈开。多个 peer 同时推数据时，如果共用一个解析器，
// 不同连接的字节会被交错拼接、解析出垃圾。所以每条连接一个 FrameParser。
//

const crypto = require('crypto')
const { EventEmitter } = require('events')

const Hyperswarm = require('hyperswarm')
const HyperDHT = require('hyperdht')

const { diagEnabled, installDhtDiagnostics, installSwarmDiagnostics, RoomDiag, fmtAddr } = require('./p2p-diag')

/** 帧类型 */
const FRAME_MEDIA = 0x01
const FRAME_REQ = 0x02
const FRAME_STATE = 0x03
/** 保活请求：我还活着，并顺带把我的包序号 / 拓扑状态同步给对方 */
const FRAME_PING = 0x04
/** 保活应答：对 PING 的即时回应（nonce 原样回带） */
const FRAME_PONG = 0x05
/**
 * 候选人交换帧：把我「已经建立媒体关系」的 peer（上游 + 下游）告诉对端，
 * 让对端多一批可以拨号的候选人储备（阶段二）。
 *
 * 载荷：count(1) + count × [publicKey(32) | appPeerId(8) | hop(2) | role(1) | relation(1)]
 *
 * 为什么载荷里只需要 publicKey（32 字节）就能让对方连上我给的人：
 * hyperdht 的服务端把 `hash(自己的 publicKey)` 注册成 DHT 目标，
 * 所以 `dht.connect(publicKey)` 能在 DHT 里找到对方，**不需要 relay 地址**。
 * （这条已用同机 DHT 实验实证：干净场景下 `joinPeer` 直接连上对方。）
 */
const FRAME_CANDIDATES = 0x06

/** 帧头长度：type(1) + flags(1) + seq(8) + len(4) */
const FRAME_HEADER = 14

/** FRAME_MEDIA 的 flags */
const FLAG_FILL = 0x01 // 补发包：进缓存、往下游转发，但不推进本节点的连续性
const FLAG_BOOTSTRAP = 0x02 // init 段 + 关键帧尾巴（迟到加入 / 缺口补不回来时的兜底）

/** 每个房间最多保持的 peer 连接数 */
const MAX_PEERS = 7
/** 媒体关系（上游 + 下游）少于这个数就继续在 DHT 里找 peer */
const MIN_MEDIA_RELATIONS = 4
/** 补发缓存：最多保留多少个包 */
const CACHE_MAX_PACKETS = 200
/** 补发缓存：最多保留多久 */
const CACHE_MAX_AGE_MS = 5000
/** 缺包请求的合并等待时间（避免抖动时发一堆 REQ） */
const REQ_DEBOUNCE_MS = 300
/** 缺口多久补不上就放弃并向主播要 bootstrap */
const GAP_TIMEOUT_MS = 4000
/** 保活间隔：每条连接多久互发一次 PING */
const KEEPALIVE_INTERVAL_MS = 3000
/** 保活超时：回应过保活的对端，超过这么久没动静就断开回收 */
const PEER_TIMEOUT_MS = 15000
/** 保活载荷长度：nonce(8) | peerId(8) | parentId(8) | hop(2) | role(1) | seqKind(1) */
const KEEPALIVE_PAYLOAD_LEN = 28

/** 单个候选条目长度：publicKey(32) | appPeerId(8) | hop(2) | role(1) | relation(1) */
const CANDIDATE_ENTRY_LEN = 44
/** 一帧最多带几个候选（一条连接的媒体关系上限就是 MAX_PEERS，实际用不满） */
const CANDIDATES_PER_FRAME = 8
/** 候选池最多留几个（超了淘汰最老的） */
const CANDIDATE_POOL_MAX = 16
/** 候选有效期：超过这么久还没连上就作废（避免拿着过期名单乱拨） */
const CANDIDATE_TTL_MS = 30000
/** 同一个候选最多拨几次 */
const CANDIDATE_MAX_ATTEMPTS = 2
/** 一次拨号多久没连上就算失败（连接建立前 hyperswarm 不给事件，只能靠超时） */
const CANDIDATE_DIAL_TIMEOUT_MS = 8000
/** 候选关系：1 = 对方是我的上游，2 = 对方是我的下游 */
const CAND_REL_UPSTREAM = 1
const CAND_REL_DOWNSTREAM = 2

/**
 * 「到主播的跳数」未知。
 *
 * hop = 本节点到唯一数据源（主播）的距离：主播是 0，选定上游后是「上游 hop + 1」。
 * 还没进树（没连上任何已知 hop 的节点、也没连上主播）时是 HOP_UNKNOWN。
 * 沿上游方向 hop 严格递减，所以**结构上不可能成环**，树根必然是主播。
 */
const HOP_UNKNOWN = 0xffff

/** 编码一帧 */
function encodeFrame(type, flags, seq, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || [])
  const frame = Buffer.allocUnsafe(FRAME_HEADER + body.byteLength)
  frame[0] = type
  frame[1] = flags & 0xff
  frame.writeBigUInt64BE(BigInt(seq), 2)
  frame.writeUInt32BE(body.byteLength, 10)
  body.copy(frame, FRAME_HEADER)
  return frame
}

/**
 * 帧解析器：把一条字节流切成完整帧。
 * push() 返回**本次新增**的帧（不是历史累积）。
 */
class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0)
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return []
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    const out = []
    for (;;) {
      if (this.buf.length < FRAME_HEADER) break
      const type = this.buf[0]
      const flags = this.buf[1]
      const seq = this.buf.readBigUInt64BE(2)
      const len = this.buf.readUInt32BE(10)
      if (this.buf.length < FRAME_HEADER + len) break
      out.push({ type, flags, seq, payload: this.buf.subarray(FRAME_HEADER, FRAME_HEADER + len) })
      this.buf = this.buf.subarray(FRAME_HEADER + len)
    }
    return out
  }
}

/** 房间码 -> { name, secret } */
function splitRoomCode(code) {
  const s = String(code == null ? '' : code)
  const idx = s.indexOf('#')
  if (idx >= 0) {
    return { name: s.slice(0, idx), secret: s.slice(idx + 1) }
  }
  return { name: s, secret: process.env.HECATE_ROOM_SECRET || '' }
}

/** 房间码 -> topic（32 字节） */
function topicForRoom(code, secret) {
  const { name } = splitRoomCode(code)
  const s = String(secret === undefined ? splitRoomCode(code).secret : secret || '')
  if (!s) return crypto.createHash('sha256').update(String(name)).digest()
  return crypto.createHash('sha256').update(s + '\u0000' + String(name)).digest()
}

/** "host:port,host:port" -> [{host, port}] */
function parseBootstrap(str) {
  const out = []
  for (const item of String(str || '').split(',')) {
    const s = item.trim()
    if (!s) continue
    const idx = s.lastIndexOf(':')
    const host = idx > 0 ? s.slice(0, idx) : s
    const port = idx > 0 ? Number.parseInt(s.slice(idx + 1), 10) : 49737
    if (!host || !Number.isFinite(port) || port <= 0) continue
    out.push({ host, port })
  }
  return out
}

/**
 * 取出 hyperdht 内置的**公网**引导节点。
 *
 * hyperdht 的 BOOTSTRAP_NODES 格式是 `ip@hostname:port`
 * （例：`88.99.3.86@node1.hyperdht.org:49737`），
 * dht-rpc 的 parseNode 只按 ':' 切，所以 host 里会带着 `@hostname`，
 * 这里统一拆干净：host = IP 部分，hostname = 域名部分。
 *
 * 注意：`hyperdht/lib/constants` 是包内部路径（hyperdht 没有 exports 字段，
 * 且 files 里含 `lib/**.js`，所以能被打包进 asar），但仍然加 try/catch 兜底。
 *
 * @returns {Array<{host:string, hostname:string, port:number}>}
 */
function publicBootstrapNodes() {
  let list
  try {
    const { BOOTSTRAP_NODES } = require('hyperdht/lib/constants')
    list = Array.isArray(BOOTSTRAP_NODES) ? BOOTSTRAP_NODES : []
  } catch {
    return []
  }
  return list.map((raw) => {
    const s = String(raw)
    const at = s.indexOf('@')
    const colon = s.lastIndexOf(':')
    const host = at >= 0 ? s.slice(0, at) : s.slice(0, colon)
    const hostname = at >= 0 ? s.slice(at + 1, colon) : ''
    const port = Number.parseInt(s.slice(colon + 1), 10)
    return { host, hostname, port }
  })
}

/** 连接建立顺序计数器：序号相同的时候用它决定「谁更像上游」 */
let connOrder = 0

class P2PRoom extends EventEmitter {
  /**
   * @param {string} roomId 房间码（`名称#密钥` 或纯名称）
   * @param {object} [opts]
   * @param {Array<{host:string,port:number}>} [opts.bootstrap] DHT 引导节点
   * @param {number} [opts.dhtPort] 本节点 DHT 的 UDP 端口（局域网内必须与其它节点错开）
   * @param {boolean} [opts.firewalled] 默认 false：局域网内节点直连可达
   * @param {boolean} [opts.ephemeral] 默认 false：持久节点地址稳定
   * @param {string} [opts.host] 绑定的网卡地址
   * @param {import('hyperdht')} [opts.dht] 复用外部已建好的 DHT 实例
   * @param {() => {bytes:Buffer|null, watermark:number}} [opts.getBootstrap]
   *        主播侧提供「init 段 + 关键帧尾巴」的回调（中继没有这个能力，会把请求往上游转）
   * @param {number} [opts.keepaliveIntervalMs] 保活间隔（默认 3000）
   * @param {number} [opts.peerTimeoutMs] 保活超时（默认 15000）
   * @param {object} [opts.logger] 日志器（诊断插桩用）
   * @param {boolean} [opts.diag] 是否开启诊断插桩（默认看 HECATE_P2P_DIAG）
   */
  constructor(roomId, opts = {}) {
    super()
    this.roomId = String(roomId)
    const { name, secret } = splitRoomCode(this.roomId)
    this.roomName = name
    this.secret = opts.secret !== undefined ? opts.secret : secret
    this.topic = topicForRoom(this.roomId, this.secret)
    this.bootstrap =
      opts.bootstrap || parseBootstrap(process.env.HECATE_DHT_BOOTSTRAP || '')
    this.role = opts.role === 'pub' ? 'pub' : 'peer'
    this.dhtPort = opts.dhtPort || 0
    this.firewalled = opts.firewalled === undefined ? false : !!opts.firewalled
    this.ephemeral = opts.ephemeral === undefined ? false : !!opts.ephemeral
    this.host = opts.host || ''
    this.getBootstrap = opts.getBootstrap || null
    this.keepaliveIntervalMs = opts.keepaliveIntervalMs || KEEPALIVE_INTERVAL_MS
    this.peerTimeoutMs = opts.peerTimeoutMs || PEER_TIMEOUT_MS
    this.swarm = null
    this.dht = opts.dht || null
    this.ownsDht = !opts.dht
    this.conns = new Set()
    this.peers = new Map() // conn -> { id, seq, parentId, role, at, parser }
    this.peerId = crypto.randomBytes(8)
    /**
     * 候选人交换（阶段二）：把我的媒体关系 peer 告诉对端，对端拿它们当拨号候选。
     * 默认开启；测试里可以显式关掉做对照。
     */
    this.candidateExchange = opts.candidateExchange !== false
    /** 诊断插桩（默认关闭，HECATE_P2P_DIAG=1 打开） */
    this.diag = opts.diag !== undefined ? !!opts.diag : diagEnabled()
    this.logger = opts.logger || { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }
    /** 房间级诊断（发现 -> 建连的间隔） */
    this.roomDiag = this.diag ? new RoomDiag(this.roomId, this.logger) : null
    /** 候选池：publicKey(hex) -> 候选条目（TTL 内有效） */
    this.candidates = new Map()
    /** publicKey(hex) -> conn：判断「这个候选是不是已经连上了」 */
    this.peerByPub = new Map()
    /**
     * 我**主动拨号**过的 publicKey(hex)。
     *
     * 注意区分两个概念：
     *  - `wasCandidate`：这个对端**曾经作为候选**出现在我的候选池里
     *    （它可能是被常规 DHT 发现连上的，不是我拨的）；
     *  - `dialedByMe`：这条连接**是我主动拨号**发起的。
     * 「候选交换带来了多少上游」这类结论必须用后者，不能用前者。
     */
    this.dialedPks = new Set()
    /**
     * 记账用的「已计过的上游连接」集合。
     * 上游选举会反复发生（上游掉线、换成更近的又换回来），
     * 不去重的话计数会变成「选举次数」而不是「有多少条候选来源的连接当过我的上游」。
     */
    this.candidateUpstreamConns = new Set()
    this.dialedUpstreamConns = new Set()
    /** 候选来源的连接里，曾当过我下游的独立连接集合（去重，避免来回切换被重复计数） */
    this.candidateDownstreamConns = new Set()
    this.parent = null // 上游连接
    this.parentPeerId = null
    /** 到主播的跳数：主播=0，选定上游后=上游 hop+1，还没进树=HOP_UNKNOWN */
    this.hop = this.role === 'pub' ? 0 : HOP_UNKNOWN
    /** 最近收到/发出的 bootstrap 兜底包（中继用它直接回答下游的 init 请求） */
    this.lastBootstrap = null
    this.children = new Set() // 下游连接
    /** 已连续收到的最大序号（0 = 只有 init 或什么都没有） */
    this.selfSeq = 0
    /**
     * selfSeq 是不是「连续收到的最大序号」。
     * false = 这个序号来自 bootstrap 的水位线，**它以下可能有洞**（内容没补回来）；
     * 保活里会把这个性质一起同步过去，免得对方把水位线误当成「对方啥都齐了」。
     */
    this.seqHasHoles = false
    /** 见过的最大序号 */
    this.recvHigh = 0
    /** 主播侧的下一个序号 */
    this.outSeq = 0
    /** 补发缓存：seq -> Buffer */
    this.cache = new Map()
    /** 收到过的补发帧序号（用于证据「缺口是靠携带该序号的 FILL 帧补回来的」） */
    this.fillSeqs = new Set()
    /** 缓存里的序号（插入顺序，用于淘汰） */
    this.cacheOrder = []
    /** 缓存条目的接收时刻（用于按时间淘汰） */
    this.cacheTimes = new Map()
    /** 缺口补发请求的合并定时器 */
    this.reqTimer = null
    /** 缺口起始序号（等待补发） */
    this.reqFrom = 0
    /** 缺口出现的时间（超时后改要 bootstrap） */
    this.gapSince = 0
    /** 等待 bootstrap 的下游 */
    this.pendingBootstrap = new Set()
    /** 定期在 DHT 里补 peer 的定时器 */
    this.discoveryTimer = null
    /** 保活定时器（定时互发 PING） */
    this.keepaliveTimer = null
    this.stats = {
      bytesIn: 0,
      bytesOut: 0,
      peers: 0,
      framesOut: 0,
      framesIn: 0,
      published: 0,
      relayed: 0,
      stale: 0,
      gaps: 0,
      filled: 0,
      /** 收到的补发帧数量（filled 是「发出」计数，fillRecv 是「收到」计数） */
      fillRecv: 0,
      bootstrapSent: 0,
      bootstrapRecv: 0,
      /** 发出 / 收到的保活请求数 */
      pingOut: 0,
      pingIn: 0,
      /** 发出 / 收到的保活应答数 */
      pongOut: 0,
      pongIn: 0,
      /** 保活超时被回收的连接数 */
      peerTimeouts: 0,
      /** 最近一次保活往返时延（ms） */
      rttMs: 0,
      /** 主动补齐（按对端同步来的包序号）推出去的片数 */
      proactiveFill: 0,
      /** 保活里发现「对端的包序号比我新」的次数（记账用） */
      peerAhead: 0,
      /** 发出的候选人交换帧数 / 条目数 */
      candidatesSent: 0,
      candidatesSentItems: 0,
      /** 收到的候选人交换帧数 / 条目数 */
      candidatesRecv: 0,
      candidatesRecvItems: 0,
      /** 新进候选池的条目数 */
      candidatesAdded: 0,
      /** 候选池里已有的重复条目（只刷新时间，不重复入池） */
      candidatesDup: 0,
      /** 已经连上了、不需要再当候选的条目 */
      candidatesKnown: 0,
      /** 被拒收的条目（自己 / 长度非法等） */
      candidatesRejected: 0,
      /** 过期淘汰 / 因池满淘汰 */
      candidatesExpired: 0,
      candidatesDropped: 0,
      /** 候选变成真实连接的次数（其中 dialing 是我主动拨的） */
      candidatesConnected: 0,
      candidateDialOk: 0,
      /** 在途拨号（已发出 joinPeer、还没判定成功/失败的候选数） */
      candidateDialPending: 0,
      /** 候选来源的连接**独立连接数**：曾当过我的上游（证明候选真的接进了转发树） */
      candidateUpstream: 0,
      /** 候选来源的连接**独立连接数**：曾是我的下游 */
      candidateDownstream: 0,
      /**
       * 我**主动拨**建立的连接里，曾当过我的上游的**独立连接数**
       * （比 candidateUpstream 更严格的一档；也是「候选交换带来多少上游」唯一可用的口径）
       */
      dialedUpstream: 0,
      /** 主动拨号次数 / 失败次数 */
      candidateDials: 0,
      candidateDialFail: 0,
    }
    this._closed = false
    /** 传输层是否处于「掉线」状态（房间状态保留，只是网络断开） */
    this._suspended = false
    // 保活定时器在构造时就起（unref，不挡进程退出）：
    // 转发链测试是直接 _attach 建连的、不会走 start()，
    // 放在构造函数里才能让保活路径在这种场景下也可测。
    this._startKeepalive()
  }

  /** 加入 topic，开始发现 peer */
  async start() {
    if (this.diag) {
      this.logger.info(
        `p2p diag room-start room=${this.roomId} role=${this.role}` +
          ` bootstrap=${this.bootstrap.length ? this.bootstrap.map((b) => `${b.host}:${b.port}`).join(',') : 'public'}` +
          ` port=${this.dhtPort || 'auto'} firewalled=${this.firewalled}`
      )
    }
    if (!this.dht) {
      const dhtOpts = {
        firewalled: this.firewalled,
        ephemeral: this.ephemeral,
      }
      if (this.bootstrap.length) dhtOpts.bootstrap = this.bootstrap
      if (this.dhtPort) dhtOpts.port = this.dhtPort
      if (this.host) dhtOpts.host = this.host
      this.dht = new HyperDHT(dhtOpts)
      this.ownsDht = true
      this.dht.on('nat-update', (host, port) =>
        this.emit('nat-update', { host, port })
      )
    }
    // 诊断插桩：给（可能是共享的）DHT 装上分阶段计时，幂等
    if (this.diag) installDhtDiagnostics(this.dht, this.logger)
    await this._joinTopic()
    this.emit('ready', this)
    this._startDiscovery()
    if (this.diag && this.roomDiag) this.roomDiag.startHeartbeat(() => this._diagState())
    return this
  }

  /** 诊断用：当前 DHT / swarm 的状态快照 */
  _diagState() {
    const dht = this.dht
    let remoteAddress = '-'
    let punches = 0
    let queries = 0
    let bootstrapped = false
    let dhtPeers = 0
    try {
      if (dht) {
        bootstrapped = !!dht.bootstrapped
        const ra = dht.remoteAddress ? dht.remoteAddress() : null
        remoteAddress = ra ? fmtAddr(ra) : '-'
        punches = dht.stats && dht.stats.punches ? dht.stats.punches : 0
        queries = dht.stats && dht.stats.queries ? dht.stats.queries : 0
        dhtPeers = dht.nodes ? dht.nodes.length : 0
      }
    } catch {
      /* ignore */
    }
    return {
      bootstrapped,
      swarmPeers: this.swarm ? this.swarm.peers.size : 0,
      dhtPeers,
      remoteAddress,
      punches,
      queries
    }
  }

  /** 建立 swarm 并加入 topic（start 用；恢复时复用同一个 swarm 重新 join） */
  async _joinTopic() {
    this.swarm = new Hyperswarm({ dht: this.dht })

    this.swarm.on('connection', (conn, peerInfo) => this._onConnection(conn, peerInfo))
    this.swarm.on('peer-add', (peer) => this.emit('peer-add', peer))
    this.swarm.on('peer-remove', (peer) => this.emit('peer-remove', peer))

    // 诊断插桩：「发现时刻」只能从 hyperswarm 的 _handlePeer 取
    // （hyperswarm 并不 emit 'peer-add'，那个事件永远不触发）
    if (this.diag) installSwarmDiagnostics(this.swarm, this.roomDiag)

    const tJoin = Date.now()
    if (this.diag) this.logger.info(`p2p diag swarm-join-begin room=${this.roomId}`)
    await this.swarm.join(this.topic)
    if (this.diag) {
      this.logger.info(`p2p diag swarm-join-done room=${this.roomId} ms=${Date.now() - tJoin}`)
    }
    this.swarm.flush()
  }

  /**
   * 临时断开传输层（模拟掉线）：离开 topic（不再被 DHT 发现）+ 断开全部连接。
   *
   * 房间状态（peerId / selfSeq / 补发缓存 / 序号统计）**保留**，
   * 所以恢复后这个 peer 还是「原来那个观众」，能靠补发把掉线期间的包补回来；
   * 而不是变成一个从零开始的陌生 peer。
   *
   * 实现要点：**不销毁 DHT**。
   * hyperswarm 的 `swarm.destroy()` 会连同 `swarm.dht.destroy()` 一起销毁，
   * 而同一个进程里多个房间可能共享同一个 HyperDHT 实例（见 p2p-hub），
   * 销毁 DHT 会把其它房间一起打死；而且被销毁的 DHT 无法再用于重新入网。
   * 这里改成：leave(topic)（unannounce）+ 断连 + 置 `swarm.suspended`
   * （hyperswarm 借此不再重连已知 peer、也不再接受新的入站连接）。
   */
  async suspendTransport() {
    if (!this.swarm) return false
    if (this._suspended) return false
    this._suspended = true
    const swarm = this.swarm
    // 先置位：后续的连接关闭事件不会再触发重连
    swarm.suspended = true
    try {
      await swarm.leave(this.topic)
    } catch {
      /* ignore */
    }
    // 兜底：把残留连接全部掐断，并清空转发关系（parent/children 会重新选举）
    for (const conn of [...(swarm.connections || [])]) {
      try {
        conn.destroy()
      } catch {
        /* ignore */
      }
    }
    for (const conn of [...this.conns]) {
      try {
        conn.destroy()
      } catch {
        /* ignore */
      }
    }
    this.conns.clear()
    this.peers.clear()
    this.parent = null
    this.parentPeerId = null
    this.hop = HOP_UNKNOWN
    this.children.clear()
    this.pendingBootstrap.clear()
    this.lastBootstrap = null
    // 候选池一起清掉：掉线期间保留旧名单没有意义，
    // 而且 hyperswarm 的 explicit peer 不撤干净会一直重连（还顺带抬高它的连接上限）。
    this._clearCandidates()
    this.peerByPub.clear()
    this.stats.peers = 0
    this.emit('transport-suspended')
    return true
  }

  /**
   * 恢复传输层：同一个 swarm / 同一个 keyPair 重新 join topic，
   * 即「用原来的身份重新入网」（DHT 侧看到的是同一个 public key 再次 announce）。
   */
  async resumeTransport() {
    if (this._closed) return false
    if (!this.swarm) return false
    if (!this._suspended) return false
    this._suspended = false
    const swarm = this.swarm
    swarm.suspended = false
    await swarm.join(this.topic)
    swarm.flush()
    this.emit('transport-resumed')
    return true
  }

  /**
   * 定期在 DHT 里补 peer：媒体关系（上游 + 下游）不足 MIN_MEDIA_RELATIONS 时
   * 主动 flush 一次，让 hyperswarm 去发现更多同 topic 的 peer。
   */
  _startDiscovery() {
    if (this.discoveryTimer) return
    this.discoveryTimer = setInterval(() => {
      if (this._closed || !this.swarm) return
      if (this._suspended) return
      if (this.mediaRelations() >= MIN_MEDIA_RELATIONS) return
      try {
        this.swarm.flush()
      } catch (err) {
        this.emit('conn-error', err)
      }
    }, 2000)
    if (this.discoveryTimer.unref) this.discoveryTimer.unref()
  }

  /**
   * 保活：每条连接周期性互发 PING，对端回 PONG。
   *
   * 一轮保活同时完成：保活确认、包序号同步、拓扑状态（hop/role/parentId）同步。
   */
  _startKeepalive() {
    if (this.keepaliveTimer) return
    this.keepaliveTimer = setInterval(() => this._keepaliveTick(), this.keepaliveIntervalMs)
    if (this.keepaliveTimer.unref) this.keepaliveTimer.unref()
  }

  _keepaliveTick() {
    if (this._closed || this._suspended) return
    const now = Date.now()
    for (const conn of [...this.conns]) {
      const peer = this.peers.get(conn)
      if (!peer) continue
      // 死连接回收：**只回收「回应过保活、说明它支持这套协议」的对端**。
      // 条件是「ping 一直没回音」且「完全没有入站流量」，
      // 旧版本 peer 不回 PING 时永远不会被误杀（交给传输层处理）。
      if (
        peer.pongSeen &&
        peer.pingAt &&
        now - peer.pingAt > this.peerTimeoutMs &&
        now - peer.at > this.peerTimeoutMs
      ) {
        this.stats.peerTimeouts += 1
        this.emit('peer-timeout', { conn, peer })
        try {
          conn.destroy()
        } catch {
          /* ignore */
        }
        continue
      }
      this._sendPing(conn)
    }
    // 包序号同步之后：给「卡住不动的下游」主动补它缺的那几片。
    this._pushMissingToChildren()
    // 候选人交换：把我的媒体关系 peer 通告给对端（每轮最多一次），并尝试拨候选。
    this._sendCandidates()
    this._dialCandidates()
  }

  /**
   * 通告我的媒体关系 peer（上游 + 下游）给所有对端。
   *
   * 频率：每个保活周期最多一次（对每条连接各一帧），避免刷屏。
   * 内容：**只包括我自己直连的**媒体关系 peer —— 收到的候选永远不会被转发，
   * 所以候选不会在网络里扩散（没有放大链）。
   */
  _sendCandidates() {
    if (!this.candidateExchange) return
    const list = this._relationCandidates()
    if (!list.length) return
    for (const conn of [...this.conns]) {
      const peer = this.peers.get(conn)
      if (!peer) continue
      // 别把对端自己通告回去
      const items = list.filter((it) => !peer.pk || !peer.pk.equals(it.pk))
      if (!items.length) continue
      const payload = this._encodeCandidates(items)
      if (this._writeFrame(conn, FRAME_CANDIDATES, 0, 0, payload)) {
        this.stats.candidatesSent += 1
        this.stats.candidatesSentItems += payload[0]
      }
    }
  }

  /**
   * 主动补齐：下游报上来的包序号比我小，说明它落后了。
   *
   * 为什么要主动补：缺口的**正常**发现路径是「下一个直播包到达时序号跳变」，
   * 直播空闲时（没有新分片）这条路不触发，下游就一直缺着。
   * 保活把对方的包序号同步过来，等于给了我们一个「对方落后多少」的持续信号。
   *
   * 保守条件（避免和正常补发路径抢跑、避免把同一段反复推一遍）：
   *  - 只推给**下游**（选了我是上游的人）；
   *  - 对方序号必须 > 0（刚连上的 peer 还在等 bootstrap，用 FILL 抢跑会把
   *    「没有 init 段的裸分片」喂给渲染层）；
   *  - 对方的序号必须来自**连续进度**（seqKind = 0）。对方如果是用 bootstrap
   *    水位线报上来的序号（seqKind = 1），它下面的洞是没补回来的历史内容，
   *    拿这个水位线算补发区间没有意义（新分片会随直播正常流过去，不需要补）；
   *  - 对方序号连续两轮保活**没动过**才动手（正在跑正常补发路径的缺口，
   *    400 ms 内就会被媒体帧的序号跳变发现并走 REQ，不该抢）；
   *  - 一次最多 16 片，且只推我缓存里还留着的（缓存窗口外推不了）；
   *  - 已经推过的区间不重复推。
   */
  _pushMissingToChildren() {
    for (const conn of [...this.children]) {
      const peer = this.peers.get(conn)
      if (!peer) continue
      if (peer.seq <= 0) continue // 等 bootstrap，别用 FILL 抢跑
      if (peer.seqKind === 1) {
        // 对方报的是 bootstrap 水位线，不是连续进度：不算「卡住」，也不据此推补发
        peer.seqStuckRounds = 0
        peer.lastSeqSeen = peer.seq
        continue
      }
      if (peer.seq >= this.selfSeq) {
        // 已经追上（或反超）我：把「卡住轮数」和「已推区间」都清掉
        peer.seqStuckRounds = 0
        peer.fillPushedThrough = 0
        peer.lastSeqSeen = peer.seq
        continue
      }
      // 序号还在动 = 它自己在补（走的是既有缺口路径），我别插手
      if (peer.lastSeqSeen !== peer.seq) {
        peer.lastSeqSeen = peer.seq
        peer.seqStuckRounds = 0
      } else {
        peer.seqStuckRounds = (peer.seqStuckRounds || 0) + 1
      }
      if (peer.seqStuckRounds < 2) continue
      const start = Math.max(peer.seq + 1, (peer.fillPushedThrough || 0) + 1)
      let sent = 0
      for (let s = start; s <= this.selfSeq && sent < 16; s++) {
        const buf = this.cache.get(s)
        if (!buf) break
        this._writeFrame(conn, FRAME_MEDIA, FLAG_FILL, s, buf)
        this.stats.filled += 1
        this.stats.proactiveFill += 1
        peer.fillPushedThrough = s
        sent += 1
      }
    }
  }

  /** 组装保活载荷：nonce(8) | peerId(8) | parentId(8) | hop(2) | role(1) | seqKind(1) */
  _keepalivePayload(nonce) {
    const payload = Buffer.alloc(KEEPALIVE_PAYLOAD_LEN)
    nonce.copy(payload, 0)
    this.peerId.copy(payload, 8)
    if (this.parentPeerId) this.parentPeerId.copy(payload, 16)
    payload.writeUInt16BE(this.hop === HOP_UNKNOWN ? HOP_UNKNOWN : this.hop, 24)
    payload[26] = this.role === 'pub' ? 1 : 0
    payload[27] = this.seqHasHoles ? 1 : 0
    return payload
  }

  /** 发出保活请求：帧头 seq = 我的连续包序号（这就是「同步 package number」） */
  _sendPing(conn) {
    if (!conn || !this.conns.has(conn)) return false
    const peer = this.peers.get(conn)
    const nonce = crypto.randomBytes(8)
    const ok = this._writeFrame(conn, FRAME_PING, 0, this.selfSeq, this._keepalivePayload(nonce))
    if (ok) {
      this.stats.pingOut += 1
      if (peer) {
        peer.pingAt = Date.now()
        peer.pingNonce = nonce
      }
    }
    return ok
  }

  /** 回应保活：nonce 原样回带，帧头 seq = 我的连续包序号 */
  _sendPong(conn, nonce) {
    if (!conn || !this.conns.has(conn)) return false
    if (!nonce || nonce.length !== 8) return false
    const ok = this._writeFrame(conn, FRAME_PONG, 0, this.selfSeq, this._keepalivePayload(nonce))
    if (ok) this.stats.pongOut += 1
    return ok
  }

  /** 收到保活请求：更新对端状态（包序号 / hop / role）并立即回应 */
  _handlePing(conn, theirSeq, payload) {
    const peer = this.peers.get(conn)
    if (!peer) return
    this.stats.pingIn += 1
    const state = this._parseKeepalivePayload(payload)
    this._applyPeerState(conn, theirSeq, state)
    this._sendPong(conn, state.nonce)
  }

  /** 收到保活应答：更新对端状态 + 记录往返时延 */
  _handlePong(conn, theirSeq, payload) {
    const peer = this.peers.get(conn)
    if (!peer) return
    this.stats.pongIn += 1
    const state = this._parseKeepalivePayload(payload)
    this._applyPeerState(conn, theirSeq, state)
    peer.pongSeen = true
    if (peer.pingNonce && state.nonce && peer.pingNonce.equals(state.nonce)) {
      this.stats.rttMs = Math.max(0, Date.now() - peer.pingAt)
      peer.rtt = this.stats.rttMs
      peer.pingAt = 0
      peer.pingNonce = null
    }
  }

  /** 解析保活载荷 */
  _parseKeepalivePayload(payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    const nonce = buf.length >= 8 ? Buffer.from(buf.subarray(0, 8)) : null
    const peerId = buf.length >= 16 ? Buffer.from(buf.subarray(8, 16)) : null
    const parentId =
      buf.length >= 24 && buf.subarray(16, 24).some((b) => b !== 0)
        ? Buffer.from(buf.subarray(16, 24))
        : null
    const hop = buf.length >= 26 ? buf.readUInt16BE(24) : HOP_UNKNOWN
    const role = buf.length >= 27 && buf[26] === 1 ? 'pub' : 'peer'
    const seqKind = buf.length >= 28 ? buf[27] : 0
    return { nonce, peerId, parentId, hop, role, seqKind }
  }

  /** 媒体关系数：上游(0/1) + 下游（我正在喂的那些 peer） */
  mediaRelations() {
    return (this.parent ? 1 : 0) + this._pushTargets().length
  }

  // ── 阶段二：候选人交换 ──────────────────────────────────────────
  //
  // 目标：peer 之间互相通告「我已经和哪些 peer 建立了媒体关系（上游 + 下游）」，
  // 对方拿到这份名单就多了一批可以主动拨号的候选，从而绕开
  // 「只能靠 DHT 慢慢发现 + 直连数上限」带来的组网局限。
  //
  // 三条硬约束（都是为了不重演 FILL 放大事故）：
  //  1. **不转发收到的候选**：只通告「我自己直连的」媒体关系 peer，
  //     收到的那份名单永远不进我的通告列表 -> 候选不会在网络里扩散。
  //  2. **不超连接上限**：只有在 `conns.size < MAX_PEERS` 时才拨号，
  //     否则新连接会被 `_pickVictim` 立刻踢掉，白白抖动既有拓扑。
  //  3. **不越权选举**：候选自报的 hop 只用来决定「先拨谁」，
  //     真正的上游仍然只由 STATE 里的真实 hop 严格递减选出，不会成环。

  /** 组装候选条目：我直连的媒体关系 peer（上游 + 下游） */
  _relationCandidates() {
    const out = []
    const seen = new Set()
    const push = (conn, relation) => {
      const p = this.peers.get(conn)
      if (!p || !p.pk || p.pk.length !== 32) return
      // 还没拿到对方 peerId（没收到过 STATE）的先不通告：
      // 对方拿到 appPeerId 才能把它和自己的 peer 表对上。
      if (!p.id || p.id.length !== 8) return
      const key = p.pk.toString('hex')
      if (seen.has(key)) return
      seen.add(key)
      out.push({
        pk: p.pk,
        appPeerId: p.id,
        hop: p.hop === undefined ? HOP_UNKNOWN : p.hop,
        role: p.role === 'pub' ? 1 : 0,
        relation,
      })
    }
    if (this.parent) push(this.parent, CAND_REL_UPSTREAM)
    for (const conn of this.children) push(conn, CAND_REL_DOWNSTREAM)
    return out
  }

  /** 编码候选帧载荷：count(1) + count × 44 字节 */
  _encodeCandidates(items) {
    const n = Math.min(items.length, CANDIDATES_PER_FRAME)
    const payload = Buffer.alloc(1 + n * CANDIDATE_ENTRY_LEN)
    payload[0] = n
    let off = 1
    for (let i = 0; i < n; i++) {
      const it = items[i]
      it.pk.copy(payload, off)
      if (it.appPeerId && it.appPeerId.length === 8) it.appPeerId.copy(payload, off + 32)
      payload.writeUInt16BE(it.hop === HOP_UNKNOWN ? HOP_UNKNOWN : it.hop, off + 40)
      payload[off + 42] = it.role === 'pub' ? 1 : 0
      payload[off + 43] = it.relation
      off += CANDIDATE_ENTRY_LEN
    }
    return payload
  }

  /** 解析候选帧载荷；长度不合法就整帧丢弃（返回 null） */
  _parseCandidates(payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    if (buf.length < 1) return null
    const count = buf[0]
    // 协议上限：一帧最多 8 个候选。超了说明对方没按协议发，整帧丢掉。
    if (count > CANDIDATES_PER_FRAME) return null
    // 严格校验：载荷长度必须正好是 1 + count × 44。
    // 少一截（截断）或多一截（粘了别的东西）都整帧丢掉。
    if (buf.length !== 1 + count * CANDIDATE_ENTRY_LEN) return null
    const out = []
    let off = 1
    for (let i = 0; i < count; i++) {
      out.push({
        pk: Buffer.from(buf.subarray(off, off + 32)),
        appPeerId: Buffer.from(buf.subarray(off + 32, off + 40)),
        hop: buf.readUInt16BE(off + 40),
        role: buf[off + 42] === 1 ? 'pub' : 'peer',
        relation: buf[off + 43],
      })
      off += CANDIDATE_ENTRY_LEN
    }
    return out
  }

  /** 收到候选帧：进候选池（去重 + TTL + 容量上限），然后立刻尝试拨一个 */
  _handleCandidates(conn, payload) {
    this.stats.candidatesRecv += 1
    const items = this._parseCandidates(payload)
    if (!items) {
      this.stats.candidatesRejected += 1
      return
    }
    const myPk =
      this.swarm && this.swarm.keyPair && this.swarm.keyPair.publicKey
        ? Buffer.from(this.swarm.keyPair.publicKey)
        : null
    let added = 0
    for (const it of items) {
      this.stats.candidatesRecvItems += 1
      if (!it.pk || it.pk.length !== 32) {
        this.stats.candidatesRejected += 1
        continue
      }
      if (myPk && myPk.equals(it.pk)) {
        this.stats.candidatesRejected += 1
        continue
      }
      const key = it.pk.toString('hex')
      if (this.peerByPub.has(key)) {
        // 已经连上了，没必要再当候选
        this.stats.candidatesKnown += 1
        continue
      }
      const exist = this.candidates.get(key)
      if (exist) {
        // 已经在池里：只刷新有效期，并保留「更近的那个 hop 说法」
        exist.at = Date.now()
        if (it.hop !== HOP_UNKNOWN && (exist.hop === HOP_UNKNOWN || it.hop < exist.hop)) {
          exist.hop = it.hop
        }
        this.stats.candidatesDup += 1
        continue
      }
      if (this.candidates.size >= CANDIDATE_POOL_MAX) {
        // 池满：淘汰最老的（正在拨的不动）
        let oldest = null
        for (const c of this.candidates.values()) {
          if (c.dialing) continue
          if (!oldest || c.at < oldest.at) oldest = c
        }
        if (!oldest) {
          this.stats.candidatesRejected += 1
          continue
        }
        this._dropCandidate(oldest.pk.toString('hex'), 'pool-full')
      }
      this.candidates.set(key, {
        pk: it.pk,
        appPeerId: it.appPeerId,
        hop: it.hop,
        role: it.role,
        relation: it.relation,
        at: Date.now(),
        attempts: 0,
        dialing: false,
        dialAt: 0,
      })
      added += 1
    }
    this.stats.candidatesAdded += added
    // 收到就试，别等下一个保活周期
    this._dialCandidates()
  }

  /** 主动拨号：挑一个「能让我更靠近主播」的候选去连 */
  _dialCandidates() {
    if (!this.candidateExchange) return
    if (this._closed || this._suspended || !this.swarm) return
    const now = Date.now()

    // 1) 过期清理（顺带把 hyperswarm 的 explicit 标记撤掉）
    for (const [key, c] of [...this.candidates]) {
      if (now - c.at > CANDIDATE_TTL_MS) this._dropCandidate(key, 'expired')
    }

    // 2) 连接数已经到上限：一个都不拨
    //    （否则新连接会被 `_attach` 立刻踢掉，既有拓扑白白抖一轮）
    if (this.conns.size >= MAX_PEERS) return

    // 3) 拨号超时判定（连上之前 hyperswarm 不给事件，只能靠超时）
    for (const c of this.candidates.values()) {
      if (!c.dialing) continue
      if (now - c.dialAt <= CANDIDATE_DIAL_TIMEOUT_MS) continue
      c.dialing = false
      this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
      // 这次拨号没有带来连接 -> 不能算「我拨的」，把标记撤掉
      this.dialedPks.delete(c.pk.toString('hex'))
      this._leaveSwarmPeer(c.pk)
    }

    // 4) 选目标：自报 hop 严格小于我自己的 hop 才值得拨
    //    （hop 严格递减是「不可能成环」的唯一保证，所以选举仍由真实 STATE 决定）
    const myHop = this.hop
    let best = null
    for (const c of this.candidates.values()) {
      if (c.dialing) continue
      if (c.attempts >= CANDIDATE_MAX_ATTEMPTS) continue
      if (c.hop === HOP_UNKNOWN) continue
      if (!(c.hop + 1 < myHop)) continue
      if (!best || c.hop < best.hop || (c.hop === best.hop && c.at < best.at)) best = c
    }
    if (!best) return

    best.dialing = true
    best.attempts += 1
    best.dialAt = now
    this.stats.candidateDials += 1
    // 记账口径：`candidateDials`（发起过几次）=
    //   `candidateDialOk`（连上了）+ `candidateDialFail`（明确失败）
    //   + `candidateDialPending`（还在等，尚未有结论）。
    // pending 在「连上 / 超时失败 / 放弃拨号」三种收口时各减 1。
    this.stats.candidateDialPending += 1
    // 先记下「这个 publicKey 是我主动拨的」，后面对端连上来时
    // `_attach` 才能把这条连接标成 `dialedByMe`（区别于「只是当过候选」）。
    this.dialedPks.add(best.pk.toString('hex'))
    try {
      // 复用 hyperswarm 的连接管理：它自带去重 / 优先级 / 重连 / 错误处理，
      // 不会出现「同一对 peer 两条连接」。
      //
      // 注意（别把账算在 hyperswarm 头上）：hyperswarm 的 explicit peer 是
      // **绕过它自己的 `_withinMaxPeers` 因子**的（`_shouldConnectExplicit`），
      // 所以「连上了几个」这个上限是**本项目**在 `_attach` 里把关的 ——
      // 超了会挤掉一条既有连接（`_pickVictim`）。
      // 正因为如此，这里必须自己先卡 `conns.size < MAX_PEERS`：
      // 否则新连接会把别人挤下线，白抖一轮既有拓扑。
      this.swarm.joinPeer(best.pk)
    } catch (err) {
      best.dialing = false
      this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
      this.dialedPks.delete(best.pk.toString('hex'))
      this.emit('conn-error', err)
    }
  }

  /** 候选变成了真实连接：出池，并撤掉 hypersarm 的 explicit 标记 */
  _noteCandidateConnected(pk) {
    if (!pk) return
    const key = pk.toString('hex')
    const c = this.candidates.get(key)
    if (!c) return
    this.candidates.delete(key)
    this.stats.candidatesConnected += 1
    // 标记这条连接的对端**曾经作为候选**出现在我的池子里：
    // 后面它如果被选成上游 / 下游，就能证明候选交换真的接进了转发树，
    // 而不只是多了一条传输层连接。
    // ⚠️ 这**不等于**「这条连接是我主动拨的」—— 那要看 `dialedByMe`。
    const conn = this.peerByPub.get(key)
    const peer = conn ? this.peers.get(conn) : null
    if (peer) peer.wasCandidate = true
    // 「拨号成功」用**更严格**的口径：这条连接必须是我拨号等来的（`dialedByMe`）。
    // 如果拨号早已超时、这次是靠常规 DHT 发现连上的，就不算拨号成功，
    // pending 也不在这里收口（超时那次已经按失败收过了）。
    if (c.dialing) {
      if (peer && peer.dialedByMe) this.stats.candidateDialOk += 1
      else this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
    }
    // 连接已经建立，不需要 hyperswarm 再为它持续重试
    this._leaveSwarmPeer(pk)
  }

  /** 从候选池里移除一个候选，并撤掉 hypersarm 的 explicit 标记 */
  _dropCandidate(key, reason) {
    const c = this.candidates.get(key)
    if (!c) return
    this.candidates.delete(key)
    // 还在拨号中的候选被移出池 -> 这次拨号不会有结果了，按「失败」收口，
    // 否则 `candidateDialPending` 会永久悬挂（记账恒等式就不成立了）。
    if (c.dialing) {
      c.dialing = false
      this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
      this.dialedPks.delete(key)
    }
    this._leaveSwarmPeer(c.pk)
    if (reason === 'expired') this.stats.candidatesExpired += 1
    else this.stats.candidatesDropped += 1
  }

  /** 撤掉 hyperswarm 的 explicit peer 标记（不关连接，只是别让它一直重试） */
  _leaveSwarmPeer(pk) {
    if (!this.swarm || !pk) return
    try {
      this.swarm.leavePeer(pk)
    } catch {
      /* ignore */
    }
  }

  /** 清空候选池（掉线 / 停机时用；同时撤掉所有 explicit 标记） */
  _clearCandidates() {
    for (const key of [...this.candidates.keys()]) this._dropCandidate(key, 'cleared')
    this.candidates.clear()
    // 「我拨的」这份名单也要清：留着会让后面**靠常规 DHT 发现**连回来的
    // peer 被误记成主动拨号成果。
    this.dialedPks.clear()
  }

  /** DHT 状态快照：排查建连问题时用。 */
  diagnostics() {
    const dht = this.dht
    const addr = (sock) => {
      if (!sock) return null
      const a = sock.address()
      return a ? { host: a.address, port: a.port } : null
    }
    return {
      firewalled: dht ? dht.firewalled : null,
      ephemeral: dht ? dht.ephemeral : null,
      natHost: dht ? dht.host : null,
      natPort: dht ? dht.port : null,
      remoteAddress: dht ? dht.remoteAddress() : null,
      serverSocket: dht ? addr(dht.io.serverSocket) : null,
      clientSocket: dht ? addr(dht.io.clientSocket) : null,
      punches: dht ? dht.stats.punches : 0,
      bootstrapped: dht ? dht.bootstrapped : false,
      swarmPeers: this.swarm ? this.swarm.peers.size : 0,
      conns: this.conns.size,
      // 转发相关
      role: this.role,
      selfSeq: this.selfSeq,
      recvHigh: this.recvHigh,
      outSeq: this.outSeq,
      cacheSize: this.cache.size,
      children: this.children.size,
      hasParent: !!this.parent,
      hop: this.hop,
      relations: this.mediaRelations(),
      seqHasHoles: this.seqHasHoles,
      peerStates: [...this.peers.values()].map((p) => ({
        id: p.id ? p.id.toString('hex') : null,
        pk: p.pk ? p.pk.toString('hex') : null,
        seq: p.seq,
        seqKind: p.seqKind,
        parentId: p.parentId ? p.parentId.toString('hex') : null,
        role: p.role,
        hop: p.hop,
        pongSeen: p.pongSeen,
        rtt: p.rtt,
        lastSeen: p.at,
        /** 这条连接是不是「先当候选、后连上」的 */
        wasCandidate: !!p.wasCandidate,
        /** 这条连接是不是「我主动拨号」发起的（更严格口径） */
        dialedByMe: !!p.dialedByMe,
      })),
      // 候选人池（阶段二）：pool 是池子大小，items 是池子里的候选明细
      candidates: {
        enabled: this.candidateExchange,
        pool: this.candidates.size,
        items: [...this.candidates.values()].map((c) => ({
          pk: c.pk.toString('hex'),
          appPeerId: c.appPeerId ? c.appPeerId.toString('hex') : null,
          hop: c.hop,
          role: c.role,
          relation: c.relation,
          age: Date.now() - c.at,
          attempts: c.attempts,
          dialing: c.dialing,
        })),
      },
      stats: { ...this.stats },
    }
  }

  _onConnection(conn, peerInfo) {
    const peer = this._attach(conn, peerInfo)
    // 连接建立了：候选池里如果有它，说明这个候选已经变成真实 peer 了
    if (peer) this._noteCandidateConnected(peer.pk)
    // 「建连」时刻：从「发现」到「连接建立」这一段的耗时就是诊断重点
    if (this.diag && this.roomDiag) {
      const pk = peer && peer.pk ? Buffer.from(peer.pk).toString('hex') : null
      this.roomDiag.noteConnected(pk)
    }
  }

  /**
   * 取对端的 hyperswarm publicKey（32 字节）。
   *
   * 入站连接和出站连接都能拿到：
   *  - 入站：hyperswarm 的 `_handleServerConnection` 用 `conn.remotePublicKey` 建 PeerInfo；
   *  - 出站：`swarm.on('connection', (conn, peerInfo))` 的 peerInfo.publicKey。
   * 两条路都拿不到时返回 null（这种 peer 不参与候选交换）。
   */
  _peerPublicKey(conn, peerInfo) {
    const raw =
      peerInfo && peerInfo.publicKey ? peerInfo.publicKey : conn ? conn.remotePublicKey : null
    if (!raw || raw.length !== 32) return null
    return Buffer.from(raw)
  }

  /**
   * 接管一条连接：独立解析器、独立状态、加入 peer 表。
   * 单独拆出来是为了能脱离 hyperswarm 做确定性的转发测试。
   */
  _attach(conn, peerInfo) {
    if (this._closed) {
      try { conn.destroy() } catch { /* ignore */ }
      return null
    }
    // 连接数上限：优先踢掉「既不是上游也不是下游」的、序号最小的那个
    if (this.conns.size >= MAX_PEERS) {
      const victim = this._pickVictim()
      if (victim) {
        this.logger_debug(`p2p peer limit hit, dropping ${victim}`)
        try { victim.destroy() } catch { /* ignore */ }
      } else {
        try { conn.destroy() } catch { /* ignore */ }
        return null
      }
    }

    this.conns.add(conn)
    /** 对端的 hyperswarm publicKey（32 字节）：候选交换就靠它让对方拨号 */
    const pk = this._peerPublicKey(conn, peerInfo)
    this.peers.set(conn, {
      id: null,
      pk,
      seq: 0,
      parentId: null,
      role: 'peer',
      hop: HOP_UNKNOWN,
      /** 对端自报序号的性质：0 = 连续进度，1 = bootstrap 水位（其下可能有洞） */
      seqKind: 0,
      /** 最近一次收到该对端**任何**帧的时刻（保活超时判定用） */
      at: Date.now(),
      /** 最近一次发出保活请求的时刻（0 = 没有未应答的保活） */
      pingAt: 0,
      /** 最近一次保活请求的 nonce（用来对 PONG） */
      pingNonce: null,
      /** 对端是否回应过保活（回应过才说明它支持这套协议，才允许超时回收） */
      pongSeen: false,
      /** 最近一次保活往返时延（ms） */
      rtt: 0,
      /** 对方的包序号连续几轮保活没动过（用于判断「卡住了，可以主动补」） */
      seqStuckRounds: 0,
      /** 上一轮看到的对方包序号（用来判断它有没有在推进） */
      lastSeqSeen: 0,
      /** 主动补齐已经推到的最大序号（避免重复推同一段） */
      fillPushedThrough: 0,
      /** 这条连接的对端是否**曾经作为候选**出现在我的候选池里（不代表是我拨的） */
      wasCandidate: false,
      /**
       * 这条连接是不是**我主动拨号**发起的。
       *
       * 口径：`dialedPks` 里登记着「我正在等这个 publicKey 连上来」，
       * 连接建立时消费掉一次（一次性归因）。
       * 残留归属歧义：拨号窗口内对方也可能**自己**发现了对方而反向连过来，
       * 这时会被算成「我拨的」——属于保守偏向（在拨号窗口内的连接都归我）。
       */
      dialedByMe: !!(pk && this.dialedPks.has(pk.toString('hex'))),
      order: ++connOrder,
      parser: new FrameParser(),
    })
    this.stats.peers = this.conns.size
    this.emit('peer', { conn, peerInfo })
    if (pk) this.peerByPub.set(pk.toString('hex'), conn)
    // 「我拨的」这个归因只兑现一次：同一条 publicKey 之后重连（走 DHT 常规发现）
    // 不该继续被算成主动拨号的成果。
    if (pk && this.dialedPks.has(pk.toString('hex'))) this.dialedPks.delete(pk.toString('hex'))

    const peer = this.peers.get(conn)
    peer.parser = new FrameParser()

    conn.on('data', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const frames = peer.parser.push(buf)
      for (const f of frames) {
        // 任何入站帧都算「对端还活着」
        peer.at = Date.now()
        this.stats.bytesIn += f.payload.byteLength
        this.stats.framesIn += 1
        try {
          this._handleFrame(conn, f)
        } catch (err) {
          this.emit('conn-error', err)
        }
      }
    })

    conn.on('close', () => {
      this.conns.delete(conn)
      this.peers.delete(conn)
      if (peer.pk) this.peerByPub.delete(peer.pk.toString('hex'))
      if (this.parent === conn) {
        // 上游断了 -> 我在树里的位置作废，重新选举。
        // hop 必须一起清成 HOP_UNKNOWN，否则「只接受更近的上游」的规则
        // 会让这个 peer 再也选不到新上游（永远没有比旧 hop 更近的了）。
        this.parent = null
        this.parentPeerId = null
        this.hop = HOP_UNKNOWN
        this._electParent()
      }
      this.children.delete(conn)
      this.pendingBootstrap.delete(conn)
      // 连接没了，之前基于它的计数归零集合也清掉（避免集合无限增长）
      this.candidateUpstreamConns.delete(conn)
      this.dialedUpstreamConns.delete(conn)
      this.candidateDownstreamConns.delete(conn)
      this.stats.peers = this.conns.size
      this.emit('peer-closed', peerInfo)
    })

    conn.on('error', (err) => this.emit('conn-error', err))

    // 先把自己的状态告诉对端：对端据此决定谁做上游
    this._sendState(conn)
    return peer
  }

  /** 连接数超限时挑一个「最没用」的连接踢掉 */
  _pickVictim() {
    const candidates = [...this.conns].filter((c) => {
      if (c === this.parent || this.children.has(c)) return false
      // 主播的连接不能踢：主播是整个房间唯一的数据源，
      // 把它踢掉等于让房间失去数据源（30 peer 实测里出现过主播被挤下线、
      // 全员拿不到数据的情况）。
      const p = this.peers.get(c)
      if (p && p.role === 'pub') return false
      return true
    })
    if (candidates.length === 0) return null
    // 踢「最没用」的：已经选了别的上游（对我来说是冗余路径）的先踢，
    // 其中离主播最远的（hop 大）优先；**还没发过 STATE 的（hop 未知）最后踢**——
    // 它可能马上就要进树，先踢它等于把刚建好的连接全抖掉。
    const hopKey = (c) => {
      const p = this.peers.get(c)
      return p && p.hop !== HOP_UNKNOWN ? p.hop : Number.MAX_SAFE_INTEGER
    }
    candidates.sort((a, b) => {
      const ka = hopKey(a)
      const kb = hopKey(b)
      if (ka !== kb) return kb - ka // hop 大的（离主播更远的）先踢，未知的排最后
      const pa = this.peers.get(a)
      const pb = this.peers.get(b)
      return (pa ? pa.seq : 0) - (pb ? pb.seq : 0)
    })
    return candidates[0]
  }

  logger_debug(msg) {
    this.emit('debug', msg)
  }

  /**
   * 发送「init 段 + 关键帧尾巴」的兜底包给某个 peer。
   * watermark = 这份数据覆盖到的包序号（对端据此把连续序号推进到 watermark）。
   */
  sendBootstrap(conn, bytes, watermark) {
    if (!bytes || bytes.byteLength === 0) return false
    const seq = watermark || this.outSeq
    const ok = this._writeFrame(conn, FRAME_MEDIA, FLAG_BOOTSTRAP, seq, bytes)
    if (ok) this.stats.bootstrapSent += 1
    return ok
  }

  /** 送一份媒体包进补发缓存（带接收时刻，供按时间淘汰） */
  _cachePut(seq, payload) {
    if (this.cache.has(seq)) return
    this.cache.set(seq, Buffer.from(payload))
    this.cacheOrder.push(seq)
    this.cacheTimes.set(seq, Date.now())
    this._pruneCache()
  }

  /** 记录收到过的补发帧序号（只留最近的一批，避免长时间运行内存无限增长） */
  _noteFillSeq(seq) {
    this.fillSeqs.add(seq)
    if (this.fillSeqs.size > 2048) {
      const it = this.fillSeqs.values()
      for (let i = 0; i < 512; i++) {
        const v = it.next()
        if (v.done) break
        this.fillSeqs.delete(v.value)
      }
    }
  }

  /** 写一帧到某条连接 */
  _writeFrame(conn, type, flags, seq, payload) {
    if (!conn || !this.conns.has(conn)) return false
    const frame = encodeFrame(type, flags, seq, payload)
    try {
      conn.write(frame)
      this.stats.bytesOut += frame.byteLength
      this.stats.framesOut += 1
      return true
    } catch (err) {
      this.emit('conn-error', err)
      return false
    }
  }

  /** 发送我的状态：最新序号 + 我的 peerId + 我选的 parent */
  /** 发送我的状态：最新序号 + 我的 peerId + 我选的 parent + 我的 hop */
  _sendState(conn) {
    const payload = Buffer.alloc(19)
    this.peerId.copy(payload, 0)
    if (this.parentPeerId) this.parentPeerId.copy(payload, 8)
    payload[16] = this.role === 'pub' ? 1 : 0
    payload.writeUInt16BE(this.hop === HOP_UNKNOWN ? HOP_UNKNOWN : this.hop, 17)
    this._writeFrame(conn, FRAME_STATE, 0, this.selfSeq, payload)
  }

  _handleFrame(conn, frame) {
    if (frame.type === FRAME_MEDIA) {
      this._handleMedia(conn, frame.flags, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_REQ) {
      const count = frame.payload.length >= 4 ? frame.payload.readUInt32BE(0) : 1
      const wantInit = frame.payload.length >= 5 ? frame.payload[4] === 1 : false
      this._handleReq(conn, Number(frame.seq), count, wantInit)
    } else if (frame.type === FRAME_STATE) {
      this._handleState(conn, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_PING) {
      this._handlePing(conn, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_PONG) {
      this._handlePong(conn, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_CANDIDATES) {
      this._handleCandidates(conn, frame.payload)
    }
  }

  /**
   * 选上游：**按「到主播的跳数（hop）」选**，这是唯一能保证「以主播为根的树」的口径。
   *
   * 为什么不用「序号」或「谁有上游」：
   *  - 「谁有上游」是**关系**，两边各算各的会互选成环
   *    （A 觉得「B 有上游所以 B 更好」、B 觉得「A 有上游所以 A 更好」→ A↔B 互选，
   *      30 peer 实测基线出现过 22 个环，环里的 peer 谁也拿不到直播数据）；
   *  - 「序号」在同一个房间里基本相同（大家收到的是同一串分片），区分度不足；
   *  - hop 是「到唯一数据源（主播）的距离」，沿上游方向严格递减：
   *    双方用同一条规则算，**不会互选成环**（A 选 B 要求 B.hop+1 < A.hop，
   *    B 选 A 要求 A.hop+1 < B.hop，两者不可能同时成立），
   *    所以树根必然是主播；选举与 STATE 到达之间的竞态另有兜底
   *    （见 _handleState：对端已把我当上游时，我不能同时是它的上游）。
   *
   * hop 由 STATE 帧携带（19 字节：peerId(8) + parentId(8) + role(1) + hop(2)）：
   * 主播是 0，选了上游之后自己是「上游 hop + 1」；
   * 还不知道自己位置时是 HOP_UNKNOWN（= 还没进树，不能选别人做上游）。
   */
  _electParent() {
    let best = null
    for (const [conn, p] of this.peers) {
      if (!p.id || p.id.length !== 8) continue
      if (Buffer.compare(p.id, this.peerId) === 0) continue
      // 对端已经选了我做上游 -> 它是我的下游，不能同时当我的上游
      if (p.parentId && this.peerId.equals(p.parentId)) continue
      const ch = p.role === 'pub' ? 0 : p.hop
      if (ch === HOP_UNKNOWN) continue // 还没进树的人不能当上游（否则可能互选成环）
      if (!best || ch < best.hop || (ch === best.hop && Buffer.compare(p.id, best.id) < 0)) {
        best = { conn, id: p.id, hop: ch }
      }
    }
    if (!best) return
    const newHop = best.hop + 1
    if (this.parent === best.conn) {
      // 上游没换，但上游的 hop 变了 -> 我自己的 hop 跟着变，要重新广播
      if (this.hop !== newHop) {
        this.hop = newHop
        this._broadcastState()
      }
      return
    }
    // 换上游只接受「严格更靠近主播」的上游：hop 严格递减 => 不可能成环
    if (this.parent && this.hop !== HOP_UNKNOWN && newHop >= this.hop) return
    if (this.parent) this.children.delete(this.parent)
    this.parent = best.conn
    this.parentPeerId = best.id
    this.hop = newHop
    // 候选连上的连接被选为上游 -> 候选交换真的接进了转发树
    // 口径：**独立连接数**（同一条连接来回换上游时只记一次），不是选举次数。
    const bestPeer = this.peers.get(best.conn)
    if (bestPeer && bestPeer.wasCandidate && !this.candidateUpstreamConns.has(best.conn)) {
      this.candidateUpstreamConns.add(best.conn)
      this.stats.candidateUpstream += 1
    }
    // 更严格的口径：**这条上游连接是我主动拨号**建起来的
    //（「候选交换带来了多少上游」只能用这个口径说）
    if (bestPeer && bestPeer.dialedByMe && !this.dialedUpstreamConns.has(best.conn)) {
      this.dialedUpstreamConns.add(best.conn)
      this.stats.dialedUpstream += 1
    }
    // 告诉对端「我选你做上游」：把 parentId 设成对端的 id
    this._sendState(best.conn)
    this._broadcastState()
  }

  /**
   * 收到对端状态：更新 peer 表 + 选上游/下游。
   *
   * 协议约定：STATE 里的 parentId = **我选的 parent 的 peerId**（不是我自己的 id）。
   * 于是「对端把 parentId 设成我」=> 对端选了我做上游 => 对端是我的下游。
   */
  _handleState(conn, theirSeq, payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    this._applyPeerState(conn, theirSeq, {
      peerId: buf.length >= 8 ? Buffer.from(buf.subarray(0, 8)) : null,
      parentId:
        buf.length >= 16 && buf.subarray(8, 16).some((b) => b !== 0)
          ? Buffer.from(buf.subarray(8, 16))
          : null,
      role: buf.length >= 17 && buf[16] === 1 ? 'pub' : 'peer',
      hop: buf.length >= 19 ? buf.readUInt16BE(17) : HOP_UNKNOWN,
      seqKind: 0,
    })
  }

  /**
   * 把对端自报的状态（包序号 / peerId / parentId / role / hop）写进 peer 表，
   * 并走一遍下游判定与上游选举。
   *
   * STATE 帧和保活帧（PING/PONG）**共用这一条路径**：
   * 保活把同一组字段带过来，所以直播空闲期对端状态也不会过期，
   * 上游选举不必等下一次 STATE。
   */
  _applyPeerState(conn, theirSeq, state) {
    const peer = this.peers.get(conn)
    if (!peer) return
    if (state.peerId && state.peerId.length === 8) peer.id = state.peerId
    peer.parentId = state.parentId || null
    peer.role = state.role === 'pub' ? 'pub' : 'peer'
    peer.hop = state.hop === undefined ? HOP_UNKNOWN : state.hop
    peer.seq = theirSeq
    // 对端自报的序号性质：0 = 连续进度，1 = bootstrap 水位（其下可能有洞）
    peer.seqKind = state.seqKind === 1 ? 1 : 0
    peer.at = Date.now()
    // 包序号同步的副产品：发现对方比我新（我落后了）——只记账，不在这里发请求，
    // 免得保活引发补发风暴（补发请求由既有的缺口路径统一管）。
    if (theirSeq > this.selfSeq + 1) this.stats.peerAhead += 1

    // 对端选了我做上游 -> 它是我的下游；否则我不再往它推（避免同一份数据走多条路径）
    if (peer.parentId && this.peerId.equals(peer.parentId)) {
      // 只在「**首次**成为下游」时记账：这个判断每个 STATE / PING / PONG 帧都会走到，
      // 按帧自增会把「连接数」放大成「帧数」。
      this.children.add(conn)
      // 候选连上的连接成了我的下游（对端把我当上游）-> 我在给它转发
      if (peer.wasCandidate && !this.candidateDownstreamConns.has(conn)) {
        this.candidateDownstreamConns.add(conn)
        this.stats.candidateDownstream += 1
      }
      if (this.parent === conn) {
        // 互选成环兜底：对端已经把我当上游，我就不能再当它的上游。
        // （hop 规则下这几乎不会发生，但选举与状态到达之间存在竞态，必须收口。）
        this.parent = null
        this.parentPeerId = null
        this.hop = HOP_UNKNOWN
      }
    } else {
      this.children.delete(conn)
    }

    // 上游选举（按 hop；主播是源头，不需要上游）
    if (this.role !== 'pub') this._electParent()

    // 媒体关系不足 -> 继续在 DHT 里找 peer
    if (this.mediaRelations() < MIN_MEDIA_RELATIONS && this.swarm) {
      try {
        this.swarm.flush()
      } catch {
        /* ignore */
      }
    }
  }

  _peerSeq(conn) {
    const p = this.peers.get(conn)
    return p ? p.seq : 0
  }

  /**
   * 收到媒体包。
   * FILL（补发）与 BOOTSTRAP（兜底）都不推进连续性；
   * 只有连续到达的包才会推进 selfSeq 并交给渲染层。
   */
  _handleMedia(conn, flags, seq, payload) {
    if (seq <= 0 && !(flags & FLAG_BOOTSTRAP)) return // 序号 0 只属于 bootstrap

    if (flags & FLAG_BOOTSTRAP) {
      // 兜底包先存下来：中继可以直接用它回答下游的 init 请求，
      // 不必每次都等上游再绕一圈。
      this.lastBootstrap = { seq, payload: Buffer.from(payload) }

      // 转发给还在等初始化的下游。
      // 注意：**不能因为我自己的 selfSeq 已经比它新就丢掉**——
      // 中继早就收到了更靠后的直播包，bootstrap 对它自己是「过期」的，
      // 但对落后的下游仍然是它唯一的续播手段（bootstrap 中继链就断在这里）。
      const targets = new Set()
      for (const child of [...this.pendingBootstrap]) targets.add(child)
      for (const child of [...this.children]) {
        const cp = this.peers.get(child)
        if (cp && (cp.seq === 0 || cp.seq < seq)) targets.add(child)
      }
      for (const t of targets) {
        if (!this.conns.has(t)) continue
        this._writeFrame(t, FRAME_MEDIA, FLAG_BOOTSTRAP, seq, payload)
        this.pendingBootstrap.delete(t)
      }

      // 兜底包是「另一段流的开头」，只能在真正需要重新起步时用。
      // 如果它的序号还不如我手上的新（迟到的旧 bootstrap），直接丢掉：
      //  - 覆盖 selfSeq 会让连续序号倒退，之后的直播包全被判成过期而停流；
      //  - 交给渲染层会让它无谓地重建 MediaSource，还会把两段流拼在一起。
      if (seq <= this.selfSeq) {
        this.stats.stale += 1
        return
      }
      this.stats.bootstrapRecv += 1
      this.recvHigh = Math.max(this.recvHigh, seq)
      this.selfSeq = seq
      // bootstrap 是「水位线」：它把连续序号直接推到 watermark，
      // watermark 以下的分片我并没有真的收到（内容还在洞里），
      // 所以这个序号性质要在保活里如实告诉对端。
      this.seqHasHoles = true
      this.emit('media', { seq, payload, flags, bootstrap: true })
      return
    }

    if (flags & FLAG_FILL) {
      // 补发包：进缓存 + 只往「还缺这个包」的下游转发。
      //
      // 这里不能无条件下游转发：补发包会在「上游↔下游」之间来回弹射，
      // 一次补发能放大成上万帧（多 peer 场景实测过），把带宽和 CPU 全吃掉。
      // 判据是下游**广播的序号**：对方的序号 >= 这个包的序号，说明人家已经有了。
      this._cachePut(seq, payload)
      this.stats.fillRecv += 1
      this._noteFillSeq(seq)
      this._advance()
      for (const conn of this._pushFillTargets(seq)) {
        this._writeFrame(conn, FRAME_MEDIA, FLAG_FILL, seq, payload)
        this.stats.relayed += 1
      }
      return
    }

    if (seq <= this.selfSeq) {
      this.stats.stale += 1 // 过期 / 重复
      return
    }

    this._cachePut(seq, payload)
    this.recvHigh = Math.max(this.recvHigh, seq)

    // 有缺口 -> 记下来并向上游要
    if (seq > this.selfSeq + 1) {
      this.stats.gaps += 1
      this._noteGap(this.selfSeq + 1)
    }

    this._advance()
    this._forward(seq, payload, flags, conn)
  }

  /** 把缓存里连续的包交给渲染层。
   *
   * 注意：交付之后**不**把缓存条目删掉——缓存的用途是回应下游的补发请求，
   * 删掉就等于中继节点没有能力替别人补包了。条目由时间/数量窗口淘汰。
   */
  _advance() {
    let advanced = false
    for (;;) {
      const next = this.selfSeq + 1
      const buf = this.cache.get(next)
      if (!buf) break
      this.selfSeq = next
      advanced = true
      this.emit('media', { seq: next, payload: buf, flags: 0, bootstrap: false })
    }
    // 序号推进后要让下游知道「我这边有更新的包了」，
    // 否则下游永远等不到被选中做上游（上游选举靠 hop，hop 变了要广播）。
    if (advanced) this._broadcastState()
    // 缺口补齐了 -> 取消等待
    if (this.reqFrom && this.selfSeq >= this.reqFrom) {
      this.reqFrom = 0
      this.gapSince = 0
      if (this.reqTimer) {
        clearTimeout(this.reqTimer)
        this.reqTimer = null
      }
    }
  }

  /** 把自己最新的序号广播给所有 peer（带节流，避免每包都发） */
  _broadcastState() {
    const now = Date.now()
    if (this._lastStateAt && now - this._lastStateAt < 200) {
      if (!this._statePending) {
        this._statePending = true
        this._stateTimer = setTimeout(() => {
          this._statePending = false
          this._stateTimer = null
          this._broadcastState()
        }, 220)
        if (this._stateTimer.unref) this._stateTimer.unref()
      }
      return
    }
    this._lastStateAt = now
    for (const conn of this.conns) this._sendState(conn)
  }

  /** 记录缺口并（合并后）向上游发 REQ */
  _noteGap(from) {
    if (!this.reqFrom || this.reqFrom > from) this.reqFrom = from
    if (!this.gapSince) this.gapSince = Date.now()
    if (this.reqTimer) return
    this.reqTimer = setTimeout(() => {
      this.reqTimer = null
      const want = this.reqFrom
      if (!want || want <= this.selfSeq) {
        this.reqFrom = 0
        return
      }
      // 缺口太久补不上 -> 改要 bootstrap（init 段 + 关键帧尾巴）
      if (this.gapSince && Date.now() - this.gapSince > GAP_TIMEOUT_MS) {
        this._requestBootstrap()
        return
      }
      this._sendReq(this._upstreamForRequest(), want, 16, false)
    }, REQ_DEBOUNCE_MS)
    if (this.reqTimer.unref) this.reqTimer.unref()
  }

  /** 向上游请求：wantSeq 起 count 个包；wantInit=true 表示要 init + 关键帧尾巴 */
  _sendReq(conn, wantSeq, count, wantInit) {
    if (!conn || !this.conns.has(conn)) return false
    const payload = Buffer.alloc(5)
    payload.writeUInt32BE(Math.max(1, count), 0)
    payload[4] = wantInit ? 1 : 0
    return this._writeFrame(conn, FRAME_REQ, 0, wantSeq, payload)
  }

  /** 找一个「比我新」的 peer 作为索要对象（没有上游时退化用它） */
  _upstreamForRequest() {
    if (this.parent && this.conns.has(this.parent)) return this.parent
    let best = null
    let bestSeq = -1
    for (const conn of this.conns) {
      const p = this.peers.get(conn)
      if (!p) continue
      if (p.seq > bestSeq) {
        bestSeq = p.seq
        best = conn
      }
    }
    return best
  }

  /** 向上游要 bootstrap */
  _requestBootstrap() {
    this.reqFrom = 0
    this.gapSince = 0
    const targets = []
    if (this.parent && this.conns.has(this.parent)) targets.push(this.parent)
    // 兜底：也向「更靠近主播」的 peer 要（它们更可能把 bootstrap 一路传下来）。
    // 上游可能在恢复瞬间还没选好，只死等上游会把这一轮恢复直接废掉。
    for (const [conn, p] of this.peers) {
      if (targets.length >= 3) break
      if (targets.includes(conn)) continue
      if (p.role === 'pub') {
        targets.push(conn)
        break
      }
      if (p.hop !== HOP_UNKNOWN && this.hop !== HOP_UNKNOWN && p.hop < this.hop) {
        targets.push(conn)
      }
    }
    if (!targets.length) {
      for (const conn of this.conns) {
        targets.push(conn)
        break
      }
    }
    for (const t of targets) this._sendReq(t, 0, 1, true)
  }

  /** 收到 REQ：先从缓存满足，不够就往上游要 */
  _handleReq(conn, wantSeq, count, wantInit) {
    if (wantInit) {
      // 只有主播能给出「init 段 + 关键帧尾巴」；中继把请求往上游转
      if (this.role === 'pub') {
        const boot = this.getBootstrap ? this.getBootstrap() : null
        if (boot && boot.bytes && boot.bytes.byteLength > 0) {
          this._writeFrame(conn, FRAME_MEDIA, FLAG_BOOTSTRAP, boot.watermark || this.outSeq, boot.bytes)
          this.stats.bootstrapSent += 1
        }
        return
      }
      // 中继：
      //  1) **登记请求方** —— 上游的 bootstrap 到达时要靠这份登记继续往下传，
      //     否则中继链在第一跳就断掉（请求方永远等不到 bootstrap）；
      //  2) 自己手上正好有新鲜的 bootstrap 就直接给它（省掉一圈往返）。
      this.pendingBootstrap.add(conn)
      if (this.lastBootstrap && this.lastBootstrap.seq >= this.selfSeq) {
        this._writeFrame(conn, FRAME_MEDIA, FLAG_BOOTSTRAP, this.lastBootstrap.seq, this.lastBootstrap.payload)
        this.stats.bootstrapSent += 1
        this.pendingBootstrap.delete(conn)
        return
      }
      if (this.parent) {
        this._sendReq(this.parent, wantSeq, count, true)
      }
      return
    }

    let served = 0
    for (let i = 0; i < count; i++) {
      const s = wantSeq + i
      const buf = this.cache.get(s)
      if (!buf) break
      this._writeFrame(conn, FRAME_MEDIA, FLAG_FILL, s, buf)
      this.stats.filled += 1
      served += 1
    }
    if (served < count && this.parent) {
      this._sendReq(this.parent, wantSeq + served, count - served, false)
    }
  }

  /** 把收到的包转发给下游 */
  _forward(seq, payload, flags, sourceConn) {
    for (const conn of this._pushTargets()) {
      // 不把包原路退回发送方：否则「上游收到的包 → 又推回上游」，
      // 上游再转发给其它下游，形成扇出放大。
      if (sourceConn && conn === sourceConn) continue
      this._writeFrame(conn, FRAME_MEDIA, flags, seq, payload)
      this.stats.relayed += 1
    }
  }

  /** 补发包的下游集合：只推给「还没拿到这个序号」的下游。 */
  _pushFillTargets(seq) {
    const out = []
    for (const conn of this._pushTargets()) {
      const p = this.peers.get(conn)
      if (!p) continue
      if (p.seq >= seq) continue // 对方已经有这个包了
      out.push(conn)
    }
    return out
  }

  /** 下游集合：只推给「没选别人做上游、且序号不比我新」的 peer。
   *
   * 规则对应设计里的「package number 大的向 package number 小的推送」：
   *  - 对方序号比我小 -> 它落后于我，我推给它；
   *  - 对方序号比我大 -> 它应该做我的上游，我不推；
   *  - 对方已经选了别的上游 -> 不推，避免同一份数据走多条路径。
   */
  _pushTargets() {
    const out = []
    for (const conn of this.conns) {
      const p = this.peers.get(conn)
      if (!p) continue
      if (p.parentId && !this.peerId.equals(p.parentId)) continue
      if (p.seq > this.selfSeq) continue
      out.push(conn)
    }
    return out
  }

  /**
   * 主播发布一个媒体分片：分配包序号（房间级全局递增），进缓存，推给下游。
   * @returns {{seq:number, sent:number}}
   */
  /**
   * 切换角色。变成主播后：自己就是源头（不需要上游），并把角色告诉所有 peer，
   * 这样别人会立刻选我当上游。
   */
  setRole(role) {
    const next = role === 'pub' ? 'pub' : 'peer'
    if (this.role === next) return
    this.role = next
    if (next === 'pub') {
      this.parent = null
      this.parentPeerId = null
      this.hop = 0 // 主播是树根
      this.children.clear()
      this.seqHasHoles = false // 主播自己分配序号，不存在洞
    } else {
      this.hop = HOP_UNKNOWN
    }
    for (const conn of this.conns) this._sendState(conn)
  }

  publishMedia(data) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const wasPublisher = this.role === 'pub'
    const seq = ++this.outSeq
    this.selfSeq = seq
    this.recvHigh = seq
    this._cachePut(seq, payload)
    // 第一次发布时切到主播角色：广播 STATE（带最新序号），
    // 下游据此立刻改选我当上游。
    if (!wasPublisher) this.setRole('pub')
    let sent = 0
    for (const conn of this._pushTargets()) {
      if (this._writeFrame(conn, FRAME_MEDIA, 0, seq, payload)) sent += 1
    }
    this.stats.published += 1
    if (wasPublisher) {
      // 主播序号在涨，下游要靠它来选上游，节流广播一下
      this._broadcastState()
    }
    return { seq, sent }
  }

  /** 淘汰过期的补发缓存：先按时间，再按数量 */
  _pruneCache() {
    const now = Date.now()
    for (const s of [...this.cacheOrder]) {
      const t = this.cacheTimes.get(s)
      if (t === undefined) continue
      if (now - t <= CACHE_MAX_AGE_MS) break // cacheOrder 是插入顺序，后面更新的更年轻
      this.cache.delete(s)
      this.cacheTimes.delete(s)
      const idx = this.cacheOrder.indexOf(s)
      if (idx >= 0) this.cacheOrder.splice(idx, 1)
    }
    while (this.cacheOrder.length > CACHE_MAX_PACKETS) {
      const s = this.cacheOrder.shift()
      this.cache.delete(s)
      this.cacheTimes.delete(s)
    }
  }

  /** 离开 topic 并释放资源 */
  async stop() {
    this._closed = true
    if (this.roomDiag) this.roomDiag.stopHeartbeat()
    // 先撤候选池（在 swarm 还活着的时候撤，撤干净 hypersarm 就不会再去重试这些候选）
    this._clearCandidates()
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer)
      this.discoveryTimer = null
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    if (this.reqTimer) {
      clearTimeout(this.reqTimer)
      this.reqTimer = null
    }
    try {
      if (this.swarm) await this.swarm.leave(this.topic)
    } catch { /* ignore */ }
    if (this.swarm) {
      if (this.ownsDht) {
        try {
          await this.swarm.destroy()
        } catch { /* ignore */ }
      } else {
        // 共享 DHT 时**不能**用 swarm.destroy()：
        // hyperswarm 的 destroy 会连带 `await this.dht.destroy({force})`，
        // 把同一进程里其它房间共用的 DHT 一起打死（见 p2p-hub 的 _ensureDht）。
        // 这里只关掉本房间的 DHT server 与连接，共享 DHT 留给它的持有者销毁。
        try {
          await this.swarm.server.close()
        } catch { /* ignore */ }
        for (const conn of [...(this.swarm.connections || [])]) {
          try {
            conn.destroy()
          } catch { /* ignore */ }
        }
        this.swarm.suspended = true
        this.swarm.destroyed = true
      }
    }
    try {
      if (this.dht && this.ownsDht) await this.dht.destroy()
    } catch { /* ignore */ }
    this.conns.clear()
    this.peers.clear()
    this.children.clear()
    this.parent = null
    this.cache.clear()
    this.cacheOrder = []
    this._clearCandidates()
    this.peerByPub.clear()
    this.stats.peers = 0
  }
}

module.exports = {
  P2PRoom,
  topicForRoom,
  splitRoomCode,
  parseBootstrap,
  publicBootstrapNodes,
  FRAME_MEDIA,
  FRAME_REQ,
  FRAME_STATE,
  FRAME_PING,
  FRAME_PONG,
  FRAME_CANDIDATES,
  FRAME_HEADER,
  FLAG_FILL,
  FLAG_BOOTSTRAP,
  MAX_PEERS,
  MIN_MEDIA_RELATIONS,
  CACHE_MAX_PACKETS,
  CACHE_MAX_AGE_MS,
  KEEPALIVE_INTERVAL_MS,
  PEER_TIMEOUT_MS,
  CANDIDATE_ENTRY_LEN,
  CANDIDATES_PER_FRAME,
  CANDIDATE_POOL_MAX,
  CANDIDATE_TTL_MS,
  CANDIDATE_MAX_ATTEMPTS,
  encodeFrame,
  FrameParser,
}
