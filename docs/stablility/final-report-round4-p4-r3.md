# P2P Mesh 第四轮 · 第三部分（P4 多父边 = 冗余热备父边）· **修订版 R3**

> 生成时间：2026-12-27（本地）
> 代码基线：仓库 `H:\code\hecate-app`
> 起始基线 HEAD `41f8ba9` → 本轮提交 `46a0342`（P4-a 上游）→ **本轮最新提交 `fc14084`（多父边对称守卫）**
> **三个提交均已 commit，未 push**（按授权「commit 可以，push 不做」）。
> 本报告是第四轮的**第三部分**：P1b 见 `final-report-round4-p1b.md`，P1c 见 `final-report-round4-p1c.md`。
> **P5（init 分片化）本轮未开始。**
> R2 版见 `final-report-round4-p4.md`（保留为上一版），被它取代的 09:50 版（R1）已归档为 `final-report-round4-p4-r1-archived.md`。
> **R3 的实验代码不在仓库里**：`src/main/p2p.js` 与仓库**逐字节一致**（SHA256 `BB0D7023…596A0F0`），
> 唯一改动在**测试台** `scripts/p2p-mesh-scale-test.js`（新增 `--late-ms` 晚快照），跑在独立的 `%TEMP%\kfprobe\diag2\` 诊断树里。

---

## 0. 修订说明（R2 → R3）：哪些结论被推翻 / 哪些未判定项被推进

### 0.1 R3 推翻的 R2 结论

| R2 结论 | R3 判定 | 反证 / 推进来源 |
|---|---|---|
| 「**c5 退化轮的根因未判定**」 | **已定位到机制层**（§7.9） | 受控实验 e15→e16→e17：**同一 topic、同一份源码**，引导节点路由表里有上一轮遗留的死节点 → e16 init 4026 ms；**只重启引导节点**（清空路由表）→ 同一 topic e17 init 499 ms（§7.9.4） |
| 「**orphan 层内成因未判定**」 | **推进一层**：已证明 orphan 是「**曾有父边 → 丢边 → 未重选上**」，并排除「收尾瞬时态」；**具体丢边触发路径仍未判定** | 12 轮 orphan 签名扫描（`proposalCommitted ≥ 1`）+ 晚快照插桩（§7.10） |
| 「本机 DHT 引导节点**内存表累积状态**对跑批结果的影响未量化」 | **已量化并给出机制** | §7.9：路由表按行分桶、行内满 20 个就拒绝新节点（`node_modules/kademlia-routing-table/index.js:162-169`）；死节点只被**慢速**回收（`node_modules/dht-rpc/index.js:767-787`，每 8 tick ≈ 40 s 只 ping 3–5 个） |
| 「跨机时钟偏移」是剩余候选之一 | **排除**（协议层无落点） | `src/main/p2p.js` 内**无任何跨机时间戳比较**；`Date.now()` 只用于本地计时/TTL；候选帧载荷 `_encodeCandidates`（`src/main/p2p.js:1864-1887`）不含时间戳；唯一跨机时间戳比较在 `node_modules/hyperdht/lib/persistent.js:144`，容忍漂移 60 s（`:14`），实测偏移仅 −2.4…−2.9 s |
| 「`c5` 的退化是 **DHT 查询过载**」（R2 的证伪项，方向相反的猜测） | **仍成立，但需补充口径** | R3 找到**真正的**DHT 侧异常：不是「查询太多」，而是「**查询打到了死节点**」—— 退化轮的主播 DHT `requests` 从 4–18 涨到 209–241（§7.8.3） |

### 0.2 R3 新增的实验序列（e1–e17）

R2 的 §7 只做了 c5–c8（4 进程 / 31 audience）与 d1–d4。R3 追加 **e1–e17 共 17 轮**，把三件事分开做：

1. **退化（init 延迟整体抬高）与 orphan 分开定位** —— 退化可以稳定复现，orphan 只在退化轮里偶发出现；
2. **引导节点状态这个变量被单独隔离**（重启 vs 不重启 × 有/无缺机）；
3. **用非侵入式行扫描 + 受控对照**给出因果证据，而不是只有相关性。

### 0.3 R3 仍未判定 / 仍然未做的

- **orphan 的具体丢边触发路径**（连接关闭 / 成环拆边 / 祖先守卫破边 / 互选兜底 四条路径中的哪一条）——**未判定**，缺路径级计数器；
- **orphan 在本轮 diag2 插桩下没有再现**（e7–e17 快照 A 的 orphan 全为 0），因此晚快照**没有**观测到"卡死的真孤儿"；
- **e3 / e5 的 orphan 与 e1–e17 的累积强度不等**（e3 前面有 31-peer 轮次），**不得声称严格同量复现**；
- macmini 在 e3–e17 全部缺席（3 进程 / 23 audience），跨机口径与 c/d 轮**不可混用**；
- 三个提交**仍未 push**；`src/main/webm.js` 仍是并行会话的未暂存改动，**未卷入**。

---

## 0b. R1 → R2 的修订说明（保留，供推翻记录溯源）

R1 版（09:50）有两条结论，在 R2 里**被后续实测反证推翻**，此处显式记录，不做「追加式」修补：

| R1 结论 | R2 判定 | 反证来源 |
|---|---|---|
| 「**异常 B（`r4mpF1` 的 `liveNotApproved` / `secondaryNotApproved`）全部是跨进程采样错位造成的测量口径假象，不是协议缺陷**」 | **广义表述被推翻**；**狭义表述保留** | 跨机 c1 轮（旧源码）在**同一份已修正采样口径**下仍实测到 `secondaryAlsoPrimary = 1` —— 这类异常**不是**采样错位能产生的，而是真实协议竞态（§2）。采样错位假象只能解释「活边 ∉ 候选集」这一类读数，**解释不了「同一条边既是主干又是冗余」**。 |
| 「冗余边**从未**与主干撞车落定（`secondaryAlsoPrimary = 0`，撞车守卫触发 0 / 2 次并全部拦下）」 | **被推翻** | R1 的这句只在**旧口径、本机同机**数据上成立；跨机 c1 轮实测到 `secondaryAlsoPrimary = 1`，暴露 `_commitParent()` 缺对称守卫（§2）。修复后新增计数 `multiParentSecondaryDroppedByPrimary`，本机 G5/G6 为 **14 / 16**、跨机 c5/c7 为 **2 / 5** —— **该竞态在真实规模下确实发生**。 |

**R1 中仍然成立、本版予以保留的结论**（不受上述推翻影响）：

- R1 的**狭义**结论仍然成立：`r4mpF1`（旧口径、本机 10 进程）里 `liveNotApproved = 2`、`secondaryNotApproved = 3` 这两个读数，**就其自身而言**确实是采样错位造成的口径假象 —— 证据（异常只出现在每条轨迹末尾的边界效应形状；异常 child 全部来自晚于主播写文件的进程；只改口径不改代码的判别实验重跑后归零）依然有效。
- 但 R1 的**推论方式**有错：它从「这一个异常是假象」推到了「所有异常都是假象」。R2 修正为：**采样错位假象**与**真实协议竞态**两类异常**同时存在**，必须分开归因。
- R1 的机制分析（各进程自算 `pubStartAt` → 结束时刻错开 → 主播快照偏旧）本身仍然正确；新的采样口径（`--stop-at` + 主播 `--settle-ms`）仍然保留并继续使用。

**本版新增章节**：§2 缺陷定性（`secondaryAlsoPrimary`）、§7 跨机复现（c5–c8）、§7.4–§7.6 orphan 归因（c5 退化轮 + d1–d4 判别实验）。
**本版刷新的内容**：全部 `src/main/p2p.js` / `scripts/*.js` 的 `file:line` 引用（逐条复核）、断言数 `59/59` → `72/72`、提交状态章节（现 §11）更新为 `fc14084`。
**本版章节编号变化**：原 R1 的 §5（异常 B 定性）→ 现 §2 + §7；原 §6（结论分类）→ 现 §8；原 §7（边界声明）→ 现 §9；原 §9（提交状态）→ 现 §11。

---

## 1. 口径与铁律（先读这一节再看数字）

1. **P4 本轮只做 P4-a：热备冗余父边**。语义 = **primary 转发 + standby 备份**：
   冗余边只作为**备用上游**存在，主干断链时**在本地零等待提升**为主干。
   **P4-b（活跃双父并行转发）本轮未做**，见 §9 边界声明。
2. **库默认值 off**：`src/main/p2p.js:817`（`this.multiParent =`，
   仅 `P2P_MULTI_PARENT === '1'` 时为 true）。A/B 两组**同一份源码**，
   唯一差别是运行时开关 `--multi-parent on|off`（`scripts/p2p-mesh-scale-test.js:250-254`）。
3. **每组 n = 2**。**两组顺序不同，必须分别声明**：
   - 本机四轮 **G4 off → G5 on → G6 on → G7 off**；
   - 跨机四轮 **c5 on → c6 off → c7 on → c8 off**。
   顺序偏倚**没有被完全消除**（见 §8.4 的量级波动讨论）。
4. **跨进程核对必须共同冻结**。旧口径（各进程观察期 = 自己启动 + `runMs`）会制造
   「活边 ∉ 候选边」的**测量口径假象**——这是第四轮最重要的一次方法论修正。
   修正后的口径：
   - `--stop-at <epochMs>`（`scripts/p2p-mesh-scale-test.js:255-267`，取值 `:267`）：
     所有进程在**同一绝对时刻**退出观察期并**同步采样**（采样段是同步块、无 `await` → 状态读取原子）；
   - `--settle-ms 200`（`:268-275`，取值 `:275`）：**只给主播进程**，观察期结束后多等 200 ms 再采样，
     保证「凡是孩子已采到的活边，其批准时刻必然早于主播采样时刻」。
5. **退出码 1 = 有判定项未通过**，不代表报告无效；有效性以三条不变量
   （`invariantAttach` / `invariantInitReq` / `invariantNoCycle`）为准。
   **本轮全部 12 轮（本地 4 + 跨机 4 + 诊断 4）全部通过。**
6. **成环仍按三口径分开看**（沿用 P1c 纪律）：
   「最终森林无环」≠「从未成环」≠「检测器触发次数」。本轮 `cycle_runtimeDetected` 全部 12 轮为 0。
7. **机制表述纪律**：区分「实测数字」与「推断」。凡未证实的机制只写「推断」并给依据。
8. **百分比只读作量级**：单组 n = 2，噪声基线由同代码两组之间的差异给出。
9. **父边口径**（合并器 `r4-p4-merge.js`）：
   `viewerEdges + directPubEdges + roots === audience`（`roots` = 无父边观众数）；
   `depthHist` 中 **0 = 主播本人**、**1 = 直连主播的观众**、2/3 = 二/三跳观众。
   跨机轮 `depthHist` 的 0 计数 = 主播 + roots。
10. **本轮源码（三机一致）**：
    - `src/main/p2p.js` SHA-256 = `BB0D7023CA6BE6F780D4B54B4240628DD7E912A759E4101F3EF16C428596A0F0`
    - `scripts/p2p-mesh-scale-test.js` = `453BDCD180B6623821AC78AE88BBD83F3615E845C9CD254585DF9266CC658398`
    - 诊断版（仅 `PROPOSE_TIMEOUT_MS` 2000→8000 的**独立源码树**）：`73024FF7BC08B8BF0BC8E451107B0426BC8D7656C70FD66B35978F4D3A041DF6`
    - macmini / winlap 保留其**本地** `webm.js`（并行会话在改，不卷入）。
11. **本机 DHT 引导节点**：`node scripts/dht-node.js --host 192.168.3.52 --port 49737`，
    监听 `0.0.0.0:49737`，pid 13328，启动于 **10:14:01** —— **历次跑批共用同一累积中的内存表，从未重启**
    （`node_modules/dht-rpc/index.js:38`：DHT 表仅在内存，无磁盘持久化）。
12. **跨机本轮已做**（推翻 R1 §0.10「本轮只做本机」的表述）。

---

## 2. 缺陷定性：`secondaryAlsoPrimary = 1` 是**真实协议竞态**（不是采样假象）

### 2.1 发现点与反证链

| 轮次 | 源码 | 采样口径 | `secondaryAlsoPrimary` | `orphans` |
|---|---|---|---|---|
| c1（跨机） | **旧源码**（修复前） | 已含共同冻结口径 | **1** | 2 |
| c2 / c3 / c4（跨机） | 旧源码 | 同上 | 0 / 0 / 0 | 0 / 0 / 5 |
| G4–G7（本机） | **修复后** | 同上 | **0 / 0 / 0 / 0** | 1 / 1 / 0 / 0 |
| c5 / c7（跨机） | **修复后** | 同上 | **0 / 0** | 13 / 0 |

c1 轮的 `secondaryAlsoPrimary = 1` 出现在**已经采用共同冻结口径**的跨机跑批中，
因此**不能**用「采样错位」解释 —— 采样错位只能让「某条边没进候选集」，
无法制造「同一个对端**既是主干又是冗余**」这种**结构性**矛盾。

**c1 这个读数的口径说明（避免与后来的同名字段混淆）**：
c1 的 `secondaryAlsoPrimary = 1` 来自**合并器按边集合求交**
（`r4-p4-merge.js`：`secondaryEdges ∩ liveEdges`），命中的具体节点是
winlap 侧 `2010e2f9e11bd236`（`parent = secondaryParent = 72c14d2ac4f9c6b5`，`x/c1/W1win.json`）。
跑批脚本里的**同名摘要字段** `summary.secondaryAlsoPrimaryPeers`
（`scripts/p2p-mesh-scale-test.js:960`）是**后来才加进脚本**的，
**c1–c4 的产物里没有这个字段**（读出为 `undefined`）——
所以「c1 进程级摘要读数为 0」与「合并器读数为 1」**不是矛盾**，是**两个不同口径**：
前者按进程结束时房间对象判定、后者按**边集合求交**判定，本轮证据取后者。

### 2.2 机制（代码级，可定位）

`_commitSecondaryParent()` 里有**反向守卫**：主干已落定时，冗余要约被拒并记
`multiParentSecondaryConflictPrimary`（`src/main/p2p.js:4413`、守卫 `:4422-4426`）。
但 `_commitParent()` **没有对称的那一半** —— 这就是缺口。

竞态序列：

1. 冗余要约与主干要约**同时在飞**，且打的是**同一个对端**；
2. 此时冗余边**尚未落定**（`this.secondaryParent` 仍为 `null`）；
3. 主干选举里的「**排除冗余边**」条件（`src/main/p2p.js:3512`，
   `if (this.multiParent && conn === this.secondaryParent) continue`）**不生效**
   —— 它排除的是「已经是冗余边」的连接，而冗余边此刻还不存在；
4. 主干要约也发往同一对端；
5. 两个 ACCEPT 按到达顺序处理：冗余先回 → `_commitSecondaryParent()` 落定冗余边；
   主干后回 → `_commitParent()` 把主干也设成同一对端；
6. 结果：**同一对端既主干又冗余** → 冗余形同虚设（断链时没有第二条可提升的边），
   且「冗余活边 ⊆ 候选边」的核对口径自相矛盾。

该机制已写进代码注释：`src/main/p2p.js:4296-4317`（`_dropSecondaryIfSamePeer` 的文档块）。

### 2.3 修复语义：**丢冗余、保主干**

主干是转发主干（hop / `STATE.parentId` / 取媒体都靠它），不能丢；冗余边的唯一价值是
「断链时有第二条可提升的边」，而同一个对端当主干时这条边**已经就是主干**，保留同对端冗余边零收益。

| 改动 | 位置 | 内容 |
|---|---|---|
| 新增统计 `multiParentSecondaryDroppedByPrimary` | `src/main/p2p.js:1322` | 计数项 |
| 新增 `_dropSecondaryIfSamePeer(conn, id)` | `src/main/p2p.js:4323`（计数 `:4335`） | 若冗余边与给定对端同 peer（按 conn 或 peerId 比对）→ 清空冗余边 + 计数 + 写 `mpTrace`（`k: 'drop-primary'`） |
| `_commitParent()` 调用点 | `src/main/p2p.js:4353` | **必须在赋 `this.parent` 之前**丢弃：祖先集合按「主干+冗余」并集算，先丢再重算才不会把已不存在的边算进去 |
| `_commitParent()` 链变化广播 | `src/main/p2p.js:4367` | 丢冗余 → 祖先并集**变小** → 必须告诉下游重新判定 |
| `_electParentInner()` 直接成边路径 | `src/main/p2p.js:3623`（调用）/ `:3631`（广播） | 非 root 模式下的直连成边同样要过对称守卫 |
| 跑批脚本新增统计 | `scripts/p2p-mesh-scale-test.js:983-984` | `multiParentSecondaryDroppedByPrimaryTotal` |
| 跑批脚本新增判定项 | `scripts/p2p-mesh-scale-test.js:1168-1169` | 「主干与冗余不指向同一对端」必须为 0；同时打印 `droppedByPrimary` 计数 |
| 跑批脚本 perPeer 字段 | `scripts/p2p-mesh-scale-test.js:1221` | `secondaryDroppedByPrimary` |

### 2.4 复现与修复后证据

**单元/集成级复现**（`scripts/p2p-multi-parent-test.js`）：

| 断言 | 位置 | 内容 |
|---|---|---|
| T11.16（`:467-515`） | `:491-508` | 前置：冗余要约在飞且目标是 C、主干要约也在飞且目标同样是 C；冗余边曾落定过、主干曾落定过 |
| T11.16 判定 | `:508` | 「主干与冗余**不是**同一个对端（不存在 `secondaryAlsoPrimary`）」 |
| T11.16 计数 | `:513-515` | `multiParentSecondaryDroppedByPrimary === 1` |
| T11.17（`:520-535`） | `:526-533` | 对称守卫：主干落定到与冗余相同对端时，**只丢冗余、不丢主干**；`secondaryParent` 清空；丢弃计数 = 1 |

**回归结果**：

| 阶段 | 结果 |
|---|---|
| 修复前 | `node scripts/p2p-multi-parent-test.js` → **67 通过 / 5 失败 / EXIT=1**（T11.16、T11.17） |
| 修复后 | **72 / 72 全绿，EXIT=0**（本轮再次复跑确认） |

**规模级证据**（修复后的最终源码，真实规模下该竞态确实发生）：

| 轮次 | `multiParentSecondaryDroppedByPrimary` | `secondaryAlsoPrimary` |
|---|---|---|
| G5（本机 on） | **14** | 0 |
| G6（本机 on） | **16** | 0 |
| c5（跨机 on） | **2** | 0 |
| c7（跨机 on） | **5** | 0 |
| d1 / d3（诊断版 on） | 6 / 2 | 0 / 0 |

即：**该竞态不是理论推演出来的边角情况，在 149 节点本机与 31 节点跨机网络上都真实发生过**；
修复把它从「同一对端既是主干又是冗余」变成「冗余边被丢弃 + 计数留痕」。

### 2.5 对 §8（结论分类）的影响

「冗余边从未与主干撞车落定」这条 R1 结论**已从「已证明」移到「已证伪」**，
取代它的新结论见 §8.1 / §8.2。

---

## 3. P4-a 机制（实现要点，`file:line` 全部按当前源码复核）

### 3.1 冗余边的生命周期

| 阶段 | 位置 | 作用 |
|---|---|---|
| 构造器：`multiParent` / `secondaryParent` / `secondaryParentPeerId` / `_secondaryProposal` | `src/main/p2p.js:817` / `:820` / `:822` / `:830` | P4 状态与开关 |
| `_parentLostAt` | `src/main/p2p.js:839` | 主干断链时刻（恢复延迟计时起点） |
| `_maybeElectSecondaryParent()` | `src/main/p2p.js:4596`（限频 `:4530`） | 定期尝试补一条冗余边（限频 1000 ms） |
| `_sendSecondaryProposal()` | `src/main/p2p.js:4524` | 发出冗余要约（**独立槽位** `_secondaryProposal`，与主干并行在飞） |
| 版本号 | `src/main/p2p.js:894`（主干自增 `:3715-3716`） | **共用同一单调 `_proposalVersion`**（同节点内唯一；跨节点可重复） |
| `_commitSecondaryParent()` | `src/main/p2p.js:4413` | 冗余边落定（三道守卫，见 §3.2） |
| `_promoteSecondaryParent()` | `src/main/p2p.js:4464`（计数 `:4475`） | 主干断链时**本地**把冗余边提升为主干 |
| `_noteParentRecovery()` | `src/main/p2p.js:4392`（计数 `:4394`） | 恢复延迟统一口径（`parentRecoveryCount/MsTotal/MsMax`） |
| 断链处理 | `src/main/p2p.js:2458-2477`（主干断）/ `:2478-2486`（冗余断） | 主干断 → `_parentLostAt`（`:2462`）→ 提升（`:2467`）；冗余断 → 只记 `multiParentSecondaryLost` |
| 收尾 | `src/main/p2p.js:5502-5507` | `stop()` 收冗余要约定时器 |

### 3.2 落定前的三道守卫（`_commitSecondaryParent()`，`src/main/p2p.js:4413` 起）

1. **撞车守卫**（`:4422-4426`）：冗余目标与**当前主干**是同一个对端 → 拒绝落定，
   记 `multiParentSecondaryConflictPrimary`（`:4423`）。
2. **串台守卫**（`:4430-4434`）：回应的**到达连接上的对端 ≠ 我发要约的对端** → 拒绝落定，
   记 `multiParentSecondaryTargetMismatch`（`:4431`）。
3. **环守卫**（自愈）：冗余边若在环上 → 主动拆冗余边（主干不动），见 `src/main/p2p.js:3491-3502`。

> ⚠️ 这三道守卫**只覆盖冗余边落定这一侧**。主干落定侧原本**没有**对称守卫 —— 这正是 §2 的缺陷；
> 修复后主干落定侧由 `_dropSecondaryIfSamePeer()`（`:4323`）覆盖。

### 3.3 祖先集合改为**并集**口径

`_refreshAncestorBloom()`（`src/main/p2p.js:3221`）、
`_refreshAncestorSet()`（`:3258`）、
`_refreshAncestorSetRaw()`（`:3283`）、
`_detectParentCycleFrom()`（`:3426`）、hop 跟随同样按并集。
任一父边缺精确集合 → 整体置 `null` 退回 Bloom（保守方向）。

### 3.4 拆环按「成环的是哪条边」分流

`_electParent()`（`src/main/p2p.js:3135`）发现成环时：成环的是**冗余边** → 断冗余边
（`:3491-3502`，主干不动）；成环的是**主干边** → 断主干边（`:3471-3484`）。
理由（代码注释 `:3485-3490`）：断主干会把一条健康的主干边一起断掉，恢复成本反而更高。

### 3.5 帧与常量

`FRAME_PROPOSE = 0x08`（`src/main/p2p.js:110`）、
`FRAME_PROPOSE_RESULT = 0x09`（`:111`）、
`FRAME_PROPOSE_ROUTED = 0x0a`（`:127`）、
`PROPOSE_ACCEPT/REJECT/WITHDRAW = 1/2/3`（`:130`/`:131`/`:132`）、
`PROPOSE_TIMEOUT_MS = 2000`（`:151`）、
`PROPOSE_SETTLE_MS = 120`（`:160`）、
`MULTI_PARENT_ATTEMPT_INTERVAL_MS = 1000`（`:169`）、
`ANCESTOR_SET_ENTRY_LEN = 8`（`:310`）。

**ACCEPT 的发送点全仓只有两处**（grep 确认）：
→ `_rootDecideProposal`（root 模式批准，`src/main/p2p.js:3992`，发送点 `:4035`）与
→ `_acceptProposal`（非 root 本地两阶段，`:4276`，发送点 `:4282`；
root 模式下被 `:4278-4280` 堵死）。
全部轮次 `proposalRootBlockedDirectTotal = 0` → 没有走本地 ACCEPT 旁路。

---

## 4. 本机规模跑批：同源四轮（G4 off → G5 on → G6 on → G7 off）

### 4.1 配置（四组完全一致，只有 `--multi-parent` 不同）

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
时间线：11:00:34 → 11:05:35
```

### 4.2 结果总表

| 指标 | G4 **off** | G5 **on** | G6 **on** | G7 **off** |
|---|---|---|---|---|
| processes / audience / gotInit | 10 / 149 / 148 | 10 / 149 / 148 | 10 / 149 / **149** | 10 / 149 / **149** |
| **orphans / roots** | **1 / 1** | **1 / 1** | **0 / 0** | **0 / 0** |
| zeroConn | 1 | 1 | 0 | 0 |
| parentEdges / viewerEdges / directPubEdges | 148 / 140 / 8 | 148 / 140 / 8 | 149 / 141 / 8 | 149 / 141 / 8 |
| depthHist | 0:2,1:8,2:56,3:84 | 0:2,1:8,2:56,3:84 | 0:1,1:8,2:56,3:85 | 0:1,1:8,2:56,3:85 |
| forestCycles / mutualPairs | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| cycle_runtimeDetected | 0 | 0 | 0 | 0 |
| eldP99Max / eldMaxMax (ms) | 78.2 / 119 | 78.4 / 119 | 79.4 / 123.9 | 79.2 / 121.7 |
| rssTotalMB / cpuTotalS | 3140 / 902 | 3200 / 893 | 3204 / 951 | 3074 / 913 |
| attachTotal / rejectTotal / evictedTotal | 35188 / 86051 / 2745 | 34466 / 83890 / 2635 | 36230 / 84237 / 2764 | 35143 / 82379 / 2748 |
| initP50Max / initMaxMax (ms) | 8485 / 62373 | 3809 / 47030 | 7177 / 47349 | 18381 / 49382 |
| **ancestorExactBlocked** | **0** | **106** | **1062** | **0** |
| **冗余活边 secondaryEdges** | 0 | **114** | **108** | 0 |
| 冗余持有节点 secondaryPeers | 0 | 114 | 108 | 0 |
| mpSent / mpAccepted / mpRejected / mpTimeout | 0/0/0/0 | 3016/579/1124/1312 | 2602/557/1219/824 | 0/0/0/0 |
| mpCommitted / mpLost / mpBroken | 0/0/0 | 579/450/**0** | 557/430/**0** | 0/0/0 |
| mpPromoted / mpPromotionMsMax | 0 / 0 | **1 / 1 ms** | **3 / 0 ms** | 0 / 0 |
| **mpDroppedByPrimary（修复后新增）** | 0 | **14** | **16** | 0 |
| recoveryCount / recoveryMsMax / recoveryMsTotal | 19 / 30143 / 81200 | 14 / 24108 / 107386 | 14 / 31721 / 116405 | 11 / 21886 / 100743 |
| **secondaryNotApproved** | 0 | **0** | **0** | 0 |
| **secondaryAlsoPrimary** | 0 | **0** | **0** | 0 |
| secondaryChildrenWithMultiple | 0 | 0 | 0 | 0 |
| **三条不变量** | 全 true | 全 true | 全 true | 全 true |

### 4.3 唯一稳定的 on/off 差异：`ancestorExactBlocked`

- off 两组均为 **0**；on 两组为 **106 / 1062**。
- 机制（代码 + 实测一致）：`ancestorExactBlocked` 统计的是**选举时因精确祖先集合命中而被确定性拦截的候选数**
  （`src/main/p2p.js:3523-3527`，`exact` 模式 → 无 Bloom 误报）。
  off 组只有主干边，祖先链不含自己 → 从不触发；
  on 组冗余边进入祖先**并集**（§3.3）→ 更多候选被守卫拦下。
- **这是设计代价，不是缺陷**：多一条备用路径，祖先集合必然变大，可选候选必然变少。
- ⚠️ 结论强度：**计数层面的相关**，不是因果证明（未做「只改祖先口径、不加冗余边」的消融）。

### 4.4 本机 orphan（各 1 个，G4 / G5）

两轮 orphan 签名**完全同类**（S1 发现层未命中）：

| 轮次 | 产物/idx | conns | bootstrapRecv | candidatesRecv | candDials | dhtReq |
|---|---|---|---|---|---|---|
| G4 | `r6mpG4P5.json` idx 0 | **0** | **0** | **0** | **0** | 31 |
| G5 | `r6mpG5P4.json` idx 3 | **0** | **0** | **0** | **0** | 114 |

判读：两者**连 bootstrap 都没收到**，也没收到任何候选 → **发现层完全没命中该 peer**
（既没被拨号连上，也没被交换到候选）。这与 §7.4 的 c5 orphan（C 签名：已 bootstrap、
有大量候选、只是没落定父边）是**不同现象**，不得混用。

---

## 5. 冗余边的建立率与稳定性

| 指标 | G5 | G6 | c7 | d3 |
|---|---|---|---|---|
| 冗余活边 / 观众数 | 114 / 149 = **76.5%** | 108 / 149 = **72.5%** | 23 / 31 = **74.2%** | 23 / 31 = **74.2%** |
| 冗余要约发出数 | 3016 | 2602 | 368 | 248 |
| 冗余要约被接受数 | 579 (19.2%) | 557 (21.4%) | 121 (32.9%) | 129 (52.0%) |
| 冗余要约被拒数 | 1124 (37.3%) | 1219 (46.8%) | 243 (66.0%) | 115 (46.4%) |
| 冗余要约超时数 | 1312 (43.5%) | 824 (31.7%) | 4 (1.1%) | 4 (1.6%) |
| 冗余边**落定**数 | 579 | 557 | 121 | 129 |
| 冗余边**断链丢失**数 | 450 | 430 | 93 | 100 |
| 冗余边因成环被拆 | 0 | 0 | 0 | 0 |

**读法**：冗余边在网络震荡期**反复建立与丢失**（本机落定 579 次 vs 末态仅 114 条活边）。
被拒率的主因是**环守卫**：冗余候选的上游多半是自己的祖先（祖先并集口径），
这些候选被主播以 `reject-cycle` 驳回（`src/main/p2p.js:4015-4017`）。
跨机轮的被拒占比显著更高（c7 66.0%），且超时率极低（1.1%）——
跨机路径短、往返快，要约大多得到明确回执而不是超时。
「末态冗余覆盖率约 72%–77%」是**快照口径**，不代表冗余边在整个观察期持续存在。

---

## 6. 零等待提升：证据与边界

### 6.1 断链注入实测（唯一有效的零等待证据）

`scripts/p2p-multi-parent-test.js`（本轮重跑：**72/72 断言全绿**）：

| 断言 | 位置 | 内容 |
|---|---|---|
| T11.5 提升发生 | `scripts/p2p-multi-parent-test.js:283` | 主干断链后 `parent = 冗余父 C` |
| T11.5 提升计数 = 1 | `:285` | `multiParentPromoted === 1` |
| T11.5 **零等待**：恢复延迟 < 20 ms | `:288-289` | `parentRecoveryMsMax < 20`（无网络往返） |
| T11.5 提升耗时 < 20 ms | `:290-291` | `multiParentPromotionMsMax < 20` |
| T11.5 hop 不变量重算 | `:286` | `hop === 3`（新主干 hop=2） |
| T11.7 **对照组**恢复延迟 ≥ 120 ms | `:308-309` | 多父关时重选上游需过要约稳定窗口 `PROPOSE_SETTLE_MS = 120` |

即：**开 P4 时恢复延迟 < 20 ms（本地提升），关 P4 时 ≥ 120 ms（要约往返）**。
这是「零等待提升」这个**设计主张**的唯一有效证据来源。

### 6.2 规模跑批只能作为**计数级**佐证

`mpPromoted` = **1 / 3**（G5 / G6），`mpPromotionMsMax` = **1 ms / 0 ms**；
跨机 c5 = **11 / 1 ms**，d1 = **5 / 1 ms**，d3 = **4 / 0 ms**。
这说明「提升确实发生且耗时为毫秒级」，但**规模跑批不能证明零等待**：
它没有注入断链，提升是网络震荡自然触发的，且**样本量很小**。

### 6.3 规模跑批**不能**支持的推论（明确写明以防误读）

- ❌ 「P4 让整体恢复更快」：`recoveryMsMax` 在 off 两组之间是 **30143 ms vs 21886 ms**
  （同为 off 开关、纯噪声），on 两组是 24108 / 31721 ms。
  这个指标被噪声完全支配，**P4 对它的效应无法分辨**。
- ❌ 「P4 提升成功率 X%」：无法从本轮数据计算（缺「本应提升却没提升」的对照分母）。

---

## 7. 跨机复现（c5–c8）与 orphan 归因

### 7.1 跨机拓扑（四进程同一房间、同一 bootstrap）

```
主播单独本机进程（--peers 1 --settle-ms 3000，端口 75000）
本机观众 15（端口 75100）/ winlap 8（76000）/ macmini 8（77000）
同房间、同 bootstrap 192.168.3.52:49737
同运行时开关：--gate-mode relaxed --hop-mode relaxed --proposal-mode on --proposal-root on
              --ancestor-guard on --ancestor-exact on --replace-mode on --capacity-signal on
仅 --multi-parent 不同
四进程必须 Start-Job 并发启动（串行启动会让拓扑建立顺序与观察期错开）
时间线：11:07:53 → 11:11:49
```

### 7.2 跨机四轮结果总表（顺序 **on → off → on → off**）

| 指标 | c5 **on** | c6 **off** | c7 **on** | c8 **off** |
|---|---|---|---|---|
| processes / audience / gotInit | 4 / 31 / 31 | 4 / 31 / 31 | 4 / 31 / 31 | 4 / 31 / 31 |
| **orphans / roots** | **13 / 13** | **0 / 0** | **0 / 0** | **0 / 0** |
| zeroConn | **3** | 0 | 0 | 0 |
| parentEdges / viewerEdges / directPubEdges | **18 / 10 / 8** | 31 / 23 / 8 | 31 / 23 / 8 | 31 / 23 / 8 |
| depthHist | **0:14,1:11,2:7** | 0:1,1:8,2:23 | 0:1,1:8,2:23 | 0:1,1:8,2:23 |
| forestCycles / mutualPairs / cycle_runtimeDetected | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 |
| eldP99Max / eldMaxMax (ms) | 63.8 / 132.4 | 68.6 / 145.6 | 76.6 / 177.5 | 80.7 / 145.5 |
| attachTotal / rejectTotal / evictedTotal | 2945 / 3518 / 219 | 3306 / 4444 / 291 | 3154 / 4087 / 277 | 2582 / 3352 / 269 |
| initP50Max / initMaxMax (ms) | **14634 / 16006** | 4887 / 6110 | 5146 / 6500 | 4935 / 5949 |
| **ancestorExactBlocked** | **353** | 0 | 0 | 0 |
| **冗余活边 secondaryEdges** | **7** | 0 | **23** | 0 |
| mpSent / mpAccepted / mpRejected / mpTimeout | 363 / 116 / 236 / 1 | 0/0/0/0 | 368 / 121 / 243 / 4 | 0/0/0/0 |
| mpCommitted / mpLost / mpBroken | 112 / 92 / 0 | 0/0/0 | 121 / 93 / 0 | 0/0/0 |
| mpPromoted / mpPromotionMsMax | **11 / 1 ms** | 0 / 0 | 0 / 0 | 0 / 0 |
| **mpDroppedByPrimary** | **2** | 0 | **5** | 0 |
| recoveryCount / recoveryMsMax / recoveryMsTotal | 13 / 123 / 215 | 0 / 0 / 0 | 1 / 190 / 190 | 1 / 587 / 587 |
| **secondaryNotApproved / secondaryAlsoPrimary** | **0 / 0** | 0 / 0 | 0 / 0 | 0 / 0 |
| **三条不变量** | 全 true | 全 true | 全 true | 全 true |

**跨机与本机的关键差异（不可直接类比）**：

- 跨机规模只有 31 peer（1 主播 + 30 观众），本机是 149 peer；
- 跨机 `depthHist` 无 3 层观众（本机到 3 层），因为跨机链路更长、观察期更短；
- 跨机用 `192.168.3.52:49737` 作 bootstrap，本机用 `127.0.0.1:49737`；
- 跨机主播 `--settle-ms 3000`（本机 200）。

### 7.3 c5 是**整体退化轮**（不是「P4 导致退化」）

c5 轮与 c6–c8 的差别是**全局性的**，不局限于多父开关：

| 观测 | c5 | c6 | c7 | c8 |
|---|---|---|---|---|
| 全部 31 peer 的 init 延迟 | **≈14.1–16.0 s** | 4.9–6.1 s | 5.1–6.5 s | 4.9–5.9 s |
| 分机 initP50（本机 / macmini / winlap） | **14501 / 14373 / 14634** | 4887 / 2166 / 3167 | 5146 / 2063 / 3145 | 4935 / 2341 / 3118 |
| 主播 `attachTotal` | **8** | 23 | 22 | 27 |
| 主播 `proposalReceivedTotal` | **441** | 79 | 441 | 71 |
| 主播 `proposalRootDecidedTotal` | **438** | 77 | 439 | 71 |
| 主播 `proposalRootApprovedTotal` | **202** | 77 | 196 | 71 |
| 主播 `proposalRootRejectedCycleTotal` | **236** | **0** | 243 | **0** |
| 主播 `proposalRootCandidatesTotal` | 156 | 76 | 150 | 71 |
| 主播 `pendingStateLostTotal` / `pendingSurvivalRate` | **0 / 1** | 14 / 0.3913 | 13 / 0.4091 | 18 / 0.3333 |
| 主播 `attachRejectedTotal` | 769 | 915 | 863 | 210 |
| 主播 `dhtQueries`（total / requests） | **3 / 63** | 62 / 1370 | 76 / 1728 | 79 / 1735 |
| 主播 `discoveredPeers` / `swarmConns` | **0 / 0** | 7 / 7 | 8 / 8 | 8 / 7 |
| 分机 attach | L2 1167 / W1 1040 / M1 730 | 1634 / 917 / 732 | 1591 / 988 / 553 | 1264 / 749 / 542 |
| winlap `proposalReceived` / `proposalSent` / `proposalRouteFailed` | 143 / 48 / **12** | 13 / 19 / 0 | 80 / 20 / 1 | 5 / 23 / 0 |
| macmini `proposalRouteFailed` | **6** | 0 | 0 | 0 |
| **人均 DHT 查询（全轮）** | **2033** | 2663 | 2663 | 2233 |

**判读（关键）**：c5 主播**几乎没做 DHT 查询**（requests 63 vs 1370/1728/1735），
**没发现任何 peer**（`discoveredPeers = 0`、`swarmConns = 0`），
`proposalRootRejectedCycleTotal = 236`（主播在成环守卫上大量驳回），
init 延迟整体抬高到 ~14–16 s。

同时**「DHT 查询过载」被排除**：c5 人均 DHT 查询 **2033** 反而是四轮里**最低**的
（c6/c7 均为 2663，c8 2233）。

> ⚠️ 因此**不能**把 c5 的退化归因于「P4 开了多父边」：
> c7 同样开着多父边，orphans = 0、init 延迟 5.1–6.5 s、冗余边 23 条，一切正常。
> c5 的退化是**全局性的**（连「关掉多父」的 c6/c8 都比 c5 快 3 倍），成因见 §7.5 —— **未判定**。

### 7.4 c5 的 13 个 orphan 逐个签名

全部落在 winlap（8 个）与 macmini（5 个），签名**同一类**：

| 分组 | 数量 | 签名 |
|---|---|---|
| **C-选举层**（已 bootstrap、有大量候选、有连接，但没落定父边） | **10** | `bootstrapRecv = 1`、`candidatesRecv = 141–219`、`candDials = 25–109`、`initLatencyMs = 14090–15351`、`parent = null`、`proposalCommitted = 1–6`、`proposalRouteFailed = 0–8` |
| **A2-有连接数为 0 但有候选** | **3** | winlap `5dfa49c9e8184cb1` / `1d3a7033e75d427f` / `c701b3fdd5d67295`：`conns = 0`，但 `candidatesRecv = 213–216`、`candDials = 102–109`、`candOk = 100–109` |

即：**全部 13 个都「拿到过 bootstrap、收到过大量候选、也拨过号」**，只是**没有落定父边**
（`parent = null`）。其中 `1d3a7033e75d427f` 的 `multiParentSecondaryDroppedByPrimary = 1`
—— 说明它自己就是 §2 竞态的**受害节点**之一。

> ⚠️ **不得与旧源码 c1/c4 的 orphan 混用**：旧源码 c1/c4 的 winlap orphan 是**另一类签名**
> （conns = 1–5、`bootstrapRecv = 1`、`initLatency = 809–7923 ms`、`parent = null`），
> 旧产物**没有**新链路计数（`candidatesRecv` / `candDials` / `initLatencyMs`），
> 属于 **S2 选举层**。最终源码 c5 的 orphan 是 **C 签名**（链路计数齐全）。
> 两者的链路计数口径不同，**不可直接比较**。

### 7.5 判别实验（d1–d4）：把「超时」这条线索单独拎出来检验

**动机**：c5 的 orphan 全部 `initLatencyMs ≈ 14–15 s`，量级上非常接近
`PROPOSE_TIMEOUT_MS = 2000` 与 `PROPOSE_SETTLE_MS = 120` 构成的等待尺度，
于是做一个**单变量判别实验**：只把 `PROPOSE_TIMEOUT_MS` 从 2000 放宽到 **8000**（诊断版源码树
`diag/src/main/p2p.js`，三机一致哈希 `73024FF7…`，**已含** §2 的修复），其余全部不变。

| 指标 | d1 **on** | d2 **off** | d3 **on** | d4 **off** |
|---|---|---|---|---|
| **参与进程数** | **3（macmini 缺失）** | **3（macmini 缺失）** | **4** | **4** |
| audience / gotInit | 23 / 23 | 23 / 23 | 31 / 31 | 31 / 31 |
| **orphans / roots** | **1 / 1** | **2 / 2** | **0 / 0** | **0 / 0** |
| zeroConn | 0 | 0 | 0 | 0 |
| parentEdges / viewerEdges / directPubEdges | 22 / 14 / 8 | 21 / 13 / 8 | 31 / 22 / 9 | 31 / 23 / 8 |
| depthHist | 0:2,1:8,2:12,3:2 | 0:3,1:8,2:13 | 0:1,1:9,2:21,3:1 | 0:1,1:8,2:23 |
| ancestorExactBlocked | 0 | 0 | 60 | 0 |
| secondaryEdges | 13 | 0 | 23 | 0 |
| mpSent / Acc / Rej / To | 276 / 108 / 162 / 5 | 0/0/0/0 | 248 / 129 / 115 / 4 | 0/0/0/0 |
| mpCommitted / mpLost / mpPromoted | 107 / 83 / 5 | 0/0/0 | 129 / 100 / 4 | 0/0/0 |
| **mpDroppedByPrimary** | 6 | 0 | 2 | 0 |
| initP50Max / initMaxMax (ms) | 917 / 1012 | 1250 / 2449 | 1003 / 1626 | 5424 / 6530 |
| eldP99Max / eldMaxMax (ms) | 49.2 / 95.2 | 88.9 / 262.1 | 54.6 / 116.9 | 80.5 / 223.9 |
| attachTotal / rejectTotal | 2085 / 2230 | 2146 / 2271 | 3115 / 4121 | 2932 / 3832 |
| **三条不变量** | 全 true | 全 true | 全 true | 全 true |

> ⚠️ **d1 / d2 是「参与进程数 = 3」的不完整轮次**（macmini 缺失 8 个 peer，audience 只有 23）。
> 引用时必须显式标注，**不得**与 c5–c8 / d3 / d4 的 31 peer 口径混用或直接比较。

d1 / d2 的 orphan 同样落在 winlap，签名**与 c5 同类（C-选举层）**：

| 轮次 | orphan peerId | conns | initLatencyMs | candidatesRecv / candDials |
|---|---|---|---|---|
| d1 | `22534f4ee0a68ddc` | 5 | 544 | 196 / 47 |
| d2 | `43bb1986c8b876fd` | 4 | 624 | 215 / 58 |
| d2 | `3a8a6c0627e1768c` | 6 | 2449 | 216 / 68 |

**判别结论**：

- **「orphan 由 `PROPOSE_TIMEOUT_MS` 太短导致」—— 未获因果证据**。
  放宽到 8000 ms 后，d1（on，23 peer）仍有 1 个 orphan、d2（off，23 peer）仍有 2 个 orphan；
  而 d3 / d4（**31 peer 完整网络**，同一份诊断版源码）orphans = **0 / 0**。
  即：**同一份代码下，规模/拓扑完整的轮次没有 orphan，缺一机的轮次有 orphan**
  —— orphan 与「网络规模 / 拓扑状态」相关，与超时值**无**因果证据。
- **c5 的退化根因仍未判定**（见 §8.3）。

### 7.6 判别实验的已知偏差（必须写明）

1. d1 / d2 **缺 macmini**（参与进程数 = 3），本身就不是 c5 的对照复现；
2. 诊断版改动的是 `PROPOSE_TIMEOUT_MS`，但**同时**包含 §2 的修复代码，
   所以 d1–d4 **不能**用于回答「修复前 orphan 是否更多」；
3. d1 / d2 的 init 延迟量级（917–2449 ms）远低于 c5（14090–15351 ms），
   两轮处于**不同的网络状态**，可比性有限。

### 7.7 macmini 产物缺失的原因（已定位并修复）

诊断版首轮（d1 / d2）macmini 无产物，原因已定位：
macmini 侧诊断树 `~/Agents/hecate-app/diag/out/` **目录不存在** → `nohup … > out/$OUT.log`
**重定向失败** → 进程未真正写产物；且 `diag/node_modules` 符号链接缺失
（应指向 `/Users/roc/Agents/hecate-p2p/node_modules`）。
修复：新建 `diag/out/`；`ln -sfn … diag/node_modules`；重写 `macmini-run-diag.sh`（`sh -n` 通过）
→ 产物直接写到 `~/Agents/hecate-app/out/$OUT`（与主控取回路径一致）；已验证 `DIAG_LOAD_OK`。
d3 / d4 修复后 31 peer 全齐。

---

## 7.8 e1–e17：把「退化」「orphan」「引导节点状态」三件事拆开

### 7.8.1 实验设计

e 序列全部用**同一份源码**（`src/main/p2p.js` SHA256 `BB0D7023…596A0F0`，与仓库逐字节一致），
同一组运行时开关：

```
--replace-mode on --capacity-signal on --gate-mode relaxed --hop-mode relaxed
--ancestor-guard on --ancestor-exact on --proposal-mode on --proposal-root on
--multi-parent on
```

拓扑固定为「主播 1（本机） + 本机观众 15 + winlap 观众 8」，**macmini 缺席**，
共同停止时刻用 `--stop-at` + 主播 `--settle-ms 3000` 冻结（跨进程共同冻结）。
**除 e1 / e2 外，全部为 3 进程 / 23 audience**，与 c/d 轮的 4 进程 / 31 audience **不可混用**。

变量只有三个：**引导节点是否重启**、**是否缺机**、**上一轮与本轮之间隔多久 / 中间是否被探测过**。

### 7.8.2 结果总表

| 轮次 | 引导节点 | 房间（topic） | 进程/观众 | 快照A orphan | 晚快照 orphan | initP50Max | initMaxMax | 主播 DHT queries / requests | 主播 discovered / swarmConns |
|---|---|---|---|---|---|---|---|---|---|
| e1 | **重启** | xe1 | 4/31 | 0 | — | 1189 | 2447 | 4 / 4 | 4 / 4 |
| e2 | 不重启 | xe2 | 4/31 | 0 | — | **4804** | 6439 | 54 / 1166 | 7 / 7 |
| e3 | 不重启 | xe3 | 3/23 | **3** | — | **13653** | 13776 | 6 / 115 | **1 / 0** |
| e4 | **重启** | xe4 | 3/23 | 0 | — | **511** | 621 | 4 / 4 | 4 / 4 |
| e5 | 不重启 | xe5 | 3/23 | **1** | — | **4638** | 6667 | 14 / 275 | 5 / 2 |
| e6 | 不重启 | xe6 | 3/23 | 0 | — | **4303** | 6897 | 12 / 253 | 8 / 6 |
| e7 | 不重启 | xee7 | 3/23 | 0 | 0 | 750 | 858 | 4 / 4 | 6 / 6 |
| e8 | 不重启 | xe8 | 3/23 | 0 | 0 | 632 | 1517 | 4 / 4 | 6 / 6 |
| e9 | 不重启 | xe9 | 3/23 | 0 | 0 | 1034 | 1454 | 4 / 4 | 3 / 3 |
| e10 | 不重启 | d920 | 3/23 | 0 | 1 | 702 | 787 | 4 / 4 | 4 / 4 |
| e11 | 不重启 | xe11 | 3/23 | 0 | 0 | 587 | 2070 | 4 / 4 | 5 / 5 |
| e12 | 不重启 | f1123 | 3/23 | 0 | 0 | 555 | 587 | 4 / 4 | 6 / 6 |
| e13 | **重启** | f1123 | 3/23 | 0 | 0 | 798 | 1063 | 4 / 4 | 5 / 5 |
| e14 | 不重启 | xe14 | 3/23 | 0 | 2 | **3647** | 6503 | 16 / 241 | 5 / **0** |
| e15 | 不重启 | xe15 | 3/23 | 0 | 1 | 613 | 1443 | 6 / 18 | 4 / 3 |
| **e16** | 不重启 | **r160**（命中化石） | 3/23 | 0 | 0 | **4026** | 6055 | 10 / **209** | 5 / 3 |
| **e17** | **重启** | **r160**（同一 topic） | 3/23 | 0 | 1 | **499** | 566 | 4 / 4 | 2 / 2 |

**三条不变量（`invAttachAll` / `invInitReqAll` / `invNoCycleAll`）在 e1–e17 全部轮次为 true。**

### 7.8.3 「退化」与「orphan」是**两个不同的现象**

以 init 延迟 **3 s** 为界划分（3 s 上下有明显断层：未退化轮 362–1189 ms，退化轮 3647–13653 ms）：

- **未退化轮 11 个**（e1 / e4 / e7–e13 / e15 / e17）：init 362–1189 ms，**orphan 全部为 0**。
- **退化轮 6 个**（e2 / e3 / e5 / e6 / e14 / e16）：init 3647–13653 ms，
  orphan 数分别为 **0 / 3 / 1 / 0 / 0 / 0**。

→ **orphan 只出现在退化轮里（6 个里有 2 个），但退化并不必然产生 orphan（6 个里有 4 个是 0）；
未退化轮 11 个全部为 0。**
orphan 相对退化是**低概率**事件，且**退化是 orphan 的必要但不充分条件**（本样本内）。

### 7.8.4 判别维度：**主播侧的 DHT 查询量**

R2 证伪过「c5 的退化是 DHT 查询过载」（依据是 c5 人均 DHT 查询最低）。
R3 发现**真正的判别维度不是查询「条数」，而是查询「打到了谁」**：

| 轮次 | 主播 DHT queries / requests | 主播 discoveredPeers / swarmConns | initP50Max |
|---|---|---|---|
| e17（最快） | **4 / 4** | 2 / 2 | 499 |
| e15 | 6 / 18 | 4 / 3 | 613 |
| e16（退化） | 10 / **209** | 5 / 3 | **4026** |
| e14（退化） | 16 / **241** | 5 / **0** | **3647** |
| e3（最慢） | 6 / 115 | **1 / 0** | **13653** |
| c5（R2 的最慢轮） | 3 / 63 | **0 / 0** | **14634** |

→ **未退化轮的主播 DHT `requests` 恒为 4–18；退化轮为 115–241。**
同时退化轮的主播 `swarmConns` 掉到 0–3（e14 = 0、e3 = 0、c5 = 0）——
主播自己**连不上任何 peer**。

### 7.8.5 引导节点重启 vs 不重启（这一项本身**不是**充分条件）

- e1（重启）1189 ms → e2（不重启）4804 ms；e4（重启）511 ms → e5（不重启）4638 ms：**两组 A/B 都指向"重启更好"**。
- 但 e6（不重启）4303 ms → e7（不重启）**750 ms**；e10 → e11（不重启）702 → 587 ms；
  e12 → e13（**重启**）555 → 798 ms（**重启反而慢**）。
- → 「重启 DHT 就好」**不是充分条件**，真正相关的是**上一轮的死 peer 是否还留在路由表里**（§7.9）。
- 上述"反例"并非反例：e6→e7 之前我做过**带 ping 的 DHT 探测**，探测本身把引导节点的死节点清掉了（§7.9.5）。

---

## 7.9 机制：引导节点路由表里的「死节点化石」

### 7.9.1 现象：同一个引导节点，不同 topic 的查找时延相差 **468 倍**

用**同一个 DHT 客户端**、在**同一分钟内**、对**同一个引导节点**做 topic 查找：

| 引导节点 | 状态 | 查找时延 | 回包里的「更近节点」 | 其中探活失败 |
|---|---|---|---|---|
| `192.168.3.52:49737` | 跑过若干轮、累积状态 | **6087 ms** | 7 个 | **7 / 7 全死** |
| `192.168.3.52:49738` | 刚起的**新鲜**节点 | **13 ms** | 0 个 | — |

再按 topic 扫描（同一累积节点，24 个候选 topic）：

| 时刻 | topic 命中情况 | 查找时延 | 回包更近节点 | 其中已死 |
|---|---|---|---|---|
| e8 结束后 | 1 / 16 个 topic 命中 | **7086 ms** | **20** | **20 / 20** |
| e8 结束后 | 15 / 16 个 topic 未命中 | 11–13 ms | 0 | — |
| e9 结束后 | 24 / 24 命中 | 10107–11112 ms | 4 | 4 / 4 |
| e11 结束后 | 24 / 24 命中 | 49317–53098 ms | 20 | — |
| e14 结束后（非侵入扫描） | 24 / 24 命中 | **0–1 ms** | 20 | — |

→ **同一个节点、同一个时刻，查找时延可以是 13 ms，也可以是 53 s**，取决于该 topic 命中了哪几行。

### 7.9.2 机制（代码级）

1. **路由表按「与引导节点自身 id 的首个不同 bit」分行**：
   `node_modules/kademlia-routing-table/index.js:16-28`（`add` → `_diff` → 行），
   `node_modules/kademlia-routing-table/index.js:61-86`（`closest(id, k)` → 只取**目标路径上的行**）。
2. **每行最多 20 个节点，满了就拒绝新节点**：
   `node_modules/kademlia-routing-table/index.js:162-169`（`Row.add` → `emit('full')` 并 `return false`）。
   → 引导节点最早见过的那批 peer 会**长期占住自己那一行**，后来的 peer 进不去。
3. **死节点回收很慢**：`_pingSome()` 每 8 个 tick 才跑一次、每次只 ping 3–5 个最老节点
   （`node_modules/dht-rpc/index.js:767-787`；`TICK_INTERVAL = 5000 ms`，`node_modules/dht-rpc/index.js:18`），
   ping 失败才 `_removeNode`（`node_modules/dht-rpc/index.js:789-800` → `:595-602`）。
   → **一轮 23 个 peer 死亡后，它们会在路由表里滞留约 3–5 分钟**。
4. **客户端一旦去问这些死节点，就会付出超时代价**：
   请求超时（`node_modules/dht-rpc/lib/io.js:490-492`，自适应超时，缺省 1000 ms）
   → `node_modules/dht-rpc/lib/query.js:355-357` 记 `REQUEST_TIMEOUT` 并回发 DOWN_HINT。
   而主播取 peer 走的正是 `findPeer` → `pickBest(q.closestReplies)`
   （`node_modules/hyperdht/lib/announcer.js:166`、`:184`、`:314-317`；
   `node_modules/hyperdht/index.js:196-200`），`closestReplies` 来自 `node_modules/dht-rpc/lib/query.js:85`。

### 7.9.3 为什么退化是**随机**出现的

一个 topic 是否命中"有死节点的那几行"，取决于它自己的 id 与引导节点 id 的比特关系 —— **与 topic 名字无关，纯随机**。
这正好解释了 §7.8 的观测：退化轮与 topic 绑定，同一个 topic 在不同状态下表现不同。

### 7.9.4 受控对照（e15 → e16 → e17）：因果证据

| 步骤 | 动作 | 引导节点路由表 | 结果 |
|---|---|---|---|
| e15 | 常规轮（与 e14 之间隔了约 9 min，e14 的死节点已被回收） | 空 | initP50Max **613 ms** |
| 行扫描 | **非侵入式**扫描 24 个 topic（只读引导节点回包，**不去问那些更近节点**） | 24 / 24 个 topic 都能看到 **20 个**已死节点（e15 刚结束，e15 自己的 peer 与前几轮遗留的化石都已在表里） | 每 topic 仅 **0–1 ms**（非侵入，不产生超时） |
| **e16** | 用被选中的 topic `r160` 跑轮（紧接行扫描，**表未清理**） | **有 20 个上一轮的死节点** | initP50Max **4026 ms**（主播 DHT requests 209） |
| **e17** | **只重启引导节点**（清空路由表），**同一 topic `r160`**、同一份源码、同一拓扑 | 空 | initP50Max **499 ms**（主播 DHT requests 4） |

> **e16 vs e17 是本轮唯一一组「单变量」对照**：
> 源码、topic、房间名、拓扑、开关、时钟、机器全都相同，**唯一差别是引导节点路由表里有没有上一轮的死节点**
> → init 延迟 **4026 ms vs 499 ms（8.1 倍）**。
> 这把 §7.9.2 的机制从「相关性」推进到 **因果**。

### 7.9.5 一个必须写明的**方法论陷阱**：探测会把自己测的东西修好

普通 `dht.lookup()` 会**继续询问**回包里的更近节点；当那些节点已死时，客户端超时后回发 DOWN_HINT
（`node_modules/dht-rpc/lib/query.js:355-357` → `:371-380`），
引导节点收到后立即 ping 并**删除**该节点（`node_modules/dht-rpc/index.js:715-728` → `:789-800` → `:595-602`）。
→ **一次带 ping 的探测，就足以把引导节点表里的死节点清干净**。

这解释了本轮所有"看起来矛盾"的观测：
e6→e7、e8→e9、e9→e10、e10→e11 之间**都插了带 ping 的探测** → 表被清空 → 下一轮"不重启也很快"；
e13→e14 之间**没有探测** → 死节点还在 → e14 退化（3647 ms）。

因此本轮专门写了一个**非侵入式行扫描器**
（`%TEMP%\kfprobe\dht-rowscan.js`：patch `Query.prototype._addPending`，让"被引荐的更近节点"不再进入待查队列）：
**只与引导节点交互一次（0–1 ms），不产生超时、不发 DOWN_HINT、不修改被测对象的路由表**。
§7.9.4 的对照就是用它做的。

### 7.9.6 一个顺带查出的**工程问题**：跑批端口段被 16 位截断

`--port-base 75100` 之类**大于 65535** 的端口传给 DHT 后，
`node_modules/dht-rpc/lib/io.js:73` 把它当**范围**处理、`:250-263` 逐个 bind 全部失败，
最后回退到 `bind(0)`（`:265-272`）拿**临时端口**。
Windows 上临时端口连续分配，于是实际监听端口是 **75100 − 65536 = 9564**（本机 15 个：9564–9578）
与 **76000 − 65536 = 10464**（winlap 8 个：10464–10471）。
→ **跑批脚本报告里的 `portRange` 与真实监听端口不一致**，跨机排障时极易误判。
（本轮已据此修正了探针里"死节点端口区间"的判据。）

---

## 7.10 晚快照插桩与 orphan 的层内归因

### 7.10.1 插桩方式（**不动生产代码**）

- 诊断树 `%TEMP%\kfprobe\diag2\`：`src/main/p2p.js` 与 `src/main/webm.js` 从仓库**逐字节复制**
  （SHA256 分别为 `BB0D7023…596A0F0` / `55D970F8…E8A49`），**只改** `scripts/p2p-mesh-scale-test.js`：
  新增 `--late-ms <ms>`，在观察期结束 + settle 之后再拍一张**只读**快照
  （`parent / secondaryParent / hop / conns / children / initLatencyMs / proposalPending{id,version,ageMs} /
  proposalBackoffRemainMs / parentRecoveryCount(+MsMax/MsTotal) / proposal* 计数器 / ancestorGuardBlocked`）。
- winlap 上先备份原 `p2p-mesh-scale-test.js` → `p2p-mesh-scale-test.orig.js`（哈希 `453BDCD1…658398`），
  再 scp 补丁版（`1D2D182A…CDB79`）；**三机 `src/main/p2p.js` 哈希每轮开跑前强制核对**（不一致即中止）。

### 7.10.2 orphan 的层内签名：**「曾有父边 → 丢边 → 未重选上」**

逐 orphan 打印**选举层计数器**（`v8-orphan-detail.js`）：

| 轮次 | orphan | `proposalSent` | `proposalCommitted` | `proposalRejected` | `proposalTimeout` | `proposalRouteFailed` | `candidatesRecv` | `initLatencyMs` |
|---|---|---|---|---|---|---|---|---|
| e3 | 3 个（winlap） | 6 / 5 / 6 | **3 / 3 / 5** | 2 / 2 / 2 | 0 / 0 / 0 | 0 / 2 / 0 | 186 / 175 / 193 | 13653 / 13776 / 12798 |
| e5 | 1 个（winlap） | 4 | **3** | 2 | 0 | 2 | 232 | 3216 |

→ **所有 orphan 的 `proposalCommitted ≥ 1`**（c5 的 13 个、e3 的 3 个、e5 的 1 个全部如此）。
父边只在收到 `PROPOSE_ACCEPT` 时才落定（`src/main/p2p.js:4114-4116` → `_commitParent` `:4347`，计数 `:4368`），
所以 `proposalCommitted ≥ 1` 就意味着**这些 peer 曾经有过父边**。
→ orphan 状态是「**丢边后未重新选上**」，**不是「从未入网」**。

同时 orphan 轮里 `ancestorGuardBlocked = 0`、`parentCycleDetected = 0`
→ **排除**"祖先守卫破边"与"成环拆边"这两条丢边路径。

### 7.10.3 晚快照的判读：晚出现的"孤儿"是**收尾瞬时态**，不是卡死的真孤儿

e7–e17 的晚快照里出现过 1–2 个"A 有父边 → 晚无父边"的 peer（e10 / e14 ×2 / e15 / e17）。逐个看内部状态：

| 轮次 | `hop` | `proposalPending` | `proposalBackoffRemainMs` | `parentRecoveryCount` | `ancestorGuardBlocked` | `proposalCommitted` |
|---|---|---|---|---|---|---|
| e10 | **65535** | 有（version 13，age 60 ms） | 0 | 2 | 0 | 4 |
| e14 #1 | **65535** | 有（version 10，age 51 ms） | 0 | 0 | 0 | 3 |
| e14 #2 | **65535** | 有（version 13，age 54 ms） | 0 | 0 | **15** | 2 |
| e15 | **65535** | 无 | **29** | 1 | 0 | 5 |
| e17 | **65535** | 无 | **56** | 0 | 0 | 3 |

- `hop = 65535` = `HOP_UNKNOWN`（定义 `src/main/p2p.js:958-959`；以 16 位写进 keepalive 载荷 `:1704`；
  丢边时清成该值 `:2474`），含义是"**还没进树 / 不知道自己在哪**"；
- 要么**正在飞一条新要约**（`proposalPending.ageMs` 只有 51–60 ms），要么**正处在要约退避窗口里**；
- 这正是丢边后的**正常重选中间态**（丢边时 `hop` 被清成 `HOP_UNKNOWN`：`src/main/p2p.js:2474`），
  **不是**"卡死选不上上游"。

→ **结论：e10/e14/e15/e17 的"晚孤儿"是收尾瞬时态（teardown 期间丢边 + 正在重选），不构成缺陷。**
真正要盯的是**快照 A 时刻就已经没有父边**的 peer（e3 的 3 个、e5 的 1 个）—— 它们在观察期内就已成立。

### 7.10.4 这一轮没能做到的

**e7–e17 在快照 A 时刻的 orphan 全部为 0**，所以晚快照**没有**观测到"真孤儿"的内部状态。
原因：退化轮（e14/e16）的 orphan 出现概率本来就低（e14/e16 = 0 个，e3 = 3 个、e5 = 1 个），
而要同时满足"退化 + 出现 orphan"需要更长、更密集的重复采样。

---

## 8. 结论分类：证明 / 证伪 / 未判定

### 8.1 已**证明**（有直接实测证据）

| 结论 | 证据 |
|---|---|
| 冗余父边可以稳定建立并覆盖约 **72%–77%** 的观众节点 | G5/G6：`secondaryEdges` 114 / 108（149 观众）；c7/d3：23 / 23（31 观众） |
| 冗余边落定**全部**经过主播批准流程 | 全部 12 轮：`secondaryNotApproved = 0` |
| 修复后「主干与冗余不指向同一对端」恒成立 | 全部 12 轮：`secondaryAlsoPrimary = 0`；跑批判定项 `scripts/p2p-mesh-scale-test.js:1168-1169` |
| `secondaryAlsoPrimary = 1` 的**机制**（`_commitParent()` 缺对称守卫） | 代码级可定位：`_commitSecondaryParent()` 有反向守卫（`src/main/p2p.js:4422-4426`）、`_commitParent()` 原本没有；机制注释 `src/main/p2p.js:4296-4317`；T11.16 复现 + T11.17 修复断言 |
| 该竞态在**真实规模**下确实发生 | 修复后丢弃计数：G5 = 14、G6 = 16、c5 = 2、c7 = 5、d1 = 6、d3 = 2 |
| 修复语义为「丢冗余、保主干」且不引入新缺陷 | T11.17（`scripts/p2p-multi-parent-test.js:520-535`）+ 五项回归全绿（§10）+ 三条不变量全 true |
| 冗余边**从未**出现「回应串台」 | 全部轮次 `multiParentSecondaryTargetMismatch = 0` |
| 冗余边**从未**需要因成环被自愈拆掉 | 全部轮次 `multiParentSecondaryBroken = 0` |
| 主干断链时本地提升是**零等待**（< 20 ms），对照组 ≥ 120 ms | T11.5（`scripts/p2p-multi-parent-test.js:288-291`）vs T11.7（`:308-309`） |
| `r4mpF1` 的「活边 ∉ 候选边」读数**本身**是采样错位假象 | §0 修订说明保留的狭义结论（边界效应形状 + 晚写文件的进程 + 只改口径不改代码的判别实验） |
| 12 轮全部三条不变量通过 | `invAttachAll` / `invInitReqAll` / `invNoCycleAll` 全 true |
| **【R3】引导节点路由表里的「死节点化石」会把新房间的查找拖慢 468 倍** | 同一节点、同一分钟内：累积节点 topic 查找 **6087 ms**（回包 7 个更近节点、**7/7 探活失败**）vs 新鲜节点 **13 ms**（0 个更近节点）；按 topic 扫描：命中时 7086–53098 ms，未命中时 11–13 ms（§7.9.1） |
| **【R3】退化由引导节点路由表状态决定（单变量对照）** | e16（表里有 20 个死节点）init 4026 ms vs **e17（只重启引导节点、同一 topic `r160`、同一份源码）499 ms**，8.1 倍（§7.9.4） |
| **【R3】退化轮与主播侧 DHT 查询量高度共变** | 未退化轮主播 DHT `requests` = 4–18（e1/e4/e7–e13/e15/e17）；退化轮 = 115–241（e3 = 115、e14 = 241、e16 = 209）；c5 = 63 且 `discoveredPeers = 0`（§7.8.4） |
| **【R3】死节点在路由表里的滞留时间约 3–5 分钟** | 回收速率：每 8 tick（`TICK_INTERVAL = 5000 ms`）ping 3–5 个最老节点（`node_modules/dht-rpc/index.js:767-787`）；实测 e14 结束后约 5 分钟再扫 → 表已空（§7.9.2） |
| **【R3】探测本身会把被测对象修好** | 客户端超时后回发 DOWN_HINT（`node_modules/dht-rpc/lib/query.js:355-357`）→ 引导节点 ping 失败即删节点（`node_modules/dht-rpc/index.js:715-728` → `:789-800` → `:595-602`）；e6→e7、e8→e9、e9→e10、e10→e11 之间均插过带 ping 的探测，故"不重启也变快"（§7.9.5） |
| **【R3】orphan 是「曾有父边 → 丢边 → 未重选上」，不是「从未入网」** | 全部 orphan（c5 的 13、e3 的 3、e5 的 1）`proposalCommitted ≥ 1`；父边只在收到 `PROPOSE_ACCEPT` 时落定（`src/main/p2p.js:4114-4116` → `_commitParent` `:4347`，计数 `:4368`）（§7.10.2） |
| **【R3】晚快照里出现的"晚孤儿"是收尾瞬时态，不是卡死的真孤儿** | e10/e14×2/e15/e17 的晚孤儿一律 `hop = 65535`（`HOP_UNKNOWN`）且要么有在飞要约（age 51–60 ms）、要么在退避窗口（29 / 56 ms）（§7.10.3） |
| **【R3】跨机时钟偏移不是 orphan/退化的候选原因** | `src/main/p2p.js` 无跨机时间戳比较；候选帧载荷不含时间戳（`src/main/p2p.js:1864-1887`）；唯一比较点 `node_modules/hyperdht/lib/persistent.js:144` 容忍 60 s 漂移（`:14`），实测偏移 −2.4…−2.9 s |

### 8.2 已**证伪**（有直接反证）

| 命题 | 反证 |
|---|---|
| 「**所有**异常都是跨进程采样错位的测量口径假象」（R1 的广义表述） | 跨机 c1 轮在**已修正口径**下仍实测到 `secondaryAlsoPrimary = 1`（§2.1）；采样错位解释不了结构性矛盾 |
| 「冗余边**从未**与主干撞车落定」（R1 的结论） | c1 轮 `secondaryAlsoPrimary = 1`；修复后竞态发生次数见 §8.1（14/16/2/5/6/2） |
| 「新口径下仍存在活边 ∉ 候选边」 | 全部 12 轮 `liveNotApproved = 0`、`secondaryNotApproved = 0` |
| 「ACCEPT 可能错投 / 串台」 | `multiParentSecondaryTargetMismatch = 0`；ACCEPT 全仓仅两处发送点（`src/main/p2p.js:4035` / `:4282`） |
| 「冗余边会把树变成多父环」 | `forestCycles = 0`、`mutualPairs = 0`、`invCandidateGraphCycles = 0`、`cycle_runtimeDetected = 0`（全部 12 轮） |
| 「c5 的退化是 P4（多父边）导致的」 | c7 同样开多父边却 orphans = 0、init 延迟 5.1–6.5 s、冗余边 23 条（§7.3） |
| 「orphan 是 `PROPOSE_TIMEOUT_MS` 太短导致的」 | d3 / d4（31 peer 完整网络，同一诊断版源码）orphans = 0；d1 / d2（23 peer，缺 macmini）放宽超时后 orphan 仍在（§7.5） |
| 「c5 的退化是 DHT 查询过载」 | c5 人均 DHT 查询 2033，**四轮最低**（c6/c7 = 2663，c8 = 2233）（§7.3）。**R3 补充**：退化也不是"查询太多"，而是"**查询打到了死节点**"（§7.9） |
| **【R3】「重启 DHT 就一定恢复」** | e12（不重启）555 ms → e13（**重启**）798 ms，重启反而慢；e6（不重启）4303 ms → e7（不重启）750 ms。真正相关的是"上一轮死 peer 是否还在路由表里"（§7.8.5） |
| **【R3】「退化是某个 topic 名字的固有属性」** | e16 用 topic `r160` 退化（4026 ms），e17 用**同一 topic** 在清空表后正常（499 ms）→ 退化是**状态**属性，不是 topic 属性（§7.9.4） |
| **【R3】「orphan 是收尾瞬时态」** | e3 的 3 个、e5 的 1 个 orphan 在**快照 A（观察期内、冻结时刻）就已存在**，且 `proposalCommitted ≥ 1` → 是丢边后未重选，不是收尾抖动（§7.10.2） |
| **【R3】「跨机时钟偏移是退化/orphan 的候选原因」** | 协议层无跨机时间戳比较落点；实测偏移 −2.4…−2.9 s，远小于观测到的 13–53 s 差异（§0.1） |

### 8.3 **未判定**（证据不足，明确不下结论）

| 命题 | 为什么未判定 |
|---|---|
| **orphan 的具体丢边触发路径**（连接关闭 `src/main/p2p.js:2466-2476` / 成环拆边 `:3171-3177` / 祖先守卫破边 `:3471-3483` / 互选兜底 `:4820-4829`） | 四条路径**共用同一组计数器**，没有路径级计数；orphan 轮里 `ancestorGuardBlocked = 0`、`parentCycleDetected = 0` 只排除了其中两条，剩下两条（连接关闭 / 互选兜底）**分不开** |
| **orphan 的"重选失败"具体卡在哪一步** | `_electParentInner`（`src/main/p2p.js:3467-3653`）的失败分支（候选 hop 未知跳过 `:3516`、root 模式对端不支持两阶段 `:3533`、退避未到 `:3606`、在飞要约占位 `:3596-3603`）**没有各自的计数器**；e7–e17 快照 A 的 orphan 全为 0，晚快照**没有**采到真孤儿 |
| **退化 → orphan 的传递概率** | 6 个退化轮里 2 个有 orphan（e3 = 3、e5 = 1），4 个为 0（e2/e6/e14/e16）；11 个未退化轮全部为 0。但 e3 的累积强度含 31-peer 轮次，与 e5/e14/e16 **不等强** → 不能声称严格同量复现 |
| **跨机完整口径（4 进程 / 31 audience）在退化状态下的行为** | e3–e17 全部缺 macmini；macmini 的产物缺失原因见 §7.7，R3 未修复即开跑 |
| **把引导节点换成"每轮重启"能否消除退化** | e17 证明"重启能消除"，但**没有**做"每轮重启"的长跑对照（成本高，且会掩盖 fossil 现象本身） |
| **DHT 回环根因的内部机制** | 实测：用 `--host 127.0.0.1` 启动引导 → 远端 peer 发现全失败（`gotInit 0/1`、`attachTotal 0`）；改用 LAN IP 恢复。但「DHT 节点自身通告地址」vs「peer announce 记录存回环地址」这两个可能机制**未做判别** |
| **DHT 回环根因的内部机制** | 实测：用 `--host 127.0.0.1` 启动引导 → 远端 peer 发现全失败（`gotInit 0/1`、`attachTotal 0`）；改用 LAN IP 恢复。但「DHT 节点自身通告地址」vs「peer announce 记录存回环地址」这两个可能机制**未做判别** |
| P4 是否降低**端到端恢复时间** | `recoveryMsMax` 被噪声支配（off 两组 30143 vs 21886 ms），缺对照分母 |
| 冗余边是否提高**整体吞吐 / 转发时延** | P4-a 的冗余边**不参与转发**（见 §9），只可能通过「少一次重选」间接影响；本机 `eldP99Max` on/off 差异（78.4/79.4 vs 78.2/79.2）完全落在噪声内 |
| 冗余边的**长期**存续率 | 本机落定 579 次 vs 末态 114 条活边，震荡期重建频繁；观察期仅 90 s |
| **`ancestorExactBlocked` 上升是否严格由冗余边并集导致** | 未做「只改祖先口径、不加冗余边」的消融实验 |

### 8.4 噪声与顺序偏倚声明

- 本机同一开关的两组之间，`initP50Max` 差到 8485 → 3809 → 7177 → 18381 ms，
  `recoveryMsMax` 差到 30143 → 21886 ms。**这两个指标只做方向性观察，不做结论。**
- 跨机同一开关的两组之间，`initP50Max` 差到 4887 → 5146 ms（off 组 4935 ms），
  但 c5 的 14634 ms **不能**用噪声解释（它同时伴随 13 orphan 与主播零发现）。
- 本机顺序 off→on→on→off，跨机顺序 on→off→on→off —— **两组顺序不同**，跨机不能直接沿用本机的顺序偏倚抵消论证。
- n = 2，**所有百分比只读作量级**。
- **【R3】e 序列的 n = 17，但**每一轮的房间名（= topic）都不同**，
  因此"退化与否"在轮次之间是**随机抽样**（命中死节点行与否取决于 topic id 与引导节点 id 的比特关系）。
  → §7.9.4 的因果结论**不依赖**这 17 轮的分布，只依赖 **e16 vs e17 这一组单变量对照**；
  17 轮的分布只用于说明"退化是随机出现"这一现象本身。
- **【R3】e16 与 e17 之间隔了 e16 的整轮时间（约 2.5 min）**，在这段时间里引导节点表未被清理
  （e17 是显式重启）；e17 的重启动作本身是本轮唯一变量，已在 §7.9.4 写明。

---

## 9. 边界声明（这一节不能删）

1. **P4-a ≠ P4-b。** 本轮实现的是「primary 转发 + standby 备份」：
   **冗余边不参与转发**，只是备用上游。**活跃双父并行转发（两条父边同时收流/发流）本轮未做**，
   相应地：冗余边不改变 hop 语义、不改 `STATE` 的 `parentId`、不承载任何数据面流量。
2. **hop 语义「`child.hop = parent.hop + 1`」只对主干边成立。**
   冗余边的两端的 hop 关系由各自的主干链决定；冗余边被提升为主干的那一刻起，
   下游 hop 才按新主干重新计算（T11.5 断言 `scripts/p2p-multi-parent-test.js:286`）。
3. **零等待提升只在断链注入（T11.5 / T11.7）里主张**；规模跑批只报**计数**
   （本机 `mpPromoted = 1 / 3`，跨机 c5 = 11、c7 = 0）。
4. **`ancestorExactBlocked` 上升是设计代价**（祖先并集变大 → 可选候选变少），不是缺陷。
5. **库默认值仍为 off**（`src/main/p2p.js:817`），产品侧行为未改变。
6. **`PROPOSE_RESULT` 载荷仍不含 targetId**（14 B）。当前不构成问题（`targetMismatch` 实测 0），
   但**若将来允许非 root 模式本地批准、或让不同 peer 复用版本号**，应先加 targetId 校验
   与 `_commitParent` 的 conn-vs-id 一致性校验（`_commitParent` 在 `src/main/p2p.js:4347`，
   目前**没有**这项校验），并把回程路由 key 唯一化
   （`_proposalRoutes.set` 目前无条件覆盖，`src/main/p2p.js:3949`）。
   —— 这些是**已知未做**的加固项，不是本轮已证的缺陷。
7. **本机 DHT 引导节点绑定地址与旧轮次不同**：旧本地轮次（G0–G3）绑的是回环，
   本轮 G4–G7 的引导节点绑 **LAN IP `192.168.3.52`**（进程 13328，10:14:01 启动）。
   → **新旧本地轮次不是完全同环境**，二者数字不可直接比较。
8. **本机与跨机的引导绑定方式不同**：本机 G4–G7 用 `127.0.0.1:49737`，
   跨机 c5–c8 / d1–d4 用 `192.168.3.52:49737`。
9. **引导节点从未重启**：12 轮共用同一**累积中的内存表**（`node_modules/dht-rpc/index.js:38`，
   DHT 表仅在内存、无磁盘持久化；`HyperDHT.bootstrapper(port, host)` 在 `:114-130`，
   `host` 必须是具体 IPv4 `:118`）。累积效应未量化（§8.3）。
10. **d1 / d2 是「参与进程数 = 3」的不完整轮次**（macmini 缺失），audience = 23，
    与 31 peer 口径**不可混用**。
11. **旧源码 c1/c4 的 winlap orphan（S2 签名）与最终源码 c5 的 orphan（C 签名）是两类不同现象**，
    旧产物缺新链路计数，**不可直接比较**（§7.4）。
12. **诊断版源码树仅用于 orphan 判别实验**（`PROPOSE_TIMEOUT_MS` 2000→8000），
    **不参与任何 A/B 结论**；A/B 一律用同一份最终源码（`p2p.js` `BB0D7023…`）。
13. **跨机时钟偏移**（远端 − 本机）：winlap 约 −2404 … −2471 ms；macmini 约 −2846 … −2936 ms。
    本报告未做时钟对齐校正，跨机时间戳类指标应带此偏差读。
    （R3 补充：R3 之后重新实测为 winlap −2559…−2637 ms；偏移量级不变，**方向与结论不受影响**。）
14. **【R3】e3–e17 全部是「参与进程数 = 3」的不完整轮次**（macmini 缺席），audience = 23，
    与 c/d 轮的 31 peer 口径**不可混用**；e1 / e2 才是 4 进程 / 31 audience。
15. **【R3】晚快照采集于观察期结束之后**（`stop-at` + `settle` + `lateMs`），此时主播已停止发布、
    peer 正在收尾；因此晚快照里的"新孤儿"**必然混入收尾瞬时态**（§7.10.3）。
    晚快照只用于回答"丢边后是否在重选中"，**不能**用来统计缺陷率。
16. **【R3】任何带 ping 的 DHT 探测都会改变被测引导节点的路由表**（§7.9.5）；
    因此**探针读数不可与紧邻的跑批轮次直接对比**，跑批与探测之间必须留出回收窗口或改用非侵入式扫描。
17. **【R3】跑批端口段被 16 位截断**：`--port-base` > 65535 时 DHT 会回退到临时端口
    （`node_modules/dht-rpc/lib/io.js:73`、`:250-272`），真实监听端口 = `portBase − 65536`；
    脚本 `portRange` 字段**与真实端口不一致**（§7.9.6）。
18. **【R3】e3 / e5 与 e14 / e16 的累积强度不等**：e3 之前跑过 31-peer 的 e1 / e2，
    e5 之前只有 e4，e14 之前已有 11 轮 —— **不得声称"严格同量复现"**。
19. **【R3】诊断树 `%TEMP%\kfprobe\diag2\` 不在仓库里**：`src/main/p2p.js` 与仓库逐字节一致，
    只有测试台 `scripts/p2p-mesh-scale-test.js` 被加了 `--late-ms`；winlap 上跑的是同一份补丁版
    （`1D2D182A…CDB79`），原版已备份为 `p2p-mesh-scale-test.orig.js`（`453BDCD1…658398`）；
    **R3 跑完后已把 winlap 的 `p2p-mesh-scale-test.js` 还原为原版**（哈希复核 `453BCDCD1…658398`），
    winlap 的 `src/main/p2p.js` 始终为 `BB0D7023…596A0F0`。

---

## 10. 回归自测（本轮重跑，全部通过）

| 测试 | 结果 |
|---|---|
| `node --check src/main/p2p.js` | OK |
| `node --check scripts/p2p-mesh-scale-test.js` | OK |
| `node --check scripts/p2p-multi-parent-test.js` | OK |
| `node scripts/p2p-hop-cycle-test.js` | **123/123** |
| `node scripts/p2p-relay-bootstrap-test.js` | **24/24** |
| `node scripts/p2p-candidate-frame-test.js` | **18/18** |
| `node scripts/p2p-proposal-residual-test.js 40 60 local` | exit 0（40/40 残余窗口均自愈收敛） |
| `node scripts/p2p-multi-parent-test.js` | **72/72**（修复前为 67 通过 / 5 失败 / EXIT=1） |

---

## 11. 本轮代码改动与提交状态

**生产代码 `src/main/p2p.js`（本轮改动，提交于 `fc14084`）**：

| 改动 | 位置 |
|---|---|
| 新增统计 `multiParentSecondaryDroppedByPrimary` | `src/main/p2p.js:1322` |
| 新增 `_dropSecondaryIfSamePeer(conn, id)` | `src/main/p2p.js:4323`（计数 `:4335`，trace `:4336`） |
| `_commitParent()` 调用对称守卫 | `src/main/p2p.js:4353`（广播 `:4367`） |
| `_electParentInner()` 直接成边路径调用对称守卫 | `src/main/p2p.js:3623`（广播 `:3631`） |
| 机制说明注释 | `src/main/p2p.js:4296-4317` |

**跑批脚本 `scripts/p2p-mesh-scale-test.js`（本轮改动）**：

- `--multi-parent on|off`（`:250-254`，取值 `:254`）；
- **新增 `--stop-at <epochMs>`**（`:255-267`，取值 `:267`；使用点 `:542`、打印 `:548`）；
- **新增 `--settle-ms <ms>`**（`:268-275`，取值 `:275`；等待 `:578-580`）；
- `summary` 新增 `multiParentSecondaryDroppedByPrimaryTotal`（`:983-984`）、
  `secondaryAlsoPrimaryPeers`（`:960`）、`mpTrace`（`:990`）、`rootTrace`（`:992`）；
- `checks` 新增「主干与冗余不指向同一对端」判定项（`:1168-1169`）；
- `perPeer` 新增 `secondaryDroppedByPrimary`（`:1221`）。

**`scripts/p2p-multi-parent-test.js`**：新增 T11.16（`:467-515`）与 T11.17（`:520-535`）
两条断言组；全文件共 **72 条断言**。

**提交范围**：`src/main/p2p.js`、`scripts/p2p-multi-parent-test.js`、`scripts/p2p-mesh-scale-test.js`。
**不包含** `src/main/webm.js`（并行会话在改，不卷入；提交后 `git status --porcelain` 仍为未暂存的 ` M src/main/webm.js`）。

**提交历史**（`git log origin/main..HEAD`，三个提交**均未 push**）：

| commit | 说明 |
|---|---|
| `41f8ba9` | 父边两阶段提交 + 主播协同提交（P1b/P1c-v2） |
| `46a0342` | 多父边冗余热备上游（P4-a）+ 跑批跨进程快照口径修正 |
| **`fc14084`** | **多父边对称守卫 —— 主干落定同对端时丢冗余保主干**（3 files changed, 194 insertions(+), 4 deletions(-)） |

本报告文件本身放在仓库外（`%TEMP%\kfprobe\`），与前几轮报告一致，**不入仓库**；
R1 旧版已归档为 `final-report-round4-p4-r1-archived.md`，供 §0 的推翻记录溯源；
R2 版保留为 `final-report-round4-p4.md`，本文件为 **R3**。

**【R3】提交状态：无新增提交。** R3 的全部工作都是**诊断与实验**，没有改动生产代码：
- `src/main/p2p.js` 与仓库**逐字节一致**（`BB0D7023…596A0F0`），R3 的 e1–e17 全部跑在这一份源码上；
- 唯一的实验性改动是**测试台** `scripts/p2p-mesh-scale-test.js` 的 `--late-ms` 晚快照，
  它跑在**仓库外**的诊断树 `%TEMP%\kfprobe\diag2\` 里，**没有**进仓库；
- `git status --porcelain` 仍只有并行会话的 ` M src/main/webm.js`，**未暂存、未卷入**；
- 三个提交（`41f8ba9` / `46a0342` / `fc14084`）**仍未 push**。

---

## 12. 下一步建议（按优先级）

### 12.1 立即可做的**工程修复**（针对已证明的机制）

1. **【最高】引导节点的"死节点"要能被快速剔除** —— 已证明这是退化的**唯一**诱因（e16 vs e17，8.1 倍）。
   可选做法（按侵入性从小到大）：
   (a) **跑批/自测流程**：每轮之间**重启**引导节点（本轮 e17 已验证有效，成本 ~4 s/轮）；
   (b) **应用侧**：给引导节点设更短的节点 TTL，或在 `dht.io` 层加"查找时跳过已知死节点"的过滤；
   (c) **上游侧**：给 `kademlia-routing-table` 的 `Row` 满时行为加"同桶内按新鲜度淘汰"，
      而不是**直接拒绝**新节点（`node_modules/kademlia-routing-table/index.js:162-169`）——
      现在的行为会让**最早的一批 peer 永久占位**。
2. **【高】别再把 `--port-base` 设成 > 65535**（§7.9.6）：否则真实端口 = `portBase − 65536`，
   与脚本报告的 `portRange` 不一致，跨机排障极易误判。建议改用 1024–65535 区段并在脚本里断言实际端口。
3. **【高】观测口径**：把"引导节点路由表里的死节点数"做成**跑批前置检查**项
   （用本轮的非侵入式行扫描器即可，0–1 ms、不扰动被测对象），
   让每一轮都带上"引导节点状态"这一列，避免再次把状态效应误读成代码缺陷。

### 12.2 还需要判别实验的（§8.3 未判定项）

4. **orphan 的丢边路径与重选失败点**：给四条丢边路径各加一个**路径级计数器**
   （连接关闭 / 成环拆边 / 祖先守卫破边 / 互选兜底），
   给 `_electParentInner` 的四个失败分支各加一个计数器
   （hop 未知跳过 `:3516`、root 不支持两阶段 `:3533`、退避未到 `:3606`、在飞要约占位 `:3596-3603`）。
   **这是把 orphan 从"定性到层"推进到"定位到行"的唯一办法**，且不改变任何协议行为。
5. **退化 → orphan 的传递概率**：需要**重复采样**而不是单轮。
   建议：用非侵入式扫描选定"命中化石"的 topic，**连续跑 5–10 轮退化轮**，
   每轮都带晚快照，直到快照 A 出现 orphan 为止；每轮的引导节点状态用扫描器记录在案。
6. **跨机完整口径（4 进程 / 31 audience）在退化状态下的行为**：先修好 macmini 的产物缺失（§7.7）再跑。
7. **每轮重启引导节点的长跑对照**：量化"运维规避"与"代码修复"的收益差。
8. **消融实验**：单独把祖先集合改成并集（不加冗余边），量出 `ancestorExactBlocked` 的真实来源。
9. **DHT 回环机制判别**：分别记录「DHT 节点自身通告地址」与「peer announce 记录里的地址」。
10. **可观测性改进**：`rootTrace` cap 3000 → 提高或按版本留档，消除「弱性质看起来破了」的观感。
11. **P4-b 评估**：若要继续 P4，先补「冗余边参与转发」的数据面语义与代价模型。
12. **P5（init 分片化）** 尚未开始。

---

## 13. R3 附录：本轮脚本与产物索引（全部在仓库外 `%TEMP%\kfprobe\`）

| 类别 | 文件 | 用途 |
|---|---|---|
| 跑批 | `run-cross-v3.ps1` | e 序列主脚本（`-Tag -MultiParent -SkipMac -LateMs -Room -RestartDht`；每轮强制核对三机 `p2p.js` 哈希，不一致即中止） |
| 跑批编排 | `run-degraded3.ps1` | 「跑一轮 → 非侵入行扫描 → 用命中 topic 再跑 → 重启对照」全链 |
| 诊断树 | `build-diag2.js` | 从仓库逐字节复制 `src/main/{p2p,webm}.js` + 打 `--late-ms` 补丁到 `diag2/` |
| 探针 | `dht-rowscan.js` | **非侵入式**行扫描：patch `Query.prototype._addPending`，只读引导节点回包（0–1 ms），不扰动被测对象 |
| 探针 | `dht-fastscan.js` / `dht-scan-topics.js` / `dht-probe-topic.js` | 带跟随的 topic 扫描（**会**清理引导节点表，见 §7.9.5），只用于取证不作对照 |
| 分析 | `v9-late.js` / `v16-late-all.js` | 晚快照分类（真孤儿 / 收尾瞬时态 / 已恢复） |
| 分析 | `v10-compare.js` / `v12-corr.js` / `v13-diff.js` / `v14-table.js` / `v15-pub.js` | 跨轮对比、per-peer 相关性、逐字段 diff、汇总表、主播侧读数 |
| 产物 | `x\e1 … x\e17` | 每轮的 `L1pub.json` / `L2aud.json` / `W1win.json` / `merged.json` / `late.json` |

**跨机纪律执行情况**：e1–e17 每轮**都**在开跑前核对三机 `src/main/p2p.js` 哈希 =
`BB0D7023CA6BE6F780D4B54B4240628DD7E912A759E4101F3EF16C428596A0F0`；
`--late-ms` 补丁版 `scripts/p2p-mesh-scale-test.js` 哈希 = `1D2D182ABBC74504D69E3A4AC2CDC2FB42E201C74624C3565A4ACE3177ACDB79`；
跑批**串行**执行；跑批期间**未改动** `src/main/p2p.js`。
