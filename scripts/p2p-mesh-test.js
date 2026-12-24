'use strict'
//
// 同机多 peer 组网规模测试（hyperswarm + hyperdht）。
//
// 口径说明（重要）：
//   本脚本在**一台机器**上启动 N 个逻辑 peer 实例（每个实例有独立的
//   HyperDHT 实例、独立 UDP 端口、独立 peerId、独立的 hyperswarm 连接），
//   全部加入同一个 topic。它验证的是「多 peer 同时在线时的组网拓扑、
//   转发、序号连续性、补发与过期过滤」，**不是跨 NAT 测试**。
//
// 用法：
//   node scripts/p2p-mesh-test.js --peers 30 --room mesh30#k9 \
//        --bootstrap 127.0.0.1:49737 --port-base 49800 \
//        --publish-count 30 --interval 400 --out evidence/mesh30-report.json
//
// 阶段：
//   1) 起 N 个 peer（错峰启动，等 DHT 组网稳定）
//   2) 拓扑快照：parent/children/树深/连接抖动
//   3) 主播发布分片：统计覆盖率、内容 sha256、序号连续性
//   4) 帧层故障注入：丢一个包（制造缺口 -> 索要 -> 补发）、重发旧包（制造过期）
//

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const {
  P2PRoom,
  FRAME_MEDIA,
  FRAME_REQ,
  FLAG_FILL,
  MAX_PEERS,
} = require('../src/main/p2p')

function arg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function parseBootstrap(str) {
  return String(str || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const idx = s.lastIndexOf(':')
      return {
        host: idx > 0 ? s.slice(0, idx) : s,
        port: idx > 0 ? Number.parseInt(s.slice(idx + 1), 10) : 49737,
      }
    })
}

/** 稳定的伪随机分片（不依赖外部素材，重复运行内容一致，便于比对 sha256） */
function makeSyntheticChunks(count, size) {
  const out = []
  let seed = 0x2f6e2b1
  for (let i = 0; i < count; i++) {
    const buf = Buffer.allocUnsafe(size)
    for (let o = 0; o < size; o += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      buf.writeUInt32LE(seed >>> 0, o)
    }
    out.push(buf)
  }
  return out
}

function readChunkDir(dir) {
  if (!dir || !fs.existsSync(dir)) return null
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('chunk-') && f.endsWith('.bin'))
    .sort()
  if (!files.length) return null
  return files.map((f) => fs.readFileSync(path.join(dir, f)))
}

async function main() {
  const peerCount = Number.parseInt(arg('peers', '30'), 10)
  const roomId = arg('room', 'mesh30#k9')
  const bootstrap = arg('bootstrap', '127.0.0.1:49737')
  const portBase = Number.parseInt(arg('port-base', '49800'), 10)
  const settleMs = Number.parseInt(arg('settle-ms', '120000'), 10)
  const publishCount = Number.parseInt(arg('publish-count', '30'), 10)
  const interval = Number.parseInt(arg('interval', '400'), 10)
  const chunkSize = Number.parseInt(arg('chunk-size', '20000'), 10)
  const chunkDir = arg('chunks', '')
  const outFile = arg('out', '')
  const staleCount = Number.parseInt(arg('stale-count', '3'), 10)

  const bootstrapList = parseBootstrap(bootstrap)

  let chunks = readChunkDir(chunkDir)
  let chunkSource = chunkDir && chunks ? `dir:${chunkDir}` : 'synthetic'
  if (!chunks) chunks = makeSyntheticChunks(publishCount, chunkSize)
  const pubTotal = Math.min(publishCount, chunks.length)

  console.log(`[mesh] peer 数=${peerCount} room=${roomId} bootstrap=${bootstrap}`)
  console.log(`[mesh] 端口段 ${portBase}-${portBase + peerCount - 1}，分片来源=${chunkSource}，发布 ${pubTotal} 片，间隔 ${interval} ms`)

  // ── 起 peer ──────────────────────────────────────────────────
  const instances = []
  for (let i = 0; i < peerCount; i++) {
    const role = i === 0 ? 'pub' : 'peer'
    const room = new P2PRoom(roomId, {
      bootstrap: bootstrapList,
      role,
      dhtPort: portBase + i,
      firewalled: false,
      ephemeral: false,
    })
    const st = {
      idx: i,
      role,
      room,
      peerIdHex: room.peerId.toString('hex'),
      peerIdBuf: room.peerId,
      seqMap: new Map(), // seq -> Buffer（只含真正上屏的连续包）
      fillRecv: 0, // 收到的补发包数量（帧层统计，非协议自带字段）
      fillSeqs: [], // 收到的补发包序号（采样，用来证明「缺口是被补发帧修复的」）
      fillSent: 0, // 发出的补发包数量
      reqRecv: 0, // 收到的补发请求数量
      reqSent: 0, // 发出的补发请求数量
      gapEvents: [], // 触发缺口的序号（采样）
      reqSamples: [], // 收到的补发请求采样
      fillSamples: [], // 发出的补发包采样
      bootstrapMedia: 0, // 收到的兜底包数量
      connectEvents: 0,
      closeEvents: 0,
      maxConns: 0,
      hitCap: 0, // 曾经达到 MAX_PEERS 的次数
      connHistory: [],
      connErrors: [],
      seqHistory: [], // 时间点上的 selfSeq 采样
    }
    room.__st = st

    // 帧层统计：补发包（FILL）计数
    const origHandleMedia = room._handleMedia.bind(room)
    room._handleMedia = function (conn, flags, seq, payload) {
      if (flags & FLAG_FILL) {
        st.fillRecv += 1
        if (st.fillSeqs.length < 64) st.fillSeqs.push(Number(seq))
      }
      return origHandleMedia(conn, flags, seq, payload)
    }

    // 帧层统计：REQ 收发、缺口触发点
    const origHandleFrame = room._handleFrame.bind(room)
    room._handleFrame = function (conn, frame) {
      if (frame.type === FRAME_REQ) {
        st.reqRecv += 1
        if (st.reqSamples.length < 8) {
          const p = room.peers.get(conn)
          st.reqSamples.push({
            want: Number(frame.seq),
            count: frame.payload.length >= 4 ? frame.payload.readUInt32BE(0) : 0,
            from: p && p.id ? p.id.toString('hex').slice(0, 8) : '?',
          })
        }
      }
      return origHandleFrame(conn, frame)
    }
    const origNoteGap = room._noteGap.bind(room)
    room._noteGap = function (from) {
      if (st.gapEvents.length < 8) st.gapEvents.push({ from, at: Date.now() })
      return origNoteGap(from)
    }
    const origSendReq = room._sendReq.bind(room)
    room._sendReq = function (conn, wantSeq, count, wantInit) {
      st.reqSent += 1
      return origSendReq(conn, wantSeq, count, wantInit)
    }

    room.on('media', (m) => {
      if (m.bootstrap) {
        st.bootstrapMedia += 1
        return
      }
      st.seqMap.set(m.seq, Buffer.from(m.payload))
    })
    room.on('peer', () => {
      st.connectEvents += 1
    })
    room.on('conn-error', (err) => {
      // p2p.js 里 _handleFrame 的异常会被吞掉，这里把消息记下来
      if (st.connErrors.length < 8) st.connErrors.push(String((err && err.message) || err))
    })
    room.on('peer-closed', () => {
      st.closeEvents += 1
    })

    instances.push(st)
    await room.start()
    await sleep(200) // 错峰启动，避免 DHT/UDP 瞬时打满
  }
  console.log('[mesh] 全部 peer 已加入 topic，开始等待组网稳定')

  // ── 阶段 1：等拓扑稳定 ────────────────────────────────────────
  const settleStart = Date.now()
  let lastTotal = -1
  let stableSince = Date.now()
  let settled = false
  while (Date.now() - settleStart < settleMs) {
    await sleep(1000)
    const total = instances.reduce((n, s) => n + s.room.conns.size, 0)
    const connected = instances.filter((s) => s.room.conns.size > 0).length
    if (total !== lastTotal) {
      lastTotal = total
      stableSince = Date.now()
    } else if (Date.now() - stableSince > 10000 && connected === peerCount) {
      settled = true
      break
    }
  }
  const settleDuration = Date.now() - settleStart
  console.log(`[mesh] 组网稳定耗时 ${settleDuration} ms（${settled ? '提前收敛' : '到达超时上限'}）`)

  for (const s of instances) {
    s.maxConns = Math.max(s.maxConns, s.room.conns.size)
    s.connHistory.push(s.room.conns.size)
  }

  // ── 拓扑快照 ──────────────────────────────────────────────────
  const byId = new Map(instances.map((s) => [s.peerIdHex, s]))
  const topo = instances.map((s) => ({
    idx: s.idx,
    role: s.role,
    peerId: s.peerIdHex,
    parent: s.room.parentPeerId ? s.room.parentPeerId.toString('hex') : null,
    children: s.room.children.size,
    conns: s.room.conns.size,
    selfSeq: s.room.selfSeq,
    relayed: s.room.stats.relayed,
  }))
  // 树深（沿 parent 链回溯到主播）
  const depthOf = (s) => {
    let d = 0
    let cur = s
    const seen = new Set()
    while (cur && cur.room.parentPeerId) {
      const pid = cur.room.parentPeerId.toString('hex')
      if (seen.has(pid)) return { depth: -1, cycle: true }
      seen.add(pid)
      cur = byId.get(pid)
      d += 1
      if (d > 64) return { depth: -1, cycle: true }
    }
    return { depth: d, cycle: false, root: cur ? cur.idx : null }
  }
  const depths = instances.map((s) => ({ idx: s.idx, ...depthOf(s) }))

  // ── 挑中继节点用于注入 ────────────────────────────────────────
  // mid：自己有 parent 且有 children 的 peer；child：把 mid 当上游的 peer
  //
  // 关键约束：child 的**当前上游必须就是 mid**。
  // 上游选举里主播优先级最高（_betterParent：role 不同则主播赢），
  // 一旦 child 直连主播，它的上游就会被改写成主播，缺口时索要的对象
  // 也变成主播，中继就永远拿不到 filled 计数，
  // 「同一个 peer 上 gaps>0 且 filled>0」这条就验证不了。
  const instByHex = new Map(instances.map((s) => [s.peerIdHex, s]))
  const connectedToPub = (s) => {
    for (const [, p] of s.room.peers.entries()) if (p.role === 'pub') return true
    return false
  }
  const childOf = (midInst, c) => {
    if (!c || c === midInst || c.role === 'pub') return false
    // child 的实时上游必须是 mid（两侧的 parent 指针都要对上）
    if (!c.room.parentPeerId || !midInst.room.peerId.equals(c.room.parentPeerId)) return false
    // mid 与 child 之间要有真实连接
    for (const [, p] of midInst.room.peers.entries()) {
      if (p.id && p.id.equals(c.room.peerId)) return true
    }
    return false
  }
  const pickInjectionTargets = () => {
    let best = null
    for (const m of instances) {
      if (m.role === 'pub') continue
      if (!m.room.parentPeerId) continue
      if (m.room.children.size === 0) continue
      for (const c of instances) {
        if (!childOf(m, c)) continue
        if (connectedToPub(c)) continue
        const score = c.room.conns.size
        if (!best || score < best.score) best = { mid: m, child: c, score }
      }
    }
    return best
  }

  let picked = pickInjectionTargets()
  let mid = picked ? picked.mid : null
  let childInst = picked ? picked.child : null
  if (!mid) {
    console.log('[mesh] 警告：没找到合适的中继节点（上游=中继、且不直连主播的 child），跳过帧层注入')
  }
  const upstream = mid && mid.room.parentPeerId ? byId.get(mid.room.parentPeerId.toString('hex')) : null
  console.log(
    `[mesh] 注入目标：mid=#${mid ? mid.idx : '-'} 上游=#${upstream ? upstream.idx : '-'} ` +
      `child=#${childInst ? childInst.idx : '-'}`
  )

  // ── 注入用的帧钩子 ────────────────────────────────────────────
  //
  // 注入分两段，两段都发生在**帧层**（monkey-patch _writeFrame），不是 TCP 丢包：
  //   ① 下游丢包：中继 -> child，丢掉一帧。child 出现缺口 -> 索要 -> 有人补发。
  //   ② 上游丢包：给「① 之后已经补发过别人」的某个 peer 再制造一次缺口，
  //      这样**同一个 peer 上同时有 gaps>0 和 filled>0**（既是受害者，又是补发方）。
  //      ② 的目标在发布过程中动态挑选：要求该 peer 已经 served 过 fill
  //      （room.stats.filled > 0），且当前有上游（parentPeerId 存在）。
  const injectState = {
    phase: 'idle', // idle -> downstream -> upstream -> done
    dropDownstream: { fired: 0, seq: null, target: null, childIdx: null, victimIdx: null, parentIdx: null },
    dropUpstream: { fired: 0, seq: null, target: null, armedIdx: null, targetIdx: null },
    stale: { fired: 0, seq: null, count: 0 },
  }

  function installHook(room) {
    if (room.__hooked) return
    room.__hooked = true
    const orig = room._writeFrame.bind(room)
    room.__origWriteFrame = orig
    room._writeFrame = function (conn, type, flags, seq, payload) {
      if (type === FRAME_MEDIA && flags & FLAG_FILL) {
        room.__st.fillSent += 1
        if (room.__st.fillSamples.length < 8) {
          const fp = room.peers.get(conn)
          room.__st.fillSamples.push({
            seq: Number(seq),
            to: fp && fp.id ? fp.id.toString('hex').slice(0, 8) : '?',
          })
        }
      }
      if (type === FRAME_MEDIA && flags === 0) {
        const p = room.peers.get(conn)
        const idHex = p && p.id ? p.id.toString('hex') : null
        const targetInst = idHex ? instByHex.get(idHex) : null

        // ① 下游丢包：中继 -> child。
        //    条件是「此刻 child 仍把中继当上游」，否则它会去别处索要。
        //    中继手上缓存着这个包（它自己是从上游收到的），
        //    于是中继能作为补发方回给 child -> 中继 filled > 0。
        if (
          injectState.phase === 'downstream' &&
          injectState.dropDownstream.fired === 0 &&
          mid &&
          room.__st.idx === mid.idx &&
          targetInst &&
          childOf(mid, targetInst)
        ) {
          injectState.dropDownstream.fired += 1
          injectState.dropDownstream.seq = Number(seq)
          injectState.dropDownstream.target = idHex
          injectState.dropDownstream.childIdx = targetInst.idx
          injectState.dropDownstream.victimIdx = targetInst.idx
          injectState.dropDownstream.parentIdx = mid.idx
          injectState.phase = 'upstream'
          console.log(
            `[mesh] 注入①：#${mid.idx} -> #${targetInst.idx} 丢掉 seq=${seq}（下游丢包，child 会出现缺口）`
          )
          return true // 假装写成功，实际丢包
        }

        // ② 上游丢包：目标 peer 的上游 -> 目标 peer，丢掉一帧。
        //    目标 peer 是「已经补发过别人」的（filled>0），于是它同时满足
        //    gaps>0（自己缺了）与 filled>0（补发过别人）。
        if (
          injectState.phase === 'upstream' &&
          injectState.dropUpstream.fired === 0 &&
          injectState.dropUpstream.armedIdx !== null &&
          targetInst &&
          targetInst.idx === injectState.dropUpstream.armedIdx &&
          room.__st.idx !== targetInst.idx &&
          targetInst.room.parentPeerId &&
          targetInst.room.parentPeerId.equals(room.__st.peerIdBuf)
        ) {
          injectState.dropUpstream.fired += 1
          injectState.dropUpstream.seq = Number(seq)
          injectState.dropUpstream.target = idHex
          injectState.dropUpstream.targetIdx = targetInst.idx
          injectState.phase = 'done'
          console.log(
            `[mesh] 注入②：#${room.__st.idx} -> #${targetInst.idx} 丢掉 seq=${seq}（上游丢包，目标此前已补发过别人）`
          )
          return true
        }
      }
      return orig(conn, type, flags, seq, payload)
    }
  }
  instances.forEach((s) => installHook(s.room))

  const snap = (s) => ({
    gaps: s.room.stats.gaps,
    filled: s.room.stats.filled,
    stale: s.room.stats.stale,
    fillRecv: s.fillRecv,
    bootstrapRecv: s.room.stats.bootstrapRecv,
    selfSeq: s.room.selfSeq,
    relayed: s.room.stats.relayed,
  })

  // ── 阶段 2：发布 + 注入 ───────────────────────────────────────
  const pub = instances[0]
  const publishedSeqs = []
  const publishedHash = crypto.createHash('sha256')
  const before = new Map(instances.map((s) => [s.idx, snap(s)]))

  // 上游丢包的目标是「动态挑选」的：必须是已经补发过别人（filled>0）、
  // 且当前有上游的 peer。每发一片就尝试挑一次。
  const armUpstreamDrop = () => {
    if (injectState.phase !== 'upstream') return false
    if (injectState.dropUpstream.armedIdx !== null) return true
    const excluded = new Set([injectState.dropDownstream.victimIdx])
    const cands = instances
      .filter(
        (s) =>
          s.role !== 'pub' &&
          !excluded.has(s.idx) &&
          s.room.parentPeerId &&
          s.room.stats.filled > 0
      )
      .sort((a, b) => b.room.stats.filled - a.room.stats.filled)
    if (!cands.length) return false
    const c = cands[0]
    injectState.dropUpstream.armedIdx = c.idx
    console.log(
      `[mesh] 注入② 目标：#${c.idx}（此前已补发 ${c.room.stats.filled} 次，上游=${c.room.parentPeerId.toString('hex').slice(0, 8)}），等它上游丢一帧给它`
    )
    return true
  }
  if (mid) injectState.phase = 'downstream'

  const pubStart = Date.now()
  if (process.env.MESH_DEBUG) {
    for (const s of instances) {
      const d = s.room.diagnostics()
      console.log(
        `[mesh][dbg] #${s.idx} ${s.role} conns=${d.conns} swarmPeers=${d.swarmPeers} selfSeq=${d.selfSeq} hasParent=${d.hasParent} ` +
          `bytesIn=${s.room.stats.bytesIn} bytesOut=${s.room.stats.bytesOut} framesIn=${s.room.stats.framesIn} framesOut=${s.room.stats.framesOut} ` +
          `parent=${s.room.parentPeerId ? s.room.parentPeerId.toString('hex').slice(0, 8) : null} children=${d.children} ` +
          `pushTargets=${s.room._pushTargets().length} peerStates=${JSON.stringify(d.peerStates)}` +
          ` connErrors=${JSON.stringify(s.connErrors)}`
      )
    }
  }
  for (let i = 0; i < pubTotal; i++) {
    const buf = chunks[i]
    const res = pub.room.publishMedia(buf)
    publishedSeqs.push(res.seq)
    publishedHash.update(buf)
    if (i === 1) {
      // 让树先热起来再注入
      console.log(`[mesh] 已发布 ${i + 1} 片，开始注入`)
    }
    armUpstreamDrop()
    await sleep(interval)
  }
  const pubDuration = Date.now() - pubStart
  console.log(`[mesh] 发布结束：${pubTotal} 片 / ${pubDuration} ms，seq ${publishedSeqs[0]}..${publishedSeqs[publishedSeqs.length - 1]}`)
  console.log(`[mesh] 注入命中：上游丢包=${injectState.dropUpstream.fired}(seq=${injectState.dropUpstream.seq}) 下游丢包=${injectState.dropDownstream.fired}(seq=${injectState.dropDownstream.seq})`)

  // ── 阶段 3：等补发完成 ────────────────────────────────────────
  await sleep(5000)
  const afterFill = new Map(instances.map((s) => [s.idx, snap(s)]))

  // ── 阶段 4：过期包注入（重发旧包） ───────────────────────────
  let staleResult = null
  {
    // 目标：挑一个「已经收到很多包、且不是本次注入的 child」的 peer，
    // 避免和缺口/补发那条链路互相干扰。
    const exclude = new Set([mid ? mid.idx : -1, childInst ? childInst.idx : -1])
    const cand = instances
      .filter((s) => !exclude.has(s.idx))
      .sort((a, b) => b.room.selfSeq - a.room.selfSeq)
    let done = false
    for (const t of cand) {
      for (let i = 0; i < 40 && t.room.selfSeq <= 1; i++) await sleep(200)
      const tSeq = t.room.selfSeq
      if (tSeq <= 1) continue
      // 找一个能连到 t、且手上缓存着「t 已经收到过的旧包」的源 peer
      for (const src of instances) {
        if (src.idx === t.idx) continue
        const connEntry = [...src.room.peers.entries()].find(([, p]) => p.id && p.id.equals(t.room.peerId))
        if (!connEntry) continue
        const seqs = [...src.room.cache.keys()].filter((s) => s <= tSeq - 1).sort((a, b) => b - a)
        if (!seqs.length) continue
        const s = seqs[0]
        const payload = src.room.cache.get(s)
        const beforeStale = snap(t)
        for (let i = 0; i < staleCount; i++) {
          src.room.__origWriteFrame(connEntry[0], FRAME_MEDIA, 0, s, payload)
        }
        injectState.stale.fired = staleCount
        injectState.stale.seq = s
        injectState.stale.count = staleCount
        await sleep(2000)
        const afterStale = snap(t)
        staleResult = {
          peerIdx: t.idx,
          sourceIdx: src.idx,
          injectedSeq: s,
          injected: staleCount,
          before: beforeStale,
          after: afterStale,
        }
        console.log(
          `[mesh] 过期包注入：peer #${src.idx} 向 #${t.idx} 重发 seq=${s} 共 ${staleCount} 次，` +
            `stale ${beforeStale.stale} -> ${afterStale.stale}，bootstrapRecv ${beforeStale.bootstrapRecv} -> ${afterStale.bootstrapRecv}`
        )
        done = true
        break
      }
      if (done) break
    }
    if (!done) console.log('[mesh] 警告：找不到可用于过期注入的连接/缓存包，跳过')
  }

  // ── 阶段 5：汇总 ──────────────────────────────────────────────
  const pubSha = publishedHash.digest('hex')
  const maxSeq = publishedSeqs.length ? publishedSeqs[publishedSeqs.length - 1] : 0

  const perPeer = instances.map((s) => {
    const have = [...s.seqMap.keys()].sort((a, b) => a - b)
    const missing = []
    for (let q = 1; q <= maxSeq; q++) if (!s.seqMap.has(q)) missing.push(q)
    // 注入丢掉的序号不算「没收到」，单独剔除后再判覆盖率
    const injectedSeqs = [injectState.dropUpstream.seq, injectState.dropDownstream.seq].filter(
      (v) => typeof v === 'number'
    )
    const missingExclInjection = missing.filter((q) => !injectedSeqs.includes(q))
    let contentSha = null
    if (!missing.length && have.length) {
      const h = crypto.createHash('sha256')
      for (const q of have) h.update(s.seqMap.get(q))
      contentSha = h.digest('hex')
    }
    const b = before.get(s.idx)
    const af = afterFill.get(s.idx)
    const d = depthOf(s)
    return {
      idx: s.idx,
      role: s.role,
      peerId: s.peerIdHex,
      parent: s.room.parentPeerId ? s.room.parentPeerId.toString('hex') : null,
      parentIdx: s.room.parentPeerId ? (byId.get(s.room.parentPeerId.toString('hex')) || { idx: null }).idx : null,
      children: s.room.children.size,
      conns: s.room.conns.size,
      maxConns: s.maxConns,
      hitCap: s.room.conns.size >= MAX_PEERS ? 1 : 0,
      connectEvents: s.connectEvents,
      closeEvents: s.closeEvents,
      depth: d.depth,
      cycle: d.cycle,
      selfSeq: s.room.selfSeq,
      recvHigh: s.room.recvHigh,
      received: have.length,
      missing,
      missingExclInjection,
      contentSha,
      contentMatch: contentSha === null ? null : contentSha === pubSha,
      stats: s.room.stats,
      fillRecv: s.fillRecv,
      fillSeqs: s.fillSeqs,
      fillSent: s.fillSent,
      reqRecv: s.reqRecv,
      reqSent: s.reqSent,
      gapEvents: s.gapEvents,
      reqSamples: s.reqSamples,
      fillSamples: s.fillSamples,
      bootstrapMedia: s.bootstrapMedia,
      deltas: {
        gaps: af.gaps - b.gaps,
        filled: af.filled - b.filled,
        stale: af.stale - b.stale,
        fillRecv: af.fillRecv - b.fillRecv,
        bootstrapRecv: af.bootstrapRecv - b.bootstrapRecv,
      },
    }
  })

  const withParent = perPeer.filter((p) => p.role !== 'pub' && p.parent)
  const parentIsPub = withParent.filter((p) => p.parentIdx === 0)
  const parentIsPeer = withParent.filter((p) => p.parentIdx !== null && p.parentIdx !== 0)
  const relaysActive = perPeer.filter((p) => p.role !== 'pub' && p.stats.relayed > 0)
  const complete = perPeer.filter((p) => p.role !== 'pub' && p.missing.length === 0 && p.received > 0)
  const completeExcl = perPeer.filter(
    (p) => p.role !== 'pub' && p.missingExclInjection.length === 0 && p.received > 0
  )
  const partial = perPeer.filter((p) => p.role !== 'pub' && p.received > 0 && p.missing.length > 0)
  const empty = perPeer.filter((p) => p.role !== 'pub' && p.received === 0)
  const contentOk = complete.filter((p) => p.contentMatch === true)
  const maxDepth = Math.max(...perPeer.map((p) => p.depth), 0)
  const totalConnect = perPeer.reduce((n, p) => n + p.connectEvents, 0)
  const totalClose = perPeer.reduce((n, p) => n + p.closeEvents, 0)
  const atCap = perPeer.filter((p) => p.maxConns >= MAX_PEERS).length

  // ── 断言（硬失败：任一条不过就非零退出） ──────────────────────
  const assertions = []
  const assertOk = (name, ok, detail) => {
    assertions.push({ name, ok: !!ok, detail: String(detail) })
    return !!ok
  }
  // 1) 每个观众有且仅有一个上游，且上游是本组网内的实例
  const noParent = perPeer.filter((p) => p.role !== 'pub' && !p.parent).map((p) => p.idx)
  const badParent = perPeer.filter((p) => p.role !== 'pub' && p.parent && p.parentIdx === null).map((p) => p.idx)
  assertOk(
    '每个观众有且仅有一个上游（且上游在组网内）',
    noParent.length === 0 && badParent.length === 0,
    `无上游=${JSON.stringify(noParent)} 上游不在组网内=${JSON.stringify(badParent)}`
  )
  // 2) 转发树无环，且所有上游链的根都是主播
  const cyc = perPeer.filter((p) => p.cycle).map((p) => p.idx)
  const badRoot = depths.filter((d) => d.root !== 0).map((d) => d.idx)
  assertOk('转发树无环', cyc.length === 0, `成环=${JSON.stringify(cyc)}`)
  assertOk('所有上游链的根都是主播', badRoot.length === 0, `根不是主播=${JSON.stringify(badRoot)}`)
  // 3) 覆盖率：除主播外的每个 peer 都拿到了全部已发布分片
  assertOk(
    '覆盖率 100%（每个观众都收齐全部分片）',
    complete.length === peerCount - 1,
    `完整 ${complete.length}/${peerCount - 1}，部分 ${partial.length}，零收 ${empty.length}`
  )
  // 4) 内容一致：sha256 与主播一致
  assertOk(
    '内容一致（sha256 与主播一致）',
    contentOk.length === complete.length && complete.length > 0,
    `一致 ${contentOk.length}/${complete.length}`
  )
  // 5) 同一个 peer 上「gaps>0 且 filled>0」：既当过受害者，也当过补发方
  //    优先看注入②构造出来的那个 peer（构造式），否则看自然发生的。
  const samePeer = perPeer.filter((p) => p.deltas.gaps > 0 && p.deltas.filled > 0)
  const constructedIdx = injectState.dropUpstream.armedIdx
  const constructed = constructedIdx === null ? null : perPeer.find((p) => p.idx === constructedIdx)
  assertOk(
    '同一个 peer 上 gaps>0 且 filled>0（既缺过包，也给别人补发过）',
    samePeer.length > 0,
    samePeer.length
      ? samePeer
          .map((p) => `#${p.idx}(gaps+${p.deltas.gaps},filled+${p.deltas.filled})`)
          .join('、') +
        (constructed ? `；注入②构造目标=#${constructed.idx}` : '')
      : '没有任何 peer 同时满足（构造目标=' + (constructedIdx === null ? '无' : `#${constructedIdx}`) + '）'
  )
  // 6) 注入①丢掉的包，最终必须被**补发帧**带回来（受害者收到过携带该序号的 FILL）
  const victimIdx = injectState.dropDownstream.victimIdx
  const victimEntry = victimIdx === null ? null : perPeer.find((p) => p.idx === victimIdx)
  const droppedSeq = injectState.dropDownstream.seq
  const victimGotFill =
    !!victimEntry && typeof droppedSeq === 'number' && victimEntry.fillSeqs.includes(droppedSeq)
  assertOk(
    '注入丢包造成的缺口被补发修复（受害者 gaps>0 且收到过该序号的 FILL 帧）',
    !!(
      victimEntry &&
      victimEntry.deltas.gaps > 0 &&
      typeof droppedSeq === 'number' &&
      victimGotFill &&
      !victimEntry.missing.includes(droppedSeq)
    ),
    victimEntry
      ? `victim=#${victimEntry.idx} gaps +${victimEntry.deltas.gaps}，丢的是 seq=${droppedSeq}，` +
        `收到补发 ${victimEntry.fillRecv} 次（其中含 seq=${droppedSeq}：${victimGotFill}），最终 missing=${JSON.stringify(victimEntry.missing)}`
      : '没有注入受害者'
  )
  // 7) 两段帧层注入都确实命中（否则上面几条结论没有意义）
  assertOk(
    '两段帧层注入都命中（下游丢包 1 次 + 上游丢包 1 次）',
    injectState.dropDownstream.fired === 1 && injectState.dropUpstream.fired === 1,
    `下游丢包 ${injectState.dropDownstream.fired} 次(seq=${injectState.dropDownstream.seq})，` +
      `上游丢包 ${injectState.dropUpstream.fired} 次(seq=${injectState.dropUpstream.seq})`
  )
  // 6) 过期包过滤：stale 增量恰好等于注入次数，且不触发 bootstrap 兜底
  const staleDelta = staleResult ? staleResult.after.stale - staleResult.before.stale : -1
  const bootDelta = staleResult ? staleResult.after.bootstrapRecv - staleResult.before.bootstrapRecv : -1
  assertOk(
    '过期包被识别（stale 增量 == 注入次数，且不触发 bootstrap 兜底）',
    !!staleResult && staleDelta === staleResult.injected && bootDelta === 0,
    staleResult
      ? `注入 ${staleResult.injected} 次，stale +${staleDelta}，bootstrapRecv +${bootDelta}`
      : '未执行过期包注入'
  )
  const failed = assertions.filter((a) => !a.ok)

  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      peerCount,
      roomId,
      bootstrap,
      portRange: [portBase, portBase + peerCount - 1],
      maxPeers: MAX_PEERS,
      chunkSource,
      published: pubTotal,
      intervalMs: interval,
      settleMs: settleDuration,
      publishMs: pubDuration,
      publisherSha256: pubSha,
      scope: '同机 N 实例组网（同一 IP / 同一 NAT），非跨 NAT',
    },
    coverage: {
      totalPeers: peerCount - 1,
      complete: complete.length,
      completeExclInjection: completeExcl.length,
      partial: partial.length,
      empty: empty.length,
      contentMatch: contentOk.length,
      completeIdx: complete.map((p) => p.idx),
      partialIdx: partial.map((p) => p.idx),
      emptyIdx: empty.map((p) => p.idx),
    },
    topology: {
      peers: topo,
      withParent: withParent.length,
      parentIsPub: parentIsPub.length,
      parentIsPeer: parentIsPeer.length,
      relaysActive: relaysActive.length,
      maxDepth,
      depthHistogram: perPeer.reduce((acc, p) => {
        const k = String(p.depth)
        acc[k] = (acc[k] || 0) + 1
        return acc
      }, {}),
      cycles: perPeer.filter((p) => p.cycle).map((p) => p.idx),
      totalConnectEvents: totalConnect,
      totalCloseEvents: totalClose,
      peersAtCap: atCap,
      connHistogram: perPeer.reduce((acc, p) => {
        const k = String(p.conns)
        acc[k] = (acc[k] || 0) + 1
        return acc
      }, {}),
    },
    injection: {
      dropUpstream: injectState.dropUpstream,
      dropDownstream: injectState.dropDownstream,
      stale: staleResult,
      midIdx: mid ? mid.idx : null,
      upstreamIdx: upstream ? upstream.idx : null,
      childIdx: injectState.dropDownstream.childIdx,
      victimIdx: injectState.dropDownstream.victimIdx,
      constructedIdx: injectState.dropUpstream.armedIdx,
      samePeerIdx: samePeer.map((p) => p.idx),
    },
    assertions,
    perPeer,
  }

  // ── 打印摘要 ──────────────────────────────────────────────────
  console.log('\n[mesh] ==== 汇总 ====')
  console.log('  断言：')
  for (const a of assertions) console.log(`    ${a.ok ? 'PASS' : 'FAIL'}  ${a.name}  [${a.detail}]`)
  console.log(`  规模          : ${peerCount} peer（同机），端口 ${portBase}-${portBase + peerCount - 1}`)
  console.log(`  组网稳定      : ${settleDuration} ms`)
  console.log(`  覆盖率        : 完整 ${complete.length}/${peerCount - 1}（剔除注入丢包后 ${completeExcl.length}），部分 ${partial.length}，零收 ${empty.length}`)
  console.log(`  内容一致      : ${contentOk.length}/${complete.length} 个完整 peer 的 sha256 与主播一致`)
  console.log(`  拓扑          : 有上游 ${withParent.length}（上游=主播 ${parentIsPub.length}，上游=其它 peer ${parentIsPeer.length}），转发节点 ${relaysActive.length}，最大树深 ${maxDepth}`)
  console.log(`  连接抖动      : 连接事件 ${totalConnect}，断开事件 ${totalClose}，曾触顶(>=${MAX_PEERS}) 的 peer ${atCap}`)
  console.log(`  注入命中      : 上游丢包 ${injectState.dropUpstream.fired} 次(seq=${injectState.dropUpstream.seq})，下游丢包 ${injectState.dropDownstream.fired} 次(seq=${injectState.dropDownstream.seq})`)
  if (mid) {
    const m = perPeer.find((p) => p.idx === mid.idx)
    console.log(`  mid=#${mid.idx} 增量    : gaps +${m.deltas.gaps}，filled(作为补发方) +${m.deltas.filled}，fillRecv(收到补发) +${m.deltas.fillRecv}`)
  }
  if (victimEntry) {
    console.log(
      `  注入①受害者    : #${victimEntry.idx} 丢了 seq=${droppedSeq}，gaps +${victimEntry.deltas.gaps}，收到补发 ${victimEntry.fillRecv} 次，最终 missing=${JSON.stringify(victimEntry.missing)}`
    )
  }
  if (constructed) {
    console.log(
      `  注入②目标      : #${constructed.idx}（构造式：既缺过包也补发过别人）gaps +${constructed.deltas.gaps}，filled +${constructed.deltas.filled}`
    )
  }
  console.log(
    `  同一 peer 双向  : ${samePeer.length ? samePeer.map((p) => `#${p.idx}(gaps+${p.deltas.gaps}/filled+${p.deltas.filled})`).join('、') : '无'}`
  )
  if (staleResult) {
    const d = staleResult.after.stale - staleResult.before.stale
    const bd = staleResult.after.bootstrapRecv - staleResult.before.bootstrapRecv
    console.log(`  过期过滤      : peer #${staleResult.peerIdx} stale +${d}（注入 ${staleResult.injected} 次），bootstrapRecv +${bd}`)
  }
  console.log('\n  逐 peer 明细（idx / 角色 / 上游 / 深度 / 连接 / 收到 / 缺 / gaps / 补发方filled / 收到补发 / 过期 / 转发）:')
  for (const p of perPeer) {
    const miss = p.missing.length ? `缺[${p.missing.slice(0, 6).join(',')}${p.missing.length > 6 ? '…' : ''}]` : '缺0'
    console.log(
      `    #${String(p.idx).padStart(2)} ${p.role.padEnd(4)} 上游=${String(p.parentIdx).padStart(2)} 深=${String(p.depth).padStart(2)} ` +
        `连=${p.conns} 收到=${String(p.received).padStart(3)} ${miss.padEnd(18)} ` +
        `gaps=${String(p.stats.gaps).padStart(3)} filled=${String(p.stats.filled).padStart(4)} fillRecv=${String(p.fillRecv).padStart(5)} ` +
        `fillSent=${String(p.fillSent).padStart(5)} req收=${String(p.reqRecv).padStart(3)} req发=${String(p.reqSent).padStart(3)} ` +
        `stale=${String(p.stats.stale).padStart(2)} 转发=${String(p.stats.relayed).padStart(4)}`
    )
  }
  console.log('\n  缺口/补发细节（缺口触发点、收到的 REQ、发出的 FILL 采样）:')
  for (const p of perPeer) {
    if (!p.gapEvents.length && !p.reqSamples.length && !p.fillSamples.length) continue
    console.log(
      `    #${String(p.idx).padStart(2)} 缺口@${JSON.stringify(p.gapEvents.map((g) => g.from))} ` +
        `收REQ=${JSON.stringify(p.reqSamples)} 发FILL=${JSON.stringify(p.fillSamples)}`
    )
  }

  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2))
    console.log(`  报告已写入    : ${outFile}`)
  }

  // ── 收尾 ──────────────────────────────────────────────────────
  for (const s of instances) {
    try {
      await s.room.stop()
    } catch {
      /* ignore */
    }
  }
  if (failed.length) {
    console.error(`\n[mesh] ${failed.length} 条断言未通过：${failed.map((a) => a.name).join('；')}`)
    process.exit(1)
  }
  console.log('\n[mesh] 全部断言通过')
  process.exit(0)
}

main().catch((err) => {
  console.error('[mesh] 失败:', err)
  process.exit(1)
})
