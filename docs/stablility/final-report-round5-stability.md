# 第五轮：P2P 稳定性优化（第一批 + 第二批）报告

- 仓库：`H:\code\hecate-app`（基线 HEAD `fc14084`）
- 范围：仅 `src/main/p2p.js` 的协议层改动（6 项）+ 3 个测试脚本
- 前提：本轮 6 项全部是**协议层缺陷**，与机器数无关；跨机跑批结论仍受 n=1 限制
- 口径：P4 结论以第四轮报告为唯一权威；本轮不引入新的容量/替换策略方向（已被证伪）

---

## 0. 结论速览

| 批次 | 改动 | 状态 | 主要验收门槛 |
|---|---|---|---|
| 1-a | 选举「选不到候选」不再是静默终态 | ✅ 落地并验证 | `electRecoverFired >= 1`，`electCalls` 在空闲期继续增长 |
| 1-b | 拒绝原因分流（NO_ROUTE / MUTUAL / 连续被拒） | ✅ 落地并验证（含语义修正，见 §3） | `proposalRejectNoRoute` / `proposalRejectMutualConflict` 分流记账；连续 3 次 → 降权 30 s |
| 1-c | init 竞速：fan-out + 目标轮换 + 轮次封顶 | ✅ 落地并验证 | 一轮 ≤ 3 个目标、上游优先、`initRequestEpoch` 封顶后 +1 |
| 2-a | 引导侧定期 re-bootstrap + init 目标只从已建立连接选 | ✅ 落地并验证 | `bootstrapNodesReadded` / `dhtRefresh` / `swarmFlush` 计数；`_initRequestTargets()` 全部来自 `conns` |
| 2-b | 冗余边准入三判据（hop / 连接龄 / 下游集合） | ✅ 落地并验证（**hop 口径有偏差**，见 §4） | `secondarySkipHop / SkipYoung / SkipDownstream` 各自 ≥ 1，`secondaryAdmitted == 1` |
| 2-c | 主播候选边「撤回驱动淘汰」+ 迟到批准被拒 | ✅ 落地并验证 | `proposalRootEdgeEvicted >= 1`；撤回先到→批准后到必须被拒 |

回归集（`round5c`，串行、跑在**提交后的最终代码树** `8972e75` 上）：

| 脚本 | 结果 |
|---|---|
| `p2p-hop-cycle-test.js` | 127/127 ✅ |
| `p2p-relay-bootstrap-test.js` | 24/24 ✅ |
| `p2p-candidate-frame-test.js` | 18/18 ✅ |
| `p2p-proposal-residual-test.js 40 60 local` | exit 0 ✅（残余窗口收敛断言通过） |
| `p2p-multi-parent-test.js` | 72/72 ✅ |
| `p2p-stability-recovery-test.js`（本轮新增） | 61/61 ✅ |
| `p2p-frame-test.js` | exit=1 ❌ **既有坏测试**，与本轮改动无关（`encodeFrame(undefined)` BigInt TypeError），不计入回归集 |

> 计时敏感点：`stability-recovery` 的 T4 用到一次 250 ms 的等待（等被拒后的 100 ms 退避到期，
> 让重试那次选举把要约发出去）。这是**有意的行为验证**（既换人又不紧循环），
> 250 ms 远大于所需的 100 ms，机器负载抖动下仍安全。

---

## 1. 批次 1-a：选举「选不到候选」不再是静默终态

### 问题

旧 `_electParentInner()` 在选不出候选时直接 `return`：不排重试定时器、不触发再发现。
于是「断链 → 重选 → 无候选」是一个**必须靠外部事件才能复活**的静默终态
（v24 脚本实测：空闲 1.5 s 内 `electCalls` 不变）。

### 实现

- `src/main/p2p.js:3678` `_electParentInner()`：选不到候选时不再静默返回，改为分类记账 + 排恢复定时器。
- `src/main/p2p.js:3974` `_noteElectBlocked(reason, skipped)`：三分类
  - `no-neighbor`（`peers.size === 0`）→ `electBlockedNoNeighbor`
  - `no-eligible`（有邻居但候选全部不合格）→ `electBlockedNoEligible`
  - `all-skipped`（有候选但被守卫/能力/降权全跳过）→ `electBlockedAllSkipped`
- `src/main/p2p.js:3994` `_scheduleElectRecovery()`：**单发**定时器，退避 500 ms → 1 s → 2 s → … → 10 s 封顶
  （`ELECT_RECOVER_BASE_MS` / `ELECT_RECOVER_MAX_MS`，`src/main/p2p.js:183-185`）。
- `src/main/p2p.js:4029` `_triggerRediscovery(why)`：连续失败达 `ELECT_RECOVER_MAX_ATTEMPTS = 6` 次 →
  刷 DHT 路由表 + 重新加入引导节点 + `swarm.flush()`，然后退避复位。

### 计数器与验收门槛

| 计数器 | 门槛 | 断言位置 |
|---|---|---|
| `electCalls` | 空闲期必须继续增长 | `stability-recovery` T1「空闲期自己重选」 |
| `electRecoverScheduled` / `electRecoverFired` | ≥ 1 | T1 |
| `electBlockedNoNeighbor` / `electBlockedNoEligible` / `electBlockedAllSkipped` | 各自精确分类 | T1 / T2 / T3 |
| `rediscoveryTriggered` / `dhtRefresh` / `bootstrapNodesReadded` / `swarmFlush` | 再发现被触发时各 ≥ 1 | T6（封顶路径） |

**证据**：`stability-recovery` T1 断言「`electCalls` 5 → 增长」「`electRecoverFired >= 1`」「退避递增 `_electRecoverMs >= 1000`」。

---

## 2. 批次 1-b：拒绝原因分流

### 问题

旧实现对所有拒绝一视同仁：立刻降权该对端 + 把退避压回 100 ms。两种后果都被实测到：

1. 立刻降权把对端从候选池删掉 → 可能**一个可提的对象都不剩**（从「提了被拒」变成「谁也提不了」）；
2. 退避压回 100 ms 把指数退避**压平**成「每 100 ms 一次」（400 ms 内 5 次要约），比指数退避更密。

### 实现（`src/main/p2p.js:4231` `_noteProposalReject(reason, peerId)`）

- **NO_ROUTE**（对端自己没路由）→ **软标记**换人：`proposalRejectNoRoute++` + `_markProposalRejected(peerId)`
  （TTL 5 s，`PROPOSAL_REJECT_SOFT_TTL_MS`，`src/main/p2p.js:205`）。
  **不降权、不重置退避**，指数退避保留。
- **MUTUAL**（互选）→ 对端按 peerId 大小让步后会落定成我的下游 → 别再抢着提议：
  短冷却降权 5 s（`PROPOSAL_MUTUAL_DEMOTE_COOLDOWN_MS`）+ `proposalMutualExpectDownstream++`。
- **其它原因**（CYCLE / STALE / 未知）→ 保持原指数退避（上限 2 s）。
- **连续被同一对端拒 N 次**（`PROPOSAL_REJECT_DEMOTE_COUNT = 3`）→ 降权 30 s
  （`PROPOSAL_DEMOTE_COOLDOWN_MS`），冷却期内该对端不进候选池。

选举侧配套（`src/main/p2p.js:3678` `_electParentInner()`，候选按 hop 升序、同跳按 peerId 升序）：

- 第一个候选**没拒绝过我** → 直接用（与旧行为完全一致）；
- 它拒绝过我 → 顶上**第一个没拒绝过我的**候选（换人），计数 `electSkipRecentlyRejected++` / `electPreferFreshCandidate++`；
- 全都被拒过 → 仍用最近的那个（配合指数退避重试，而不是死局）。

### 计数器与验收门槛

| 计数器 | 门槛 | 断言位置 |
|---|---|---|
| `proposalRejectNoRoute` | 分流记账 | T4 |
| `proposalRejectMutualConflict` / `proposalMutualExpectDownstream` / `proposalDemotedMutual` | 互选走短冷却 | T4b |
| `proposalDemoted` + `_proposalDemoted` | 连续 3 次 → 降权、冷却 ≥ 30 s | T4 |
| `proposalRecentlyRejectedMarked` + `_isRecentlyRejected` | 单次 NO_ROUTE 只软标记、`proposalDemoted === 0` | T4 |
| `electSkipRecentlyRejected` / `electPreferFreshCandidate` | 换人生效，各 == 1 | T4 |
| `electSkipDemoted` | 降权候选被跳过 | T4 |

**证据**：T4 断言「一次 NO_ROUTE **不**降权（`proposalDemoted === 0` 且 `_proposalDemoted.size === 0`）」「软标记生效」「选举优先换人」；
以及「要约发给**没拒绝过我**的对端」（退避 100 ms 到期后重试那次选举才发出要约，帧首字节 `0x08 = FRAME_PROPOSE`）。
hop-cycle T10.9「被拒后有指数退避」实测 `sent=3 / backoffMs=400`（400 ms 内 3 次，非紧循环），回归转绿。

### ⚠ 口径修正（相对批准稿）

批准稿写的是「NO_ROUTE → 换**更近**候选」。实现是「NO_ROUTE → **软标记**，选举时优先选**没拒绝过我**的候选」。
备选候选按 hop 升序取，因此它**可能**比被拒的那个更远（最近的那个刚拒绝过我时，这是必然结果）。
保留指数退避是硬约束（否则 T10.9 回归）。降权只由「连续被拒 3 次」触发。

---

## 3. 批次 1-c：init 竞速

### 实现

- `src/main/p2p.js:5927` `_sendInitRequest()`：**一轮 fan-out** 问多个对端（先到先用），
  目标数 `INIT_REQUEST_TARGETS_PER_ROUND = 3`（`src/main/p2p.js:219`）。
- `src/main/p2p.js:5965` `_initRequestTargets()`：目标 = 上游优先 + 序号最大 peer + 1 个候选；
  **只从已建立的连接里选**（见 2-a）。
- 按退避档位**轮换**目标：`initRequestTargetRotated++`。
- **按轮次封顶**：`INIT_REQUEST_MAX_ATTEMPTS = 12` 轮（`src/main/p2p.js:217`）→
  封顶后**换引导重新发现**（epoch+1，`initRequestEpoch++`；关闭 U7 分支）、轮次复位。

### 计数器与验收门槛

| 计数器 | 门槛 | 断言位置 |
|---|---|---|
| `initRequestRounds` | 一轮 = 一次 fan-out | T6「新 epoch 里发出了一轮」 |
| `initRequestFanout` | ≥ 2（一轮问多个） | T6 |
| `initRequestTargetRotated` | ≥ 1（轮换生效） | T5 |
| `initRequestEpoch` | 封顶后 epoch+1、轮次复位 | T6 |
| `rediscoveryTriggered` | 封顶触发再发现 | T6 |

**口径**：封顶的计数单位是**轮次**（一轮 = 一次 fan-out 问 N 个对端），不是「单个目标」。
旧 `INIT_REQUEST_BACKOFF_MS = [300, 500, 1000, 2000, 4000, 8000, 15000]`（`src/main/p2p.js:424`）保留为轮次间隔。

---

## 4. 批次 2-a：引导侧定期 re-bootstrap

- `src/main/p2p.js:4085` `_startBootstrapRefresh()`：每 `BOOTSTRAP_REFRESH_INTERVAL_MS = 30000`
  （`src/main/p2p.js:229`）刷新一次路由表 + 重新加入引导节点 + `swarm.flush()`。
  计数：`dhtRefresh` / `bootstrapNodesReadded` / `swarmFlush`。定时器**防重入**（已有则直接返回），
  并在 `stop()`（`src/main/p2p.js:6253`）里 `clearInterval`。
- init 目标只从**已建立的连接**里选（`_initRequestTargets()`）：`this.conns` 里才有 id 的对端才可被问，
  避免「问一个只听说过、其实连不上的人」。

### 计数器与验收门槛

| 计数器 | 门槛 | 断言位置 |
|---|---|---|
| `dhtRefresh` / `bootstrapNodesReadded` / `swarmFlush` | 刷新动作各自计数 | 由 1-a/1-c 的再发现路径共用 |
| `_bootstrapRefreshTimer` | 启动后非空、`stop()` 后为 null | T7 |

**证据**：T7「引导刷新定时器已启动」「stop() 收掉了引导刷新定时器」；
T7「没建立连接的对端不被选」「已建立的连接被选中」。

---

## 5. 批次 2-b：冗余边准入三判据

`src/main/p2p.js:5241` `_maybeElectSecondaryParent()`：候选必须同时满足三条才准入

1. **hop 判据**：`ch > this.hop` → 跳过（`secondarySkipHop++`）；
2. **连接稳定期**：连接龄 `< SECONDARY_MIN_AGE_MS = 3000`（`src/main/p2p.js:236`）→ 跳过（`secondarySkipYoung++`）；
3. **不在我下游集合**：`children.has(conn)` 或 `p.parentId === 我` → 跳过（`secondarySkipDownstream++`）。

准入：`secondaryAdmitted++` 并发出冗余要约。

### ⚠ hop 口径偏差（重要，需知悉并确认）

批准稿字面是「hop **更近**」（严格 `ch + 1 <= my.hop`）。**实现采用「不比我还远」（`ch <= my.hop`）**，理由：

- P4 既定设计里冗余边**不改 hop 语义**：冗余边两端的 hop 由**各自主干链**决定，不是由这条冗余边决定；
- 主干已按 hop 升序选出了最近候选 ⇒ 「严格更近的候选」**必然不存在**
  → 采用字面口径会让冗余边功能**整体失效**（round5 实测：multi-parent 52/72，20 条冗余边断言全灭，
  根因即候选 C 的 hop=2 与 A 的 hop=2 不满足严格 `ch+1 <= my.hop`）；
- 因此把判据放宽为「不比我还远」，语义是「冗余边不引入比主干更远的 hop」。

**回归证据**：multi-parent 72/72（T11.2/T11.3/T11.5/T11.8/T11.9/T11.10/T11.12/T11.13/T11.16 全部转绿）；
stability-recovery T8b 明确断言口径：比我更深的候选被拒（`secondarySkipHop === 1`）、同跳候选被允许（`secondaryAdmitted === 1`）。

**同时修的夹具**：`scripts/p2p-multi-parent-test.js` 的 `setPeer()` 里 `p.attachedAt = Date.now() - 60000`
（回拨 60 s，模拟「已稳定运行的连接」），否则新建连接会被「连接龄 ≥ 3 s」判据全部挡掉。
「新建连接立即被拒」这一行为由 stability-recovery T8 单独覆盖。

---

## 6. 批次 2-c：主播候选边「撤回驱动淘汰」

### 论证

删候选边本身危险：撤回走**上行路**、批准走**下行路**，两条路在主播侧的到达顺序不可控。
但存在一个**可证明安全**的例外：

> 「这条边的**所有版本**都被**提议方自己**撤回过」
> ⇒ 该版本绝不可能落定（撤回时提议方已清空 `_proposalPending`，迟到的 ACCEPT 因版本配对失败被丢弃）
> ⇒ 该边**不可能是活边**，从候选集合删除**不会**破坏 INV-ROOT 第 (1) 条「活边 ⊆ 候选边」。

### 实现

- `src/main/p2p.js:4644` `_rootWithdraw(childHex, version)`：
  - 记 `_rootWithdrawn`（child → Map(version → 时刻)）；
  - 若该版本曾被批准：从 `_rootApprovedVersions` 摘掉，`_rootEdgeMeta[child][target].dead++`；
  - `dead >= total`（**所有版本**都被撤回）→ 从 `_rootApproved` 删边，`proposalRootEdgeEvicted++`。
- `src/main/p2p.js:4537` `_rootDecideProposal(conn, proposerId, version, targetId)`：
  **撤回先到、批准后到**时，批准路径查 `_rootWithdrawn`，命中即拒，
  计数 `proposalRootApprovedAfterWithdrawRejected++`，并回 `PROPOSE_REASON_WITHDRAWN = 6`（`src/main/p2p.js:142`）。
- `src/main/p2p.js:4685` `_expireRootWithdrawals()`：撤回记账 TTL `ROOT_WITHDRAW_TTL_MS = 300000`（`src/main/p2p.js:253`），
  过期后同版本迟到批准可能被接受 —— 这是**安全**方向（该要约的提议方早已丢弃 pending，
  批准出来的那条边不会成为活边，只是让候选集多一条）。

### 计数器与验收门槛

| 计数器 | 门槛 | 断言位置 |
|---|---|---|
| `proposalRootEdgeEvicted` | 所有版本被撤回 → 边被淘汰 | T9 / hop-cycle T10.7 |
| `proposalRootApprovedAfterWithdrawRejected` | 撤回先到→批准后到必须被拒 | T9 |
| `proposalRootWithdrawExpired` | 记账过期清理 | T9 |

**证据**：T9「只撤回一部分版本时不淘汰」「边仍在候选集里」「撤回记账没被提前清掉」「迟到的批准被拒绝」「被拒的批准没有加边」；
hop-cycle T10.7 改为新语义：造一条**非活边**候选边 → 撤 900 仍保留 → 撤 901 被淘汰（`evicted=1`）→
再断言「活边 ⊆ 候选边」仍成立、候选图仍无环。

---

## 7. 本轮新增/修改的文件

| 文件 | 状态 | 说明 |
|---|---|---|
| `src/main/p2p.js` | 修改 | 6 项改动 + 45 个新计数器 + 常量 + `stop()` 定时器清理（含 `_proposalRetryTimer`） |
| `scripts/p2p-stability-recovery-test.js` | 新增 | 61 项断言，T1–T9 覆盖 6 项改动 |
| `scripts/p2p-multi-parent-test.js` | 修改 | 夹具回拨 `attachedAt` 适配连接龄判据 |
| `scripts/p2p-hop-cycle-test.js` | 修改 | T10.7 改写为 2-c 新语义；修正候选边成员检查（`[child,parent]` 对数组） |

提交：`8972e75 feat(p2p): 稳定性优化第一批+第二批（6 项协议层改动）`（4 files changed, 1249 insertions, 43 deletions），**未 push**。
`src/main/webm.js` 属于另一并行会话的改动，**未纳入本次提交**（仍留在工作区未暂存）。

未纳入：`scripts/p2p-frame-test.js`（既有坏测试）、`scripts/p2p-candidate-test.js`（依赖公网 DHT）、
`v24-orphan-stall-test.js`（表征「现状缺陷」，修复后必然失败）。

---

## 8. 未验证 / 遗留

1. **本轮全部验证是单元级 + 本机单进程**：没有做跨机规模跑批（macmini 缺席），n=1；
   真实规模下的恢复率、冗余边收益、init 竞速的实际改善幅度**未测**。
2. **2-b 的 hop 口径偏差**已在 §5 记录，需要知悉；若坚持字面「严格更近」，
   冗余边功能需要重新设计（不能靠调判据）。
3. **1-b 的 NO_ROUTE 语义修正**已在 §2 记录：软标记而非立即降权；换到的备选可能更远。
4. `_proposalRecentlyRejected` 只在查询时惰性清理（TTL 5 s），长期运行的 Map 体积有界性未专门度量。
5. 第五轮结果**未回填**进 `final-report-consolidated.md` §7 遗留项总表；
   「合并器语义统一」「macmini 恢复后的三机完整验证」仍是未决旁支。
