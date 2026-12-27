# P2P Mesh 规模实验系列 · 报告归档

本目录是「P2P Mesh 规模实验」系列**全部实验报告的归档副本**，共 13 份 Markdown。

归档内容与仓库外的原始产物 `%TEMP%\kfprobe\final-report*.md` **逐字节一致**（SHA256 校验通过）。
原始产物目录是临时目录，会被系统清理；本目录是这些报告在仓库内的长期副本。

> English summary: This folder archives all 13 reports of the P2P mesh scale-experiment series.
> The authoritative entry point is [`final-report-consolidated.md`](final-report-consolidated.md) —
> it consolidates every conclusion, every overturned claim, and the source-priority rules.
> Read it first; the other files are the per-round originals it cites.

## 阅读顺序建议

1. **先读汇总**：[`final-report-consolidated.md`](final-report-consolidated.md)
   全部报告的汇总与最终分析。§0 是元信息、口径与**来源优先级**（哪一份是权威、哪一份只作推翻史），
   §2 是分主题最终结论，§3 是「证明 / 证伪 / 未判定」总表，§7 是遗留未判定项总表。
2. **再按需回溯**单轮原始报告（见下表）。
3. **只想看最新一轮改动**：[`final-report-round5-stability.md`](final-report-round5-stability.md)
   （第一批 + 第二批 6 项协议层改动）。

## 文件清单

| 文件 | 内容 | 定位 |
| --- | --- | --- |
| [final-report-consolidated.md](final-report-consolidated.md) | 全部报告汇总与最终分析 | **权威总纲**，先读这份 |
| [final-report.md](final-report.md) | 300 peer 分批入网实验 · 最终报告（修正口径） | 最早的一轮，改动清单全部未提交 |
| [final-report-draft.md](final-report-draft.md) | 步骤 1–4 汇总报告（草稿版） | **草稿**，已被 `final-report-steps1-4.md` 取代 |
| [final-report-steps1-4.md](final-report-steps1-4.md) | 步骤 1–4：插桩 → 替换策略 → 候选容量信号 → 同时段对照 | 第一轮正式版 |
| [final-report-round2.md](final-report-round2.md) | 第二轮：hop 上游选举改造 + 祖先集合防环 + 因子实验 + 规模梯度 + 拆进程对照 | 第二轮 |
| [final-report-round3.md](final-report-round3.md) | 第三轮：P1 协议级防环 + 10 进程 / 跨机规模验证 + 因子与梯度补点 | 第三轮 |
| [final-report-round4-p1b.md](final-report-round4-p1b.md) | 第四轮 · 第一部分：P1b 父边两阶段提交 | 第四轮 P1b |
| [final-report-round4-p1c.md](final-report-round4-p1c.md) | 第四轮 · 第二部分：P1c 主播协同提交（条件性硬保证） | 第四轮 P1c |
| [final-report-round4-p4.md](final-report-round4-p4.md) | 第四轮 · 第三部分 P4 多父边 · **修订版 R2** | R2，已被 R3 推翻部分结论 |
| [final-report-round4-p4-r1-archived.md](final-report-round4-p4-r1-archived.md) | P4 · R1（已归档） | R1，只作推翻史溯源 |
| [final-report-round4-p4-r3.md](final-report-round4-p4-r3.md) | P4 · **修订版 R3** | R3，已被 R4 取代 |
| [final-report-round4-p4-r4.md](final-report-round4-p4-r4.md) | P4 · **修订版 R4** | **P4 唯一权威版本** |
| [final-report-round5-stability.md](final-report-round5-stability.md) | 第五轮：稳定性优化（第一批 + 第二批） | 最新一轮；实施轮，**无跑批** |

## 版本优先级（与汇总报告 §0 一致）

- **P4 结论以 R4 为唯一权威**；R1 / R2 / R3 只保留作推翻史，不与 R4 混用。
- 汇总报告里的三条基线提交 `46aa6f4` / `fc14084` / `8972e75` 属于**三个不同时点**，不得混为一谈。
- 第五轮是**实施轮**：6 项协议层改动已落地并通过单元级回归，但**没有做规模跑批**，
  因此规模层收益**未判定**（见汇总报告 §7 的 P0 项）。不得表述为「稳定性已提升」。

## 口径提醒

报告里保留了两处**已记录在案的口径偏差**，读数字前请先看：

- 批次 2-b 的冗余边 hop 判据取「**不比我还远**」（`ch ≤ my.hop`），而非字面的「hop 更近」。
- 批次 1-b 的降权只由「连续被拒 3 次」触发；单次 `NO_ROUTE` 只做软标记（TTL 5 s）并保留指数退避。

两处偏差的原因见 [`final-report-round5-stability.md`](final-report-round5-stability.md) 与
[`final-report-consolidated.md`](final-report-consolidated.md) §2.12。

---

返回 [文档索引](../README.zh-CN.md) · [Docs index](../README.md)
