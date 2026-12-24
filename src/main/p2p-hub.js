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

const { P2PRoom } = require('./p2p')
const { WebMFramer } = require('./webm')

const noop = () => {}

/** roomId -> { room:P2PRoom, framer:WebMFramer, subscribers:Set<webContents> } */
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
  }

  /** 全进程共享的 DHT（懒创建） */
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
        const dht = new HyperDHT(dhtOpts)
        dht.on('nat-update', (host, port) =>
          this.logger.info(`p2p nat-update host=${host} port=${port}`)
        )
        this.dht = dht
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

  /** 取（必要时创建）一个房间并开始加入 topic */
  async _room(roomId) {
    let entry = this.rooms.get(roomId)
    if (entry) {
      // 可能正在创建中，等它建好
      if (entry.ready) await entry.ready
      return entry
    }

    // 先把占位 entry 放进 map，避免并发调用各建一个房间
    entry = { room: null, framer: new WebMFramer(), subscribers: new Set(), ready: null }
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
      role: 'peer'
    })
    entry.room = room

    room.on('ready', () => {
      this.logger.info(`p2p room ready id=${roomId} topic=${room.topic.toString('hex').slice(0, 16)}`)
    })

    room.on('peer', ({ conn, peerInfo }) => {
      const id = peerInfo && peerInfo.id ? peerInfo.id.toString('hex').slice(0, 16) : '?'
      this.logger.info(`p2p peer connected room=${roomId} peer=${id}`)

      // 迟到加入：补发初始化段 + 关键帧尾巴（只发给这一个 peer）
      // 注意：framer 里没有 init 说明本机还没开播过，不需要补发。
      const init = entry.framer.initSegment
      if (init) {
        room.sendToPeer(conn, init)
        this.logger.info(`p2p sent init segment room=${roomId} peer=${id} (${init.byteLength} B)`)
      }
      const tail = entry.framer.lateJoinTail()
      if (tail && tail.byteLength > 0) {
        room.sendToPeer(conn, tail)
        this.logger.info(`p2p sent live tail room=${roomId} peer=${id} (${tail.byteLength} B)`)
      }
    })

    room.on('peer-closed', (peerInfo) => {
      const id = peerInfo && peerInfo.id ? peerInfo.id.toString('hex').slice(0, 16) : '?'
      this.logger.info(`p2p peer closed room=${roomId} peer=${id}`)
    })

    room.on('conn-error', (err) => {
      this.logger.warn(`p2p conn error room=${roomId}: ${err.message}`)
    })

    // 远端来的媒体分片 -> 转发给本房间的订阅者（渲染层）
    room.on('media', (payload) => {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
      for (const wc of entry.subscribers) {
        try {
          wc.send('P2P_MEDIA', { roomId, data: buf })
        } catch (err) {
          this.logger.warn(`p2p forward failed room=${roomId}: ${err.message}`)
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
   * @returns {number} 写出的连接数
   */
  async publish(roomId, data) {
    const entry = await this._room(roomId)
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    // framer 与广播必须同步：framer 里记的是「已经广播出去」的字节，
    // 这样迟到者拿到的 tail 才不会和新分片重叠。
    entry.framer.push(buf)
    const sent = entry.room.broadcastMedia(buf)
    this.forward(roomId, buf)
    this.logger.debug(`p2p publish room=${roomId} ${buf.byteLength} B -> ${sent} peer(s)`)
    return sent
  }

  /** 房间诊断信息 */
  diagnostics(roomId) {
    const entry = this.rooms.get(roomId)
    if (!entry || !entry.room) return null
    return {
      ...entry.room.diagnostics(),
      subscribers: entry.subscribers.size,
      initBytes: entry.framer.initSegment ? entry.framer.initSegment.byteLength : 0,
      clusters: entry.framer.clusters.length,
      keyframes: entry.framer.clusters.filter((c) => c.keyframe).length
    }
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
  }
}

module.exports = { P2PHub }
