'use strict'
//
// 成对核对：同一类文字，深色主题下的对比度是否不低于浅色主题。
// 浅色主题是用户选定的原始设计，不能因为加深色主题而变差。
// 只要深色全部 >= 浅色，深色就不存在「更看不清」的回归。
//
// **颜色一律从 src/renderer/assets/styles.css 里取**（见 scripts/lib/theme-tokens.js）：
// 写死 hex 会和真实设计系统漂移——之前就漂过一次，脚本里写的
// '#1f7a5c' / '#8a5a12' 在 CSS 里根本不存在，却照样「全部通过」。
//
// 用法：node scripts\contrast-pairs.js
// 退出码：0 = 深色没有比浅色更差的项；1 = 有。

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

// [元素, 浅色前景变量, 浅色背景变量, 深色前景变量, 深色背景变量]
const PAIRS = [
    ['正文', '--ink', '--bg', '--ink', '--bg'],
    ['次级文字', '--ink-2', '--surface', '--ink-2', '--surface'],
    ['弱化文字 --muted', '--muted', '--surface', '--muted', '--surface'],
    ['最弱文字 --faint', '--faint', '--bg', '--faint', '--bg'],
    ['占位符', '--placeholder', '--surface', '--placeholder', '--surface'],
    ['状态栏', '--statusbar-ink', '--surface', '--statusbar-ink', '--surface'],
    ['强调色上的文字', '--accent-ink', '--accent', '--accent-ink', '--accent'],
    ['强调色上的描述（半透明）', '--accent-desc-ink', '--accent', '--accent-desc-ink', '--accent'],
    ['危险色文字', '--danger', '--surface', '--danger', '--surface'],
    ['危险色 soft 底', '--danger', '--danger-soft', '--danger', '--danger-soft'],
    ['成功色文字', '--success', '--surface', '--success', '--surface'],
    ['成功色 soft 底', '--success', '--success-soft', '--success', '--success-soft'],
    ['警告色文字', '--warning', '--surface', '--warning', '--surface'],
    ['警告色 soft 底', '--warning', '--warning-soft', '--warning', '--warning-soft'],
]

let worse = 0
console.log('元素\t浅色\t深色\t结论')
for (const [name, lf, lb, df, db] of PAIRS) {
    const l = ratio(T.colorOn('light', lf, lb), T.color('light', lb))
    const d = ratio(T.colorOn('dark', df, db), T.color('dark', db))
    const ok = d >= l
    if (!ok) worse++
    console.log(`${name}\t${l.toFixed(2)}:1\t${d.toFixed(2)}:1\t${ok ? '深色不差于浅色' : '深色比浅色差'}`)
}
if (worse) {
    console.error(`FAILED: ${worse} 个元素在深色下比浅色更差`)
    process.exit(1)
}
console.log('ALL OK: 深色主题没有任何元素比浅色主题更难读')
