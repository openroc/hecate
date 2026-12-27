# P2P Mesh 第四轮 · 第三部分（P4 多父边 = 冗余热备父边）

> 生成时间：2026-12-27 09:50（本地）
> 代码基线：仓库 `H:\code\hecate-app`
> 起始基线 HEAD `41f8ba9`（`feat(p2p): 父边两阶段提交 + 主播协同提交（P1b/P1c-v2）`）
> **本轮提交 `46a0342`**（`feat(p2p): 多父边冗余热备上游（P4-a）+ 跑批跨进程快照口径修正`）
> —— **已 commit，未 push**（按授权「commit 可以，push 不做」）
> 本报告是第四轮的**第三部分**：P1b 见 `final-report-round4-p1b.md`，P1c 见 `final-report-round4-p1c.md`。
> **P5（init 分片化）本轮未开始。**

---

## 0. 口径与铁律（先读这一节再看数字）

1. **P4 本轮只做 P4-a：热备冗余父边**。语义 = **primary 转发 + standby 备份**：
   冗余边只作为**备用上游**存在，主干断链时**在本地零等待提升**为主干。
   **P4-b（活跃双父并行转发）本轮未做**，见 §7 边界声明。
2. **库默认值 off**：`src/main/p2p.js:817`（`this.multiParent =`，
   仅 `P2P_MULTI_PARENT === '1'` 时为 true）。A/B 两组**同一份源码**，
   唯一差别是运行时开关 `--multi-parent on|off`（`scripts/p2p-mesh-scale-test.js:250-254`）。
3. **每组 n = 2**（`off → on → on → off`），**顺序用于抵消「对照先跑、实验后跑」的顺序偏倚**；
   顺序偏倚本身**没有被完全消除**（见 §6.4 的量级波动讨论）。
4. **跨进程核对必须共同冻结**。旧口径（各进程观察期 = 自己启动 + `runMs`）会制造
   「活边 ∉ 候选边」的**测量口径假象**——这是本轮最重要的一次方法论修正，
   完整证据链见 §5。修正后的口径：
   - `--stop-at <epochMs>`：所有进程在**同一绝对时刻**退出观察期并**同步采样**
     （采样段是同步块、无 `await` → 状态读取原子）；
   - `--settle-ms 200`：**只给主播进程**，观察期结束后多等 200 ms 再采样，
     保证「凡是孩子已采到的活边，其批准时刻必然早于主播采样时刻」。
   实测四轮：`stopAt` 全进程取值个数 = 1；主播**最后**写文件，分别晚
   **187 / 202 / 208 / 84 ms**（G0/G1/G2/G3）。
5. **退出码 1 = 有判定项未通过**，不代表报告无效；有效性以三条不变量
   （`invariantAttach` / `invariantInitReq` / `invariantNoCycle`）为准。**本轮四组全部通过。**
6. **成环仍按三口径分开看**（沿用 P1c 纪律）：
   「最终森林无环」≠「从未成环」≠「检测器触发次数」。本轮 `cycle_runtimeDetected` 四组全为 0。
7. **机制表述纪律**：区分「实测数字」与「推断」。凡未证实的机制只写「推断」并给依据。
8. **百分比只读作量级**：单组 n = 2，噪声基线由同代码两组之间的差异给出
   （例：`recoveryMsMax` 在 G0/G3 之间是 21783 ms vs 1288 ms，同为 off 开关 → 纯噪声）。
9. **父边口径**（合并器 `r4-p4-merge.js`）：
   `viewerEdges + directPubEdges + roots === audience`（`roots` = 无父边观众数）；
   `depthHist` 中 **0 = 主播本人**、**1 = 直连主播的观众**、2/3 = 二/三跳观众。
10. **跨机实验纪律**：本轮**只做本机（127.0.0.1:49737 自建 DHT 引导）**。
    按既定纪律「先跑本地对照再上跨机」，跨机复现尚未开展。

---

## 1. P4-a 机制（实现要点）

### 1.1 冗余边的生命周期

| 阶段 | 位置 | 作用 |
|---|---|---|
| 构造器：`multiParent` / `secondaryParent` / `secondaryParentPeerId` / `_secondaryProposal` | `src/main/p2p.js:817` / `:820` / `:822` / `:830` | P4 状态与开关 |
| `_parentLostAt` | `src/main/p2p.js:839` | 主干断链时刻（恢复延迟计时起点） |
| `_maybeElectSecondaryParent()` | `src/main/p2p.js:4528` | 定期尝试补一条冗余边（限频 1000 ms） |
| `_sendSecondaryProposal()` | `src/main/p2p.js:4456` | 发出冗余要约（**独立槽位** `_secondaryProposal`，与主干并行在飞） |
| 版本号 | `src/main/p2p.js:4464`（冗余）/ `:3700`（主干） | **共用同一单调 `_proposalVersion`**（同节点内唯一；跨节点可重复） |
| `_commitSecondaryParent()` | `src/main/p2p.js:4345` | 冗余边落定（三道守卫，见 §1.2） |
| `_promoteSecondaryParent()` | `src/main/p2p.js:4396` | 主干断链时**本地**把冗余边提升为主干 |
| `_noteParentRecovery()` | `src/main/p2p.js:4324` | 恢复延迟统一口径（`parentRecoveryCount/MsTotal/MsMax`） |
| 断链处理 | `src/main/p2p.js:2451-2472` | 主干断 → `_parentLostAt` → 提升；冗余断 → 只记 `multiParentSecondaryLost` |
| 收尾 | `src/main/p2p.js:5434-5439` | `stop()` 收冗余要约定时器 |

### 1.2 落定前的三道守卫（`src/main/p2p.js:4345` 起）

1. **撞车守卫**（`:4354-4358`）：冗余目标与**当前主干**是同一个对端 → 拒绝落定
   （否则一条边既是主干又是冗余，「冗余活边 ⊆ 候选边」口径自相矛盾）。
   实测：`multiParentSecondaryConflictPrimary` = **0 / 2**（G1 / G2），即守卫生效 2 次并阻止落定。
2. **串台守卫**（`:4362-4366`）：回应的**到达连接上的对端 ≠ 我发要约的对端** → 拒绝落定。
   实测：`multiParentSecondaryTargetMismatch` = **0 / 0**（G1 / G2）——
   **没有任何一次「回应串台」**（这是本轮对「ACCEPT 错投」最直接的否定证据）。
3. **环守卫**：冗余边若在环上 → 主动拆冗余边（主干不动）。
   实测：`multiParentSecondaryBroken` = **0 / 0** —— 本轮冗余边**从未**需要被环守卫自愈拆掉。

### 1.3 祖先集合改为**并集**口径

冗余边一旦存在，祖先判定必须同时考虑主干链与冗余链，否则冗余边会把「其实已成环」的候选放行。
实现上统一改为并集：
`_refreshAncestorBloom()`（`src/main/p2p.js:3210`）、
`_refreshAncestorSetRaw()`（`src/main/p2p.js:3272`）、
`_detectParentCycleFrom()`（`src/main/p2p.js:3415`）、hop 跟随同样按并集。
任一父边缺精确集合 → 整体置 `null` 退回 Bloom（保守方向）。

### 1.4 拆环按「成环的是哪条边」分流

`_electParent()`（`src/main/p2p.js:3124`）发现成环时：成环的是**冗余边** → 断冗余边（`:3153-3159`，
主干不动）；成环的是**主干边** → 断主干边。理由（代码注释 `src/main/p2p.js:3153-3154`）：
断主干会把一条健康的主干边一起断掉，恢复成本反而更高。

### 1.5 帧与常量

`FRAME_PROPOSE = 0x08`（`src/main/p2p.js:110`）、
`FRAME_PROPOSE_RESULT = 0x09`（`:111`）、
`FRAME_PROPOSE_ROUTED = 0x0a`（`:127`）、
`PROPOSE_ACCEPT/REJECT/WITHDRAW = 1/2/3`（`:130`/`:131`/`:132`）、
`PROPOSE_SETTLE_MS = 120`（`:160`）、
`MULTI_PARENT_ATTEMPT_INTERVAL_MS = 1000`（`:169`）、
`ANCESTOR_SET_ENTRY_LEN = 8`（`:310`）。

**ACCEPT 的发送点全仓只有两处**（grep 确认）：
`_rootDecideProposal`（root 模式批准，`src/main/p2p.js:4020`）与
`_acceptProposal`（非 root 本地两阶段，`src/main/p2p.js:4267`；
root 模式下被 `:4263-4265` 堵死）。
四轮实测 `proposalRootBlockedDirectTotal = 0` → 没有走本地 ACCEPT 旁路。

---

## 2. 规模跑批：同源四轮（off → on → on → off）

### 2.1 配置（四组完全一致，只有 `--multi-parent` 不同）

```
10 进程 × 15 观众 = 150 节点（1 主播 + 149 观众），同一房间同时开跑
--room <tag>#m10   --port-base 75000 + (i-1)*100   --batch-size 15
--batch-gap-ms 0   --stagger-ms 150   --run-ms 90000   --stop-at <共同停止时刻>
--chunk-size 8192  --publish-interval 250  --replace-mode on  --capacity-signal on
--gate-mode relaxed  --hop-mode relaxed
--ancestor-guard on  --ancestor-exact on
--proposal-mode on   --proposal-root on
--multi-parent on|off            ← 唯一差异
P1（主播）额外 --settle-ms 200；P2..P10 额外 --no-pub
引导节点：本机自建 127.0.0.1:49737
```

### 2.2 结果总表

| 指标 | G0 **off** | G1 **on** | G2 **on** | G3 **off** |
|---|---|---|---|---|
| audience / gotInit | 149 / 149 (100.0%) | 149 / 149 (100.0%) | 149 / 149 (100.0%) | 149 / 149 (100.0%) |
| orphans / roots | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| forestCycles / mutualPairs | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| cycle_runtimeDetected | 0 | 0 | 0 | 0 |
| depthHist | 0:1,1:8,2:56,3:85 | 同 | 同 | 同 |
| eldP99Max (ms) | 93.1 | 94.5 | 71.4 | 74.0 |
| rssTotalMB | 3010 | 3105 | 3056 | 3231 |
| cpuTotalS | 955 | 971 | 818 | 867 |
| attachTotal | 32171 | 33514 | 33104 | 35897 |
| rejectTotal | 78850 | 81606 | 82421 | 81404 |
| initP50Max (ms) | 12407 | 16859 | 3221 | 6389 |
| initMaxMax (ms) | 38250 | 63929 | 37678 | 59408 |
| **ancestorExactBlocked** | **0** | **2107** | **3494** | **0** |
| **冗余活边 secondaryEdges** | 0 | **104** | **101** | 0 |
| 冗余持有节点 secondaryPeers | 0 | 104 | 101 | 0 |
| mpSent / mpAccepted / mpRejected / mpTimeout | 0/0/0/0 | 2325/631/1421/269 | 2880/622/1774/479 | 0/0/0/0 |
| mpCommitted / mpLost / mpBroken | 0/0/0 | 630/521/**0** | 620/514/**0** | 0/0/0 |
| mpPromoted / mpPromotionMsMax | 0 / 0 | **5 / 1 ms** | **5 / 0 ms** | 0 / 0 |
| recoveryCount / recoveryMsMax / recoveryMsTotal | 17 / 21783 / 59343 | 20 / 20974 / 54815 | 12 / 33523 / 56545 | 8 / 1288 / 5242 |
| **secondaryNotApproved** | 0 | **0** | **0** | 0 |
| **secondaryAlsoPrimary** | 0 | **0** | **0** | 0 |
| secondaryChildrenWithMultiple | 0 | 0 | 0 | 0 |
| invLiveEdges / invCandidateEdges | 149 / 640 | 149 / 1062 | 149 / 1161 | 149 / 442 |
| **invLiveNotApproved** | 0 | **0** | **0** | 0 |
| invCandidateGraphCycles | 0 | 0 | 0 | 0 |
| procLocalLiveNotApproved | 0 | 0 | 0 | 0 |
| **三条不变量** | 全 true | 全 true | 全 true | 全 true |

### 2.3 唯一稳定的 on/off 差异：`ancestorExactBlocked`

- off 两组均为 **0**；on 两组为 **2107 / 3494**。
- 机制（代码 + 实测一致）：`ancestorExactBlocked` 统计的是**选举时因精确祖先集合命中而被确定性拦截的候选数**
  （`src/main/p2p.js:3510-3516`，`exact` 模式 → 无 Bloom 误报）。
  off 组只有主干边，祖先链不含自己 → 从不触发；
  on 组冗余边进入祖先**并集**（§1.3）→ 更多候选被守卫拦下。
- **这是设计代价，不是缺陷**：多一条备用路径，祖先集合必然变大，可选候选必然变少。
- ⚠️ 结论强度：**计数层面的相关**，不是因果证明（未做「只改祖先口径、不加冗余边」的消融）。

---

## 3. 冗余边的建立率与稳定性

| 指标 | G1 | G2 |
|---|---|---|
| 冗余活边 / 观众数 | 104 / 149 = **69.8%** | 101 / 149 = **67.8%** |
| 冗余要约发出数 | 2325 | 2880 |
| 冗余要约被接受数 | 631 (27.1%) | 622 (21.6%) |
| 冗余要约被拒数 | 1421 (61.1%) | 1774 (61.6%) |
| 冗余要约超时数 | 269 (11.6%) | 479 (16.6%) |
| 冗余边**落定**数 | 630 | 620 |
| 冗余边**断链丢失**数 | 521 | 514 |
| 冗余边因成环被拆 | 0 | 0 |

**读法**：冗余边在网络震荡期**反复建立与丢失**（落定 630 次 vs 末态仅 104 条活边）。
被拒率 ~61% 的主因是**环守卫**：冗余候选的上游多半是自己的祖先（祖先并集口径），
这些候选被主播以 `reject-cycle` 驳回（`src/main/p2p.js:3996-4002`）。
「末态冗余覆盖率约 68%」是**快照口径**，不代表冗余边在整个观察期持续存在。

---

## 4. 零等待提升：证据与边界

### 4.1 断链注入实测（唯一有效的零等待证据）

`scripts/p2p-multi-parent-test.js`（本轮重跑：**59/59 断言全绿**）：

| 断言 | 位置 | 内容 |
|---|---|---|
| T11.5 提升发生 | `scripts/p2p-multi-parent-test.js:283` | 主干断链后 `parent = 冗余父 C` |
| T11.5 提升计数 = 1 | `:285` | `multiParentPromoted === 1` |
| T11.5 **零等待**：恢复延迟 < 20 ms | `:288-289` | `parentRecoveryMsMax < 20`（无网络往返） |
| T11.5 提升耗时 < 20 ms | `:290-291` | `multiParentPromotionMsMax < 20` |
| T11.7 **对照组**恢复延迟 ≥ 120 ms | `:308-309` | 多父关时重选上游需过要约稳定窗口 `PROPOSE_SETTLE_MS = 120` |

即：**开 P4 时恢复延迟 < 20 ms（本地提升），关 P4 时 ≥ 120 ms（要约往返）**。
这是「零等待提升」这个**设计主张**的唯一有效证据来源。

### 4.2 规模跑批只能作为**计数级**佐证

`mpPromoted` = **5 / 5**（G1 / G2），`mpPromotionMsMax` = **1 ms / 0 ms**。
这说明「提升确实发生且耗时为毫秒级」，但**规模跑批不能证明零等待**：
它没有注入断链，5 次提升是网络震荡自然触发的，样本量太小。

### 4.3 规模跑批**不能**支持的推论（明确写明以防误读）

- ❌ 「P4 让整体恢复更快」：`recoveryMsMax` 在 off 两组之间是 **21783 ms vs 1288 ms**
  （同为 off 开关、纯噪声），on 两组是 20974 / 33523 ms。
  这个指标被噪声完全支配，**P4 对它的效应无法分辨**。
- ❌ 「P4 提升成功率 X%」：无法从本轮数据计算（缺「本应提升却没提升」的对照分母）。

---

## 5. 异常 B 的定性：跨进程采样错位造成的**测量口径假象**（本轮最重要产出）

### 5.1 现象

旧口径第四轮实验组 `r4mpF1` 出现三条"真保证"违反：

| 判定项 | r4mpF1（on，旧口径） | r4mpF2（on，旧口径） | 本轮 G1/G2（新口径） |
|---|---|---|---|
| `secondaryNotApproved`（冗余活边 ∉ 主播候选集） | **3** | 0 | **0 / 0** |
| `liveNotApproved`（主干活边 ∉ 主播候选集） | **2** | 0 | **0 / 0** |
| `secondaryAlsoPrimary`（冗余活边 ∩ 主干活边） | **1** | 0 | **0 / 0** |

### 5.2 判别实验设计（先跑 1 组 on 组）

按「异常复现 → 协议缺陷；异常消失 → 快照错位假象」的单组判别设计，
只改**跑批口径**（新增 `--stop-at` 共同停止时刻 + 主播 `--settle-ms 200` 晚采样），
**生产代码 `src/main/p2p.js` 一行未改**，重跑实验组 G1。
结果：**三条判定项全部归零**，异常不复现。

### 5.3 证据链（全部实测，可逐步复核）

1. **形状判据**（审计脚本 `f8-audit.js`，对 `r4mpF1` 的 532 条冗余落定逐条核对）：
   只有 **4 条**不在候选集（≈0.75%），且 **4/4 全部落在各节点 `mpTrace` 的最后一条事件上**
   （`isLastEvent: true`、`isLastCommit: true`、`eventsAfter: 0`），**中途 0 例**。
   随机串台 / 错投不会只落在每条轨迹的末尾 —— 这是**边界效应**的形状，不是随机噪声。
2. **原始数据**（`f7-raw.js`）：三个异常 child 的**每一条**落定都有对应 approve 轨迹，
   **唯独最后一条没有**（`e36c0c2ab75c7759→2ef63101d4f75c1a` v=27、
   `f77dcf5de0c7f058→cc24d55cb645c9d4` v=29、
   `df1743265a6f3d6a→706baac74d90a431` v=16、
   `388f09326db24030→187b862bd5cd0cb3` v=23）。
3. **时间线**（`f10-sync.js` / 文件 mtime）：`r4mpF1` 的 10 个产物中
   **P1（主播）22:48:53.092 最早**，P2/P3/P4/P5/P6/P7/P8/P9/P10 在 53.27～53.57，
   异常 child 分布在 **P7 / P8 / P9** —— **全部晚于 P1**。
4. **机制**（代码 + 数据闭环）：
   旧口径下每个进程的观察期 =「**自己进程启动** + `runMs`」，
   `pubStartAt` 由每个进程各自计算（`scripts/p2p-mesh-scale-test.js:310` 声明、`:482` 赋值），
   结束时刻天然错开；**主播先写** → 主播的 `_rootApproved` 快照比其它进程的活边快照**旧**
   → 在这段窗口里被主播批准的边，跨进程核对时表现为「活边 ∉ 候选边」。
5. **排除的其他假设**（逐条核验过）：
   - 要约载荷 14 B **不含 targetId** → 无法据此证明「错投」（也不能据此证明「没错投」，
     但 §1.5 的「ACCEPT 只在两处发送 + `targetMismatch` 实测 0」提供了独立证据）；
   - 主干与冗余**共用同一单调 `_proposalVersion`**（`:3700` / `:4464`，全仓仅这两处自增）
     → 同节点内版本不撞号；
   - 150 个 peerId 全局唯一；全网仅 1 个 pub（`f32e3480b4112bc4`）；
   - 所有进程 `proposalAcceptedTotal = 0`、`proposalRootBlockedDirectTotal = 0`
     → 无本地 ACCEPT 旁路；
   - `_rootApproved` **只增不删** → 候选集是**权威判据**；
   - `rootTrace` cap = 3000 FIFO 会丢最早事件，但**丢不了末尾** → 末尾缺失不是截断能解释的。

### 5.4 更弱的性质也破了（旧口径）

更弱性质「**候选边 ⊆ 批准事件**」在旧口径下同样不成立
（审计统计「无同版本 approve 轨迹」的落定数 = **118 / 532**），方向与上面一致 —— 也是快照错位。

### 5.5 新口径下的状态（结论已翻转）

| 性质 | G1 | G2 |
|---|---|---|
| 强性质「活边 ⊆ 主播候选边」（`liveNotApproved = 0`） | ✅ 成立 | ✅ 成立 |
| 强性质「冗余活边 ⊆ 主播候选边」（`secondaryNotApproved = 0`） | ✅ 成立 | ✅ 成立 |
| 弱性质「候选边 ⊆ 批准事件」 | ✅ **代码结构保证**（见下） | ✅ 同左 |

**弱性质为何是「代码结构保证」而不是「实测巧合」**：
`_rootApproved` 的写入（`src/main/p2p.js:4010-4013`）与 `rootTrace` 的 approve 落笔
（`src/main/p2p.js:4022`）在 `_rootDecideProposal` 的**同一分支、同一函数内**，
中间没有任何 `return` 分支 —— 因此「候选集里有这条边」⟺「确实发出过一条 approve 事件」，
**逻辑上恒成立**，与采样时序无关。

实测层面 G1 有 **3 / 630**、G2 有 **161 / 620** 条落定「查不到同版本 approve 轨迹」，
但**这 3/161 条全部在候选集里**（`不在候选集 = 0`），且
`rootTrace` 长度已达 **3000 上限**（FIFO 已开始丢最早事件）：
- G1：`rootTrace len = 3000`，approve 保留 1359 条，缺失的 3 条版本号全为 **v = 4**（最早时段）；
- G2：`rootTrace len = 3000`，approve 保留 812 条，缺失的 161 条版本号集中在 **v = 2..14**（低版本段）。

即：**缺口 = 有界诊断轨迹的截断，不是协议缺陷**。
（若要彻底消除这个观感，可把 `rootTrace` 的 cap 提高或按版本号留档 —— 属可观测性改进，不影响正确性。）

### 5.6 定性结论

> **`r4mpF1` 的「活边 ∉ 候选边」是跨进程采样错位造成的测量口径假象，不是协议缺陷。**
> 证据：① 异常只出现在每条轨迹的**末尾**（边界效应形状）；② 异常 child 全部来自**晚于主播写文件**的进程；
> ③ 单组判别实验（**只改口径不改代码**）重跑后异常**消失**；④ 三条不变量在新口径下四组全 true；
> ⑤ 机制在代码层可定位（各进程自算 `pubStartAt` → 结束时刻错开 → 主播快照偏旧）。

⚠️ **旧口径数据（`r4mp0` / `r4mp1a` / `r4mp1b` / `r4mp2a` / `r4mpF0`～`r4mpF3`）一律不得与 G 系列混用**，
其 `secondaryNotApproved` / `liveNotApproved` 读数作废（只作历史参考）。

---

## 6. 结论分类：证明 / 证伪 / 未判定

### 6.1 已**证明**（有直接实测证据）

| 结论 | 证据 |
|---|---|
| 冗余父边可以稳定建立并覆盖约 2/3 的观众节点 | G1/G2：`secondaryEdges` 104 / 101（共 149 观众） |
| 冗余边落定**全部**经过主播批准流程 | G1/G2：`secondaryNotApproved = 0`，且 630 / 620 条落定逐条命中候选集 |
| 冗余边**从未**与主干撞车落定 | G1/G2：`secondaryAlsoPrimary = 0`；撞车守卫触发 0 / 2 次并全部拦下 |
| 冗余边**从未**出现「回应串台」 | G1/G2：`multiParentSecondaryTargetMismatch = 0 / 0` |
| 冗余边**从未**需要因成环被自愈拆掉 | G1/G2：`multiParentSecondaryBroken = 0 / 0` |
| 主干断链时本地提升是**零等待**（< 20 ms），对照组 ≥ 120 ms | T11.5（`scripts/p2p-multi-parent-test.js:288-291`）vs T11.7（`:308-309`） |
| 旧口径的「活边 ∉ 候选边」是采样错位假象 | §5 全部五项证据 + 单组判别实验 |
| 四组三条不变量全部通过 | `invAttachAll` / `invInitReqAll` / `invNoCycleAll` 全 true |

### 6.2 已**证伪**（有直接反证）

| 命题 | 反证 |
|---|---|
| 「新口径下仍存在活边 ∉ 候选边」 | G1/G2 `liveNotApproved = 0`、`secondaryNotApproved = 0` |
| 「ACCEPT 可能错投 / 串台」 | `multiParentSecondaryTargetMismatch = 0 / 0`；ACCEPT 全仓仅两处发送点 |
| 「冗余边会把树变成多父环」 | `forestCycles = 0`、`mutualPairs = 0`、`invCandidateGraphCycles = 0`、`cycle_runtimeDetected = 0`（四组） |

### 6.3 **未判定**（本轮证据不足，明确不下结论）

| 命题 | 为什么未判定 |
|---|---|
| P4 是否降低**端到端恢复时间** | `recoveryMsMax` 被噪声支配（off 两组 21783 vs 1288 ms），缺对照分母 |
| 冗余边是否提高**整体吞吐 / 转发时延** | P4-a 的冗余边**不参与转发**（见 §7），只可能通过「少一次重选」间接影响；本轮 `eldP99Max` on/off 差异（94.5/71.4 vs 93.1/74.0）完全落在噪声内 |
| 冗余边的**长期**存续率 | 落定 630 次 vs 末态 104 条活边，震荡期重建频繁；观察期仅 90 s |
| 跨机（真 NAT）下的表现 | 本轮全部本机跑批，**未做跨机复现** |
| `ancestorExactBlocked` 上升是否**严格**由冗余边并集导致 | 未做「只改祖先口径、不加冗余边」的消融实验 |

### 6.4 噪声与顺序偏倚声明

- 同一开关的两组之间，`initP50Max` 差到 12407 → 16859 → 3221 → 6389 ms，
  `recoveryMsMax` 差到 21783 → 1288 ms。**这两个指标只做方向性观察，不做结论。**
- 顺序 off→on→on→off 已抵消「先跑/后跑」这一项，但未消除「机器当时负载」等其它变量。
- n = 2，**所有百分比只读作量级**。

---

## 7. 边界声明（这一节不能删）

1. **P4-a ≠ P4-b。** 本轮实现的是「primary 转发 + standby 备份」：
   **冗余边不参与转发**，只是备用上游。**活跃双父并行转发（两条父边同时收流/发流）本轮未做**，
   相应地：冗余边不改变 hop 语义、不改 `STATE` 的 `parentId`、不承载任何数据面流量。
2. **hop 语义「`child.hop = parent.hop + 1`」只对主干边成立。**
   冗余边的两端的 hop 关系由各自的主干链决定；冗余边被提升为主干的那一刻起，
   下游 hop 才按新主干重新计算（T11.5 断言 `scripts/p2p-multi-parent-test.js:286`）。
3. **零等待提升只在断链注入（T11.5 / T11.7）里主张**；规模跑批只报**计数**
   （`mpPromoted = 5 / 5`，`mpPromotionMsMax = 1 / 0 ms`）。
4. **`ancestorExactBlocked` 上升是设计代价**（祖先并集变大 → 可选候选变少），不是缺陷。
5. **库默认值仍为 off**（`src/main/p2p.js:817`），产品侧行为未改变。
6. **`PROPOSE_RESULT` 载荷仍不含 targetId**（14 B）。当前不构成问题（`targetMismatch` 实测 0），
   但**若将来允许非 root 模式本地批准、或让不同 peer 复用版本号**，应先加 targetId 校验
   与 `_commitParent` 的 conn-vs-id 一致性校验（`_commitParent` 在 `src/main/p2p.js:4286`，
   目前**没有**这项校验），并把回程路由 key 唯一化
   （`_proposalRoutes.set` 目前无条件覆盖，`src/main/p2p.js:3934`）。
   —— 这些是**已知未做**的加固项，不是本轮已证的缺陷。

---

## 8. 回归自测（本轮重跑，全部通过）

| 测试 | 结果 |
|---|---|
| `node --check src/main/p2p.js` | OK |
| `node --check scripts/p2p-mesh-scale-test.js` | OK |
| `node --check scripts/p2p-multi-parent-test.js` | OK |
| `node scripts/p2p-hop-cycle-test.js` | **123/123** |
| `node scripts/p2p-relay-bootstrap-test.js` | **24/24** |
| `node scripts/p2p-candidate-frame-test.js` | **18/18** |
| `node scripts/p2p-proposal-residual-test.js 40 60 local` | exit 0（40/40 残余窗口均自愈收敛） |
| `node scripts/p2p-multi-parent-test.js` | **59/59** |

---

## 9. 本轮代码改动与提交状态

**生产代码 `src/main/p2p.js`**：P4 实现已在**前序工作**中完成并经本轮回归验证，
**本轮（第五轮）未改动生产代码一行** —— 第五轮的全部改动都在**跑批口径**与**诊断脚本**上。

**跑批脚本 `scripts/p2p-mesh-scale-test.js`（本轮改动）**：
- `--multi-parent on|off`（`:250-254`，开关取值在 `:254`）→ 传入 `new P2PRoom(...)`
  （`:313`，`multiParent` 字段在 `:328`）；
- **新增 `--stop-at <epochMs>`**（`:255-267`，解析在 `:267`）：所有进程在同一绝对时刻退出观察期并同步采样
  （采样段是同步块、无 `await` → 状态读取原子）；
- **新增 `--settle-ms <ms>`**（`:268-275`，等待在 `:579-581`）：观察期结束到采样之间的额外等待，
  **只给主播进程 200 ms**：保证候选集快照不早于任何进程的活边快照；
- 观察期循环末段改为 `await sleep(Math.min(10000, Math.max(1, watchEnd - Date.now())))`（`:558`）；
- `meta` 新增 `stopAt` / `settleMs` / `watchMs`（`:1164-1165`）/ `pubStartDelayMs`；
- `summary` 新增 `secondaryEdgeList`（`:940`）/ `secondaryLiveEdgesNotApproved`（`:944`）/
  `multiParentPromotedTotal`（`:962`）/ `multiParentSecondaryConflictPrimaryTotal` /
  `multiParentSecondaryTargetMismatchTotal` / `mpTrace`（`:975`）/ `rootTrace`（`:977`）/
  `parentRecoveryCountTotal`（`:979`）/ `proposalRootCandidateEdgeList`（`:912`）/
  `perPeer.secondaryParent`；
- `checks` 新增「root 模式下冗余父边同样经主播批准」判定项（`:1144-1146`）。

**新增文件 `scripts/p2p-multi-parent-test.js`**：P4 单元/集成测试（59 条断言）。

**提交范围**：`src/main/p2p.js`、`scripts/p2p-multi-parent-test.js`、`scripts/p2p-mesh-scale-test.js`。
**不包含** `src/main/webm.js`（并行会话在改，不卷入；提交后 `git status` 仍为未暂存的 ` M`）。
**commit `46a0342` 已完成，未 push**（`git log origin/main..HEAD` 显示 `41f8ba9` 与 `46a0342` 两个提交均未推送）。
本报告文件本身放在仓库外（`%TEMP%\kfprobe\`），与前几轮报告一致，**不入仓库**。

---

## 10. 下一步建议（按优先级）

1. **跨机复现**：按纪律「先本地再跨机」，本轮已过本地；下一轮在真实 NAT 下重跑 off/on 两组，
   重点看 `secondaryNotApproved` / `liveNotApproved` 是否仍为 0（这是跨进程核对口径最容易出问题的地方）。
2. **消融实验**：单独把祖先集合改成并集（不加冗余边），量出 `ancestorExactBlocked` 的真实来源，
   把 §6.3 的最后一条从「未判定」推进到「已判定」。
3. **可观测性改进**：`rootTrace` cap 3000 → 提高或按版本留档，消除「弱性质看起来破了」的观感
   （不影响正确性，只影响诊断可读性）。
4. **P4-b 评估**：若要继续 P4，先补「冗余边参与转发」的数据面语义与代价模型，
   否则 P4-a 的收益上限（只省一次重选）很难量化。
5. **P5（init 分片化）** 尚未开始。
