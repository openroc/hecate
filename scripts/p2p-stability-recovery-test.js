'use strict'
//
// 第五轮：**稳定性优化（第一批 + 第二批）**回归脚本。
//
// 这一轮改了 6 处（全部在 `src/main/p2p.js`），每个改动都配了**计数器**，
// 这个脚本就是把那些计数器变成**可断言的门槛**：
//
//   批次 1-a：选举「选不到候选」不再是静默终态
//             -> 分类计数（无邻居 / 无合格候选 / 全被跳过）
//             -> 退避递增的**恢复定时器**（到点自己重选）
//   批次 1-b：拒绝**原因分流**
//             -> NO_ROUTE / MUTUAL 分别记账
//             -> 同一候选连续被拒 N 次 -> 降权冷却（换人）
//   批次 1-c：init **竞速**
//             -> 一轮 fan-out 问多个对端（先到先用）
//             -> 按退避档位**轮换**目标
//             -> **轮次封顶** -> 换引导重新发现（epoch+1）
//   批次 2-a：引导侧 **re-bootstrap**（定期刷路由表 + 重新加引导节点）
//             -> init 目标**只从已建立的连接**里选
//   批次 2-b：冗余边**准入三判据**（hop 更近 / 连接龄 / 不在下游集合）
//   批次 2-c：主播候选边**撤回驱动淘汰**（保持「活边 ⊆ 候选边」）
//
// 用法：node scripts/p2p-stability-recovery-test.js
// 退出码：0 = 全部断言通过；1 = 有断言失败。
//
// 注意：这个脚本是**单元级**的（不组网、不碰 DHT），
// 它验证的是「机制是否存在、计数是否正确、判据是否生效」；
// 它**不能**替代跨机跑批（那验证的是规模下的真实恢复率）。

const { EventEmitter } = require('events')
const { P2PRoom } = require('../src/main/p2p')

const HOP_UNKNOWN = 0xffff
/** PROPOSE_RESULT 的 reason（与 p2p.js 里的常量同值） */
const PROPOSE_REASON_MUTUAL = 2
const PROPOSE_REASON_NO_ROUTE = 5
/** 第五轮的阈值（与 p2p.js 里的常量同值） */
const INIT_REQUEST_MAX_ATTEMPTS = 12
const INIT_REQUEST_TARGETS_PER_ROUND = 3

// ── 假连接：不真连网，只记录写出的帧 ──────────────────────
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
    return true
  }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
  }
}

let pass = 0
const failures = []
function check(name, cond, detail) {
  if (cond) {
    pass += 1
    console.log(`  ok   ${name}`)
  } else {
    failures.push(name)
    console.log(`  FAIL ${name}${detail ? ` (${detail})` : ''}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function mkRoom(name, extra = {}) {
  return new P2PRoom(`stab#${name}`, {
    hopMode: 'relaxed',
    ancestorGuard: true,
    ancestorExact: true,
    proposalMode: true,
    role: 'peer',
    multiParent: false,
    ...extra,
  })
}

/** 挂一条假连接，并给它补上 peer 记录（id / seq / hop / 接入时刻） */
function attachPeer(room, hex, { seq = 0, hop = 1, ageMs = 60000 } = {}) {
  const conn = new FakeConn(hex)
  room._attach(conn, {})
  const p = room.peers.get(conn)
  p.id = Buffer.from(hex, 'hex')
  p.seq = seq
  p.hop = hop
  p.attachedAt = Date.now() - ageMs
  return { conn, p }
}

async function main() {
  console.log('== 批次 1-a：选举恢复（分类 + 恢复定时器）==')
  {
    // T1：一个邻居都没有 -> 「无邻居」分类 + 恢复定时器排上
    const r = mkRoom('t1')
    r._electParent()
    check('T1 无邻居被分类为 electBlockedNoNeighbor', r.stats.electBlockedNoNeighbor === 1,
      `got ${r.stats.electBlockedNoNeighbor}`)
    check('T1 排上了恢复定时器', r.stats.electRecoverScheduled === 1,
      `got ${r.stats.electRecoverScheduled}`)
    const before = r.stats.electCalls
    await sleep(900) // ELECT_RECOVER_BASE_MS = 500
    check('T1 空闲期自己重选（不再是静默终态）', r.stats.electCalls > before,
      `electCalls ${before} -> ${r.stats.electCalls}`)
    check('T1 恢复定时器确实触发', r.stats.electRecoverFired >= 1,
      `got ${r.stats.electRecoverFired}`)
    check('T1 退避是递增的（第二次等待更久）', r._electRecoverMs >= 1000,
      `got ${r._electRecoverMs}`)
  }
  {
    // T2：有邻居但没人「合格」（hop 未知 / 没 id）-> 「无合格候选」
    const r = mkRoom('t2')
    const conn = new FakeConn('c')
    r._attach(conn, {})
    r._electParent()
    check('T2 有邻居但无合格候选 -> electBlockedNoEligible', r.stats.electBlockedNoEligible === 1,
      `got ${r.stats.electBlockedNoEligible}`)
    check('T2 不会被误记成「全被守卫跳过」', r.stats.electBlockedAllSkipped === 0,
      `got ${r.stats.electBlockedAllSkipped}`)
  }
  {
    // T3：候选存在，但**全被祖先守卫拦下** -> 「全被跳过」
    const r = mkRoom('t3')
    const { conn, p } = attachPeer(r, '0102030405060708', { hop: 2 })
    // 它的祖先集合里包含我 -> 选它会成环 -> 守卫必须拦下
    p.ancestorSet = [Buffer.from(r.peerId)]
    p.ancestorSetTruncated = false
    r._electParent()
    check('T3 全被守卫跳过 -> electBlockedAllSkipped', r.stats.electBlockedAllSkipped === 1,
      `got ${r.stats.electBlockedAllSkipped}`)
    check('T3 守卫拦下被单独记账', r.stats.ancestorGuardBlocked === 1,
      `got ${r.stats.ancestorGuardBlocked}`)
    check('T3 没有落定上游', !r.parent)
  }

  console.log('== 批次 1-b：拒绝原因分流 + 降权 ==')
  {
    // 一次 NO_ROUTE：**不**降权（只打软标记）
    // （降权会把对端从候选池里删掉 -> 我可能一个可提的对象都不剩）
    const r0 = mkRoom('t4a')
    const id0 = Buffer.from('0f0f0f0f0f0f0f0f', 'hex')
    r0._noteProposalReject(PROPOSE_REASON_NO_ROUTE, id0)
    check('T4 一次 NO_ROUTE **不**降权（只软标记）',
      r0.stats.proposalDemoted === 0 && r0._proposalDemoted.size === 0,
      `demoted=${r0.stats.proposalDemoted}`)
    check('T4 一次 NO_ROUTE 打了软标记',
      r0.stats.proposalRecentlyRejectedMarked === 1 && r0._isRecentlyRejected(id0),
      `marked=${r0.stats.proposalRecentlyRejectedMarked}`)
    // 软标记生效：选举时**优先换人**（跨过刚拒绝我的对端）
    // 注意：假对端必须声明 **支持两阶段提交**（`proposalSupported`），
    // 否则选举走的是「直接成边」的旧路径，根本不会发要约帧。
    const rej = attachPeer(r0, '0f0f0f0f0f0f0f0f', { hop: 1 })
    const alt = attachPeer(r0, '1111111111111111', { hop: 2 })
    rej.p.proposalSupported = true
    alt.p.proposalSupported = true
    r0._electParent()
    const proposeSent = (c) => c.written.some((b) => b.length > 0 && b[0] === 0x08)
    check('T4 选举优先换人（跨过刚拒绝我的对端）',
      r0.stats.electPreferFreshCandidate === 1 && r0.stats.electSkipRecentlyRejected === 1,
      `prefer=${r0.stats.electPreferFreshCandidate} skip=${r0.stats.electSkipRecentlyRejected}`)
    // 刚被拒过 -> 有 100ms 退避，第一次选举只排了重试定时器；
    // 等退避到期，**重试**那次选举才把要约发出去（这是设计：既换人又不紧循环）。
    await sleep(250)
    check('T4 要约发给**没拒绝过我**的对端',
      proposeSent(alt.conn) && !proposeSent(rej.conn),
      `alt=${alt.conn.written.length} rej=${rej.conn.written.length} ` +
        `sent=${r0.stats.proposalSent}`)

    const r = mkRoom('t4')
    const id = Buffer.from('aabbccddeeff0011', 'hex')
    for (let i = 0; i < 3; i++) r._noteProposalReject(PROPOSE_REASON_NO_ROUTE, id)
    check('T4 NO_ROUTE 被记账', r.stats.proposalRejectNoRoute === 3,
      `got ${r.stats.proposalRejectNoRoute}`)
    check('T4 连续被拒 -> 降权', r.stats.proposalDemoted >= 1,
      `got ${r.stats.proposalDemoted}`)
    check('T4 降权表里有这个对端', r._proposalDemoted.has(id.toString('hex')))
    const demotedAt = r._proposalDemoted.get(id.toString('hex'))
    check('T4 降权冷却 >= 30s', demotedAt - Date.now() > 25000,
      `remaining ${demotedAt - Date.now()}ms`)
    // 降权生效：选举时跳过它
    const { conn, p } = attachPeer(r, 'aabbccddeeff0011', { hop: 1 })
    r._electParent()
    check('T4 选举跳过被降权的对端', r.stats.electSkipDemoted === 1,
      `got ${r.stats.electSkipDemoted}`)
    check('T4 没选被降权的对端', r.parent !== conn)

    const r2 = mkRoom('t4b')
    const id2 = Buffer.from('1122334455667788', 'hex')
    r2._noteProposalReject(PROPOSE_REASON_MUTUAL, id2)
    check('T4b MUTUAL 被记账', r2.stats.proposalRejectMutualConflict === 1,
      `got ${r2.stats.proposalRejectMutualConflict}`)
    check('T4b MUTUAL 期待反向边落成下游', r2.stats.proposalMutualExpectDownstream === 1,
      `got ${r2.stats.proposalMutualExpectDownstream}`)
    check('T4b MUTUAL 走短冷却降权', r2.stats.proposalDemotedMutual === 1,
      `got ${r2.stats.proposalDemotedMutual}`)
    const until = r2._proposalDemoted.get(id2.toString('hex'))
    check('T4b MUTUAL 冷却 < 30s（短冷却）', until - Date.now() < 10000,
      `remaining ${until - Date.now()}ms`)
  }

  console.log('== 批次 1-c：init 竞速（fan-out / 轮换 / 封顶）==')
  {
    const r = mkRoom('t5')
    const a = attachPeer(r, '0a0a0a0a0a0a0a0a', { seq: 10, hop: 1 })
    const b = attachPeer(r, '0b0b0b0b0b0b0b0b', { seq: 5, hop: 2 })
    const c = attachPeer(r, '0c0c0c0c0c0c0c0c', { seq: 1, hop: 3 })
    // 一个「只在 peer 表里、但没有建立连接」的对端 -> 不该被选
    r.peers.set(new FakeConn('ghost'), {
      id: Buffer.from('dedededededededede', 'hex'), seq: 9999, hop: 0, parentId: null, role: 'peer',
    })
    r.parent = a.conn
    const targets = r._initRequestTargets()
    check('T5 一轮最多问 3 个对端', targets.length === INIT_REQUEST_TARGETS_PER_ROUND,
      `got ${targets.length}`)
    check('T5 上游优先', targets[0] === a.conn)
    check('T5 目标都是已建立的连接', targets.every((t) => r.conns.has(t)))
    check('T5 没选「没建立连接」的对端', !targets.includes(r.peers.get(new FakeConn('ghost'))))
    // 轮换：轮次 +1 -> 目标顺序变化
    const names = (list) => list.map((t) => t.name).join(',')
    const first = targets.slice()
    r._initRounds = 1
    const rotated = r._initRequestTargets()
    check('T5 按退避档位轮换了目标', names(rotated) !== names(first),
      `${names(first)} vs ${names(rotated)}`)
    check('T5 轮换被记账', r.stats.initRequestTargetRotated >= 1,
      `got ${r.stats.initRequestTargetRotated}`)
    check('T5 轮换后仍然是 3 个', rotated.length === INIT_REQUEST_TARGETS_PER_ROUND)
  }
  {
    const r = mkRoom('t6')
    attachPeer(r, '0a0a0a0a0a0a0a0a', { seq: 10, hop: 1 })
    attachPeer(r, '0b0b0b0b0b0b0b0b', { seq: 5, hop: 2 })
    // 封顶：轮次用满 -> 换引导重新发现，epoch+1
    r._initRounds = INIT_REQUEST_MAX_ATTEMPTS
    const epoch0 = r._initEpoch
    r._sendInitRequest()
    check('T6 封顶后 epoch+1', r._initEpoch === epoch0 + 1, `${epoch0} -> ${r._initEpoch}`)
    check('T6 封顶后轮次复位', r._initRounds === 0, `got ${r._initRounds}`)
    check('T6 封顶触发了再发现', r.stats.rediscoveryTriggered === 1,
      `got ${r.stats.rediscoveryTriggered}`)
    check('T6 封顶被记账', r.stats.initRequestEpoch === 1, `got ${r.stats.initRequestEpoch}`)
    // 新 epoch 里再发一轮：fan-out 到多个对端
    r._sendInitRequest()
    check('T6 新 epoch 里发出了一轮', r.stats.initRequestRounds === 1,
      `got ${r.stats.initRequestRounds}`)
    check('T6 一轮 fan-out 发了多帧', r.stats.initRequestFanout >= 2,
      `got ${r.stats.initRequestFanout}`)
  }

  console.log('== 批次 2-a：引导侧刷新 + init 目标只从已建立的连接选 ==')
  {
    const r = mkRoom('t7')
    // 没有任何连接 -> 没有任何可选目标（也不能凭空去问「听说过」的人）
    check('T7 没连接时没有 init 目标', r._initRequestTargets().length === 0)
    // 只在 peer 表里、**没有建立连接**的对端 -> 不该被选
    const ghost = new FakeConn('ghost')
    r.peers.set(ghost, {
      id: Buffer.from('0d0d0d0d0d0d0d0d', 'hex'), seq: 9999, hop: 0, parentId: null, role: 'peer',
    })
    check('T7 没建立连接的对端不被选', r._initRequestTargets().length === 0)
    // 已建立的连接（哪怕对端还没交换过状态）是可以问的
    const conn = new FakeConn('c')
    r._attach(conn, {})
    check('T7 已建立的连接被选中', r._initRequestTargets().length === 1)
    // 对端有 id -> 仍然选中
    const p = r.peers.get(conn)
    p.id = Buffer.from('0a0a0a0a0a0a0a0a', 'hex')
    p.seq = 3
    p.hop = 1
    check('T7 对端有 id 后仍被选中', r._initRequestTargets().length === 1)
    // 引导刷新定时器：启动后能被 stop() 收掉
    r._startBootstrapRefresh()
    check('T7 引导刷新定时器已启动', !!r._bootstrapRefreshTimer)
    await r.stop()
    check('T7 stop() 收掉了引导刷新定时器', r._bootstrapRefreshTimer === null)
  }

  console.log('== 批次 2-b：冗余边准入三判据 ==')
  {
    const r = mkRoom('t8', { multiParent: true })
    const parent = attachPeer(r, 'aa00000000000000', { hop: 1, ageMs: 60000 })
    r.parent = parent.conn
    r.hop = 5
    // A：太年轻
    attachPeer(r, 'bb00000000000000', { hop: 2, ageMs: 100 })
    // B：hop 不够近（9+1 > 5）
    attachPeer(r, 'cc00000000000000', { hop: 9, ageMs: 60000 })
    // C：我的下游
    const down = attachPeer(r, 'dd00000000000000', { hop: 1, ageMs: 60000 })
    r.children.add(down.conn)
    // D：合格
    attachPeer(r, 'ee00000000000000', { hop: 2, ageMs: 60000 })
    const sent = r._maybeElectSecondaryParent()
    check('T8 太年轻的候选被拒', r.stats.secondarySkipYoung >= 1,
      `got ${r.stats.secondarySkipYoung}`)
    check('T8 hop 不够近的候选被拒', r.stats.secondarySkipHop >= 1,
      `got ${r.stats.secondarySkipHop}`)
    check('T8 下游被拒', r.stats.secondarySkipDownstream >= 1,
      `got ${r.stats.secondarySkipDownstream}`)
    check('T8 合格候选被放行', r.stats.secondaryAdmitted === 1,
      `got ${r.stats.secondaryAdmitted}`)
    check('T8 冗余要约确实发出去了', sent === true)
    check('T8 冗余要约指向合格的候选', r._secondaryProposal && r._secondaryProposal.conn !== down.conn)
  }

  console.log('== 批次 2-b（口径）：冗余候选「不比我还远」==')
  {
    const r = mkRoom('t8b', { multiParent: true })
    const parent = attachPeer(r, '1100000000000000', { hop: 1, ageMs: 60000 })
    r.parent = parent.conn
    r.hop = 4
    const same = attachPeer(r, '2200000000000000', { hop: 4, ageMs: 60000 })
    const deeper = attachPeer(r, '3300000000000000', { hop: 5, ageMs: 60000 })
    const sent = r._maybeElectSecondaryParent()
    check('T8 比我更深的候选被拒（secondarySkipHop = 1）',
      r.stats.secondarySkipHop === 1, `got ${r.stats.secondarySkipHop}`)
    check('T8 同跳的候选被允许（「不比我还远」口径）',
      r.stats.secondaryAdmitted === 1, `got ${r.stats.secondaryAdmitted}`)
    check('T8 冗余要约指向同跳候选',
      sent === true && r._secondaryProposal && r._secondaryProposal.conn === same.conn,
      `conn=${r._secondaryProposal ? r._secondaryProposal.conn.name : null}`)
  }

  console.log('== 批次 2-c：主播候选边的撤回驱动淘汰 ==')
  {
    const root = mkRoom('t9', { role: 'pub', proposalRoot: true })
    const conn = new FakeConn('rc')
    root._attach(conn, {})
    const proposerHex = '1111111111111111'
    const targetHex = '2222222222222222'
    const proposerId = Buffer.from(proposerHex, 'hex')
    const targetId = Buffer.from(targetHex, 'hex')
    // 批准 -> 候选边进集合
    root._rootDecideProposal(conn, proposerId, 7, targetId)
    const set = root._rootApproved.get(proposerHex)
    check('T9 批准后候选边已登记', !!set && set.has(targetHex))
    // 未撤回 -> 不能淘汰（这条边**可能**是活边）
    root._rootWithdraw(proposerHex, 999)
    check('T9 未批准过的版本不触发淘汰', root.stats.proposalRootEdgeEvicted === 0,
      `got ${root.stats.proposalRootEdgeEvicted}`)
    // 撤回那个被批准的版本 -> 所有版本都被撤回 -> 可以淘汰
    root._rootWithdraw(proposerHex, 7)
    check('T9 全部版本撤回后边被淘汰', root.stats.proposalRootEdgeEvicted === 1,
      `got ${root.stats.proposalRootEdgeEvicted}`)
    check('T9 候选集里那条边没了', !set || !set.has(targetHex))
    // 「撤回先到、批准后到」-> 迟到的批准必须被拒
    root._rootWithdraw(proposerHex, 42)
    root._rootDecideProposal(conn, proposerId, 42, targetId)
    check('T9 迟到的批准被拒绝', root.stats.proposalRootApprovedAfterWithdrawRejected === 1,
      `got ${root.stats.proposalRootApprovedAfterWithdrawRejected}`)
    const set2 = root._rootApproved.get(proposerHex)
    check('T9 被拒的批准没有加边', !set2 || !set2.has(targetHex))
    // 只有一部分版本撤回 -> 不淘汰（另一版本还活着）
    root._rootDecideProposal(conn, proposerId, 100, targetId)
    root._rootDecideProposal(conn, proposerId, 101, targetId)
    const evBefore = root.stats.proposalRootEdgeEvicted
    root._rootWithdraw(proposerHex, 100)
    check('T9 只撤回一部分版本时不淘汰', root.stats.proposalRootEdgeEvicted === evBefore,
      `got ${root.stats.proposalRootEdgeEvicted}`)
    check('T9 边仍在候选集里', root._rootApproved.get(proposerHex).has(targetHex))
    // 撤回记账按 TTL 清理
    root._expireRootWithdrawals()
    check('T9 撤回记账没被提前清掉', root._rootWithdrawn.size >= 1)
  }

  console.log('')
  console.log(`通过 ${pass} 项，失败 ${failures.length} 项`)
  if (failures.length) {
    for (const f of failures) console.log(`  - ${f}`)
    process.exit(1)
  }
  process.exit(0)
}

main().catch((err) => {
  console.error('脚本异常：', err)
  process.exit(1)
})
