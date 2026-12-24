'use strict'
//
// 同机多 peer 组网的「随机掉线 / 重新组网」恢复测试。
//
// 口径说明（重要，与 scripts/p2p-mesh-test.js 一致）：
//   N 个 peer 实例全部跑在**同一台机器**上（同一 IP / 同一 NAT），
//   用**本机自建 DHT 引导节点**组网。这是「同机 N 实例」的组网恢复能力，
//   **不是跨 NAT / 跨机测试**。
//
// 与「掉线」的定义：
//   掉线 = 拆掉该 peer 的**传输层**（hyperswarm 离开 topic、连接全部断开），
//   但**房间状态保留**（peerId / selfSeq / 补发缓存 / 已收分片）。
//   这对应「网络断了但进程还在」的真实场景：恢复后它还是原来那个观众，
//   应该能重新入网、把断线期间的缺口补回来（若还在补发缓存窗口内）。
//   主播（idx 0）**不掉线**：整条流依赖它，掉主播是另一种场景。
//
// 阶段：
//   1) 起 N 个 peer，等组网稳定
//   2) 基线发布 + 覆盖率快照
//   3) 每一轮：
//      a) 用固定随机种子挑 K 个观众掉线（保证至少一个原本有下游，
//         否则「下游重挂载」这个场景根本没被触发）
//      b) 掉线窗口内主播持续发布
//      c) 恢复传输层 -> 等重新入网 -> 等追平直播边缘
//      d) 快照：重连耗时、追平耗时、覆盖/一致性、补发 vs 重同步、树是否重建
//   4) 断言 + 报告
//
// 用法：
//   node scripts/p2p-mesh-recovery-test.js --peers 30 --room meshrec#k9 \
//        --bootstrap 127.0.0.1:49737 --port-base 49840 \
//        --outage-ms 3000,12000 --drop-count 5 --out evidence/mesh-recovery-report.json
//

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const { P2PRoom, MAX_PEERS } = require('../src/main/p2p')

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

/** 固定种子的伪随机（mulberry32），保证「随机掉哪几个」可复现 */
function makeRng(seed) {
  let a = seed >>> 0
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 确定性分片：同一个 seq 永远得到同样的字节，方便逐片比对 sha256 */
function makeChunk(seq, size) {
  const buf = Buffer.allocUnsafe(size)
  let seed = (0x2f6e2b1 ^ Math.imul(seq, 2654435761)) >>> 0
  for (let o = 0; o < size; o += 4) {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    buf.writeUInt32LE(seed >>> 0, o)
  }
  return buf
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

// 模块级引用：main() 抛错时也要能把 peer 释放掉（否则 DHT/端口一直被占）
const liveInstances = []

async function main() {
  const peerCount = Number.parseInt(arg('peers', '30'), 10)
  const roomId = arg('room', 'meshrec#k9')
  const bootstrap = arg('bootstrap', '127.0.0.1:49737')
  const portBase = Number.parseInt(arg('port-base', '49840'), 10)
  const settleMs = Number.parseInt(arg('settle-ms', '120000'), 10)
  const interval = Number.parseInt(arg('interval', '400'), 10)
  const chunkSize = Number.parseInt(arg('chunk-size', '20000'), 10)
  const dropCount = Number.parseInt(arg('drop-count', '5'), 10)
  const outageList = String(arg('outage-ms', '3000,12000'), 10)
    .split(',')
    .map((v) => Number.parseInt(v, 10))
    .filter((v) => Number.isFinite(v) && v > 0)
  const seed = Number.parseInt(arg('seed', '20261224'), 10)
  const recoverMs = Number.parseInt(arg('recover-ms', '45000'), 10)
  const catchupMs = Number.parseInt(arg('catchup-ms', '45000'), 10)
  const outFile = arg('out', '')
  // 保活开关：默认 3000 ms；传一个超大值即可把保活「关掉」做对照组，
  // 用同样的种子跑一遍，区分「保活引入的回归」和「协议本来就有的问题」。
  const keepaliveMs = Number.parseInt(arg('keepalive-ms', '3000'), 10)
  const peerTimeoutMs = Number.parseInt(arg('peer-timeout-ms', '15000'), 10)

  const bootstrapList = parseBootstrap(bootstrap)

  console.log(`[rec] peer 数=${peerCount} room=${roomId} bootstrap=${bootstrap}`)
  console.log(
    `[rec] 端口段 ${portBase}-${portBase + peerCount - 1}，每轮掉线 ${dropCount} 个观众，` +
      `掉线时长 ${outageList.join('/')} ms，随机种子 ${seed}`
  )

  // ── 起 peer ──────────────────────────────────────────────────
  // published 提前声明：主播的 bootstrap 兜底回调要用它来取「当前最后一分片」。
  const published = new Map() // seq -> sha256
  const instances = []
  for (let i = 0; i < peerCount; i++) {
    const role = i === 0 ? 'pub' : 'peer'
    const room = new P2PRoom(roomId, {
      bootstrap: bootstrapList,
      role,
      dhtPort: portBase + i,
      firewalled: false,
      ephemeral: false,
      keepaliveIntervalMs: keepaliveMs,
      peerTimeoutMs,
      // 主播提供兜底包：等价于真实场景的「关键帧尾巴」。
      // 短掉线靠补发（FILL）就能补齐；超过补发缓存窗口（5 秒）的长掉线，
      // 只能靠这个 bootstrap 兜底把序号直接推到直播边缘（历史缺口按设计不可恢复）。
      getBootstrap:
        role === 'pub'
          ? () => {
              const max = published.size ? Math.max(...published.keys()) : 0
              if (!max) return { bytes: null, watermark: 0 }
              return { bytes: makeChunk(max, chunkSize), watermark: max }
            }
          : null,
    })
    const st = {
      idx: i,
      role,
      room,
      peerIdHex: room.peerId.toString('hex'),
      peerIdBuf: room.peerId,
      seqMap: new Map(), // seq -> Buffer（连续上屏的包）
      fillRecv: 0,
      bootstrapRecv: 0,
      connectEvents: 0,
      closeEvents: 0,
      connErrors: [],
      mediaCount: 0,
    }
    room.__st = st

    room.on('media', (m) => {
      if (m.bootstrap) {
        st.bootstrapRecv += 1
        return
      }
      st.mediaCount += 1
      st.seqMap.set(m.seq, Buffer.from(m.payload))
    })
    room.on('peer', () => {
      st.connectEvents += 1
    })
    room.on('peer-closed', () => {
      st.closeEvents += 1
    })
    room.on('conn-error', (err) => {
      if (st.connErrors.length < 8) st.connErrors.push(String((err && err.message) || err))
    })

    instances.push(st)
    liveInstances.push(st)
    await room.start()
    await sleep(200) // 错峰启动
  }
  console.log('[rec] 全部 peer 已加入 topic，等待组网稳定')

  const byId = new Map(instances.map((s) => [s.peerIdHex, s]))

  // ── 等组网稳定 ────────────────────────────────────────────────
  const settleStart = Date.now()
  let lastTotal = -1
  let stableSince = Date.now()
  let settled = false
  while (Date.now() - settleStart < settleMs) {
    let total = 0
    for (const s of instances) total += s.room.conns.size
    if (total !== lastTotal) {
      lastTotal = total
      stableSince = Date.now()
    } else if (Date.now() - stableSince > 10000 && total > peerCount) {
      settled = true
      break
    }
    await sleep(500)
  }
  const settleDuration = Date.now() - settleStart
  console.log(`[rec] 组网稳定耗时 ${settleDuration} ms（${settled ? '提前收敛' : '到达超时上限'}）`)

  // ── 发布器：全程持续发布（**等树健康之后再启动**，见下） ─────────
  const publisher = instances[0]
  let publishing = false
  let publisherLoop = null

  const publishedMax = () => (published.size ? Math.max(...published.keys()) : 0)

  const startPublisher = () => {
    if (publisherLoop) return
    publishing = true
    publisherLoop = (async () => {
      let seq = 0
      while (publishing) {
        seq += 1
        const buf = makeChunk(seq, chunkSize)
        published.set(seq, sha256(buf))
        publisher.room.publishMedia(buf)
        await sleep(interval)
      }
    })()
  }

  // ── 快照工具 ──────────────────────────────────────────────────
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

  /** 把升序的缺失序号列表拆成若干极大连续段 */
  const missingRuns = (missing) => {
    const runs = []
    for (const q of missing) {
      const last = runs[runs.length - 1]
      if (last && last.to === q - 1) last.to = q
      else runs.push({ from: q, to: q })
    }
    return runs
  }

  /**
   * 覆盖率/一致性快照（相对当前已发布的所有 seq）
   *
   * 容忍 1 片在途：主播刚发布的最后一片可能还在网络上飞，
   * 把它算成「缺包」会把在途抖动误判成掉流。
   */
  const coverageSnapshot = () => {
    const max = publishedMax()
    const horizon = Math.max(0, max - 1)
    const peers = instances.map((s) => {
      const missing = []
      let mismatch = 0
      for (let q = 1; q <= horizon; q++) {
        const got = s.seqMap.get(q)
        if (!got) {
          missing.push(q)
          continue
        }
        const want = published.get(q)
        if (want && sha256(got) !== want) mismatch += 1
      }
      const d = depthOf(s)
      return {
        idx: s.idx,
        role: s.role,
        parent: s.room.parentPeerId ? s.room.parentPeerId.toString('hex') : null,
        parentIdx: s.room.parentPeerId
          ? (byId.get(s.room.parentPeerId.toString('hex')) || { idx: null }).idx
          : null,
        children: s.room.children.size,
        conns: s.room.conns.size,
        selfSeq: s.room.selfSeq,
        received: s.seqMap.size,
        missingCount: missing.length,
        missing: missing.slice(0, 12),
        missingFrom: missing.length ? missing[0] : null,
        missingTo: missing.length ? missing[missing.length - 1] : null,
        // 缺包是否连续：连续 = 一次水位线跳过去的一整段；不连续 = 零散的静默丢包
        missingContiguous: missing.length ? missing[missing.length - 1] - missing[0] + 1 === missing.length : true,
        // 缺口**分段**：把缺失序号拆成若干极大连续段。
        // 每一段要么是「历史洞」（落在自身连续进度之下 = 被 bootstrap 水位线跳过去的那一段），
        // 要么是「尾部滞后」（在自身连续进度之上 = 还在飞 / 正在补齐）。
        // 分段数是区分「设计使然的水位线洞」与「零散静默丢包」的关键：一次水位线跳跃
        // 只会制造一段历史洞，多出来的段就意味着有无法用水位线解释的丢包。
        missingRuns: missingRuns(missing),
        missingRunCount: missingRuns(missing).length,
        // 正在向上游要缺口（reqFrom > 0）= 补齐进行中
        pendingFill: s.room.reqFrom > 0,
        mismatch,
        depth: d.depth,
        cycle: d.cycle,
        root: d.root,
        gaps: s.room.stats.gaps,
        filled: s.room.stats.filled,
        fillRecv: s.room.stats.fillRecv,
        stale: s.room.stats.stale,
        bootstrapRecv: s.room.stats.bootstrapRecv,
        relayed: s.room.stats.relayed,
        // 保活相关：我的序号是不是「连续进度」（false = bootstrap 水位，其下有洞）
        seqHasHoles: s.room.seqHasHoles,
        peerTimeouts: s.room.stats.peerTimeouts,
        proactiveFill: s.room.stats.proactiveFill,
        peerAhead: s.room.stats.peerAhead,
        pingIn: s.room.stats.pingIn,
        pingOut: s.room.stats.pingOut,
        pongIn: s.room.stats.pongIn,
        pongOut: s.room.stats.pongOut,
      }
    })
    const viewers = peers.filter((p) => p.role !== 'pub')
    return {
      at: Date.now(),
      publishedMax: max,
      peers,
      complete: viewers.filter((p) => p.missingCount === 0 && p.received > 0).length,
      mismatchTotal: viewers.reduce((n, p) => n + p.mismatch, 0),
      withParent: viewers.filter((p) => p.parent).length,
      cycles: viewers.filter((p) => p.cycle).map((p) => p.idx),
      badRoot: viewers.filter((p) => p.root !== 0).map((p) => p.idx),
    }
  }

  const waitFor = async (fn, timeoutMs, stepMs = 500) => {
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      if (fn()) return { ok: true, ms: Date.now() - t0 }
      await sleep(stepMs)
    }
    return { ok: false, ms: Date.now() - t0 }
  }

  /**
   * 组网健康快照（不依赖发布）：主播有没有下游、观众有没有上游、转发树有没有环。
   *
   * 这一项必须**先成立再开始发布**：
   * 主播刚建好连接就发布，第一批分片会丢在「树还没长出来」的窗口里，
   * 于是所有观众都永久缺第 1 片 —— 后面测出来的覆盖率、追平、内容全是假的。
   */
  const meshHealth = () => {
    let withoutParent = 0
    let cycles = 0
    let rootsNotPub = 0
    for (const s of instances) {
      if (s.role === 'pub') continue
      if (!s.room.parentPeerId) withoutParent += 1
      const d = depthOf(s)
      if (d.cycle) cycles += 1
      else if (d.root !== 0) rootsNotPub += 1
    }
    return {
      pubConns: publisher.room.conns.size,
      pubChildren: publisher.room.children.size,
      withoutParent,
      cycles,
      rootsNotPub,
      received: instances.filter((s) => s.role !== 'pub' && s.seqMap.size > 0).length,
      viewers: peerCount - 1,
    }
  }

  // ── 组网健康门禁 → 开始发布 → 基线 ────────────────────────────
  //
  // 顺序很重要：先确认「树已经长好」（主播有下游、每个观众都有上游、无环），
  // 再开始发布；发布后再等「所有观众都收到过数据」，才拍基线。
  // 否则早期分片会丢在树成形之前，所有观众永久缺第 1 片，
  // 后面所有覆盖率 / 追平 / 内容断言都是假的。
  const healthGate = await waitFor(() => {
    const h = meshHealth()
    return h.pubChildren > 0 && h.withoutParent === 0 && h.cycles === 0 && h.rootsNotPub === 0
  }, 120000, 500)
  const healthAtGate = meshHealth()
  console.log(
    `[rec] 组网健康门禁：${healthGate.ok ? '通过' : '超时'}（${healthGate.ms} ms）` +
      `主播连接 ${healthAtGate.pubConns}/下游 ${healthAtGate.pubChildren}，` +
      `无上游 ${healthAtGate.withoutParent}，环 ${healthAtGate.cycles}，根非主播 ${healthAtGate.rootsNotPub}`
  )

  startPublisher()
  const dataGate = await waitFor(() => meshHealth().received >= peerCount - 1, 90000, 500)
  const healthAtData = meshHealth()
  console.log(
    `[rec] 数据门禁：${dataGate.ok ? '全员收到数据' : '超时'}（${dataGate.ms} ms），` +
      `收到数据的观众 ${healthAtData.received}/${healthAtData.viewers}`
  )
  await sleep(2000)

  const baseline = coverageSnapshot()
  console.log(
    `[rec] 基线：已发布 ${baseline.publishedMax} 片，完整 ${baseline.complete}/${peerCount - 1}，` +
      `不一致 ${baseline.mismatchTotal} 片`
  )

  // ── 逐轮掉线 / 恢复 ───────────────────────────────────────────
  const rounds = []
  for (let round = 0; round < outageList.length; round++) {
    const outageMs = outageList[round]
    const rng = makeRng(seed + round * 7919)

    // 挑掉线对象：随机挑 K 个观众（不含主播）；若其中没人原本有下游，
    // 换入一个有下游的 peer —— 否则「下游重挂载」这个场景根本没被触发。
    const candidates = instances.filter((s) => s.role !== 'pub')
    const picked = []
    const pool = candidates.slice()
    while (picked.length < dropCount && pool.length) {
      const k = Math.floor(rng() * pool.length)
      picked.push(pool.splice(k, 1)[0])
    }
    const withChildren = (list) => list.filter((s) => s.room.children.size > 0)
    let forced = null
    if (withChildren(picked).length === 0) {
      const cand = withChildren(candidates).filter((s) => !picked.includes(s))
      if (cand.length) {
        forced = cand[Math.floor(rng() * cand.length)]
        picked[picked.length - 1] = forced
      }
    }

    const dropIdx = picked.map((s) => s.idx)
    const before = picked.map((s) => ({
      idx: s.idx,
      parentIdx: s.room.parentPeerId
        ? (byId.get(s.room.parentPeerId.toString('hex')) || { idx: null }).idx
        : null,
      children: s.room.children.size,
      childIdx: [...s.room.children]
        .map((c) => s.room.peers.get(c))
        .filter((p) => p && p.id)
        .map((p) => byId.get(p.id.toString('hex'))?.idx)
        .filter((v) => v !== undefined),
      selfSeq: s.room.selfSeq,
      stats: { ...s.room.stats },
    }))

    const publishedAtDrop = publishedMax()
    console.log(
      `\n[rec] 第 ${round + 1} 轮：掉线 ${dropIdx.join(',')}（掉线前有下游的：${
        before.filter((b) => b.children > 0).map((b) => `#${b.idx}(${b.children})`).join(' ') || '无'
      }）`
    )

    // 拆传输层
    for (const s of picked) {
      await s.room.suspendTransport()
    }
    const tDrop = Date.now()

    // 掉线窗口内主播持续发布
    await sleep(outageMs)
    const tOutageEnd = Date.now()
    const during = coverageSnapshot()
    // 掉线窗口内仍在在线的观众（不含本轮掉线者）
    const droppedSet = new Set(dropIdx)
    const onlineViewers = during.peers.filter((p) => p.role !== 'pub' && !droppedSet.has(p.idx))
    const onlineComplete = onlineViewers.filter(
      (p) => p.missingCount === 0 && p.mismatch === 0
    ).length
    const onlineMismatch = onlineViewers.reduce((n, p) => n + p.mismatch, 0)
    // 掉线窗口内「内容不完整」的在线观众明细：谁缺、缺哪些、当时挂在谁下面
    //
    // 「缺」必须分类，否则分不清两种完全不同的情况：
    //   历史洞（缺口落在自身连续进度 selfSeq 之下）：上游的 bootstrap 水位线把这一段跳过去了，
    //     按设计「不投递」→ 这是**设计使然**，不是掉线丢流；
    //   尾部滞后（缺口在 selfSeq 之上）：还在飞的片段 / 正在向上游补齐 → 正常。
    // 两者都不是 = 无法解释的静默丢包，必须判失败。
    const onlineIncomplete = onlineViewers
      .filter((p) => p.missingCount > 0 || p.mismatch > 0)
      .map((p) => {
        const runs = (p.missingRuns || []).map((r) => {
          const historical = r.to < p.selfSeq
          if (historical) {
            const ok = p.bootstrapRecv >= 1 && p.seqHasHoles === true
            return { ...r, kind: 'historical', attributable: ok, reason: ok ? 'bootstrap-watermark' : 'unexplained' }
          }
          // 尾部滞后：在途（末尾 1 片，与 coverageSnapshot 的「容忍 1 片在途」口径一致）
          // 或正在向上游要缺口，都算正常；超出这个范围又没在补齐 = 无法解释的静默丢包。
          const inFlight = r.from === during.publishedMax - 1 && r.to === during.publishedMax - 1
          const ok = p.pendingFill === true || inFlight
          return {
            ...r,
            kind: 'tail',
            attributable: ok,
            reason: p.pendingFill ? 'pending-fill' : inFlight ? 'in-flight-lag' : 'unexplained',
          }
        })
        const historicalRuns = runs.filter((r) => r.kind === 'historical')
        return {
          idx: p.idx,
          missingCount: p.missingCount,
          missing: p.missing,
          missingFrom: p.missingFrom,
          missingTo: p.missingTo,
          missingContiguous: p.missingContiguous,
          missingRunCount: runs.length,
          missingRuns: runs,
          historicalRunCount: historicalRuns.length,
          tailRunCount: runs.length - historicalRuns.length,
          pendingFill: p.pendingFill,
          mismatch: p.mismatch,
          parentIdx: p.parentIdx,
          children: p.children,
          conns: p.conns,
          selfSeq: p.selfSeq,
          received: p.received,
          seqHasHoles: p.seqHasHoles,
          bootstrapRecv: p.bootstrapRecv,
          fillRecv: p.fillRecv,
          gaps: p.gaps,
          filled: p.filled,
          proactiveFill: p.proactiveFill,
          peerAhead: p.peerAhead,
          // 是否**每一段**缺口都能解释
          attributable: runs.every((r) => r.attributable),
          unexplainedRuns: runs.filter((r) => !r.attributable),
        }
      })
    console.log(
      `[rec] 掉线窗口 ${outageMs} ms：已发布到 seq ${during.publishedMax}，` +
        `在线 ${onlineViewers.length} 个观众完整 ${onlineComplete}，不一致 ${onlineMismatch}`
    )
    if (onlineIncomplete.length) {
      console.log(
        `[rec]   掉线窗口内内容不完整的在线观众：` +
          onlineIncomplete
            .map(
              (p) =>
                `#${p.idx}(缺 ${p.missingCount} 片 [${p.missingFrom}-${p.missingTo}]` +
                `${p.missingContiguous ? '连续' : '不连续'}，段数 ${p.missingRunCount}` +
                `（历史 ${p.historicalRunCount}/尾部 ${p.tailRunCount}），上游 #${p.parentIdx ?? '无'}，` +
                `自序 ${p.selfSeq}，洞=${p.seqHasHoles ? 'Y' : 'N'}，boot=${p.bootstrapRecv}，` +
                `补齐中=${p.pendingFill ? 'Y' : 'N'}，归因=${p.attributable ? '可归因' : '无法解释'})`
            )
            .join(' | ')
      )
    }

    // 恢复传输层
    // 边缘线必须在**恢复这一刻**采集：主播在「等重新入网」期间还在继续发布，
    // 如果等到连上之后再取边缘线，边缘会被推高，新分片判据就失去意义。
    const resumeEdge = publishedMax()
    for (const s of picked) {
      await s.room.resumeTransport()
    }
    const tResume = Date.now()

    // 等重新入网（有连接 + 有上游）
    const reconnected = await waitFor(
      () => picked.every((s) => s.room.conns.size > 0 && !!s.room.parentPeerId),
      recoverMs
    )
    console.log(
      `[rec] 重新入网：${reconnected.ok ? '成功' : '超时'}，耗时 ${reconnected.ms} ms（从恢复传输层算起）`
    )

    // 等追平直播边缘。
    //
    // 判据必须是「**真的收到了新分片**」：bootstrap 兜底包会把 selfSeq 直接推到
    // watermark，只看 selfSeq 会把「只拿到兜底包、一个新包都没收到」误判成追平。
    // 边缘线 resumeEdge 已在恢复那一刻采集：
    //   selfSeq >= 边缘线（连续性追上了） 且 收到过 seq > 边缘线的新分片（内容真的续上了）
    const newFramesSince = (s) => {
      let n = 0
      for (const q of s.seqMap.keys()) if (q > resumeEdge) n += 1
      return n
    }
    const caught = await waitFor(
      () => picked.every((s) => s.room.selfSeq >= resumeEdge && newFramesSince(s) > 0),
      catchupMs
    )
    console.log(
      `[rec] 追平：${caught.ok ? '已追平' : '超时未追平'}，恢复时边缘 seq=${resumeEdge}，耗时 ${caught.ms} ms` +
        `（新分片 ${picked.map((s) => `#${s.idx}:${newFramesSince(s)}`).join(' ')}）`
    )

    // 再等一会儿，让补发/重同步稳定下来
    await sleep(3000)
    const after = coverageSnapshot()

    // 逐个掉线 peer 的恢复画像
    const detail = picked.map((s) => {
      const b = before.find((x) => x.idx === s.idx)
      const a = after.peers.find((x) => x.idx === s.idx)
      const fillRecvDelta = s.room.stats.fillRecv - b.stats.fillRecv
      const bootDelta = a.bootstrapRecv - b.stats.bootstrapRecv
      // 掉线期间「名义上」可能缺失的序号区间：掉线前最后收到的序号 -> 掉线窗口内主播发布到的最大序号
      const missFrom = b.selfSeq + 1
      const missTo = Math.max(publishedAtDrop, during.publishedMax)
      const noGap = missTo < missFrom
      //
      // 真正缺失的序号必须按 **peer 自己最后的内容** 来算，不能直接用上面这个区间：
      // 「拆传输层」是异步的（leave topic + 断连要一会儿才真正生效），
      // peer 在拆除窗口里往往还收到了末尾几片。用掉线前的快照推算，
      // 会把「它其实已经拿到的那几片」也算成缺口 → 明明补齐了却被判成「未恢复」。
      // 真值就是：这段区间里，它**最终没有内容**的那些序号。
      const actualGap = []
      if (!noGap) {
        for (let q = missFrom; q <= missTo; q++) if (!s.seqMap.has(q)) actualGap.push(q)
      }
      const gapLen = actualGap.length
      // 证据：是否真的收到了「携带缺口序号的补发帧（FILL）」
      // 必须**逐个序号**都被 FILL 覆盖：只收到其中 1 帧不足以证明缺口被补回。
      const fillSeqsInGap = actualGap.filter((q) => s.room.fillSeqs.has(q))
      const fillCovered = gapLen === 0 || fillSeqsInGap.length >= gapLen
      // 自己丢的那一段，是不是真的补回来了（这一段现在有内容）
      const ownGapContentOk = gapLen === 0
      const newFrames = newFramesSince(s)
      // 追上直播边缘：**必须有新内容**，光有 selfSeq 不算（bootstrap 会把 selfSeq 推上去）
      const liveEdgeReached = s.room.selfSeq >= resumeEdge && newFrames > 0
      // 恢复方式分类：**按「自己丢的那一段」的证据**分类，
      // 不能看「总缺包数」——peer 可能本来就背着上游继承来的历史洞（bootstrap 水位线跳过的那一段），
      // 那是别人的账，不能算成「这次掉线没恢复」。
      //   backfill        = 自己丢的那一段被补回来了，且有携带该序号的 FILL 帧为证
      //   bootstrap-resync = 自己丢的那一段补不回来（超缓存窗口），靠 bootstrap 跳到直播边缘
      //   not-recovered   = 既没补齐、也没接上直播边缘（两头都没有）
      const backfilled = fillCovered && ownGapContentOk
      const resynced = !backfilled && bootDelta > 0 && liveEdgeReached
      const resyncMode = backfilled ? 'backfill' : resynced ? 'bootstrap-resync' : 'not-recovered'
      return {
        idx: s.idx,
        before: {
          selfSeq: b.selfSeq,
          parentIdx: b.parentIdx,
          children: b.children,
          childIdx: b.childIdx,
          gaps: b.stats.gaps,
          filled: b.stats.filled,
          fillRecv: b.stats.fillRecv,
          bootstrapRecv: b.stats.bootstrapRecv,
        },
        after: {
          selfSeq: a.selfSeq,
          parentIdx: a.parentIdx,
          children: a.children,
          conns: a.conns,
          received: a.received,
          missingCount: a.missingCount,
          missing: a.missing,
          mismatch: a.mismatch,
          depth: a.depth,
          cycle: a.cycle,
          root: a.root,
          gaps: a.gaps,
          filled: a.filled,
          fillRecv: a.fillRecv,
          bootstrapRecv: a.bootstrapRecv,
          stale: a.stale,
        },
        delta: {
          gaps: a.gaps - b.stats.gaps,
          filled: a.filled - b.stats.filled,
          fillRecv: fillRecvDelta,
          bootstrapRecv: bootDelta,
          selfSeq: a.selfSeq - b.selfSeq,
        },
        gapRange: { from: missFrom, to: missTo },
        actualGap: actualGap.slice(0, 64),
        actualGapLen: gapLen,
        noGap,
        fillSeqsInGap,
        gapLen,
        fillCovered,
        ownGapContentOk,
        newFrames,
        liveEdgeReached,
        backfilled,
        resynced,
        // 内容恢复口径：
        //   backfill       = 缺口全部补回且逐片一致（历史内容真的回来了）
        //   bootstrap-resync = 历史缺口按设计不可恢复，但接上了直播边缘（有新分片）
        //   not-recovered  = 两头都没有
        contentRecovered: backfilled,
        resyncMode,
      }
    })

    // 掉线者的原下游是否换了上游（重挂载）
    const reparent = []
    for (const b of before) {
      for (const c of b.childIdx) {
        const now = after.peers.find((x) => x.idx === c)
        const dur = during.peers.find((x) => x.idx === c)
        reparent.push({
          dropped: b.idx,
          child: c,
          beforeParent: b.idx,
          duringParent: dur ? dur.parentIdx : null,
          afterParent: now ? now.parentIdx : null,
          // 掉线期间：原下游不再由掉线者供给（要么换了上游，要么暂时没有上游）
          lostParentDuringOutage: !dur || dur.parentIdx !== b.idx,
          // 掉线期间就已经换到别的上游
          switchedDuringOutage: !!dur && dur.parentIdx !== null && dur.parentIdx !== b.idx,
          // 恢复后：原下游重新挂到某个有效上游，且树无环、根为主播
          afterOk: !!now && now.parentIdx !== null && !now.cycle && now.root === 0,
          // 恢复后：原下游没有收到过内容不一致的帧（历史缺包允许存在，见长掉线口径）
          afterContentOk: !!now && now.mismatch === 0,
          missingCount: now ? now.missingCount : null,
          mismatch: now ? now.mismatch : null,
        })
      }
    }

    console.log(
      `[rec] 恢复后：完整 ${after.complete}/${peerCount - 1}，不一致 ${after.mismatchTotal}，` +
        `有上游 ${after.withParent}，成环 ${after.cycles.length}，根非主播 ${after.badRoot.length}`
    )
    for (const d of detail) {
      console.log(
        `    掉线者 #${d.idx}：selfSeq ${d.before.selfSeq} -> ${d.after.selfSeq}，` +
          `上游 #${d.before.parentIdx ?? '无'} -> #${d.after.parentIdx ?? '无'}（#0 = 主播），` +
          `缺包 ${d.after.missingCount}` +
          `（不一致 ${d.after.mismatch}），实际缺口 ${d.actualGapLen} 片` +
          `（名义区间 ${d.gapRange.from}-${d.gapRange.to}），gaps+${d.delta.gaps}，filled+${d.delta.filled}，` +
          `fillRecv+${d.delta.fillRecv}，bootstrapRecv+${d.delta.bootstrapRecv}，恢复方式=${d.resyncMode}`
      )
    }
    for (const r of reparent) {
      console.log(
        `    原下游 #${r.child}（原上游 #${r.dropped}）：掉线期间上游 #${r.duringParent ?? '无'}，` +
          `恢复后上游 #${r.afterParent}，缺包 ${r.missingCount}（不一致 ${r.mismatch}）`
      )
    }

    rounds.push({
      round: round + 1,
      outageMs,
      outageActualMs: tOutageEnd - tDrop,
      seed: seed + round * 7919,
      droppedIdx: dropIdx,
      forcedIdx: forced ? forced.idx : null,
      droppedBefore: before,
      publishedAtDrop,
      publishedDuring: during.publishedMax,
      reconnected: {
        ok: reconnected.ok,
        ms: reconnected.ms,
        fromResume: true,
        resumeAt: tResume,
        outageEndAt: tOutageEnd,
      },
      caughtUp: { ok: caught.ok, ms: caught.ms, resumeEdgeSeq: resumeEdge },
      duringOutage: {
        publishedMax: during.publishedMax,
        complete: during.complete,
        mismatchTotal: during.mismatchTotal,
        withParent: during.withParent,
        cycles: during.cycles,
        onlineExpected: onlineViewers.length,
        onlineComplete,
        onlineMismatch,
        onlineIncomplete,
      },
      after: {
        publishedMax: after.publishedMax,
        complete: after.complete,
        mismatchTotal: after.mismatchTotal,
        withParent: after.withParent,
        cycles: after.cycles,
        badRoot: after.badRoot,
        peers: after.peers,
      },
      droppedDetail: detail,
      reparent,
    })
  }

  // ── 收尾发布（验证掉线 peer 恢复后还能继续收新包） ─────────────
  const beforeFinal = publishedMax()
  await sleep(3000)
  publishing = false
  await publisherLoop
  const finalMax = publishedMax()

  const final = coverageSnapshot()
  console.log(`\n[rec] 收尾：已发布 ${finalMax} 片（收尾阶段新增 ${finalMax - beforeFinal} 片）`)

  // ── 断言 ──────────────────────────────────────────────────────
  const assertions = []
  const assertOk = (name, ok, detail, skipped = false) => {
    assertions.push({ name, ok: !!ok, skipped: !!skipped, detail: String(detail) })
    return !!ok
  }

  // 基线：先证明「树长好了、数据到了」，再看覆盖率。
  // 否则覆盖率/追平/内容这些数字全是假的。
  assertOk(
    '基线：组网健康（主播有下游、每个观众有唯一上游、无环、根为主播）',
    healthGate.ok &&
      healthAtGate.pubChildren > 0 &&
      healthAtGate.withoutParent === 0 &&
      healthAtGate.cycles === 0 &&
      healthAtGate.rootsNotPub === 0,
    `门禁 ${healthGate.ok ? '通过' : '超时'}（${healthGate.ms} ms）：主播连接 ${healthAtGate.pubConns}，` +
      `下游 ${healthAtGate.pubChildren}，无上游 ${healthAtGate.withoutParent}，环 ${healthAtGate.cycles}，` +
      `根非主播 ${healthAtGate.rootsNotPub}`
  )
  assertOk(
    '基线：所有观众都收到了数据（数据门禁）',
    dataGate.ok,
    `门禁 ${dataGate.ok ? '通过' : '超时'}（${dataGate.ms} ms），收到数据的观众 ${healthAtData.received}/${healthAtData.viewers}`
  )
  assertOk(
    '基线：所有观众收齐已发布分片且逐片一致',
    baseline.complete === peerCount - 1 && baseline.mismatchTotal === 0,
    `完整 ${baseline.complete}/${peerCount - 1}，不一致 ${baseline.mismatchTotal} 片`
  )

  for (const r of rounds) {
    const tag = `第 ${r.round} 轮(掉线 ${r.outageMs}ms)`
    const incomplete = r.duringOutage.onlineIncomplete || []
    const unexplained = incomplete.filter((p) => !p.attributable)
    // ── 内容正确性：这是**硬不变量**，任何情况下都不允许错包 ──
    assertOk(
      `${tag}【内容一致性】：掉线期间在线观众错包为 0（收到的分片逐片 sha256 一致）`,
      r.duringOutage.onlineMismatch === 0,
      `在线观众 ${r.duringOutage.onlineExpected} 个，完整 ${r.duringOutage.onlineComplete}，` +
        `不一致 ${r.duringOutage.onlineMismatch} 片` +
        (incomplete.length
          ? `；不完整 ${incomplete.length} 人（缺口均可解释 ${incomplete.length - unexplained.length}，` +
            `无法解释 ${unexplained.length}）`
          : '')
    )
    // ── 缺口可归因：每一段缺口都必须是「设计使然的水位线洞」或「在途/补齐中」 ──
    assertOk(
      `${tag}：掉线期间在线观众的每一段缺口都可解释（历史洞=已越过的 bootstrap 水位线 / 尾部=在途或补齐中）`,
      unexplained.length === 0,
      incomplete.length
        ? incomplete
            .map(
              (p) =>
                `#${p.idx} 段 ${p.missingRunCount}（历史 ${p.historicalRunCount}/尾部 ${p.tailRunCount}）` +
                `boot=${p.bootstrapRecv} 洞=${p.seqHasHoles ? 'Y' : 'N'} 补齐中=${p.pendingFill ? 'Y' : 'N'}` +
                (p.unexplainedRuns.length
                  ? ` 未解释=[${p.unexplainedRuns
                      .map((x) => `${x.from}-${x.to}(${x.kind})`)
                      .join(',')}]`
                  : ' 全部可解释')
            )
            .join(' | ')
        : '本轮掉线窗口内所有在线观众覆盖完整'
    )
    // ── 新回归断言：历史洞段数不得超过该观众收到的 bootstrap 帧数 ──
    //   一次水位线跳跃最多制造一段历史洞；若历史洞段数 > bootstrap 帧数，
    //   说明存在**无法用水位线解释的丢包**（零散静默丢包）→ 必须失败。
    const holeOverflow = incomplete.filter(
      (p) => p.historicalRunCount > p.bootstrapRecv
    )
    assertOk(
      `${tag}【回归】：掉线期间在线观众的历史缺口段数不超过其收到的 bootstrap 帧数（不存在未被水位线解释的丢包）`,
      holeOverflow.length === 0,
      incomplete.length
        ? incomplete
            .map((p) => `#${p.idx} 历史段 ${p.historicalRunCount} vs bootstrap ${p.bootstrapRecv}`)
            .join(' | ')
        : '本轮掉线窗口内所有在线观众覆盖完整'
    )
    assertOk(
      `${tag}：掉线 peer 重新入网（有连接、有上游）`,
      r.reconnected.ok,
      `耗时 ${r.reconnected.ms} ms`
    )
    assertOk(
      `${tag}：掉线 peer 追平直播边缘（selfSeq 追上恢复时边缘，且真的收到了新分片）`,
      r.caughtUp.ok,
      `恢复时边缘 seq=${r.caughtUp.resumeEdgeSeq}，耗时 ${r.caughtUp.ms} ms，` +
        `新分片 ${r.droppedDetail.map((d) => `#${d.idx}:${d.newFrames}`).join(' ')}`
    )
    // ── 拓扑：与内容一致性分开断言 ──
    assertOk(
      `${tag}【拓扑】：恢复后转发树重建（唯一上游、无环、根为主播）`,
      r.after.withParent === peerCount - 1 &&
        r.after.cycles.length === 0 &&
        r.after.badRoot.length === 0,
      `有上游 ${r.after.withParent}/${peerCount - 1}，成环 ${JSON.stringify(r.after.cycles)}，` +
        `根非主播 ${JSON.stringify(r.after.badRoot)}`
    )
    assertOk(
      `${tag}【内容一致性】：恢复后所有观众收到的分片逐片 sha256 一致（无错包）`,
      r.after.mismatchTotal === 0,
      `不一致 ${r.after.mismatchTotal} 片`
    )
    const rep = r.reparent
    if (rep.length === 0) {
      // 场景未被触发：不能算「通过」，记为未触发
      assertOk(
        `${tag}：掉线者的原下游重新挂到新上游`,
        true,
        '本轮掉线的 peer 没有下游（该场景未被触发）',
        true
      )
    } else {
      assertOk(
        `${tag}：掉线者的原下游在掉线期间失去该上游，且恢复后重新挂到有效上游（无环、根为主播）`,
        rep.every((x) => x.lostParentDuringOutage && x.afterOk),
        rep
          .map(
            (x) =>
              `#${x.child}: 掉线期间上游#${x.duringParent ?? '无'}，恢复后#${x.afterParent}` +
              `，失联=${x.lostParentDuringOutage}，恢复有效=${x.afterOk}，缺包 ${x.missingCount}`
          )
          .join(' | ')
      )
      assertOk(
        `${tag}：原下游恢复后没有收到内容不一致的帧`,
        rep.every((x) => x.afterContentOk),
        rep.map((x) => `#${x.child}: 不一致 ${x.mismatch} 片`).join(' | ')
      )
    }
    // ── 恢复方式：要么补齐（内容回来了），要么重同步到直播边缘（内容按设计不可回溯） ──
    const backfilled = r.droppedDetail.filter((d) => d.resyncMode === 'backfill')
    const resynced = r.droppedDetail.filter((d) => d.resyncMode === 'bootstrap-resync')
    const notRecovered = r.droppedDetail.filter((d) => d.resyncMode === 'not-recovered')
    assertOk(
      `${tag}：掉线 peer 要么补齐、要么重同步到直播边缘（不允许两头都没有）`,
      notRecovered.length === 0,
      `补齐 ${backfilled.length}/${r.droppedDetail.length}，重同步 ${resynced.length}/${r.droppedDetail.length}，` +
        `未恢复 ${notRecovered.length}/${r.droppedDetail.length}`
    )
    // ── 证据链：补齐必须由「携带该序号的 FILL 帧」证明；重同步必须由 bootstrap 帧 + 新分片证明 ──
    assertOk(
      `${tag}：补齐的缺口由携带该序号的补发帧（FILL）逐片证明`,
      backfilled.every((d) => d.noGap || (d.fillCovered && d.fillSeqsInGap.length >= d.gapLen)),
      backfilled.length
        ? backfilled
            .map(
              (d) =>
                `#${d.idx} 实际缺口 ${d.actualGapLen} 片（名义区间 ${d.gapRange.from}-${d.gapRange.to}），` +
                `其中带 FILL 证据的 ${d.fillSeqsInGap.length} 片，fillRecv+${d.delta.fillRecv}` +
                (d.actualGapLen === 0 ? '（拆除传输层期间已收到窗口末尾几片，实际没丢）' : '')
            )
            .join(' | ')
        : '本轮没有补齐成功的 peer'
    )
    assertOk(
      `${tag}：重同步的 peer 收到 bootstrap 帧且接上了直播边缘（selfSeq 追上边缘且收到新分片）`,
      resynced.every(
        (d) =>
          d.delta.bootstrapRecv > 0 &&
          d.after.selfSeq >= r.caughtUp.resumeEdgeSeq &&
          d.newFrames > 0
      ),
      resynced.length
        ? resynced
            .map(
              (d) =>
                `#${d.idx} bootstrapRecv+${d.delta.bootstrapRecv}，新分片 ${d.newFrames}，` +
                `selfSeq ${d.before.selfSeq}->${d.after.selfSeq}（边缘 ${r.caughtUp.resumeEdgeSeq}）`
            )
            .join(' | ')
        : '本轮没有走重同步的 peer'
    )
    assertOk(
      `${tag}：恢复的掉线 peer 保留了身份与房间状态（peerId 不变、selfSeq 递增）`,
      r.droppedDetail.every((d) => d.after.selfSeq > d.before.selfSeq),
      r.droppedDetail
        .map((d) => `#${d.idx} selfSeq ${d.before.selfSeq}->${d.after.selfSeq}`)
        .join(' | ')
    )
  }

  const finalViewers = final.peers.filter((p) => p.role !== 'pub')
  // 尾部判据：必须真的收到「最后一轮之后新发布」的分片，
  // 不能只看 selfSeq（bootstrap 会直接把 selfSeq 推到 watermark，不等于收到了新包）。
  const tailDetail = instances
    .filter((s) => s.role !== 'pub')
    .map((s) => {
      let n = 0
      for (const q of s.seqMap.keys()) if (q > beforeFinal) n += 1
      return { idx: s.idx, newFrames: n }
    })
  const receivedTail = tailDetail.filter((d) => d.newFrames > 0).length
  assertOk(
    '恢复后全体（含掉线 peer）继续收到新发布的分片',
    receivedTail >= finalViewers.length,
    `收尾阶段新增 ${finalMax - beforeFinal} 片，收到新片的观众 ${receivedTail}/${finalViewers.length}` +
      `（最少 ${Math.min(...tailDetail.map((d) => d.newFrames))} 片）`
  )
  assertOk(
    '恢复后无回环、无根异常',
    final.cycles.length === 0 && final.badRoot.length === 0,
    `成环 ${JSON.stringify(final.cycles)}，根非主播 ${JSON.stringify(final.badRoot)}`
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
      chunkSize,
      intervalMs: interval,
      settleMs: settleDuration,
      seed,
      dropCount,
      keepaliveIntervalMs: keepaliveMs,
      peerTimeoutMs,
      outagePlan: outageList,
      publisherExcluded: '主播（idx 0）不掉线',
      scope: '同机 N 实例组网（同一 IP / 同一 NAT），非跨 NAT',
      outageMeaning:
        '掉线 = 拆传输层（hyperswarm leave topic + 断连），房间状态保留（peerId / selfSeq / 补发缓存）；DHT 不销毁',
      caveats: [
        'bootstrap 重同步 ≠ 内容恢复：bootstrap 是「init 段 + 关键帧尾巴」，'
          + '它把连续序号直接推到 watermark 并跳过缺失媒体，因此长掉线（>补发缓存窗口）'
          + '的 peer 历史分片仍是缺包状态（报告里的 缺包 计数），只是不再有错包（不一致 0）；'
          + '「内容一致性」断言只保证收到的每一帧 sha256 正确，不保证历史分片齐全',
        '短掉线（补发缓存窗口内）走 FILL 补齐：缺口区间由携带该序号的 FILL 帧逐个证明',
        'bootstrap 水位线跳过的历史分片会沿转发链被下游继承 → 下游也会缺同一段；'
          + '这是「流必须连续 + bootstrap 不投递缺失媒体」的必然结果（bootstrap ≠ 内容恢复），'
          + '不是掉线丢流。报告 disclosures 段如实记录了受影响观众与缺口区间',
        '同机 N 实例组网（同一 IP / 同一 NAT），不是跨机 / 跨 NAT 结论',
        `DHT 为自建引导节点（127.0.0.1），不是公网 DHT 结论`,
        `连接上限 MAX_PEERS=${MAX_PEERS} 未抬高；主播只能直连 7 个 peer，其余靠中继成链`,
        '主播（idx 0）不掉线；掉主播是另一个场景',
      ],
    },
    gates: {
      health: { ok: healthGate.ok, ms: healthGate.ms, snapshot: healthAtGate },
      data: { ok: dataGate.ok, ms: dataGate.ms, snapshot: healthAtData },
    },
    baseline,
    rounds,
    final: {
      publishedMax: finalMax,
      complete: final.complete,
      mismatchTotal: final.mismatchTotal,
      withParent: final.withParent,
      cycles: final.cycles,
      badRoot: final.badRoot,
      peers: final.peers,
    },
    // 口径变更披露（如实保留原始数字）
    disclosures: [
      {
        topic: '掉线窗口内其余观众的覆盖完整性（原口径：覆盖完整且逐片一致）',
        replacedBy: [
          '【内容一致性】掉线期间在线观众错包为 0（硬不变量，未收窄）',
          '掉线期间在线观众的每一段缺口都可解释（历史洞=已越过的 bootstrap 水位线 / 尾部=在途或补齐中）',
          '【回归】掉线期间在线观众的历史缺口段数不超过其收到的 bootstrap 帧数',
        ],
        reason:
          'bootstrap 会把连续序号直接推到 watermark 并跳过缺失媒体（bootstrap ≠ 内容恢复），'
          + '被跳过的那一段历史分片沿转发链被下游继承 —— 这是「直播流必须连续」这一设计的必然结果，'
          + '不是掉线丢流。因此「在线观众必须覆盖完整」在设计上不成立，'
          + '而「收到的每一帧内容必须正确」（错包=0）仍是硬不变量。',
        rounds: rounds.map((r) => {
          const inc = r.duringOutage.onlineIncomplete || []
          return {
            round: r.round,
            outageMs: r.outageMs,
            onlineExpected: r.duringOutage.onlineExpected,
            onlineComplete: r.duringOutage.onlineComplete,
            onlineMismatch: r.duringOutage.onlineMismatch,
            incomplete: inc.length,
            attributable: inc.filter((p) => p.attributable).length,
            unexplained: inc.filter((p) => !p.attributable).length,
            detail: inc.map((p) => ({
              idx: p.idx,
              missingFrom: p.missingFrom,
              missingTo: p.missingTo,
              runs: p.missingRunCount,
              historicalRuns: p.historicalRunCount,
              tailRuns: p.tailRunCount,
              bootstrapRecv: p.bootstrapRecv,
              seqHasHoles: p.seqHasHoles,
              attributable: p.attributable,
              reasons: (p.missingRuns || []).map((x) => `${x.from}-${x.to}:${x.kind}:${x.reason}`),
            })),
          }
        }),
      },
    ],
    assertions,
  }

  console.log('\n[rec] ==== 断言 ====')
  for (const a of assertions) {
    console.log(`  ${a.skipped ? 'SKIP' : a.ok ? 'PASS' : 'FAIL'}  ${a.name}  [${a.detail}]`)
  }

  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2))
    console.log(`  报告已写入    : ${outFile}`)
  }

  await cleanupInstances()

  if (failed.length) {
    console.error(`\n[rec] ${failed.length} 条断言未通过：${failed.map((a) => a.name).join('；')}`)
    process.exit(1)
  }
  console.log('\n[rec] 全部断言通过')
  process.exit(0)
}

/** 释放所有 peer（无论主流程成功还是抛错） */
async function cleanupInstances() {
  while (liveInstances.length) {
    const s = liveInstances.pop()
    try {
      await s.room.stop()
    } catch {
      /* ignore */
    }
  }
}

main().catch(async (err) => {
  console.error('[rec] 失败:', err)
  await cleanupInstances()
  process.exit(1)
})
