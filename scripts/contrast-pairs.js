'use strict'
// 成对核对：同一类文字，深色主题下的对比度是否不低于浅色主题。
// 浅色主题是用户选定的原始设计，不能因为加深色主题而变差。
// 只要深色全部 >= 浅色，深色就不存在「更看不清」的回归。
function lum(hex) {
    const n = parseInt(hex.slice(1), 16)
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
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
// [元素, 浅色前景, 浅色背景, 深色前景, 深色背景]
const PAIRS = [
    ['正文', '#16161a', '#fbfbfa', '#f3f5f9', '#0e0f13'],
    ['次级文字', '#4b4b55', '#ffffff', '#b6bac6', '#171920'],
    ['弱化文字 --muted', '#6d6d78', '#ffffff', '#8b90a0', '#171920'],
    ['最弱文字 --faint', '#9a9aa4', '#fbfbfa', '#7b8292', '#0e0f13'],
    ['占位符', '#757575', '#ffffff', '#9aa0b0', '#171920'],
    ['状态栏', '#6d6d78', '#ffffff', '#a3a9b8', '#171920'],
    ['强调色上的文字', '#ffffff', '#2f5bff', '#ffffff', '#3f5fe6'],
    ['危险色文字', '#c33b3b', '#ffffff', '#f07171', '#171920'],
    ['成功色文字', '#1f7a5c', '#ffffff', '#4ec79a', '#171920'],
    ['警告色文字', '#8a5a12', '#ffffff', '#e2a95c', '#171920'],
]
let worse = 0
console.log('元素\t浅色\t深色\t结论')
for (const [name, lf, lb, df, db] of PAIRS) {
    const l = ratio(lf, lb)
    const d = ratio(df, db)
    const ok = d >= l
    if (!ok) worse++
    console.log(`${name}\t${l.toFixed(2)}:1\t${d.toFixed(2)}:1\t${ok ? '深色不差于浅色' : '深色比浅色差'}`)
}
if (worse) {
    console.error(`FAILED: ${worse} 个元素在深色下比浅色更差`)
    process.exit(1)
}
console.log('ALL OK: 深色主题没有任何元素比浅色主题更难读')
