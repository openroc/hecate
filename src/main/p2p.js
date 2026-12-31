'use strict'
//
// P2P 直播层：hyperswarm + hyperdht，支持「包序号 + 观众互转」的树形转发。
//
// ── 房间与鉴权 ──────────────────────────────────────────────
// 房间码形如 `名称#密钥`；密钥也可以由 HECATE_ROOM_SECRET 提供。
// topic = sha256(secret + '\0' + 名称)，没有密钥时退回 sha256(名称)（兼容旧行为，
// 但公网 DHT 上任何知道房间号的人都能进来，日志里会打警告）。
//
// ── 帧格式 ────────────────────────────────────────────────
// 统一帧头 14 字节：type(1) | flags(1) | seq(u64BE) | len(u32BE) | payload
//   0x01 FRAME_MEDIA  seq = 包序号（房间级全局递增，主播分配，转发时原样保留）
//                     flags bit0 = FILL（补发包，不推进本节点连续性）
//                     flags bit1 = BOOTSTRAP（init 段 + 关键帧尾巴的兜底包）
//   0x02 FRAME_REQ    seq = 想要的起始序号，payload = count(u32BE) | wantInit(u8)
//   0x03 FRAME_STATE  seq = 我已连续收到的最大序号，
//                     payload = peerId(8) | parentId(8) | role(1) | hop(2, u16BE)
//   0x04 FRAME_PING   seq = 我已连续收到的最大序号（**包序号在这里同步**），
//                     payload = nonce(8) | peerId(8) | parentId(8) | hop(2) | role(1) | seqKind(1)
//   0x05 FRAME_PONG   同 PING 的载荷（nonce 原样回带），是对 PING 的应答
//
// ── keep alive（保活 + 应答 + 状态同步）─────────────────────
// 每条连接周期性互发 PING，对端立刻回 PONG；一次往返同时完成三件事：
//   1. **保活**：确认连接还活着（顺便量 RTT）；
//   2. **同步包序号**：帧头 seq 就是「我已连续收到的最大包序号」，
//      所以即使直播处于空闲期（没有新分片、STATE 不会广播），
//      对端的包序号也保持新鲜（用于判断「谁比我新 / 谁还缺这个包」）；
//   3. **同步拓扑状态**：hop / role / parentId 随保活一起刷新，
//      上游选举不必等下一次 STATE。
// 「旧版本 peer 不回 PING」是允许的：只有**回应过 PING**（说明它支持这套协议）
// 的连接才会被超时回收，旧 peer 交给传输层处理，不会被误杀。
//
// 包序号是**房间级全局有序**的：只有主播分配序号，转发链上原样传递，
// 所以任意两个 peer 都能比较序号、判断连续性、判断是否过期。
//
// ── 树形转发 ──────────────────────────────────────────────
// 每个 peer 只有一个上游（parent），可以有多个下游（child）。
// 上游按「到主播的跳数（hop）」选举：hop 沿上游方向严格递减，
// 因此不可能成环，树根必然是主播（唯一数据源）。
// 数据只从上游流向下游；序号是房间级全局递增的，用于连续性与过期判断。
//
// ── 为什么每个连接要独立的解析器 ──────────────────────────
// hyperswarm 的 connection 是字节流，一次 data 事件可能合并多帧、
// 也可能把一帧劈开。多个 peer 同时推数据时，如果共用一个解析器，
// 不同连接的字节会被交错拼接、解析出垃圾。所以每条连接一个 FrameParser。
//

const crypto = require('crypto')
const { EventEmitter } = require('events')

const Hyperswarm = require('hyperswarm')
const HyperDHT = require('hyperdht')

const { diagEnabled, installDhtDiagnostics, installSwarmDiagnostics, RoomDiag, fmtAddr } = require('./p2p-diag')
const { ContainerFramer, detectContainer } = require('./container-framer')
// 弹幕协议独立成文件（编解码 + 限流 + 去重），不跟 6392 行的媒体逻辑混在一起
const { ChatRouter, FRAME_CHAT } = require('./p2p-chat')

/** 帧类型 */
const FRAME_MEDIA = 0x01
const FRAME_REQ = 0x02
const FRAME_STATE = 0x03
/** 保活请求：我还活着，并顺带把我的包序号 / 拓扑状态同步给对方 */
const FRAME_PING = 0x04
/** 保活应答：对 PING 的即时回应（nonce 原样回带） */
const FRAME_PONG = 0x05
/**
 * 候选人交换帧：把我「已经建立媒体关系」的 peer（上游 + 下游）告诉对端，
 * 让对端多一批可以拨号的候选人储备（阶段二）。
 *
 * 载荷：count(1) + count × [publicKey(32) | appPeerId(8) | hop(2) | role(1) | relation(1)]
 *
 * 为什么载荷里只需要 publicKey（32 字节）就能让对方连上我给的人：
 * hyperdht 的服务端把 `hash(自己的 publicKey)` 注册成 DHT 目标，
 * 所以 `dht.connect(publicKey)` 能在 DHT 里找到对方，**不需要 relay 地址**。
 * （这条已用同机 DHT 实验实证：干净场景下 `joinPeer` 直接连上对方。）
 */
const FRAME_CANDIDATES = 0x06

/**
 * 替换帧：通知对端「你被替换了，去回位」。
 *
 * 为什么需要这一帧（步骤 2）：
 * 被踢者如果只是断线，它会回到「和原来一样的位置」——
 * 而原来那个位置已经被新人占了，于是它要么再也进不来（覆盖总量不增），
 * 要么过一会儿又来挤别人（churn 假说的实测：人均接入 136~149 次连接、
 * 只存活 ~4.1 条，踢人+拒接占接入的 57%）。
 * 显式告诉它「你被替换了」之后，它可以：
 *  - 进入**回位队列**，冷却期满后主动拨号回到网络；
 *  - 冷却期内**不主动挤别人**（不把同一次替换放大成连锁踢人）。
 *
 * 载荷：flags(1) | killerPeerId(8) | killerPublicKey(32) | candCount(1) | cand × 32
 */
const FRAME_REPLACE = 0x07

// ── 第四轮 P1b：父边「两阶段提交」帧 ─────────────────────────────
//
// 为什么必须新开帧，不能复用 STATE：
//   STATE 是「我当前的状态」——广播语义、幂等、可以乱序到达、可以丢。
//   父边提交是「一次要约 + 一次应答」——必须**配对**、必须能识别**撤回**、
//   必须能判断「这条回应对应的是哪一条要约」。
//   两者语义不同，混用会让「谁提议了谁」变成不可判定的状态。
//
//   0x08 FRAME_PROPOSE        要约：我想让你做我的上游
//        载荷：proposerId(8) | targetId(8) | version(u32BE) | chainVersion(u32BE)
//              | chainCount(1) | chain × 8（我的祖先链，完整 peerId）
//   0x09 FRAME_PROPOSE_RESULT  回应
//        载荷：refId(8) | version(u32BE) | action(1) | reason(1)
//        refId + version 唯一标识「**谁**提的第**几**条要约」：
//          - action=ACCEPT/REJECT 由**被要约方**发出（refId = 要约方）
//          - action=WITHDRAW 由**要约方**发出（refId = 要约方自己）
const FRAME_PROPOSE = 0x08
const FRAME_PROPOSE_RESULT = 0x09
/**
 * 0x0a FRAME_PROPOSE_ROUTED  **中转**的要约（载荷与 FRAME_PROPOSE 完全相同）
 *
 * 为什么必须单独一帧（第四轮 P1c v2 实测教训）：
 *   v1 只用了 FRAME_PROPOSE，靠 `targetId == 自己` 判断「是不是发给我的」，
 *   于是**中转节点无法区分**「这条要约是提给我的」和「这条要约要从我这儿路过」。
 *   结果：要约向上路由**只走一跳**就在第二个中转节点被丢弃
 *   （`p2p.js` 的 `_handlePropose` 里 `targetId != self` 直接 return），
 *   150 观众实测：路由 3089 次、主播只裁决 95 次、超时 2957 次、
 *   gotInit 从 149/149 掉到 134/149、孤儿从 15 涨到 93。
 *
 *   有了独立帧：**FRAME_PROPOSE = 直达（目标是我）**，
 *   **FRAME_PROPOSE_ROUTED = 中转（我只是路过，原样往上转）**，
 *   载荷里的 targetId 始终是「被提名的上游」，一路不变。
 */
const FRAME_PROPOSE_ROUTED = 0x0a

/**
 * 0x0b FRAME_CHAT  **弹幕**（观众端聊天）
 *
 * 常量本体定义在 ./p2p-chat.js（弹幕协议独立成文件），这里只是并入帧类型表，
 * 免得只看 p2p.js 的人漏掉这一帧。
 *
 * 载荷格式与转发语义见 p2p-chat.js 的文件头注释。
 * 要点：帧头 seq 固定 0，**不占用媒体序号**，不触发 FRAME_REQ、不进补发缓存。
 */

/** PROPOSE_RESULT 的 action */
const PROPOSE_ACCEPT = 1
const PROPOSE_REJECT = 2
const PROPOSE_WITHDRAW = 3

/** PROPOSE_RESULT 的 reason（诊断用，不参与协议判定） */
const PROPOSE_REASON_NONE = 0
const PROPOSE_REASON_CYCLE = 1 // 接受会闭合成环
const PROPOSE_REASON_MUTUAL = 2 // 互选：对方按 peerId 大小让步
const PROPOSE_REASON_STALE = 3 // 版本 / 链版本陈旧
const PROPOSE_REASON_TIMEOUT = 4 // 要约超时撤回
const PROPOSE_REASON_NO_ROUTE = 5 // 路由不到主播 / 回溯链断（保守拒绝）
/** 第五轮 2-c：这条要约的版本已经被提议方**撤回**了（撤回先到、批准后到） */
const PROPOSE_REASON_WITHDRAWN = 6

/**
 * STATE 载荷 flags bit5 = 我支持「父边两阶段提交」。
 *
 * 对端不支持时（老版本 / 开关关掉）我退回「选完立刻生效」的旧路径 ——
 * 这是**混版本兜底**，不是协议降级：同一房间内所有节点都开时才走两阶段。
 */
const STATE_FLAG_PROPOSAL = 0x20

/** 要约超时（ms）：多久没人应答就撤回并重新选举 */
const PROPOSE_TIMEOUT_MS = 2000
/**
 * 提交前的「视图稳定窗口」（ms）。
 *
 * 父边落定是**分布式决策**：双方各自看到的世界可能不一致。
 * 我的祖先链刚变过（说明我掌握的信息正在更新）时先不拍板，
 * 等窗口过去、链更新到齐再决定 —— 这是把「并发提交」窗口从
 * 「无界」压到「一个窗口」的工程手段（**不是**数学保证，结论里必须这么写）。
 */
const PROPOSE_SETTLE_MS = 120

/**
 * P4：建立**冗余父边**的最小尝试间隔（ms）。
 *
 * 限频用：选举在每次 STATE / PING 到达时都会触发，
 * 如果没有限频，冗余要约会变成「提议 -> 超时 -> 再提议」的紧循环
 * （v1 的教训，见 `_noteProposalReject`）。
 */
const MULTI_PARENT_ATTEMPT_INTERVAL_MS = 1000

/**
 * 第五轮批次 1-a：**选举恢复定时器**（ms）。
 *
 * 旧行为：`_electParentInner` 选不到候选就 `return` —— 既不排重试定时器，
 * 也不触发重新发现。于是「断链 -> 重选 -> 无候选」是一个**静默终态**：
 * 没有外部事件就永远不复活（v24 脚本实测：空闲 1.5 s 内 electCalls 5->5）。
 *
 * 新行为：选不到候选时排一个**退避递增**的恢复定时器，到点重试；
 * 连续失败达阈值就触发**再发现**（刷 DHT 路由表 + 重新加入引导节点）。
 */
const ELECT_RECOVER_BASE_MS = 500
const ELECT_RECOVER_MAX_MS = 10000
/** 连续失败多少次后触发再发现（把「路由表坏了」和「没邻居」区分开） */
const ELECT_RECOVER_MAX_ATTEMPTS = 6

/**
 * 第五轮批次 1-b：**同一候选连续被拒的降权阈值**。
 *
 * 连续 N 次被同一个对端拒绝 -> 认定这个对端当前不可用（没路由 / 互选），
 * 冷却一段时间内不再选它（`PROPOSAL_DEMOTE_COOLDOWN_MS`），
 * 避免「提议 -> 被拒 -> 还是提议同一个」的原地打转。
 */
const PROPOSAL_REJECT_DEMOTE_COUNT = 3
/** 降权冷却（ms） */
const PROPOSAL_DEMOTE_COOLDOWN_MS = 30000
/** 互选冲突的降权冷却（ms）：比普通降权短（互选本来就能很快解开） */
const PROPOSAL_MUTUAL_DEMOTE_COOLDOWN_MS = 5000
/**
 * 第五轮批次 1-b：**软标记**「最近拒绝过我」的存活时间（ms）。
 *
 * 软标记只影响「选举时优先挑谁」，**不会**把对端从候选池里删掉。
 */
const PROPOSAL_REJECT_SOFT_TTL_MS = 5000

/**
 * 第五轮批次 1-c：**主动要 init 的总次数封顶**。
 *
 * 旧行为：`_initAttempts` 只增不封顶，退避表走到底之后每 15 s 问一次，
 * 但**从不换引导** —— 于是引导表烂掉时 init 永远拿不到。
 *
 * 新行为：到达封顶 -> 触发一次**换引导重新发现**（刷 DHT 路由表 + 重新
 * 加入引导节点），然后开新一轮（epoch+1）继续要。
 * 计数口径：**轮次**（一轮 = 一次 fan-out 问 N 个对端），不是「问了几个人」。
 */
const INIT_REQUEST_MAX_ATTEMPTS = 12
/** 一轮里同时问几个对端（竞速：先到先用） */
const INIT_REQUEST_TARGETS_PER_ROUND = 3

/**
 * 第五轮批次 2-a：**引导表刷新周期**（ms）。
 *
 * dht-rpc 空闲时**约 5 分钟**才刷新一次路由表（`node_modules/dht-rpc/index.js:22`
 * 的 `REFRESH_TICKS = 60`），而查询的滞留期是 3–5 分钟
 * （`node_modules/dht-rpc/lib/query.js:355-357`）—— 也就是说引导表一旦坏掉，
 * 最坏要等好几分钟才自愈。这里在「缺路由 / 缺 init」时主动刷新。
 */
const BOOTSTRAP_REFRESH_INTERVAL_MS = 30000

/**
 * 第五轮批次 2-b：**冗余父边的最小连接龄**（ms）。
 *
 * 太新的连接可能是瞬时抖动（刚接上就断），拿它当热备没有意义。
 */
const SECONDARY_MIN_AGE_MS = 3000

/**
 * 第五轮批次 2-c：**主播候选边的淘汰口径**。
 *
 * ⚠️ 候选边**不能**按时间 TTL 删：「活边 ⊆ 候选边」是防环判定的 soundness 前提，
 * 删掉一条还活着的边 = 祖先集合变小 = 漏判成环。
 *
 * 安全的删边判据是「**这条边的所有版本都被撤回过**」：
 *   - 撤回由**提议方自己**发起（超时 / 互选让步），撤回时 `_proposalPending`
 *     被清空 -> 提议方**绝不可能**再落定这个版本（迟到的 ACCEPT 会被丢弃，
 *     见 `_handleProposalResult` 的 `p && p.version === version` 判定）；
 *   - 所以「所有版本都撤回」= 这条边**证明**不是活边 -> 可以删。
 *
 * 撤回记录本身按 TTL 清理（过期后最坏是「一条死边被重新加回来」= 膨胀，
 * **不影响** soundness）。
 */
const ROOT_WITHDRAW_TTL_MS = 300000

/** 帧头长度：type(1) + flags(1) + seq(8) + len(4) */
const FRAME_HEADER = 14

/** FRAME_REPLACE 的 flags */
const REPLACE_FLAG_HAS_INIT = 0x01 // 替换者已经有 init（有内容可给）
const REPLACE_FLAG_EXT = 0x02 // 替换者支持扩展载荷（children 计数可信）

/** 替换帧载荷的固定部分长度：flags(1) + peerId(8) + publicKey(32) + candCount(1) */
const REPLACE_PAYLOAD_LEN = 42
/** 替换帧最多捎带几个回位目标（候选 publicKey） */
const REPLACE_CAND_MAX = 4

/** FRAME_MEDIA 的 flags */
const FLAG_FILL = 0x01 // 补发包：进缓存、往下游转发，但不推进本节点的连续性
const FLAG_BOOTSTRAP = 0x02 // init 段 + 关键帧尾巴（迟到加入 / 缺口补不回来时的兜底）

/** 每个房间最多保持的 peer 连接数 */
const MAX_PEERS = 7
/**
 * 宽限槽位：满员（= MAX_PEERS）之后再多接 1 条。
 *
 * 这一条不是「白给的连接」：它在**待定连接窗口**里待着，
 * 等对端的状态到了再裁决要不要为了它踢掉一个「无 children 的叶子」。
 * 这样「让缺数据的新 peer 挤掉一个老 peer」才是**有依据**的替换，
 * 而不是「来一个就抖掉一个既有连接」。
 */
const MAX_PEERS_GRACE = 1
/** 硬上限：超过这个数就必须腾位（替换或拒接），不能只靠宽限槽位兜着 */
const HARD_PEER_LIMIT = MAX_PEERS + MAX_PEERS_GRACE
/**
 * 待定连接窗口（ms）：接入后多久必须收到对端的状态。
 *
 * 窗口内不裁决「踢谁」——对端有没有 init、它有没有下游，都还没告诉我们，
 * 这时候踢人就是瞎踢。窗口到期还没状态 -> 判定「握手没完成」，回收连接。
 */
const PENDING_ATTACH_WINDOW_MS = 2000
/**
 * 替换冷却（ms）：本节点两次主动替换之间的最小间隔。
 *
 * 冷却期内再来新 peer：**不踢人**，只给它一份 peer 列表，让它自己去别处。
 * 这是替换策略的限流阀——没有它，一次替换会连锁放大成整房间的踢人风暴。
 */
const REPLACE_COOLDOWN_MS = 30000
/**
 * 被替换方的自我冷却（ms）：这段时间内**不主动挤别人**。
 *
 * 被踢的人如果马上回来挤别人，就等于把「一次替换」变成「连锁替换」，
 * 覆盖总量不增、churn 反而更严重。
 */
const REPLACED_COOLDOWN_MS = 30000
/** 回位目标最多拨几次 */
const REPLACEMENT_MAX_ATTEMPTS = 3
/** 媒体关系（上游 + 下游）少于这个数就继续在 DHT 里找 peer */
const MIN_MEDIA_RELATIONS = 4
/** 补发缓存：最多保留多少个包 */
const CACHE_MAX_PACKETS = 200
/** 补发缓存：最多保留多久 */
const CACHE_MAX_AGE_MS = 5000
/** 缺包请求的合并等待时间（避免抖动时发一堆 REQ） */
const REQ_DEBOUNCE_MS = 300
/** 缺口多久补不上就放弃并向主播要 bootstrap */
const GAP_TIMEOUT_MS = 4000
/** 保活间隔：每条连接多久互发一次 PING */
const KEEPALIVE_INTERVAL_MS = 3000
/** 保活超时：回应过保活的对端，超过这么久没动静就断开回收 */
const PEER_TIMEOUT_MS = 15000
/** 保活载荷长度：nonce(8) | peerId(8) | parentId(8) | hop(2) | role(1) | seqKind(1) | flags(1) | children(1) */
const KEEPALIVE_PAYLOAD_LEN = 30

/** 单个候选条目长度：publicKey(32) | appPeerId(8) | hop(2) | role(1) | relation(1) */
const CANDIDATE_ENTRY_LEN = 44
/**
 * 步骤 3：候选条目 +1 字节「剩余槽位」= 45 字节。
 *
 * 格式：publicKey(32) | appPeerId(8) | hop(2) | role(1) | relation(1) | freeSlots(1)
 * freeSlots = 该节点当前还能接几个 peer（自报，可能过期，只作优先顺序用）。
 */
const CANDIDATE_ENTRY_LEN_EXT = 45
/**
 * FRAME_CANDIDATES 的**帧头** flags bit0 = 本帧的候选条目是扩展格式（45 字节）。
 *
 * 为什么放在帧头而不是条目里：条目本身没有「版本位」的位置，
 * 靠帧头一位区分 44 / 45 字节两种条目长度，对端才能严格校验整帧长度
 * （旧 peer 收到 45 字节条目会因为「长度不等于 1 + count*44」而整帧丢弃 ——
 *  这正是我们要避免的静默失效，所以这里必须有明确的版本位）。
 */
const FRAME_FLAG_CAND_CAPACITY = 0x01
/**
 * STATE 载荷 flags bit2 = 我支持容量通告（我会在 STATE 里自报剩余槽位）。
 * bit0 = 已有 init；bit1 = 支持 children 扩展；bit2 = 支持 freeSlots 扩展。
 */
const STATE_FLAG_CAPACITY = 0x04
/**
 * STATE 载荷 flags bit3 = 我支持「祖先集合」扩展（载荷尾部带 ancestorBloom）。
 *
 * 步骤 4 引入：hop 是**对端自报的估计值**，会过期，所以「父边严格递减」只是软不变量。
 * 祖先集合给出一条**结构性**判据：候选上游的祖先集合里如果已经包含我，
 * 选它当上游就会闭合成环 -> 直接拒绝。
 */
const STATE_FLAG_ANCESTORS = 0x08
/**
 * STATE 载荷 flags bit4 = 我支持「**精确**祖先集合」扩展（载荷尾部带 ancestorSet）。
 *
 * 步骤 5（协议级防环）：Bloom 只能「不漏报」但**会误报**，而且它管不了
 * 「集合本身是陈旧的」。所以本轮把祖先集合从**概率型**升级为**精确型**：
 * 直接把祖先的 peerId（每项 8 字节，完整 id）列出来 —— **不做指纹截断**，
 * 因此判定是**确定性的**（无误报、无漏报，唯一例外是集合被截断）。
 *
 * 精确集合的代价：载荷随深度增长（每层 +8 字节）。
 * 上限 ANCESTOR_SET_MAX = 16 → 最多 +128 字节；超限时**标记为截断**，
 * 截断的集合**不用于判定**（会漏报），退回 Bloom 兜底。
 */
const STATE_FLAG_ANCESTOR_SET = 0x10

/**
 * STATE / 保活载荷 flags bit6 = 0x40：**我支持弹幕帧**（能收、能呈现、能转发）。
 *
 * 为什么要有这个位：弹幕帧 0x0b 是**新增**的帧类型，老版本（0.3.7）收到它会
 * 静默丢弃（`_handleFrame` 是一条没有 else 的 if 链）—— 既不显示也不转发。
 * 于是混版本房间里，一条弹幕只要路过一个老节点就断了。
 *
 * 这个位让新节点**只对声明支持弹幕的对端发弹幕帧**：
 * 老节点永远不发这个位 -> 新节点不往它身上发 -> 不浪费带宽，
 * 也不会出现「发了没人收」的假象。
 *
 * 位号是 0x40（bit6）：0x01~0x20 已经被 init/children/capacity/
 * ancestors/ancestorSet/proposal 占掉了。
 */
const STATE_FLAG_CHAT = 0x40
/**
 * 祖先集合 Bloom 过滤器的字节数（256 bit / 32 字节）。
 *
 * 为什么是 256 bit 而不是更小：祖先集合是**沿链做并集**，
 * 链深 d 时最多置位 2(d+1) 个 bit，并集之后误报率约 (置位数/256)^2。
 * 128 bit 在 d≈30 时误报率会升到 20% 以上（会误伤合法换上游）；
 * 256 bit 在 d≈30 时约 5.5%、d≈15 时约 1.6%，代价只是每帧多 16 字节。
 */
const ANCESTOR_BLOOM_BYTES = 32
/**
 * 祖先集合在 STATE 载荷里的起始偏移。
 * 载荷前面是：peerId(8) + parentId(8) + role(1) + hop(2) + flags(1) + children(1) + freeSlots(1) = 22，
 * 22..23 留 2 字节保留位（避免和 freeSlots 的「有/无」两种载荷长度抢位置），
 * 之后是祖先集合。
 */
const ANCESTOR_BLOOM_OFFSET = 24
/** 带祖先集合的 STATE 载荷长度 */
const STATE_PAYLOAD_LEN_ANC = ANCESTOR_BLOOM_OFFSET + ANCESTOR_BLOOM_BYTES
/**
 * 精确祖先集合：条目上限（16 项 × 8 字节 = 128 字节载荷）。
 *
 * 深度超过 16 时集合会被截断；**截断的集合不用于防环判定**（会漏报），
 * 那时退回 Bloom（Bloom 覆盖全部祖先，只是会误报）。
 */
const ANCESTOR_SET_MAX = 16
/** 精确祖先集合条目长度：完整 peerId（8 字节） */
const ANCESTOR_SET_ENTRY_LEN = 8
/** 精确祖先集合在 STATE 载荷里的起始偏移（紧跟 Bloom 之后） */
const ANCESTOR_SET_OFFSET = STATE_PAYLOAD_LEN_ANC
/** STATE 载荷长度：基础 19 + 步骤 2 的 flags/children(2) = 21；步骤 3 再 + freeSlots(1) = 22 */
const STATE_PAYLOAD_LEN = 21
const STATE_PAYLOAD_LEN_EXT = 22
/** 一帧最多带几个候选（一条连接的媒体关系上限就是 MAX_PEERS，实际用不满） */
const CANDIDATES_PER_FRAME = 8
/** 候选池最多留几个（超了淘汰最老的） */
const CANDIDATE_POOL_MAX = 16
/** 候选有效期：超过这么久还没连上就作废（避免拿着过期名单乱拨） */
const CANDIDATE_TTL_MS = 30000
/** 同一个候选最多拨几次 */
const CANDIDATE_MAX_ATTEMPTS = 2
/** 一次拨号多久没连上就算失败（连接建立前 hyperswarm 不给事件，只能靠超时） */
const CANDIDATE_DIAL_TIMEOUT_MS = 8000
/** 候选关系：1 = 对方是我的上游，2 = 对方是我的下游 */
const CAND_REL_UPSTREAM = 1
const CAND_REL_DOWNSTREAM = 2

/**
 * 容器魔数现在由 src/main/container-framer.js 统一处理
 * （WebM 的 EBML 头 / MP4 的 ftyp，按魔数自动判别），
 * 这里不再写死 WebM 的常量。
 */
/**
 * 主动要 init 的退避表（ms）。
 *
 * 第一次要得快（300 ms 内），之后越来越慢，最后稳定在 15 s 一次：
 * 一次尝试只发一个 REQ 帧给**一个**对端，所以最坏情况也只是 1 帧 / 15 s。
 */
const INIT_REQUEST_BACKOFF_MS = [300, 500, 1000, 2000, 4000, 8000, 15000]

/**
 * 「到主播的跳数」未知。
 *
 * hop = 本节点到唯一数据源（主播）的距离：主播是 0，选定上游后是「上游 hop + 1」。
 * 还没进树（没连上任何已知 hop 的节点、也没连上主播）时是 HOP_UNKNOWN。
 * 沿上游方向 hop 严格递减，所以**结构上不可能成环**，树根必然是主播。
 */
const HOP_UNKNOWN = 0xffff

/** 编码一帧 */
function encodeFrame(type, flags, seq, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || [])
  const frame = Buffer.allocUnsafe(FRAME_HEADER + body.byteLength)
  frame[0] = type
  frame[1] = flags & 0xff
  frame.writeBigUInt64BE(BigInt(seq), 2)
  frame.writeUInt32BE(body.byteLength, 10)
  body.copy(frame, FRAME_HEADER)
  return frame
}

/**
 * 帧解析器：把一条字节流切成完整帧。
 * push() 返回**本次新增**的帧（不是历史累积）。
 */
class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0)
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return []
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
    const out = []
    for (;;) {
      if (this.buf.length < FRAME_HEADER) break
      const type = this.buf[0]
      const flags = this.buf[1]
      const seq = this.buf.readBigUInt64BE(2)
      const len = this.buf.readUInt32BE(10)
      if (this.buf.length < FRAME_HEADER + len) break
      out.push({ type, flags, seq, payload: this.buf.subarray(FRAME_HEADER, FRAME_HEADER + len) })
      this.buf = this.buf.subarray(FRAME_HEADER + len)
    }
    return out
  }
}

/** 房间码 -> { name, secret } */
function splitRoomCode(code) {
  const s = String(code == null ? '' : code)
  const idx = s.indexOf('#')
  if (idx >= 0) {
    return { name: s.slice(0, idx), secret: s.slice(idx + 1) }
  }
  return { name: s, secret: process.env.HECATE_ROOM_SECRET || '' }
}

/** 房间码 -> topic（32 字节） */
function topicForRoom(code, secret) {
  const { name } = splitRoomCode(code)
  const s = String(secret === undefined ? splitRoomCode(code).secret : secret || '')
  if (!s) return crypto.createHash('sha256').update(String(name)).digest()
  return crypto.createHash('sha256').update(s + '\u0000' + String(name)).digest()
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

/**
 * 取出 hyperdht 内置的**公网**引导节点。
 *
 * hyperdht 的 BOOTSTRAP_NODES 格式是 `ip@hostname:port`
 * （例：`88.99.3.86@node1.hyperdht.org:49737`），
 * dht-rpc 的 parseNode 只按 ':' 切，所以 host 里会带着 `@hostname`，
 * 这里统一拆干净：host = IP 部分，hostname = 域名部分。
 *
 * 注意：`hyperdht/lib/constants` 是包内部路径（hyperdht 没有 exports 字段，
 * 且 files 里含 `lib/**.js`，所以能被打包进 asar），但仍然加 try/catch 兜底。
 *
 * @returns {Array<{host:string, hostname:string, port:number}>}
 */
function publicBootstrapNodes() {
  let list
  try {
    const { BOOTSTRAP_NODES } = require('hyperdht/lib/constants')
    list = Array.isArray(BOOTSTRAP_NODES) ? BOOTSTRAP_NODES : []
  } catch {
    return []
  }
  return list.map((raw) => {
    const s = String(raw)
    const at = s.indexOf('@')
    const colon = s.lastIndexOf(':')
    const host = at >= 0 ? s.slice(0, at) : s.slice(0, colon)
    const hostname = at >= 0 ? s.slice(at + 1, colon) : ''
    const port = Number.parseInt(s.slice(colon + 1), 10)
    return { host, hostname, port }
  })
}

/** 连接建立顺序计数器：序号相同的时候用它决定「谁更像上游」 */
let connOrder = 0

// ── 祖先集合 Bloom 过滤器（步骤 4 的防环机制核心）─────────────────────
/**
 * 用 256 位 Bloom 过滤器表示「我这个节点的祖先集合」。
 *
 * 为什么需要它：hop 是**对端自报的估计值**，广播延迟会让它过期，
 * 所以「父边严格递减」只能算软不变量。祖先集合给出一条**结构性**判据：
 * 「候选上游的祖先集合里已经包含我 -> 选它当上游就会闭合成环 -> 拒绝」。
 *
 * Bloom 过滤器的性质：只会**误报**（把不在集合里的 id 说成在），不会**漏报**。
 * 所以用它做守卫是**保守安全**的：宁可少换一次上游，也不成环。
 * 代价是可能拒绝一次本来安全的换上游 —— 用 `ancestorGuardBlocked` 单独记账，
 * 不混进「成环次数」里。
 *
 * 注意区分两层：
 *  - Bloom **过滤器**本身不漏报（真正的成员一定测得到）；
 *  - 但「祖先集合」这个**数据**可能因为上游上报滞后而偏小（见
 *    `_refreshAncestorBloom` 的说明）—— 那是协议级的陈旧视图问题，
 *    不是 Bloom 的性质能解决的。所以结论只能写成「显著降低成环概率 +
 *    可观测计数 + 转发兜底」，不能写成「绝不成环」。
 *
 * 误报率：256 bit、2 个哈希位，祖先链 ~15 层 -> 约 1.6%；~30 层 -> 约 5.5%。
 * 选 256 bit 而不是 128 bit，是因为深链饱和后 128 bit 的误报率会升到 20% 以上，
 * 那会误伤大量**合法**的换上游请求（等价于把守卫变成随机拒绝）。
 */
function _bloomHash(id) {
  // FNV-1a 32 bit
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i++) {
    h ^= id[i]
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/**
 * 一个 id 在 Bloom 里占的两个 bit 下标（0..255）。
 *
 * 两个哈希位：h1 = FNV-1a，h2 = 对 h1 做一次雪崩混合。
 * 混合是必要的 —— 直接取 h1 的两个不同高位/低位会因 FNV 的低位偏弱而相关，
 * 相关的两个哈希位会让误报率明显高于理论值。
 */
function _bloomBits(id) {
  const h1 = _bloomHash(id)
  const h2 = Math.imul(h1 ^ (h1 >>> 16), 0x45d9f3b) >>> 0
  const h3 = Math.imul(h2 ^ (h2 >>> 16), 0x45d9f3b) >>> 0
  return [h1 & 255, h3 & 255]
}

/** 把 id 加进过滤器 */
function _bloomAdd(bloom, id) {
  for (const b of _bloomBits(id)) bloom[b >> 3] |= 1 << (b & 7)
}

/** 过滤器里「可能」含有 id 吗（可能为真 = 保守拒绝） */
function _bloomTest(bloom, id) {
  if (!bloom || bloom.length < ANCESTOR_BLOOM_BYTES) return false
  for (const b of _bloomBits(id)) {
    if ((bloom[b >> 3] & (1 << (b & 7))) === 0) return false
  }
  return true
}

/**
 * 祖先集合条目键：直接用**完整 peerId**（8 字节）。
 *
 * 为什么不用更短的指纹：指纹会带来**误报**（把不相干的 peer 认成祖先），
 * 而本轮的硬要求是「必须保证不成环」——判定必须**确定性**。
 * peerId 是 8 字节随机数，150 peer 规模下两项撞上的概率约
 * 150²/2 / 2^64 ≈ 6e-16，可以当作「不撞」。
 *
 * 真正的风险不是「撞名」，而是「集合被截断导致漏报」，
 * 那由 `ancestorSetTruncated` 单独标记，截断集合不参与判定。
 */
function _ancestorKey(id) {
  return Buffer.from(id.subarray(0, ANCESTOR_SET_ENTRY_LEN))
}

/** 指纹数组里是否含有某个指纹 */
function _fpHas(set, fp) {
  if (!set || !fp) return false
  const key = fp.toString('hex')
  for (const e of set) if (e.toString('hex') === key) return true
  return false
}

class P2PRoom extends EventEmitter {
  /**
   * @param {string} roomId 房间码（`名称#密钥` 或纯名称）
   * @param {object} [opts]
   * @param {Array<{host:string,port:number}>} [opts.bootstrap] DHT 引导节点
   * @param {number} [opts.dhtPort] 本节点 DHT 的 UDP 端口（局域网内必须与其它节点错开）
   * @param {boolean} [opts.firewalled] 默认 false：局域网内节点直连可达
   * @param {boolean} [opts.ephemeral] 默认 false：持久节点地址稳定
   * @param {string} [opts.host] 绑定的网卡地址
   * @param {import('hyperdht')} [opts.dht] 复用外部已建好的 DHT 实例
   * @param {() => {bytes:Buffer|null, watermark:number}} [opts.getBootstrap]
   *        主播侧提供「init 段 + 关键帧尾巴」的回调（中继没有这个能力，会把请求往上游转）
   * @param {number} [opts.keepaliveIntervalMs] 保活间隔（默认 3000）
   * @param {number} [opts.peerTimeoutMs] 保活超时（默认 15000）
   * @param {object} [opts.logger] 日志器（诊断插桩用）
   * @param {boolean} [opts.diag] 是否开启诊断插桩（默认看 HECATE_P2P_DIAG）
   */
  constructor(roomId, opts = {}) {
    super()
    this.roomId = String(roomId)
    const { name, secret } = splitRoomCode(this.roomId)
    this.roomName = name
    this.secret = opts.secret !== undefined ? opts.secret : secret
    this.topic = topicForRoom(this.roomId, this.secret)
    this.bootstrap =
      opts.bootstrap || parseBootstrap(process.env.HECATE_DHT_BOOTSTRAP || '')
    this.role = opts.role === 'pub' ? 'pub' : 'peer'
    /**
     * 我是否支持弹幕帧（能力位）。
     *
     * 默认开。`opts.chatCapable: false` 或环境变量 `HECATE_CHAT_CAP=0`
     * 可以关掉：关掉之后本节点**不宣告**弹幕能力（老版本口径），
     * 并且**丢弃**收到的 0x0b 帧 —— 用来在测试里精确模拟 0.3.7 老节点。
     */
    this.chatCapable =
      opts.chatCapable === undefined
        ? process.env.HECATE_CHAT_CAP !== '0'
        : !!opts.chatCapable
    this.dhtPort = opts.dhtPort || 0
    this.firewalled = opts.firewalled === undefined ? false : !!opts.firewalled
    this.ephemeral = opts.ephemeral === undefined ? false : !!opts.ephemeral
    this.host = opts.host || ''
    this.getBootstrap = opts.getBootstrap || null
    this.keepaliveIntervalMs = opts.keepaliveIntervalMs || KEEPALIVE_INTERVAL_MS
    this.peerTimeoutMs = opts.peerTimeoutMs || PEER_TIMEOUT_MS
    /**
     * 补发缓存保留时长（每个 peer 一份）。
     * 默认 CACHE_MAX_AGE_MS；测试台可用 opts.cacheMaxAgeMs 覆盖，
     * 用来做「缓存留多久」这一维的对照实验（生产路径不传即保持默认）。
     */
    this.cacheMaxAgeMs = opts.cacheMaxAgeMs || CACHE_MAX_AGE_MS
    /**
     * 替换策略开关（步骤 2）。
     *
     * 默认开启；对照组用 opts.replaceEnabled=false（或环境变量 P2P_REPLACE=0）
     * 关掉——**同一份代码**跑出「替换前」的行为，这样对照实验不用换源码，
     * 也就不会出现「对照组其实是另一个版本」的混淆变量。
     */
    this.replaceEnabled =
      opts.replaceEnabled !== undefined ? !!opts.replaceEnabled : process.env.P2P_REPLACE !== '0'
    /**
     * 候选容量信号开关（步骤 3）。
     *
     * 默认开启；对照组用 opts.capacitySignal=false（或环境变量 P2P_CAPACITY=0）关掉。
     * 关掉时：STATE 载荷仍是 21 字节、候选条目仍是 44 字节、帧头 flags=0 ——
     * 也就是与步骤 2 之前**逐字节一致**，对照组不需要换源码。
     */
    this.capacitySignal =
      opts.capacitySignal !== undefined ? !!opts.capacitySignal : process.env.P2P_CAPACITY !== '0'
    /**
     * 步骤 4（门控改造）：把三个「门控参数」从常量变成**运行时可调**。
     *
     * 为什么要可调：上一轮把门控参数写死成常量之后，对照实验只能靠
     * 「换一份源码」来做 —— 那会引入「对照组其实是另一个版本」这个混淆变量。
     * 改成运行时开关后，对照组和实验组跑的是**逐字节相同**的代码。
     *
     * 三个旋钮：
     *  - pendingAttachWindowMs：待定连接窗口（ms）。**<= 0 = 关掉窗口**（不再因
     *    「握手没完成」回收连接）；> 0 = 窗口长度。
     *  - replaceCooldownMs：本节点两次主动替换之间的最小间隔（ms），0 = 不限流。
     *  - replacedCooldownMs：被替换后的自我冷却（ms），0 = 不冷却。
     *
     * 注意：这里用 `!== undefined` 而不是 `||`——`opts.x || DEFAULT` 会把 0
     * （=「关掉这个门控」）当成「没传」，静默地退回默认值。
     */
    this.pendingAttachWindowMs =
      opts.pendingAttachWindowMs !== undefined
        ? Number(opts.pendingAttachWindowMs)
        : process.env.P2P_PENDING_WINDOW_MS !== undefined
          ? Number(process.env.P2P_PENDING_WINDOW_MS)
          : PENDING_ATTACH_WINDOW_MS
    this.replaceCooldownMs =
      opts.replaceCooldownMs !== undefined
        ? Number(opts.replaceCooldownMs)
        : process.env.P2P_REPLACE_COOLDOWN_MS !== undefined
          ? Number(process.env.P2P_REPLACE_COOLDOWN_MS)
          : REPLACE_COOLDOWN_MS
    this.replacedCooldownMs =
      opts.replacedCooldownMs !== undefined
        ? Number(opts.replacedCooldownMs)
        : process.env.P2P_REPLACED_COOLDOWN_MS !== undefined
          ? Number(process.env.P2P_REPLACED_COOLDOWN_MS)
          : REPLACED_COOLDOWN_MS
    /**
     * 步骤 4：没有「无 children 的叶子」可踢时，允许踢**次优目标**。
     *
     * 严格模式（默认）：只踢叶子。找不到就拒接（上一轮实测 noVictim 6239 次）。
     * 放宽模式：先找叶子；实在没有才踢「非上游 / 非我的直连下游 / 非待定」的
     * 连接 —— 代价是可能剪断别人的下游路径，所以要单独记账。
     */
    this.replaceRelaxVictim =
      opts.replaceRelaxVictim !== undefined
        ? !!opts.replaceRelaxVictim
        : process.env.P2P_RELAX_VICTIM === '1'
    /**
     * 步骤 4：hop 约束 / 上游选举的模式（四档，便于**归因**哪个子机制有害）。
     *
     *  - strict（默认）：与上一轮**完全一致**的行为，作为对照组。
     *    拨号余量 `c.hop + 1 < myHop`；换上游只接受「不比我更远」。
     *  - dial：只放宽**拨号余量**为 `c.hop < myHop`（放行「恰好比我近一跳」的候选）。
     *  - equal：只允许**同跳换上游**（`newHop === this.hop`），拨号余量不变。
     *  - relaxed：两者都开。
     *
     * 注意（步骤 4 实测修正）：hop 是**对端自报的估计值**，会随广播延迟而
     * 不一致，所以「父边严格递减」是**软不变量**而不是可证明的硬保证 ——
     * 150 peer 实测里 relaxed 组出现过一个 4 节点父边环。
     * 因此四种模式都要看 `hopEdgeDesync`（破边次数）这个数字。
     */
    const hopModeRaw = String(
      opts.hopMode || process.env.P2P_HOP_MODE || 'strict'
    ).toLowerCase()
    this.hopMode =
      hopModeRaw === 'dial' || hopModeRaw === 'equal' || hopModeRaw === 'relaxed'
        ? hopModeRaw
        : 'strict'
    /** 是否放宽「拨号 hop 余量」（strict 时留两跳余量，放宽时只留一跳） */
    this.hopDialRelaxed = this.hopMode === 'dial' || this.hopMode === 'relaxed'
    /** 是否允许「同跳换上游」（hop 不变、父边仍严格递减） */
    this.hopEqualAllowed = this.hopMode === 'equal' || this.hopMode === 'relaxed'
    /** 最近一次主动替换的时刻（替换冷却用） */
    this.lastReplaceAt = 0
    /** 被替换的时刻（自我冷却用） */
    this.replacedAt = 0
    /** 自我冷却到期时刻：在此之前不主动挤别人 */
    this.replacedCooldownUntil = 0
    /**
     * 回位队列：被替换之后要回去的地方。
     * 条目：{ pk, at, attempts, dialing, dialAt }
     */
    this.replacementQueue = []
    this.swarm = null
    this.dht = opts.dht || null
    this.ownsDht = !opts.dht
    this.conns = new Set()
    this.peers = new Map() // conn -> { id, seq, parentId, role, at, parser }
    this.peerId = crypto.randomBytes(8)
    /**
     * 弹幕路由器（观众端聊天）。
     *
     * 独立成文件的原因见 p2p-chat.js 头注：弹幕有自己的一套载荷格式、
     * 限流桶和三套去重表，和媒体的序号体系（selfSeq / recvHigh / 补发缓存）
     * **完全隔离** —— 弹幕丢一条不影响直播画面。
     */
    this._chat = new ChatRouter({
      peerId: () => this.peerId,
      parent: () => this.parent,
      children: () => this._chatChildren(),
      write: (conn, payload) => this._writeChatFrame(conn, payload),
      supports: (conn) => this._chatSupported(conn),
      deliver: (msg) => this.emit('chat', msg),
    })
    /**
     * 步骤 4：祖先集合守卫（防环）。
     *
     * 默认开启。关掉它（`P2P_ANCESTOR_GUARD=0`）可以复现「没有结构性防环、
     * 只靠 hop 软不变量」的行为 —— 用来做**负对照**，证明这个守卫确实是
     * 150 peer 实测那个 4 节点父边环的止血点。
     */
    this.ancestorGuard =
      opts.ancestorGuard !== undefined
        ? !!opts.ancestorGuard
        : process.env.P2P_ANCESTOR_GUARD !== '0'
    /** 我的祖先集合（256 位 Bloom）：我自己 + 我整条上游链上的 peerId */
    this.ancestorBloom = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    _bloomAdd(this.ancestorBloom, this.peerId)
    /**
     * 步骤 5（协议级防环）：**精确**祖先集合（Array<Buffer>，每项是 peerId 前 4 字节）。
     *
     * 与 Bloom 的关系：
     *  - Bloom：概率型，**不漏报**但会误报（误伤合法换上游）；
     *  - 精确集合：**不误报**，但载荷随深度增长，且超上限会被截断（截断=漏报）。
     *
     * 判定优先级：对端**支持且未截断**时用精确集合，否则退回 Bloom。
     */
    /**
     * 步骤 5：是否启用精确祖先集合（默认开）。
     * 关掉（`P2P_ANCESTOR_EXACT=0`）= 退回上一轮的 Bloom 守卫，用于做对照。
     */
    this.ancestorExact =
      opts.ancestorExact !== undefined ? !!opts.ancestorExact : process.env.P2P_ANCESTOR_EXACT !== '0'
    /** 我的精确祖先集合：我自己 + 整条上游链（每项 4 字节指纹） */
    this.ancestorSet = this.ancestorExact ? [ _ancestorKey(this.peerId) ] : null
    /** 精确集合是否因超上限被截断（截断的集合不参与判定） */
    this.ancestorSetTruncated = false
    /**
     * 第四轮 P1b：父边**两阶段提交**（PROPOSE / ACCEPT）。
     *
     * 背景：第三轮已经把「事后收敛」做齐（祖先集合守卫 + 确定性拆环 + 互选兜底），
     * 但 T8.1 证明**真实 STATE 路径上互选竞态确实会出现** ——
     * 也就是说「事前拦截 + 事后收敛」**不等价于「保证不成环」**。
     * P1b 把父边从「选完立刻生效」改成「**双方同意才生效**」：
     *   - 我想选 X 当上游 -> 先发 PROPOSE，X 明确 ACCEPT 之后我才算有上游；
     *   - 在此期间 `this.parent` 是空的、STATE 里的 parentId 也是空的，
     *     所以**环根本建不起来**（第三轮那种「双方同时提交」的窗口被消掉）；
     *   - 互选时按 peerId 大小**一方让步**（不是双方都被拆掉），
     *     所以覆盖率代价只有「让出的那一方」一侧。
     *
     * 默认**关闭**；`P2P_PROPOSAL_MODE=1` 或 `opts.proposalMode=true` 打开。
     *
     * 为什么库默认关（而不是像祖先集合那样默认开）：
     *  - 祖先集合升级只是「判定更准」，语义不变，默认开是安全的；
     *  - 两阶段提交**改变了父边生效的语义**（多一次握手、多一个稳定窗口、
     *    引入 hop 边短暂破边），而且**硬保证仍未达成**（≥3 节点并发提交窗口实测存在，
     *    见 `scripts/p2p-proposal-residual-test.js`）；
     *  - 所以库默认保持第三轮行为，产品侧不受影响；
     *    实验脚本（`scripts/p2p-mesh-scale-test.js --proposal-mode on|off`）**显式**传参，
     *    实验组与对照组仍然同一份源码。
     */
    this.proposalMode =
      opts.proposalMode !== undefined ? !!opts.proposalMode : process.env.P2P_PROPOSAL_MODE === '1'
    /**
     * 第四轮 P1c：**主播协同提交**（把父边落定的裁决权交给主播这一个点）。
     *
     * 为什么需要它（实测依据，见 `scripts/p2p-proposal-residual-test.js`）：
     * 纯本地的两阶段提交（CI-1…CI-6）关掉了「两节点互选」窗口，
     * 但「**≥3 节点并发提交**」仍然会真的提交出成环父边（40 轮里 39 轮）——
     * 因为三方各自在**同一时刻**用**各自那一刻的链视图**拍板，
     * 每一步的局部判定都是「正确」的，冲突只在三方都落定之后才显现。
     * 要消掉它，必须有一个**全局串行点**：所有父边都在同一个点裁决。
     *
     * 机制（collect 向上 / decide 在主播 / decision 向下）：
     *   A 想选 P 当上游
     *     1) A → P：PROPOSE（payload 里的 targetId = P）
     *     2) P 本地快筛：若 A ∈ P 的祖先链 → 立即拒绝（确定成环）；
     *        否则 P 沿自己的上游把同一条要约用 **FRAME_PROPOSE_ROUTED** 向上转发
     *        （沿途记下回程路径）；每个中转节点都是「原样转上」，
     *        targetId 始终是 P —— 所以**多跳**也能到主播。
     *     3) 主播（唯一裁决点）：维护**候选边集合**
     *        candidates[childId] = Set<parentId>；裁决时从候选图算 P 的祖先**并集**：
     *          - 祖先并集里有 A -> 拒绝（会成环）；
     *          - 否则批准，并把 (A→P) 加进候选集合
     *     4) 决定沿原路**向下**回传；A 收到批准 -> 落定父边
     *
     * 为什么这能给出**真保证**（不变量 INV-ROOT，v2 口径）：
     *   「活边 ⊆ 候选边」：每条活边都先被主播批准过；
     *   「候选图无环」：归纳 —— 插入 (A→P) 的条件是「A ∉ P 的祖先并集」
     *     （= 候选图里不存在 P⇝A 的路），这正是插入后不成环的充要条件；
     *     主播单线程串行裁决，不存在「检查与写入之间状态变化」的窗口；
     *   「活图是候选图的子图」-> 活图必然无环。
     *   前提（必须写进结论）：
     *     (1) root 模式从**建网起**就开着 —— 中途开启时旧边不在候选集里，
     *         「活边 ⊆ 候选边」不成立；
     *     (2) root 模式下**所有**父边都来自主播批准（未批准的直连路径被禁用）；
     *     (3) 候选边只增不删 -> 祖先并集只会变大 -> 保守（宁可多拒，不能漏判），
     *         代价是 liveness（详见报告的「候选集膨胀」一节）。
     *
     * 默认关闭；`opts.proposalRoot=true` / `P2P_PROPOSAL_ROOT=1` 打开。
     * 需要 `proposalMode` 同时为真（两阶段提交是 P1c 的载体，root 打开时强制打开）。
     */
    this.proposalRoot =
      opts.proposalRoot !== undefined ? !!opts.proposalRoot : process.env.P2P_PROPOSAL_ROOT === '1'
    /**
     * P1c 的**前提**：root 模式必须建立在两阶段提交之上。
     *
     * root 模式只提供「裁决点」；父边仍然要走 PROPOSE/ACCEPT 才落定。
     * 如果 root 打开而两阶段提交关闭，就会出现「没经主播批准就成边」的旁路，
     * 那么「活边 ⊆ 已批准候选边」这个前提失效，真保证不成立 ——
     * 所以这里**强制**打开两阶段提交（并记账），而不是让两条路径混用。
     */
    this.proposalRootForcedMode = this.proposalRoot && !this.proposalMode
    if (this.proposalRootForcedMode) this.proposalMode = true
    /**
     * 第四轮 P4：**多父边 / 冗余上游**（primary + standby 两条父边）。
     *
     * 语义（这一轮实现的是「**热备冗余父边**」，不是「双父并行转发」）：
     *   - `this.parent` 是**主干父边**：负责转发、决定 hop、写在 STATE 的 parentId 里；
     *   - `this.secondaryParent` 是**冗余父边**：同样要走 P1b/P1c 的批准流程
     *     （root 模式必须主播批准；非 root 模式走本地两阶段提交），
     *     但**不参与转发**（对端不把我当下游，我也不用它取媒体）；
     *   - 主干父边断链时，**本地零等待**把冗余父边提升为主干：
     *     不重新选举、不重新要约 —— 这条边主播早就批准过，
     *     所以「活边 ⊆ 主播候选边」仍然成立。
     *
     * 为什么默认关闭：
     *   - 它**改变了拓扑语义**（不再是树，是 DAG）；
     *   - 「活边 ⊆ 主播候选边」这个前提要**重新核验**（冗余边也是活边）；
     *   - hop 单调不变量只对**主干边**成立（冗余边可能更远）。
     * 默认关 = 产品侧行为不变；实验脚本（`scripts/p2p-mesh-scale-test.js
     * --multi-parent on|off`）**显式**传参，实验组与对照组仍是同一份源码。
     */
    this.multiParent =
      opts.multiParent !== undefined ? !!opts.multiParent : process.env.P2P_MULTI_PARENT === '1'
    /** 冗余父边（热备）：连接（null = 当前没有冗余父边） */
    this.secondaryParent = null
    /** 冗余父边（热备）：对端 peerId */
    this.secondaryParentPeerId = null
    /**
     * 在途的**冗余**要约。
     *
     * 与主干要约（`_proposalPending`）**分开记账**，但版本号共用同一个
     * 单调计数器 `_proposalVersion` —— 这样「版本」全局唯一，
     * 回应回来时能唯一地配对到正确的槽位（见 `_handleProposalResult`）。
     */
    this._secondaryProposal = null
    this._secondaryProposalTimer = null
    /** 上次尝试建立冗余父边的时刻（限频用，避免每次 STATE 都重发要约） */
    this._secondaryLastAttemptAt = 0
    /**
     * 主干父边断链的时刻（ms；0 = 当前没有「待恢复」的断链）。
     * 用来量化「上游断链后的恢复延迟」——**对照与实验两组用同一套口径**，
     * 差别只在恢复是「重新选举」还是「本地提升冗余边」。
     */
    this._parentLostAt = 0
    /**
     * P4 诊断轨迹：**冗余父边**的关键事件（发出要约 / 落定 / 收到不匹配的回应）。
     *
     * 用途：跨进程核对「活边 ⊆ 主播候选边」时，如果发现某条冗余活边
     * 不在主播候选集里，需要能对齐「这条边是谁批准的（版本号）」与
     * 「这条边是谁落定的（版本号）」——只有版本号能对上，才说明是**同一个要约**。
     *
     * 纯诊断用：环形缓冲（有界），不影响协议与判定。
     */
    this._mpTrace = []
    /**
     * P1c 诊断轨迹：**主播裁决**记录（提议者 / 目标 / 版本 / 裁决结果）。
     * 与 `_mpTrace` 对齐用，语义同上。
     */
    this._rootTrace = []
    /**
     * P1c 的在途路由表：key = `proposerHex#version` -> { downConn, at }。
     * 中转节点把要约往上转时记下「这条要约是从哪条连接来的」，
     * 决定回程时按这条连接**向下**转发。
     */
    this._proposalRoutes = new Map()
    /**
     * 主播侧的**候选边集合**（INV-ROOT 的载体）。
     *
     * 结构：childId(hex) -> Set<parentId(hex)>。
     *
     * 为什么是「集合」而不是「单值」（v1 的教训）：
     *   单值映射（child -> parent）会在「父边变更 + 应答丢失」时分叉 ——
     *   映射说 child 在 P 下，实际 child 在 Q 下（或压根没有父边）；
     *   此时按映射回溯出的祖先链会**漏掉真实祖先** -> 可能误批准一条成环边。
     *   集合语义下，候选边集合是真实父子关系的**超集**：
     *   - 每条**活边**都先被主播批准过 -> 必然在集合里；
     *   - 集合里的边**只增不删**（撤回只记账，不删边 —— 删边会破坏 soundness，
     *     原因见 `_rootWithdraw` 的说明）-> 永远是超集；
     *   - 祖先链 = 沿集合里**所有**候选父边做并集可达（保守：宁可多拒，不能漏判）；
     *   - 批准条件 = 「提议者不在目标的祖先并集里」= 候选图里不存在 P⇝A 的路
     *     = 插入这条边不会让候选图成环。
     *   归纳：候选图按插入检查保无环 -> 活边（候选图的子图）必然无环。
     */
    this._rootApproved = new Map()
    /**
     * 主播侧的「版本 -> 目标」索引：childId(hex) -> Map<version, parentId(hex)>。
     *
     * 第五轮 2-c 修正：撤回**不再**直接删这条索引对应的边，
     * 而是把版本标记为「已撤回」；只有当这条边的**所有版本**都撤回过，
     * 才证明它不是活边，可以从 `_rootApproved` 里删掉（证明链见
     * `ROOT_WITHDRAW_TTL_MS` 上面的注释）。
     */
    this._rootApprovedVersions = new Map()
    /**
     * 第五轮 2-c：候选边的**版本计数**：childId(hex) -> Map<parentId(hex), {total, dead}>。
     *   - `total` = 这条边被批准过几个版本（每个版本都是一次「提议 -> 批准」）；
     *   - `dead`  = 其中有几个版本已经被**提议方撤回**。
     * 判据：`dead >= total` -> 这条边**证明**不是活边 -> 可删。
     */
    this._rootEdgeMeta = new Map()
    /**
     * 第五轮 2-c：已撤回的版本：childId(hex) -> Set<version>。
     * 用于「撤回先到、批准后到」时**拒绝**那条迟到的要约
     * （批准了就等于加了一条证明不了的边）。
     * 按 TTL 清理：过期后最坏是「一条死边被重新加回来」= 膨胀，**不影响** soundness。
     */
    this._rootWithdrawn = new Map()
    /** 提交前的「视图稳定窗口」（ms）：我的祖先链刚变过就先不拍板 */
    this.proposalSettleMs =
      opts.proposalSettleMs !== undefined
        ? Number(opts.proposalSettleMs)
        : process.env.P2P_PROPOSAL_SETTLE_MS
          ? Number(process.env.P2P_PROPOSAL_SETTLE_MS)
          : PROPOSE_SETTLE_MS
    /** 我发出的要约版本号（单调递增；u32 回绕时跳过 0） */
    this._proposalVersion = 0
    /**
     * 被拒后的**重试退避**（v1 实测教训，见 `_noteProposalReject`）。
     * `_proposalBackoffUntil` = 允许再发要约的最早时刻（epoch ms）。
     */
    this._proposalBackoffUntil = 0
    this._proposalBackoffMs = 0
    /** 退避到期后重新选举的定时器 */
    this._proposalRetryTimer = null
    /** 我当前**未落定**的要约：{ conn, id, version, at } */
    this._proposalPending = null
    /** 要约超时定时器 */
    this._proposalTimer = null
    /** 待裁决的要约队列（等「视图稳定窗口」过去再拍板） */
    this._proposalQueue = []
    /** 裁决队列的定时器 */
    this._proposalDecisionTimer = null
    /** 对端 id(hex) -> 我见过的最高要约版本（新鲜度：<= 视为陈旧 / 重复） */
    this._proposalSeen = new Map()
    /** 对端 id(hex) -> 对端已撤回的最高要约版本（迟到的要约必须丢弃） */
    this._proposalWithdrawn = new Map()
    /** 对端 id(hex) -> 我见过的最高链版本（链版本回退 = 陈旧视图） */
    this._proposalChainSeen = new Map()
    /** 我的祖先链版本（链一变就 +1；用于识别陈旧链） */
    this._chainVersion = 1
    /** 我的祖先链最近一次变化的时刻（提交前的稳定窗口用） */
    this._chainChangedAt = 0
    /** 我的链现在反映的是**上游**的哪个链版本（上游比它新 -> 我的链陈旧） */
    this._parentChainVersion = -1
    /**
     * 候选人交换（阶段二）：把我的媒体关系 peer 告诉对端，对端拿它们当拨号候选。
     * 默认开启；测试里可以显式关掉做对照。
     */
    this.candidateExchange = opts.candidateExchange !== false
    /** 诊断插桩（默认关闭，HECATE_P2P_DIAG=1 打开） */
    this.diag = opts.diag !== undefined ? !!opts.diag : diagEnabled()
    this.logger = opts.logger || { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }
    /** 房间级诊断（发现 -> 建连的间隔） */
    this.roomDiag = this.diag ? new RoomDiag(this.roomId, this.logger) : null
    /** 候选池：publicKey(hex) -> 候选条目（TTL 内有效） */
    this.candidates = new Map()
    /** publicKey(hex) -> conn：判断「这个候选是不是已经连上了」 */
    this.peerByPub = new Map()
    /**
     * 我**主动拨号**过的 publicKey(hex)。
     *
     * 注意区分两个概念：
     *  - `wasCandidate`：这个对端**曾经作为候选**出现在我的候选池里
     *    （它可能是被常规 DHT 发现连上的，不是我拨的）；
     *  - `dialedByMe`：这条连接**是我主动拨号**发起的。
     * 「候选交换带来了多少上游」这类结论必须用后者，不能用前者。
     */
    this.dialedPks = new Set()
    /**
     * 记账用的「已计过的上游连接」集合。
     * 上游选举会反复发生（上游掉线、换成更近的又换回来），
     * 不去重的话计数会变成「选举次数」而不是「有多少条候选来源的连接当过我的上游」。
     */
    this.candidateUpstreamConns = new Set()
    this.dialedUpstreamConns = new Set()
    /** 候选来源的连接里，曾当过我下游的独立连接集合（去重，避免来回切换被重复计数） */
    this.candidateDownstreamConns = new Set()
    this.parent = null // 上游连接
    this.parentPeerId = null
    /** 到主播的跳数：主播=0，选定上游后=上游 hop+1，还没进树=HOP_UNKNOWN */
    this.hop = this.role === 'pub' ? 0 : HOP_UNKNOWN
    /** 最近收到/发出的 bootstrap 兜底包（中继用它直接回答下游的 init 请求） */
    this.lastBootstrap = null
    /**
     * 中继自产 bootstrap 用的 WebM 解析器（主播用不到）。
     *
     * 它喂的是「我自己连续收到的字节」，所以产出的尾段一定结束在我自己的
     * 连续位置上——这正是「水位线盖自己 selfSeq」能成立的前提。
     */
    this.relayFramer = null
    /** 中继 framer 是否已经确认过 EBML 头（确认过就不再重复校验） */
    this._relayFramerChecked = false
    /** 中继 framer 是否已确认「不是 WebM」而关闭（防止 buffer 无限增长） */
    this._relayFramerOff = false
    /** 中继 framer 已喂到的最后一个字节对应的包序号（0 = 还没喂过） */
    this._relayFramerEndSeq = 0
    /** 中继 framer 攒头用的缓冲：头不足 4 字节时先攒着，别把判断丢掉 */
    this._relayFramerHead = Buffer.alloc(0)
    /** 已经拿到过 init 段（bootstrap 帧里带 init） */
    this._initSeen = false
    /** 主动要 init 的定时器 */
    this._initTimer = null
    /** 主动要 init 已经尝试的次数（决定退避档位，跨触发点累计） */
    this._initAttempts = 0
    /** 第五轮 1-c：要 init 的**轮次世代**（封顶后换引导重新发现 -> epoch+1） */
    this._initEpoch = 0
    /** 第五轮 1-c：当前 epoch 内已经发过的**轮次**（一轮 = 一次 fan-out 问 N 个对端） */
    this._initRounds = 0
    /** 第五轮 1-a：选举恢复定时器（选不到候选时的退避重试） */
    this._electRecoverTimer = null
    /** 第五轮 1-a：选举恢复的当前退避（ms） */
    this._electRecoverMs = 0
    /** 第五轮 1-a：连续「选不到候选」的次数（达阈值 -> 触发再发现） */
    this._electRecoverAttempts = 0
    /** 第五轮 1-b：被降权的对端 peerId(hex) -> 冷却到期时刻 */
    this._proposalDemoted = new Map()
    /** 第五轮 1-b：对端 peerId(hex) -> 连续被拒次数 */
    this._proposalRejectCounts = new Map()
    /**
     * 第五轮 1-b：最近拒绝过我的对端 peerId(hex) -> 标记到期时刻。
     *
     * 这是**软标记**（不是降权）：只在选举选候选时用来「优先换人」，
     * 不会把对端从候选池里删掉（删了就没人可提了 -> 反而变成死局）。
     */
    this._proposalRecentlyRejected = new Map()
    /** 第五轮 2-a：引导表刷新定时器 */
    this._bootstrapRefreshTimer = null
    /** 第五轮 2-a：最近一次触发再发现的时刻 */
    this._lastRediscoveryAt = 0
    this.children = new Set() // 下游连接
    /** 已连续收到的最大序号（0 = 只有 init 或什么都没有） */
    this.selfSeq = 0
    /**
     * selfSeq 是不是「连续收到的最大序号」。
     * false = 这个序号来自 bootstrap 的水位线，**它以下可能有洞**（内容没补回来）；
     * 保活里会把这个性质一起同步过去，免得对方把水位线误当成「对方啥都齐了」。
     */
    this.seqHasHoles = false
    /** 见过的最大序号 */
    this.recvHigh = 0
    /** 主播侧的下一个序号 */
    this.outSeq = 0
    /** 补发缓存：seq -> Buffer */
    this.cache = new Map()
    /** 收到过的补发帧序号（用于证据「缺口是靠携带该序号的 FILL 帧补回来的」） */
    this.fillSeqs = new Set()
    /** 缓存里的序号（插入顺序，用于淘汰） */
    this.cacheOrder = []
    /** 缓存条目的接收时刻（用于按时间淘汰） */
    this.cacheTimes = new Map()
    /** 缺口补发请求的合并定时器 */
    this.reqTimer = null
    /** 缺口起始序号（等待补发） */
    this.reqFrom = 0
    /** 缺口出现的时间（超时后改要 bootstrap） */
    this.gapSince = 0
    /** 等待 bootstrap 的下游 */
    this.pendingBootstrap = new Set()
    /** 定期在 DHT 里补 peer 的定时器 */
    this.discoveryTimer = null
    /** 保活定时器（定时互发 PING） */
    this.keepaliveTimer = null
    this.stats = {
      /** 因对端不支持弹幕（能力位缺失）而被跳过的弹幕帧数 */
      chatSkippedUnsupported: 0,
      /** 本节点不支持弹幕时丢弃掉的 0x0b 帧数（模拟老版本口径） */
      chatDroppedUnsupported: 0,
      bytesIn: 0,
      bytesOut: 0,
      peers: 0,
      framesOut: 0,
      framesIn: 0,
      published: 0,
      relayed: 0,
      stale: 0,
      gaps: 0,
      filled: 0,
      /** 收到的补发帧数量（filled 是「发出」计数，fillRecv 是「收到」计数） */
      fillRecv: 0,
      bootstrapSent: 0,
      bootstrapRecv: 0,
      /** 主动发出的 init 请求数（每次尝试 +1） */
      initRequested: 0,
      /** 中继自产 bootstrap 发出的次数（不是转发主播那份） */
      relayBootstrapSent: 0,
      /** 发出 / 收到的保活请求数 */
      pingOut: 0,
      pingIn: 0,
      /** 发出 / 收到的保活应答数 */
      pongOut: 0,
      pongIn: 0,
      /** 保活超时被回收的连接数 */
      peerTimeouts: 0,
      /** 最近一次保活往返时延（ms） */
      rttMs: 0,
      /** 主动补齐（按对端同步来的包序号）推出去的片数 */
      proactiveFill: 0,
      /** 保活里发现「对端的包序号比我新」的次数（记账用） */
      peerAhead: 0,
      /** 发出的候选人交换帧数 / 条目数 */
      candidatesSent: 0,
      candidatesSentItems: 0,
      /** 收到的候选人交换帧数 / 条目数 */
      candidatesRecv: 0,
      candidatesRecvItems: 0,
      /** 新进候选池的条目数 */
      candidatesAdded: 0,
      /** 候选池里已有的重复条目（只刷新时间，不重复入池） */
      candidatesDup: 0,
      /** 已经连上了、不需要再当候选的条目 */
      candidatesKnown: 0,
      /** 被拒收的条目（自己 / 长度非法等） */
      candidatesRejected: 0,
      /** 过期淘汰 / 因池满淘汰 */
      candidatesExpired: 0,
      candidatesDropped: 0,
      /** 候选变成真实连接的次数（其中 dialing 是我主动拨的） */
      candidatesConnected: 0,
      candidateDialOk: 0,
      /** 在途拨号（已发出 joinPeer、还没判定成功/失败的候选数） */
      candidateDialPending: 0,
      /** 候选来源的连接**独立连接数**：曾当过我的上游（证明候选真的接进了转发树） */
      candidateUpstream: 0,
      /** 候选来源的连接**独立连接数**：曾是我的下游 */
      candidateDownstream: 0,
      /**
       * 我**主动拨**建立的连接里，曾当过我的上游的**独立连接数**
       * （比 candidateUpstream 更严格的一档；也是「候选交换带来多少上游」唯一可用的口径）
       */
      dialedUpstream: 0,
      /** 主动拨号次数 / 失败次数 */
      candidateDials: 0,
      candidateDialFail: 0,
      // ---- 诊断插桩（只计数，不改变任何行为）----
      /** _attach 成功接入的连接总数 */
      attachTotal: 0,
      /** 满员且无踢人对象 -> 直接拒接（destroy）的次数 */
      attachRejected: 0,
      /** 因满员被踢掉的连接数 */
      evicted: 0,
      /** 踢人时可选 victim 的个数（ gauges：每次裁决后更新） */
      victimEligible: 0,
      /** 待定连接结局：接到对端状态（STATE / PING / PONG 任一） */
      pendingStateOk: 0,
      /** 待定连接结局：还没拿到对端状态就断了 */
      pendingStateLost: 0,
      /** 当前仍处于待定状态（已接入、未拿到对端状态）的连接数 */
      pendingNow: 0,
      /** 收到的 wantInit 请求数 */
      initReqRecv: 0,
      /** wantInit 应答：主播直发（且有数据） */
      initAnsPub: 0,
      /** wantInit 应答：主播但手上没有 bootstrap 数据 */
      initAnsPubNoData: 0,
      /** wantInit 应答：中继自产 bootstrap */
      initAnsSelf: 0,
      /** wantInit 应答：直接用手上的缓存 bootstrap 应答 */
      initAnsCached: 0,
      /** wantInit 应答：往上游转发 */
      initAnsForward: 0,
      /** wantInit 应答：断链（既不能自产/缓存，也没有上游） */
      initAnsFail: 0,
      // ---- 步骤 2：替换策略 ----
      /** 主动替换次数（踢掉一个既有连接，给新 peer 腾位） */
      replaces: 0,
      /** 其中「宽限槽位裁决」触发的替换（新人缺数据，我把它留下了） */
      replacesByNewcomer: 0,
      /** 其中「硬上限准入」触发的替换（还没拿到新人状态就腾位） */
      replacesByAdmission: 0,
      /** 替换冷却期内放弃替换的次数（只给 peer 列表） */
      replaceCooldownSkip: 0,
      /** 自我冷却期内放弃替换的次数（我刚被替换过，不挤别人） */
      replaceSelfCooldownSkip: 0,
      /** 找不到「无 children 的叶子」可踢 -> 放弃替换的次数 */
      replaceNoVictim: 0,
      /** 放弃替换：新人其实不缺数据（它自报已有 init） */
      replaceSkipNotNeedy: 0,
      /** 放弃替换：我自己手上没有内容可给（换人也换不出数据） */
      replaceSkipNoContent: 0,
      /** 被替换的 victim 身上有内容（initSeen 或给过我媒体帧）的次数 */
      replaceVictimHasContent: 0,
      /** 宽限槽位接入的待定连接数 */
      pendingAttachAdmitted: 0,
      /** 其中走宽限槽位（接入时已经满员）的连接数 */
      pendingAttachGrace: 0,
      /** 待定连接在窗口内拿到对端状态的次数 */
      pendingAttachSettled: 0,
      /** 待定连接窗口到期仍未拿到状态 -> 回收的次数 */
      pendingAttachExpired: 0,
      /** 我被替换的次数（收到 FRAME_REPLACE） */
      replacedCount: 0,
      /** 回位队列里累计的目标数 */
      replacementQueued: 0,
      /** 回位拨号次数 */
      replacementDials: 0,
      /** 回位成功（重新连上了网络）次数 */
      replacementReturns: 0,
      // ── 步骤 3：候选容量信号 ──
      /** 通告出去的候选条目里，「对端自报还有空位」的条目数 */
      candCapacityItemsWithRoom: 0,
      /** 通告出去的候选条目里，「对端不支持容量通告（槽位未知）」的条目数 */
      candFreeSlotsUnknown: 0,
      /** 收到的候选条目里带剩余槽位信息的条目数 */
      candCapacityItemsRecv: 0,
      /** 收到对端自报剩余槽位（STATE 里带 freeSlots）的次数 */
      peerFreeSlotsReported: 0,
      /** 拨号时因为「目标有空位」而优先选它的次数 */
      dialPreferFree: 0,
      /** 没有有空位的候选时退回旧规则（hop 最小的那个）的次数 */
      dialFallbackFull: 0,
      /** 拨号候选里「有空位但被 hop 约束挡住」的次数（衡量 hop 约束的代价） */
      candRoomBlockedByHop: 0,
      // ── 步骤 4：门控改造 + hop 约束改造 ──
      /** 放宽模式下「没有叶子，只好踢次优目标」的次数 */
      replaceRelaxedNoLeaf: 0,
      /** 实际踢掉了「非叶子」（有 children 或 children 未知）的次数 */
      replaceRelaxedVictim: 0,
      /** 其中被踢者自报 children > 0 的次数（剪断了别人的下游路径） */
      replaceRelaxedVictimHasChildren: 0,
      /**
       * 因为 hop 只能变小而**拒绝**跟随对端新 hop 的次数（防成环单调性守卫）。
       *
       * 步骤 4 修正：**这个守卫已被删除**（实测它自己就是破边源，见 `_electParent`）。
       * 计数器保留为 0，用来对比「修正前 / 修正后」两份报告。
       */
      hopMonotoneHold: 0,
      /**
       * 跟随上游的新 hop（上游自报变远）而**自己 hop 变大**的次数。
       * 这是修正后的正常行为：父边恒为「child = parent(上报) + 1」。
       */
      hopFollowUpstream: 0,
      /**
       * 「我与我的上游之间 hop 关系不满足 child = parent + 1」的次数
       * —— 即**父边破边**（观测不同步或选择逻辑出错）的直接计数。
       * 这个计数器是本轮最重要的可观测性：它把「会不会成环」变成可测量的数字。
       */
      hopEdgeDesync: 0,
      /** 同跳换上游的次数（放宽模式才允许） */
      hopEqualSwitch: 0,
      /** 因为放宽拨号 hop 余量才被放行的候选次数 */
      dialHopRelaxedAdmit: 0,
      /**
       * 祖先集合守卫拦下「选它就会成环」的候选次数。
       *
       * 这是**防环机制生效的直接证据**：每一次拦下都对应一次「父边差点闭环」。
       * 注意它和「成环次数」不是一回事 —— 拦下就是没成环。
       */
      ancestorGuardBlocked: 0,
      /**
       * 「当前上游的祖先集合里已经有我」-> 主动断开这条已成环的父边的次数。
       * 这是守卫的**自愈**计数：它证明环不是被「等出来」的，而是被**拆掉**的。
       */
      ancestorGuardBrokenEdge: 0,
      /** 收到过对端祖先集合（Bloom）的次数（观测口径） */
      ancestorBloomSeen: 0,
      /** 我的祖先集合发生变化（换上游 / 上游换祖先）的次数 */
      ancestorBloomChanged: 0,
      /**
       * 本地可见父链里检测到环的次数（诊断用，不自动断链）。
       * 只统计「我 peer 表里能走完整条链」的情况，链断在表外就看不到。
       */
      parentCycleDetected: 0,
      /**
       * 收到过对端**精确**祖先集合（指纹数组）的次数（观测口径）。
       * 与 `ancestorBloomSeen` 分开统计：两者之差即「精确集合通道覆盖率」。
       */
      ancestorSetSeen: 0,
      /** 我的精确祖先集合发生变化（换上游 / 上游换祖先）的次数 */
      ancestorSetChanged: 0,
      /**
       * 守卫拦下候选时，判定依据是**精确集合**的次数。
       * 精确集合无 Bloom 误报，故这些拦截是**确定性**的。
       */
      ancestorExactBlocked: 0,
      /** 守卫拦下候选时，判定依据是 Bloom 的次数（含误报可能） */
      ancestorBloomBlocked: 0,
      /** 自愈破边时，判定依据是精确集合的次数 */
      ancestorExactBrokenEdge: 0,
      /** 自愈破边时，判定依据是 Bloom 的次数 */
      ancestorBloomBrokenEdge: 0,
      /**
       * 检测到父边环后，**由环上 peerId 最大者主动断边**的次数。
       * 全网只有唯一裁决点会记这个数，可用于确认「拆环」真的发生而不是多处同时断边。
       */
      parentCycleBroken: 0,
      /**
       * 转发去重跳过的载荷数（同一个序号再次到达本节点，被节点级去重挡下）。
       * 这是「环路标签 TTL」的轻量替代：压制环内载荷复制，不改变寻址语义。
       * 正常流（无缺口）下 `_handleMedia` 的过期检查会先挡住，所以这个计数
       * 主要反映**缺口状态下的重复投递**。
       */
      forwardDedupSkipped: 0,
      // ── 第四轮 P1b：父边两阶段提交 ────────────────────────────
      /** 我发出的要约数（PROPOSE） */
      proposalSent: 0,
      /** 我收到的要约数 */
      proposalReceived: 0,
      /** 我作为**上游**接受的要约数（对端因此把我当父边） */
      proposalAccepted: 0,
      /** 我作为**上游**拒绝的要约数 */
      proposalRejected: 0,
      /** 拒绝理由 = 会成环（对方在我祖先链上 / 对方已经是我的上游） */
      proposalRejectedCycle: 0,
      /** 拒绝理由 = 互选（按 peerId 大小，对方让步、我保留自己的要约） */
      proposalRejectedMutual: 0,
      /** 我的要约被对端拒绝的次数 */
      proposalRejectReceived: 0,
      /** 因版本 / 链版本陈旧而丢弃的要约数（重复、乱序、撤回后迟到） */
      proposalStale: 0,
      /** 我撤回自己发出的要约的次数（互选让步 / 超时） */
      proposalWithdrawn: 0,
      /** 我作为**下游**落定父边的次数（收到 ACCEPT，父边真正生效） */
      proposalCommitted: 0,
      /** 要约超时未应答的次数 */
      proposalTimeout: 0,
      /** 因「视图稳定窗口」推迟裁决的次数（并发提交窗口的工程计数） */
      proposalSettleDelayed: 0,
      // ── 第四轮 P1c：主播协同提交 ────────────────────────────
      /** 把要约**向上路由**给上游（中转节点用）的次数 */
      proposalRouted: 0,
      /** 主播裁决的要约总数（唯一裁决点） */
      proposalRootDecided: 0,
      /** 主播批准的父边数 */
      proposalRootApproved: 0,
      /** 主播拒绝的父边数 */
      proposalRootRejected: 0,
      /** 主播因「成环」拒绝的次数（回溯链里有提议者） */
      proposalRootRejectedCycle: 0,
      /** 主播因「回溯链断」保守拒绝的次数 */
      proposalRootPathUnknown: 0,
      /** 中转节点把决定**向下**转发的次数 */
      proposalResultForwarded: 0,
      /** 向上路由**失败**（没有上游 / 写帧失败）的次数 */
      proposalRouteFailed: 0,
      /** 主播候选边集合里的**边数**（只增不删；撤回不删边，见 `_rootWithdraw`） */
      proposalRootCandidates: 0,
      /** 主播收到的**撤回**次数（只记账，不删候选边 —— 删边会破坏 soundness） */
      proposalRootWithdraw: 0,
      // ---- 第五轮：稳定性优化（第一批 + 第二批）的计数器 ----
      /** 选举调用次数（每进一次 `_electParent` +1） */
      electCalls: 0,
      /** 「选不到候选」的总次数（分类见下面几个） */
      electBlocked: 0,
      /** 分类：**无任何邻居**（一个连接都没有） */
      electBlockedNoNeighbor: 0,
      /** 分类：有邻居但**没有合格候选**（hop 未知 / 降权中） */
      electBlockedNoEligible: 0,
      /** 分类：有候选但**全被守卫 / 能力 / 降权跳过** */
      electBlockedAllSkipped: 0,
      /** 选举恢复定时器的排次数 */
      electRecoverScheduled: 0,
      /** 选举恢复定时器的实际触发次数 */
      electRecoverFired: 0,
      /** 触发**再发现**（刷 DHT 路由表 + 重新加入引导节点）的次数 */
      rediscoveryTriggered: 0,
      /** DHT 路由表刷新次数 */
      dhtRefresh: 0,
      /** 重新加入引导节点的次数 */
      bootstrapNodesReadded: 0,
      /** 触发 `swarm.flush()`（重新 announce / 发现 peer）的次数 */
      swarmFlush: 0,
      /** 候选被跳过：hop 未知（还没进树） */
      electSkipHopUnknown: 0,
      /** 候选被跳过：降权冷却中（连续被拒） */
      electSkipDemoted: 0,
      /** 候选被跳过：最近拒绝过我（软标记，优先换人时跨过它） */
      electSkipRecentlyRejected: 0,
      /** 因为「优先换人」而选了别的候选（软标记生效的次数） */
      electPreferFreshCandidate: 0,
      /** 候选被跳过：比我更远（farther -> 换更近的候选） */
      electSkipFarther: 0,
      /** 候选被跳过：同跳但当前模式不允许换上游 */
      electSkipEqualNotAllowed: 0,
      /** 候选被跳过：它就是我自己 */
      electSkipSelf: 0,
      /** 候选被跳过：它是我的下游（对端已经选了我做上游） */
      electSkipDownstream: 0,
      /** 没有比现在更近的候选（保留现有上游 + 跟随它的 hop） */
      electNoBetterCandidate: 0,
      /** 被拒原因 = NO_ROUTE（对方自己没路由 -> 换人） */
      proposalRejectNoRoute: 0,
      /** 被拒原因 = MUTUAL（互选冲突 -> 等对方把反向边落定） */
      proposalRejectMutualConflict: 0,
      /** 因**连续被拒**被降权的对端次数 */
      proposalDemoted: 0,
      /** 因**互选冲突**被降权的对端次数 */
      proposalDemotedMutual: 0,
      /** 被软标记成「最近拒绝过我」的对端次数 */
      proposalRecentlyRejectedMarked: 0,
      /** 互选冲突：预期对方会落定成我的下游（等它的要约，不再抢着提议） */
      proposalMutualExpectDownstream: 0,
      /** init 请求轮次（一次 fan-out 问 N 个对端 = 一轮） */
      initRequestRounds: 0,
      /** init 请求发出的帧数（轮次 × 目标数） */
      initRequestFanout: 0,
      /** init 请求**换目标**的次数（按退避档位轮换） */
      initRequestTargetRotated: 0,
      /** init 请求到达封顶 -> 换引导重新发现的次数 */
      initRequestEpoch: 0,
      /** 冗余边准入被拒：hop 不够近 */
      secondarySkipHop: 0,
      /** 冗余边准入被拒：连接太年轻 */
      secondarySkipYoung: 0,
      /** 冗余边准入被拒：是我的下游 */
      secondarySkipDownstream: 0,
      /** 冗余边准入通过（发出冗余要约） */
      secondaryAdmitted: 0,
      /** 主播候选边被淘汰（所有版本都撤回 -> 证明不是活边） */
      proposalRootEdgeEvicted: 0,
      /** 撤回先到、批准后到：那条迟到的要约被拒（没有加进候选集） */
      proposalRootApprovedAfterWithdrawRejected: 0,
      /** 撤回标记按 TTL 清理的条数 */
      proposalRootWithdrawExpired: 0,
      /** 父边落定时「上游真的换了」的次数（之前有父边、且不是同一条连接） */
      parentChanged: 0,
      /** root 模式**强制打开**了 proposal 模式（前提校验记账；1 = 有强制） */
      proposalRootForcedMode: this.proposalRootForcedMode ? 1 : 0,
      /** root 模式下因「对端不支持两阶段提交」而被跳过的候选数 */
      proposalRootSkippedUnsupported: 0,
      /** root 模式下「未批准直连成边」的旁路被拦下的次数（应为 0） */
      proposalRootBlockedDirect: 0,
      // ── 第四轮 P4：多父边 / 冗余上游 ─────────────────────────
      /** 冗余父边的要约发出数 */
      multiParentSecondarySent: 0,
      /** 冗余父边的要约被接受数 */
      multiParentSecondaryAccepted: 0,
      /** 冗余父边的要约被拒数 */
      multiParentSecondaryRejected: 0,
      /** 冗余要约超时（没人应答）数 */
      multiParentSecondaryTimeout: 0,
      /** 冗余父边**落定**数（真正持有一条冗余父边的次数） */
      multiParentSecondaryCommitted: 0,
      /**
       * 冗余边与**主干边撞车**（同一个对端既是主干又是冗余）的拒绝次数。
       * 成因：选候选时排除的是「当时」的主干，主干之后可能换人。
       */
      multiParentSecondaryConflictPrimary: 0,
      /**
       * 冗余边与主干边**指向同一个对端**时，冗余边被丢弃的次数。
       *
       * 成因：冗余要约与主干要约**同时在飞**且打同一个对端时
       * （冗余边还没落定 -> 主干选举的「排除冗余边」条件不生效），
       * 若冗余的 ACCEPT 先回、主干的 ACCEPT 后回，
       * 就会出现「同一个对端既是主干又是冗余」。
       * 修复：主干落定到同一对端时**丢冗余、保主干**（主干是转发主干）。
       * 正常情况下应为 0；非 0 说明确实发生过这个竞态。
       */
      multiParentSecondaryDroppedByPrimary: 0,
      /**
       * 冗余边的回应**对不上目标**（回应的到达连接上的对端 ≠ 我发要约的对端），
       * 因此拒绝落定的次数。理论上应为 0 —— 非 0 说明存在「回应串台」。
       */
      multiParentSecondaryTargetMismatch: 0,
      /** 冗余父边断链丢失数 */
      multiParentSecondaryLost: 0,
      /** 冗余父边因「在环上」被主动拆掉的次数（祖先守卫自愈） */
      multiParentSecondaryBroken: 0,
      /** 冗余父边被**提升**为主干的次数 */
      multiParentPromoted: 0,
      /** 提升耗时合计（ms；从主干断链到提升完成） */
      multiParentPromotionMsTotal: 0,
      /** 提升耗时最大（ms） */
      multiParentPromotionMsMax: 0,
      /**
       * 主干父边断链后的**恢复**事件数（重新落定 或 提升冗余边，两种机制都算）。
       * 对照组（多父关）= 重新选举的恢复；实验组（多父开）= 本地提升的恢复。
       */
      parentRecoveryCount: 0,
      /** 恢复延迟合计（ms） */
      parentRecoveryMsTotal: 0,
      /** 恢复延迟最大（ms） */
      parentRecoveryMsMax: 0,
    }
    /** 踢人事件明细（诊断用，环形截断） */
    this.evictEvents = []
    this.evictEventsDropped = 0
    // 150 peer 规模下每节点踢人次数可能过百：明细上限放大到 1000，
    // 并且**分布统计另有不可截断的直方图**（stats.evictHopHist 等），
    // 截断只影响明细采样，不影响计数口径。
    this.EVICT_EVENT_MAX = 1000
    this._closed = false
    /** 传输层是否处于「掉线」状态（房间状态保留，只是网络断开） */
    this._suspended = false
    // 保活定时器在构造时就起（unref，不挡进程退出）：
    // 转发链测试是直接 _attach 建连的、不会走 start()，
    // 放在构造函数里才能让保活路径在这种场景下也可测。
    this._startKeepalive()
  }

  /** 加入 topic，开始发现 peer */
  async start() {
    if (this.diag) {
      this.logger.info(
        `p2p diag room-start room=${this.roomId} role=${this.role}` +
          ` bootstrap=${this.bootstrap.length ? this.bootstrap.map((b) => `${b.host}:${b.port}`).join(',') : 'public'}` +
          ` port=${this.dhtPort || 'auto'} firewalled=${this.firewalled}`
      )
    }
    if (!this.dht) {
      const dhtOpts = {
        firewalled: this.firewalled,
        ephemeral: this.ephemeral,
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
    // 诊断插桩：给（可能是共享的）DHT 装上分阶段计时，幂等
    if (this.diag) installDhtDiagnostics(this.dht, this.logger)
    await this._joinTopic()
    this.emit('ready', this)
    this._startDiscovery()
    // 第五轮 2-a：定期刷新引导表（路由表里的引导节点会死）
    this._startBootstrapRefresh()
    if (this.diag && this.roomDiag) this.roomDiag.startHeartbeat(() => this._diagState())
    return this
  }

  /** 诊断用：当前 DHT / swarm 的状态快照 */
  _diagState() {
    const dht = this.dht
    let remoteAddress = '-'
    let punches = 0
    let queries = 0
    let bootstrapped = false
    let dhtPeers = 0
    try {
      if (dht) {
        bootstrapped = !!dht.bootstrapped
        const ra = dht.remoteAddress ? dht.remoteAddress() : null
        remoteAddress = ra ? fmtAddr(ra) : '-'
        punches = dht.stats && dht.stats.punches ? dht.stats.punches : 0
        queries = dht.stats && dht.stats.queries ? dht.stats.queries : 0
        dhtPeers = dht.nodes ? dht.nodes.length : 0
      }
    } catch {
      /* ignore */
    }
    return {
      bootstrapped,
      swarmPeers: this.swarm ? this.swarm.peers.size : 0,
      dhtPeers,
      remoteAddress,
      punches,
      queries
    }
  }

  /** 建立 swarm 并加入 topic（start 用；恢复时复用同一个 swarm 重新 join） */
  async _joinTopic() {
    this.swarm = new Hyperswarm({ dht: this.dht })

    this.swarm.on('connection', (conn, peerInfo) => this._onConnection(conn, peerInfo))
    this.swarm.on('peer-add', (peer) => this.emit('peer-add', peer))
    this.swarm.on('peer-remove', (peer) => this.emit('peer-remove', peer))

    // 诊断插桩：「发现时刻」只能从 hyperswarm 的 _handlePeer 取
    // （hyperswarm 并不 emit 'peer-add'，那个事件永远不触发）
    if (this.diag) installSwarmDiagnostics(this.swarm, this.roomDiag)

    const tJoin = Date.now()
    if (this.diag) this.logger.info(`p2p diag swarm-join-begin room=${this.roomId}`)
    await this.swarm.join(this.topic)
    if (this.diag) {
      this.logger.info(`p2p diag swarm-join-done room=${this.roomId} ms=${Date.now() - tJoin}`)
    }
    this.swarm.flush()
  }

  /**
   * 临时断开传输层（模拟掉线）：离开 topic（不再被 DHT 发现）+ 断开全部连接。
   *
   * 房间状态（peerId / selfSeq / 补发缓存 / 序号统计）**保留**，
   * 所以恢复后这个 peer 还是「原来那个观众」，能靠补发把掉线期间的包补回来；
   * 而不是变成一个从零开始的陌生 peer。
   *
   * 实现要点：**不销毁 DHT**。
   * hyperswarm 的 `swarm.destroy()` 会连同 `swarm.dht.destroy()` 一起销毁，
   * 而同一个进程里多个房间可能共享同一个 HyperDHT 实例（见 p2p-hub），
   * 销毁 DHT 会把其它房间一起打死；而且被销毁的 DHT 无法再用于重新入网。
   * 这里改成：leave(topic)（unannounce）+ 断连 + 置 `swarm.suspended`
   * （hyperswarm 借此不再重连已知 peer、也不再接受新的入站连接）。
   */
  async suspendTransport() {
    if (!this.swarm) return false
    if (this._suspended) return false
    this._suspended = true
    const swarm = this.swarm
    // 先置位：后续的连接关闭事件不会再触发重连
    swarm.suspended = true
    try {
      await swarm.leave(this.topic)
    } catch {
      /* ignore */
    }
    // 兜底：把残留连接全部掐断，并清空转发关系（parent/children 会重新选举）
    for (const conn of [...(swarm.connections || [])]) {
      this._guardConnError(conn)
      try {
        conn.destroy()
      } catch {
        /* ignore */
      }
    }
    for (const conn of [...this.conns]) {
      try {
        conn.destroy()
      } catch {
        /* ignore */
      }
    }
    this.conns.clear()
    this.peers.clear()
    this.parent = null
    this.parentPeerId = null
    this.hop = HOP_UNKNOWN
    this.children.clear()
    this.pendingBootstrap.clear()
    this.lastBootstrap = null
    // 候选池一起清掉：掉线期间保留旧名单没有意义，
    // 而且 hyperswarm 的 explicit peer 不撤干净会一直重连（还顺带抬高它的连接上限）。
    this._clearCandidates()
    this.peerByPub.clear()
    this.stats.peers = 0
    this.emit('transport-suspended')
    return true
  }

  /**
   * 恢复传输层：同一个 swarm / 同一个 keyPair 重新 join topic，
   * 即「用原来的身份重新入网」（DHT 侧看到的是同一个 public key 再次 announce）。
   */
  async resumeTransport() {
    if (this._closed) return false
    if (!this.swarm) return false
    if (!this._suspended) return false
    this._suspended = false
    const swarm = this.swarm
    swarm.suspended = false
    await swarm.join(this.topic)
    swarm.flush()
    this.emit('transport-resumed')
    return true
  }

  /**
   * 定期在 DHT 里补 peer：媒体关系（上游 + 下游）不足 MIN_MEDIA_RELATIONS 时
   * 主动 flush 一次，让 hyperswarm 去发现更多同 topic 的 peer。
   */
  _startDiscovery() {
    if (this.discoveryTimer) return
    this.discoveryTimer = setInterval(() => {
      if (this._closed || !this.swarm) return
      if (this._suspended) return
      if (this.mediaRelations() >= MIN_MEDIA_RELATIONS) return
      try {
        this.swarm.flush()
      } catch (err) {
        this.emit('conn-error', err)
      }
    }, 2000)
    if (this.discoveryTimer.unref) this.discoveryTimer.unref()
  }

  /**
   * 保活：每条连接周期性互发 PING，对端回 PONG。
   *
   * 一轮保活同时完成：保活确认、包序号同步、拓扑状态（hop/role/parentId）同步。
   */
  _startKeepalive() {
    if (this.keepaliveTimer) return
    this.keepaliveTimer = setInterval(() => this._keepaliveTick(), this.keepaliveIntervalMs)
    if (this.keepaliveTimer.unref) this.keepaliveTimer.unref()
  }

  _keepaliveTick() {
    if (this._closed || this._suspended) return
    const now = Date.now()
    // 待定连接窗口（步骤 2）：接入后一直没拿到对端状态 -> 回收。
    // 这种连接「握手没完成」，白占着一个位置，还挡着真正能用的 peer 进不来。
    //
    // 步骤 4：窗口长度改成运行时可调；<= 0 = **关掉**这个回收
    // （「关/放宽 2 s 待定窗口」中的「关」）。
    if (this.replaceEnabled && this.pendingAttachWindowMs > 0) {
      for (const conn of [...this.conns]) {
        const peer = this.peers.get(conn)
        if (!peer || !peer.pendingAttach || peer.stateSeen) continue
        if (now - peer.attachedAt < this.pendingAttachWindowMs) continue
        this.stats.pendingAttachExpired += 1
        this._markClose(conn, 'timeout')
        try {
          conn.destroy()
        } catch {
          /* ignore */
        }
      }
    }
    for (const conn of [...this.conns]) {
      const peer = this.peers.get(conn)
      if (!peer) continue
      // 死连接回收：**只回收「回应过保活、说明它支持这套协议」的对端**。
      // 条件是「ping 一直没回音」且「完全没有入站流量」，
      // 旧版本 peer 不回 PING 时永远不会被误杀（交给传输层处理）。
      if (
        peer.pongSeen &&
        peer.pingAt &&
        now - peer.pingAt > this.peerTimeoutMs &&
        now - peer.at > this.peerTimeoutMs
      ) {
        this.stats.peerTimeouts += 1
        this.emit('peer-timeout', { conn, peer })
        this._markClose(conn, 'timeout')
        try {
          conn.destroy()
        } catch {
          /* ignore */
        }
        continue
      }
      this._sendPing(conn)
    }
    // 包序号同步之后：给「卡住不动的下游」主动补它缺的那几片。
    this._pushMissingToChildren()
    // 候选人交换：把我的媒体关系 peer 通告给对端（每轮最多一次），并尝试拨候选。
    this._sendCandidates()
    this._dialCandidates()
    // 回位（步骤 2）：被替换过的节点冷却期满后主动回到网络。
    this._dialReplacementTargets()
  }

  /**
   * 通告我的媒体关系 peer（上游 + 下游）给所有对端。
   *
   * 频率：每个保活周期最多一次（对每条连接各一帧），避免刷屏。
   * 内容：**只包括我自己直连的**媒体关系 peer —— 收到的候选永远不会被转发，
   * 所以候选不会在网络里扩散（没有放大链）。
   */
  _sendCandidates() {
    if (!this.candidateExchange) return
    const list = this._relationCandidates()
    if (!list.length) return
    for (const conn of [...this.conns]) {
      const peer = this.peers.get(conn)
      if (!peer) continue
      // 别把对端自己通告回去
      const items = list.filter((it) => !peer.pk || !peer.pk.equals(it.pk))
      if (!items.length) continue
      const payload = this._encodeCandidates(items)
      if (this._writeFrame(conn, FRAME_CANDIDATES, this._candidateFrameFlags(), 0, payload)) {
        this.stats.candidatesSent += 1
        this.stats.candidatesSentItems += payload[0]
      }
    }
  }

  /**
   * 主动补齐：下游报上来的包序号比我小，说明它落后了。
   *
   * 为什么要主动补：缺口的**正常**发现路径是「下一个直播包到达时序号跳变」，
   * 直播空闲时（没有新分片）这条路不触发，下游就一直缺着。
   * 保活把对方的包序号同步过来，等于给了我们一个「对方落后多少」的持续信号。
   *
   * 保守条件（避免和正常补发路径抢跑、避免把同一段反复推一遍）：
   *  - 只推给**下游**（选了我是上游的人）；
   *  - 对方序号必须 > 0（刚连上的 peer 还在等 bootstrap，用 FILL 抢跑会把
   *    「没有 init 段的裸分片」喂给渲染层）；
   *  - 对方的序号必须来自**连续进度**（seqKind = 0）。对方如果是用 bootstrap
   *    水位线报上来的序号（seqKind = 1），它下面的洞是没补回来的历史内容，
   *    拿这个水位线算补发区间没有意义（新分片会随直播正常流过去，不需要补）；
   *  - 对方序号连续两轮保活**没动过**才动手（正在跑正常补发路径的缺口，
   *    400 ms 内就会被媒体帧的序号跳变发现并走 REQ，不该抢）；
   *  - 一次最多 16 片，且只推我缓存里还留着的（缓存窗口外推不了）；
   *  - 已经推过的区间不重复推。
   */
  _pushMissingToChildren() {
    for (const conn of [...this.children]) {
      const peer = this.peers.get(conn)
      if (!peer) continue
      if (peer.seq <= 0) continue // 等 bootstrap，别用 FILL 抢跑
      if (peer.seqKind === 1) {
        // 对方报的是 bootstrap 水位线，不是连续进度：不算「卡住」，也不据此推补发
        peer.seqStuckRounds = 0
        peer.lastSeqSeen = peer.seq
        continue
      }
      if (peer.seq >= this.selfSeq) {
        // 已经追上（或反超）我：把「卡住轮数」和「已推区间」都清掉
        peer.seqStuckRounds = 0
        peer.fillPushedThrough = 0
        peer.lastSeqSeen = peer.seq
        continue
      }
      // 序号还在动 = 它自己在补（走的是既有缺口路径），我别插手
      if (peer.lastSeqSeen !== peer.seq) {
        peer.lastSeqSeen = peer.seq
        peer.seqStuckRounds = 0
      } else {
        peer.seqStuckRounds = (peer.seqStuckRounds || 0) + 1
      }
      if (peer.seqStuckRounds < 2) continue
      const start = Math.max(peer.seq + 1, (peer.fillPushedThrough || 0) + 1)
      let sent = 0
      for (let s = start; s <= this.selfSeq && sent < 16; s++) {
        const buf = this.cache.get(s)
        if (!buf) break
        this._writeFrame(conn, FRAME_MEDIA, FLAG_FILL, s, buf)
        this.stats.filled += 1
        this.stats.proactiveFill += 1
        peer.fillPushedThrough = s
        sent += 1
      }
    }
  }

  /**
   * 组装保活载荷：nonce(8) | peerId(8) | parentId(8) | hop(2) | role(1) | seqKind(1)
   *      | flags(1) | children(1)（步骤 2 追加，共 30 字节）
   *
   * flags bit0 = 已经有 init；bit1 = 支持扩展字段。
   * children = 我直连下游的数量（叶子判定）。
   */
  _keepalivePayload(nonce) {
    const payload = Buffer.alloc(KEEPALIVE_PAYLOAD_LEN)
    nonce.copy(payload, 0)
    this.peerId.copy(payload, 8)
    if (this.parentPeerId) this.parentPeerId.copy(payload, 16)
    payload.writeUInt16BE(this.hop === HOP_UNKNOWN ? HOP_UNKNOWN : this.hop, 24)
    payload[26] = this.role === 'pub' ? 1 : 0
    payload[27] = this.seqHasHoles ? 1 : 0
    payload[28] =
      (this._initSeen ? 0x01 : 0x00) |
      0x02 |
      (this.proposalMode ? STATE_FLAG_PROPOSAL : 0x00) |
      (this.chatCapable ? STATE_FLAG_CHAT : 0x00)
    payload[29] = Math.min(255, this.children.size)
    return payload
  }

  /** 发出保活请求：帧头 seq = 我的连续包序号（这就是「同步 package number」） */
  _sendPing(conn) {
    if (!conn || !this.conns.has(conn)) return false
    const peer = this.peers.get(conn)
    const nonce = crypto.randomBytes(8)
    const ok = this._writeFrame(conn, FRAME_PING, 0, this.selfSeq, this._keepalivePayload(nonce))
    if (ok) {
      this.stats.pingOut += 1
      if (peer) {
        peer.pingAt = Date.now()
        peer.pingNonce = nonce
      }
    }
    return ok
  }

  /** 回应保活：nonce 原样回带，帧头 seq = 我的连续包序号 */
  _sendPong(conn, nonce) {
    if (!conn || !this.conns.has(conn)) return false
    if (!nonce || nonce.length !== 8) return false
    const ok = this._writeFrame(conn, FRAME_PONG, 0, this.selfSeq, this._keepalivePayload(nonce))
    if (ok) this.stats.pongOut += 1
    return ok
  }

  /** 收到保活请求：更新对端状态（包序号 / hop / role）并立即回应 */
  _handlePing(conn, theirSeq, payload) {
    const peer = this.peers.get(conn)
    if (!peer) return
    this.stats.pingIn += 1
    const state = this._parseKeepalivePayload(payload)
    this._applyPeerState(conn, theirSeq, state)
    this._sendPong(conn, state.nonce)
  }

  /** 收到保活应答：更新对端状态 + 记录往返时延 */
  _handlePong(conn, theirSeq, payload) {
    const peer = this.peers.get(conn)
    if (!peer) return
    this.stats.pongIn += 1
    const state = this._parseKeepalivePayload(payload)
    this._applyPeerState(conn, theirSeq, state)
    peer.pongSeen = true
    if (peer.pingNonce && state.nonce && peer.pingNonce.equals(state.nonce)) {
      this.stats.rttMs = Math.max(0, Date.now() - peer.pingAt)
      peer.rtt = this.stats.rttMs
      peer.pingAt = 0
      peer.pingNonce = null
    }
  }

  /** 解析保活载荷 */
  _parseKeepalivePayload(payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    const nonce = buf.length >= 8 ? Buffer.from(buf.subarray(0, 8)) : null
    const peerId = buf.length >= 16 ? Buffer.from(buf.subarray(8, 16)) : null
    const parentId =
      buf.length >= 24 && buf.subarray(16, 24).some((b) => b !== 0)
        ? Buffer.from(buf.subarray(16, 24))
        : null
    const hop = buf.length >= 26 ? buf.readUInt16BE(24) : HOP_UNKNOWN
    const role = buf.length >= 27 && buf[26] === 1 ? 'pub' : 'peer'
    const seqKind = buf.length >= 28 ? buf[27] : 0
    // 步骤 2 追加的扩展字段
    const flags = buf.length >= 29 ? buf[28] : 0
    const children = buf.length >= 30 ? buf[29] : -1
    return {
      nonce,
      peerId,
      parentId,
      hop,
      role,
      seqKind,
      peerHasInit: !!(flags & 0x01),
      extSupported: !!(flags & 0x02),
      childrenReported: children,
      /** 第四轮 P1b：对端是否支持「父边两阶段提交」（保活帧里也带这个能力位） */
      proposalSupported: !!(flags & STATE_FLAG_PROPOSAL),
      /** 对端是否支持弹幕帧（能力位 bit6）；保活帧里也带这个位 */
      chatSupported: !!(flags & STATE_FLAG_CHAT),
    }
  }

  /** 媒体关系数：上游(0/1) + 下游（我正在喂的那些 peer） */
  mediaRelations() {
    return (this.parent ? 1 : 0) + this._pushTargets().length
  }

  // ── 阶段二：候选人交换 ──────────────────────────────────────────
  //
  // 目标：peer 之间互相通告「我已经和哪些 peer 建立了媒体关系（上游 + 下游）」，
  // 对方拿到这份名单就多了一批可以主动拨号的候选，从而绕开
  // 「只能靠 DHT 慢慢发现 + 直连数上限」带来的组网局限。
  //
  // 三条硬约束（都是为了不重演 FILL 放大事故）：
  //  1. **不转发收到的候选**：只通告「我自己直连的」媒体关系 peer，
  //     收到的那份名单永远不进我的通告列表 -> 候选不会在网络里扩散。
  //  2. **不超连接上限**：只有在 `conns.size < MAX_PEERS` 时才拨号，
  //     否则新连接会被 `_pickVictim` 立刻踢掉，白白抖动既有拓扑。
  //  3. **不越权选举**：候选自报的 hop 只用来决定「先拨谁」，
  //     真正的上游仍然只由 STATE 里的真实 hop 严格递减选出，不会成环。

  /** 组装候选条目：我直连的媒体关系 peer（上游 + 下游） */
  _relationCandidates() {
    const out = []
    const seen = new Set()
    const push = (conn, relation) => {
      const p = this.peers.get(conn)
      if (!p || !p.pk || p.pk.length !== 32) return
      // 还没拿到对方 peerId（没收到过 STATE）的先不通告：
      // 对方拿到 appPeerId 才能把它和自己的 peer 表对上。
      if (!p.id || p.id.length !== 8) return
      const key = p.pk.toString('hex')
      if (seen.has(key)) return
      seen.add(key)
      out.push({
        pk: p.pk,
        appPeerId: p.id,
        hop: p.hop === undefined ? HOP_UNKNOWN : p.hop,
        role: p.role === 'pub' ? 1 : 0,
        relation,
        // 步骤 3：这个节点还剩几个槽位（-1 = 对方没通告，不知道）
        freeSlots: p.capacitySupported && p.freeSlots >= 0 ? p.freeSlots : -1,
      })
    }
    if (this.parent) push(this.parent, CAND_REL_UPSTREAM)
    for (const conn of this.children) push(conn, CAND_REL_DOWNSTREAM)
    // 步骤 3：**有空位的排前面**。
    // 收到名单的一方会优先拨「有空位」的节点，空闲叶子因此更容易被用上。
    if (this.capacitySignal) {
      out.sort((a, b) => {
        const ra = a.freeSlots > 0 ? 0 : 1
        const rb = b.freeSlots > 0 ? 0 : 1
        if (ra !== rb) return ra - rb
        return 0
      })
    }
    return out
  }

  /** 候选帧的帧头 flags：容量信号开启时置 bit0（条目是 45 字节扩展格式） */
  _candidateFrameFlags() {
    return this.capacitySignal ? FRAME_FLAG_CAND_CAPACITY : 0
  }

  /**
   * 编码候选帧载荷：count(1) + count × 条目
   *
   * 条目长度：容量信号开启 = 45 字节（末尾 +1 字节 freeSlots），
   * 关闭 = 44 字节（与步骤 2 之前逐字节一致）。
   */
  _encodeCandidates(items) {
    const ext = this.capacitySignal
    const entryLen = ext ? CANDIDATE_ENTRY_LEN_EXT : CANDIDATE_ENTRY_LEN
    const n = Math.min(items.length, CANDIDATES_PER_FRAME)
    const payload = Buffer.alloc(1 + n * entryLen)
    payload[0] = n
    let off = 1
    for (let i = 0; i < n; i++) {
      const it = items[i]
      it.pk.copy(payload, off)
      if (it.appPeerId && it.appPeerId.length === 8) it.appPeerId.copy(payload, off + 32)
      payload.writeUInt16BE(it.hop === HOP_UNKNOWN ? HOP_UNKNOWN : it.hop, off + 40)
      payload[off + 42] = it.role === 'pub' ? 1 : 0
      payload[off + 43] = it.relation
      if (ext) {
        // 剩余槽位：-1（未知）按 0 通告（「没有明确空位」）。
        payload[off + 44] = it.freeSlots > 0 ? Math.min(255, it.freeSlots) : 0
        this.stats.candCapacityItemsWithRoom += it.freeSlots > 0 ? 1 : 0
        this.stats.candFreeSlotsUnknown += it.freeSlots < 0 ? 1 : 0
      }
      off += entryLen
    }
    return payload
  }

  /**
   * 解析候选帧载荷；长度不合法就整帧丢弃（返回 null）
   *
   * 步骤 3：条目长度由**帧头 flags bit0** 决定
   *  - bit0 = 1 -> 45 字节条目，末尾 1 字节是 freeSlots
   *  - bit0 = 0 -> 44 字节条目（旧格式）
   * 长度必须严格等于 1 + count × 条目长度，否则整帧丢弃。
   */
  _parseCandidates(payload, frameFlags = 0) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    if (buf.length < 1) return null
    const count = buf[0]
    // 协议上限：一帧最多 8 个候选。超了说明对方没按协议发，整帧丢掉。
    if (count > CANDIDATES_PER_FRAME) return null
    const ext = !!(frameFlags & FRAME_FLAG_CAND_CAPACITY)
    const entryLen = ext ? CANDIDATE_ENTRY_LEN_EXT : CANDIDATE_ENTRY_LEN
    // 严格校验：载荷长度必须正好是 1 + count × 条目长度。
    // 少一截（截断）或多一截（粘了别的东西）都整帧丢掉。
    if (buf.length !== 1 + count * entryLen) return null
    const out = []
    let off = 1
    for (let i = 0; i < count; i++) {
      out.push({
        pk: Buffer.from(buf.subarray(off, off + 32)),
        appPeerId: Buffer.from(buf.subarray(off + 32, off + 40)),
        hop: buf.readUInt16BE(off + 40),
        role: buf[off + 42] === 1 ? 'pub' : 'peer',
        relation: buf[off + 43],
        // 步骤 3：剩余槽位（旧格式没有这一项 -> -1 未知）
        freeSlots: ext ? buf[off + 44] : -1,
      })
      off += entryLen
    }
    return out
  }

  /** 收到候选帧：进候选池（去重 + TTL + 容量上限），然后立刻尝试拨一个 */
  _handleCandidates(conn, payload, frameFlags = 0) {
    this.stats.candidatesRecv += 1
    const items = this._parseCandidates(payload, frameFlags)
    if (!items) {
      this.stats.candidatesRejected += 1
      return
    }
    const myPk =
      this.swarm && this.swarm.keyPair && this.swarm.keyPair.publicKey
        ? Buffer.from(this.swarm.keyPair.publicKey)
        : null
    let added = 0
    for (const it of items) {
      this.stats.candidatesRecvItems += 1
      if (!it.pk || it.pk.length !== 32) {
        this.stats.candidatesRejected += 1
        continue
      }
      if (myPk && myPk.equals(it.pk)) {
        this.stats.candidatesRejected += 1
        continue
      }
      const key = it.pk.toString('hex')
      if (this.peerByPub.has(key)) {
        // 已经连上了，没必要再当候选
        this.stats.candidatesKnown += 1
        continue
      }
      const exist = this.candidates.get(key)
      if (exist) {
        // 已经在池里：只刷新有效期，并保留「更近的那个 hop 说法」
        exist.at = Date.now()
        if (it.hop !== HOP_UNKNOWN && (exist.hop === HOP_UNKNOWN || it.hop < exist.hop)) {
          exist.hop = it.hop
        }
        // 步骤 3：刷新「对方还剩几个槽位」（-1 = 未知，别覆盖已知值）
        if (it.freeSlots >= 0) exist.freeSlots = it.freeSlots
        this.stats.candidatesDup += 1
        continue
      }
      if (this.candidates.size >= CANDIDATE_POOL_MAX) {
        // 池满：淘汰最老的（正在拨的不动）
        let oldest = null
        for (const c of this.candidates.values()) {
          if (c.dialing) continue
          if (!oldest || c.at < oldest.at) oldest = c
        }
        if (!oldest) {
          this.stats.candidatesRejected += 1
          continue
        }
        this._dropCandidate(oldest.pk.toString('hex'), 'pool-full')
      }
      this.candidates.set(key, {
        pk: it.pk,
        appPeerId: it.appPeerId,
        hop: it.hop,
        role: it.role,
        relation: it.relation,
        // 步骤 3：对方还剩几个槽位（-1 = 未知）
        freeSlots: it.freeSlots,
        at: Date.now(),
        attempts: 0,
        dialing: false,
        dialAt: 0,
      })
      if (it.freeSlots >= 0) this.stats.candCapacityItemsRecv += 1
      added += 1
    }
    this.stats.candidatesAdded += added
    // 收到就试，别等下一个保活周期
    this._dialCandidates()
  }

  /** 主动拨号：挑一个「能让我更靠近主播」的候选去连 */
  _dialCandidates() {
    if (!this.candidateExchange) return
    if (this._closed || this._suspended || !this.swarm) return
    const now = Date.now()

    // 1) 过期清理（顺带把 hyperswarm 的 explicit 标记撤掉）
    for (const [key, c] of [...this.candidates]) {
      if (now - c.at > CANDIDATE_TTL_MS) this._dropCandidate(key, 'expired')
    }

    // 2) 连接数已经到上限：一个都不拨
    //    （否则新连接会被 `_attach` 立刻踢掉，既有拓扑白白抖一轮）
    //    步骤 2：replace 模式下上限放宽到「宽限槽位」那一档，
    //    否则宽限槽位永远空着（接进来就又会被拨号路径挤掉）。
    const dialLimit = this.replaceEnabled ? HARD_PEER_LIMIT : MAX_PEERS
    if (this.conns.size >= dialLimit) return

    // 3) 拨号超时判定（连上之前 hyperswarm 不给事件，只能靠超时）
    for (const c of this.candidates.values()) {
      if (!c.dialing) continue
      if (now - c.dialAt <= CANDIDATE_DIAL_TIMEOUT_MS) continue
      c.dialing = false
      this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
      // 这次拨号没有带来连接 -> 不能算「我拨的」，把标记撤掉
      this.dialedPks.delete(c.pk.toString('hex'))
      this._leaveSwarmPeer(c.pk)
    }

    // 4) 选目标：自报 hop 严格小于我自己的 hop 才值得拨
    //    （hop 严格递减是「不可能成环」的唯一保证，所以选举仍由真实 STATE 决定）
    //
    //    步骤 3：在满足 hop 约束的候选里，**优先选「还有空位」的**。
    //    理由：拨过去就被拒（满员）等于白拨；拨到有空位的节点才能真的进网。
    //
    //    步骤 4（hop 约束改造）：原来的判据是 `c.hop + 1 < myHop`，
    //    即「候选要比我**近两跳**以上」才拨 —— 比「我选它做上游」的必要条件
    //    （c.hop < myHop）**多留了一跳余量**。放宽模式改成 `c.hop < myHop`：
    //    放行「恰好比我近一跳」的候选（那正是天然的父节点）。
    //    选它做上游后我的 hop = c.hop + 1 <= myHop（hop 不增），
    //    父边仍然是 child.hop > parent.hop 严格递减 -> 不会成环。
    const myHop = this.hop
    const relaxHop = this.hopDialRelaxed
    let best = null
    let bestHasRoom = false
    // 诊断：候选池里「有空位但被 hop 约束挡住」的数量 ——
    // 用来量化 hop 约束对「空闲叶子可用性」的代价。
    let roomBlocked = 0
    for (const c of this.candidates.values()) {
      if (c.dialing) continue
      if (c.attempts >= CANDIDATE_MAX_ATTEMPTS) continue
      if (c.hop === HOP_UNKNOWN) continue
      const ok = relaxHop ? c.hop < myHop : c.hop + 1 < myHop
      if (!ok) {
        if (c.freeSlots > 0) roomBlocked += 1
        continue
      }
      // 只因为「放宽余量」才被放行的候选（严格模式下这一类一个都进不来）
      if (relaxHop && !(c.hop + 1 < myHop)) this.stats.dialHopRelaxedAdmit += 1
      const hasRoom = c.freeSlots > 0
      if (!best) {
        best = c
        bestHasRoom = hasRoom
        continue
      }
      // 优先「有空位」；都有/都没有空位时按 hop 最小、再按更早拿到。
      if (hasRoom && !bestHasRoom) {
        best = c
        bestHasRoom = true
      } else if (hasRoom === bestHasRoom && (c.hop < best.hop || (c.hop === best.hop && c.at < best.at))) {
        best = c
      }
    }
    this.stats.candRoomBlockedByHop += roomBlocked
    if (!best) return
    if (bestHasRoom) this.stats.dialPreferFree += 1
    else this.stats.dialFallbackFull += 1

    best.dialing = true
    best.attempts += 1
    best.dialAt = now
    this.stats.candidateDials += 1
    // 记账口径：`candidateDials`（发起过几次）=
    //   `candidateDialOk`（连上了）+ `candidateDialFail`（明确失败）
    //   + `candidateDialPending`（还在等，尚未有结论）。
    // pending 在「连上 / 超时失败 / 放弃拨号」三种收口时各减 1。
    this.stats.candidateDialPending += 1
    // 先记下「这个 publicKey 是我主动拨的」，后面对端连上来时
    // `_attach` 才能把这条连接标成 `dialedByMe`（区别于「只是当过候选」）。
    this.dialedPks.add(best.pk.toString('hex'))
    try {
      // 复用 hyperswarm 的连接管理：它自带去重 / 优先级 / 重连 / 错误处理，
      // 不会出现「同一对 peer 两条连接」。
      //
      // 注意（别把账算在 hyperswarm 头上）：hyperswarm 的 explicit peer 是
      // **绕过它自己的 `_withinMaxPeers` 因子**的（`_shouldConnectExplicit`），
      // 所以「连上了几个」这个上限是**本项目**在 `_attach` 里把关的 ——
      // 超了会挤掉一条既有连接（`_pickVictim`）。
      // 正因为如此，这里必须自己先卡 `conns.size < MAX_PEERS`：
      // 否则新连接会把别人挤下线，白抖一轮既有拓扑。
      this.swarm.joinPeer(best.pk)
    } catch (err) {
      best.dialing = false
      this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
      this.dialedPks.delete(best.pk.toString('hex'))
      this.emit('conn-error', err)
    }
  }

  /** 候选变成了真实连接：出池，并撤掉 hypersarm 的 explicit 标记 */
  _noteCandidateConnected(pk) {
    if (!pk) return
    const key = pk.toString('hex')
    const c = this.candidates.get(key)
    if (!c) return
    this.candidates.delete(key)
    this.stats.candidatesConnected += 1
    // 标记这条连接的对端**曾经作为候选**出现在我的池子里：
    // 后面它如果被选成上游 / 下游，就能证明候选交换真的接进了转发树，
    // 而不只是多了一条传输层连接。
    // ⚠️ 这**不等于**「这条连接是我主动拨的」—— 那要看 `dialedByMe`。
    const conn = this.peerByPub.get(key)
    const peer = conn ? this.peers.get(conn) : null
    if (peer) peer.wasCandidate = true
    // 「拨号成功」用**更严格**的口径：这条连接必须是我拨号等来的（`dialedByMe`）。
    // 如果拨号早已超时、这次是靠常规 DHT 发现连上的，就不算拨号成功，
    // pending 也不在这里收口（超时那次已经按失败收过了）。
    if (c.dialing) {
      if (peer && peer.dialedByMe) this.stats.candidateDialOk += 1
      else this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
    }
    // 连接已经建立，不需要 hyperswarm 再为它持续重试
    this._leaveSwarmPeer(pk)
  }

  /** 从候选池里移除一个候选，并撤掉 hypersarm 的 explicit 标记 */
  _dropCandidate(key, reason) {
    const c = this.candidates.get(key)
    if (!c) return
    this.candidates.delete(key)
    // 还在拨号中的候选被移出池 -> 这次拨号不会有结果了，按「失败」收口，
    // 否则 `candidateDialPending` 会永久悬挂（记账恒等式就不成立了）。
    if (c.dialing) {
      c.dialing = false
      this.stats.candidateDialFail += 1
      this.stats.candidateDialPending = Math.max(0, this.stats.candidateDialPending - 1)
      this.dialedPks.delete(key)
    }
    this._leaveSwarmPeer(c.pk)
    if (reason === 'expired') this.stats.candidatesExpired += 1
    else this.stats.candidatesDropped += 1
  }

  /** 撤掉 hyperswarm 的 explicit peer 标记（不关连接，只是别让它一直重试） */
  _leaveSwarmPeer(pk) {
    if (!this.swarm || !pk) return
    try {
      this.swarm.leavePeer(pk)
    } catch {
      /* ignore */
    }
  }

  /** 清空候选池（掉线 / 停机时用；同时撤掉所有 explicit 标记） */
  _clearCandidates() {
    for (const key of [...this.candidates.keys()]) this._dropCandidate(key, 'cleared')
    this.candidates.clear()
    // 「我拨的」这份名单也要清：留着会让后面**靠常规 DHT 发现**连回来的
    // peer 被误记成主动拨号成果。
    this.dialedPks.clear()
  }

  /** DHT 状态快照：排查建连问题时用。 */
  diagnostics() {
    const dht = this.dht
    const addr = (sock) => {
      if (!sock) return null
      const a = sock.address()
      return a ? { host: a.address, port: a.port } : null
    }
    return {
      firewalled: dht ? dht.firewalled : null,
      ephemeral: dht ? dht.ephemeral : null,
      natHost: dht ? dht.host : null,
      natPort: dht ? dht.port : null,
      remoteAddress: dht ? dht.remoteAddress() : null,
      serverSocket: dht ? addr(dht.io.serverSocket) : null,
      clientSocket: dht ? addr(dht.io.clientSocket) : null,
      punches: dht ? dht.stats.punches : 0,
      bootstrapped: dht ? dht.bootstrapped : false,
      swarmPeers: this.swarm ? this.swarm.peers.size : 0,
      conns: this.conns.size,
      // 转发相关
      role: this.role,
      selfSeq: this.selfSeq,
      recvHigh: this.recvHigh,
      outSeq: this.outSeq,
      cacheSize: this.cache.size,
      children: this.children.size,
      hasParent: !!this.parent,
      hop: this.hop,
      relations: this.mediaRelations(),
      seqHasHoles: this.seqHasHoles,
      peerStates: [...this.peers.values()].map((p) => ({
        id: p.id ? p.id.toString('hex') : null,
        pk: p.pk ? p.pk.toString('hex') : null,
        seq: p.seq,
        seqKind: p.seqKind,
        parentId: p.parentId ? p.parentId.toString('hex') : null,
        role: p.role,
        hop: p.hop,
        pongSeen: p.pongSeen,
        rtt: p.rtt,
        lastSeen: p.at,
        /** per-peer 线缆字节（收/发），用于界面上的每节点带宽统计 */
        bytesIn: p.bytesIn || 0,
        bytesOut: p.bytesOut || 0,
        /** 是否已经完成状态交换（true = 媒体关系已建立；false = 还在握手） */
        stateSeen: !!p.stateSeen,
        /** 这条连接是不是「先当候选、后连上」的 */
        wasCandidate: !!p.wasCandidate,
        /** 这条连接是不是「我主动拨号」发起的（更严格口径） */
        dialedByMe: !!p.dialedByMe,
      })),
      // 候选人池（阶段二）：pool 是池子大小，items 是池子里的候选明细
      candidates: {
        enabled: this.candidateExchange,
        pool: this.candidates.size,
        items: [...this.candidates.values()].map((c) => ({
          pk: c.pk.toString('hex'),
          appPeerId: c.appPeerId ? c.appPeerId.toString('hex') : null,
          hop: c.hop,
          role: c.role,
          relation: c.relation,
          age: Date.now() - c.at,
          attempts: c.attempts,
          dialing: c.dialing,
        })),
      },
      stats: { ...this.stats },
    }
  }

  _onConnection(conn, peerInfo) {
    const peer = this._attach(conn, peerInfo)
    // 连接建立了：候选池里如果有它，说明这个候选已经变成真实 peer 了
    if (peer) this._noteCandidateConnected(peer.pk)
    // 「建连」时刻：从「发现」到「连接建立」这一段的耗时就是诊断重点
    if (this.diag && this.roomDiag) {
      const pk = peer && peer.pk ? Buffer.from(peer.pk).toString('hex') : null
      this.roomDiag.noteConnected(pk)
    }
  }

  /**
   * 取对端的 hyperswarm publicKey（32 字节）。
   *
   * 入站连接和出站连接都能拿到：
   *  - 入站：hyperswarm 的 `_handleServerConnection` 用 `conn.remotePublicKey` 建 PeerInfo；
   *  - 出站：`swarm.on('connection', (conn, peerInfo))` 的 peerInfo.publicKey。
   * 两条路都拿不到时返回 null（这种 peer 不参与候选交换）。
   */
  _peerPublicKey(conn, peerInfo) {
    const raw =
      peerInfo && peerInfo.publicKey ? peerInfo.publicKey : conn ? conn.remotePublicKey : null
    if (!raw || raw.length !== 32) return null
    return Buffer.from(raw)
  }

  /**
   * 接管一条连接：独立解析器、独立状态、加入 peer 表。
   * 单独拆出来是为了能脱离 hyperswarm 做确定性的转发测试。
   */
  _attach(conn, peerInfo) {
    if (this._closed) {
      this._guardConnError(conn)
      try { conn.destroy() } catch { /* ignore */ }
      return null
    }
    // ── 连接数上限 ──
    //
    // 对照组（replaceEnabled = false）：与步骤 2 之前**完全一致**——
    // 一到 MAX_PEERS 就立刻踢掉一个「既不是上游也不是下游」的连接。
    //
    // 实验组（replaceEnabled = true）：替换策略
    //   - 满员（= MAX_PEERS）时**先收进宽限槽位**，等对端状态到了再裁决踢谁
    //     （对端有没有 init、它有没有下游，这时候都还不知道，这时候踢人是瞎踢）；
    //   - 硬上限（= HARD_PEER_LIMIT）还满 -> 要么替换掉一个「无 children 的叶子」，
    //     要么（冷却期内 / 没有合适 victim）拒接，但**先给对方一份 peer 列表**。
    let pendingAttach = false
    let needsSettle = false
    if (this.replaceEnabled) {
      if (this.conns.size >= HARD_PEER_LIMIT) {
        const decision = this._decideAdmission(conn)
        if (decision.action === 'reject') {
          // 拒接：先把 peer 列表给对方（它可以去别处找位置），再断开。
          // 断开要**延后**一点：直接 destroy 会把刚写进去的候选帧丢掉，
          // 对方就变成「只知道该去哪、却没拿到名单」。
          this._sendCandidatesTo(conn)
          this.stats.attachRejected += 1
          this._recordEvict(conn, 'reject')
          this._destroySoon(conn)
          return null
        }
        // action === 'replace'：_performReplace 已经腾好位
      } else if (this.conns.size >= MAX_PEERS) {
        // 宽限槽位：先收着，等对端状态到了再裁决要不要为了它踢掉一个叶子
        needsSettle = true
        this.stats.pendingAttachGrace += 1
      }
      // replace 模式下所有接入都进入「待定连接窗口」：
      // 握手没完成（一直没发状态）的连接会白占位置，窗口到期就回收。
      pendingAttach = true
      this.stats.pendingAttachAdmitted += 1
    } else if (this.conns.size >= MAX_PEERS) {
      const victim = this._pickVictim()
      if (victim) {
        this.logger_debug(`p2p peer limit hit, dropping ${victim}`)
        this.stats.evicted += 1
        this._recordEvict(victim, 'evict')
        this._markClose(victim, 'evict')
        try { victim.destroy() } catch { /* ignore */ }
      } else {
        this.stats.attachRejected += 1
        this._recordEvict(conn, 'reject')
        this._guardConnError(conn)
        try { conn.destroy() } catch { /* ignore */ }
        return null
      }
    }

    this.conns.add(conn)
    this.stats.attachTotal += 1
    this.stats.pendingNow += 1
    /** 对端的 hyperswarm publicKey（32 字节）：候选交换就靠它让对方拨号 */
    const pk = this._peerPublicKey(conn, peerInfo)
    this.peers.set(conn, {
      id: null,
      pk,
      seq: 0,
      parentId: null,
      role: 'peer',
      hop: HOP_UNKNOWN,
      /** 对端自报序号的性质：0 = 连续进度，1 = bootstrap 水位（其下可能有洞） */
      seqKind: 0,
      /** 最近一次收到该对端**任何**帧的时刻（保活超时判定用） */
      at: Date.now(),
      /** 最近一次发出保活请求的时刻（0 = 没有未应答的保活） */
      pingAt: 0,
      /** 最近一次保活请求的 nonce（用来对 PONG） */
      pingNonce: null,
      /** 对端是否回应过保活（回应过才说明它支持这套协议，才允许超时回收） */
      pongSeen: false,
      /** 最近一次保活往返时延（ms） */
      rtt: 0,
      /** 对方的包序号连续几轮保活没动过（用于判断「卡住了，可以主动补」） */
      seqStuckRounds: 0,
      /** 上一轮看到的对方包序号（用来判断它有没有在推进） */
      lastSeqSeen: 0,
      /** 主动补齐已经推到的最大序号（避免重复推同一段） */
      fillPushedThrough: 0,
      /** 这条连接的对端是否**曾经作为候选**出现在我的候选池里（不代表是我拨的） */
      wasCandidate: false,
      /**
       * 这条连接是不是**我主动拨号**发起的。
       *
       * 口径：`dialedPks` 里登记着「我正在等这个 publicKey 连上来」，
       * 连接建立时消费掉一次（一次性归因）。
       * 残留归属歧义：拨号窗口内对方也可能**自己**发现了对方而反向连过来，
       * 这时会被算成「我拨的」——属于保守偏向（在拨号窗口内的连接都归我）。
       */
      dialedByMe: !!(pk && this.dialedPks.has(pk.toString('hex'))),
      /** 接入时刻（诊断：待定窗口时长、被踢时的连接年龄） */
      attachedAt: Date.now(),
      /** 是否已经收到过对端的状态（STATE / PING / PONG 任一） */
      stateSeen: false,
      /** 我从它收到的媒体帧数（它对我有无数据贡献） */
      mediaFrom: 0,
      /** 我转发给它的媒体帧数（它对我有无转发价值） */
      mediaTo: 0,
      /**
       * 这条连接上累计的**线缆字节**（收/发各一份，含 14 字节帧头）。
       *
       * 为什么按「线缆字节」记而不是载荷字节：出站是 conn.write(frame)，
       * frame.byteLength 本身就含帧头；入站如果不加帧头，两边口径就不一致
       * （差 14 字节/帧，长时间累积会明显偏低）。带宽统计必须两边同口径。
       */
      bytesIn: 0,
      bytesOut: 0,
      /** 是否已经从它拿到过 init/bootstrap */
      initSeen: false,
      /** 对端自报：它手上有没有 init（它缺不缺数据） */
      peerHasInit: false,
      /** 对端自报：它支持扩展字段（children 计数可信） */
      extSupported: false,
      /** 对端自报的下游数量（-1 = 未知；只有「已知为 0」才当成叶子） */
      childrenReported: -1,
      /** 步骤 3：对端自报它支持容量通告 */
      capacitySupported: false,
      /** 步骤 3：对端自报的剩余槽位（-1 = 未知） */
      freeSlots: -1,
      /** 步骤 4：对端自报的祖先集合（256 位 Bloom，null = 未知/不支持） */
      ancestorBloom: null,
      /** 步骤 4：对端是否支持祖先集合扩展 */
      ancestorsSupported: false,
      /** 步骤 5：对端自报的**精确**祖先集合（每项 4 字节指纹），null = 未知/不支持 */
      ancestorSet: null,
      /** 第四轮 P1b：对端是否支持「父边两阶段提交」（默认 false = 不支持） */
      proposalSupported: false,
      /** 第四轮 P1b：对端自报的祖先链版本（-1 = 未知） */
      chainVersion: -1,
      /** 待定连接：已接入、还没拿到对端状态 */
      pendingAttach: pendingAttach,
      /** 需要在状态到达后做替换裁决（宽限槽位里的新人） */
      needsSettle,
      /** 连接关闭的原因（诊断：evict / timeout / transport / stop），null = 未标记 */
      closeReason: null,
      order: ++connOrder,
      parser: new FrameParser(),
    })
    this.stats.peers = this.conns.size
    this.emit('peer', { conn, peerInfo })
    if (pk) this.peerByPub.set(pk.toString('hex'), conn)
    // 回位命中：这条连接是我「被替换之后」主动拨回来的 -> 覆盖总量有机会增加
    if (pk && this.replacementQueue.length) {
      const key = pk.toString('hex')
      const idx = this.replacementQueue.findIndex((t) => t.pk.toString('hex') === key)
      if (idx >= 0) {
        this.replacementQueue.splice(idx, 1)
        this.stats.replacementReturns += 1
      }
    }
    // 「我拨的」这个归因只兑现一次：同一条 publicKey 之后重连（走 DHT 常规发现）
    // 不该继续被算成主动拨号的成果。
    if (pk && this.dialedPks.has(pk.toString('hex'))) this.dialedPks.delete(pk.toString('hex'))

    const peer = this.peers.get(conn)
    peer.parser = new FrameParser()

    conn.on('data', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      const frames = peer.parser.push(buf)
      for (const f of frames) {
        // 任何入站帧都算「对端还活着」
        peer.at = Date.now()
        // per-peer 线缆字节：帧头 + 载荷（与出站 frame.byteLength 同口径）
        peer.bytesIn += FRAME_HEADER + f.payload.byteLength
        this.stats.bytesIn += f.payload.byteLength
        this.stats.framesIn += 1
        try {
          this._handleFrame(conn, f)
        } catch (err) {
          this.emit('conn-error', err)
        }
      }
    })

    conn.on('close', () => {
      this.conns.delete(conn)
      this.peers.delete(conn)
      // 诊断：这条连接在「拿到对端状态」之前就断了 -> 待定连接掉线
      const closeReason = (peer && peer.closeReason) || 'transport'
      this.stats.closedByReason = this.stats.closedByReason || {}
      this.stats.closedByReason[closeReason] = (this.stats.closedByReason[closeReason] || 0) + 1
      if (peer && !peer.stateSeen) {
        if (this.stats.pendingNow > 0) this.stats.pendingNow -= 1
        this.stats.pendingStateLost += 1
        this.stats.pendingLostByReason = this.stats.pendingLostByReason || {}
        this.stats.pendingLostByReason[closeReason] = (this.stats.pendingLostByReason[closeReason] || 0) + 1
      }
      if (peer.pk) this.peerByPub.delete(peer.pk.toString('hex'))
      if (this.parent === conn) {
        // 上游断了 -> 我在树里的位置作废。
        // 记下断链时刻：**对照与实验两组用同一套口径**量化「恢复延迟」
        // （对照组 = 重新选举的恢复；实验组 = 本地提升冗余边的恢复）。
        this._parentLostAt = Date.now()
        // P4：冗余父边还在（连接没断）-> **本地零等待提升**，不重新选举。
        // 这条边早就经过批准流程（root 模式下主播批准过），
        // 所以提升之后「活边 ⊆ 主播候选边」依然成立。
        if (this.multiParent && this.secondaryParent && this.conns.has(this.secondaryParent)) {
          this._promoteSecondaryParent()
        } else {
          // 没有可提升的冗余边 -> 走原来的重新选举路径。
          // hop 必须一起清成 HOP_UNKNOWN，否则「只接受更近的上游」的规则
          // 会让这个 peer 再也选不到新上游（永远没有比旧 hop 更近的了）。
          this.parent = null
          this.parentPeerId = null
          this.hop = HOP_UNKNOWN
          this._electParent()
        }
      }
      if (this.secondaryParent === conn) {
        // 冗余父边断了：只是少了一条备份（主干还在）-> 主干不动。
        this.secondaryParent = null
        this.secondaryParentPeerId = null
        this.stats.multiParentSecondaryLost += 1
        this._refreshAncestorBloom()
        this._refreshAncestorSet()
        this._broadcastChainChange()
      }
      this.children.delete(conn)
      this.pendingBootstrap.delete(conn)
      // 连接没了，之前基于它的计数归零集合也清掉（避免集合无限增长）
      this.candidateUpstreamConns.delete(conn)
      this.dialedUpstreamConns.delete(conn)
      this.candidateDownstreamConns.delete(conn)
      this.stats.peers = this.conns.size
      this.emit('peer-closed', peerInfo)
    })

    conn.on('error', (err) => this.emit('conn-error', err))

    // 先把自己的状态告诉对端：对端据此决定谁做上游
    this._sendState(conn)
    // 新接入的 peer 不知道水位线 -> 主动要一次 init（带退避）。
    // 不主动要就只能等缺口超时（4 s），而且没有缺口时永远不会发。
    this._maybeRequestInit()
    return peer
  }

  /** 连接数超限时挑一个「最没用」的连接踢掉 */
  _pickVictim() {
    const candidates = [...this.conns].filter((c) => {
      if (c === this.parent || this.children.has(c)) return false
      // 主播的连接不能踢：主播是整个房间唯一的数据源，
      // 把它踢掉等于让房间失去数据源（30 peer 实测里出现过主播被挤下线、
      // 全员拿不到数据的情况）。
      const p = this.peers.get(c)
      if (p && p.role === 'pub') return false
      return true
    })
    if (candidates.length === 0) return null
    // 诊断：本次裁决时可选的 victim 有几个（= 除了 parent/children/pub 之外还有多少连接）
    this.stats.victimEligible = candidates.length
    // 踢「最没用」的：已经选了别的上游（对我来说是冗余路径）的先踢，
    // 其中离主播最远的（hop 大）优先；**还没发过 STATE 的（hop 未知）最后踢**——
    // 它可能马上就要进树，先踢它等于把刚建好的连接全抖掉。
    const hopKey = (c) => {
      const p = this.peers.get(c)
      return p && p.hop !== HOP_UNKNOWN ? p.hop : Number.MAX_SAFE_INTEGER
    }
    candidates.sort((a, b) => {
      const ka = hopKey(a)
      const kb = hopKey(b)
      if (ka !== kb) return kb - ka // hop 大的（离主播更远的）先踢，未知的排最后
      const pa = this.peers.get(a)
      const pb = this.peers.get(b)
      return (pa ? pa.seq : 0) - (pb ? pb.seq : 0)
    })
    return candidates[0]
  }

  // ── 步骤 2：替换策略 ────────────────────────────────────────────
  //
  // 目标（用户口径）：中间层 peer 满员时，让**缺数据的新 peer**挤掉一个
  // 「老而稳、有数据」的 peer，让位置流动；替换不能无限持续（30 s 冷却）；
  // 冷却期内再来新 peer 不踢人，只给它一份 peer 列表；
  // 被踢者要能**回位**（否则覆盖总量不增）。

  /** 替换冷却是否还在生效（本节点刚替换过） */
  _replaceCooldownActive() {
    if (!this.replaceEnabled) return false
    if (this.replaceCooldownMs <= 0) return false // 0 = 关掉这个限流阀
    return this.lastReplaceAt > 0 && Date.now() - this.lastReplaceAt < this.replaceCooldownMs
  }

  /** 自我冷却是否还在生效（我刚被别人替换过） */
  _replacedCooldownActive() {
    if (!this.replaceEnabled) return false
    if (this.replacedCooldownMs <= 0) return false // 0 = 关掉自我冷却
    return this.replacedCooldownUntil > Date.now()
  }

  /**
   * 满员时的准入裁决：替换掉一个「无 children 的叶子」，还是拒接。
   *
   * @param {object} conn 新来的连接（还没进 conns 表）
   * @returns {{action:'replace'|'reject', reason?:string}}
   */
  _decideAdmission(conn) {
    // 替换冷却：本节点刚替换过 -> 不再替换，只给 peer 列表
    if (this._replaceCooldownActive()) {
      this.stats.replaceCooldownSkip += 1
      return { action: 'reject', reason: 'cooldown' }
    }
    // 自我冷却：我刚被别人替换过 -> 不挤别人（避免一次替换连锁放大）
    if (this._replacedCooldownActive()) {
      this.stats.replaceSelfCooldownSkip += 1
      return { action: 'reject', reason: 'self-cooldown' }
    }
    const victim = this._pickReplaceVictim(conn)
    if (!victim) {
      this.stats.replaceNoVictim += 1
      return { action: 'reject', reason: 'no-victim' }
    }
    this._performReplace(victim, 'admission')
    return { action: 'replace', reason: 'admission' }
  }

  /**
   * 挑一个「可以踢」的连接来腾位（步骤 2）。
   *
   * 判据比 `_pickVictim` 严格：
   *  - 不能是我的上游 / 下游 / 主播（踢了会断数据路径）；
   *  - **必须是对端自报「没有下游」的叶子**：踢一个自己有下游的 peer，
   *    等于把别人的数据路径剪断（150 peer 实测：19% 的被踢者其实有下游，
   *    children 1~6）。对端不支持扩展字段 -> children 未知 -> 保守起见不踢；
   *  - 本地观测到的下游数 > 0 的也不踢（这是下界，比自报更保守）。
   *
   * 排序：hop 大的（离主播更远的）先踢；同 hop 时「有内容」的先踢
   * （它能自产，踢它对网络的数据存量损失小，腾出的位置才能给缺数据的新人）。
   *
   * @param {object} [exclude] 不能被选中的人（新人自己）
   */
  _pickReplaceVictim(exclude) {
    const leaves = []
    const others = []
    for (const c of this.conns) {
      if (exclude && c === exclude) continue
      if (c === this.parent) continue
      if (this.children.has(c)) continue
      const p = this.peers.get(c)
      if (!p) continue
      if (p.role === 'pub') continue
      if (p.pendingAttach) continue // 还没裁决的新人不动
      // 叶子：对端自报 children == 0，且我本地观测到的下游数也是 0。
      // children 未知（旧版 peer / 没扩展字段）-> **不算叶子**：
      // 严格模式下不踢；放宽模式下进「次优」池。
      const known = !!p.extSupported
      const isLeaf = known && p.childrenReported === 0 && this._observedChildren(p) === 0
      if (isLeaf) {
        leaves.push(c)
      } else if (this.replaceRelaxVictim) {
        others.push(c)
      }
    }
    const relaxed = leaves.length === 0 && others.length > 0
    if (relaxed) this.stats.replaceRelaxedNoLeaf += 1
    const candidates = leaves.length ? leaves : (this.replaceRelaxVictim ? others : [])
    if (!candidates.length) return null
    const hopScore = (p) => (p && p.hop !== HOP_UNKNOWN ? p.hop : Number.MAX_SAFE_INTEGER)
    const contentScore = (p) => (p && (p.initSeen || p.mediaFrom > 0) ? 1 : 0)
    const childrenScore = (p) => (p ? this._observedChildren(p) : 0)
    candidates.sort((a, b) => {
      const pa = this.peers.get(a)
      const pb = this.peers.get(b)
      if (relaxed) {
        // 次优目标的排序（放宽模式）：
        //  1) 先踢「下游最少」的 —— 剪断别人的路最少；
        //  2) 再踢 hop 大的（离主播更远的）；
        //  3) 再踢「有内容」的（它能自产，踢它对网络的数据存量损失小）；
        //  4) 最后按接入序号（老的先踢）。
        const na = childrenScore(pa)
        const nb = childrenScore(pb)
        if (na !== nb) return na - nb
      }
      const ka = hopScore(pa)
      const kb = hopScore(pb)
      if (ka !== kb) return kb - ka
      const ca = contentScore(pa)
      const cb = contentScore(pb)
      if (ca !== cb) return cb - ca
      return (pa ? pa.seq : 0) - (pb ? pb.seq : 0)
    })
    const victim = candidates[0]
    if (relaxed) {
      this.stats.replaceRelaxedVictim += 1
      const vp = this.peers.get(victim)
      if (vp && vp.extSupported && vp.childrenReported > 0) {
        this.stats.replaceRelaxedVictimHasChildren += 1
      }
    }
    return victim
  }

  /** 我能观测到的「它有多少下游」（下界：只有直连 peer 里选它做上游的才算） */
  _observedChildren(p) {
    if (!p || !p.id) return 0
    const idHex = p.id.toString('hex')
    let n = 0
    for (const q of this.peers.values()) {
      if (q.parentId && q.parentId.toString('hex') === idHex) n += 1
    }
    return n
  }

  /**
   * 执行一次替换：踢掉 victim，给新人腾位。
   *
   * 顺序很重要：
   *  1) 先把 FRAME_REPLACE 写出去（告诉 victim「你被替换了，去回位」）；
   *  2) 再把连接数降下来；
   *  3) **延后**真正 destroy —— 直接 destroy 会把还在缓冲里的帧丢掉，
   *     帧被截断 = 被踢者收不到回位通知，回位机制就废了。
   *
   * @param {object} conn 被踢的连接
   * @param {'admission'|'newcomer'} reason 触发来源（记账用）
   */
  _performReplace(conn, reason) {
    const vp = this.peers.get(conn)
    // 1) 先发替换通知
    this._writeFrame(conn, FRAME_REPLACE, 0, this.selfSeq, this._replacePayload())
    // 2) 连接数立刻降下来（真正断开延后到帧 flush 之后）
    this.conns.delete(conn)
    this.stats.peers = this.conns.size
    // 3) 记账
    this.stats.replaces += 1
    if (reason === 'newcomer') this.stats.replacesByNewcomer += 1
    else this.stats.replacesByAdmission += 1
    this.stats.evicted += 1
    if (vp && (vp.initSeen || vp.mediaFrom > 0)) this.stats.replaceVictimHasContent += 1
    this._recordEvict(conn, 'replace')
    this._markClose(conn, 'evict')
    this.lastReplaceAt = Date.now()
    this._destroySoon(conn)
  }

  /**
   * 延后断开：给刚写出去的帧留出 flush 时间。
   *
   * 直接 `destroy()` 会把还在缓冲里的数据丢掉——帧被截断的话，
   * 被踢者收不到回位通知、被拒者拿不到 peer 名单，这两种机制就都废了。
   */
  _destroySoon(conn, ms = 80) {
    this._guardConnError(conn)
    setTimeout(() => {
      try { conn.destroy() } catch { /* ignore */ }
    }, ms)
  }

  /**
   * 给「还没来得及挂正常 error 处理」的连接补一个空 error 监听器。
   *
   * 为什么必须加：streamx 在 `emit('error')` 时如果没有任何监听器会直接抛，
   * 进程当场退出（实测 2026-12-26：替换策略的拒接路径把对端踢掉后，
   * 对端重置连接 -> rawStream ECONNRESET -> secret-stream 转发成 'error'
   * -> 没有监听器 -> 整个测试进程崩溃，第 3 批就被打断）。
   *
   * 空监听器不吞掉正常连接的报错：正常连接另外还挂了
   * `conn.on('error', ...)` 转发成 'conn-error' 事件。
   */
  _guardConnError(conn) {
    if (!conn || typeof conn.on !== 'function') return
    if (conn.__errorGuarded) return
    conn.__errorGuarded = true
    conn.on('error', () => { /* 早期销毁的连接：错误已无意义，忽略 */ })
  }

  /** 替换帧载荷：flags(1) | killerPeerId(8) | killerPublicKey(32) | candCount(1) | cand × 32 */
  _replacePayload() {
    const cands = []
    for (const c of this.candidates.values()) {
      if (cands.length >= REPLACE_CAND_MAX) break
      cands.push(c.pk)
    }
    const payload = Buffer.alloc(REPLACE_PAYLOAD_LEN + cands.length * 32)
    payload[0] = (this._initSeen ? REPLACE_FLAG_HAS_INIT : 0) | REPLACE_FLAG_EXT
    this.peerId.copy(payload, 1)
    const myPk =
      this.swarm && this.swarm.keyPair && this.swarm.keyPair.publicKey
        ? Buffer.from(this.swarm.keyPair.publicKey)
        : null
    if (myPk && myPk.length === 32) myPk.copy(payload, 9)
    payload[REPLACE_PAYLOAD_LEN - 1] = cands.length
    for (let i = 0; i < cands.length; i++) cands[i].copy(payload, REPLACE_PAYLOAD_LEN + i * 32)
    return payload
  }

  /**
   * 宽限槽位里的新人到齐了状态 -> 裁决要不要为了它踢掉一个叶子（步骤 2）。
   *
   * 前提（不满足就不换人，换了也换不出数据）：
   *  - 新人确实缺数据：它自报还没有 init；
   *  - 我自己有内容可给：selfSeq > 0 且我已经拿到过 init。
   */
  _settlePendingAttach(conn, peer) {
    if (!this.replaceEnabled) return
    if (!peer) return
    if (peer.peerHasInit) {
      this.stats.replaceSkipNotNeedy += 1
      return
    }
    if (!(this._initSeen && this.selfSeq > 0)) {
      this.stats.replaceSkipNoContent += 1
      return
    }
    if (this._replaceCooldownActive()) {
      this.stats.replaceCooldownSkip += 1
      return
    }
    if (this._replacedCooldownActive()) {
      this.stats.replaceSelfCooldownSkip += 1
      return
    }
    const victim = this._pickReplaceVictim(conn)
    if (!victim) {
      this.stats.replaceNoVictim += 1
      return
    }
    this._performReplace(victim, 'newcomer')
  }

  /** 把我的媒体关系 peer 通告给**某一个**对端（哪怕它还没进 conns 表） */
  _sendCandidatesTo(conn) {
    if (!this.candidateExchange) return false
    const list = this._relationCandidates()
    if (!list.length) return false
    const payload = this._encodeCandidates(list)
    const frame = encodeFrame(FRAME_CANDIDATES, this._candidateFrameFlags(), 0, payload)
    try {
      conn.write(frame)
      this.stats.bytesOut += frame.byteLength
      this.stats.framesOut += 1
      this.stats.candidatesSent += 1
      this.stats.candidatesSentItems += payload[0]
      return true
    } catch (err) {
      this.emit('conn-error', err)
      return false
    }
  }

  /**
   * 收到替换帧：我被踢了 -> 进入回位队列 + 自我冷却（不主动挤别人）。
   *
   * 没有这一帧的话，被踢者只会「断线重连」回到一个已经被占的位置，
   * 覆盖总量不增；而它马上回来挤别人，churn 反而更严重。
   */
  _handleReplace(conn, payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    this.stats.replacedCount += 1
    const now = Date.now()
    this.replacedAt = now
    this.replacedCooldownUntil = now + this.replacedCooldownMs
    if (buf.length < REPLACE_PAYLOAD_LEN) return
    // 回位目标：替换者捎带的候选 + 替换者本身
    const candCount = buf[REPLACE_PAYLOAD_LEN - 1]
    for (let i = 0; i < candCount; i++) {
      const off = REPLACE_PAYLOAD_LEN + i * 32
      if (buf.length < off + 32) break
      this._enqueueReplacementTarget(Buffer.from(buf.subarray(off, off + 32)))
    }
    const killerPk = buf.subarray(9, 41)
    if (killerPk.length === 32 && killerPk.some((b) => b !== 0)) {
      this._enqueueReplacementTarget(Buffer.from(killerPk))
    }
  }

  /** 把一个目标放进回位队列（去重） */
  _enqueueReplacementTarget(pk) {
    if (!pk || pk.length !== 32) return
    const key = pk.toString('hex')
    if (this.peerByPub.has(key)) return // 已经连上了
    if (this.replacementQueue.some((t) => t.pk.toString('hex') === key)) return
    this.replacementQueue.push({ pk, at: Date.now(), attempts: 0, dialing: false, dialAt: 0 })
    this.stats.replacementQueued += 1
  }

  /**
   * 回位拨号：冷却期满后主动拨回位队列里的目标。
   *
   * 为什么单独一条路径（不并入 `_dialCandidates`）：
   * `_dialCandidates` 只拨「hop 严格小于我」的候选（上游选举的约束）；
   * 回位目标是被替换前认识的节点，hop 关系未知，
   * 硬套那条规则就一个都拨不出去 —— 回位必须是「无条件可试」的。
   */
  _dialReplacementTargets() {
    if (!this.replaceEnabled) return
    if (this._closed || this._suspended || !this.swarm) return
    if (this._replacedCooldownActive()) return // 冷却期内不回来挤别人
    if (!this.replacementQueue.length) return
    if (this.conns.size >= HARD_PEER_LIMIT) return
    const now = Date.now()
    for (const t of this.replacementQueue) {
      if (t.dialing) {
        if (now - t.dialAt <= CANDIDATE_DIAL_TIMEOUT_MS) continue
        t.dialing = false // 这次拨号没结果，可以再试
        continue
      }
      if (t.attempts >= REPLACEMENT_MAX_ATTEMPTS) continue
      t.dialing = true
      t.attempts += 1
      t.dialAt = now
      this.dialedPks.add(t.pk.toString('hex'))
      this.stats.replacementDials += 1
      try {
        this.swarm.joinPeer(t.pk)
      } catch (err) {
        t.dialing = false
        this.dialedPks.delete(t.pk.toString('hex'))
        this.emit('conn-error', err)
      }
      return // 一轮只拨一个
    }
  }

  /**
   * 标记一条连接的关闭原因（诊断用，不影响任何逻辑）。
   * @param {object} conn
   * @param {'evict'|'timeout'|'transport'|'stop'} reason
   */
  _markClose(conn, reason) {
    const p = this.peers.get(conn)
    if (p && !p.closeReason) p.closeReason = reason
  }

  /**
   * 记录一次「踢人 / 满员拒接」事件（纯诊断插桩，不参与任何决策）。
   *
   * @param {object} conn 被踢的连接；kind='reject' 时传的是**被拒的新连接**
   * @param {'evict'|'reject'|'replace'} kind
   */
  _recordEvict(conn, kind) {
    const p = this.peers.get(conn)
    const now = Date.now()
    const ev = {
      t: now,
      kind,
      conns: this.conns.size,
      hop: p && p.hop !== HOP_UNKNOWN ? p.hop : null,
      role: p ? p.role : null,
      seq: p ? p.seq : 0,
      ageMs: p ? now - p.attachedAt : null,
      initSeen: !!(p && p.initSeen),
      mediaFrom: p ? p.mediaFrom : 0,
      mediaTo: p ? p.mediaTo : 0,
      wasParent: this.parent === conn,
      wasChild: this.children.has(conn),
      dialedByMe: !!(p && p.dialedByMe),
      peerId: p && p.id ? p.id.toString('hex') : null,
      pk: p && p.pk ? p.pk.toString('hex') : null,
      /** 被踢者的 children 数（在本节点能观测到的**下界**） */
      obsChildren: 0,
    }
    // 只有「我的直连 peer 里、把被踢者选作上游的那些」才可见 -> 观测下界
    ev.obsChildren = this._observedChildren(p)
    // ---- 不可截断的聚合直方图（明细数组会被截断，分布不能靠它）----
    const st = this.stats
    st.evictHopHist = st.evictHopHist || {}
    st.evictHopHist[ev.hop === null ? 'unknown' : String(ev.hop)] =
      (st.evictHopHist[ev.hop === null ? 'unknown' : String(ev.hop)] || 0) + 1
    st.evictKindHist = st.evictKindHist || {}
    st.evictKindHist[kind] = (st.evictKindHist[kind] || 0) + 1
    st.evictWithInit = (st.evictWithInit || 0) + (ev.initSeen ? 1 : 0)
    st.evictWithMedia = (st.evictWithMedia || 0) + (ev.mediaFrom > 0 ? 1 : 0)
    st.evictLeaf = (st.evictLeaf || 0) + (ev.obsChildren === 0 ? 1 : 0)
    st.evictHasChildren = (st.evictHasChildren || 0) + (ev.obsChildren > 0 ? 1 : 0)
    st.evictInPubTree = (st.evictInPubTree || 0) + (ev.hop !== null && ev.hop > 0 ? 1 : 0)
    st.evictAgeMsTotal = (st.evictAgeMsTotal || 0) + (ev.ageMs || 0)
    if (this.evictEvents.length >= this.EVICT_EVENT_MAX) {
      this.evictEvents.shift()
      this.evictEventsDropped += 1
    }
    this.evictEvents.push(ev)
  }

  logger_debug(msg) {
    this.emit('debug', msg)
  }

  /**
   * 发送「init 段 + 关键帧尾巴」的兜底包给某个 peer。
   * watermark = 这份数据覆盖到的包序号（对端据此把连续序号推进到 watermark）。
   */
  sendBootstrap(conn, bytes, watermark) {
    if (!bytes || bytes.byteLength === 0) return false
    const seq = watermark || this.outSeq
    const ok = this._writeFrame(conn, FRAME_MEDIA, FLAG_BOOTSTRAP, seq, bytes)
    if (ok) this.stats.bootstrapSent += 1
    return ok
  }

  /** 送一份媒体包进补发缓存（带接收时刻，供按时间淘汰） */
  _cachePut(seq, payload) {
    if (this.cache.has(seq)) return
    this.cache.set(seq, Buffer.from(payload))
    this.cacheOrder.push(seq)
    this.cacheTimes.set(seq, Date.now())
    this._pruneCache()
  }

  /** 记录收到过的补发帧序号（只留最近的一批，避免长时间运行内存无限增长） */
  _noteFillSeq(seq) {
    this.fillSeqs.add(seq)
    if (this.fillSeqs.size > 2048) {
      const it = this.fillSeqs.values()
      for (let i = 0; i < 512; i++) {
        const v = it.next()
        if (v.done) break
        this.fillSeqs.delete(v.value)
      }
    }
  }

  /** 写一帧到某条连接 */
  _writeFrame(conn, type, flags, seq, payload) {
    if (!conn || !this.conns.has(conn)) return false
    const frame = encodeFrame(type, flags, seq, payload)
    try {
      conn.write(frame)
      this.stats.bytesOut += frame.byteLength
      // per-peer 线缆字节：frame.byteLength 已含 14 字节帧头
      const peer = this.peers.get(conn)
      if (peer) peer.bytesOut += frame.byteLength
      this.stats.framesOut += 1
      return true
    } catch (err) {
      this.emit('conn-error', err)
      return false
    }
  }

  /**
   * 发送我的状态：最新序号 + 我的 peerId + 我选的 parent + 我的 hop
   *      + flags(1) + children(1)（步骤 2 追加）
   *      + freeSlots(1)（步骤 3 追加）
   *
   * 载荷（21 字节，容量信号关闭时）：peerId(8) | parentId(8) | role(1) | hop(2) | flags(1) | children(1)
   * 载荷（22 字节，容量信号开启时）：上面 + freeSlots(1)
   * 载荷（56 字节，祖先集合开启时 —— 步骤 4 默认开）：上面 + 2 字节保留 + ancestorBloom(32)
   *  - flags bit0 = 我已经拿到过 init（对端据此判断「我缺不缺数据」）
   *  - flags bit1 = 我支持扩展字段（下面的 children 计数可信）
   *  - flags bit2 = 我支持容量通告（下面的 freeSlots 可信）
   *  - flags bit3 = 我支持祖先集合（下面的 ancestorBloom 可信）
   *  - children = 我直连下游的数量（被踢者是不是「叶子」只有它自己知道）
   *  - freeSlots = 我还能接几个 peer（对端据此挑「有空位」的节点）
   *  - ancestorBloom = 我的祖先集合（256 位 Bloom，见 ANCESTOR_BLOOM_BYTES）
   *
   * 向后兼容：旧 peer 发的是 19 字节，读不到 flags/children ->
   * 按「flags=0、children 未知」处理；children 未知时**不当成叶子**（保守）。
   * 同理，读不到 Bloom 的对端（ancestorBloom=null）不参与祖先守卫判定
   * ——「没有祖先信息」不等于「没有祖先」，所以这种情况守卫放行，
   * 但会把 `ancestorBloomSeen` 记为 0，方便报告里区分「守卫生效」与「守卫没数据」。
   */
  _sendState(conn) {
    const ext = this.capacitySignal
    // 步骤 5：精确祖先集合（变长载荷，尾部是 count(1) + count×4 字节指纹）
    // 先重算集合（上游可能刚换了祖先集合），再决定发不发。
    this._refreshAncestorSet()
    const setList = this.ancestorSet && !this.ancestorSetTruncated ? this.ancestorSet : null
    const payloadLen = ANCESTOR_SET_OFFSET + (setList ? 1 + setList.length * ANCESTOR_SET_ENTRY_LEN : 0)
    const payload = Buffer.alloc(payloadLen)
    this.peerId.copy(payload, 0)
    if (this.parentPeerId) this.parentPeerId.copy(payload, 8)
    payload[16] = this.role === 'pub' ? 1 : 0
    payload.writeUInt16BE(this.hop === HOP_UNKNOWN ? HOP_UNKNOWN : this.hop, 17)
    payload[19] =
      (this._initSeen ? 0x01 : 0x00) |
      0x02 |
      (ext ? STATE_FLAG_CAPACITY : 0x00) |
      (this.chatCapable ? STATE_FLAG_CHAT : 0x00) |
      STATE_FLAG_ANCESTORS |
      (setList ? STATE_FLAG_ANCESTOR_SET : 0x00) |
      (this.proposalMode ? STATE_FLAG_PROPOSAL : 0x00)
    payload[20] = Math.min(255, this.children.size)
    payload[21] = ext ? Math.min(255, this._freeSlots()) : 0
    // 祖先链版本（u16，偏移 22..23）：链一变就 +1。
    // 对端用它识别「这条状态/要约带着一份多旧的链视图」。
    payload.writeUInt16BE(this._chainVersion & 0xffff, 22)
    // 祖先集合：把「我的整条上游链」告诉对端，
    // 让对端在选我当上游**之前**就能判断「我是不是它自己的祖先」。
    this._refreshAncestorBloom()
    this.ancestorBloom.copy(payload, ANCESTOR_BLOOM_OFFSET)
    // 精确祖先集合（步骤 5）：同样的信息，但**精确**（无误报）
    if (setList) {
      payload[ANCESTOR_SET_OFFSET] = setList.length
      for (let i = 0; i < setList.length; i++) {
        setList[i].copy(payload, ANCESTOR_SET_OFFSET + 1 + i * ANCESTOR_SET_ENTRY_LEN)
      }
    }
    this._writeFrame(conn, FRAME_STATE, 0, this.selfSeq, payload)
  }

  /**
   * 我当前的剩余槽位（还能接几个 peer）。
   *
   * 口径：replace 模式按硬上限 HARD_PEER_LIMIT 算，旧模式按 MAX_PEERS 算。
   * 广限槽位（needsSettle）也算占位，所以这里用的是 conns.size（含待定连接）。
   */
  _freeSlots() {
    const limit = this.replaceEnabled ? HARD_PEER_LIMIT : MAX_PEERS
    return Math.max(0, limit - this.conns.size)
  }

  _handleFrame(conn, frame) {
    if (frame.type === FRAME_MEDIA) {
      this._handleMedia(conn, frame.flags, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_REQ) {
      const count = frame.payload.length >= 4 ? frame.payload.readUInt32BE(0) : 1
      const wantInit = frame.payload.length >= 5 ? frame.payload[4] === 1 : false
      this._handleReq(conn, Number(frame.seq), count, wantInit)
    } else if (frame.type === FRAME_STATE) {
      this._handleState(conn, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_PING) {
      this._handlePing(conn, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_PONG) {
      this._handlePong(conn, Number(frame.seq), frame.payload)
    } else if (frame.type === FRAME_CANDIDATES) {
      this._handleCandidates(conn, frame.payload, frame.flags)
    } else if (frame.type === FRAME_REPLACE) {
      this._handleReplace(conn, frame.payload)
    } else if (frame.type === FRAME_PROPOSE) {
      this._handlePropose(conn, frame.payload)
    } else if (frame.type === FRAME_PROPOSE_ROUTED) {
      this._handleProposeRouted(conn, frame.payload)
    } else if (frame.type === FRAME_PROPOSE_RESULT) {
      this._handleProposalResult(conn, frame.payload)
    } else if (frame.type === FRAME_CHAT) {
      this._handleChat(conn, frame.payload)
    }
  }

  /**
   * 选上游：**按「到主播的跳数（hop）」选**，这是唯一能保证「以主播为根的树」的口径。
   *
   * 为什么不用「序号」或「谁有上游」：
   *  - 「谁有上游」是**关系**，两边各算各的会互选成环
   *    （A 觉得「B 有上游所以 B 更好」、B 觉得「A 有上游所以 A 更好」→ A↔B 互选，
   *      30 peer 实测基线出现过 22 个环，环里的 peer 谁也拿不到直播数据）；
   *  - 「序号」在同一个房间里基本相同（大家收到的是同一串分片），区分度不足；
   *  - hop 是「到唯一数据源（主播）的距离」，沿上游方向严格递减：
   *    双方用同一条规则算，**不会互选成环**（A 选 B 要求 B.hop+1 < A.hop，
   *    B 选 A 要求 A.hop+1 < B.hop，两者不可能同时成立），
   *    所以树根必然是主播；选举与 STATE 到达之间的竞态另有兜底
   *    （见 _handleState：对端已把我当上游时，我不能同时是它的上游）。
   *
   * hop 由 STATE 帧携带（19 字节：peerId(8) + parentId(8) + role(1) + hop(2)）：
   * 主播是 0，选了上游之后自己是「上游 hop + 1」；
   * 还不知道自己位置时是 HOP_UNKNOWN（= 还没进树，不能选别人做上游）。
   *
   * ── 步骤 4 实测修正：hop 是**软不变量**，不是硬保证 ──────────────
   * 上面那句「不会互选成环」只覆盖**互选**这一种情形。
   * hop 是**对端自报的估计值**，会随广播延迟而不一致，所以：
   *  - 同一时刻、同一视图下，每条父边满足 child.hop = parent.hop + 1 -> 无环；
   *  - 跨时刻视图不一致（上游变远的广播还没到、或上游重选）会出现**破边窗口**，
   *    此时「父边成环」并非不可能。
   * 150 peer 实测：strict 模式 0 环，relaxed 模式出现过 1 个 4 节点父边环
   *  （s4hoponly150，见报告）。因此本轮把「破边次数」做成计数器
   *  `hopEdgeDesync`，把「会不会成环」变成可测量的数字，而不是靠注释保证。
   * 另外两条防环兜底仍然有效：
   *  - 互选兜底（见 `_handleState`：对端已把我当上游时我不能同时是它的上游）；
   *  - 转发只推给「选了我做上游」的对端、且不推回源连接（见 `_forward`），
   *    所以即使出现环，媒体也只是在环内多转 N 份，不会指数放大。
   *
   * ── 步骤 4 第二步：祖先集合守卫（把「不成环」从软不变量升级成机制）──
   * hop 之所以会过期，是因为它只是一个**距离估计**。而「我是不是候选上游的祖先」
   * 是一个**结构事实**：只要对端把它的祖先集合告诉我，我就能在选它之前判断
   * 「选它会不会闭环」。祖先集合用 256 位 Bloom 过滤器传递（STATE 帧扩展，
   * 见 `_sendState` / `_handleState`），代价是每帧多 16 字节。
   *
   * 这一层与 hop 是**互补**的：
   *  - hop 负责「选更近的」（效率），也会过期；
   *  - 祖先集合负责「不选我的后代/祖先链」（安全），只会误报不会漏报。
   */
  _electParent() {
    // 第五轮 1-a：选举调用计数（验收门槛用：
    // 「无候选后 electCalls 是否还在增长」= 有没有排恢复定时器）
    this.stats.electCalls += 1
    this._electParentInner()
    // 第五轮 1-a：一旦选上了上游 -> 恢复计数复位
    if (this.parent) {
      this._electRecoverMs = 0
      this._electRecoverAttempts = 0
    }
    // 破边检查：处理完所有选举逻辑后，我与「我的上游」之间是否仍满足
    // child.hop === parent.hop + 1。这条不成立 = 父边已经被破坏，
    // 而父边被破坏正是「父边成环」的前兆 —— 所以把它变成一个可测量的计数。
    const pp = this.parent ? this.peers.get(this.parent) : null
    if (
      pp &&
      pp.hop !== undefined &&
      pp.hop !== HOP_UNKNOWN &&
      this.hop !== HOP_UNKNOWN &&
      this.hop !== pp.hop + 1
    ) {
      this.stats.hopEdgeDesync += 1
    }
    // 本地可见的父链环检测（第二层诊断）+ **确定性拆环**（步骤 5）：
    // 沿「我的上游 -> 上游的上游 -> ...」走一遍，如果走回我自己 -> 父边成环。
    // 注意这只能看到**我 peer 表里有的**祖先，链断在表外就看不到了。
    //
    // 拆环规则（必须全局唯一，否则所有节点同时断边会把树拆散）：
    // **环上 peerId 最大的那个节点断掉自己的父边**，其余节点照常。
    // peerId 是全局唯一且不可变的，所以每个节点独立算出的「最大者」是同一个。
    const found = this._findParentCycle()
    if (found) {
      this.stats.parentCycleDetected += 1
      let maxId = null
      for (const id of found.cycle) if (maxId === null || id > maxId) maxId = id
      if (maxId === this.peerId.toString('hex')) {
        if (found.source === 'secondary') {
          // 成环的是**冗余**边 -> 断冗余边（主干不动）。
          // （断主干会把一条健康的主干边一起断掉，恢复成本反而更高。）
          this.stats.parentCycleBroken += 1
          this.stats.multiParentSecondaryBroken += 1
          this.stats.multiParentSecondaryLost += 1
          this.secondaryParent = null
          this.secondaryParentPeerId = null
        } else {
          this.stats.parentCycleBroken += 1
          if (this.parent) this.children.delete(this.parent)
          this.parent = null
          this.parentPeerId = null
          this.hop = HOP_UNKNOWN
        }
        this._refreshAncestorBloom()
        this._refreshAncestorSet()
        this._broadcastChainChange()
      }
    }
  }

  /**
   * 我当前持有的**全部**父边连接（主干 + 冗余）。
   *
   * P4 引入冗余父边后，「我的上游」不再唯一：祖先集合、环检测、
   * 断链自愈都要按**并集**口径算 —— 少算一条边 = 漏报 = 可能漏掉一条成环边。
   *
   * @returns {Array} 连接数组（先主干、后冗余；不含重复项）
   */
  _parentConns() {
    const out = []
    if (this.parent) out.push(this.parent)
    if (this.secondaryParent && this.secondaryParent !== this.parent) out.push(this.secondaryParent)
    return out
  }

  /**
   * 重算我的祖先集合：{我自己} ∪ {我当前上游自报的祖先集合}。
   *
   * Bloom 只做并集（OR），所以「上游的祖先集合」里没有的我不会凭空出现；
   * 上游的陈旧上报只会让我的集合**偏小**（漏掉新加的祖先），
   * 不会让我误以为自己在某个集合里。
   *
   * ⚠️ 诚实的边界（必须写进结论，不能吹成「绝不成环」）：
   *  - Bloom 本身只会**误报**（把不在集合里的 id 说成在），所以
   *    「守卫拒绝了一个候选」可能是误报 —— 代价是误拒一次合法换上游。
   *  - 但**祖先集合本身可能偏小**：上游的 STATE 还没送到时，
   *    我看到的上游集合是旧的，于是「我其实在候选的祖先链上」这件事
   *    我可能**暂时不知道** —— 这是协议级的漏报风险，Bloom 的性质管不了。
   *    也就是说：守卫把「因为信息陈旧而误拒」消除了，
   *    但没有消除「因为信息陈旧而漏拒」。
   *  - 剩下的漏拒窗口由三个可观测计数兜底：
   *    `ancestorGuardBlocked` / `ancestorGuardBrokenEdge` / `parentCycleDetected`，
   *    以及 `_forward` 不把帧推回源连接（即使成环，媒体也只在环内多转 N 份）。
   *
   * @returns {boolean} 集合是否发生了变化（变了就要广播给下游）
   */
  _refreshAncestorBloom() {
    const next = Buffer.alloc(ANCESTOR_BLOOM_BYTES)
    _bloomAdd(next, this.peerId)
    // P4：按**并集**口径遍历我持有的全部父边（主干 + 冗余）。
    // 冗余边也是一条真实的上行边，它带来的祖先同样是我的祖先；
    // 少算一条边 = 漏报 = 可能漏掉一条成环边，所以必须并进来。
    for (const conn of this._parentConns()) {
      const pp = this.peers.get(conn)
      if (pp && pp.ancestorBloom) {
        for (let i = 0; i < ANCESTOR_BLOOM_BYTES; i++) next[i] |= pp.ancestorBloom[i]
      }
    }
    let changed = false
    if (!this.ancestorBloom) changed = true
    else {
      for (let i = 0; i < ANCESTOR_BLOOM_BYTES; i++) {
        if (this.ancestorBloom[i] !== next[i]) {
          changed = true
          break
        }
      }
    }
    this.ancestorBloom = next
    if (changed) this.stats.ancestorBloomChanged += 1
    return changed
  }

  /**
   * 重算我的祖先集合，并维护**链版本**。
   *
   * 链版本（`this._chainVersion`）在链发生变化时 +1：它是「我的祖先链」
   * 的单调代号，两阶段提交时随要约一起发出去，对端据此识别
   * 「这条要约带着一份陈旧的链视图」。
   *
   * `this._chainChangedAt` 记录链最近一次变化的时刻 ——
   * 提交前的「视图稳定窗口」用它判断「我掌握的信息是不是正在更新」。
   */
  _refreshAncestorSet() {
    const changed = this._refreshAncestorSetRaw()
    if (changed) {
      this._chainVersion = (this._chainVersion + 1) >>> 0
      if (this._chainVersion === 0) this._chainVersion = 1
      this._chainChangedAt = Date.now()
    }
    return changed
  }

  /**
   * 重算我的**精确**祖先集合：{我自己} ∪ {我当前上游自报的精确集合}。
   *
   * 与 `_refreshAncestorBloom` 的区别：
   *  - Bloom 是「并集」，天然覆盖全部祖先，但会误报；
   *  - 精确集合是**逐项列举**，不误报，但有长度上限。
   *
   * 两种情况下本函数返回「集合是否变了」（变了要广播给下游）：
   *  - 上游不支持精确集合（peer.ancestorSet == null）-> 我的精确集合不可用（null），
   *    判定退回 Bloom；
   *  - 上游集合超上限被截断 -> 我的集合**继承截断标记**，
   *    截断的集合不参与判定（会漏报），同样退回 Bloom。
   *
   * @returns {boolean} 集合是否发生了变化
   */
  _refreshAncestorSetRaw() {
    if (!this.ancestorExact) {
      const changed = this.ancestorSet !== null
      this.ancestorSet = null
      this.ancestorSetTruncated = false
      return changed
    }
    // P4：我可能同时持有**两条**父边（主干 + 冗余），祖先集合按**并集**算。
    // 冗余边也是一条真实的上行边，它带来的祖先同样是我的祖先 ——
    // 少算一条边 = 漏报 = 可能漏判一条成环边。
    const conns = this._parentConns()
    const parentSets = []
    let anyTruncated = false
    for (const conn of conns) {
      const pp = this.peers.get(conn)
      const set = pp ? pp.ancestorSet : null
      if (!set) {
        // 有一条父边拿不到精确集合 -> 我的精确集合**不可知** -> 整体置 null
        // （判定退回 Bloom：宁可误报，不能漏报）
        const changed = this.ancestorSet !== null
        this.ancestorSet = null
        this.ancestorSetTruncated = false
        if (changed) this.stats.ancestorSetChanged += 1
        return changed
      }
      if (pp && pp.ancestorSetTruncated) anyTruncated = true
      parentSets.push(set)
    }
    // 没有上游：我可能是主播（集合 = 只有我自己），
    // 也可能是**掉线的 peer**（此时我的祖先链不可知 -> 集合必须为 null，
    // 不能谎报「只有我自己」，否则下游会拿着一个不完整的祖先集合做判定）。
    if (!this.parent) {
      const next = this.role === 'pub' ? [ _ancestorKey(this.peerId) ] : null
      const changed = !next || !this.ancestorSet || next.length !== this.ancestorSet.length
      this.ancestorSet = next
      this.ancestorSetTruncated = false
      if (changed) this.stats.ancestorSetChanged += 1
      return changed
    }
    const next = []
    const seen = new Set()
    const push = (fp) => {
      if (!fp || fp.length < ANCESTOR_SET_ENTRY_LEN) return
      const k = fp.toString('hex')
      if (seen.has(k)) return
      seen.add(k)
      next.push(fp)
    }
    push(_ancestorKey(this.peerId))
    for (const ps of parentSets) for (const fp of ps) push(fp)
    // 超上限 -> 截断（截断的集合不参与判定）
    let truncated = false
    if (next.length > ANCESTOR_SET_MAX) {
      next.length = ANCESTOR_SET_MAX
      truncated = true
    }
    // 上游的集合本身被截断 -> 我的集合也**不完整** -> 一并标记截断
    if (anyTruncated) truncated = true
    let changed = true
    if (this.ancestorSet && this.ancestorSet.length === next.length && !truncated && !this.ancestorSetTruncated) {
      changed = false
      for (let i = 0; i < next.length; i++) {
        if (!this.ancestorSet[i].equals(next[i])) {
          changed = true
          break
        }
      }
    }
    this.ancestorSet = next
    this.ancestorSetTruncated = truncated
    if (changed) this.stats.ancestorSetChanged += 1
    return changed
  }

  /**
   * 候选上游 P 的祖先集合里是否**可能**包含我。
   *
   * 包含 = 我在 P 的上游链上 = 选 P 当上游会让父边闭合成环 -> 必须拒绝。
   * Bloom 只误报不漏报，所以这里返回 true 时**一定**要保守拒绝。
   */
  _wouldFormCycle(candidatePeer) {
    if (!this.ancestorGuard) {
      this._lastGuardMode = 'off'
      return false
    }
    if (!candidatePeer) {
      this._lastGuardMode = 'none'
      return false
    }
    // 步骤 5：优先用**精确**集合（无误报）；对端不支持 / 已截断才退回 Bloom。
    if (candidatePeer.ancestorSet && !candidatePeer.ancestorSetTruncated) {
      this._lastGuardMode = 'exact'
      return _fpHas(candidatePeer.ancestorSet, _ancestorKey(this.peerId))
    }
    if (candidatePeer.ancestorBloom) {
      this._lastGuardMode = 'bloom'
      return _bloomTest(candidatePeer.ancestorBloom, this.peerId)
    }
    this._lastGuardMode = 'none'
    return false
  }

  /**
   * 沿我看得见的父链走一遍，看是不是走回我自己（= 父边成环）。
   *
   * P4：父边可能不止一条（主干 + 冗余热备）-> **并集口径**：
   * 主干链和冗余链各自走一遍，任一条成环都算成环。
   * （只查主干 = 漏报冗余边成环。）
   *
   * @returns {string[]|null} 环上成员的 peerId（hex）列表，不成环返回 null。
   *
   * 只作诊断 + 确定性拆环用（链断在我 peer 表之外时看不见，判断不了）。
   */
  _detectParentCycle() {
    const found = this._findParentCycle()
    return found ? found.cycle : null
  }

  /**
   * 找出成环的父链，并标明是**哪一条**父边（'main' / 'secondary'）。
   *
   * 为什么要区分：确定性拆环规则是「环上 peerId 最大的那个节点断掉自己的父边」。
   * 如果成环的是**冗余**边，断的应该是冗余边 —— 断主干会把一条健康的主干边
   * 一起断掉（恢复成本反而更高）。
   *
   * @returns {{cycle: string[], source: 'main'|'secondary'}|null}
   */
  _findParentCycle() {
    const main = this._detectParentCycleFrom(this.parentPeerId)
    if (main) return { cycle: main, source: 'main' }
    if (this.multiParent && this.secondaryParentPeerId) {
      const sec = this._detectParentCycleFrom(this.secondaryParentPeerId)
      if (sec) return { cycle: sec, source: 'secondary' }
    }
    return null
  }

  /**
   * 从指定的上游 peerId 出发，沿可见父链走一圈看是否回到自己。
   *
   * @param {Buffer|null} startPeerId 起始上游（null = 没有父边）
   * @returns {string[]|null} 环上成员（hex），不成环返回 null
   */
  _detectParentCycleFrom(startPeerId) {
    if (!startPeerId) return null
    const byId = new Map()
    for (const [, p] of this.peers) {
      if (p.id && p.id.length === 8) byId.set(p.id.toString('hex'), p)
    }
    const meHex = this.peerId.toString('hex')
    const chain = []
    const seen = new Set()
    let cur = startPeerId.toString('hex')
    let depth = 0
    while (cur && depth++ < 64) {
      if (cur === meHex) return chain.concat([meHex])
      if (seen.has(cur)) return null // 链上重复但不是我 -> 不是「我参与的环」
      seen.add(cur)
      const p = byId.get(cur)
      if (!p) return null // 链在我看不见的地方断了 -> 判断不了
      chain.push(cur)
      cur = p.parentId ? p.parentId.toString('hex') : null
    }
    return null
  }

  /**
   * 跟随「当前上游」自报的 hop：我的 hop := 上游上报的 hop + 1。
   *
   * 这是父边不变量「child.hop = parent.hop + 1」的唯一维护点：
   * 无论换不换上游，我的 hop 都必须等于**我当前这条父边**的对端上报值 + 1。
   * 少了这一步，父边就会破（child < parent），而破边是成环的前兆。
   */
  _followParentHop() {
    if (!this.parent) return
    const pp = this.peers.get(this.parent)
    if (!pp || pp.hop === undefined || pp.hop === HOP_UNKNOWN) return
    const want = pp.hop + 1
    if (this.hop === want) return
    if (want > this.hop) this.stats.hopFollowUpstream += 1
    this.hop = want
    this._broadcastState()
  }

  _electParentInner() {
    // 祖先集合守卫的**自愈**部分：如果我当前的上游的祖先集合里已经包含我，
    // 说明这条父边本身就在环上（我是它的祖先）-> 主动断开它，重新选举。
    // （只拒绝「换上去」不够：已经成环的边要主动拆掉，否则环会一直转下去。）
    if (this.parent) {
      const cur = this.peers.get(this.parent)
      if (this._wouldFormCycle(cur)) {
        this.stats.ancestorGuardBrokenEdge += 1
        if (this._lastGuardMode === 'exact') this.stats.ancestorExactBrokenEdge += 1
        else if (this._lastGuardMode === 'bloom') this.stats.ancestorBloomBrokenEdge += 1
        if (this.parent) this.children.delete(this.parent)
        this.parent = null
        this.parentPeerId = null
        this.hop = HOP_UNKNOWN
        this._refreshAncestorBloom()
        this._refreshAncestorSet()
      }
    }
    // P4 自愈：如果**冗余父边**的祖先集合里已经包含我 -> 这条边在环上
    // -> 主动断开它（主干不动：主干是转发主干，冗余边只是备份）。
    //
    // 判定口径**与主干完全一致**（`_wouldFormCycle`）：
    // 优先用精确祖先集合；只有对端不支持 / 已截断才退回 Bloom。
    // 之前这里只认精确集合 -> 对端只给 Bloom 时会漏掉成环的冗余边。
    if (this.multiParent && this.secondaryParent) {
      const sp = this.peers.get(this.secondaryParent)
      if (this._wouldFormCycle(sp)) {
        this.stats.multiParentSecondaryBroken += 1
        this.stats.multiParentSecondaryLost += 1
        this.secondaryParent = null
        this.secondaryParentPeerId = null
        this._refreshAncestorBloom()
        this._refreshAncestorSet()
        this._broadcastChainChange()
      }
    }
    // 先把候选上游按「hop 升序、同跳按 peerId 升序」排好，
    // 再逐个尝试：被祖先集合守卫拦下的候选**跳过**，继续试下一个。
    // （守卫拦下的是「选它就成环」的候选；跳过它不等于放弃选举。）
    //
    // 第五轮 1-b：候选构建阶段多了两个跳过口径（都带计数）：
    //   - hop 未知：还没进树的人不能当上游（否则可能互选成环）；
    //   - **降权冷却中**：同一个对端连续拒绝我 N 次 -> 冷却期内不再选它
    //     （否则会「提议 -> 被拒 -> 还是提议同一个」原地打转）。
    const cands = []
    const now = Date.now()
    for (const [conn, p] of this.peers) {
      if (!p.id || p.id.length !== 8) continue
      if (Buffer.compare(p.id, this.peerId) === 0) {
        this.stats.electSkipSelf += 1
        continue
      }
      // P4：冗余父边**不参与主干选举** —— 它是一条已经持有的边，
      // 主干要换就换（走正常的要约/批准流程），不靠「把备份直接顶上来」。
      if (this.multiParent && conn === this.secondaryParent) continue
      // 对端已经选了我做上游 -> 它是我的下游，不能同时当我的上游
      if (p.parentId && this.peerId.equals(p.parentId)) {
        this.stats.electSkipDownstream += 1
        continue
      }
      const ch = p.role === 'pub' ? 0 : p.hop
      if (ch === HOP_UNKNOWN) {
        // 还没进树的人不能当上游（否则可能互选成环）
        this.stats.electSkipHopUnknown += 1
        continue
      }
      // 第五轮 1-b：降权冷却中的对端直接跳过
      const hex = p.id.toString('hex')
      const demotedUntil = this._proposalDemoted.get(hex)
      if (demotedUntil) {
        if (demotedUntil > now) {
          this.stats.electSkipDemoted += 1
          continue
        }
        this._proposalDemoted.delete(hex)
      }
      cands.push({ conn, id: p.id, hop: ch, peer: p })
    }
    cands.sort((a, b) => (a.hop - b.hop) || Buffer.compare(a.id, b.id))
    let best = null
    let skippedAll = 0
    // 第五轮 1-b：最近被拒过的候选的**备选**（见循环后面的「优先换人」）
    let freshAlt = null
    for (const c of cands) {
      // 祖先集合守卫：候选的祖先集合里已经包含我 -> 选它会闭环 -> 拒绝
      if (this._wouldFormCycle(c.peer)) {
        this.stats.ancestorGuardBlocked += 1
        if (this._lastGuardMode === 'exact') this.stats.ancestorExactBlocked += 1
        else if (this._lastGuardMode === 'bloom') this.stats.ancestorBloomBlocked += 1
        skippedAll += 1
        continue
      }
      // P1c 前提 (2)：root 模式下**所有**活边都必须先被主播批准，
      // 所以候选必须支持两阶段提交（否则没法拿到主播的批准）。
      // 不支持的候选一律**跳过** —— 跳过 = 我暂时没有上游，
      // **不是**「先连上再说」（后者就是未批准的直连旁路）。
      if (this.proposalRoot && !c.peer.proposalSupported) {
        this.stats.proposalRootSkippedUnsupported += 1
        skippedAll += 1
        continue
      }
      // 第五轮 1-b：**farther -> 换更近的候选**（而不是直接放弃选举）。
      //
      // 旧行为：先选出唯一的 best，**之后**才发现它比我远 -> 直接 return
      //           （`newHop > this.hop` 那条分支）-> 这次选举作废。
      // 新行为：在**选之前**就把「比我远」和「同跳但当前模式不允许」的
      //           候选剔掉，继续往下一个（更近的）候选走。
      //
      // 注意：**当前上游**不参与这个剔除 —— 上游自报的 hop 变了也要继续
      // 跟着它（下面 `this.parent === best.conn` 的分支负责这件事）。
      if (this.parent && c.conn !== this.parent && this.hop !== HOP_UNKNOWN) {
        const candHop = c.hop + 1
        if (candHop > this.hop) {
          this.stats.electSkipFarther += 1
          skippedAll += 1
          continue
        }
        if (candHop === this.hop && !this.hopEqualAllowed) {
          this.stats.electSkipEqualNotAllowed += 1
          skippedAll += 1
          continue
        }
      }
      if (!best) {
        best = c
        // 这个候选**没拒绝过我** -> 直接用它（与旧行为完全一致）
        if (!this._isRecentlyRejected(c.id)) break
        // 它刚拒绝过我 -> 继续往后找备选（换人）
        continue
      }
      // best 已被拒过 -> 找第一个**没被拒过**的备选（换人）
      if (!freshAlt && !this._isRecentlyRejected(c.id) && c.conn !== this.parent) {
        freshAlt = c
        break
      }
    }
    // 第五轮 1-b：**被拒过 -> 优先换人**（软标记，不是降权）。
    //
    // 场景：刚刚提的那个对端回了 NO_ROUTE（它自己没路由）。规格要求
    // 「NO_ROUTE -> 换更近的候选」，但**不能**把它从候选池里删掉
    //（删了可能一个可提的对象都不剩 -> 从「提了被拒」变成「谁也提不了」）。
    //
    // 实现：候选按 hop 升序（同跳按 peerId 升序）-> **最近的那个**先看；
    // 它没拒绝过我就用它（与旧行为完全一致）；它拒绝过我 -> 顶上后面
    // **第一个没拒绝过我的**候选（= 换人）。
    // 全都被拒过 -> 仍然用最近的那个（配合指数退避重试，而不是死局）。
    if (best && freshAlt) {
      this.stats.electSkipRecentlyRejected += 1
      this.stats.electPreferFreshCandidate += 1
      best = freshAlt
    }
    if (!best) {
      // 第五轮 1-a：**「选不到候选」不再是静默终态**。
      //
      // 旧行为：直接 `return` —— 不排重试定时器、不触发重新发现。
      // 于是「断链 -> 重选 -> 无候选」是一个**必须靠外部事件**才能复活的
      // 静默终态（v24 脚本实测：空闲 1.5 s 内 electCalls 5->5 不变）。
      //
      // 新行为：分类计数 + 排**退避递增的恢复定时器**；连续失败达阈值再
      // 触发**再发现**（刷 DHT 路由表 + 重新加入引导节点）。
      if (this.parent) {
        // 有上游、只是没有**更近**的候选 -> 保留现有上游并跟随它的 hop。
        // （这**不是**「无上游」终态，不排恢复定时器。）
        this.stats.electNoBetterCandidate += 1
        this._followParentHop()
        return
      }
      const reason =
        cands.length === 0
          ? this.peers.size === 0
            ? 'no-neighbor'
            : 'no-eligible'
          : 'all-skipped'
      this._noteElectBlocked(reason, skippedAll)
      return
    }
    const newHop = best.hop + 1
    if (this.parent === best.conn) {
      // 上游没换，但上游自报的 hop 变了 -> 我的 hop 跟着变。
      //
      // 步骤 4 修正（**实测反例**）：原来这里有一个「hop 单调守卫」，
      // 上游自报变远时我**不跟随**（计数 hopMonotoneHold）。但那恰恰会
      // **当场破掉**父边不变量「child.hop > parent.hop」：
      // 上游从 4 变 7、我保持 5 -> 5 < 7 -> 我比上游还近 -> 边反了。
      // 150 peer 实测（s4hoponly150）里，relaxed 组出现了一个 4 节点父边环，
      // 而 strict 组 0 环 —— 破边窗口正是这种「不跟随」造成的。
      //
      // 正确做法：**始终跟随**上游自报的 hop。这样我的 hop 恒等于
      // 「上游上报的 hop + 1」，每条父边都满足 child = parent + 1，
      // 环在「同一视图」下不可能出现。
      //
      // 代价（必须写进结论）：「全局 hop 单调不增」这个性质不再成立 ——
      // 它本来就不是防环的必要条件；防环依赖的是**每条边**的严格递减，
      // 而不是全局单调。跨时刻的视图不一致（上游变远的广播还没到）
      // 仍可能造成短暂破边，这个窗口由 hopEdgeDesync 计数器量化。
      if (this.hop !== newHop) {
        if (newHop > this.hop) this.stats.hopFollowUpstream += 1
        this.hop = newHop
        this._broadcastState()
      }
      // P4：主干没换 -> 顺手看看能不能挂一条冗余父边（限频会挡住连续尝试）
      this._maybeElectSecondaryParent()
      return
    }
    // 换上游只接受「不比我更远」的上游：
    //  - 更近（newHop < this.hop）：任何模式都接受（hop 变小）；
    //  - 同跳（newHop == this.hop）：hop 不变、父边仍严格递减 -> 也安全，
    //    但只在 equal / relaxed 模式允许（strict / dial 保持「不换」的行为）。
    //
    // 注意：**拒绝换上游时也必须继续跟随「当前上游」自报的 hop**。
    // 否则我的 hop 会和当前上游脱节（父边破边），这正是原先那条
    // 「hop 单调守卫」埋下的破边路径 —— 现在统一由 `_followParentHop` 兜住。
    if (this.parent && this.hop !== HOP_UNKNOWN) {
      if (newHop > this.hop) {
        this._followParentHop()
        return
      }
      if (newHop === this.hop) {
        if (!this.hopEqualAllowed) {
          this._followParentHop()
          return
        }
        this.stats.hopEqualSwitch += 1
      }
    }
    // ── 第四轮 P1b：两阶段提交 ──────────────────────────────────
    // 对端支持两阶段提交时，父边**不立即生效**：
    // 先发 PROPOSE，等对端明确 ACCEPT 才落定（`_commitParent`）。
    // 在此期间 `this.parent` 保持原值（已有上游就继续用它），STATE 里的
    // parentId 也不会变 —— 所以「双方同时提交」这个环窗口根本不存在。
    if (this.proposalMode && best.peer && best.peer.proposalSupported) {
      const pending = this._proposalPending
      if (pending && pending.conn !== best.conn) {
        // 已经有一条要约在飞：只有当新候选**明显更好**（hop 更小）才换，
        // 否则等当前要约的结果（避免要约来回抖）。
        const pendPeer = this.peers.get(pending.conn)
        const pendHop = pendPeer && pendPeer.hop !== undefined ? pendPeer.hop : HOP_UNKNOWN
        if (pendHop === HOP_UNKNOWN || best.hop >= pendHop) return
      }
      // 退避：刚被拒（没有路由 / 主播拒了）时不要立刻再发一条 ——
      // 否则「提议 -> 立刻被拒 -> 再提议」会变成紧循环（v1 实测 proposalSent 3266）。
      if (Date.now() < this._proposalBackoffUntil) {
        this._scheduleElectRetry()
        return
      }
      this._sendProposal(best)
      return
    }
    // P1c 前提 (2)：root 模式下**不允许**未经主播批准的直连成边。
    // 走到这里说明候选不支持两阶段提交 —— 前提被破坏，必须显式失败，
    // 不能悄悄走旧路径成边（否则「活边 ⊆ 候选边」不成立，真保证失效）。
    if (this.proposalRoot) {
      this.stats.proposalRootBlockedDirect += 1
      return
    }
    if (this.parent) this.children.delete(this.parent)
    // P4：对称守卫（与 `_commitParent` 同一套）：主干要落的这个对端
    // **已经有冗余边**时，丢掉冗余边（同一个对端不能既是主干又是冗余）。
    const droppedSecondary = this._dropSecondaryIfSamePeer(best.conn, best.id)
    this.parent = best.conn
    this.parentPeerId = best.id
    this.hop = newHop
    // 换了上游 -> 我的祖先集合整个变了 -> 重新算，并告诉我的下游
    // （下游要靠我的祖先集合判断「能不能选我」，集合过期就会误判）。
    const bloomChanged = this._refreshAncestorBloom()
    const setChanged = this._refreshAncestorSet()
    if (droppedSecondary && (bloomChanged || setChanged)) this._broadcastChainChange()
    // 候选连上的连接被选为上游 -> 候选交换真的接进了转发树
    // 口径：**独立连接数**（同一条连接来回换上游时只记一次），不是选举次数。
    const bestPeer = this.peers.get(best.conn)
    if (bestPeer && bestPeer.wasCandidate && !this.candidateUpstreamConns.has(best.conn)) {
      this.candidateUpstreamConns.add(best.conn)
      this.stats.candidateUpstream += 1
    }
    // 更严格的口径：**这条上游连接是我主动拨号**建起来的
    //（「候选交换带来了多少上游」只能用这个口径说）
    if (bestPeer && bestPeer.dialedByMe && !this.dialedUpstreamConns.has(best.conn)) {
      this.dialedUpstreamConns.add(best.conn)
      this.stats.dialedUpstream += 1
    }
    // 告诉对端「我选你做上游」：把 parentId 设成对端的 id
    this._sendState(best.conn)
    this._broadcastState()
    // 选到上游了 -> 主动要 init 就该问它（它是最可能直接给得出 init 的那个）。
    // 注意这里**不重置**尝试次数：退避档位跨触发点累计，避免每次换上游都从最快档重来。
    this._maybeRequestInit()
    // P4：主干已定 -> 尝试挂一条**冗余父边**（热备）
    this._maybeElectSecondaryParent()
  }

  /**
   * 第五轮 1-a：记一次「选不到候选」，并排**恢复定时器**。
   *
   * @param {string} reason 'no-neighbor' | 'no-eligible' | 'all-skipped'
   * @param {number} skipped 被跳过的候选数（守卫 / 能力 / 降权）
   */
  _noteElectBlocked(reason, skipped = 0) {
    this.stats.electBlocked += 1
    if (reason === 'no-neighbor') this.stats.electBlockedNoNeighbor += 1
    else if (reason === 'no-eligible') this.stats.electBlockedNoEligible += 1
    else this.stats.electBlockedAllSkipped += 1
    this._electRecoverAttempts += 1
    this._scheduleElectRecovery()
  }

  /**
   * 第五轮 1-a：排一个**退避递增**的选举恢复定时器。
   *
   * 退避：500ms -> 1s -> 2s -> … -> 10s 封顶（`ELECT_RECOVER_MAX_MS`）。
   * 连续失败达 `ELECT_RECOVER_MAX_ATTEMPTS` 次 -> 触发**再发现**
   * （刷 DHT 路由表 + 重新加入引导节点 + `swarm.flush()`），并把退避复位。
   *
   * 定时器是**单发**的（不是 interval）：
   *   - 不会自己空转（每次触发都要真的排一次选举）；
   *   - 选上上游后自然停摆（`_electParent` 里复位计数）。
   */
  _scheduleElectRecovery() {
    if (this._closed) return
    if (this._electRecoverTimer) return
    const wait = this._electRecoverMs > 0 ? this._electRecoverMs : ELECT_RECOVER_BASE_MS
    this._electRecoverMs = Math.min(ELECT_RECOVER_MAX_MS, wait * 2)
    this.stats.electRecoverScheduled += 1
    this._electRecoverTimer = setTimeout(() => {
      this._electRecoverTimer = null
      this.stats.electRecoverFired += 1
      if (this._electRecoverAttempts >= ELECT_RECOVER_MAX_ATTEMPTS) {
        // 连续失败够多次 -> 认为「不只是没邻居，路由表可能也坏了」
        // -> 触发再发现，并把退避复位（下一轮从最快的档重来）。
        this._electRecoverAttempts = 0
        this._electRecoverMs = 0
        this._triggerRediscovery('elect-recover')
      }
      this._electParent()
    }, wait)
    if (this._electRecoverTimer.unref) this._electRecoverTimer.unref()
  }

  /**
   * 第五轮 1-a / 2-a：**再发现** —— 刷新引导表并重新发现 peer。
   *
   * 三件事（每一步都「尽力而为」，任何一步失败都不影响其它步骤）：
   *   1. `dht.refresh()`：刷新 DHT 路由表（dht-rpc 空闲时约 5 分钟才刷一次，
   *      见 `node_modules/dht-rpc/index.js:22` 的 `REFRESH_TICKS = 60`）；
   *   2. 重新加入配置的引导节点（路由表里那个节点已经死了 / 路由变了的话，
   *      重新 add 一遍等于「换引导」）；
   *   3. `swarm.flush()`：让 hyperswarm 重新 announce + 发现同 topic 的 peer。
   *
   * @param {string} why 触发原因（记账用）
   * @param {{flush?:boolean}} opts `flush=false` 时不调用 `swarm.flush()`
   *        （周期刷新时用：已经有上游就别反复 announce，噪音太大）
   */
  _triggerRediscovery(why, opts = {}) {
    this.stats.rediscoveryTriggered += 1
    this._lastRediscoveryAt = Date.now()
    // 1) DHT 路由表刷新
    try {
      if (this.dht && typeof this.dht.refresh === 'function') {
        this.dht.refresh()
        this.stats.dhtRefresh += 1
      }
    } catch (err) {
      this.emit('conn-error', err)
    }
    // 2) 重新加入引导节点
    try {
      if (
        this.dht &&
        typeof this.dht.addNode === 'function' &&
        this.bootstrap &&
        this.bootstrap.length
      ) {
        for (const b of this.bootstrap) {
          if (!b || !b.host || !b.port) continue
          this.dht.addNode({ host: b.host, port: b.port })
          this.stats.bootstrapNodesReadded += 1
        }
      }
    } catch (err) {
      this.emit('conn-error', err)
    }
    // 3) 让 hyperswarm 重新发现
    try {
      if (opts.flush !== false && this.swarm && typeof this.swarm.flush === 'function') {
        this.swarm.flush()
        this.stats.swarmFlush += 1
      }
    } catch (err) {
      this.emit('conn-error', err)
    }
  }

  /**
   * 第五轮 2-a：定期**刷新引导表**（re-bootstrap）。
   *
   * 动机：路由表里的引导节点会死 / 路由会变，而 dht-rpc 空闲时约 5 分钟
   * 才自动刷一次（`node_modules/dht-rpc/index.js:22` 的 `REFRESH_TICKS = 60`）。
   * 这 5 分钟里，一个「引导已死」的节点会一直重试同一个坏路由，
   * 新接入的 peer 也拿不到 bootstrap -> 孤儿。
   *
   * 做法：每 `BOOTSTRAP_REFRESH_INTERVAL_MS`（30 s）刷一次 DHT 路由表 +
   * 重新把配置的引导节点加回去。**已经有上游时不做 `swarm.flush()`**
   * （反复 announce 的噪音大、收益低）；没上游（孤儿）时才 flush。
   *
   * 注意（方法论）：这里用的是**路由表刷新**，**不是**「拿 ping 去修表」——
   * ping 只能证明「此刻可达」，不能证明「路由表条目正确」；
   * 探测式「修表」会把瞬时可达写进路由，反而制造假路由。
   */
  _startBootstrapRefresh() {
    if (this._closed) return
    if (this._bootstrapRefreshTimer) return
    this._bootstrapRefreshTimer = setInterval(() => {
      if (this._closed) return
      this._triggerRediscovery('bootstrap-refresh', { flush: !this.parent })
    }, BOOTSTRAP_REFRESH_INTERVAL_MS)
    if (this._bootstrapRefreshTimer.unref) this._bootstrapRefreshTimer.unref()
  }

  // ══════════════════════════════════════════════════════════════
  // 第四轮 P1b：父边「两阶段提交」的实现
  //
  // ── 提交不变量（CI）──────────────────────────────────────────
  // CI-1（两阶段）：父边只有在**被要约方明确 ACCEPT** 之后才落定。
  //      落定前 `this.parent` 为空、STATE 里的 parentId 为空 ->
  //      「双方同时提交」这个环窗口**不存在**（不是「建成后拆掉」）。
  // CI-2（本地链判定）：被要约方只接受「提议者不在我的祖先链上」的提议。
  //      判定用精确集合（完整 8 字节 peerId），精确集合不可用时退回
  //      Bloom（Bloom 不漏报，可能误报；误报只多拒绝一次合法提议）。
  // CI-3（互选让步）：双方同时提议时，**peerId 小的一方撤回自己的要约**，
  //      大的一方保留并拒绝对方的要约。peerId 全局唯一且不可变，
  //      所以这个裁决**与消息到达顺序无关**（确定性）。
  //      代价只有「让步的那一方失去上游」，不是「双方都失去上游」。
  // CI-4（单一上游 + 2 环防护）：一个节点同时只有一个上游；
  //      且绝不接受「已经是我的上游」的节点的提议（那会直接构成 2 环）。
  // CI-5（新鲜度）：要约带单调递增的版本号；版本 <= 已见版本 -> 丢弃
  //      （重复 / 乱序 / 撤回后迟到）。链版本回退 -> 判定为陈旧视图并拒绝。
  // CI-6（视图稳定窗口）：我的祖先链刚变过时，推迟裁决一个窗口，
  //      等链更新到齐再拍板 —— 把「并发提交」窗口从无界压到一个窗口。
  //
  // ── 残余风险（**必须写进结论，不能吹成「绝不成环」**）─────────
  // CI-1..CI-6 合起来能消掉第三轮 T8.1 复现的「双方同时提交」窗口，
  // 但它们**不构成数学意义的全局无环证明**：异步网络里多个节点
  // 可能基于**互相不一致的视图**同时落定不同父边（≥3 节点并发提交）。
  // 残余窗口用「视图稳定窗口」（CI-6）压到工程可接受范围，
  // 并由 `proposalSettleDelayed` / `parentCycleDetected` 两个计数**量化**，
  // 而不是靠注释保证。
  // ══════════════════════════════════════════════════════════════

  /**
   * 我的祖先链里是否**确定**包含某个 peerId。
   *
   * 精确集合可用且未截断 -> 精确查（确定性：无误报、无漏报）。
   * 否则退回 Bloom（不漏报，可能误报 —— 误报只会多拒绝一次合法提议，
   * 不会造成漏判，所以方向是安全的）。
   */
  _chainHasPeer(id) {
    if (!id) return false
    if (this.ancestorSet && !this.ancestorSetTruncated) {
      return _fpHas(this.ancestorSet, _ancestorKey(id))
    }
    return _bloomTest(this.ancestorBloom, id)
  }

  /**
   * 发出一条要约：我想让 `cand` 做我的上游（**不立即生效**）。
   *
   * 要约里带三样东西：
   *  - version：我这条要约的序号（单调递增，用来配对回应、识别陈旧/重复）；
   *  - chainVersion：我的祖先链版本（识别陈旧链视图）；
   *  - chain：我的祖先链快照（完整 peerId 列表；被截断时就不带，
   *    对端按「链不完整」保守处理）。
   */
  _sendProposal(cand) {
    const conn = cand.conn
    if (!conn || !this.conns.has(conn)) return false
    if (this._proposalPending && this._proposalPending.conn === conn) return true
    // 已经有别的要约在飞 -> 先撤回旧的：对端必须知道，否则它会一直等我的回应
    if (this._proposalPending) this._withdrawProposal('switch')
    this._proposalVersion = (this._proposalVersion + 1) >>> 0
    if (this._proposalVersion === 0) this._proposalVersion = 1
    const version = this._proposalVersion
    const chain = this.ancestorSet && !this.ancestorSetTruncated ? this.ancestorSet.slice() : []
    const payload = Buffer.alloc(25 + chain.length * ANCESTOR_SET_ENTRY_LEN)
    this.peerId.copy(payload, 0)
    Buffer.from(cand.id).copy(payload, 8)
    payload.writeUInt32BE(version, 16)
    payload.writeUInt32BE(this._chainVersion >>> 0, 20)
    payload[24] = chain.length
    for (let i = 0; i < chain.length; i++) {
      chain[i].copy(payload, 25 + i * ANCESTOR_SET_ENTRY_LEN)
    }
    if (!this._writeFrame(conn, FRAME_PROPOSE, 0, this.selfSeq, payload)) return false
    this._proposalPending = { conn, id: Buffer.from(cand.id), version, at: Date.now() }
    this.stats.proposalSent += 1
    this._armProposalTimer()
    return true
  }

  /** 发一条要约回应（ACCEPT / REJECT）或撤回（WITHDRAW） */
  _sendProposalResult(conn, refId, version, action, reason) {
    if (!conn || !this.conns.has(conn)) return false
    const payload = Buffer.alloc(14)
    Buffer.from(refId).copy(payload, 0)
    payload.writeUInt32BE(version >>> 0, 8)
    payload[12] = action
    payload[13] = reason
    return this._writeFrame(conn, FRAME_PROPOSE_RESULT, 0, this.selfSeq, payload)
  }

  /** 撤回我发出的要约（互选让步 / 换候选 / 超时） */
  _withdrawProposal(why) {
    const p = this._proposalPending
    if (!p) return
    this._proposalPending = null
    if (this._proposalTimer) {
      clearTimeout(this._proposalTimer)
      this._proposalTimer = null
    }
    // WITHDRAW 的 refId = **我自己**（这条要约是我提的），version = 要约的版本
    this._sendProposalResult(p.conn, this.peerId, p.version, PROPOSE_WITHDRAW,
      why === 'timeout' ? PROPOSE_REASON_TIMEOUT : PROPOSE_REASON_NONE)
    this.stats.proposalWithdrawn += 1
    if (why === 'timeout') this.stats.proposalTimeout += 1
  }

  /**
   * 被拒 / 路由失败后的**重试退避**（第五轮 1-b：按**拒绝原因**分流）。
   *
   * v1 实测教训（150 规模，r4root1）：目标节点「自己还没有上游」时会
   * **立刻**回 REJECT(NO_ROUTE)；如果一收到拒绝就立刻重发，
   * 就会变成「提议 -> 立刻被拒 -> 再提议」的**紧循环**
   * （实测 proposalSent 3266、CPU 921s、gotInit 掉到 134/149）。
   *
   * 第五轮 1-b：**不同原因要不同处理**，否则「该换人」和「该等一等」
   * 被混成一种行为：
   *   - `NO_ROUTE`：对方自己没路由 -> **换人**（软标记，选举时优先选别人）；
   *   - `MUTUAL`：互选 -> 对方会把反向边落定成我的下游 ->
   *     **别再抢着提议**（短冷却），等它的要约；
   *   - 其它原因（CYCLE / STALE / 未知）：按原来的指数退避。
   *
   * 连续被同一个对端拒 N 次 -> 降权（冷却期内不再选它）-> 换人。
   *
   * 【第五轮 1-b 修正（hop-cycle T10.9 回归）】
   * `NO_ROUTE` **不再立即降权**、也**不再把退避重置成 100ms**：
   *   - 立即降权会把对端从候选池里删掉 -> 我**一个可提的对象都没有了**
   *     （实测 T10.9「被拒后有指数退避」只剩 1 次要约，直接违反验收）；
   *   - 把退避压回 100ms 会把指数退避**压平**成「每 100ms 一次」，
   *     400ms 内 5 次要约 —— 比指数退避更密，正好与要防的紧循环相反。
   * 正确分工：**软标记换人 + 保留指数退避**；真正的降权只由
   * 「同一候选连续被拒 N 次」触发（见下方 streak 计数）。
   *
   * @param {number} reason PROPOSE_REASON_*（0 = 未知）
   * @param {Buffer|null} peerId 被拒的那个对端（降权用）
   */
  _noteProposalReject(reason = PROPOSE_REASON_NONE, peerId = null) {
    const base = this._proposalBackoffMs > 0 ? this._proposalBackoffMs * 2 : 100
    this._proposalBackoffMs = Math.min(2000, base)
    this._proposalBackoffUntil = Date.now() + this._proposalBackoffMs
    if (reason === PROPOSE_REASON_NO_ROUTE) {
      // 对方自己没路由 -> **换人**：打软标记，下次选举优先选别的对端。
      // （不降权：不降权就还能提；降权了就没人可提 -> 变成死局。）
      this.stats.proposalRejectNoRoute += 1
      this._markProposalRejected(peerId)
    } else if (reason === PROPOSE_REASON_MUTUAL) {
      // 互选：对方按 peerId 大小让步后，它会落定成我的**下游**
      //（反向边）。此时我再抢着提议同一个对端 = 互选再来一遍。
      // -> 短冷却 + 记账「预期反向边会落定」。
      this.stats.proposalRejectMutualConflict += 1
      this.stats.proposalMutualExpectDownstream += 1
      this._demotePeer(peerId, PROPOSAL_MUTUAL_DEMOTE_COOLDOWN_MS, 'mutual')
    }
    // 连续被拒计数 -> 达阈值就降权换人
    if (peerId && peerId.length === 8) {
      const hex = peerId.toString('hex')
      const n = (this._proposalRejectCounts.get(hex) || 0) + 1
      this._proposalRejectCounts.set(hex, n)
      if (n >= PROPOSAL_REJECT_DEMOTE_COUNT) {
        this._proposalRejectCounts.set(hex, 0)
        this._demotePeer(peerId, PROPOSAL_DEMOTE_COOLDOWN_MS, 'reject-streak')
      }
    }
    this._scheduleElectRetry()
  }

  /**
   * 第五轮 1-b：把一个对端**降权**（冷却期内不选它做上游候选）。
   *
   * 降权不是「拉黑」：只是这段时间内它不在候选池里；
   * 冷却到期自动恢复（候选构建时按到期时刻清理）。
   *
   * @param {Buffer|null} peerId 对端 peerId
   * @param {number} cooldownMs 冷却时长
   * @param {string} why 原因（记账）
   */
  _demotePeer(peerId, cooldownMs, why) {
    if (!peerId || peerId.length !== 8) return
    const hex = peerId.toString('hex')
    const until = Date.now() + Math.max(1000, cooldownMs)
    const prev = this._proposalDemoted.get(hex) || 0
    this._proposalDemoted.set(hex, Math.max(prev, until))
    if (why === 'mutual') this.stats.proposalDemotedMutual += 1
    else this.stats.proposalDemoted += 1
  }

  /**
   * 第五轮 1-b：把一个对端**软标记**成「最近拒绝过我」。
   *
   * 与降权（`_demotePeer`）的区别：
   *   - 降权 = 冷却期内**不选它**（候选池里没有它）；
   *   - 软标记 = **还在候选池里**，但选举选人时**优先挑别的**
   *     （只有它可选时才轮得到它）。
   *
   * 为什么不能一步到位降权：被拒往往是**对端**的问题（NO_ROUTE = 它自己
   * 没上游），不是这个对端「不可用」。把它从候选池删掉，就可能一个可提的
   * 对象都不剩 —— 于是从「提了被拒」变成「谁也提不了」，更糟。
   *
   * @param {Buffer|null} peerId 对端 peerId
   */
  _markProposalRejected(peerId) {
    if (!peerId || peerId.length !== 8) return
    const hex = peerId.toString('hex')
    const until = Date.now() + PROPOSAL_REJECT_SOFT_TTL_MS
    const prev = this._proposalRecentlyRejected.get(hex) || 0
    this._proposalRecentlyRejected.set(hex, Math.max(prev, until))
    this.stats.proposalRecentlyRejectedMarked += 1
  }

  /**
   * 这个对端是不是**最近拒绝过我**（软标记未过期）。
   *
   * @param {Buffer} peerId 对端 peerId
   * @returns {boolean}
   */
  _isRecentlyRejected(peerId) {
    if (!peerId || peerId.length !== 8) return false
    const hex = peerId.toString('hex')
    const until = this._proposalRecentlyRejected.get(hex)
    if (!until) return false
    if (until > Date.now()) return true
    this._proposalRecentlyRejected.delete(hex)
    return false
  }

  /**
   * 退避到期后重新选举。
   *
   * 没有它，退避会把选举彻底卡死（被拒 -> 不再提议 -> 永远没有父边）。
   */
  _scheduleElectRetry() {
    if (this._proposalRetryTimer) return
    const wait = Math.max(10, this._proposalBackoffUntil - Date.now())
    this._proposalRetryTimer = setTimeout(() => {
      this._proposalRetryTimer = null
      this._electParent()
    }, wait)
    if (this._proposalRetryTimer.unref) this._proposalRetryTimer.unref()
  }

  /** 要约超时：没人应答就撤回并重新选举 */
  _armProposalTimer() {
    if (this._proposalTimer) clearTimeout(this._proposalTimer)
    this._proposalTimer = setTimeout(() => {
      this._proposalTimer = null
      if (!this._proposalPending) return
      this._withdrawProposal('timeout')
      this._electParent()
    }, PROPOSE_TIMEOUT_MS)
    if (this._proposalTimer.unref) this._proposalTimer.unref()
  }

  /**
   * 收到**直达**要约（FRAME_PROPOSE）：对方想让我做它的上游。
   *
   * 直达 = 「这条要约是提给我的」（targetId == 我）。
   * 「我只是路过」的要约走 `FRAME_PROPOSE_ROUTED` -> `_handleProposeRouted`。
   *
   * 这一步只做「新鲜度校验」，然后按模式分叉：
   *   - root 模式（proposalRoot）：我只做**快筛**，然后把要约**原样向上转**，
   *     真正的批准只来自主播；
   *   - 非 root 模式：入队，等「视图稳定窗口」过去再本地拍板（P1b 旧路径）。
   */
  _handlePropose(conn, payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    if (buf.length < 25) return
    const proposerId = Buffer.from(buf.subarray(0, 8))
    const targetId = Buffer.from(buf.subarray(8, 16))
    // 主播是**唯一裁决点**：它裁的 target 可能不是它自己（路由上来的要约）。
    const isRootDecider = this.proposalRoot && this.role === 'pub'
    if (!targetId.equals(this.peerId) && !isRootDecider) return // 不是发给我的
    if (proposerId.equals(this.peerId)) return
    const version = buf.readUInt32BE(16)
    const chainVersion = buf.readUInt32BE(20)
    const count = buf[24]
    if (buf.length < 25 + count * ANCESTOR_SET_ENTRY_LEN) return
    const theirHex = proposerId.toString('hex')
    this.stats.proposalReceived += 1
    // CI-5（新鲜度）：版本必须比「我见过的该对端最高版本」新。
    // <= 说明是重复、乱序迟到、或已被撤回 —— 一律丢弃。
    const seen = this._proposalSeen.get(theirHex) || 0
    if (version <= seen) {
      this.stats.proposalStale += 1
      if (this.role === 'pub') {
        this._tracePush(this._rootTrace, { k: 'stale-seen', p: theirHex, t: targetId.toString('hex'), v: version }, 3000)
      }
      return
    }
    const withdrawn = this._proposalWithdrawn.get(theirHex) || 0
    if (version <= withdrawn) {
      this.stats.proposalStale += 1
      if (this.role === 'pub') {
        this._tracePush(this._rootTrace, { k: 'stale-withdrawn', p: theirHex, t: targetId.toString('hex'), v: version }, 3000)
      }
      return
    }
    // CI-5（链版本）：不得比我见过的该对端最高链版本更旧（回退 = 陈旧视图）
    const chainSeen = this._proposalChainSeen.get(theirHex) || 0
    if (chainVersion < chainSeen) {
      this.stats.proposalStale += 1
      this._sendProposalResult(conn, proposerId, version, PROPOSE_REJECT, PROPOSE_REASON_STALE)
      return
    }
    this._proposalSeen.set(theirHex, version)
    this._proposalChainSeen.set(theirHex, chainVersion)
    // ── P1c：主播协同提交 ──────────────────────────────────────
    // 主播是**唯一裁决点**：不管要约是被提名给它的还是被中转路由过来的，
    // 都由它按全局「候选边集合」裁决。
    if (isRootDecider) {
      this._rootDecideProposal(conn, proposerId, version, targetId)
      return
    }
    if (this.proposalRoot) {
      // 我是被提名的上游：本地只做「快筛」，然后**原样向上转**（可多跳）。
      // 快筛：提议者已经在我的祖先链上 -> 接受必然成环 -> 直接拒（省一趟往返）。
      if (this._chainHasPeer(proposerId)) {
        this._sendProposalResult(conn, proposerId, version, PROPOSE_REJECT, PROPOSE_REASON_CYCLE)
        this.stats.proposalRejected += 1
        this.stats.proposalRejectedCycle += 1
        return
      }
      this._relayProposalUp(conn, buf, proposerId, version)
      return
    }
    this._proposalQueue.push({ conn, id: proposerId, version, chainVersion, at: Date.now() })
    this._scheduleProposalDecision()
  }

  /**
   * 收到**中转**要约（FRAME_PROPOSE_ROUTED）：我只是路过，原样往上转。
   *
   * v1 的教训（150 观众实测）：只靠 `targetId == 自己` 判断，
   * 中转节点会把「路过」的要约当成「不是发给我的」直接丢掉 ——
   * 结果要约只能向上走**一跳**，主播几乎收不到要约。
   * 现在用独立帧区分「直达」与「中转」，payload 一路不变
   * （targetId 始终是被提名的上游，chainVersion 始终是提议者自己的链版本）。
   */
  _handleProposeRouted(conn, payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    if (buf.length < 25) return
    const proposerId = Buffer.from(buf.subarray(0, 8))
    const targetId = Buffer.from(buf.subarray(8, 16))
    const version = buf.readUInt32BE(16)
    const chainVersion = buf.readUInt32BE(20)
    const count = buf[24]
    if (buf.length < 25 + count * ANCESTOR_SET_ENTRY_LEN) return
    if (proposerId.equals(this.peerId)) return
    const theirHex = proposerId.toString('hex')
    this.stats.proposalReceived += 1
    const seen = this._proposalSeen.get(theirHex) || 0
    if (version <= seen) {
      this.stats.proposalStale += 1
      if (this.role === 'pub') {
        this._tracePush(this._rootTrace, { k: 'stale-seen', p: theirHex, t: targetId.toString('hex'), v: version }, 3000)
      }
      return
    }
    const withdrawn = this._proposalWithdrawn.get(theirHex) || 0
    if (version <= withdrawn) {
      this.stats.proposalStale += 1
      if (this.role === 'pub') {
        this._tracePush(this._rootTrace, { k: 'stale-withdrawn', p: theirHex, t: targetId.toString('hex'), v: version }, 3000)
      }
      return
    }
    const chainSeen = this._proposalChainSeen.get(theirHex) || 0
    if (chainVersion < chainSeen) {
      this.stats.proposalStale += 1
      return
    }
    this._proposalSeen.set(theirHex, version)
    this._proposalChainSeen.set(theirHex, chainVersion)
    // 到主播了 -> 裁决
    if (this.proposalRoot && this.role === 'pub') {
      this._rootDecideProposal(conn, proposerId, version, targetId)
      return
    }
    // 继续往上转（沿途记回程路径）
    this._relayProposalUp(conn, buf, proposerId, version)
  }

  /**
   * 把要约**向上路由**给我的上游（最终到主播）。
   *
   * 沿途要记住「这条要约是从哪条连接来的」，
   * 这样主播的决定回来时才能**原路向下**转发回去。
   *
   * 载荷**原样转发**：不改 targetId，也不改 chainVersion ——
   * 改写 chainVersion 会让主播按提议者维度的新鲜度检查把后续版本误判为陈旧。
   */
  _relayProposalUp(downConn, payload, proposerId, version) {
    this.stats.proposalRouted += 1
    // 回程路由表：key = 提议者 + 版本（提议者自己的版本号全局唯一于该提议者）
    const key = `${proposerId.toString('hex')}#${version}`
    this._pruneProposalRoutes()
    this._proposalRoutes.set(key, { downConn, at: Date.now() })
    // 我没有上游 -> 无法把要约送到主播 -> 直接拒（提议方会重新选举）
    if (!this.parent || !this.parentPeerId || !this.conns.has(this.parent)) {
      this._proposalRoutes.delete(key)
      this._sendProposalResult(downConn, proposerId, version, PROPOSE_REJECT, PROPOSE_REASON_NO_ROUTE)
      this.stats.proposalRejected += 1
      this.stats.proposalRouteFailed += 1
      return
    }
    if (!this._writeFrame(this.parent, FRAME_PROPOSE_ROUTED, 0, this.selfSeq, payload)) {
      this._proposalRoutes.delete(key)
      this._sendProposalResult(downConn, proposerId, version, PROPOSE_REJECT, PROPOSE_REASON_NO_ROUTE)
      this.stats.proposalRejected += 1
      this.stats.proposalRouteFailed += 1
    }
  }

  /** 清理过期的在途路由（决定没回来 / 子节点已撤回） */
  _pruneProposalRoutes() {
    const cutoff = Date.now() - PROPOSE_TIMEOUT_MS * 3
    for (const [k, v] of this._proposalRoutes) {
      if (!v || v.at < cutoff) this._proposalRoutes.delete(k)
    }
  }

  /**
   * P1c：主播裁决一条父边要约（**唯一裁决点**）。
   *
   * 判定只用**候选边集合**（`this._rootApproved`：child -> Set<parent>）：
   *   - 算目标 P 的**祖先并集**（沿所有候选父边做可达）；
   *   - 提议者 A 在祖先并集里 -> 拒绝（批准会闭合成环）；
   *   - 否则批准，并把 (A→P) 加进候选集合。
   *
   * 不变量 INV-ROOT（v2 口径）：
   *   (1) 「活边 ⊆ 候选边」：每条活边都先被主播批准过；
   *   (2) 「候选图无环」：归纳 —— 插入 (A→P) 的条件是「A ∉ P 的祖先并集」
   *       = 候选图里不存在 P⇝A 的路 = 插入后不成环；
   *       主播单线程串行裁决，没有「检查与写入之间状态变化」的窗口；
   *   (3) 「活图是候选图的子图」-> 活图必然无环。
   *
   * 候选边**基本只增不删**（撤回默认只记账，不删边 —— 见 `_rootWithdraw`），
   * 所以祖先并集只会变大 -> 判定**保守**（宁可多拒，不能漏判）。
   *
   * 第五轮 2-c 开的**唯一**例外：一条边的**所有版本**都被提议方自己
   * 撤回过 -> 该边绝不可能落定 -> 可以安全淘汰（证明见 `_rootWithdraw`）。
   * 淘汰掉的是「本来就不是活边」的边 -> 候选图仍是活图的超集 -> 不变量不变。
   */
  _rootDecideProposal(conn, proposerId, version, targetId) {
    this.stats.proposalRootDecided += 1
    // 第五轮 2-c：顺手清理过期的撤回记账（低频即可）
    if ((this.stats.proposalRootDecided & 0x0f) === 0) this._expireRootWithdrawals()
    const proposerHex = proposerId.toString('hex')
    const targetHex = targetId.toString('hex')
    if (proposerHex === targetHex) {
      // 自环：不可能成边
      this._sendProposalResult(conn, proposerId, version, PROPOSE_REJECT, PROPOSE_REASON_CYCLE)
      this.stats.proposalRootRejected += 1
      this.stats.proposalRootRejectedCycle += 1
      return
    }
    // 第五轮 2-c：**「撤回先到、批准后到」**的竞态。
    //
    // 撤回走**上行路**（提议者 -> 目标 -> … -> 主播），批准走**下行路**
    // （主播 -> 目标 -> … -> 提议者），两条路到主播的顺序**不可控**。
    // 如果这个版本已经被提议方撤回（`_rootWithdraw` 记过账），
    // 绝不能再批准它 —— 批准了就等于让一条「已经死掉」的要约变成候选边。
    const wm = this._rootWithdrawn.get(proposerHex)
    if (wm && wm.has(version)) {
      this._sendProposalResult(conn, proposerId, version, PROPOSE_REJECT, PROPOSE_REASON_WITHDRAWN)
      this.stats.proposalRootRejected += 1
      this.stats.proposalRootApprovedAfterWithdrawRejected += 1
      this._tracePush(this._rootTrace, { k: 'reject-withdrawn', p: proposerHex, t: targetHex, v: version }, 3000)
      return
    }
    // 目标在候选图里还没有父边 = 它「还没进树」（不一定是「链断」）。
    // 注意：主播自己不计入（它本来就没有父边，是树根）。
    // 祖先并集为空 -> 判定仍然完备（候选图是活图的超集）。
    const meHex = this.peerId.toString('hex')
    if (targetHex !== meHex && !this._rootApproved.has(targetHex)) {
      this.stats.proposalRootPathUnknown += 1
    }
    const ancestors = this._rootAncestors(targetHex)
    if (ancestors.has(proposerHex)) {
      // 提议者在目标的祖先并集里 -> 批准会成环
      this._sendProposalResult(conn, proposerId, version, PROPOSE_REJECT, PROPOSE_REASON_CYCLE)
      this.stats.proposalRootRejected += 1
      this.stats.proposalRootRejectedCycle += 1
      this._tracePush(this._rootTrace, { k: 'reject-cycle', p: proposerHex, t: targetHex, v: version }, 3000)
      return
    }
    // 批准：把 (提议者 -> 目标) 加进候选边集合（超集语义：只增不删）
    let set = this._rootApproved.get(proposerHex)
    if (!set) {
      set = new Set()
      this._rootApproved.set(proposerHex, set)
    }
    if (!set.has(targetHex)) {
      set.add(targetHex)
      this.stats.proposalRootCandidates += 1
    }
    let vmap = this._rootApprovedVersions.get(proposerHex)
    if (!vmap) {
      vmap = new Map()
      this._rootApprovedVersions.set(proposerHex, vmap)
    }
    vmap.set(version, targetHex)
    // 第五轮 2-c：记一笔「这条边被批准过的版本数」。
    // 配合 `_rootWithdraw` 里的 `dead` 计数，判断「这条边的所有版本
    // 是否都被提议方自己撤回过」-> 是的话这条边绝不可能落定 -> 可淘汰。
    let mm = this._rootEdgeMeta.get(proposerHex)
    if (!mm) {
      mm = new Map()
      this._rootEdgeMeta.set(proposerHex, mm)
    }
    const meta = mm.get(targetHex) || { total: 0, dead: 0 }
    meta.total += 1
    mm.set(targetHex, meta)
    this._sendProposalResult(conn, proposerId, version, PROPOSE_ACCEPT, PROPOSE_REASON_NONE)
    this.stats.proposalRootApproved += 1
    this._tracePush(this._rootTrace, { k: 'approve', p: proposerHex, t: targetHex, v: version }, 3000)
  }

  /**
   * 主播收到一条**撤回**（提议方超时撤回）。
   *
   * ── v2 口径（只增不删）为什么不能随便删边 ────────────────
   *   撤回走**上行路**（提议者 -> 目标 -> … -> 主播），
   *   批准走**下行路**（主播 -> 目标 -> … -> 提议者）。
   *   两条路的主播侧处理顺序**不可控**。若主播先处理撤回（删候选边）、
   *   后处理同一条要约的批准/迟到 ACK，提议者就可能**落定**一条
   *   已被从候选集删掉的边 —— 也就是「活边 ∉ 候选边」，
   *   直接打破 INV-ROOT 的第 (1) 条前提，真保证失效。
   *
   * ── 第五轮 2-c：**撤回驱动**的淘汰（安全判据）────────────
   *   删边仍然危险，但有一个**可证明安全**的例外：
   *
   *   「这条边的**所有版本**都被**提议方自己**撤回过」
   *     => 该版本绝不可能落定：
   *        撤回时提议方已经清空了 `_proposalPending`（`_withdrawProposal`），
   *        迟到的 ACCEPT 在 `_handleProposalResult` 里因版本配对失败被丢弃；
   *     => 所以这条边**不可能是活边**，把它从候选集合里删掉
   *        **不会**破坏「活边 ⊆ 候选边」；
   *     => 而且候选图仍然是活图的超集 -> 祖先并集仍然保守 -> 判定不漏判。
   *
   *   记录方式：
   *   - `_rootWithdrawn`：child -> Map(version -> 撤回时刻)
   *     （用来处理「撤回先到、批准后到」：批准路径要拒绝这个版本）
   *   - `_rootEdgeMeta`：child -> Map(parent -> {total, dead})
   *     （total = 被批准过的版本数，dead = 其中被撤回的版本数）
   *
   *   liveness 代价（候选集随批准次数膨胀）由
   *   `proposalRootCandidates` / `proposalRootWithdraw` /
   *   `proposalRootEdgeEvicted` 三个计数量化。
   */
  _rootWithdraw(childHex, version) {
    this.stats.proposalRootWithdraw += 1
    // 1) 记下「这个版本被撤回」：撤回与批准的到达顺序不可控，
    //    批准路径要靠这条记录拒绝「迟到的批准」。
    let wm = this._rootWithdrawn.get(childHex)
    if (!wm) {
      wm = new Map()
      this._rootWithdrawn.set(childHex, wm)
    }
    if (!wm.has(version)) wm.set(version, Date.now())
    // 2) 如果这个版本**被批准过**，把它从版本表里摘掉，并记一笔 dead
    const vmap = this._rootApprovedVersions.get(childHex)
    let targetHex = null
    if (vmap && vmap.has(version)) {
      targetHex = vmap.get(version)
      vmap.delete(version)
    }
    if (!targetHex) return true
    const mm = this._rootEdgeMeta.get(childHex)
    const meta = mm && mm.get(targetHex)
    if (!meta) return true
    meta.dead += 1
    // 3) 这条边的**所有版本**都被撤回过 -> 它绝不可能是活边 -> 可以淘汰
    if (meta.dead >= meta.total) {
      const set = this._rootApproved.get(childHex)
      if (set && set.delete(targetHex)) {
        this.stats.proposalRootEdgeEvicted += 1
        this._tracePush(this._rootTrace, { k: 'evict-edge', p: childHex, t: targetHex }, 3000)
      }
    }
    return true
  }

  /**
   * 第五轮 2-c：清理过期的「撤回记账」（TTL）。
   *
   * `_rootWithdrawn` 是长期存在的 Map，不清理会随运行时间单调增长。
   * 过期后，一个**迟到**的同版本批准可能被接受 —— 这是**安全**的：
   * 那条要约的提议方早已丢弃 pending，批准出来的那条边**不会成为活边**，
   * 只是让候选集多一条（保守方向）。
   */
  _expireRootWithdrawals() {
    if (!this._rootWithdrawn.size) return
    const now = Date.now()
    for (const [childHex, wm] of this._rootWithdrawn) {
      for (const [version, at] of wm) {
        if (now - at >= ROOT_WITHDRAW_TTL_MS) {
          wm.delete(version)
          this.stats.proposalRootWithdrawExpired += 1
        }
      }
      if (!wm.size) this._rootWithdrawn.delete(childHex)
    }
  }

  /**
   * 目标节点在**候选图**里的祖先**并集**（保守可达）。
   *
   * 候选图里一个节点可能有多个候选父边（父边变更过），
   * 所以可达要沿**所有**候选父边一起走（并集）——
   * 这样得到的祖先集合是真实祖先集合的**超集**，
   * 判定只会偏保守，不会漏掉真实祖先。
   *
   * @returns {Set<string>} 祖先 hex 集合（不含自己，不含主播）
   */
  _rootAncestors(nodeHex) {
    const out = new Set()
    const meHex = this.peerId.toString('hex')
    const seen = new Set([nodeHex])
    const stack = [nodeHex]
    while (stack.length) {
      const cur = stack.pop()
      const set = this._rootApproved.get(cur)
      if (!set) continue
      for (const p of set) {
        if (p === meHex) continue // 主播是树根，不算祖先节点
        if (seen.has(p)) continue
        seen.add(p)
        out.add(p)
        stack.push(p)
      }
    }
    return out
  }

  /** 收到要约的回应（ACCEPT / REJECT）或对端的撤回（WITHDRAW） */
  _handleProposalResult(conn, payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    if (buf.length < 14) return
    const refId = Buffer.from(buf.subarray(0, 8))
    const version = buf.readUInt32BE(8)
    const action = buf[12]
    const reason = buf[13]
    const refHex = refId.toString('hex')
    if (refHex === this.peerId.toString('hex')) {
      // 这是对我**自己**发出的要约的回应
      const p = this._proposalPending
      const sp = this._secondaryProposal
      // P4：冗余父边的要约**版本不同**（版本号全局唯一）-> 先按版本配对槽位。
      if (p && p.version === version) {
        if (this._proposalTimer) {
          clearTimeout(this._proposalTimer)
          this._proposalTimer = null
        }
        if (action === PROPOSE_ACCEPT) {
          this._proposalPending = null
          this._commitParent(conn, p.id)
        } else if (action === PROPOSE_REJECT) {
          this._proposalPending = null
          this.stats.proposalRejectReceived += 1
          if (reason === PROPOSE_REASON_MUTUAL) this.stats.proposalRejectedMutual += 1
          // 第五轮 1-b：把**拒绝原因**和**被拒的对端**一起传下去 ——
          // 只有知道「为什么被拒」和「被谁拒的」，才能决定
          // 「换更近的候选 / 换个人 / 等反向边 / 降权换人」。
          this._noteProposalReject(reason, p.id)
          this._electParent()
        }
        return
      }
      if (sp && sp.version === version) {
        if (this._secondaryProposalTimer) {
          clearTimeout(this._secondaryProposalTimer)
          this._secondaryProposalTimer = null
        }
        if (action === PROPOSE_ACCEPT) {
          this._secondaryProposal = null
          this.stats.multiParentSecondaryAccepted += 1
          this._commitSecondaryParent(conn, sp.id, sp.version)
        } else if (action === PROPOSE_REJECT) {
          this._secondaryProposal = null
          this.stats.multiParentSecondaryRejected += 1
          // 被拒 -> 退避后换个候选再试（否则这条冗余边永远补不上，
          // 「断链时零等待提升」这个收益就没有前提了）。
          this._scheduleElectRetry()
        }
        return
      }
      return // 陈旧 / 无关的回应
    }
    // P1c：中转节点收到主播的决定 -> **原路向下**转发给我下面那个节点
    if (action === PROPOSE_ACCEPT || action === PROPOSE_REJECT) {
      const key = `${refHex}#${version}`
      const route = this._proposalRoutes.get(key)
      if (route) {
        this._proposalRoutes.delete(key)
        this.stats.proposalResultForwarded += 1
        this._sendProposalResult(route.downConn, refId, version, action, reason)
        return
      }
    }
    // 对端撤回了它发给我的要约：记下来，迟到的要约必须丢弃
    if (action === PROPOSE_WITHDRAW) {
      const prev = this._proposalWithdrawn.get(refHex) || 0
      if (version > prev) this._proposalWithdrawn.set(refHex, version)
      // P1c：撤回要**向上**传到主播（主播据此知道「这条要约死了」，
      // 用于 liveness 观测；候选边本身**不删**，见 `_rootWithdraw`）。
      if (this.proposalRoot) {
        if (this.role === 'pub') {
          this._rootWithdraw(refHex, version)
        } else if (this.parent && this.conns.has(this.parent)) {
          this._writeFrame(this.parent, FRAME_PROPOSE_RESULT, 0, this.selfSeq, buf)
        }
      }
    }
  }

  /** 安排一次裁决（视图稳定窗口过去后再拍板） */
  _scheduleProposalDecision() {
    if (this._proposalDecisionTimer) return
    const settle = Math.max(1, this.proposalSettleMs)
    this._proposalDecisionTimer = setTimeout(() => {
      this._proposalDecisionTimer = null
      this._decideProposals()
      if (this._proposalQueue.length) this._scheduleProposalDecision()
    }, Math.max(5, Math.floor(settle / 2)))
    if (this._proposalDecisionTimer.unref) this._proposalDecisionTimer.unref()
  }

  /**
   * 我的祖先链是不是**新鲜的**？
   *
   * 上游的链版本比我记录的更新 -> 我的链还没跟上 ->
   * 这时拍板（接受一条要约）就是拿着陈旧的链做结构性判定，
   * 有可能放行一条「其实会成环」的父边。
   *
   * 上游没给链版本（老版本对端 / 载荷太短）-> 按「未知但不阻塞」处理：
   * 阻塞会造成「永远不拍板」的活锁，比陈旧判定更糟。
   */
  _chainFresh() {
    if (!this.parent) return true
    const p = this.peers.get(this.parent)
    if (!p || p.chainVersion === undefined || p.chainVersion < 0) return true
    if (this._parentChainVersion < 0) return true
    return p.chainVersion <= this._parentChainVersion
  }

  /**
   * 裁决队列里的要约：等「我的链稳定了一个窗口」再决定。
   *
   * CI-6：如果我的祖先链刚变过（说明我的视图正在更新），就再等等 ——
   * 链更新到齐再拍板，能把「并发提交」窗口压到一个稳定窗口。
   * 有硬上限（settle×4），避免链一直变导致裁决被无限推迟。
   */
  _decideProposals() {
    const now = Date.now()
    const settle = Math.max(1, this.proposalSettleMs)
    const keep = []
    for (const item of this._proposalQueue) {
      const stableAt = Math.max(item.at, this._chainChangedAt) + settle
      const hardAt = item.at + settle * 4
      // 链陈旧 -> 继续等（链更新到了，_chainChangedAt 会推进，deadline 也会跟着推）
      const fresh = this._chainFresh()
      if ((now < stableAt || !fresh) && now < hardAt) {
        this.stats.proposalSettleDelayed += 1
        keep.push(item)
        continue
      }
      this._decideProposal(item)
    }
    this._proposalQueue = keep
  }

  /**
   * 对一条要约拍板（我是被要约方，决定接不接这个孩子）。
   *
   * 判定顺序**不能换**：
   *   1) CI-2：提议者在我的祖先链上 -> 接受会成环 -> 拒；
   *   2) CI-4：提议者已经是我的上游 -> 接受会构成 2 环 -> 拒；
   *   3) CI-3：互选 -> 按 peerId 大小，一方让步。
   * 先查链再查互选：链判定是**结构性**的（与顺序无关），
   * 互选让步只是**兜底**（决定谁让）。
   */
  _decideProposal(item) {
    // P1c 前提 (2)：root 模式下**只有主播能批准父边**。
    // 本地拍板路径必须被彻底堵死 —— 否则会出现「未经主播批准的活边」，
    // 「活边 ⊆ 候选边」失效，真保证失效。
    if (this.proposalRoot) {
      this.stats.proposalRootBlockedDirect += 1
      return
    }
    const theirHex = item.id.toString('hex')
    const myHex = this.peerId.toString('hex')
    // CI-2：他不能在我的祖先链上
    if (this._chainHasPeer(item.id)) {
      this._rejectProposal(item, PROPOSE_REASON_CYCLE)
      return
    }
    // CI-4：他不能已经是我的上游
    if (this.parentPeerId && this.parentPeerId.toString('hex') === theirHex) {
      this._rejectProposal(item, PROPOSE_REASON_CYCLE)
      return
    }
    // CI-3：互选 —— 双方同时提议。peerId 小的一方让步。
    if (this._proposalPending && this._proposalPending.id.toString('hex') === theirHex) {
      if (myHex < theirHex) {
        // 我让步：撤回我的要约，接受他的要约（他成为我的下游，我仍然没有上游）
        this._withdrawProposal('yield')
        this._acceptProposal(item)
        return
      }
      // 他让步：我保留自己的要约，拒绝他的
      this._rejectProposal(item, PROPOSE_REASON_MUTUAL)
      return
    }
    this._acceptProposal(item)
  }

  /** 接受一条要约（我成为对方的上游） */
  _acceptProposal(item) {
    // P1c 前提 (2)：root 模式下本地批准是**旁路**，必须堵死。
    if (this.proposalRoot) {
      this.stats.proposalRootBlockedDirect += 1
      return
    }
    this._sendProposalResult(item.conn, item.id, item.version, PROPOSE_ACCEPT, PROPOSE_REASON_NONE)
    this.stats.proposalAccepted += 1
  }

  /** 拒绝一条要约 */
  _rejectProposal(item, reason) {
    this._sendProposalResult(item.conn, item.id, item.version, PROPOSE_REJECT, reason)
    this.stats.proposalRejected += 1
    if (reason === PROPOSE_REASON_CYCLE) this.stats.proposalRejectedCycle += 1
    else if (reason === PROPOSE_REASON_MUTUAL) this.stats.proposalRejectedMutual += 1
  }

  /**
   * P4：**对称守卫** —— 主干边与冗余边不能指向同一个对端。
   *
   * 成因（跨机 c1 轮实测到的 `secondaryAlsoPrimary = 1` 的机制）：
   *   冗余要约与主干要约**同时在飞**、且打的是同一个对端时，
   *   由于冗余边**还没落定**（`this.secondaryParent` 仍是 null），
   *   主干选举里的「排除冗余边」条件（`_electParentInner`）**不生效**
   *   -> 主干要约也发给了同一个对端。
   *   两个 ACCEPT 按到达顺序处理：
   *     - 冗余先回 -> `_commitSecondaryParent()` 落定冗余边；
   *     - 主干后回 -> `_commitParent()` 把主干也设成同一个对端。
   *   结果：同一个对端**同时是主干和冗余** —— 冗余形同虚设（断链时
   *   没有第二条可提升的边），而且「冗余活边 ⊆ 候选边」的核对口径
   *   自相矛盾（一条边既是主干又是冗余）。
   *
   * 对称性：`_commitSecondaryParent()` 里已有反向守卫（主干先落定时
   * 冗余会被拒并记 `multiParentSecondaryConflictPrimary`），
   * 但 `_commitParent()` 之前**没有**对称的那一半 —— 就是这个缺口。
   *
   * 语义选择：**丢冗余、保主干**。
   *   - 主干是转发主干（hop / STATE.parentId / 取媒体都靠它），不能丢；
   *   - 冗余边的唯一价值是「断链时有第二条可提升的边」，
   *     而同一个对端当主干时这条边**已经就是主干**，
   *     再保留一条同对端的冗余边没有任何收益，只会让核对口径自相矛盾。
   *
   * @param {object} conn 主干候选连接
   * @param {Buffer} id 主干候选对端的 peerId
   * @returns {boolean} 是否丢弃了冗余边
   */
  _dropSecondaryIfSamePeer(conn, id) {
    if (!this.multiParent) return false
    if (!this.secondaryParent) return false
    const idHex = id ? Buffer.from(id).toString('hex') : null
    const same =
      this.secondaryParent === conn ||
      (!!idHex &&
        !!this.secondaryParentPeerId &&
        this.secondaryParentPeerId.toString('hex') === idHex)
    if (!same) return false
    this.secondaryParent = null
    this.secondaryParentPeerId = null
    this.stats.multiParentSecondaryDroppedByPrimary += 1
    this._tracePush(this._mpTrace, { k: 'drop-primary', t: idHex, c: this._connPeerHex(conn) }, 400)
    return true
  }

  /**
   * 父边**落定**（收到 ACCEPT）：这才是「我有了上游」的时刻。
   *
   * 落定之后做的事和第三轮的旧路径完全一致（记 hop、重算祖先链、
   * 告诉对端「我选你做上游」、广播状态、要 init）——
   * 区别只有一个：**父边是双方同意之后才有的**。
   */
  _commitParent(conn, id) {
    const peer = this.peers.get(conn)
    const prev = this.parent
    // P4：对称守卫 —— 主干要落的这个对端**已经有冗余边**时，丢掉冗余边。
    // （必须在赋 `this.parent` **之前**做：祖先集合是按「主干 + 冗余」的
    //  并集算的，先丢冗余再重算，集合才不会把一条已经不存在的边算进去。）
    const droppedSecondary = this._dropSecondaryIfSamePeer(conn, id)
    if (prev && prev !== conn) {
      this.children.delete(prev)
      // 父边**真的换了**（不是首次落定）：用于观测重挂载频率
      this.stats.parentChanged += 1
    }
    this.parent = conn
    this.parentPeerId = Buffer.from(id)
    const ph = peer ? peer.hop : HOP_UNKNOWN
    this.hop = ph === undefined || ph === HOP_UNKNOWN ? HOP_UNKNOWN : ph + 1
    const bloomChanged = this._refreshAncestorBloom()
    const setChanged = this._refreshAncestorSet()
    // P4：丢了冗余边 -> 祖先并集**变小** -> 必须告诉下游重新判定
    // （下游拿着旧的并集做防环判定，可能漏判一条成环边）。
    if (droppedSecondary && (bloomChanged || setChanged)) this._broadcastChainChange()
    this.stats.proposalCommitted += 1
    // 恢复口径（**对照与实验两组同一套**）：
    // 如果之前刚断过主干父边，这次落定就是「恢复」-> 记下断链到恢复的耗时。
    // 对照组（多父关）走这里 = 重新选举的恢复延迟；
    // 实验组（多父开）大多走 `_promoteSecondaryParent`（零等待）。
    if (this._parentLostAt) this._noteParentRecovery(Date.now() - this._parentLostAt)
    // 落定成功 -> 退避复位（下次遇到问题从最小档重新退避）
    this._proposalBackoffMs = 0
    this._proposalBackoffUntil = 0
    // 告诉对端「我选你做上游」（parentId = 对端 id），并让下游知道我的 hop 变了
    // 这里用**立即**广播：父边落定 = 我的链变了，下游必须马上知道
    // （链是防环判定的依据，晚 200 ms 可能让下游拿着陈旧的链拍板）。
    this._sendState(conn)
    this._broadcastStateNow()
    // P4：主干已定 -> 顺手尝试挂一条**冗余父边**（热备）。
    this._maybeElectSecondaryParent()
    this._maybeRequestInit()
  }

  /**
   * 记一次「上游断链 -> 恢复」的耗时（两组共用口径）。
   *
   * @param {number} ms 从主干断链到恢复完成的毫秒数
   */
  _noteParentRecovery(ms) {
    this._parentLostAt = 0
    this.stats.parentRecoveryCount += 1
    this.stats.parentRecoveryMsTotal += ms
    if (ms > this.stats.parentRecoveryMsMax) this.stats.parentRecoveryMsMax = ms
  }

  /**
   * P4：**冗余父边落定**（收到 ACCEPT）。
   *
   * 与 `_commitParent` 的三点区别（必须说清楚，否则语义会被误读）：
   *   1) **不改变 hop**：hop 描述的是「主干链」的位置。
   *      把冗余边算进 hop 会破坏「child.hop = parent.hop + 1」这条不变量。
   *   2) **不改 STATE 的 parentId**：对端因此**不会**把我当下游，
   *      我也**不从它取媒体** —— 冗余边是「热备」，不是第二条数据通路。
   *      （P4-b「活跃双父并行转发」是另一件事，本轮**没做**。）
   *   3) **必须刷新祖先集合**（并集口径变了）并广播给下游 ——
   *      否则下游拿着陈旧的祖先集合做防环判定，可能漏判一条成环边。
   *
   * @returns {boolean} 是否落定成功
   */
  _commitSecondaryParent(conn, id, version = 0) {
    if (!this.multiParent) return false
    if (!conn || !this.conns.has(conn)) return false
    const idHex = Buffer.from(id).toString('hex')
    const connHex = this._connPeerHex(conn)
    // P4 修正一：冗余边**不能**和主干边指向同一个对端。
    // 同一个 peer 同时是主干和冗余 = 其实没有冗余（断链时没有第二条可提升的边），
    // 而且会让「冗余活边 ⊆ 候选边」的核对口径自相矛盾（一条边既是主干又是冗余）。
    // 成因：选候选时排除的是**当时**的主干，主干之后可能换人。
    if (this.parent === conn || (this.parentPeerId && this.parentPeerId.toString('hex') === idHex)) {
      this.stats.multiParentSecondaryConflictPrimary += 1
      this._tracePush(this._mpTrace, { k: 'conflict', t: idHex, v: version, c: connHex }, 400)
      return false
    }
    // P4 修正二：回应的到达连接上的对端，必须就是我发要约的那个对端。
    // 不一致 = 这条回应不是「我要约的那条」的回应 -> 拒绝落定（否则会落定一条
    // 主播没有批准过的边，「活边 ⊆ 候选边」失效）。
    if (connHex && connHex !== idHex) {
      this.stats.multiParentSecondaryTargetMismatch += 1
      this._tracePush(this._mpTrace, { k: 'mismatch', t: idHex, v: version, c: connHex }, 400)
      return false
    }
    this.secondaryParent = conn
    this.secondaryParentPeerId = Buffer.from(id)
    this.stats.multiParentSecondaryCommitted += 1
    this._tracePush(this._mpTrace, { k: 'commit', t: idHex, v: version, c: connHex }, 400)
    const changedBloom = this._refreshAncestorBloom()
    const changedSet = this._refreshAncestorSet()
    if (changedBloom || changedSet) this._broadcastChainChange()
    // 让对端知道「我的祖先集合变了」（我的 hop 没变，parentId 也没变）
    this._sendState(conn)
    return true
  }

  /**
   * P4：把**冗余父边提升为主干父边**。
   *
   * 这是 P4 的核心收益点：**零等待**。
   * 不重新选举、不重新要约、不等主播 —— 这条边早就批准过了
   * （root 模式下主播批准过；非 root 模式本地两阶段批准过），
   * 所以提升之后「活边 ⊆ 主播候选边」依然成立。
   *
   * 提升后必须做的事：
   *   - hop := 新主干自报的 hop + 1（主干不变量重新成立）；
   *   - 给新主干发 STATE（parentId = 它）-> 它才会把我当下游、开始给我转发；
   *   - 广播状态（hop 变了）+ 广播链变化（祖先集合变了）。
   *
   * @param {boolean} countRecovery 是否计入「恢复延迟」口径（断链恢复 = true；
   *   其它原因（例如主动切到更近的冗余边）= false）
   * @returns {boolean} 是否提升成功
   */
  _promoteSecondaryParent(countRecovery = true) {
    const conn = this.secondaryParent
    if (!conn || !this.conns.has(conn)) return false
    const peer = this.peers.get(conn)
    const id = this.secondaryParentPeerId
    this.secondaryParent = null
    this.secondaryParentPeerId = null
    this.parent = conn
    this.parentPeerId = Buffer.from(id)
    const ph = peer ? peer.hop : HOP_UNKNOWN
    this.hop = ph === undefined || ph === HOP_UNKNOWN ? HOP_UNKNOWN : ph + 1
    this.stats.multiParentPromoted += 1
    const ms = this._parentLostAt ? Date.now() - this._parentLostAt : 0
    this.stats.multiParentPromotionMsTotal += ms
    if (ms > this.stats.multiParentPromotionMsMax) this.stats.multiParentPromotionMsMax = ms
    if (countRecovery && this._parentLostAt) this._noteParentRecovery(ms)
    const changedBloom = this._refreshAncestorBloom()
    const changedSet = this._refreshAncestorSet()
    // 告诉新主干「我现在是它的下游」（它才会开始给我转发）
    this._sendState(conn)
    this._broadcastStateNow()
    if (changedBloom || changedSet) this._broadcastChainChange()
    // 主干换人了 -> 顺手再挂一条冗余边（限频会挡住连续尝试）
    this._maybeElectSecondaryParent()
    this._maybeRequestInit()
    return true
  }

  /**
   * 取某条连接上对端的 peerId（hex）；未知返回 null。
   * @param {object} conn
   * @returns {string|null}
   */
  _connPeerHex(conn) {
    const p = conn ? this.peers.get(conn) : null
    return p && p.id ? p.id.toString('hex') : null
  }

  /**
   * 追加一条诊断轨迹（环形缓冲，有界；纯诊断，不影响判定）。
   * @param {Array} buf 轨迹缓冲
   * @param {object} ev 事件
   * @param {number} cap 上限
   */
  _tracePush(buf, ev, cap) {
    buf.push(ev)
    if (buf.length > cap) buf.splice(0, buf.length - cap)
  }

  /**
   * P4：向一个候选发出**冗余父边**的要约。
   *
   * 与主干要约**分开记账**（`_secondaryProposal`），但版本号共用
   * `_proposalVersion` —— 版本全局唯一，回应回来时能唯一配对到正确槽位。
   *
   * 限频：`_secondaryLastAttemptAt` 保证不会因为「每次 STATE 都触发选举」
   * 而反复发要约（那会变成紧循环 —— v1 的教训）。
   *
   * @returns {boolean} 是否发出
   */
  _sendSecondaryProposal(cand) {    if (!this.multiParent) return false
    const conn = cand.conn
    if (!conn || !this.conns.has(conn)) return false
    if (this.secondaryParent === conn) return true
    if (this._secondaryProposal && this._secondaryProposal.conn === conn) return true
    const now = Date.now()
    if (now - this._secondaryLastAttemptAt < MULTI_PARENT_ATTEMPT_INTERVAL_MS) return false
    this._secondaryLastAttemptAt = now
    this._proposalVersion = (this._proposalVersion + 1) >>> 0
    if (this._proposalVersion === 0) this._proposalVersion = 1
    const version = this._proposalVersion
    const chain = this.ancestorSet && !this.ancestorSetTruncated ? this.ancestorSet.slice() : []
    const payload = Buffer.alloc(25 + chain.length * ANCESTOR_SET_ENTRY_LEN)
    this.peerId.copy(payload, 0)
    Buffer.from(cand.id).copy(payload, 8)
    payload.writeUInt32BE(version, 16)
    payload.writeUInt32BE(this._chainVersion >>> 0, 20)
    payload[24] = chain.length
    for (let i = 0; i < chain.length; i++) {
      chain[i].copy(payload, 25 + i * ANCESTOR_SET_ENTRY_LEN)
    }
    if (!this._writeFrame(conn, FRAME_PROPOSE, 0, this.selfSeq, payload)) return false
    this._secondaryProposal = { conn, id: Buffer.from(cand.id), version, at: now }
    this.stats.multiParentSecondarySent += 1
    this._tracePush(this._mpTrace, {
      k: 'send',
      t: Buffer.from(cand.id).toString('hex'),
      v: version,
      c: this._connPeerHex(conn),
    }, 400)
    this._armSecondaryProposalTimer()
    return true
  }

  /** 撤回冗余父边的要约（超时） */
  _withdrawSecondaryProposal(why) {
    const p = this._secondaryProposal
    if (!p) return
    this._secondaryProposal = null
    if (this._secondaryProposalTimer) {
      clearTimeout(this._secondaryProposalTimer)
      this._secondaryProposalTimer = null
    }
    this._sendProposalResult(p.conn, this.peerId, p.version, PROPOSE_WITHDRAW,
      why === 'timeout' ? PROPOSE_REASON_TIMEOUT : PROPOSE_REASON_NONE)
    if (why === 'timeout') this.stats.multiParentSecondaryTimeout += 1
  }

  /** 冗余要约超时：撤回并重新触发选举（限频会挡住连续尝试） */
  _armSecondaryProposalTimer() {
    if (this._secondaryProposalTimer) clearTimeout(this._secondaryProposalTimer)
    this._secondaryProposalTimer = setTimeout(() => {
      this._secondaryProposalTimer = null
      if (!this._secondaryProposal) return
      this._withdrawSecondaryProposal('timeout')
      this._scheduleElectRetry()
    }, PROPOSE_TIMEOUT_MS)
    if (this._secondaryProposalTimer.unref) this._secondaryProposalTimer.unref()
  }

  /**
   * P4：尝试建立一条**冗余父边**（热备）。
   *
   * 选谁：**除主干外的次优候选**（hop 升序、同跳按 peerId 升序）。
   * 与主干选举用同一套守卫：
   *   - 祖先守卫（选它会不会成环）；
   *   - root 模式下必须支持两阶段提交（否则拿不到主播批准）。
   *
   * 第五轮 2-b：**冗余边准入三判据**（新增，每个都有计数）：
   *   1. **hop 更近**：冗余候选不得比我慢（`cand.hop + 1 <= this.hop`）。
   *      冗余边的意义是「更近的备份」；比我还远的对端当冗余上游，
   *      提升时反而会把主干带远（`_promoteSecondaryParent` 按新主干 hop+1 记）。
   *   2. **连接稳定期足够长**：这条连接至少已经存在 `SECONDARY_MIN_AGE_MS`。
   *      刚接上的连接还没交换过状态，对它的 hop 只是猜测；
   *      过早建立冗余边 -> 提升时才发现它其实更远 / 已经成环。
   *   3. **不在我下游集合里**：下游不能同时当我的上游。
   *
   * 不试的情况：没有主干 / 已经有冗余边 / 冗余要约在飞 / 限频未到 / 没有候选。
   *
   * @returns {boolean} 是否发出了冗余要约
   */
  _maybeElectSecondaryParent() {
    if (!this.multiParent) return false
    if (!this.parent) return false
    if (this.secondaryParent) return false
    if (this._secondaryProposal) return false
    const now = Date.now()
    const cands = []
    for (const [conn, p] of this.peers) {
      if (!p.id || p.id.length !== 8) continue
      if (conn === this.parent) continue
      if (conn === this.secondaryParent) continue
      if (Buffer.compare(p.id, this.peerId) === 0) continue
      // 第五轮 2-b 判据 (3)：对端已经选了我做上游 -> 它是我的下游，
      // 不能同时当我的上游（`children` 是**已确认**的下游连接集合）。
      if (this.children.has(conn)) {
        this.stats.secondarySkipDownstream += 1
        continue
      }
      if (p.parentId && this.peerId.equals(p.parentId)) {
        this.stats.secondarySkipDownstream += 1
        continue
      }
      // 第五轮 2-b 判据 (2)：连接稳定期
      const age = p.attachedAt ? now - p.attachedAt : 0
      if (age < SECONDARY_MIN_AGE_MS) {
        this.stats.secondarySkipYoung += 1
        continue
      }
      const ch = p.role === 'pub' ? 0 : p.hop
      if (ch === HOP_UNKNOWN) continue
      // 第五轮 2-b 判据 (1)：冗余候选**不得比我更深**。
      //
      // 【口径说明（与批准稿「hop 更近」的偏差，已记录在案）】
      // 字面口径「ch + 1 <= my.hop」（必须**严格更近**）与 P4 的既定设计
      // 直接冲突：R4 §9.2 写明「冗余边**不改变 hop 语义**，冗余边两端的
      // hop 关系由各自的主干链决定」，而主干本身就是按 hop 升序选出来的
      // **最近**候选 —— 若要求冗余候选严格更近，它必然不存在
      // （唯一更近的那个已经当了主干），功能会整体失效。
      //
      // 因此这里取「**不比我还远**」（ch <= my.hop）：
      //   - 允许：同跳（现实里最常见的热备：挂在同层的另一个上游）
      //     与更近（更靠近主播）；
      //   - 拒绝：比我**更深**的对端（挂上去只会让我的位置更差，
      //     且多半落进我的下游侧）。
      // 计数口径不变（secondarySkipHop）。
      if (this.hop === HOP_UNKNOWN || ch > this.hop) {
        this.stats.secondarySkipHop += 1
        continue
      }
      cands.push({ conn, id: p.id, hop: ch, peer: p })
    }
    cands.sort((a, b) => (a.hop - b.hop) || Buffer.compare(a.id, b.id))
    for (const c of cands) {
      if (this._wouldFormCycle(c.peer)) continue
      if (this.proposalRoot && !c.peer.proposalSupported) {
        this.stats.proposalRootSkippedUnsupported += 1
        continue
      }
      this.stats.secondaryAdmitted += 1
      return this._sendSecondaryProposal(c)
    }
    return false
  }

  /**
   * 收到对端状态：更新 peer 表 + 选上游/下游。
   *
   * 协议约定：STATE 里的 parentId = **我选的 parent 的 peerId**（不是我自己的 id）。
   * 于是「对端把 parentId 设成我」=> 对端选了我做上游 => 对端是我的下游。
   */
  _handleState(conn, theirSeq, payload) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.alloc(0)
    // 步骤 2 追加的扩展字段：flags(1) + children(1)；步骤 3 再追加 freeSlots(1)
    const flags = buf.length >= 20 ? buf[19] : 0
    const children = buf.length >= 21 ? buf[20] : -1
    const freeSlots = buf.length >= 22 ? buf[21] : -1
    this._applyPeerState(conn, theirSeq, {
      peerId: buf.length >= 8 ? Buffer.from(buf.subarray(0, 8)) : null,
      parentId:
        buf.length >= 16 && buf.subarray(8, 16).some((b) => b !== 0)
          ? Buffer.from(buf.subarray(8, 16))
          : null,
      role: buf.length >= 17 && buf[16] === 1 ? 'pub' : 'peer',
      hop: buf.length >= 19 ? buf.readUInt16BE(17) : HOP_UNKNOWN,
      seqKind: 0,
      /** 对端自报「我已经拿到过 init」（它缺不缺数据） */
      peerHasInit: !!(flags & 0x01),
      /** 对端自报「我支持扩展字段」——children 计数是否可信 */
      extSupported: !!(flags & 0x02),
      /** 对端自报的下游数量；-1 = 未知（旧版 peer / 载荷太短） */
      childrenReported: children,
      /** 步骤 3：对端自报「我支持容量通告」 */
      capacitySupported: !!(flags & STATE_FLAG_CAPACITY),
      /** 步骤 3：对端自报的剩余槽位；-1 = 未知 */
      freeSlotsReported: freeSlots,
      /** 第四轮 P1b：对端自报的祖先链版本（u16；-1 = 未知 / 载荷太短） */
      chainVersion: buf.length >= 24 ? buf.readUInt16BE(22) : -1,
      /** 第四轮 P1b：对端是否支持「父边两阶段提交」 */
      proposalSupported: !!(flags & STATE_FLAG_PROPOSAL),
      /** 对端是否支持弹幕帧（能力位 bit6）；老版本没有这一位 -> 不支持 */
      chatSupported: !!(flags & STATE_FLAG_CHAT),
      /** 步骤 4：对端自报的祖先集合（256 位 Bloom，null = 载荷太短/不支持） */
      ancestorBloom:
        buf.length >= ANCESTOR_BLOOM_OFFSET + ANCESTOR_BLOOM_BYTES
          ? Buffer.from(
              buf.subarray(
                ANCESTOR_BLOOM_OFFSET,
                ANCESTOR_BLOOM_OFFSET + ANCESTOR_BLOOM_BYTES
              )
            )
          : null,
      /** 步骤 4：对端是否支持祖先集合扩展 */
      ancestorsSupported: !!(flags & STATE_FLAG_ANCESTORS),
      /**
       * 步骤 5：对端自报的**精确**祖先集合（每项 4 字节指纹）；
       * null = 载荷太短 / 对端不支持。
       */
      ancestorSet: (() => {
        if (!(flags & STATE_FLAG_ANCESTOR_SET)) return null
        if (buf.length < ANCESTOR_SET_OFFSET + 1) return null
        const count = buf[ANCESTOR_SET_OFFSET]
        if (buf.length < ANCESTOR_SET_OFFSET + 1 + count * ANCESTOR_SET_ENTRY_LEN) return null
        const out = []
        for (let i = 0; i < count; i++) {
          out.push(
            Buffer.from(
              buf.subarray(
                ANCESTOR_SET_OFFSET + 1 + i * ANCESTOR_SET_ENTRY_LEN,
                ANCESTOR_SET_OFFSET + 1 + (i + 1) * ANCESTOR_SET_ENTRY_LEN
              )
            )
          )
        }
        return out
      })(),
    })
  }

  /**
   * 把对端自报的状态（包序号 / peerId / parentId / role / hop）写进 peer 表，
   * 并走一遍下游判定与上游选举。
   *
   * STATE 帧和保活帧（PING/PONG）**共用这一条路径**：
   * 保活把同一组字段带过来，所以直播空闲期对端状态也不会过期，
   * 上游选举不必等下一次 STATE。
   */
  _applyPeerState(conn, theirSeq, state) {
    const peer = this.peers.get(conn)
    if (!peer) return
    if (state.peerId && state.peerId.length === 8) peer.id = state.peerId
    peer.parentId = state.parentId || null
    peer.role = state.role === 'pub' ? 'pub' : 'peer'
    peer.hop = state.hop === undefined ? HOP_UNKNOWN : state.hop
    peer.seq = theirSeq
    // 对端自报的序号性质：0 = 连续进度，1 = bootstrap 水位（其下可能有洞）
    peer.seqKind = state.seqKind === 1 ? 1 : 0
    peer.at = Date.now()
    // 步骤 2 追加的对端自报字段：
    //  - peerHasInit：对方手上有没有 init（我据此判断它「缺不缺数据」）
    //  - extSupported / childrenReported：对方的下游数量（我据此判断它是不是叶子）
    if (state.peerHasInit !== undefined) peer.peerHasInit = !!state.peerHasInit
    if (state.extSupported !== undefined) peer.extSupported = !!state.extSupported
    // 对端是否支持弹幕帧：STATE 和保活共用这条路径，两边都会带这个位
    if (state.chatSupported !== undefined) peer.chatSupported = !!state.chatSupported
    if (state.childrenReported !== undefined) {
      peer.childrenReported = state.extSupported ? state.childrenReported : -1
    }
    // 步骤 3：对端自报的剩余槽位（它还能接几个 peer）
    // 只有对方明确说「支持容量通告」才采信，否则按 -1（未知）处理。
    if (state.capacitySupported !== undefined) {
      peer.capacitySupported = !!state.capacitySupported
      if (peer.capacitySupported) {
        const fs = state.freeSlotsReported
        if (fs !== undefined && fs >= 0) {
          peer.freeSlots = fs
          this.stats.peerFreeSlotsReported += 1
        }
      }
    }
    // 第四轮 P1b：对端是否支持「父边两阶段提交」。
    // 不支持 -> 我不能对它发要约（它听不懂），只能走旧的「选完立刻生效」路径。
    if (state.proposalSupported !== undefined) {
      peer.proposalSupported = !!state.proposalSupported
    }
    // 第四轮 P1b：对端自报的祖先链版本（用来识别它给我的陈旧视图）
    if (state.chainVersion !== undefined && state.chainVersion >= 0) {
      peer.chainVersion = state.chainVersion
    }
    // 步骤 4：对端自报的祖先集合（Bloom）
    // 我的上游换了祖先（它的上游变了）-> 我的祖先集合也跟着变 ->
    // 必须告诉我的下游，否则它们会拿着过期的祖先集合做防环判断。
    if (state.ancestorBloom) {
      const changed =
        !peer.ancestorBloom || !peer.ancestorBloom.equals(state.ancestorBloom)
      peer.ancestorBloom = state.ancestorBloom
      peer.ancestorsSupported = true
      this.stats.ancestorBloomSeen += 1
      if (changed && this.parent === conn) {
        if (this._refreshAncestorBloom()) this._broadcastChainChange()
      }
    } else if (state.ancestorsSupported !== undefined) {
      peer.ancestorsSupported = !!state.ancestorsSupported
    }
    // 步骤 5：对端自报的**精确**祖先集合。
    // 我的上游换了祖先（它的上游变了）-> 我的祖先集合也跟着变 ->
    // 必须告诉我的下游，否则它们会拿着过期的祖先集合做防环判断。
    if (state.ancestorSet) {
      const prev = peer.ancestorSet
      let changed = !prev || prev.length !== state.ancestorSet.length
      if (!changed) {
        for (let i = 0; i < prev.length; i++) {
          if (!prev[i].equals(state.ancestorSet[i])) {
            changed = true
            break
          }
        }
      }
      peer.ancestorSet = state.ancestorSet
      peer.ancestorSetTruncated = false
      this.stats.ancestorSetSeen += 1
      if (changed && this.parent === conn) {
        // 我的上游的祖先集合变了 -> 我的集合跟着变 -> 广播给下游（否则下游的判定是陈旧的）
        // 注意用 `_broadcastChainChange`：链是防环判定的依据，
        // 两阶段提交模式下必须**立即**广播（晚 200 ms 可能让对端拿着陈旧的链拍板）。
        if (this._refreshAncestorSet()) this._broadcastChainChange()
      }
    }
    // 第四轮 P1b：记录「我的链现在反映的是上游的哪个链版本」。
    // 上游的链版本比我记录的更新 -> 说明**我的链是陈旧的** ->
    // 两阶段提交拍板前必须先等它更新（见 `_chainFresh`）。
    if (this.parent === conn && state.chainVersion !== undefined && state.chainVersion >= 0) {
      this._parentChainVersion = state.chainVersion
    }
    // 诊断：待定连接（已接入但还没收到过对端状态）在这里「活过来」
    if (!peer.stateSeen) {
      peer.stateSeen = true
      if (this.stats.pendingNow > 0) this.stats.pendingNow -= 1
      this.stats.pendingStateOk += 1
      // 步骤 2：宽限槽位里的新人到齐了状态 -> 现在才裁决「要不要为了它踢掉一个叶子」
      if (peer.pendingAttach) {
        peer.pendingAttach = false
        this.stats.pendingAttachSettled += 1
        // 宽限槽位里的新人到齐了状态 -> 现在才裁决「要不要为了它踢掉一个叶子」
        if (peer.needsSettle) {
          peer.needsSettle = false
          this._settlePendingAttach(conn, peer)
        }
      }
    }
    // 包序号同步的副产品：发现对方比我新（我落后了）——只记账，不在这里发请求，
    // 免得保活引发补发风暴（补发请求由既有的缺口路径统一管）。
    if (theirSeq > this.selfSeq + 1) this.stats.peerAhead += 1

    // 对端选了我做上游 -> 它是我的下游；否则我不再往它推（避免同一份数据走多条路径）
    if (peer.parentId && this.peerId.equals(peer.parentId)) {
      // 只在「**首次**成为下游」时记账：这个判断每个 STATE / PING / PONG 帧都会走到，
      // 按帧自增会把「连接数」放大成「帧数」。
      this.children.add(conn)
      // 候选连上的连接成了我的下游（对端把我当上游）-> 我在给它转发
      if (peer.wasCandidate && !this.candidateDownstreamConns.has(conn)) {
        this.candidateDownstreamConns.add(conn)
        this.stats.candidateDownstream += 1
      }
      if (this.parent === conn) {
        // 互选成环兜底：对端已经把我当上游，我就不能再当它的上游。
        // （hop 规则下这几乎不会发生，但选举与状态到达之间存在竞态，必须收口。）
        //
        // 这里把 hop 重置成 HOP_UNKNOWN 是「hop 单调不增」的**唯一例外**：
        // 它不是「变得更远」，而是「不知道自己在哪」—— 重新选举时会重新赋值。
        this.parent = null
        this.parentPeerId = null
        this.hop = HOP_UNKNOWN
      }
    } else {
      this.children.delete(conn)
    }

    // 上游选举（按 hop；主播是源头，不需要上游）
    if (this.role !== 'pub') this._electParent()

    // 媒体关系不足 -> 继续在 DHT 里找 peer
    if (this.mediaRelations() < MIN_MEDIA_RELATIONS && this.swarm) {
      try {
        this.swarm.flush()
      } catch {
        /* ignore */
      }
    }
  }

  _peerSeq(conn) {
    const p = this.peers.get(conn)
    return p ? p.seq : 0
  }

  /**
   * 收到媒体包。
   * FILL（补发）与 BOOTSTRAP（兜底）都不推进连续性；
   * 只有连续到达的包才会推进 selfSeq 并交给渲染层。
   */
  _handleMedia(conn, flags, seq, payload) {
    if (seq <= 0 && !(flags & FLAG_BOOTSTRAP)) return // 序号 0 只属于 bootstrap

    // 诊断：这条连接对我有数据贡献（它给我发了媒体）
    // 注意 mediaFrom 只在这里记一次：_forward() 里不再重复计数
    const mp = this.peers.get(conn)
    if (mp) mp.mediaFrom += 1

    if (flags & FLAG_BOOTSTRAP) {
      // 兜底包先存下来：中继可以直接用它回答下游的 init 请求，
      // 不必每次都等上游再绕一圈。
      this.lastBootstrap = { seq, payload: Buffer.from(payload) }

      // 转发给还在等初始化的下游。
      // 注意：**不能因为我自己的 selfSeq 已经比它新就丢掉**——
      // 中继早就收到了更靠后的直播包，bootstrap 对它自己是「过期」的，
      // 但对落后的下游仍然是它唯一的续播手段（bootstrap 中继链就断在这里）。
      const targets = new Set()
      for (const child of [...this.pendingBootstrap]) targets.add(child)
      for (const child of [...this.children]) {
        const cp = this.peers.get(child)
        if (cp && (cp.seq === 0 || cp.seq < seq)) targets.add(child)
      }
      for (const t of targets) {
        if (!this.conns.has(t)) continue
        this._writeFrame(t, FRAME_MEDIA, FLAG_BOOTSTRAP, seq, payload)
        this.pendingBootstrap.delete(t)
        const tp = this.peers.get(t)
        if (tp) tp.mediaTo += 1
      }

      // 兜底包是「另一段流的开头」，只能在真正需要重新起步时用。
      // 如果它的序号还不如我手上的新（迟到的旧 bootstrap），直接丢掉：
      //  - 覆盖 selfSeq 会让连续序号倒退，之后的直播包全被判成过期而停流；
      //  - 交给渲染层会让它无谓地重建 MediaSource，还会把两段流拼在一起。
      //
      // 唯一要破例的情况：**我还没有 init 段**，而这份 bootstrap 的水位线
      // 正好等于我的 seq —— 也就是「我已经和对方同步到同一个位置了，
      // 但对方的尾段正好带着我缺的 init」。
      // （这是常见竞态：请求方在等 init 的这几百毫秒里已经把直播分片收齐，
      //  水位线追平了应答方，对方自产的 bootstrap 就会被这条规则判成过期。）
      // 这时接受它是安全的：渲染层会 reset 成「init + 关键帧尾巴」，
      // 尾巴正好结束在我的 seq 上，之后收到的直播分片接着往下拼，字节连续。
      if (seq < this.selfSeq || (seq === this.selfSeq && this._initSeen)) {
        this.stats.stale += 1
        return
      }
      this.stats.bootstrapRecv += 1
      this.recvHigh = Math.max(this.recvHigh, seq)
      this.selfSeq = seq
      // 诊断：这条连接确实给过我 init 段（被踢者身份判定用）
      const bp = this.peers.get(conn)
      if (bp) bp.initSeen = true
      // bootstrap 是「水位线」：它把连续序号直接推到 watermark，
      // watermark 以下的分片我并没有真的收到（内容还在洞里），
      // 所以这个序号性质要在保活里如实告诉对端。
      this.seqHasHoles = true
      // 拿到了 init 段：停掉主动请求。
      this._initSeen = true
      this._cancelInitRequest()
      // 这份 blob 是「另一段流的开头」：中继 framer 要从头重建，
      // 否则会把旧字节和新字节接在一起（尾段就对不上水位线了）。
      this._relayFramerFeed(payload, true, seq)
      this.emit('media', { seq, payload, flags, bootstrap: true })
      return
    }

    if (flags & FLAG_FILL) {
      // 补发包：进缓存 + 只往「还缺这个包」的下游转发。
      //
      // 这里不能无条件下游转发：补发包会在「上游↔下游」之间来回弹射，
      // 一次补发能放大成上万帧（多 peer 场景实测过），把带宽和 CPU 全吃掉。
      // 判据是下游**广播的序号**：对方的序号 >= 这个包的序号，说明人家已经有了。
      this._cachePut(seq, payload)
      this.stats.fillRecv += 1
      this._noteFillSeq(seq)
      this._advance()
      for (const conn of this._pushFillTargets(seq)) {
        this._writeFrame(conn, FRAME_MEDIA, FLAG_FILL, seq, payload)
        this.stats.relayed += 1
        const fp = this.peers.get(conn)
        if (fp) fp.mediaTo += 1
      }
      return
    }

    if (seq <= this.selfSeq) {
      this.stats.stale += 1 // 过期 / 重复
      return
    }

    this._cachePut(seq, payload)
    this.recvHigh = Math.max(this.recvHigh, seq)

    // 有缺口 -> 记下来并向上游要
    if (seq > this.selfSeq + 1) {
      this.stats.gaps += 1
      this._noteGap(this.selfSeq + 1)
    }

    this._advance()
    this._forward(seq, payload, flags, conn)
  }

  /** 把缓存里连续的包交给渲染层。
   *
   * 注意：交付之后**不**把缓存条目删掉——缓存的用途是回应下游的补发请求，
   * 删掉就等于中继节点没有能力替别人补包了。条目由时间/数量窗口淘汰。
   */
  _advance() {
    let advanced = false
    for (;;) {
      const next = this.selfSeq + 1
      const buf = this.cache.get(next)
      if (!buf) break
      this.selfSeq = next
      advanced = true
      // 喂给中继 framer：喂的是**交付顺序**（= 连续顺序），
      // 所以尾段的最后一个字节正好对应 selfSeq 那一包。
      this._relayFramerFeed(buf, false, next)
      this.emit('media', { seq: next, payload: buf, flags: 0, bootstrap: false })
    }
    // 序号推进后要让下游知道「我这边有更新的包了」，
    // 否则下游永远等不到被选中做上游（上游选举靠 hop，hop 变了要广播）。
    if (advanced) this._broadcastState()
    // 缺口补齐了 -> 取消等待
    if (this.reqFrom && this.selfSeq >= this.reqFrom) {
      this.reqFrom = 0
      this.gapSince = 0
      if (this.reqTimer) {
        clearTimeout(this.reqTimer)
        this.reqTimer = null
      }
    }
  }

  /** 把自己最新的序号广播给所有 peer（带节流，避免每包都发） */
  _broadcastState() {
    const now = Date.now()
    if (this._lastStateAt && now - this._lastStateAt < 200) {
      if (!this._statePending) {
        this._statePending = true
        this._stateTimer = setTimeout(() => {
          this._statePending = false
          this._stateTimer = null
          this._broadcastState()
        }, 220)
        if (this._stateTimer.unref) this._stateTimer.unref()
      }
      return
    }
    this._lastStateAt = now
    for (const conn of this.conns) this._sendState(conn)
  }

  /**
   * 祖先链变了之后广播自己的状态。
   *
   * 两阶段提交模式（P1b）下必须**立即**广播：链是防环判定的依据，
   * 晚 200 ms（节流窗口）就可能让对端拿着陈旧的链拍板。
   * 关闭两阶段提交时保持第三轮的原样（对照组与实验组只差一个开关，
   * 广播节奏也要一致，否则对照不公平）。
   */
  _broadcastChainChange() {
    if (this.proposalMode) this._broadcastStateNow()
    else this._broadcastState()
  }

  /**
   * **立即**广播自己的状态（不节流）。
   *
   * 只在「祖先链变了」的时候用：链是防环判定的依据，
   * 晚 200 ms（节流窗口）就可能让对端拿着**陈旧的链**拍板 ->
   * 在 P1b 的两阶段提交里，这正是「接受一条会成环的父边」的入口。
   * 链变化是低频事件（换上游 / 上游换祖先），立即广播的代价可以接受。
   */
  _broadcastStateNow() {
    this._lastStateAt = Date.now()
    for (const conn of this.conns) this._sendState(conn)
  }

  /** 记录缺口并（合并后）向上游发 REQ */
  _noteGap(from) {
    if (!this.reqFrom || this.reqFrom > from) this.reqFrom = from
    if (!this.gapSince) this.gapSince = Date.now()
    if (this.reqTimer) return
    this.reqTimer = setTimeout(() => {
      this.reqTimer = null
      const want = this.reqFrom
      if (!want || want <= this.selfSeq) {
        this.reqFrom = 0
        return
      }
      // 缺口太久补不上 -> 改要 bootstrap（init 段 + 关键帧尾巴）
      if (this.gapSince && Date.now() - this.gapSince > GAP_TIMEOUT_MS) {
        this._requestBootstrap()
        return
      }
      this._sendReq(this._upstreamForRequest(), want, 16, false)
    }, REQ_DEBOUNCE_MS)
    if (this.reqTimer.unref) this.reqTimer.unref()
  }

  /** 向上游请求：wantSeq 起 count 个包；wantInit=true 表示要 init + 关键帧尾巴 */
  _sendReq(conn, wantSeq, count, wantInit) {
    if (!conn || !this.conns.has(conn)) return false
    const payload = Buffer.alloc(5)
    payload.writeUInt32BE(Math.max(1, count), 0)
    payload[4] = wantInit ? 1 : 0
    return this._writeFrame(conn, FRAME_REQ, 0, wantSeq, payload)
  }

  /** 找一个「比我新」的 peer 作为索要对象（没有上游时退化用它） */
  _upstreamForRequest() {
    if (this.parent && this.conns.has(this.parent)) return this.parent
    let best = null
    let bestSeq = -1
    for (const conn of this.conns) {
      const p = this.peers.get(conn)
      if (!p) continue
      if (p.seq > bestSeq) {
        bestSeq = p.seq
        best = conn
      }
    }
    return best
  }

  /** 向上游要 bootstrap */
  _requestBootstrap() {
    this.reqFrom = 0
    this.gapSince = 0
    const targets = []
    if (this.parent && this.conns.has(this.parent)) targets.push(this.parent)
    // 兜底：也向「更靠近主播」的 peer 要（它们更可能把 bootstrap 一路传下来）。
    // 上游可能在恢复瞬间还没选好，只死等上游会把这一轮恢复直接废掉。
    for (const [conn, p] of this.peers) {
      if (targets.length >= 3) break
      if (targets.includes(conn)) continue
      if (p.role === 'pub') {
        targets.push(conn)
        break
      }
      if (p.hop !== HOP_UNKNOWN && this.hop !== HOP_UNKNOWN && p.hop < this.hop) {
        targets.push(conn)
      }
    }
    if (!targets.length) {
      for (const conn of this.conns) {
        targets.push(conn)
        break
      }
    }
    for (const t of targets) this._sendReq(t, 0, 1, true)
  }

  /**
   * 拿到中继 framer（懒创建）：主播用不到这个东西。
   */
  _relayFramerGet() {
    if (this.role === 'pub') return null
    if (!this.relayFramer) this.relayFramer = new ContainerFramer()
    return this.relayFramer
  }

  /**
   * 把「我自己连续收到的字节」喂给中继 framer。
   *
   * 只在**交付**的时候喂（_advance 里），不能按「收到的顺序」喂：
   * 包可能乱序到达，按到达顺序喂出来的字节流是错的，尾段和水位线就对不上了。
   *
   * @param {Buffer} payload 一个分片的字节
   * @param {boolean} reset true = 这是「另一段流的开头」（bootstrap blob），
   *        之前的字节作废，framer 要从头重建
   * @param {number} seq 这个分片的包序号
   */
  _relayFramerFeed(payload, reset, seq) {
    if (this.role === 'pub') return
    if (!payload || !payload.length) return
    if (reset) {
      this.relayFramer = new ContainerFramer()
      this._relayFramerChecked = false
      this._relayFramerOff = false
      this._relayFramerEndSeq = 0
      this._relayFramerHead = Buffer.alloc(0)
    }
    if (this._relayFramerOff) return
    const framer = this._relayFramerGet()
    if (!framer) return
    let chunk = payload
    if (!this._relayFramerChecked) {
      // 头还没攒够 -> 先攒着（不能因为一次喂的字节太少就放弃判断）
      this._relayFramerHead = Buffer.concat([this._relayFramerHead, payload])
      if (this._relayFramerHead.length < 8) return
      // 认容器：WebM 的 EBML 头，或 MP4 的 'ftyp'。
      // 两种都认不出来 → 关掉（framer 的 prune/解析对未知容器没有意义，
      // buffer 会无限增长，别拿它当中继自产的原料）。
      const kind = detectContainer(this._relayFramerHead)
      if (!kind) {
        this._relayFramerOff = true
        this.relayFramer = null
        this._relayFramerHead = Buffer.alloc(0)
        return
      }
      this._relayFramerChecked = true
      chunk = this._relayFramerHead
      this._relayFramerHead = Buffer.alloc(0)
    }
    try {
      framer.push(chunk)
    } catch (err) {
      this._relayFramerOff = true
      this.relayFramer = null
      this._relayFramerHead = Buffer.alloc(0)
      return
    }
    if (seq > 0) this._relayFramerEndSeq = seq
  }

  /**
   * 中继自产的 bootstrap：init 段 + 从**最近关键帧片段**开始的尾段。
   *
   * 水位线 = 我自己已连续收到的最后一个包序号 selfSeq。
   * 关键约束：尾段的最后一个字节必须正好是「selfSeq 那一片的最后一个字节」，
   * 否则下游会收到重复或断裂的字节（bootstrap 的 seq 语义是「覆盖到的最后一个包」）。
   * 这一点由「只喂 _advance 交付的连续包」+「接受 bootstrap 时 reset」保证，
   * 这里用 _relayFramerEndSeq === selfSeq 把它钉死。
   *
   * 容器有两种（ContainerFramer 按魔数自动判别）：
   *   - WebM：init 段以 EBML 头开头，尾段以 Cluster 头开头
   *   - MP4 ：init 段 = ftyp + moov，尾段是一个完整 fragment（moof + mdat）
   * 合法性校验交给 framer 自己做（bootstrap()），这里不再写死 WebM 的魔数。
   */
  _ownBootstrap() {
    if (this.role === 'pub') return null
    const framer = this.relayFramer
    if (!framer) return null
    if (this.selfSeq <= 0) return null
    if (this._relayFramerEndSeq !== this.selfSeq) return null
    if (typeof framer.bootstrap !== 'function') return null
    const boot = framer.bootstrap()
    if (!boot || !boot.init || !boot.tail) return null
    return { bytes: Buffer.concat([boot.init, boot.tail]), watermark: this.selfSeq }
  }

  /**
   * 能不能给这个请求方自产 bootstrap。
   *
   * 只有「已经选我做上游」的下游才可以：它的字节位置必须和我的尾段对齐。
   * 横向请求者（不是我的下游）一律不能自产——它的字节位置和我对不上，
   * 自产过去只会让它拿到一段接不上的流；这种情况只能往上游转。
   */
  _canSelfBootstrap(conn) {
    const p = this.peers.get(conn)
    if (!p) return false
    return !!p.parentId && this.peerId.equals(p.parentId)
  }

  /**
   * 主动要 init：新接入的 peer 不知道水位线，不主动要就只能等缺口超时
   * （4 s）才发 REQ，而且**没有缺口时永远不会发**——那样新观众就一直黑屏。
   *
   * 每次尝试只问**一个**对端（上游优先），带退避，避免变成请求风暴。
   */
  _maybeRequestInit() {
    if (this.role === 'pub') return
    if (this._initSeen) return
    if (this._initTimer) return
    if (!this.conns.size) return
    const idx = Math.min(this._initAttempts, INIT_REQUEST_BACKOFF_MS.length - 1)
    this._initTimer = setTimeout(() => {
      this._initTimer = null
      this._sendInitRequest()
    }, INIT_REQUEST_BACKOFF_MS[idx])
    if (this._initTimer.unref) this._initTimer.unref()
  }

  /**
   * 第五轮 1-c：发出**一轮** init 请求（fan-out 到多个对端，先到先用）。
   *
   * 旧行为：每轮只问**一个**对端（上游优先）-> 上游不响应 = 这一轮白等，
   * 只能等下一次触发点再问；而且永远问同一个上游（`_initRequestTarget`
   * 的优先级是固定的），上游坏了就永远拿不到 init。
   *
   * 新行为（一轮 = 一次 fan-out）：
   *   - 同时问 **上游 + 序号最大的 peer + 1 个更近的候选**（最多
   *     `INIT_REQUEST_TARGETS_PER_ROUND` 个），谁先回就用谁的；
   *   - 按**退避档位轮换**目标：第 N 轮从候选表的第 (N % len) 个开始取，
   *     避免每轮都问同一批人；
   *   - **总轮次封顶**（`INIT_REQUEST_MAX_ATTEMPTS`）：连问满这么多轮
   *     仍没拿到 init -> 认为不是「目标选得不好」而是「路由/引导坏了」
   *     -> 触发**再发现**（刷 DHT + 重新加引导节点），epoch+1 后重来。
   *     这就是「U7 关闭」：init 请求不再是无限循环。
   */
  _sendInitRequest() {
    if (this.role === 'pub' || this._initSeen) return
    // 轮次封顶 -> 换引导重新发现，开一个新 epoch 重来。
    if (this._initRounds >= INIT_REQUEST_MAX_ATTEMPTS) {
      this._initRounds = 0
      this._initAttempts = 0
      this._initEpoch += 1
      this.stats.initRequestEpoch += 1
      this._triggerRediscovery('init-cap')
      this._maybeRequestInit()
      return
    }
    const targets = this._initRequestTargets()
    if (!targets.length) {
      // 现在还没有可问的对象：等下一个触发点（接上新连接 / 选到上游）再问。
      this._maybeRequestInit()
      return
    }
    this._initRounds += 1
    this._initAttempts += 1
    this.stats.initRequestRounds += 1
    this.stats.initRequested += 1
    for (const t of targets) {
      if (this._sendReq(t, 0, 1, true)) this.stats.initRequestFanout += 1
    }
    this._maybeRequestInit()
  }

  /**
   * 第五轮 1-c / 2-a：这一轮要问哪些对端。
   *
   * 口径（第五轮 2-a 修正）：目标**只从已建立的连接**里选
   * （`this.conns` 且在 peer 表里有记录）——
   * 不再拿「DHT 里听说过但没连上」的对端去问（问不到 = 白等一轮）。
   *
   * 顺序：上游 -> 序号最大的 peer -> 其余候选（hop 更近优先）。
   * 之后按**轮次轮换**（`_initRounds % len`），保证多轮下来覆盖面均匀。
   */
  _initRequestTargets() {
    const parent = this.parent && this.conns.has(this.parent) ? this.parent : null
    const rest = []
    for (const [conn, p] of this.peers) {
      if (!this.conns.has(conn)) continue
      if (!p || !p.id || p.id.length !== 8) continue
      if (conn === parent) continue
      // 下游不能当上游问（它给不出比我更上游的数据）
      if (this.children.has(conn)) continue
      const hop = p.role === 'pub' ? 0 : p.hop
      rest.push({ conn, hop, seq: p.seq || 0 })
    }
    // 排序：hop 升序（更近优先）、同 hop 按 seq 降序（更新的优先）
    rest.sort((a, b) => (a.hop - b.hop) || (b.seq - a.seq))
    const max = INIT_REQUEST_TARGETS_PER_ROUND
    // 「序号最大的 peer」单独保一个位置（旧逻辑的兜底对象）
    let maxSeqConn = null
    let maxSeq = -1
    for (const [conn, p] of this.peers) {
      if (!this.conns.has(conn) || !p) continue
      const s = p.seq || 0
      if (s > maxSeq) {
        maxSeq = s
        maxSeqConn = conn
      }
    }
    const out = []
    const push = (conn) => {
      if (!conn) return
      if (out.includes(conn)) return
      out.push(conn)
    }
    push(parent)
    push(maxSeqConn)
    // 轮换：从第 (轮次 % 剩余数) 个开始取
    const pool = rest.filter((r) => r.conn !== maxSeqConn)
    if (pool.length) {
      const off = this._initRounds % pool.length
      if (off !== 0) this.stats.initRequestTargetRotated += 1
      const rot = pool.slice(off).concat(pool.slice(0, off))
      for (const r of rot) {
        if (out.length >= max) break
        push(r.conn)
      }
    }
    return out.slice(0, max)
  }

  /** 拿到 init 了（或不再需要）：停掉主动请求 */
  _cancelInitRequest() {
    if (this._initTimer) {
      clearTimeout(this._initTimer)
      this._initTimer = null
    }
  }

  /** 收到 REQ：先从缓存满足，不够就往上游要 */
  _handleReq(conn, wantSeq, count, wantInit) {
    if (wantInit) {
      this.stats.initReqRecv += 1
      // 只有主播能给出「init 段 + 关键帧尾巴」；中继把请求往上游转
      if (this.role === 'pub') {
        const boot = this.getBootstrap ? this.getBootstrap() : null
        if (boot && boot.bytes && boot.bytes.byteLength > 0) {
          this._writeFrame(conn, FRAME_MEDIA, FLAG_BOOTSTRAP, boot.watermark || this.outSeq, boot.bytes)
          this.stats.bootstrapSent += 1
          this.stats.initAnsPub += 1
        } else {
          this.stats.initAnsPubNoData += 1
        }
        return
      }
      // 中继：
      //  1) **登记请求方** —— 上游的 bootstrap 到达时要靠这份登记继续往下传，
      //     否则中继链在第一跳就断掉（请求方永远等不到 bootstrap）；
      //  2) **能自产就自产**（只给自己的下游）：我手里的字节正好接到下游的位置上，
      //     水位线盖我自己的 selfSeq，下游接着收我转发的后续分片即可；
      //  3) 自己手上正好有新鲜的 bootstrap 就直接给它（省掉一圈往返）；
      //  4) 否则往上游转。
      this.pendingBootstrap.add(conn)
      if (this._canSelfBootstrap(conn)) {
        const own = this._ownBootstrap()
        if (own) {
          this._writeFrame(conn, FRAME_MEDIA, FLAG_BOOTSTRAP, own.watermark, own.bytes)
          this.stats.relayBootstrapSent += 1
          this.stats.initAnsSelf += 1
          this.pendingBootstrap.delete(conn)
          return
        }
      }
      if (this.lastBootstrap && this.lastBootstrap.seq >= this.selfSeq) {
        this._writeFrame(conn, FRAME_MEDIA, FLAG_BOOTSTRAP, this.lastBootstrap.seq, this.lastBootstrap.payload)
        this.stats.bootstrapSent += 1
        this.stats.initAnsCached += 1
        this.pendingBootstrap.delete(conn)
        return
      }
      if (this.parent) {
        // 应答链断点之一：往上游转发（对端的上游还会再往上问）
        this.stats.initAnsForward += 1
        this._sendReq(this.parent, wantSeq, count, true)
      } else {
        // 断链：既不能自产/缓存，手上又没有上游 -> 请求方永远等不到 init
        this.stats.initAnsFail += 1
      }
      return
    }

    let served = 0
    for (let i = 0; i < count; i++) {
      const s = wantSeq + i
      const buf = this.cache.get(s)
      if (!buf) break
      this._writeFrame(conn, FRAME_MEDIA, FLAG_FILL, s, buf)
      this.stats.filled += 1
      served += 1
    }
    if (served < count && this.parent) {
      this._sendReq(this.parent, wantSeq + served, count - served, false)
    }
  }

  /** 把收到的包转发给下游 */
  _forward(seq, payload, flags, sourceConn) {
    // 步骤 5：**同一序号只转发一次**（节点级去重，不是「连接 + 序号」）。
    //
    // 为什么要节点级：载荷的 seq 是**内容位置**，全网唯一。
    // 正常情况下 `_handleMedia` 的 `seq <= this.selfSeq` 过期检查已经挡住了回环，
    // 但**有缺口**时 selfSeq 停在旧位置，同一个 seq 可能从另一条链路再送回来一次；
    // 按「连接 + 序号」去重挡不住这种情况，按节点级 seq 去重能挡住。
    //
    // 注意不能改成「按下游连接去重」以外的东西：同一个 seq 必须能推给**多个**下游
    // （扇出是正常的），所以去重键是「我是否已经转发过这个 seq」，
    // 而不是「这个 seq 是否已发给某个下游」。
    if (!this._fwdSeen) {
      this._fwdSeen = new Set()
      this._fwdOrder = []
    }
    if (this._fwdSeen.has(seq)) {
      this.stats.forwardDedupSkipped += 1
      return
    }
    this._fwdSeen.add(seq)
    this._fwdOrder.push(seq)
    if (this._fwdOrder.length > 1024) {
      const old = this._fwdOrder.shift()
      this._fwdSeen.delete(old)
    }
    for (const conn of this._pushTargets()) {
      // 不把包原路退回发送方：否则「上游收到的包 → 又推回上游」，
      // 上游再转发给其它下游，形成扇出放大。
      if (sourceConn && conn === sourceConn) continue
      this._writeFrame(conn, FRAME_MEDIA, flags, seq, payload)
      this.stats.relayed += 1
      // 诊断：记下「我推给了谁」（mediaFrom 在接收侧记，这里不重复记）
      const tp = this.peers.get(conn)
      if (tp) tp.mediaTo += 1
    }
  }

  /** 补发包的下游集合：只推给「还没拿到这个序号」的下游。 */
  _pushFillTargets(seq) {
    const out = []
    for (const conn of this._pushTargets()) {
      const p = this.peers.get(conn)
      if (!p) continue
      if (p.seq >= seq) continue // 对方已经有这个包了
      out.push(conn)
    }
    return out
  }

  /** 下游集合：只推给「没选别人做上游、且序号不比我新」的 peer。
   *
   * 规则对应设计里的「package number 大的向 package number 小的推送」：
   *  - 对方序号比我小 -> 它落后于我，我推给它；
   *  - 对方序号比我大 -> 它应该做我的上游，我不推；
   *  - 对方已经选了别的上游 -> 不推，避免同一份数据走多条路径。
   */
  _pushTargets() {
    const out = []
    for (const conn of this.conns) {
      const p = this.peers.get(conn)
      if (!p) continue
      if (p.parentId && !this.peerId.equals(p.parentId)) continue
      if (p.seq > this.selfSeq) continue
      out.push(conn)
    }
    return out
  }

  /**
   * 主播发布一个媒体分片：分配包序号（房间级全局递增），进缓存，推给下游。
   * @returns {{seq:number, sent:number}}
   */
  /**
   * 切换角色。变成主播后：自己就是源头（不需要上游），并把角色告诉所有 peer，
   * 这样别人会立刻选我当上游。
   */
  setRole(role) {
    const next = role === 'pub' ? 'pub' : 'peer'
    if (this.role === next) return
    this.role = next
    if (next === 'pub') {
      this.parent = null
      this.parentPeerId = null
      this.hop = 0 // 主播是树根
      this.children.clear()
      this.seqHasHoles = false // 主播自己分配序号，不存在洞
      // 变成主播就不需要「要 init」了，也不再当中继自产 bootstrap。
      this._initSeen = true
      this._cancelInitRequest()
      this.relayFramer = null
      this._relayFramerChecked = false
      this._relayFramerOff = false
      this._relayFramerEndSeq = 0
      this._relayFramerHead = Buffer.alloc(0)
    } else {
      this.hop = HOP_UNKNOWN
      // 从主播变回普通 peer：又要靠上游的字节了，重新允许主动要 init。
      this._initSeen = false
    }
    // 角色变了 -> 我的祖先集合也变了（主播的祖先只有自己）
    this._refreshAncestorBloom()
    for (const conn of this.conns) this._sendState(conn)
  }

  publishMedia(data) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const wasPublisher = this.role === 'pub'
    const seq = ++this.outSeq
    this.selfSeq = seq
    this.recvHigh = seq
    this._cachePut(seq, payload)
    // 第一次发布时切到主播角色：广播 STATE（带最新序号），
    // 下游据此立刻改选我当上游。
    if (!wasPublisher) this.setRole('pub')
    let sent = 0
    for (const conn of this._pushTargets()) {
      if (this._writeFrame(conn, FRAME_MEDIA, 0, seq, payload)) sent += 1
    }
    this.stats.published += 1
    if (wasPublisher) {
      // 主播序号在涨，下游要靠它来选上游，节流广播一下
      this._broadcastState()
    }
    return { seq, sent }
  }

  /**
   * 发一条弹幕（观众端聊天）。
   *
   * @param {string} nickname 昵称
   * @param {string} text 正文
   * @returns {{ok:boolean, error?:string, key?:string, message?:object}}
   */
  publishChat(nickname, text) {
    if (!this._chat) return { ok: false, error: 'unavailable' }
    return this._chat.publish(nickname, text)
  }

  /**
   * 收到弹幕帧。
   *
   * 注意：弹幕帧的 seq 固定是 0，**不参与**媒体序号体系
   * （不碰 selfSeq / recvHigh / outSeq / _fwdSeen，也不进补发缓存），
   * 所以弹幕丢一条不影响直播画面。
   */
  _handleChat(conn, payload) {
    if (!this._chat) return
    if (!this.chatCapable) {
      // 本节点不宣告弹幕能力 -> 按老版本口径：收到 0x0b 直接丢
      // （老版本没有 FRAME_CHAT 分支，帧分发是一条没有 else 的 if 链）
      this.stats.chatDroppedUnsupported += 1
      return
    }
    this._chat.handle(payload, conn)
  }

  /**
   * 对端是否支持弹幕帧。
   *
   * @returns {true|false|undefined} true=声明支持；false=明确不支持；
   *   undefined=还不知道（还没收到它的 STATE / 保活）
   */
  _chatSupported(conn) {
    const peer = this.peers.get(conn)
    if (!peer) return undefined
    return peer.chatSupported
  }

  /**
   * 写一帧弹幕：**只对明确声明支持弹幕的对端写**。
   *
   * 为什么这么严：老版本收到 0x0b 会静默丢弃，既不显示也不转发。
   * 如果无差别地发，一条弹幕在混版本房间里会在老节点处断掉，
   * 看起来像「我发了、别人没收到」。现在改成：能力位缺失就不发。
   *
   * @returns {boolean} 写成功与否
   */
  _writeChatFrame(conn, payload) {
    if (!conn || !this.conns.has(conn)) return false
    if (!this.chatCapable) return false
    const peer = this.peers.get(conn)
    if (!peer || peer.chatSupported !== true) {
      this.stats.chatSkippedUnsupported += 1
      return false
    }
    return this._writeFrame(conn, FRAME_CHAT, 0, 0, payload)
  }

  /**
   * 弹幕的下游集合：**严格**口径 —— 只推给「parentId 就是我」的 peer。
   *
   * 为什么比媒体链路的 `_pushTargets()` 严格：弹幕是**树**语义
   * （消息沿树向上冒到根，再从根向下扇出），
   * 沿树走必须用「谁把我选成上游」这条明确的关系。
   * 媒体那条链路允许平铺转发，弹幕不允许。
   *
   * 已知限制：parentId 为空的 peer 收不到弹幕（要等它选好上游）。
   */
  _chatChildren() {
    const out = []
    for (const conn of this.conns) {
      const p = this.peers.get(conn)
      if (!p || !p.parentId) continue
      if (!this.peerId.equals(p.parentId)) continue
      out.push(conn)
    }
    return out
  }

  /** 淘汰过期的补发缓存：先按时间，再按数量 */
  _pruneCache() {
    const now = Date.now()
    const maxAge = this.cacheMaxAgeMs || CACHE_MAX_AGE_MS
    for (const s of [...this.cacheOrder]) {
      const t = this.cacheTimes.get(s)
      if (t === undefined) continue
      if (now - t <= maxAge) break // cacheOrder 是插入顺序，后面更新的更年轻
      this.cache.delete(s)
      this.cacheTimes.delete(s)
      const idx = this.cacheOrder.indexOf(s)
      if (idx >= 0) this.cacheOrder.splice(idx, 1)
    }
    while (this.cacheOrder.length > CACHE_MAX_PACKETS) {
      const s = this.cacheOrder.shift()
      this.cache.delete(s)
      this.cacheTimes.delete(s)
    }
  }

  /** 离开 topic 并释放资源 */
  async stop() {
    this._closed = true
    if (this.roomDiag) this.roomDiag.stopHeartbeat()
    // 先撤候选池（在 swarm 还活着的时候撤，撤干净 hypersarm 就不会再去重试这些候选）
    this._clearCandidates()
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer)
      this.discoveryTimer = null
    }
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
    // 第五轮 1-a / 2-a：新增的两个定时器也要收（否则进程可能挂着不退出）
    if (this._electRecoverTimer) {
      clearTimeout(this._electRecoverTimer)
      this._electRecoverTimer = null
    }
    if (this._bootstrapRefreshTimer) {
      clearInterval(this._bootstrapRefreshTimer)
      this._bootstrapRefreshTimer = null
    }
    if (this.reqTimer) {
      clearTimeout(this.reqTimer)
      this.reqTimer = null
    }
    // 第四轮 P1b：两阶段提交的定时器也要收（否则进程可能挂着不退出）
    if (this._proposalTimer) {
      clearTimeout(this._proposalTimer)
      this._proposalTimer = null
    }
    if (this._proposalDecisionTimer) {
      clearTimeout(this._proposalDecisionTimer)
      this._proposalDecisionTimer = null
    }
    // 第五轮 1-b：被拒后的**重试定时器**也要收 ——
    // 否则 stop() 之后它还会触发一次选举（`_electParent` 没有 `_closed` 守卫）。
    if (this._proposalRetryTimer) {
      clearTimeout(this._proposalRetryTimer)
      this._proposalRetryTimer = null
    }
    // P4：冗余父边的在途要约定时器也要收（否则进程可能挂着不退出）
    if (this._secondaryProposalTimer) {
      clearTimeout(this._secondaryProposalTimer)
      this._secondaryProposalTimer = null
    }
    this._secondaryProposal = null
    this._cancelInitRequest()
    try {
      if (this.swarm) await this.swarm.leave(this.topic)
    } catch { /* ignore */ }
    if (this.swarm) {
      if (this.ownsDht) {
        try {
          await this.swarm.destroy()
        } catch { /* ignore */ }
      } else {
        // 共享 DHT 时**不能**用 swarm.destroy()：
        // hyperswarm 的 destroy 会连带 `await this.dht.destroy({force})`，
        // 把同一进程里其它房间共用的 DHT 一起打死（见 p2p-hub 的 _ensureDht）。
        // 这里只关掉本房间的 DHT server 与连接，共享 DHT 留给它的持有者销毁。
        try {
          await this.swarm.server.close()
        } catch { /* ignore */ }
        for (const conn of [...(this.swarm.connections || [])]) {
          this._guardConnError(conn)
          try {
            conn.destroy()
          } catch { /* ignore */ }
        }
        this.swarm.suspended = true
        this.swarm.destroyed = true
      }
    }
    try {
      if (this.dht && this.ownsDht) await this.dht.destroy()
    } catch { /* ignore */ }
    this.conns.clear()
    this.peers.clear()
    this.children.clear()
    this.parent = null
    this.cache.clear()
    this.cacheOrder = []
    this._clearCandidates()
    this.peerByPub.clear()
    this.stats.peers = 0
  }
}

module.exports = {
  P2PRoom,
  topicForRoom,
  splitRoomCode,
  parseBootstrap,
  publicBootstrapNodes,
  FRAME_MEDIA,
  FRAME_REQ,
  FRAME_STATE,
  FRAME_PING,
  FRAME_PONG,
  FRAME_CANDIDATES,
  FRAME_PROPOSE,
  FRAME_PROPOSE_RESULT,
  // 弹幕帧（常量本体在 p2p-chat.js）
  FRAME_CHAT,
  FRAME_HEADER,
  FLAG_FILL,
  FLAG_BOOTSTRAP,
  MAX_PEERS,
  MIN_MEDIA_RELATIONS,
  CACHE_MAX_PACKETS,
  CACHE_MAX_AGE_MS,
  KEEPALIVE_INTERVAL_MS,
  PEER_TIMEOUT_MS,
  CANDIDATE_ENTRY_LEN,
  CANDIDATE_ENTRY_LEN_EXT,
  FRAME_FLAG_CAND_CAPACITY,
  STATE_FLAG_CAPACITY,
  CANDIDATES_PER_FRAME,
  CANDIDATE_POOL_MAX,
  CANDIDATE_TTL_MS,
  CANDIDATE_MAX_ATTEMPTS,
  // 祖先集合守卫（导出给 scripts/p2p-hop-cycle-test.js 的可执行不变量测试）
  STATE_FLAG_ANCESTORS,
  ANCESTOR_BLOOM_BYTES,
  ANCESTOR_BLOOM_OFFSET,
  _bloomAdd,
  _bloomTest,
  // 精确祖先集合（第三轮）
  STATE_FLAG_ANCESTOR_SET,
  ANCESTOR_SET_MAX,
  ANCESTOR_SET_OFFSET,
  _ancestorKey,
  encodeFrame,
  FrameParser,
}
