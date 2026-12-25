'use strict'
//
// P2P 诊断插桩（默认关闭，HECATE_P2P_DIAG=1 时启用）。
//
// 目的：把「加入一个房间」拆成可测的分阶段耗时，用来定位
// 「跨机加入 ~10 s」到底花在哪一段：
//
//   ① DHT 查询   ：announce / lookup / lookupAndUnannounce / findPeer（发出 -> 查询结束）
//   ② 发现       ：DHT 把对端的 announce 记录交回给 hyperswarm（swarm._handlePeer）
//   ③ 建连       ：dht.connect（发起 -> 成功/失败）-> 连接建立（peer connected）
//
// 口径（重要）：
//   - 所有耗时都在**同一份日志内**相减（同一个进程的时间戳），
//     不跨文件相减，所以两台机器 ~6 s 的时钟偏差不会污染结果；
//   - 判定只看时间戳顺序与差值，不据此断言任何机制。
//
// 实现约束（别踩坑，都是实测踩过的）：
//   1) dht.announce/lookup/findPeer 返回的是 dht-rpc 的 **Query**，
//      它继承自 Node 的 Readable 流。hyperswarm 的 peer-discovery.js
//      直接 `for await (const data of query)` 消费它。
//      => 给它挂 `'data'` 监听会把流推进 flowing 模式，
//         `for await` 就再也收不到数据 —— **整个 peer 发现会被静默打断**。
//      => 调 `query.finished()` 也不行：它内部会 `this.resume()`，同样破坏消费。
//      所以这里只挂 `'end'`（不消费数据、不改变流状态），并在注释里记下这个坑。
//   2) dht.connect 返回 Promise，包装后**仍然返回同一个 Promise**。
//   3) 同一个 DHT 可能被多个房间共享（见 p2p-hub），
//      所以包装是幂等的（用 `__hecateDiag` 标记防止重复包装）。
//   4) hyperswarm **没有** 'peer-add' 事件（它只 emit 'connection'/'update'/'ban'），
//      「发现时刻」只能从 swarm._handlePeer 取。
//

const noop = () => {}

/** 是否开启诊断插桩 */
function diagEnabled() {
  const v = process.env.HECATE_P2P_DIAG
  return v === '1' || v === 'true' || v === 'yes'
}

/** 把 logger 规整成不会抛的四个方法 */
function makeLogger(logger) {
  const l = logger || {}
  return {
    info: typeof l.info === 'function' ? l.info.bind(l) : noop,
    warn: typeof l.warn === 'function' ? l.warn.bind(l) : noop,
    debug: typeof l.debug === 'function' ? l.debug.bind(l) : noop,
    error: typeof l.error === 'function' ? l.error.bind(l) : noop
  }
}

/** 把地址数组压成可读字符串（最多 4 个） */
function fmtAddrs(addrs) {
  if (!Array.isArray(addrs) || addrs.length === 0) return '-'
  return addrs
    .slice(0, 4)
    .map((a) => `${a && a.host ? a.host : '?'}:${a && a.port ? a.port : '?'}`)
    .join(',')
}

/** 把单个地址对象压成 host:port */
function fmtAddr(addr) {
  if (!addr || typeof addr !== 'object') return '-'
  return `${addr.host || '?'}:${addr.port || '?'}`
}

/** 把统计对象压成一行可读字符串（数字直接给，对象给 JSON） */
function fmtStat(v) {
  if (v === null || v === undefined) return '-'
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return '-'
  }
}

/**
 * 给一个 DHT 实例装上分阶段计时（幂等）。
 * @param {object} dht HyperDHT 实例
 * @param {object} [logger] log4js logger
 */
function installDhtDiagnostics(dht, logger) {
  if (!dht || dht.__hecateDiag) return
  dht.__hecateDiag = true
  const log = makeLogger(logger)

  // --- 查询类：返回 Query（Readable 流），只能旁路观察 ---
  for (const name of ['announce', 'lookup', 'lookupAndUnannounce', 'findPeer']) {
    const orig = dht[name]
    if (typeof orig !== 'function') continue
    dht[name] = function (...args) {
      const t0 = Date.now()
      let q
      try {
        q = orig.apply(this, args)
      } catch (err) {
        log.warn(`p2p diag dht-${name}-throw err=${err.message}`)
        throw err
      }
      log.info(`p2p diag dht-${name}-begin`)
      // 只挂 'end'：不消费数据、不把流推进 flowing 模式。
      // （挂 'data' 或调 finished() 会让 hyperswarm 的 for await 收不到 peer —— 实测踩过）
      if (q && typeof q.on === 'function') {
        try {
          q.on('end', () => {
            const cn = q.closestNodes ? q.closestNodes.length : 0
            log.info(`p2p diag dht-${name}-end ms=${Date.now() - t0} closestNodes=${cn}`)
          })
        } catch {
          /* ignore */
        }
      }
      return q
    }
  }

  // --- 连接类：返回 conn（hyperdht 的 connect 返回的是一个 stream，不是 Promise！） ---
  // 坑：hyperdht 的 dht.connect 返回 duplex stream，成功时 emit 'open'，
  // 失败时 emit 'error'/'close'。用 .then() 挂不上（不是 thenable），
  // 所以阶段③的「完成/失败」必须挂 stream 事件才能观测到。
  const origConnect = dht.connect
  if (typeof origConnect === 'function') {
    dht.connect = function (...args) {
      const t0 = Date.now()
      log.info('p2p diag dht-connect-begin')
      let conn
      try {
        conn = origConnect.apply(this, args)
      } catch (err) {
        log.warn(`p2p diag dht-connect-throw ms=${Date.now() - t0} err=${err.message}`)
        throw err
      }
      if (conn && typeof conn.on === 'function') {
        try {
          conn.on('open', () => {
            log.info(`p2p diag dht-connect-open ms=${Date.now() - t0}`)
          })
          conn.on('error', (err) => {
            log.warn(
              `p2p diag dht-connect-error ms=${Date.now() - t0} err=${err && err.message ? err.message : err}`
            )
          })
          conn.on('close', () => {
            log.info(`p2p diag dht-connect-close ms=${Date.now() - t0}`)
          })
        } catch {
          /* ignore */
        }
      } else if (conn && typeof conn.then === 'function') {
        // 兜底：万一返回的是 Promise
        conn.then(
          () => log.info(`p2p diag dht-connect-done ms=${Date.now() - t0}`),
          (err) => log.warn(`p2p diag dht-connect-failed ms=${Date.now() - t0} err=${err.message}`)
        )
      }
      return conn
    }
  }
}

/**
 * 给 hyperswarm 装上「发现时刻」的观测（幂等）。
 *
 * hyperswarm 收到 DHT 返回的 peer 记录时走 `_handlePeer(peer, topic)`，
 * 这是「发现」的唯一准确时刻（hyperswarm 并不 emit 'peer-add'）。
 * 这里只在实例上包一层，逻辑原样透传。
 *
 * @param {object} swarm Hyperswarm 实例
 * @param {object} [roomDiag] RoomDiag 实例
 */
function installSwarmDiagnostics(swarm, roomDiag) {
  if (!swarm || swarm.__hecateDiag) return
  swarm.__hecateDiag = true
  const origHandlePeer = swarm._handlePeer
  if (typeof origHandlePeer !== 'function') return
  // 自己的 publicKey：DHT 查询会把自己也返回给自己（实测出现过），
  // 必须排除，否则 discoveredAt 里混进自记录，sinceDiscovered 会失真。
  let selfPk = null
  try {
    if (swarm.keyPair && swarm.keyPair.publicKey) {
      selfPk = Buffer.from(swarm.keyPair.publicKey).toString('hex')
    }
  } catch {
    /* ignore */
  }
  swarm._handlePeer = function (peer, topic) {
    try {
      const pk = peer && peer.publicKey ? Buffer.from(peer.publicKey).toString('hex') : null
      if (roomDiag && pk && pk !== selfPk) {
        roomDiag.noteDiscovered(pk, {
          relay: fmtAddrs(peer && peer.relayAddresses),
          firewall: peer && peer.firewall !== undefined ? peer.firewall : undefined
        })
      }
    } catch {
      /* ignore */
    }
    return origHandlePeer.apply(this, arguments)
  }
}

/**
 * 房间级诊断：记录「发现 -> 建连」两个时间点之间的间隔。
 */
class RoomDiag {
  /**
   * @param {string} roomId
   * @param {object} [logger]
   */
  constructor(roomId, logger) {
    this.roomId = roomId
    this.log = makeLogger(logger)
    this.t0 = Date.now()
    /** publicKey(hex) -> 发现时刻 */
    this.discoveredAt = new Map()
    this.heartbeatTimer = null
  }

  /** 距离房间创建过去了多久 */
  get sinceStart() {
    return Date.now() - this.t0
  }

  /** 记录「DHT 把对端返回给我了」这个时刻 */
  noteDiscovered(pkHex, extra) {
    if (pkHex) this.discoveredAt.set(pkHex, Date.now())
    const info = extra || {}
    this.log.info(
      `p2p diag peer-discovered room=${this.roomId} peer=${pkHex ? pkHex.slice(0, 16) : '?'}` +
        ` sinceStart=${this.sinceStart} relay=${info.relay || '-'}` +
        ` firewall=${info.firewall === undefined ? '-' : info.firewall}`
    )
  }

  /** 记录「连接建立」这个时刻 */
  noteConnected(pkHex) {
    const at = pkHex ? this.discoveredAt.get(pkHex) : null
    const sinceDiscovered = at ? Date.now() - at : -1
    this.log.info(
      `p2p diag peer-connected room=${this.roomId} peer=${pkHex ? pkHex.slice(0, 16) : '?'}` +
        ` sinceStart=${this.sinceStart} sinceDiscovered=${sinceDiscovered}`
    )
    this.stopHeartbeat()
  }

  /**
   * 等待期间的心跳：每 2 s 打一次当前状态，
   * 用来判断「卡住了」到底卡在查询、发现还是建连。
   */
  startHeartbeat(getState) {
    if (this.heartbeatTimer) return
    this.heartbeatTimer = setInterval(() => {
      if (this.sinceStart > 120000) {
        this.stopHeartbeat()
        return
      }
      let s = {}
      try {
        s = (typeof getState === 'function' && getState()) || {}
      } catch {
        /* ignore */
      }
      this.log.info(
        `p2p diag wait room=${this.roomId} sinceStart=${this.sinceStart}` +
          ` bootstrapped=${s.bootstrapped} swarmPeers=${s.swarmPeers}` +
          ` dhtPeers=${s.dhtPeers} remoteAddress=${s.remoteAddress}` +
          ` punches=${fmtStat(s.punches)} queries=${fmtStat(s.queries)}`
      )
    }, 2000)
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref()
  }

  stopHeartbeat() {
    if (!this.heartbeatTimer) return
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }
}

module.exports = {
  diagEnabled,
  installDhtDiagnostics,
  installSwarmDiagnostics,
  RoomDiag,
  fmtAddrs,
  fmtAddr,
  fmtStat
}
