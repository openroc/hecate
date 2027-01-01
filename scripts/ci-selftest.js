'use strict'
//
// CI 自测入口：跑一组 scripts/p2p-*-test.js 确定性自测。
//
// 用法：
//   node scripts/ci-selftest.js           # 阻塞集合（秒级、不依赖公网 DHT）
//   node scripts/ci-selftest.js --slow    # 只跑慢速 / 需要网络的那一组
//
// 为什么用脚本而不是把命令直接写进 package.json：
//   - 一次跑完所有脚本，失败时把**每个**脚本的输出都打出来（只看第一条失败的
//     npm script 链会让人以为只有一个问题）；
//   - 本地与 CI 跑的是同一条命令（npm test），不会出现「本地过了 CI 红了」。
//
// 退出码：全部通过 0；有任何脚本失败 1。

const { spawnSync } = require('child_process')
const path = require('path')

// 阻塞集合：全部不依赖公网 DHT，单个耗时在 0.4s ~ 31s 之间。
const BLOCKING = [
  'p2p-frame-test.js', // 帧编解码（含帧头 seq / flags 原样还原）
  'p2p-candidate-frame-test.js', // 候选帧格式与容量信号
  'p2p-relay-test.js', // 转发链 + 候选交换 + 连接数上限
  'p2p-relay-bootstrap-test.js', // bootstrap 分片连续性
  'p2p-hop-cycle-test.js', // 父链不成环
  'p2p-stability-recovery-test.js', // 断线恢复与记账
  'p2p-multi-parent-test.js', // 多主干选择
]

// 慢速集合：依赖公网 DHT、或含随机构造 —— 只在 CI 里非阻塞地跑。
const SLOW = [
  'p2p-chat-test.js', // 弹幕消息（依赖 DHT）
  'p2p-proposal-residual-test.js', // 提案残留（含随机构造）
]

const argv = process.argv.slice(2)
const slowOnly = argv.includes('--slow')
const list = slowOnly ? SLOW : BLOCKING

console.log(`== 自测：${list.length} 个脚本（${slowOnly ? '慢速集合' : '阻塞集合'}）==`)

let failed = 0
for (const name of list) {
  const file = path.join(__dirname, name)
  const t0 = Date.now()
  const r = spawnSync(process.execPath, [file], { stdio: 'inherit' })
  const ms = Date.now() - t0
  const code = r.status === null ? 'signal:' + r.signal : String(r.status)
  if (r.status === 0) {
    console.log(`[ok]   ${name} (${(ms / 1000).toFixed(1)}s)`)
  } else {
    failed += 1
    console.log(`[FAIL] ${name} (${(ms / 1000).toFixed(1)}s, exit=${code})`)
  }
}

console.log(`== 结果：${list.length - failed}/${list.length} 通过 ==`)
if (failed > 0) {
  console.log(`== 有 ${failed} 个自测脚本失败 ==`)
  process.exit(1)
}
