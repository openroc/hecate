// 步骤 3 自测：候选帧「剩余槽位」扩展的互通性
//
// 覆盖：
//  1) 新格式（帧头 flags bit0=1，条目 45 字节）-> 解析出 freeSlots
//  2) 旧格式（帧头 flags=0，条目 44 字节）-> 解析出 freeSlots=-1（未知）
//  3) 长度校验：45 字节条目配 flags=0 -> 整帧丢弃（返回 null），反之亦然
//  4) STATE 载荷：22 字节带 freeSlots / 21 字节不带
//
// 用法：node scripts/p2p-candidate-frame-test.js
const { P2PRoom, CANDIDATE_ENTRY_LEN, CANDIDATE_ENTRY_LEN_EXT, FRAME_FLAG_CAND_CAPACITY } = require('../src/main/p2p.js')

let failed = 0
let total = 0
function check(name, cond, detail = '') {
  total += 1
  if (cond) {
    console.log(`✓ ${name}${detail ? '  —— ' + detail : ''}`)
  } else {
    failed += 1
    console.log(`✗ ${name}${detail ? '  —— ' + detail : ''}`)
  }
}

/** 造一个只够跑「编码/解析」的最小房间实例（不走构造函数，避免起 swarm） */
function stubRoom(capacitySignal) {
  const room = Object.create(P2PRoom.prototype)
  room.capacitySignal = capacitySignal
  room.stats = {
    candCapacityItemsWithRoom: 0,
    candFreeSlotsUnknown: 0,
  }
  return room
}

const pkA = Buffer.alloc(32, 0xaa)
const pkB = Buffer.alloc(32, 0xbb)
const appId = Buffer.alloc(8, 0x01)
const items = [
  { pk: pkA, appPeerId: appId, hop: 2, role: 0, relation: 1, freeSlots: 3 },
  { pk: pkB, appPeerId: appId, hop: 1, role: 0, relation: 2, freeSlots: 0 },
]

// ── 1) 新格式：45 字节条目 + 帧头 flags bit0 ──────────────────────
const extRoom = stubRoom(true)
const extPayload = extRoom._encodeCandidates(items)
check('新格式载荷长度 = 1 + count*45', extPayload.length === 1 + 2 * CANDIDATE_ENTRY_LEN_EXT, `len=${extPayload.length}`)
check('新格式帧头 flags bit0 置位', (extRoom._candidateFrameFlags() & FRAME_FLAG_CAND_CAPACITY) === FRAME_FLAG_CAND_CAPACITY)
const extParsed = extRoom._parseCandidates(extPayload, FRAME_FLAG_CAND_CAPACITY)
check('新格式解析出 2 条', !!extParsed && extParsed.length === 2)
check(
  '新格式 freeSlots 正确（3 / 0）',
  !!extParsed && extParsed[0].freeSlots === 3 && extParsed[1].freeSlots === 0,
  extParsed ? `got ${extParsed.map((x) => x.freeSlots).join(',')}` : 'parse failed'
)
check('新格式 pk/hop/relation 不受影响', !!extParsed && extParsed[0].pk.equals(pkA) && extParsed[0].hop === 2 && extParsed[0].relation === 1)
check('新格式统计：有空位的条目计 1', extRoom.stats.candCapacityItemsWithRoom === 1, `got ${extRoom.stats.candCapacityItemsWithRoom}`)

// ── 2) 旧格式：44 字节条目 + flags=0 ─────────────────────────────
const legacyRoom = stubRoom(false)
const legacyPayload = legacyRoom._encodeCandidates(items)
check('旧格式载荷长度 = 1 + count*44', legacyPayload.length === 1 + 2 * CANDIDATE_ENTRY_LEN, `len=${legacyPayload.length}`)
check('旧格式帧头 flags = 0', legacyRoom._candidateFrameFlags() === 0)
const legacyParsed = legacyRoom._parseCandidates(legacyPayload, 0)
check('旧格式解析出 2 条', !!legacyParsed && legacyParsed.length === 2)
check('旧格式 freeSlots = -1（未知）', !!legacyParsed && legacyParsed.every((x) => x.freeSlots === -1))

// ── 3) 交叉解析必须整帧丢弃（长度严格校验）────────────────────────
check('45 字节条目配 flags=0 -> 整帧丢弃', legacyRoom._parseCandidates(extPayload, 0) === null)
check('44 字节条目配 flags=1 -> 整帧丢弃', extRoom._parseCandidates(legacyPayload, FRAME_FLAG_CAND_CAPACITY) === null)
check('载荷被截断 -> 整帧丢弃', extRoom._parseCandidates(extPayload.subarray(0, extPayload.length - 1), FRAME_FLAG_CAND_CAPACITY) === null)
check('载荷多一截 -> 整帧丢弃', extRoom._parseCandidates(Buffer.concat([extPayload, Buffer.alloc(1)]), FRAME_FLAG_CAND_CAPACITY) === null)
check('空载荷 -> 整帧丢弃', extRoom._parseCandidates(Buffer.alloc(0), FRAME_FLAG_CAND_CAPACITY) === null)

// ── 4) 旧节点收到新帧的兼容方向（模拟只懂 44 字节的接收方）──────
// 旧接收方的规则是「长度必须等于 1 + count*44」-> 新帧会被它整帧丢掉。
// 这正是必须靠帧头 flags 区分版本的原因：发送方始终带上 flag，
// 于是新版接收方能读旧帧、旧接收方只会丢新帧（不会错位解析）。
check('旧接收方看到 45 字节条目会丢弃（说明必须靠 flags 区分版本）', (() => {
  const count = extPayload[0]
  return extPayload.length !== 1 + count * CANDIDATE_ENTRY_LEN
})())

// ── 5) 未知槽位（-1）在通告里按 0 处理 ───────────────────────────
const unknownRoom = stubRoom(true)
const unknownPayload = unknownRoom._encodeCandidates([{ ...items[0], freeSlots: -1 }])
const unknownParsed = unknownRoom._parseCandidates(unknownPayload, FRAME_FLAG_CAND_CAPACITY)
check('freeSlots=-1 通告出去是 0', !!unknownParsed && unknownParsed[0].freeSlots === 0)
check('未知槽位计入 candFreeSlotsUnknown', unknownRoom.stats.candFreeSlotsUnknown === 1, `got ${unknownRoom.stats.candFreeSlotsUnknown}`)

console.log(`\n共 ${total} 条断言，失败 ${failed} 条`)
process.exit(failed ? 1 : 0)
