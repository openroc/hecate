'use strict'
//
// 第四轮 P1b/P1c：**残余窗口的可复跑测量**（不是单点断言）。
//
// 测什么：
//   P1b 把父边改成「双方同意才生效」，关掉了第三轮 T8.1 复现的
//   「**两节点互选同时提交**」窗口。但「**≥3 节点并发提交**」呢？
//   本脚本用 N 轮独立构造的三节点并发场景回答这个问题，并把三个量**分开**统计：
//
//   - commitCycles : 真的把一条成环的父边**提交**出去的次数
//                    （在 `_commitParent` 落定之后立刻采样「已落定森林」）
//                    —— 这是**真成环**的证据；
//   - detected     : 本地检测器 `_detectParentCycle` 的触发次数。
//                    它混用「我已落定的父边」与「对端上报的父边」，
//                    **可能因陈旧视图误报**，所以它**不等于**真成环；
//   - finalCyclic  : 最终（收敛后）父边森林是否成环。
//
// ── v2（P1c）口径修正 ────────────────────────────────────────
//   v1 的 root 场景有**两个构造缺陷**，v2 全部修掉：
//   (1) `_rootApproved` 是**单值映射**（child -> parent），
//       v2 语义是 **Set**（child -> Set<parent>，候选边只增不删）；
//   (2) 三个节点**全部直挂主播**（1 跳可达）——
//       于是要约只走一跳，「多跳路由」这条 v1 最大的缺陷路径**根本没被测到**。
//       v2 增加 `root-deep` 场景：主播 <- 中继1 <- 中继2 <- 环上的节点，
//       要约必须**向上走 ≥2 跳**才能到主播，批准必须**原路向下**返回。
//
// 结论口径（分模式）：
//   - local    ：残余窗口**存在**（真提交出过成环父边），
//                 但最终森林**无环**（事后收敛有效，事前保证不成立）；
//   - root     ：残余窗口**不存在**（一次都没提交出成环父边），
//                 闭环边被主播**明确拒绝**，候选图无环，活边 ⊆ 候选边；
//   - root-deep：同上，且**多跳中继**路径同样成立。
//
// 用法：node scripts/p2p-proposal-residual-test.js [轮数] [settleMs] [local|root|root-deep]
// 退出码：0 = 与当前口径一致；1 = 口径变了（需要更新报告与结论）。

const { EventEmitter } = require('events')
const { P2PRoom } = require('../src/main/p2p')

const HOP_UNKNOWN = 0xffff

// ── 假连接：进程内字节管道（与 p2p-hop-cycle-test.js 同款）──
class FakeConn extends EventEmitter {
  constructor(name) {
    super()
    this.name = name
    this.peer = null
    this.written = []
    this.destroyed = false
    this.rx = Buffer.alloc(0)
    this.on('data', (buf) => { this.rx = Buffer.concat([this.rx, Buffer.from(buf)]) })
  }
  write(buf) {
    if (this.destroyed) return false
    this.written.push(Buffer.from(buf))
    const peer = this.peer
    if (peer && !peer.destroyed) {
      setImmediate(() => { if (!peer.destroyed) peer.emit('data', Buffer.from(buf)) })
    }
    return true
  }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }
}

function link(roomA, roomB, nameA, nameB) {
  const a = new FakeConn(nameA)
  const b = new FakeConn(nameB)
  a.peer = b
  b.peer = a
  roomA._attach(a, {})
  roomB._attach(b, {})
  return { a, b }
}

const FRAME_HEADER = 14
function pump(room, conn) {
  const frames = []
  let off = 0
  while (off + FRAME_HEADER <= conn.rx.length) {
    const type = conn.rx[off]
    const flags = conn.rx[off + 1]
    const seq = Number(conn.rx.readBigUInt64BE(off + 2))
    const len = conn.rx.readUInt32BE(off + 10)
    if (off + FRAME_HEADER + len > conn.rx.length) break
    const payload = Buffer.from(conn.rx.subarray(off + FRAME_HEADER, off + FRAME_HEADER + len))
    frames.push({ type, flags, seq, payload })
    off += FRAME_HEADER + len
  }
  conn.rx = conn.rx.subarray(off)
  for (const f of frames) room._handleFrame(conn, f)
  return frames.length
}

/** 父边森林判环（按已落定的 parentPeerId 走链） */
function parentForestCyclic(rooms) {
  const parentOf = new Map()
  for (const r of rooms) {
    parentOf.set(r.peerId.toString('hex'), r.parentPeerId ? r.parentPeerId.toString('hex') : null)
  }
  for (const [start] of parentOf) {
    const seen = new Set()
    let cur = start
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      cur = parentOf.get(cur) || null
    }
    if (cur) return true
  }
  return false
}

/** 主播候选边集合（v2 语义：child -> Set<parent>）展开成边列表 */
function candidateEdges(root) {
  const out = []
  for (const [child, set] of root._rootApproved) {
    for (const p of set || []) out.push([child, p])
  }
  return out
}

/** 候选图判环（child -> parent 方向） */
function candidateGraphCyclic(root) {
  const parentOf = new Map()
  for (const [child, set] of root._rootApproved) {
    // 一个节点有多个候选父边时，任选一条都会漏判 -> 这里取「并集可达」，
    // 判环必须沿**所有**候选父边走。
    parentOf.set(child, [...(set || [])])
  }
  for (const [start] of parentOf) {
    const seen = new Set([start])
    const stack = [start]
    while (stack.length) {
      const cur = stack.pop()
      for (const p of parentOf.get(cur) || []) {
        if (p === start) return true
        if (seen.has(p)) continue
        seen.add(p)
        stack.push(p)
      }
    }
  }
  return false
}

/** 活边 ⊆ 候选边？（返回不在候选集里的活边列表） */
function liveEdgesNotInCandidates(root, rooms) {
  const cand = new Set(candidateEdges(root).map(([c, p]) => `${c}->${p}`))
  const missing = []
  for (const r of rooms) {
    if (!r.parentPeerId) continue
    const key = `${r.peerId.toString('hex')}->${r.parentPeerId.toString('hex')}`
    if (!cand.has(key)) missing.push(key)
  }
  return missing
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 跑一轮三节点并发场景，返回各项读数（local 模式 = P1b 本地两阶段提交） */
async function oneRound(i, settleMs) {
  const mk = (n) =>
    new P2PRoom(`prop-residual#${n}#${i}`, {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
      proposalMode: true, proposalSettleMs: settleMs,
    })
  const n1 = mk(1), n2 = mk(2), n3 = mk(3)
  const l12 = link(n1, n2, '12a', '12b')
  const l23 = link(n2, n3, '23a', '23b')
  const l31 = link(n3, n1, '31a', '31b')
  // 陈旧视图：n1->n2->n3->n1（各自都看到「下一个最近」），三方同时提议
  n1.peers.get(l12.a).id = Buffer.from(n2.peerId)
  n1.peers.get(l12.a).hop = 1
  n1.peers.get(l12.a).proposalSupported = true
  n2.peers.get(l23.a).id = Buffer.from(n3.peerId)
  n2.peers.get(l23.a).hop = 1
  n2.peers.get(l23.a).proposalSupported = true
  n3.peers.get(l31.a).id = Buffer.from(n1.peerId)
  n3.peers.get(l31.a).hop = 1
  n3.peers.get(l31.a).proposalSupported = true

  // **提交瞬间采样**：父边一落定就检查「已落定森林」——
  // 这是区分「真提交出环」与「检测器因陈旧视图误报」的关键。
  let commitCycles = 0
  for (const r of [n1, n2, n3]) {
    const orig = r._commitParent.bind(r)
    r._commitParent = (conn, id) => {
      orig(conn, id)
      if (parentForestCyclic([n1, n2, n3])) commitCycles += 1
    }
  }

  n1._electParent()
  n2._electParent()
  n3._electParent()
  for (let k = 0; k < 60; k++) {
    await sleep(5)
    pump(n1, l12.a); pump(n2, l12.b)
    pump(n2, l23.a); pump(n3, l23.b)
    pump(n3, l31.a); pump(n1, l31.b)
  }
  const detected = n1.stats.parentCycleDetected + n2.stats.parentCycleDetected + n3.stats.parentCycleDetected
  const committed = n1.stats.proposalCommitted + n2.stats.proposalCommitted + n3.stats.proposalCommitted
  const rejected = n1.stats.proposalRejected + n2.stats.proposalRejected + n3.stats.proposalRejected
  const rejectedCycle = n1.stats.proposalRejectedCycle + n2.stats.proposalRejectedCycle + n3.stats.proposalRejectedCycle
  const finalCyclic = parentForestCyclic([n1, n2, n3])
  for (const r of [n1, n2, n3]) r.stop()
  return { commitCycles, detected, committed, rejected, rejectedCycle, finalCyclic }
}

/**
 * P1c 场景（**1 跳**）：主播 R + 三个互相成环的节点（n1→n2→n3→n1）。
 *
 * 三个节点都已挂在主播上（父边 = R），所以它们**能**把要约路由到主播；
 * 然后三者同时向环上的邻居提议。
 * local 模式下这会真的提交出成环父边；root 模式下裁决权在主播，
 * 必然有一条边（闭环的那条）被拒。
 */
async function oneRoundRoot(i, settleMs) {
  const root = new P2PRoom(`prop-root#pub#${i}`, {
    role: 'pub', proposalMode: true, proposalRoot: true, proposalSettleMs: settleMs,
  })
  const mk = (n) =>
    new P2PRoom(`prop-root#${n}#${i}`, {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
      proposalMode: true, proposalRoot: true, proposalSettleMs: settleMs,
    })
  const n1 = mk(1), n2 = mk(2), n3 = mk(3)
  const rooms = [n1, n2, n3]
  const toRoot = []
  for (const n of rooms) {
    const tag = n.peerId.toString('hex').slice(0, 4)
    const l = link(root, n, `r-${tag}-a`, `r-${tag}-b`)
    toRoot.push({ rootConn: l.a, peerRoom: n, peerConn: l.b })
    n.parent = l.b
    n.parentPeerId = Buffer.from(root.peerId)
    n.hop = 1
    const pn = n.peers.get(l.b)
    pn.id = Buffer.from(root.peerId)
    pn.hop = 0
    pn.role = 'pub'
    pn.proposalSupported = true
    const pr = root.peers.get(l.a)
    pr.id = Buffer.from(n.peerId)
    pr.hop = 1
    pr.proposalSupported = true
    // 模拟「这些父边之前已被主播批准过」（v2 语义：Set，不是单值）
    root._rootApproved.set(n.peerId.toString('hex'), new Set([root.peerId.toString('hex')]))
  }
  const l12 = link(n1, n2, '12a', '12b')
  const l23 = link(n2, n3, '23a', '23b')
  const l31 = link(n3, n1, '31a', '31b')
  const ring = [[n1, l12.a, n2], [n2, l23.a, n3], [n3, l31.a, n1]]
  for (const [from, conn, to] of ring) {
    const p = from.peers.get(conn)
    p.id = Buffer.from(to.peerId)
    p.hop = 1
    p.proposalSupported = true
  }
  let commitCycles = 0
  for (const r of rooms) {
    const orig = r._commitParent.bind(r)
    r._commitParent = (conn, id) => {
      orig(conn, id)
      if (parentForestCyclic(rooms)) commitCycles += 1
    }
  }
  for (const [from, conn, to] of ring) {
    from._sendProposal({ conn, id: Buffer.from(to.peerId) })
  }
  for (let k = 0; k < 60; k++) {
    await sleep(5)
    for (const l of toRoot) { pump(root, l.rootConn); pump(l.peerRoom, l.peerConn) }
    pump(n1, l12.a); pump(n2, l12.b)
    pump(n2, l23.a); pump(n3, l23.b)
    pump(n3, l31.a); pump(n1, l31.b)
  }
  const detected = rooms.reduce((n, r) => n + r.stats.parentCycleDetected, 0)
  const committed = rooms.reduce((n, r) => n + r.stats.proposalCommitted, 0)
  const rejected = rooms.reduce((n, r) => n + r.stats.proposalRejected, 0)
  const rejectedCycle = rooms.reduce((n, r) => n + r.stats.proposalRejectedCycle, 0)
  const rootApproved = root.stats.proposalRootApproved
  const rootRejected = root.stats.proposalRootRejected
  const rootRejectedCycle = root.stats.proposalRootRejectedCycle
  const rootPathUnknown = root.stats.proposalRootPathUnknown
  const candidateCyclic = candidateGraphCyclic(root)
  const liveMissing = liveEdgesNotInCandidates(root, rooms).length
  const finalCyclic = parentForestCyclic(rooms)
  for (const r of rooms) r.stop()
  root.stop()
  return {
    commitCycles, detected, committed, rejected, rejectedCycle,
    rootApproved, rootRejected, rootRejectedCycle, rootPathUnknown,
    candidateCyclic: candidateCyclic ? 1 : 0, liveMissing, finalCyclic: finalCyclic ? 1 : 0,
  }
}

/**
 * P1c 场景（**≥2 跳中继**）：主播 R <- 中继 m1 <- 中继 m2 <- 环上的三个节点。
 *
 * 拓扑：
 *   root(0) <- m1(1) <- m2(2) <- n1(3), n2(3), n3(3)
 *   环（额外的边）：n1 -- n2 -- n3 -- n1
 *
 * 要约 n1→n2 必须从 n2 **向上**走 n2 -> m2 -> m1 -> root（**2 跳中继**），
 * 主播的决定必须**原路向下**回到 n1 —— 这正是 v1 断掉的那条路径。
 *
 * 期望：三条要约里有**两条**被批准（候选图仍无环），
 * **一条**（闭环的那条）被主播明确拒绝；一次都没提交出成环父边。
 */
async function oneRoundRootDeep(i, settleMs) {
  const root = new P2PRoom(`prop-deep#pub#${i}`, {
    role: 'pub', proposalMode: true, proposalRoot: true, proposalSettleMs: settleMs,
  })
  const mk = (n) =>
    new P2PRoom(`prop-deep#${n}#${i}`, {
      role: 'peer', hopMode: 'relaxed', ancestorGuard: true,
      proposalMode: true, proposalRoot: true, proposalSettleMs: settleMs,
    })
  const m1 = mk('m1'), m2 = mk('m2'), n1 = mk('n1'), n2 = mk('n2'), n3 = mk('n3')
  const spine = [m1, m2]
  const ringNodes = [n1, n2, n3]
  const rooms = [m1, m2, n1, n2, n3]

  /** 把 child 挂到 parent 上（手工建好的转发树），并双向登记 peer 视图 */
  const hang = (parent, child, tag) => {
    const l = link(parent, child, `${tag}-a`, `${tag}-b`)
    child.parent = l.b
    child.parentPeerId = Buffer.from(parent.peerId)
    child.hop = parent.hop + 1
    const pc = child.peers.get(l.b)
    pc.id = Buffer.from(parent.peerId)
    pc.hop = parent.hop
    pc.role = parent.role === 'pub' ? 'pub' : 'peer'
    pc.proposalSupported = true
    const pp = parent.peers.get(l.a)
    pp.id = Buffer.from(child.peerId)
    pp.hop = child.hop
    pp.role = 'peer'
    pp.proposalSupported = true
    return l
  }

  // 主播 -> m1 -> m2
  const lRootM1 = hang(root, m1, 'rm1')
  const lM1M2 = hang(m1, m2, 'm1m2')
  // m2 -> 三个环上节点（都挂在 m2 下 -> 深度 3）
  const lM2N1 = hang(m2, n1, 'm2n1')
  const lM2N2 = hang(m2, n2, 'm2n2')
  const lM2N3 = hang(m2, n3, 'm2n3')
  // 环边（额外连接，不是父边）
  const lN1N2 = link(n1, n2, 'n1n2-a', 'n1n2-b')
  const lN2N3 = link(n2, n3, 'n2n3-a', 'n2n3-b')
  const lN3N1 = link(n3, n1, 'n3n1-a', 'n3n1-b')
  const ring = [[n1, lN1N2.a, n2], [n2, lN2N3.a, n3], [n3, lN3N1.a, n1]]
  for (const [from, conn, to] of ring) {
    const p = from.peers.get(conn)
    p.id = Buffer.from(to.peerId)
    p.hop = to.hop
    p.proposalSupported = true
    const q = to.peers.get(conn.peer)
    q.id = Buffer.from(from.peerId)
    q.hop = from.hop
    q.proposalSupported = true
  }

  // 主播侧候选边集合：把「已建好的树」登记成已批准的候选边
  const rootHex = root.peerId.toString('hex')
  root._rootApproved.set(m1.peerId.toString('hex'), new Set([rootHex]))
  root._rootApproved.set(m2.peerId.toString('hex'), new Set([m1.peerId.toString('hex')]))
  for (const n of ringNodes) {
    root._rootApproved.set(n.peerId.toString('hex'), new Set([m2.peerId.toString('hex')]))
  }

  let commitCycles = 0
  for (const r of rooms) {
    const orig = r._commitParent.bind(r)
    r._commitParent = (conn, id) => {
      orig(conn, id)
      if (parentForestCyclic(rooms)) commitCycles += 1
    }
  }
  // 三方同时向环上的邻居提议
  for (const [from, conn, to] of ring) {
    from._sendProposal({ conn, id: Buffer.from(to.peerId) })
  }
  for (let k = 0; k < 80; k++) {
    await sleep(5)
    pump(root, lRootM1.a); pump(m1, lRootM1.b)
    pump(m1, lM1M2.a); pump(m2, lM1M2.b)
    pump(m2, lM2N1.a); pump(n1, lM2N1.b)
    pump(m2, lM2N2.a); pump(n2, lM2N2.b)
    pump(m2, lM2N3.a); pump(n3, lM2N3.b)
    pump(n1, lN1N2.a); pump(n2, lN1N2.b)
    pump(n2, lN2N3.a); pump(n3, lN2N3.b)
    pump(n3, lN3N1.a); pump(n1, lN3N1.b)
  }
  const detected = rooms.reduce((n, r) => n + r.stats.parentCycleDetected, 0)
  const committed = rooms.reduce((n, r) => n + r.stats.proposalCommitted, 0)
  const rejected = rooms.reduce((n, r) => n + r.stats.proposalRejected, 0)
  const rejectedCycle = rooms.reduce((n, r) => n + r.stats.proposalRejectedCycle, 0)
  const routed = rooms.reduce((n, r) => n + r.stats.proposalRouted, 0)
  const routedFailed = rooms.reduce((n, r) => n + r.stats.proposalRouteFailed, 0)
  const forwarded = rooms.reduce((n, r) => n + r.stats.proposalResultForwarded, 0)
  const rootApproved = root.stats.proposalRootApproved
  const rootRejected = root.stats.proposalRootRejected
  const rootRejectedCycle = root.stats.proposalRootRejectedCycle
  const rootPathUnknown = root.stats.proposalRootPathUnknown
  const rootCandidates = root.stats.proposalRootCandidates
  const candidateCyclic = candidateGraphCyclic(root)
  const liveMissing = liveEdgesNotInCandidates(root, rooms).length
  const finalCyclic = parentForestCyclic(rooms)
  const perRoom = rooms.map((r) => ({
    id: r.peerId.toString('hex').slice(0, 8),
    sent: r.stats.proposalSent,
    committed: r.stats.proposalCommitted,
    rejected: r.stats.proposalRejected,
    routed: r.stats.proposalRouted,
    forwarded: r.stats.proposalResultForwarded,
    parent: r.parentPeerId ? r.parentPeerId.toString('hex').slice(0, 8) : null,
  }))
  for (const r of rooms) r.stop()
  root.stop()
  return {
    commitCycles, detected, committed, rejected, rejectedCycle,
    routed, routedFailed, forwarded,
    rootApproved, rootRejected, rootRejectedCycle, rootPathUnknown, rootCandidates,
    candidateCyclic: candidateCyclic ? 1 : 0, liveMissing, finalCyclic: finalCyclic ? 1 : 0,
    perRoom,
  }
}

async function main() {
  const rounds = Number(process.argv[2] || 40)
  const settleMs = Number(process.argv[3] || 60)
  const mode = (process.argv[4] || 'local').toLowerCase()
  const isRoot = mode === 'root'
  const isDeep = mode === 'root-deep'
  const agg = {
    commitCycles: 0, detected: 0, committed: 0, rejected: 0, rejectedCycle: 0, finalCyclic: 0,
    rootApproved: 0, rootRejected: 0, rootRejectedCycle: 0, rootPathUnknown: 0, rootCandidates: 0,
    candidateCyclic: 0, liveMissing: 0, routed: 0, routedFailed: 0, forwarded: 0,
  }
  let withReal = 0
  for (let i = 0; i < rounds; i++) {
    const r = isDeep
      ? await oneRoundRootDeep(i, settleMs)
      : isRoot
        ? await oneRoundRoot(i, settleMs)
        : await oneRound(i, settleMs)
    for (const k of Object.keys(agg)) agg[k] += r[k] || 0
    if (r.commitCycles > 0) withReal += 1
    if (r.commitCycles > 0 || r.detected > 0 || r.finalCyclic || r.rootRejectedCycle > 0 || r.liveMissing > 0) {
      console.log(`round ${i}: ${JSON.stringify(r)}`)
    }
  }
  console.log(`\nrounds=${rounds} settleMs=${settleMs} mode=${mode}`)
  console.log(JSON.stringify(agg, null, 1))
  console.log(`真正提交出成环父边的轮次：${withReal}/${rounds}`)
  // 口径断言：
  //  local    ：残余窗口**存在**（真提交出过成环父边），但最终森林**无环**（自愈有效）。
  //  root/deep：残余窗口**不存在**（一次都没有提交出成环父边），
  //             且主播**明确拒绝**了会闭环的那条边，
  //             候选图无环、活边 ⊆ 候选边。
  let ok
  let msg
  if (isRoot || isDeep) {
    ok =
      withReal === 0 &&
      agg.finalCyclic === 0 &&
      agg.rootRejectedCycle > 0 &&
      agg.candidateCyclic === 0 &&
      agg.liveMissing === 0
    msg = ok
      ? '✓ 主播协同提交：从未提交出成环父边，闭环边被主播明确拒绝，候选图无环且活边 ⊆ 候选边'
      : '✗ 口径已变：需要更新报告与结论'
    if (isDeep && ok && agg.routed < rounds) {
      ok = false
      msg = '✗ 多跳中继没发生：routed 计数为 0，说明要约没走上行路'
    }
  } else {
    ok = withReal > 0 && agg.finalCyclic === 0
    msg = ok
      ? '✓ 残余窗口存在（真提交出过成环父边），且都被自愈收敛（最终森林无环）'
      : '✗ 口径已变：需要更新报告与结论'
  }
  console.log(msg)
  process.exit(ok ? 0 : 1)
}

main()
