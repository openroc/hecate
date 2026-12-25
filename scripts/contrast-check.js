'use strict'
//
// 对比度自测：把设计系统的关键前景/背景组合按 WCAG 相对亮度公式算一遍。
// 用途：改配色时跑一遍，避免出现「看得见但读不清」的文字。
//
// **颜色一律从 src/renderer/assets/styles.css 里取**（见 scripts/lib/theme-tokens.js）：
// 脚本里写死 hex 会和真实设计系统漂移——之前就漂过一次，脚本里写的
// '#1f7a5c' / '#8a5a12' 在 CSS 里根本不存在，却照样「全部通过」。
// 用例只写变量名；变量不存在会直接报错退出。
//
// 用法：
//   node scripts\contrast-check.js           # 常规：只有「比基线还差」才算失败
//   node scripts\contrast-check.js --strict  # 严格：任何低于 AA 的组合都算失败
//
// 退出码：0 = 没有回归；1 = 有组合低于基线（或 --strict 下低于 AA）。
//
// 两类用例：
//  - min   ：这一组必须达到的比值（正文 4.5:1 = WCAG AA；色块 3:1 = WCAG 1.4.11）。
//  - floor ：已知遗留项的**基线**。低于 min 但不低于 floor 的，记为「已知遗留」
//            （浅色主题原始设计里的低对比灰字/状态色，见 docs/ui.md 的已知限制），
//            打印出来但不算失败；一旦比基线还差（regression）就算失败。

const T = require('./lib/theme-tokens.js')

function lum(c) {
    const ch = [c.r, c.g, c.b].map((v) => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    })
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}

function ratio(a, b) {
    const la = lum(a)
    const lb = lum(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

// 文字类：[主题, 前景变量, 背景变量, 最低比值, 已知基线（可选）]
const TEXT_CASES = [
    ['light', '--ink', '--bg', 4.5],
    ['light', '--ink-2', '--surface', 4.5],
    ['light', '--ink-2', '--bg', 4.5],
    ['light', '--muted', '--surface', 4.5],
    ['light', '--muted', '--bg', 4.5],
    ['light', '--placeholder', '--surface', 4.5],
    ['light', '--statusbar-ink', '--surface', 4.5],
    ['light', '--statusbar-ink', '--bg', 4.5],
    ['light', '--accent-ink', '--accent', 4.5],
    ['light', '--accent-strong', '--surface', 4.5],
    ['light', '--danger', '--surface', 4.5],
    ['light', '--danger', '--danger-soft', 4.5],
    // 浅色主题原始设计里的遗留项（早于深色主题改动，不是本次回归）
    ['light', '--faint', '--bg', 4.5, 2.6],
    ['light', '--faint', '--surface', 4.5, 2.7],
    ['light', '--success', '--surface', 4.5, 4.2],
    ['light', '--success', '--success-soft', 4.5, 3.8],
    ['light', '--warning', '--surface', 4.5, 3.7],
    ['light', '--warning', '--warning-soft', 4.5, 3.4],

    ['dark', '--ink', '--bg', 4.5],
    ['dark', '--ink-2', '--surface', 4.5],
    ['dark', '--ink-2', '--bg', 4.5],
    ['dark', '--muted', '--surface', 4.5],
    ['dark', '--muted', '--bg', 4.5],
    ['dark', '--faint', '--surface', 4.5],
    ['dark', '--faint', '--bg', 4.5],
    ['dark', '--placeholder', '--surface', 4.5],
    ['dark', '--statusbar-ink', '--surface', 4.5],
    ['dark', '--statusbar-ink', '--bg', 4.5],
    ['dark', '--accent-ink', '--accent', 4.5],
    ['dark', '--accent-strong', '--surface', 4.5],
    ['dark', '--danger', '--surface', 4.5],
    ['dark', '--danger', '--danger-soft', 4.5],
    ['dark', '--success', '--surface', 4.5],
    ['dark', '--success', '--success-soft', 4.5],
    ['dark', '--warning', '--surface', 4.5],
    ['dark', '--warning', '--warning-soft', 4.5],
]

// 非文字元素（色块本身）：WCAG 1.4.11 要求 >= 3:1
const UI_CASES = [
    ['light', '--accent', '--bg', 3],
    ['light', '--accent', '--accent-soft', 3],
    // 浅色的选中分段是白底 + 描边，靠描边而不是底色区分（原始设计）
    ['light', '--seg-on-bg', '--surface-2', 1.5, 1.0],
    ['dark', '--accent', '--bg', 3],
    ['dark', '--accent', '--accent-soft', 3],
    ['dark', '--border-strong', '--surface', 1.2],
    // 选中分段：深色靠底色 + 描边从轨道里跳出来
    ['dark', '--seg-on-bg', '--surface-2', 1.5],
]

// 半透明前景色（白字按 alpha 叠在强调色上）
const ALPHA_CASES = [
    // 主角色卡描述文字：浅色沿用用户选定的「A 极简白」原设计（rgba(255,255,255,0.82) on --accent）
    ['light', '--accent-desc-ink', '--accent', 3.5, 3.4],
    ['dark', '--accent-desc-ink', '--accent', 4.5],
]

const strict = process.argv.includes('--strict')
let failed = 0
let legacy = 0
let passed = 0

function report(kind, theme, fgName, bgName, shown, r, min, floor) {
    const ok = r >= min
    const base = floor !== undefined && r >= floor
    let tag
    if (ok) {
        tag = 'OK  '
        passed++
    } else if (base) {
        tag = 'LOW '
        legacy++
        if (strict) failed++
    } else {
        tag = 'FAIL'
        failed++
    }
    console.log(
        `${tag} ${theme.padEnd(5)} ${kind} ${fgName} ${shown} on ${bgName} = ${r.toFixed(2)}:1 (min ${min}` +
            (floor !== undefined ? `, 基线 ${floor}` : '') +
            `)${tag === 'LOW' ? '  ← 已知遗留（低于 AA，未低于基线）' : ''}`
    )
}

console.log('=== 文字对比度（要求 >= 4.5:1） ===')
for (const [theme, fgName, bgName, min, floor] of TEXT_CASES) {
    const fg = T.color(theme, fgName)
    const bg = T.color(theme, bgName)
    report('文字', theme, fgName, bgName, T.toHex(fg), ratio(fg, bg), min, floor)
}

console.log('=== 非文字元素（要求 >= 3:1） ===')
for (const [theme, fgName, bgName, min, floor] of UI_CASES) {
    const fg = T.color(theme, fgName)
    const bg = T.color(theme, bgName)
    report('色块', theme, fgName, bgName, T.toHex(fg), ratio(fg, bg), min, floor)
}

console.log('=== 半透明前景色叠在强调色上 ===')
for (const [theme, fgName, bgName, min, floor] of ALPHA_CASES) {
    const fg = T.colorOn(theme, fgName, bgName)
    const bg = T.color(theme, bgName)
    report('叠色', theme, fgName, bgName, T.toHex(fg), ratio(fg, bg), min, floor)
}

console.log('')
console.log(
    `合计：达标 ${passed} 组；已知遗留（低于 AA、未低于基线）${legacy} 组；失败 ${failed} 组` +
        (strict ? '（--strict：已知遗留也计入失败）' : '')
)

if (failed) {
    console.error(`FAILED: ${failed} 组不达标`)
    process.exit(1)
}
if (legacy) {
    console.log('已知遗留项见 docs/ui.md「已知限制」一节。')
}
console.log('ALL OK')
