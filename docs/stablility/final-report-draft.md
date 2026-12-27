# P2P Mesh 规模实验：步骤 1–4 汇总报告

> 工作目录 `H:\code\hecate-app`，基线 HEAD `46aa6f4`。全部结论基于本机实测 + 代码 `file:line`。
> 未经要求未 commit / 未 push。本报告的改动文件：`src/main/p2p.js`（M）、`src/main/webm.js`（M，未参与本实验逻辑）、`scripts/p2p-mesh-scale-test.js`（新增）、`scripts/p2p-relay-bootstrap-test.js`（新增）、`scripts/p2p-candidate-frame-test.js`（新增）。

## 0. 口径与铁律

- **规模口径统一**：150 peer / 每批 15 个 / 批间隔 40 s / 跑完观察 90 s / 单批加入。批内错峰 150 ms。
- 素材固定为 `H:\code\hecate-app-evidence\pubdht-public-dht.webm`（4 415 058 B，539 片，每片 8192 B），发布间隔 250 ms，bootstrap `127.0.0.1:49737`（本地 DHT 引导节点）。
- **实验范围**：同机 N 实例组网（同一 IP / 同一 NAT），150 个独立 Node 实例共享事件循环，**不是跨 NAT 场景**。结论只对该口径成立。
- 旧口径（holes 未修正）报告**不可用**，不与本报告混用。
- 退出码 1 = 有判定项未通过，**不代表报告无效**；以 JSON 报告完整性 + 两条不变量为准。
- 百分比只读作**量级**；步骤 1 的同代码重复样本 A/B 给出噪声基线，只有量级差异才可判读。
- 机制表述纪律：不写「顶穿 hyperdht 10 s 握手超时」这类未经证实的机制；分母与指标口径必须标注。
- 对照组一律用**运行时开关**（`opts.replaceEnabled` / `opts.capacitySignal`，环境变量 `P2P_REPLACE=0` / `P2P_CAPACITY=0`）而不是换源码，保证对照组与实验组是同一份代码，杜绝「版本差异」这个混淆变量。
- **两条插桩不变量**（每轮跑批后必查，全部平衡才采信数据）：
  - `attachTotal == pendingStateOk + pendingStateLost + pendingNow`
  - `initReqRecv == Σ各分支应答`

---

## 1. 步骤 1：插桩与 churn 假说验证

### 1.1 做了什么

只在 `src/main/p2p.js` 里**加计数器，不改任何行为**：踢人次数与被踢者身份（hop / children 数 / 是否主播下游）、`peerTimeouts`、待定连接存活率、wantInit 应答三态。明细数组截断上限 1000 条（`evictEventsDropped` 供核对），另加不可截断直方图（`evictHopHist` / `evictKindHist` / `evictWithInit` / `evictWithMedia` / `evictLeaf` / `evictHasChildren` / `evictInPubTree`）。

### 1.2 实测（同代码重复样本 A/B，11:23:03–11:39:34）

| 指标 | A 组（ins1a150） | B 组（ins1b150） | Δ |
|---|---|---|---|
| 拿到 init / 观众 | 101 / 149 | 110 / 149 | 9 |
| 无 init | 48 | 39 | 9 |
| 孤儿（无上游） | 30 | 16 | 14 |
| conns=0 | 21 | 11 | 10 |
| 人均 conns | 4.10 | 4.42 | 0.32 |
| attachTotal | 20 436 | 22 285 | 1 849 |
| evicted | 10 482 | 11 218 | 736 |
| attachRejected | 1 214 | 1 406 | 192 |
| evict/attach | 0.513 | 0.503 | 0.010 |
| peerTimeouts | 0 | 0 | 0 |
| 待定连接存活率 | 0.6011 | 0.6322 | 0.031 |
| init 延迟 p50 / max (ms) | 14 335 / 170 182 | 14 467 / 180 978 | 132 / 10 796 |
| RSS (MB) | 2 974 | 3 384 | 410 |
| 洞 / 不符 / 重复 / 乱序 | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 | 0 |

两条不变量：两组 `invariantAttach.balanced = true`、`invariantInitReq.balanced = true`。

**这组 A/B 同时就是后续所有比较的噪声基线**：gotInit Δ=9、orphans Δ=14、zeroConn Δ=10、connsAvg Δ=0.32、evictRatio Δ=0.006、pendingSurvival Δ=0.031、eldP99 Δ=0.5、rssMB Δ=410。**任何后续组间差异小于这些量级，一律判为噪声。**

### 1.3 结论

1. **churn 假说部分成立**：踢人量级确实很大（人均 evict ≈ 54 次，evict/attach ≈ 0.5，即**每两次接入就有一次连接被踢**），且待定连接存活率只有 0.60–0.63 —— **约 4 成的接入在拿到上游状态之前就死了**。这是覆盖率上不去的结构性原因之一。
2. **但 churn 不是唯一瓶颈**：同一次跑批里仍有 39–48 个观众**从未拿到 init**，`peerTimeouts` 全程为 0 —— 说明不是「保活超时把健康连接掐死」，而是**准入阶段就被挡在门外 / 待定窗口内被回收**。
3. **踢人没有伤到正在传输的连接**：`evictWithInit` 仅 8–11 次（相对 10 482–11 218 次踢人，占比 0.08%），`evictHasChildrenTotal = 0`（本节点观测到的被踢者都无 children 下游）。**在 150 peer 同机口径下，踢人并不是把内容链掐断的主因** —— 这直接否掉了「先优化踢人策略就能提升覆盖率」的直觉。
4. **踢人确实在打断内容树**：`evictInPubTree` 4 757 / 5 591 次（占踢人的 45%–50%），说明约一半的踢人发生在主播发布树内部，会造成树节点抖动。
5. **wantInit 三态**：请求 1 305 / 1 431 次，应答以「中继自产」（1 074 / 1 176）为主，「转发上游」223 / 244，「主播直发」仅 6 / 5，「缓存应答」1 / 6，「断链失败」1 / 0。**失败几乎为零 → wantInit 链路本身是健康的**，瓶颈在准入和拓扑稳定性，不在 init 请求/应答路径。

---

## 2. 步骤 2：替换策略

### 2.1 设计（实现于 `src/main/p2p.js`）

| 机制 | 实现要点 | 位置 |
|---|---|---|
| 宽限槽位 | `MAX_PEERS_GRACE = 1`，`HARD_PEER_LIMIT = MAX_PEERS + 1 = 8` | `src/main/p2p.js:120-122` |
| 待定连接窗口 | `PENDING_ATTACH_WINDOW_MS = 2000`，收到 STATE 后才裁决 | `src/main/p2p.js:129`、`src/main/p2p.js:1980`、`src/main/p2p.js:2428` |
| 替换冷却 | `REPLACE_COOLDOWN_MS = 30000`（我方 30 s 内不重复替换） | `src/main/p2p.js:136`、`src/main/p2p.js:1798` |
| 被踢者冷却 | `REPLACED_COOLDOWN_MS = 30000`（被踢后 30 s 内不再回位拨号） | `src/main/p2p.js:143`、`src/main/p2p.js:2038` |
| 只踢叶子 | `_pickReplaceVictim` 只选**对端自报 children==0** 的叶子；对端不支持扩展字段 → children 未知 → 保守不踢 | `src/main/p2p.js:1848`、`src/main/p2p.js:1860`、`src/main/p2p.js:1881` |
| 载荷扩展 | STATE 19→21 B（flags bit0=hasInit、bit1=ext、children 计数）；KEEPALIVE 28→30 B | `src/main/p2p.js:187-188`、`src/main/p2p.js:2230-2240` |
| 被踢者回位 | `FRAME_REPLACE = 0x07`，载荷 42 B + 最多 4 个候选（`REPLACE_CAND_MAX`）；被踢者收帧后入回位队列，冷却后拨号 | `src/main/p2p.js:92`、`src/main/p2p.js:1957`、`src/main/p2p.js:2033`、`src/main/p2p.js:2054`、`src/main/p2p.js:2071` |
| 运行时开关 | `opts.replaceEnabled`，默认开，`P2P_REPLACE=0` 关 | `src/main/p2p.js:378-379` |

替换**前提**（不满足时记抑制原因计数，避免「门控没触发」被误读成「策略失败」）：新人确实缺数据（对端自报无 init）+ 我自己有内容可给 + 不在冷却 + 存在叶子 victim。

### 2.2 自测

- `node --check src/main/p2p.js` / `node --check scripts/p2p-mesh-scale-test.js` 通过。
- `node scripts/p2p-relay-bootstrap-test.js` → **24/24 通过**（改动前后各跑一次）。
- 20 peer 冒烟：replace=on 组 10/10、replace=off 组 9/10。

> 途中修掉一个真实缺陷：拒接/替换路径上的连接在挂载正常 `error` 处理前就被销毁，对端重置时 streamx 抛出未处理 `'error'` 直接打崩进程（第 3 批进程退出）。修法是新增 `_guardConnError(conn)`（`src/main/p2p.js:1946`），在 `_destroySoon`（`src/main/p2p.js:1928-1929`）、`_attach` 的 `_closed` 分支（`src/main/p2p.js:773`）、两个拒接分支（`src/main/p2p.js:1552`、`src/main/p2p.js:1602`）、`_suspend`/`_close` 的兜底销毁处（`src/main/p2p.js:3082`）调用。

### 2.3 实测（150 peer 同时段对照，12:07:39–12:16:15）

组 A = `replace=off`（`s2ctl150.json`），组 B = `replace=on`（`s2exp150.json`）。

| 指标 | 对照 replace=off | 实验 replace=on | 变化 |
|---|---|---|---|
| 拿到 init / 观众 | 105 / 149 | **85 / 149** | −20 |
| 无 init | 44 | **64** | +20 |
| 孤儿（无上游） | 20 | **51** | +31 |
| conns=0 | 13 | **36** | +23 |
| 人均 conns | 4.26 | 3.09 | −1.17 |
| 洞 / 不符 / 重复 / 乱序 | 0 / 0 / 0 / 0 | 0 / 0 / 0 / 0 | 0 |
| init 延迟 p50 / max (ms) | 14 324 / 154 568 | 13 046 / 215 698 | max +61 k |
| attachTotal | 19 709 | 10 503 | −9 206 |
| evicted | 9 910 | **309** | −9 601 |
| attachRejected | 1 985 | **15 389** | +13 404 |
| evict/attach | 0.503 | 0.029 | −0.474 |
| peerTimeouts | 0 | 0 | 0 |
| 待定存活率 | 0.616 | **0.1083** | −0.51 |
| 待定掉线原因 | transport 2325 / evict 5151 | transport 7251 / **timeout 2082** | +timeout |
| initAns 失败（断链） | 0 | **109** | +109 |
| RSS (MB) | 2 903 | 2 051 | −852 |
| ELD p99 (ms) | 540.5 | 590.9 | +50 |
| 候选拨号/成功/失败（人均） | 7.99 / 0.22 / 7.70 | 43.44 / **30.48** / 12.86 | 成功 +30 |

两条不变量：两组均 `balanced = true`。

**步骤 2 计数器（实验组）**：`replaces = 309`（新人裁决 9 / 硬上限准入 300）；抑制原因 —— 替换冷却跳过 8 271、自我冷却跳过 2 709、**无叶子 victim 4 503**、不缺数据 238、我没内容 4、被踢者身上有内容 139；待定接入 10 503 / 宽限 2 690 / 拿到状态 1 125 / **过期 2 082**；回位：被替换 256 / 排队 656 / 拨号 1 242 / 回位成功 208。`evictHasChildrenTotal = 0`（没踢到有下游的节点，符合设计）。

### 2.4 成因分解（不是单一机制）

**主因 —— 拒接取代了踢人**：旧逻辑里新人接入会挤掉一个 victim，**因而拿到位置**；替换策略在「无叶子 victim / 冷却期内」改为**直接拒接**。实验组人均拒接从 10.9 涨到 **97.2**（10.9 ≪ 噪声基线，97.2 ≫ 基线，量级明确）。逐批看：对照组第 1 批人均拒接 108 之后基本归零（因为一直有 victim 可踢），实验组则第 1–4 批持续 404 / 257 / 172 / 128，第 5 批起才归零 —— 说明**前几批「新人都被挡在门外」正是覆盖率先崩的原因**。

**次因 —— 2 s 待定窗口回收了 2 082 条连接**，其中 25 个最终没拿到 init 的 peer 命中过待定过期。

**无 init peer 的死法对比**：对照组 39 人「接入过且有成功」；实验组 57 人「接入过且有成功」，但结束时 **36 人 conns=0**（对照组 12 人）—— 也就是说实验组的失败 peer 不是「从来没连上过」，而是**连上又被踢/被拒，最后手上什么都不剩**。

**两组崩塌点相同（第 6–7 批）**，说明底层拓扑容量问题（150 peer 挤在同机同 NAT 上）没有被替换策略触及，只是把「挤掉别人」换成了「把别人挡在门外」。

**为什么这样必然**：被拒者拿到的 peer 名单来自 `_relationCandidates`（`src/main/p2p.js:1106`），**只通告 parent + children，而这些节点多半已满员** —— 没有容量信息，被拒者无法自己找到有空位的节点。这正是步骤 3 要补的缺口。

### 2.5 结论

**替换策略在 150 peer 同机口径下显著降低覆盖率（拿到 init 105→85，孤儿 20→51），判定为负面结果。** 它的分项目标确实达成了（踢人 9 910→309，evict/attach 0.503→0.029，RSS 下降 852 MB，init 延迟 p50 略降），但**准入侧的门控把「替换」变成了「拒绝」，代价远大于收益**。容量信号（步骤 3）必须先补上被拒者的出路，这个策略才可能成立。
