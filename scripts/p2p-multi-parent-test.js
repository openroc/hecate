'use strict'
//
// 第四轮 P4：**多父边 / 冗余上游（热备父边）**专项测试 + 断链注入对照。
//
// 这一轮实现的语义（**P4-a：热备冗余父边**，不是 P4-b 的「活跃双父并行转发」）：
//   - `this.parent`        = **主干父边**：负责转发、决定 hop、写进 STATE 的 parentId；
//   - `this.secondaryParent` = **冗余父边（热备）**：同样要走批准流程
//     （root 模式必须主播批准；非 root 模式走本地两阶段提交），
//     但**不参与转发**、**不改 hop**、**不改 STATE 的 parentId**；
//   - 主干父边断链时，**本地零等待**把冗余父边提升为主干（不重新选举、不重新要约）。
//
// 为什么要有这个脚本（顾问要求）：
//   1. 「零等待提升」是**设计主张**，必须用**断链注入**实测，不能靠读代码断言；
//   2. 对照组（多父关）与实验组（多父开）必须**同一份源码**，
//      区别只有 `multiParent` 这一个开关 -> 本脚本里两组跑的是同一套代码；
//   3. 冗余边也必须核验「**活边 ⊆ 主播候选边**」（root 模式），
//      否则 P1c 的真保证在冗余边上就破了；
//   4. 冗余边的**环检测**必须覆盖（之前只查主干 = 漏报）；
//   5. 两条要约**同时在飞**时，回应必须按版本配对到正确的槽位。
//
// 用法：node scripts/p2p-multi-parent-test.js
// 退出码：0 = 全部断言通过；1 = 有断言失败。

const { EventEmitter } = require('events')
const { P2PRoom } = require('../src/main/p2p')

const HOP_UNKNOWN = 0xffff
const FRAME_PROPOSE_RESULT = 0x09
const PROPOSE_ACCEPT = 1
const PROPOSE_REJECT = 2
const PROPOSE_REASON_NONE = 0

/**
 * 祖先指纹 = peerId 的前 8 字节（与 p2p.js 的 `_ancestorKey` 同口径，
 * `ANCESTOR_SET_ENTRY_LEN = 8`）。
 */
const fp = (id) => Buffer.from(id.subarray(0, 8))

// ── 假连接：进程内字节管道（与 p2p-hop-cycle-test.js / residual 同款）──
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
  return { a, b, roomA, roomB }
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 断言框架 ─────────────────────────────────────────────────────
let passed = 0
const failures = []
function check(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`✓ ${name}${detail ? '  —— ' + detail : ''}`)
  } else {
    failures.push(`${name}${detail ? '  —— ' + detail : ''}`)
    console.log(`✗ ${name}  —— ${detail || '条件不成立'}`)
  }
}

// ── 场景构造 ─────────────────────────────────────────────────────
/**
 * 拓扑：
 *
 *          R（主播, hop 0）
 *          |
 *        B（hop 1）
 *        |  \
 *        |   \
 *        C    \
 *      (hop 2) \
 *          \    \
 *           A（主干 = B，冗余候选 = C）
 *
 * 关键：**C 比 B 更远**（C 在 B 之下）。
 * 否则 B、C 同跳时 A 会被 tie-break（peerId 升序）换掉主干，
 * 「主干 = B、冗余 = C」就不成立，测的就不是 P4 了。
 * C 更远还符合现实：冗余上游通常比主干远一跳。
 */
function buildScenario({ mode = 'local', multiParent = false, settleMs = 150 } = {}) {
  const base = {
    hopMode: 'relaxed',
    ancestorGuard: true,
    ancestorExact: true,
    proposalMode: true,
    proposalSettleMs: settleMs,
  }
  if (mode === 'root') base.proposalRoot = true
  const mk = (name, extra = {}) =>
    new P2PRoom(`p4#${name}`, { ...base, role: 'peer', multiParent: false, ...extra })

  const R = mk('pub', { role: 'pub' })
  const B = mk('B')
  const C = mk('C')
  const A = mk('A', { multiParent })

  const links = []
  const lRB = link(R, B, 'rb-a', 'rb-b'); links.push(lRB)
  const lBC = link(B, C, 'bc-a', 'bc-b'); links.push(lBC)
  const lAB = link(A, B, 'ab-a', 'ab-b'); links.push(lAB)
  const lAC = link(A, C, 'ac-a', 'ac-b'); links.push(lAC)

  const setPeer = (room, conn, id, hop, role, ancestorSet) => {
    const p = room.peers.get(conn)
    p.id = Buffer.from(id)
    p.hop = hop
    p.role = role || 'peer'
    p.proposalSupported = true
    p.ancestorSet = ancestorSet ? ancestorSet.map((x) => Buffer.from(x)) : null
    p.ancestorSetTruncated = false
    // 第五轮 2-b：冗余边只挂在**已稳定**的连接上（连接龄 >= 3 s）。
    // 这个夹具要测的是冗余边的机制（建立 / 零等待提升 / 守卫），
    // 不是「刚建好的连接」—— 所以把接入时刻回拨成「已经稳定运行了一会儿」。
    // （「新建连接会被拒」由 scripts/p2p-stability-recovery-test.js 的 T8 覆盖。）
    p.attachedAt = Date.now() - 60000
    return p
  }

  // 祖先集合：R={R}、B={B,R}、C={C,B,R}
  const setR = [fp(R.peerId)]
  const setB = [fp(B.peerId), fp(R.peerId)]
  const setC = [fp(C.peerId), fp(B.peerId), fp(R.peerId)]
  setPeer(R, lRB.a, B.peerId, 1, 'pub', setR)
  setPeer(B, lRB.b, R.peerId, 0, 'pub', setR)
  setPeer(B, lBC.a, C.peerId, 2, 'peer', setB)
  setPeer(C, lBC.b, B.peerId, 1, 'peer', setB)
  setPeer(A, lAB.a, B.peerId, 1, 'peer', setB)
  setPeer(A, lAC.a, C.peerId, 2, 'peer', setC)

  // 父边：B 的上游是主播；C 的上游是 B；A 的主干是 B
  B.parent = lRB.b; B.parentPeerId = Buffer.from(R.peerId); B.hop = 1
  C.parent = lBC.b; C.parentPeerId = Buffer.from(B.peerId); C.hop = 2
  A.parent = lAB.a; A.parentPeerId = Buffer.from(B.peerId); A.hop = 2
  B._refreshAncestorBloom(); B._refreshAncestorSet()
  C._refreshAncestorBloom(); C._refreshAncestorSet()
  A._refreshAncestorBloom(); A._refreshAncestorSet()

  if (mode === 'root') {
    // 主播的候选边集合（child -> Set<parent>）：模拟「这些父边之前已被主播批准过」
    const ap = (child, parents) => R._rootApproved.set(child.toString('hex'), new Set(parents.map((x) => x.toString('hex'))))
    ap(B.peerId, [R.peerId])
    ap(C.peerId, [B.peerId])
    ap(A.peerId, [B.peerId])
  }

  return { R, B, C, A, links, lRB, lBC, lAB, lAC, mode, multiParent, settleMs }
}

async function pumpAll(s, ms) {
  const steps = Math.max(1, Math.ceil(ms / 5))
  for (let k = 0; k < steps; k++) {
    await sleep(5)
    for (const l of s.links) { pump(l.roomA, l.a); pump(l.roomB, l.b) }
  }
}

function stopAll(s) {
  for (const r of [s.R, s.B, s.C, s.A]) { try { r.stop() } catch { /* ignore */ } }
}

/** 主播候选边集合展开成边列表 */
function candidateEdges(root) {
  const out = []
  for (const [child, set] of root._rootApproved) {
    for (const p of set || []) out.push(`${child}->${p}`)
  }
  return out
}

// ════════════════════════════════════════════════════════════════
// T11.1  库默认关闭（不改变既有语义）
// ════════════════════════════════════════════════════════════════
async function t11_1_defaultOff() {
  const saved = process.env.P2P_MULTI_PARENT
  delete process.env.P2P_MULTI_PARENT
  const r1 = new P2PRoom('p4#t11-1-a', {})
  check('T11.1 库默认关闭：未设置 P2P_MULTI_PARENT 时 multiParent = false', r1.multiParent === false, `got ${r1.multiParent}`)
  const r2 = new P2PRoom('p4#t11-1-b', { multiParent: true })
  check('T11.1 显式传 multiParent:true 时生效', r2.multiParent === true)
  process.env.P2P_MULTI_PARENT = '1'
  const r3 = new P2PRoom('p4#t11-1-c', {})
  check('T11.1 环境变量 P2P_MULTI_PARENT=1 时生效', r3.multiParent === true)
  if (saved === undefined) delete process.env.P2P_MULTI_PARENT
  else process.env.P2P_MULTI_PARENT = saved
  for (const r of [r1, r2, r3]) { try { r.stop() } catch { /* ignore */ } }
}

// ════════════════════════════════════════════════════════════════
// T11.2 / T11.3  冗余边建立：local 走本地两阶段；root 必须主播批准
// ════════════════════════════════════════════════════════════════
async function t11_2_secondaryEstablished(mode) {
  const s = buildScenario({ mode, multiParent: true })
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 800)
  const label = mode === 'root' ? 'T11.3' : 'T11.2'
  check(`${label} 冗余父边落定`, s.A.secondaryParentPeerId && s.A.secondaryParentPeerId.equals(s.C.peerId),
    `secondaryParentPeerId=${s.A.secondaryParentPeerId ? s.A.secondaryParentPeerId.toString('hex') : null} want=${s.C.peerId.toString('hex')}`)
  check(`${label} 冗余边计数：committed = 1`, s.A.stats.multiParentSecondaryCommitted === 1, `got ${s.A.stats.multiParentSecondaryCommitted}`)
  check(`${label} 主干父边不受影响（parent 仍是 B）`, s.A.parentPeerId && s.A.parentPeerId.equals(s.B.peerId))
  check(`${label} 冗余边不改 hop（主干不变量保持 child.hop = parent.hop + 1）`, s.A.hop === 2, `hop=${s.A.hop}`)
  if (mode === 'root') {
    const cand = candidateEdges(s.R)
    const key = `${s.A.peerId.toString('hex')}->${s.C.peerId.toString('hex')}`
    check('T11.3 冗余活边必须出现在主播候选边集合里', cand.includes(key), `cand=${cand.join(',')}`)
    const mainKey = `${s.A.peerId.toString('hex')}->${s.B.peerId.toString('hex')}`
    check('T11.3 主干活边也在候选边集合里', cand.includes(mainKey))
    check('T11.3 主播批准计数 +1', s.R.stats.proposalRootApproved >= 1, `got ${s.R.stats.proposalRootApproved}`)
  }
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.4  冗余边**不是**数据通路（不改变对端的 children）
// ════════════════════════════════════════════════════════════════
async function t11_4_standbyIsNotDataPath() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 800)
  check('T11.4 冗余边不把对端变成我的下游（C.children 不含 A）', !s.C.children.has(s.lAC.b),
    `children=${s.C.children.size}`)
  check('T11.4 A 的 STATE parentId 仍是主干 B（对端因此不把我当下游）',
    s.C.peers.get(s.lAC.b).parentId && s.C.peers.get(s.lAC.b).parentId.equals(s.B.peerId),
    `parentId=${s.C.peers.get(s.lAC.b).parentId ? s.C.peers.get(s.lAC.b).parentId.toString('hex') : null}`)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.5 / T11.6  断链注入：本地零等待提升 + 新主干把我当下游
// ════════════════════════════════════════════════════════════════
async function t11_5_promoteOnBrokenPrimary() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 800)
  const standbyOk = s.A.secondaryParentPeerId && s.A.secondaryParentPeerId.equals(s.C.peerId)
  check('T11.5 前置：冗余边已建立', standbyOk)
  // ── 断链注入：砍掉 A 的主干边（B 侧）──
  s.lAB.a.destroy()
  await pumpAll(s, 200)
  check('T11.5 主干断链后本地提升（parent = 冗余父 C）', s.A.parent && s.A.parentPeerId && s.A.parentPeerId.equals(s.C.peerId),
    `parentPeerId=${s.A.parentPeerId ? s.A.parentPeerId.toString('hex') : null}`)
  check('T11.5 提升计数 = 1', s.A.stats.multiParentPromoted === 1, `got ${s.A.stats.multiParentPromoted}`)
  check('T11.5 提升后 hop = 新主干 hop + 1（主干不变量重新成立）', s.A.hop === 3, `hop=${s.A.hop} (C.hop=2)`)
  check('T11.5 恢复事件计数 = 1', s.A.stats.parentRecoveryCount === 1, `got ${s.A.stats.parentRecoveryCount}`)
  check('T11.5 **零等待**：恢复延迟 < 20 ms（无网络往返）', s.A.stats.parentRecoveryMsMax < 20,
    `parentRecoveryMsMax=${s.A.stats.parentRecoveryMsMax} ms`)
  check('T11.5 提升耗时 < 20 ms', s.A.stats.multiParentPromotionMsMax < 20,
    `multiParentPromotionMsMax=${s.A.stats.multiParentPromotionMsMax} ms`)
  check('T11.6 新主干把我当下游（C.children 含 A）', s.C.children.has(s.lAC.b),
    `children=${s.C.children.size}`)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.7  对照组（多父关）：断链 -> 重新选举恢复（**不**是零等待）
// ════════════════════════════════════════════════════════════════
async function t11_7_controlReElection() {
  const s = buildScenario({ mode: 'local', multiParent: false, settleMs: 150 })
  // ── 断链注入：砍掉 A 的主干边 ──
  s.lAB.a.destroy()
  await pumpAll(s, 1500)
  check('T11.7 对照组断链后重新选到上游（parent = C）', s.A.parentPeerId && s.A.parentPeerId.equals(s.C.peerId),
    `parentPeerId=${s.A.parentPeerId ? s.A.parentPeerId.toString('hex') : null}`)
  check('T11.7 对照组恢复事件计数 = 1', s.A.stats.parentRecoveryCount === 1, `got ${s.A.stats.parentRecoveryCount}`)
  check('T11.7 对照组恢复延迟 **不**是零等待（≥ 要约稳定窗口 120 ms）',
    s.A.stats.parentRecoveryMsMax >= 120, `parentRecoveryMsMax=${s.A.stats.parentRecoveryMsMax} ms`)
  check('T11.7 对照组恢复后 hop = 新上游 hop + 1', s.A.hop === 3, `hop=${s.A.hop}`)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.8  冗余边断链：只记 Lost，主干不动
// ════════════════════════════════════════════════════════════════
async function t11_8_secondaryLost() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 800)
  s.lAC.a.destroy()
  await pumpAll(s, 200)
  check('T11.8 冗余边断链计数 = 1', s.A.stats.multiParentSecondaryLost === 1, `got ${s.A.stats.multiParentSecondaryLost}`)
  check('T11.8 冗余边断链后冗余父清空', s.A.secondaryParent === null && s.A.secondaryParentPeerId === null)
  check('T11.8 冗余边断链**不动**主干（parent 仍是 B）', s.A.parentPeerId && s.A.parentPeerId.equals(s.B.peerId))
  check('T11.8 冗余边断链**不改** hop', s.A.hop === 2, `hop=${s.A.hop}`)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.9  冗余边在环上 -> 主动拆掉（祖先守卫自愈）
// ════════════════════════════════════════════════════════════════
async function t11_9_secondaryCycleSelfHeal() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 800)
  // 构造：冗余父 C 的祖先集合里包含我 -> 这条边在环上
  s.A.peers.get(s.lAC.a).ancestorSet = [fp(s.A.peerId)]
  s.A._electParent()
  await pumpAll(s, 200)
  check('T11.9 冗余边成环被主动拆掉（secondaryParent 清空）', s.A.secondaryParent === null)
  check('T11.9 自愈计数 multiParentSecondaryBroken ≥ 1', s.A.stats.multiParentSecondaryBroken >= 1,
    `got ${s.A.stats.multiParentSecondaryBroken}`)
  check('T11.9 自愈**不动**主干', s.A.parentPeerId && s.A.parentPeerId.equals(s.B.peerId))
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.10  祖先集合按**并集**算（冗余边带来的祖先必须并进来）
// ════════════════════════════════════════════════════════════════
async function t11_10_ancestorUnion() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  const before = s.A.ancestorSet ? s.A.ancestorSet.map((x) => x.toString('hex')) : null
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 800)
  const set = s.A.ancestorSet ? s.A.ancestorSet.map((x) => x.toString('hex')) : null
  // C 的指纹**只能**通过冗余边进来（主干是 B，B 的祖先集里没有 C）
  const hasC = !!set && set.includes(fp(s.C.peerId).toString('hex'))
  check('T11.10 冗余父的祖先并入我的祖先集合（并集口径生效）', hasC,
    `before=${JSON.stringify(before)} after=${JSON.stringify(set)}`)
  check('T11.10 主干的祖先也在集合里', !!set && set.includes(fp(s.B.peerId).toString('hex')))
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.11  两条要约**同时在飞**时，回应按版本配对到正确槽位
// ════════════════════════════════════════════════════════════════
async function t11_11_twoInFlightPairing() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  // 手动占住两个槽位（真实协议里主干槽与冗余槽版本号全局唯一）
  s.A._proposalPending = { conn: s.lAB.a, id: Buffer.from(s.B.peerId), version: 900 }
  s.A._secondaryProposal = { conn: s.lAC.a, id: Buffer.from(s.C.peerId), version: 901 }
  const mkResult = (refId, version, action) => {
    const payload = Buffer.alloc(14)
    Buffer.from(refId).copy(payload, 0)
    payload.writeUInt32BE(version, 8)
    payload[12] = action
    payload[13] = PROPOSE_REASON_NONE
    return { type: FRAME_PROPOSE_RESULT, flags: 0, seq: 1, payload }
  }
  // 先回**冗余**版本（901）
  s.A._handleFrame(s.lAC.a, mkResult(s.A.peerId, 901, PROPOSE_ACCEPT))
  check('T11.11 冗余槽位按版本配对（901 -> 冗余边落定）',
    s.A.secondaryParentPeerId && s.A.secondaryParentPeerId.equals(s.C.peerId))
  check('T11.11 冗余回应**没有**污染主干槽位', s.A._proposalPending && s.A._proposalPending.version === 900)
  check('T11.11 冗余回应**没有**改主干父边', s.A.parentPeerId && s.A.parentPeerId.equals(s.B.peerId))
  // 再回**主干**版本（900）
  s.A._handleFrame(s.lAB.a, mkResult(s.A.peerId, 900, PROPOSE_ACCEPT))
  check('T11.11 主干槽位按版本配对（900 -> 主干边落定）', s.A.parent === s.lAB.a && s.A.parentPeerId.equals(s.B.peerId))
  check('T11.11 两个槽位各自落定（冗余 + 主干并存）',
    s.A.secondaryParentPeerId && s.A.secondaryParentPeerId.equals(s.C.peerId) && s.A.parent === s.lAB.a)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.12  环检测覆盖冗余边
// ════════════════════════════════════════════════════════════════
async function t11_12_cycleDetectionCoversSecondary() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 800)
  // 构造：冗余父 C 自报「我的上游是 A」-> 冗余链回到我 -> 成环
  s.A.peers.get(s.lAC.a).parentId = Buffer.from(s.A.peerId)
  const found = s.A._findParentCycle()
  check('T11.12 冗余边成环能被检出', !!found, `found=${JSON.stringify(found)}`)
  check('T11.12 检出来源标记为 secondary', !!found && found.source === 'secondary', `source=${found ? found.source : null}`)
  check('T11.12 `_detectParentCycle()` 并集口径返回非空', !!s.A._detectParentCycle())
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.13  冗余要约限频（避免「提议->超时->再提议」紧循环）
// ════════════════════════════════════════════════════════════════
async function t11_13_rateLimit() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  const first = s.A._maybeElectSecondaryParent()
  const second = s.A._maybeElectSecondaryParent()
  check('T11.13 第一次尝试发出冗余要约', first === true && s.A.stats.multiParentSecondarySent === 1,
    `sent=${s.A.stats.multiParentSecondarySent}`)
  check('T11.13 限频窗口内的第二次尝试被挡下', second === false && s.A.stats.multiParentSecondarySent === 1,
    `second=${second} sent=${s.A.stats.multiParentSecondarySent}`)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.14  冗余边**不能**和主干边指向同一个对端（撞车守卫）
//   成因：选候选时排除的是「当时」的主干，主干之后可能换人。
// ════════════════════════════════════════════════════════════════
async function t11_14_conflictWithPrimary() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  // 情形 a：同一条连接（同一对端）既是主干又要当冗余
  const r1 = s.A._commitSecondaryParent(s.lAB.a, s.B.peerId, 901)
  check('T11.14 撞车守卫：同一连接冗余落定被拒', r1 === false, `returned=${r1}`)
  check('T11.14 撞车计数 conflictPrimary = 1', s.A.stats.multiParentSecondaryConflictPrimary === 1,
    `got ${s.A.stats.multiParentSecondaryConflictPrimary}`)
  check('T11.14 撞车后冗余父仍为空', s.A.secondaryParent === null && s.A.secondaryParentPeerId === null)
  check('T11.14 撞车后主干不受影响（parent 仍是 B）', s.A.parentPeerId && s.A.parentPeerId.equals(s.B.peerId))
  // 情形 b：**不同的连接**但 peerId 等于当前主干的对端（主干换过人）
  const r2 = s.A._commitSecondaryParent(s.lAC.a, s.B.peerId, 902)
  check('T11.14 撞车守卫：peerId 相同（连接不同）也被拒', r2 === false, `returned=${r2}`)
  check('T11.14 撞车计数 conflictPrimary = 2', s.A.stats.multiParentSecondaryConflictPrimary === 2,
    `got ${s.A.stats.multiParentSecondaryConflictPrimary}`)
  check('T11.14 撞车后冗余父仍为空（情形 b）', s.A.secondaryParent === null && s.A.secondaryParentPeerId === null)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.15  回应串台守卫：回应的到达连接上的对端必须就是我发要约的那个对端
// ════════════════════════════════════════════════════════════════
async function t11_15_targetMismatch() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  // 要约的目标是 R（既不是当前主干 B，也不是回应到达的连接的对端 C），
  // 但回应是从 C 那条连接到达 -> 这不是我要约的那条边的回应。
  // （若目标取 B，会先命中「撞车守卫」分支，测不到串台守卫。）
  const r = s.A._commitSecondaryParent(s.lAC.a, s.R.peerId, 903)
  check('T11.15 回应串台守卫：目标不符时拒绝落定', r === false, `returned=${r}`)
  check('T11.15 回应串台计数 targetMismatch = 1', s.A.stats.multiParentSecondaryTargetMismatch === 1,
    `got ${s.A.stats.multiParentSecondaryTargetMismatch}`)
  check('T11.15 目标不符后冗余父仍为空', s.A.secondaryParent === null && s.A.secondaryParentPeerId === null)
  check('T11.15 目标不符后 committed 计数仍为 0', s.A.stats.multiParentSecondaryCommitted === 0,
    `got ${s.A.stats.multiParentSecondaryCommitted}`)
  check('T11.15 目标不符不动主干（parent 仍是 B）', s.A.parentPeerId && s.A.parentPeerId.equals(s.B.peerId))
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.16  **竞态**：冗余 ACCEPT 先回、主干 ACCEPT 后回，两条要约打同一个对端
//
// 复现路径（全部走真实协议代码，不直接调内部方法）：
//   1) A 的主干是 B；A 发出**冗余要约**给 C（此时在飞，尚未落定）；
//   2) A 的主干 B 断链 -> 重新选举；
//      关键：此时冗余边**还没落定**（`this.secondaryParent` 仍是 null），
//      所以主干选举的「排除冗余边」条件（`_electParentInner` :3501）**不生效**
//      -> 主干要约也发给了 C（两个槽位、两个版本、两条要约、同一个对端）。
//   3) C 按收到的先后依次回 ACCEPT：先回冗余的那条（版本小），
//      再回主干的那条（版本大）。
//   4) 冗余 ACCEPT 先到 -> `_commitSecondaryParent()` 落定冗余边 = C；
//      主干 ACCEPT 后到 -> `_commitParent()` 把主干也设成 C。
//      => 同一个对端**同时是主干和冗余**，冗余形同虚设，
//         且「冗余活边 ⊆ 候选边」的核对口径自相矛盾（一条边既是主干又是冗余）。
//
// 这就是跨机 c1 轮实测到的 `secondaryAlsoPrimary = 1` 的机制。
// 修复前必须能**确定性复现**（本条断言在修复前失败）。
// ════════════════════════════════════════════════════════════════
async function t11_16_primaryCommitSamePeerAsSecondary() {
  const s = buildScenario({ mode: 'local', multiParent: true, settleMs: 150 })
  // 1) 冗余要约发给 C（**在飞**，不落定）
  s.A._maybeElectSecondaryParent()
  await pumpAll(s, 20)
  const secInFlight = !!s.A._secondaryProposal && s.A._secondaryProposal.id.equals(s.C.peerId)
  check('T11.16 前置：冗余要约在飞且目标是 C', secInFlight,
    `secondaryProposal=${s.A._secondaryProposal ? s.A._secondaryProposal.id.toString('hex') : null}`)
  // 2) 主干 B 断链 -> 重新选举 -> 主干要约也发给 C
  s.lAB.a.destroy()
  await pumpAll(s, 40)
  const priInFlight = !!s.A._proposalPending && s.A._proposalPending.id.equals(s.C.peerId)
  check('T11.16 前置：主干要约也在飞且目标同样是 C', priInFlight,
    `proposalPending=${s.A._proposalPending ? s.A._proposalPending.id.toString('hex') : null}`)
  // 3) 等两条 ACCEPT 都回来
  await pumpAll(s, 1200)
  check('T11.16 冗余边曾落定过（multiParentSecondaryCommitted ≥ 1）',
    s.A.stats.multiParentSecondaryCommitted >= 1, `got ${s.A.stats.multiParentSecondaryCommitted}`)
  check('T11.16 主干曾落定过（proposalCommitted ≥ 1）',
    s.A.stats.proposalCommitted >= 1, `got ${s.A.stats.proposalCommitted}`)
  // 4) 关键断言：主干与冗余**不能**指向同一个对端
  const samePeer = !!(s.A.parentPeerId && s.A.secondaryParentPeerId &&
    s.A.parentPeerId.equals(s.A.secondaryParentPeerId))
  check('T11.16 主干与冗余**不是**同一个对端（不存在 secondaryAlsoPrimary）', !samePeer,
    `parent=${s.A.parentPeerId ? s.A.parentPeerId.toString('hex') : null} secondary=${s.A.secondaryParentPeerId ? s.A.secondaryParentPeerId.toString('hex') : null}`)
  // 5) 修复后的语义：主干落定到同一对端时，冗余边必须被**丢弃**（它已无意义）
  check('T11.16 冗余边被丢弃（secondaryParent 清空）', s.A.secondaryParent === null && s.A.secondaryParentPeerId === null,
    `secondaryParent=${s.A.secondaryParent ? 'set' : null}`)
  check('T11.16 丢弃计数 multiParentSecondaryDroppedByPrimary = 1',
    s.A.stats.multiParentSecondaryDroppedByPrimary === 1,
    `got ${s.A.stats.multiParentSecondaryDroppedByPrimary}`)
  stopAll(s)
}

// ════════════════════════════════════════════════════════════════
// T11.17  **对称守卫**：主干落定到与冗余相同的对端时，只丢冗余，不丢主干
//   （直接调内部方法构造：先落定冗余边，再让主干落到同一对端）
// ════════════════════════════════════════════════════════════════
async function t11_17_symmetricGuard() {
  const s = buildScenario({ mode: 'local', multiParent: true })
  const ok = s.A._commitSecondaryParent(s.lAC.a, s.C.peerId, 950)
  check('T11.17 前置：冗余边落定成功（对端 C）', ok === true, `returned=${ok}`)
  check('T11.17 前置：冗余父 = C', s.A.secondaryParentPeerId && s.A.secondaryParentPeerId.equals(s.C.peerId))
  // 主干落定到**同一个对端 C**
  s.A._commitParent(s.lAC.a, s.C.peerId)
  check('T11.17 主干落定成功（parent = C）', s.A.parentPeerId && s.A.parentPeerId.equals(s.C.peerId),
    `parent=${s.A.parentPeerId ? s.A.parentPeerId.toString('hex') : null}`)
  check('T11.17 冗余边被丢弃（secondaryParent 清空）', s.A.secondaryParent === null && s.A.secondaryParentPeerId === null)
  check('T11.17 丢弃计数 = 1', s.A.stats.multiParentSecondaryDroppedByPrimary === 1,
    `got ${s.A.stats.multiParentSecondaryDroppedByPrimary}`)
  check('T11.17 主干没有被这次丢弃影响（parent 仍是 C，hop 按新主干算）', s.A.parentPeerId.equals(s.C.peerId))
  stopAll(s)
}

// ── 主流程 ───────────────────────────────────────────────────────
async function main() {
  console.log('第四轮 P4：多父边 / 冗余上游（热备父边）专项测试')
  console.log('')
  await t11_1_defaultOff()
  await t11_2_secondaryEstablished('local')
  await t11_2_secondaryEstablished('root')
  await t11_4_standbyIsNotDataPath()
  await t11_5_promoteOnBrokenPrimary()
  await t11_7_controlReElection()
  await t11_8_secondaryLost()
  await t11_9_secondaryCycleSelfHeal()
  await t11_10_ancestorUnion()
  await t11_11_twoInFlightPairing()
  await t11_12_cycleDetectionCoversSecondary()
  await t11_13_rateLimit()
  await t11_14_conflictWithPrimary()
  await t11_15_targetMismatch()
  await t11_16_primaryCommitSamePeerAsSecondary()
  await t11_17_symmetricGuard()
  console.log('')
  console.log(`通过 ${passed} 条断言，失败 ${failures.length} 条`)
  if (failures.length) {
    console.log('')
    for (const f of failures) console.log('  ✗ ' + f)
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
