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
//                     payload = peerId(8) | parentId(8) | role(1)
//
// 包序号是**房间级全局有序**的：只有主播分配序号，转发链上原样传递，
// 所以任意两个 peer 都能比较序号、判断连续性、判断是否过期。
//
// ── 树形转发 ──────────────────────────────────────────────
// 每个 peer 只有一个上游（parent = 与我相连且序号最大的那个），
// 可以有多个下游（child）。数据只从序号大的流向序号小的。
// 序号严格递减 => 不可能成环，也不需要额外的 hop 计数。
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

/** 帧类型 */
const FRAME_MEDIA = 0x01
const FRAME_REQ = 0x02
const FRAME_STATE = 0x03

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
    this.swarm = null
    this.dht = opts.dht || null
    this.ownsDht = !opts.dht
    this.conns = new Set()
    this.peers = new Map() // conn -> { id, seq, parentId, role, at, parser }
    this.peerId = crypto.randomBytes(8)
    this.parent = null // 上游连接
    this.parentPeerId = null
    this.children = new Set() // 下游连接
    /** 已连续收到的最大序号（0 = 只有 init 或什么都没有） */
    this.selfSeq = 0
    /** 见过的最大序号 */
    this.recvHigh = 0
    /** 主播侧的下一个序号 */
    this.outSeq = 0
    /** 补发缓存：seq -> Buffer */
    this.cache = new Map()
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
      bootstrapSent: 0,
      bootstrapRecv: 0,
    }
    this._closed = false
  }

  /** 加入 topic，开始发现 peer */
  async start() {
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
    this.swarm = new Hyperswarm({ dht: this.dht })

    this.swarm.on('connection', (conn, peerInfo) => this._onConnection(conn, peerInfo))
    this.swarm.on('peer-add', (peer) => this.emit('peer-add', peer))
    this.swarm.on('peer-remove', (peer) => this.emit('peer-remove', peer))

    await this.swarm.join(this.topic)
    this.swarm.flush()
    this.emit('ready', this)
    this._startDiscovery()
    return this
  }

  /**
   * 定期在 DHT 里补 peer：媒体关系（上游 + 下游）不足 MIN_MEDIA_RELATIONS 时
   * 主动 flush 一次，让 hyperswarm 去发现更多同 topic 的 peer。
   */
  _startDiscovery() {
    if (this.discoveryTimer) return
    this.discoveryTimer = setInterval(() => {
      if (this._closed || !this.swarm) return
      if (this.mediaRelations() >= MIN_MEDIA_RELATIONS) return
      try {
        this.swarm.flush()
      } catch (err) {
        this.emit('conn-error', err)
      }
    }, 2000)
    if (this.discoveryTimer.unref) this.discoveryTimer.unref()
  }

  /** 媒体关系数：上游(0/1) + 下游（我正在喂的那些 peer） */
  mediaRelations() {
    return (this.parent ? 1 : 0) + this._pushTargets().length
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
      relations: this.mediaRelations(),
      peerStates: [...this.peers.values()].map((p) => ({
        id: p.id ? p.id.toString('hex') : null,
        seq: p.seq,
        parentId: p.parentId ? p.parentId.toString('hex') : null,
        role: p.role,
      })),
      stats: { ...this.stats },
    }
  }

  _onConnection(conn, peerInfo) {
    this._attach(conn, peerInfo)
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
    this.peers.set(conn, {
      id: null,
      seq: 0,
      parentId: null,
      role: 'peer',
      at: Date.now(),
      order: ++connOrder,
      parser: new FrameParser(),
    })
    this.stats.peers = this.conns.size
    this.emit('peer', { conn, peerInfo })

    const peer = this.peers.get(conn)
    peer.parser = new FrameParser()

    conn.on('data', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const frames = peer.parser.push(buf)
      for (const f of frames) {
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
      if (this.parent === conn) {
        this.parent = null
        this.parentPeerId = null
      }
      this.children.delete(conn)
      this.pendingBootstrap.delete(conn)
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
    const candidates = [...this.conns].filter((c) => c !== this.parent && !this.children.has(c))
    if (candidates.length === 0) return null
    candidates.sort((a, b) => {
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
  _sendState(conn) {
    const payload = Buffer.alloc(17)
    this.peerId.copy(payload, 0)
    if (this.parentPeerId) this.parentPeerId.copy(payload, 8)
    payload[16] = this.role === 'pub' ? 1 : 0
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
    }
  }

  /**
   * 上游选举的比较：谁更适合做我的上游。
   * 优先级：主播 > 序号更大 > 建连更早 > peerId 更小（最后这条保证不会出现互选成环）。
   */
  _betterParent(cand, cur) {
    if (!cand) return false
    if (!cur) {
      // 还没有上游：对方不能比我旧（否则我该做它的上游）
      return cand.role === 'pub' || cand.seq >= this.selfSeq
    }
    if (cand.role !== cur.role) return cand.role === 'pub'
    if (cand.seq !== cur.seq) return cand.seq > cur.seq
    if (cand.order !== cur.order) return cand.order < cur.order
    if (!cand.id || !cur.id) return false
    return Buffer.compare(cand.id, cur.id) < 0
  }

  /**
   * 收到对端状态：更新 peer 表 + 选上游/下游。
   *
   * 协议约定：STATE 里的 parentId = **我选的 parent 的 peerId**（不是我自己的 id）。
   * 于是「对端把 parentId 设成我」=> 对端选了我做上游 => 对端是我的下游。
   */
  _handleState(conn, theirSeq, payload) {
    const peer = this.peers.get(conn)
    if (!peer) return
    peer.id = payload.length >= 8 ? Buffer.from(payload.subarray(0, 8)) : null
    peer.parentId = payload.length >= 16 && payload.subarray(8, 16).some((b) => b !== 0)
      ? Buffer.from(payload.subarray(8, 16))
      : null
    peer.role = payload.length >= 17 && payload[16] === 1 ? 'pub' : 'peer'
    peer.seq = theirSeq
    peer.at = Date.now()

    // 对端选了我做上游 -> 它是我的下游
    if (peer.parentId && this.peerId.equals(peer.parentId)) {
      this.children.add(conn)
      this.pendingBootstrap.delete(conn)
    } else if (peer.parentId) {
      // 对端选了别的上游 -> 我不再往它推（避免同一份数据走多条路径）
      this.children.delete(conn)
    }

    // 上游选举（主播不会被选成别人的上游，它自己是源头）
    if (this.role !== 'pub' && peer.id && peer.id.length === 8 && !this.children.has(conn)) {
      const cur = this.parent ? this.peers.get(this.parent) : null
      if (this._betterParent(peer, cur)) {
        if (this.parent && this.parent !== conn) this.children.delete(this.parent)
        this.parent = conn
        this.parentPeerId = peer.id
        // 告诉对端「我选你做上游」：把 parentId 设成对端的 id
        this._sendState(conn)
      }
    }

    // 媒体关系不足 -> 继续在 DHT 里找 peer
    if (this.mediaRelations() < MIN_MEDIA_RELATIONS && this.swarm) {
      try { this.swarm.flush() } catch { /* ignore */ }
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
      // 把 bootstrap 转发给还在等初始化的下游
      for (const child of [...this.children]) {
        const cp = this.peers.get(child)
        if (cp && (cp.seq === 0 || this.pendingBootstrap.has(child))) {
          this._writeFrame(child, FRAME_MEDIA, FLAG_BOOTSTRAP, seq, payload)
          this.pendingBootstrap.delete(child)
        }
      }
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
    // 否则下游永远等不到被选中做上游（选举靠比较序号）。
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
    if (this.parent) {
      this._sendReq(this.parent, 0, 1, true)
      return
    }
    // 没有上游 -> 看看能不能直接从别的 peer 要
    for (const conn of this.conns) {
      if (conn === this.parent) continue
      const p = this.peers.get(conn)
      if (p && p.seq > this.selfSeq) {
        this._sendReq(conn, 0, 1, true)
        return
      }
    }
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
      if (this.parent) {
        this._sendReq(this.parent, wantSeq, count, true)
        return
      }
      // 中继且没有上游：把它加进「等 bootstrap」名单，主播的 bootstrap 到达时会转发
      this.pendingBootstrap.add(conn)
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
      this.children.clear()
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
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer)
      this.discoveryTimer = null
    }
    if (this.reqTimer) {
      clearTimeout(this.reqTimer)
      this.reqTimer = null
    }
    try {
      if (this.swarm) await this.swarm.leave(this.topic)
    } catch { /* ignore */ }
    try {
      if (this.swarm) await this.swarm.destroy()
    } catch { /* ignore */ }
    try {
      if (this.dht && this.ownsDht) await this.dht.destroy()
    } catch { /* ignore */ }
    this.conns.clear()
    this.peers.clear()
    this.children.clear()
    this.parent = null
    this.cache.clear()
    this.cacheOrder = []
    this.stats.peers = 0
  }
}

module.exports = {
  P2PRoom,
  topicForRoom,
  splitRoomCode,
  parseBootstrap,
  FRAME_MEDIA,
  FRAME_REQ,
  FRAME_STATE,
  FRAME_HEADER,
  FLAG_FILL,
  FLAG_BOOTSTRAP,
  MAX_PEERS,
  MIN_MEDIA_RELATIONS,
  CACHE_MAX_PACKETS,
  CACHE_MAX_AGE_MS,
  encodeFrame,
  FrameParser,
}
