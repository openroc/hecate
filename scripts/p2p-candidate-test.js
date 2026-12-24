'use strict'
//
// 阶段二实测：候选人交换（peer 之间交换「已建立媒体关系的 peer」）的 A/B 对照。
//
// 口径说明（重要）：
//   本脚本在**一台机器**上启动 N 个逻辑 peer 实例（每个实例有独立的
//   HyperDHT 实例、独立 UDP 端口、独立 peerId、独立的 hyperswarm 连接），
//   全部加入同一个 topic。这是**同机 30 实例组网**，不是跨 NAT / 跨机测试。
//
// 对照设计：
//   - 两个 arm 用**同一个种子**决定启动顺序（同样的错峰次序、同样的房间拓扑压力），
//     唯一差别是 `candidateExchange` 开 / 关；
//   - 两个 arm 用**不同的 topic**（room-on / room-off），避免两边的 peer 互相发现；
//   - 两个 arm 用**不同的端口段**，避免 UDP 端口冲突。
//
// 度量（下面这些是**观察指标**，不是硬断言 —— 组网拓扑本身有随机性）：
//   - 树深度分布（hop 直方图）
//   - 拿到上游的时间（time-to-upstream）
//   - 候选拨号成功率 —— candidateDialOk / candidateDials
//   - 候选来源的连接里，有多少真的挂上了上游/下游身份
//     （candidateConns / candidateParents / candidateUpstream / candidateDownstream）
//
// 硬断言（任一条不过 -> exit(1)）：
//   1. 树根唯一，且是主播
//   2. 没有环（每个 peer 沿 parent 链都能走到根）
//   3. 非主播 peer 都有上游
//   4. 任何 peer 的连接数不超过 MAX_PEERS（7）
//   5. 同一个 peer 不会同时连两条连接（按 publicKey 去重）
//   6. on 组：候选帧确实被收到过、候选确实进了池、确实主动拨过号
//   7. off 组：候选相关统计全为 0
//
// 用法：
//   node scripts/p2p-candidate-test.js --peers 30 --room cand30 \
//        --bootstrap 127.0.0.1:49737 --port-base 50600 --settle-ms 45000 \
//        --seed 20261224 --out evidence/candidate-exchange-report.json
//

const fs = require('fs')
const path = require('path')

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

/** 确定性伪随机（LCG）：同样的种子 -> 同样的启动顺序 */
function makeRng(seed) {
  let s = Number(seed) >>> 0
  return function next() {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    return s / 0x7fffffff
  }
}

/** 用种子打乱启动顺序（主播永远第一个起） */
function shuffledOrder(count, seed) {
  const rnd = makeRng(seed)
  const idx = []
  for (let i = 1; i < count; i++) idx.push(i)
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1))
    const t = idx[i]
    idx[i] = idx[j]
    idx[j] = t
  }
  return [0].concat(idx)
}

function percentile(sorted, p) {
  if (!sorted.length) return null
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[i]
}

/** 跑一个 arm（开或关候选交换） */
async function runArm(opts) {
  const {
    arm,
    peerCount,
    roomId,
    bootstrapList,
    portBase,
    settleMs,
    order,
  } = opts

  console.log(`\n[${arm}] 启动 ${peerCount} 个 peer（topic=${roomId}，端口 ${portBase}-${portBase + peerCount - 1}）`)
  const instances = []
  for (const idx of order) {
    const role = idx === 0 ? 'pub' : 'peer'
    const room = new P2PRoom(roomId, {
      bootstrap: bootstrapList,
      role,
      dhtPort: portBase + idx,
      firewalled: false,
      ephemeral: false,
      candidateExchange: arm === 'on',
    })
    const st = {
      idx,
      role,
      room,
      peerIdHex: room.peerId.toString('hex'),
      startedAt: Date.now(),
      firstParentAt: null, // 拿到上游的时刻（相对起点的毫秒数）
      maxConns: 0,
      connectEvents: 0,
      closeEvents: 0,
      connErrors: [],
      hopSamples: [],
    }
    room.__st = st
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
    await room.start()
    await sleep(200) // 错峰启动
  }
  console.log(`[${arm}] 全部 peer 已加入 topic，等待组网稳定`)

  // 轮询：记录「拿到上游的时间」和连接数峰值
  const poll = setInterval(() => {
    for (const s of instances) {
      if (s.firstParentAt === null && s.room.parent) {
        s.firstParentAt = Date.now() - s.startedAt
      }
      s.maxConns = Math.max(s.maxConns, s.room.conns.size)
    }
  }, 200)

  const settleStart = Date.now()
  let lastTotal = -1
  let stableSince = Date.now()
  while (Date.now() - settleStart < settleMs) {
    await sleep(1000)
    const total = instances.reduce((n, s) => n + s.room.conns.size, 0)
    const connected = instances.filter((s) => s.room.conns.size > 0).length
    if (total !== lastTotal) {
      lastTotal = total
      stableSince = Date.now()
    } else if (Date.now() - stableSince > 8000 && connected === peerCount) {
      break
    }
  }
  clearInterval(poll)
  const settleDuration = Date.now() - settleStart
  console.log(`[${arm}] 稳定等待 ${settleDuration} ms`)

  // ── 拓扑快照 ────────────────────────────────────────────────
  const byId = new Map(instances.map((s) => [s.peerIdHex, s]))
  const peers = instances.map((s) => {
    const parent = s.room.parentPeerId ? s.room.parentPeerId.toString('hex') : null
    const hops = [...s.room.peers.values()].map((p) => p.hop).filter((h) => h !== 0xffff)
    // 「先当候选、后连上」的连接：看它现在是不是我的上游
    const parentConn = s.room.parent
    const parentPeer = parentConn ? s.room.peers.get(parentConn) : null
    // 「我主动拨的」连接：更严格的一档口径
    const candConns = [...s.room.peers.values()].filter((p) => p.wasCandidate).length
    const dialedConns = [...s.room.peers.values()].filter((p) => p.dialedByMe).length
    return {
      idx: s.idx,
      role: s.role,
      peerId: s.peerIdHex,
      parent,
      parentFromCandidate: !!(parentPeer && parentPeer.wasCandidate),
      parentDialedByMe: !!(parentPeer && parentPeer.dialedByMe),
      candConns,
      dialedConns,
      hop: s.room.hop,
      conns: s.room.conns.size,
      maxConns: s.maxConns,
      children: s.room.children.size,
      relations: s.room.mediaRelations(),
      firstParentMs: s.firstParentAt,
      connectEvents: s.connectEvents,
      closeEvents: s.closeEvents,
      selfSeq: s.room.selfSeq,
      cand: { ...s.room.stats },
      candPool: s.room.candidates.size,
      connErrors: s.connErrors,
      hopSamples: hops,
    }
  })

  // 同一 publicKey 连了两条 -> 重复连接
  let duplicateConns = 0
  for (const s of instances) {
    const seen = new Map()
    for (const p of s.room.peers.values()) {
      if (!p.pk) continue
      const k = p.pk.toString('hex')
      seen.set(k, (seen.get(k) || 0) + 1)
    }
    for (const n of seen.values()) if (n > 1) duplicateConns += n - 1
  }

  // 根 / 环
  const roots = peers.filter((p) => p.parent === null)
  const noParent = peers.filter((p) => p.parent === null && p.role !== 'pub')
  let cycles = 0
  let maxChain = 0
  for (const p of peers) {
    const visited = new Set([p.peerId])
    let cur = p
    let chain = 0
    while (cur.parent) {
      const nxt = byId.get(cur.parent)
      if (!nxt) break
      if (visited.has(nxt.peerId)) {
        cycles += 1
        break
      }
      visited.add(nxt.peerId)
      cur = nxt
      chain += 1
      if (chain > peers.length) {
        cycles += 1
        break
      }
    }
    if (chain > maxChain) maxChain = chain
  }

  // 深度直方图 + time-to-upstream
  const depthHistogram = {}
  for (const p of peers) {
    const h = p.hop === 0xffff ? 'unknown' : String(p.hop)
    depthHistogram[h] = (depthHistogram[h] || 0) + 1
  }
  const ttus = peers
    .filter((p) => p.role !== 'pub')
    .map((p) => p.firstParentMs)
    .filter((v) => v !== null)
    .sort((a, b) => a - b)

  const cand = {
    sent: 0,
    sentItems: 0,
    recv: 0,
    recvItems: 0,
    added: 0,
    dup: 0,
    known: 0,
    rejected: 0,
    expired: 0,
    dropped: 0,
    connected: 0,
    dialOk: 0,
    dials: 0,
    dialFail: 0,
    dialPending: 0,
    upstream: 0,
    downstream: 0,
    dialedUpstream: 0,
  }
  for (const p of peers) {
    cand.sent += p.cand.candidatesSent || 0
    cand.sentItems += p.cand.candidatesSentItems || 0
    cand.recv += p.cand.candidatesRecv || 0
    cand.recvItems += p.cand.candidatesRecvItems || 0
    cand.added += p.cand.candidatesAdded || 0
    cand.dup += p.cand.candidatesDup || 0
    cand.known += p.cand.candidatesKnown || 0
    cand.rejected += p.cand.candidatesRejected || 0
    cand.expired += p.cand.candidatesExpired || 0
    cand.dropped += p.cand.candidatesDropped || 0
    cand.connected += p.cand.candidatesConnected || 0
    cand.dialOk += p.cand.candidateDialOk || 0
    cand.dials += p.cand.candidateDials || 0
    cand.dialFail += p.cand.candidateDialFail || 0
    cand.dialPending += p.cand.candidateDialPending || 0
    cand.upstream += p.cand.candidateUpstream || 0
    cand.downstream += p.cand.candidateDownstream || 0
    cand.dialedUpstream += p.cand.dialedUpstream || 0
  }
  // 候选来源的连接里，有多少现在正挂着「上游」身份
  const candidateParents = peers.filter((p) => p.parentFromCandidate).length
  // 更严格的一档：**我主动拨的**连接里，有多少现在正挂着「上游」身份
  const dialedParents = peers.filter((p) => p.parentDialedByMe).length
  const candidateConns = peers.reduce((n, p) => n + p.candConns, 0)
  const dialedConns = peers.reduce((n, p) => n + p.dialedConns, 0)

  const result = {
    arm,
    candidateExchange: arm === 'on',
    topic: roomId,
    portBase,
    settleMs: settleDuration,
    peers: peerCount,
    roots: roots.length,
    rootIsPublisher: roots.length === 1 && roots[0].role === 'pub',
    peersWithoutParent: noParent.length,
    cycles,
    maxParentChain: maxChain,
    duplicateConns,
    maxConns: Math.max(...peers.map((p) => p.maxConns)),
    maxLiveConns: Math.max(...peers.map((p) => p.conns)),
    depthHistogram,
    deepest: Math.max(...peers.map((p) => (p.hop === 0xffff ? 0 : p.hop))),
    timeToUpstreamMs: {
      count: ttus.length,
      median: ttus.length ? ttus[Math.floor(ttus.length / 2)] : null,
      p90: percentile(ttus, 90),
      min: ttus.length ? ttus[0] : null,
      max: ttus.length ? ttus[ttus.length - 1] : null,
    },
    candidates: cand,
    /** 候选来源的连接数 / 其中正挂着上游身份的个数（观察指标） */
    candidateConns,
    candidateParents,
    /** 我主动拨的连接数 / 其中正挂着上游身份的个数（更严格的观察指标） */
    dialedConns,
    dialedParents,
    dialSuccessRate: cand.dials > 0 ? cand.dialOk / cand.dials : null,
    avgConns: peers.reduce((n, p) => n + p.conns, 0) / peers.length,
    avgRelations: peers.reduce((n, p) => n + p.relations, 0) / peers.length,
    totalConnectEvents: peers.reduce((n, p) => n + p.connectEvents, 0),
    totalCloseEvents: peers.reduce((n, p) => n + p.closeEvents, 0),
    connErrors: peers.flatMap((p) => p.connErrors).slice(0, 8),
    peerRows: peers.map((p) => ({
      idx: p.idx,
      role: p.role,
      hop: p.hop,
      parent: p.parent,
      parentFromCandidate: p.parentFromCandidate,
      parentDialedByMe: p.parentDialedByMe,
      candConns: p.candConns,
      dialedConns: p.dialedConns,
      conns: p.conns,
      maxConns: p.maxConns,
      children: p.children,
      relations: p.relations,
      firstParentMs: p.firstParentMs,
      candPool: p.candPool,
      dials: p.cand.candidateDials || 0,
      dialOk: p.cand.candidateDialOk || 0,
      candRecv: p.cand.candidatesRecv || 0,
      candAdded: p.cand.candidatesAdded || 0,
      candConnected: p.cand.candidatesConnected || 0,
    })),
  }

  // 收尾：停掉所有 peer
  for (const s of instances) {
    try {
      await s.room.stop()
    } catch {
      /* ignore */
    }
  }
  await sleep(1500)
  return result
}

async function main() {
  const peerCount = Number.parseInt(arg('peers', '30'), 10)
  const roomBase = arg('room', 'cand30')
  const secret = arg('secret', 'k9')
  const bootstrap = arg('bootstrap', '127.0.0.1:49737')
  const portBase = Number.parseInt(arg('port-base', '50600'), 10)
  const settleMs = Number.parseInt(arg('settle-ms', '45000'), 10)
  const seed = Number.parseInt(arg('seed', '20261224'), 10)
  const outFile = arg('out', '')
  const bootstrapList = parseBootstrap(bootstrap)
  const order = shuffledOrder(peerCount, seed)

  console.log(`[cand-test] peer 数=${peerCount} 种子=${seed} bootstrap=${bootstrap}`)
  console.log(`[cand-test] 启动顺序（种子决定，两组一致）: ${order.join(',')}`)

  const on = await runArm({
    arm: 'on',
    peerCount,
    roomId: `${roomBase}-on#${secret}`,
    bootstrapList,
    portBase,
    settleMs,
    order,
  })
  const off = await runArm({
    arm: 'off',
    peerCount,
    roomId: `${roomBase}-off#${secret}`,
    bootstrapList,
    portBase: portBase + peerCount,
    settleMs,
    order,
  })

  // ── 断言 ────────────────────────────────────────────────────
  const assertions = []
  const check = (name, ok, detail) => {
    assertions.push({ name, ok: !!ok, detail: detail === undefined ? null : detail })
  }
  for (const r of [on, off]) {
    check(`[${r.arm}] 树根唯一`, r.roots === 1, `roots=${r.roots}`)
    check(`[${r.arm}] 树根是主播`, r.rootIsPublisher, `rootIsPublisher=${r.rootIsPublisher}`)
    check(`[${r.arm}] 没有环`, r.cycles === 0, `cycles=${r.cycles}`)
    check(`[${r.arm}] 非主播 peer 都有上游`, r.peersWithoutParent === 0, `noParent=${r.peersWithoutParent}`)
    check(`[${r.arm}] 连接数不超过 MAX_PEERS`, r.maxConns <= MAX_PEERS, `maxConns=${r.maxConns}`)
    check(`[${r.arm}] 没有重复连接`, r.duplicateConns === 0, `dups=${r.duplicateConns}`)
  }
  check('[on] 候选帧确实被收到过', on.candidates.recv > 0, `recv=${on.candidates.recv}`)
  check('[on] 候选确实进了池', on.candidates.added > 0, `added=${on.candidates.added}`)
  check('[on] 确实主动拨过号', on.candidates.dials > 0, `dials=${on.candidates.dials}`)
  check(
    '[on] 拨号记账自洽（成功 + 失败 + 在途 = 总数）',
    on.candidates.dialOk + on.candidates.dialFail + on.candidates.dialPending ===
      on.candidates.dials,
    `ok=${on.candidates.dialOk} fail=${on.candidates.dialFail} ` +
      `pending=${on.candidates.dialPending} dials=${on.candidates.dials}`
  )
  check(
    '[off] 候选相关统计全为 0',
    off.candidates.recv === 0 &&
      off.candidates.added === 0 &&
      off.candidates.dials === 0 &&
      off.candidates.sent === 0 &&
      off.candidates.upstream === 0 &&
      off.candidates.downstream === 0 &&
      off.candidates.dialedUpstream === 0 &&
      off.candidateConns === 0 &&
      off.candidateParents === 0 &&
      off.dialedConns === 0 &&
      off.dialedParents === 0,
    JSON.stringify(off.candidates)
  )

  const failures = assertions.filter((a) => !a.ok)

  const report = {
    generatedAt: new Date().toISOString(),
    seed,
    peers: peerCount,
    bootstrap,
    roomBase,
    secret,
    order,
    maxPeers: MAX_PEERS,
    scope:
      '同机 30 实例组网（每个实例独立 HyperDHT / 独立 UDP 端口 / 独立 peerId），' +
      '自建 DHT 引导节点；**不是跨机 / 跨 NAT / 公网 DHT 测试**',
    arms: { on, off },
    comparison: {
      depthOn: on.depthHistogram,
      depthOff: off.depthHistogram,
      deepestOn: on.deepest,
      deepestOff: off.deepest,
      medianTimeToUpstreamOn: on.timeToUpstreamMs.median,
      medianTimeToUpstreamOff: off.timeToUpstreamMs.median,
      p90TimeToUpstreamOn: on.timeToUpstreamMs.p90,
      p90TimeToUpstreamOff: off.timeToUpstreamMs.p90,
      avgConnsOn: on.avgConns,
      avgConnsOff: off.avgConns,
      dialSuccessRateOn: on.dialSuccessRate,
      candidateConnsOn: on.candidateConns,
      candidateParentsOn: on.candidateParents,
      candidateUpstreamOn: on.candidates.upstream,
      candidateDownstreamOn: on.candidates.downstream,
      /** 更严格的口径：我主动拨的连接 / 其中挂着上游身份的 / 被选为上游的累计次数 */
      dialedConnsOn: on.dialedConns,
      dialedParentsOn: on.dialedParents,
      dialedUpstreamOn: on.candidates.dialedUpstream,
    },
    assertions,
    assertionFailures: failures.length,
    disclosures: [
      '两组用同一个种子决定启动顺序，但 DHT/hyperswarm 内部仍有随机性（连接建立顺序、' +
        'DHT 节点选择），所以这是**对照观察**而不是严格同条件实验。',
      '「深度 / 拿到上游的时间」是观察指标，**没有写成硬断言**（组网拓扑本身有随机性，' +
        '把观测值写成断言会变成对随机性的断言）。硬断言只覆盖拓扑不变量与机制开关。',
      '结论只覆盖「同机、同一台机器上的多个 peer 实例」；跨机 / 跨 NAT / 公网 DHT 未验证。',
      '拨号失败的**具体原因尚未诊断**：报告只记录「8 秒内没连上」这一事实，' +
        '没有区分「DHT 里找不到对方」「对方连接名额已满」「连接建立后又被踢掉」等原因；' +
        '报告里的连接名额已满与 hop 门控严格，只能解释「为什么拨号次数只有这么少」，' +
        '不能解释「为什么这几十次都超时」。',
      '「候选来源的连接最终挂上上游/下游身份」是观察指标（candidateParents / candidateUpstream / ' +
        'candidateDownstream），没有写成硬断言 —— 组网拓扑有随机性，这个数可能为 0；' +
        '「候选连上的连接确实能参与上游选举」由 p2p-relay-test.js 的确定性断言覆盖。',
      '「wasCandidate（曾作为候选出现）」与「dialedByMe（我主动拨号发起）」是两个不同口径：' +
        '前者包含「靠常规 DHT 发现连上、只是恰好在候选池里出现过」的连接；' +
        '要说「候选交换带来了多少上游」只能用后者（dialedConns / dialedParents / dialedUpstream）。',
      'dialedByMe 的归属存在**已知残留歧义**：拨号窗口内如果对方自己发现了对方并反向连过来，' +
        '这条连接也会被算成「我拨的」（口径偏保守，倾向于把成果算给候选交换）。',
    ],
  }

  if (outFile) {
    const dir = path.dirname(outFile)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2))
    console.log(`\n[cand-test] 报告已写入 ${outFile}`)
  }

  console.log('\n== A/B 对照 ==')
  console.log(`深度分布 on  = ${JSON.stringify(on.depthHistogram)}`)
  console.log(`深度分布 off = ${JSON.stringify(off.depthHistogram)}`)
  console.log(
    `拿到上游中位数 on=${on.timeToUpstreamMs.median} ms / off=${off.timeToUpstreamMs.median} ms`
  )
  console.log(`p90 on=${on.timeToUpstreamMs.p90} ms / off=${off.timeToUpstreamMs.p90} ms`)
  console.log(
    `候选拨号 on: dials=${on.candidates.dials} ok=${on.candidates.dialOk} fail=${on.candidates.dialFail} ` +
      `pending=${on.candidates.dialPending} 成功率=${on.dialSuccessRate}`
  )
  console.log(
    `主动拨号口径 on: dialedConns=${on.dialedConns} dialedParents=${on.dialedParents} ` +
      `dialedUpstream=${on.candidates.dialedUpstream}`
  )
  console.log(`候选帧 on: sent=${on.candidates.sent} recv=${on.candidates.recv} added=${on.candidates.added}`)

  console.log('\n== 断言 ==')
  for (const a of assertions) {
    console.log(`  [${a.ok ? 'ok  ' : 'FAIL'}] ${a.name}${a.detail ? ' — ' + a.detail : ''}`)
  }
  console.log(`\n${failures.length === 0 ? '全部通过' : `失败 ${failures.length} 项`}`)
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
