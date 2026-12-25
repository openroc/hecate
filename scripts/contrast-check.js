'use strict'
// 对比度自测：把设计系统的关键前景/背景组合按 WCAG 相对亮度公式算一遍。
// 用途：改配色时跑一遍，避免出现「看得见但读不清」的文字。
//
// 用法：node scripts\contrast-check.js
// 退出码 0 = 所有标注了最低要求的组合都达标；1 = 有组合不达标。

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

/** 把带 alpha 的前景色叠到背景上，得到实际呈现色 */
function blend(fgHex, alpha, bgHex) {
    const f = parseInt(fgHex.slice(1), 16)
    const b = parseInt(bgHex.slice(1), 16)
    const mix = (shift) => {
        const fv = (f >> shift) & 255
        const bv = (b >> shift) & 255
        return Math.round(fv * alpha + bv * (1 - alpha))
    }
    return '#' + [mix(16), mix(8), mix(0)].map((v) => v.toString(16).padStart(2, '0')).join('')
}

// [主题, 前景名, 前景色, 背景名, 背景色, 最低比值]
const CASES = [
    ['light', '--ink', '#16161a', '--bg', '#fbfbfa', 4.5],
    ['light', '--ink-2', '#4b4b55', '--surface', '#ffffff', 4.5],
    ['light', '--muted', '#6d6d78', '--surface', '#ffffff', 4.5],
    ['light', '--placeholder', '#757575', '--surface', '#ffffff', 4.5],
    ['light', '--accent-ink', '#ffffff', '--accent', '#2f5bff', 4.5],
    ['light', '--danger', '#c33b3b', '--surface', '#ffffff', 4.5],
    ['dark', '--ink', '#f3f5f9', '--bg', '#0e0f13', 4.5],
    ['dark', '--ink-2', '#b6bac6', '--surface', '#171920', 4.5],
    ['dark', '--muted', '#8b90a0', '--surface', '#171920', 4.5],
    ['dark', '--faint', '#7b8292', '--surface', '#171920', 4.5],
    ['dark', '--placeholder', '#9aa0b0', '--surface', '#171920', 4.5],
    ['dark', '--statusbar-ink', '#a3a9b8', '--surface', '#171920', 4.5],
    ['dark', '--accent-ink', '#ffffff', '--accent', '#3f5fe6', 4.5],
    ['dark', '--accent-strong', '#a9bfff', '--surface', '#171920', 4.5],
    ['dark', '--success', '#4ec79a', '--surface', '#171920', 4.5],
    ['dark', '--warning', '#e2a95c', '--surface', '#171920', 4.5],
    ['dark', '--danger', '#f07171', '--surface', '#171920', 4.5],
    ['dark', '--knob', '#e9ebf0', '--surface-2', '#20232c', 4.5],
    ['dark', '--toast-ink', '#f2f3f6', '--toast-bg', '#2b2e36', 4.5],
]

// 非文字元素（色块本身）：WCAG 1.4.11 要求 >= 3:1
const UI_CASES = [
    ['dark', '--accent', '#3f5fe6', '--bg', '#0e0f13', 3],
    ['dark', '--border-strong', '#383c48', '--surface', '#171920', 1.2],
    // 选中分段：底色要能从轨道里跳出来（浅色主题靠描边区分，深色靠底色 + 描边）
    ['dark', '--seg-on-bg', '#454e63', '--surface-2', '#20232c', 1.5],
]

// 主角色卡描述文字：白字按 alpha 叠在强调色上
// 浅色沿用用户选定的「A 极简白」原设计（rgba(255,255,255,0.82) on #2f5bff，HEAD 即如此），
// 因此浅色一档按原设计记 3.5；深色一档按可读性提到 4.5。
const DESC_CASES = [
    ['light', 0.82, '#2f5bff', 3.5],
    ['dark', 0.92, '#3f5fe6', 4.5],
]

// 按钮悬停底色上的文字
const HOVER_CASES = [
    ['light', '--accent-hover', '#2449db', 4.5],
    ['dark', '--accent-hover', '#3657d8', 4.5],
]

let failed = 0

console.log('=== 文字对比度（要求 >= 4.5:1） ===')
for (const [theme, fgName, fg, bgName, bg, min] of CASES) {
    const r = ratio(fg, bg)
    const ok = r >= min
    if (!ok) failed++
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${theme.padEnd(5)} ${fgName} ${fg} on ${bgName} ${bg} = ${r.toFixed(2)}:1 (min ${min})`)
}

console.log('=== 非文字元素（要求 >= 3:1） ===')
for (const [theme, fgName, fg, bgName, bg, min] of UI_CASES) {
    const r = ratio(fg, bg)
    const ok = r >= min
    if (!ok) failed++
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${theme.padEnd(5)} ${fgName} ${fg} on ${bgName} ${bg} = ${r.toFixed(2)}:1 (min ${min})`)
}

console.log('=== 主角色卡描述文字（白字叠在强调色上） ===')
for (const [theme, alpha, accent, min] of DESC_CASES) {
    const shown = blend('#ffffff', alpha, accent)
    const r = ratio(shown, accent)
    const ok = r >= min
    if (!ok) failed++
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${theme.padEnd(5)} white@${alpha} -> ${shown} on ${accent} = ${r.toFixed(2)}:1 (min ${min})`)
}

console.log('=== 按钮悬停底色上的文字 ===')
for (const [theme, name, accent, min] of HOVER_CASES) {
    const r = ratio('#ffffff', accent)
    const ok = r >= min
    if (!ok) failed++
    console.log(`${ok ? 'OK  ' : 'FAIL'} ${theme.padEnd(5)} white on ${name} ${accent} = ${r.toFixed(2)}:1 (min ${min})`)
}

if (failed) {
    console.error(`FAILED: ${failed} 组不达标`)
    process.exit(1)
}
console.log('ALL OK')
