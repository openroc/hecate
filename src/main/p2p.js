'use strict'
//
// P2P 直播层：hyperswarm + hyperdht
//
// 房间号 -> topic（sha256(roomId) 的 32 字节）；
// 主进程加入 topic 后，hyperswarm 通过 hyperdht 发现同 topic 的 peer 并
// 直接 hole punching 建连（不经任何 http/flv 服务），我们就在这些
// connection 上直接广播媒体分片。
//
// 帧格式（长度前缀，因为 hyperswarm 的 connection 是字节流，
// 一次 data 事件可能合并多帧、也可能把一帧劈开）：
//   1 字节类型 + 4 字节 uint32BE 长度 + 负载
//   0x01 = 媒体分片
//
// 说明：公共 DHT（bootstrap.hyperdht.io）在部分网络里解析/连通不了，
// 所以 bootstrap 节点做成可配置：HECATE_DHT_BOOTSTRAP=host:port[,host:port]
// 局域网内可以自建一个 bootstrap 节点（见 scripts/dht-node.js）。
//

const crypto = require('crypto')
const { EventEmitter } = require('events')

const Hyperswarm = require('hyperswarm')
const HyperDHT = require('hyperdht')

/** 媒体帧类型 */
const FRAME_MEDIA = 0x01

/** 帧头长度：1 字节类型 + 4 字节长度 */
const FRAME_HEADER = 5

/** 编码一帧：type + uint32BE(len) + payload */
function encodeFrame(type, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || [])
  const frame = Buffer.allocUnsafe(FRAME_HEADER + body.byteLength)
  frame[0] = type
  frame.writeUInt32BE(body.byteLength, 1)
  body.copy(frame, FRAME_HEADER)
  return frame
}

/**
 * 帧解析器：把字节流切成完整帧。
 * push() 返回**本次新增**的帧（不是历史累积），否则调用方会重复消费旧帧。
 */
class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0)
    this.frames = []
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return this.frames
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    const out = []
    for (;;) {
      if (this.buf.length < FRAME_HEADER) break
      const type = this.buf[0]
      const len = this.buf.readUInt32BE(1)
      if (this.buf.length < FRAME_HEADER + len) break
      out.push({ type, payload: this.buf.subarray(FRAME_HEADER, FRAME_HEADER + len) })
      this.buf = this.buf.subarray(FRAME_HEADER + len)
    }
    this.frames = out
    return out
  }
}

/** 房间号 -> topic */
function topicForRoom(roomId) {
  return crypto.createHash('sha256').update(String(roomId)).digest()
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

class P2PRoom extends EventEmitter {
  /**
   * @param {string} roomId 房间号
   * @param {object} [opts]
   * @param {Array<{host:string,port:number}>} [opts.bootstrap] DHT 引导节点
   * @param {'pub'|'sub'|'peer'} [opts.role] pub 只发，sub 只收
   * @param {number} [opts.dhtPort] 本节点 DHT 的 UDP 端口（局域网内必须与其它节点错开）
   * @param {boolean} [opts.firewalled] 默认 false：局域网内节点直连可达，声明为非 firewalled
   * @param {boolean} [opts.ephemeral] 默认 false：持久节点地址稳定，便于对端定位
   * @param {string} [opts.host] 绑定的网卡地址
   * @param {import('hyperdht')} [opts.dht] 复用外部已建好的 DHT 实例（同一进程多房间共享，
   *        否则每个房间都会去绑同一个 UDP 端口而 EADDRINUSE）
   */
  constructor(roomId, opts = {}) {
    super()
    this.roomId = String(roomId)
    this.topic = topicForRoom(roomId)
    this.bootstrap =
      opts.bootstrap || parseBootstrap(process.env.HECATE_DHT_BOOTSTRAP || '')
    this.role = opts.role || 'peer'
    // 只有 pub/peer 角色能往外发；sub 只收
    this.canPublish = this.role !== 'sub'
    this.dhtPort = opts.dhtPort || 0
    this.firewalled = opts.firewalled === undefined ? false : !!opts.firewalled
    this.ephemeral = opts.ephemeral === undefined ? false : !!opts.ephemeral
    this.host = opts.host || ''
    this.swarm = null
    // 外部传入的 DHT 由调用方负责销毁，本类不接管
    this.dht = opts.dht || null
    this.ownsDht = !opts.dht
    this.conns = new Set()
    this.parser = new FrameParser()
    this.stats = { bytesIn: 0, bytesOut: 0, peers: 0, framesOut: 0, framesIn: 0 }
    this._closed = false
  }

  /** 加入 topic，开始发现 peer */
  async start() {
    if (!this.dht) {
      const dhtOpts = {
        // 局域网场景：节点彼此直连可达，声明自己不是 firewalled，
        // 否则 hyperdht 会走 hole punch 分支，在自建拓扑里没有 relay 可用而超时。
        firewalled: this.firewalled,
        ephemeral: this.ephemeral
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
    // 立刻开始发现，不必等下一轮
    this.swarm.flush()
    this.emit('ready', this)
    return this
  }

  /**
   * DHT 状态快照：排查建连问题时用。
   * remoteAddress 为 null 表示本节点还没学到自己在网络里的真实地址，
   * 此时对端会认为本节点是 firewalled 而走 hole punch。
   */
  diagnostics() {
    const dht = this.dht
    if (!dht) return null
    const addr = (sock) => {
      if (!sock) return null
      const a = sock.address()
      return a ? { host: a.address, port: a.port } : null
    }
    return {
      firewalled: dht.firewalled,
      ephemeral: dht.ephemeral,
      natHost: dht.host,
      natPort: dht.port,
      remoteAddress: dht.remoteAddress(),
      serverSocket: addr(dht.io.serverSocket),
      clientSocket: addr(dht.io.clientSocket),
      punches: dht.stats.punches,
      bootstrapped: dht.bootstrapped,
      swarmPeers: this.swarm ? this.swarm.peers.size : 0,
      conns: this.conns.size
    }
  }

  _onConnection(conn, peerInfo) {
    if (this._closed) {
      try { conn.destroy() } catch { /* ignore */ }
      return
    }
    this.conns.add(conn)
    this.stats.peers = this.conns.size
    this.emit('peer', { conn, peerInfo })

    conn.on('data', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const frames = this.parser.push(buf)
      for (const f of frames) {
        this.stats.bytesIn += f.payload.byteLength
        this.stats.framesIn += 1
        if (f.type === FRAME_MEDIA) this.emit('media', f.payload)
        else this.emit('frame', f)
      }
    })

    conn.on('close', () => {
      this.conns.delete(conn)
      this.stats.peers = this.conns.size
      this.emit('peer-closed', peerInfo)
    })

    conn.on('error', (err) => this.emit('conn-error', err))
  }

  /**
   * 把媒体分片广播给所有已直连的 peer。
   * @returns {number} 实际写入的连接数
   */
  broadcastMedia(data) {
    if (!this.canPublish) return 0
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const frame = encodeFrame(FRAME_MEDIA, payload)

    let sent = 0
    for (const conn of this.conns) {
      try {
        conn.write(frame)
        sent += 1
      } catch (err) {
        this.emit('conn-error', err)
      }
    }
    this.stats.bytesOut += frame.byteLength * sent
    this.stats.framesOut += sent
    return sent
  }

  /**
   * 只发给某一个 peer（用于给迟到加入者补发初始化段 + 关键帧尾巴）。
   * @returns {boolean} 是否写入成功
   */
  sendToPeer(conn, data) {
    if (!this.canPublish) return false
    if (!conn || !this.conns.has(conn)) return false
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
    try {
      conn.write(encodeFrame(FRAME_MEDIA, payload))
      this.stats.bytesOut += payload.byteLength + FRAME_HEADER
      this.stats.framesOut += 1
      return true
    } catch (err) {
      this.emit('conn-error', err)
      return false
    }
  }

  /** 离开 topic 并释放资源 */
  async stop() {
    this._closed = true
    try {
      if (this.swarm) await this.swarm.leave(this.topic)
    } catch { /* ignore */ }
    try {
      if (this.swarm) await this.swarm.destroy()
    } catch { /* ignore */ }
    try {
      // 共享的 DHT 由创建者负责销毁
      if (this.dht && this.ownsDht) await this.dht.destroy()
    } catch { /* ignore */ }
    this.conns.clear()
    this.stats.peers = 0
  }
}

module.exports = { P2PRoom, topicForRoom, parseBootstrap, FRAME_MEDIA, FRAME_HEADER, encodeFrame, FrameParser }
