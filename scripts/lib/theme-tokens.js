'use strict'
//
// 设计系统取色：直接从 src/renderer/assets/styles.css 里解析 CSS 变量。
//
// 为什么必须读 CSS：对比度脚本里写死 hex 就会和真实设计系统漂移。
// 之前就漂过一次 —— 脚本里的 '#1f7a5c' / '#8a5a12' 在 CSS 里根本不存在
// （真值是 #1f8a5f / #b4741a），脚本却照样「全部通过」。
// 现在用例只写变量名，取值一律来自 CSS；变量不存在就直接报错退出。
//

const fs = require('fs')
const path = require('path')

const CSS_FILE = path.resolve(__dirname, '..', '..', 'src', 'renderer', 'assets', 'styles.css')

/** 取出某个选择器块的内容（按花括号配对，支持嵌套） */
function block(css, selector) {
    const at = css.indexOf(selector)
    if (at < 0) throw new Error('styles.css 里找不到选择器: ' + selector)
    const open = css.indexOf('{', at)
    if (open < 0) throw new Error('选择器后面没有 { : ' + selector)
    let depth = 0
    for (let i = open; i < css.length; i++) {
        if (css[i] === '{') depth++
        else if (css[i] === '}') {
            depth--
            if (depth === 0) return css.slice(open + 1, i)
        }
    }
    throw new Error('选择器块没有闭合: ' + selector)
}

/** 解析块里的 CSS 变量 */
function parseVars(body) {
    const out = {}
    const re = /--([\w-]+)\s*:\s*([^;]+);/g
    let m
    // 键保留 '--' 前缀，和 CSS 里的写法一致
    while ((m = re.exec(body))) out['--' + m[1]] = m[2].trim()
    return out
}

/** 把 CSS 颜色值解析成 {r,g,b,a}；不是颜色就抛错 */
function parseColor(value) {
    const v = String(value).trim()
    let m = /^#([0-9a-f]{3})$/i.exec(v)
    if (m) {
        const h = m[1]
        return {
            r: parseInt(h[0] + h[0], 16),
            g: parseInt(h[1] + h[1], 16),
            b: parseInt(h[2] + h[2], 16),
            a: 1
        }
    }
    m = /^#([0-9a-f]{6})$/i.exec(v)
    if (m) {
        const n = parseInt(m[1], 16)
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 }
    }
    m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(v)
    if (m) {
        return {
            r: Math.round(Number(m[1])),
            g: Math.round(Number(m[2])),
            b: Math.round(Number(m[3])),
            a: m[4] === undefined ? 1 : Number(m[4])
        }
    }
    throw new Error('不是可解析的颜色值: ' + v)
}

/** 把 {r,g,b} 转成 #rrggbb */
function toHex(rgb) {
    return (
        '#' +
        [rgb.r, rgb.g, rgb.b]
            .map((v) => Math.round(v).toString(16).padStart(2, '0'))
            .join('')
    )
}

let cache = null

/** 读出两套主题的变量表（带缓存） */
function tokens() {
    if (cache) return cache
    const css = fs.readFileSync(CSS_FILE, 'utf8')
    const light = parseVars(block(css, ':root {'))
    const dark = parseVars(block(css, ":root[data-theme='dark'] {"))
    cache = { light, dark, css }
    return cache
}

/**
 * 取某个主题下的变量值。
 * 深色块没定义的变量按 CSS 级联回落到 :root（浅色块）。
 * @param {string} theme 'light' | 'dark'
 * @param {string} name 变量名，带 '--'
 * @returns {string} 变量值
 */
function value(theme, name) {
    const t = tokens()
    const block_ = t[theme]
    if (!block_) throw new Error('未知主题: ' + theme)
    if (block_[name] !== undefined) return block_[name]
    if (t.light[name] !== undefined) return t.light[name]
    throw new Error('styles.css 里没有这个变量: ' + name + '（主题 ' + theme + '）')
}

/**
 * 取某个主题下的颜色。
 * @param {string} theme 'light' | 'dark'
 * @param {string} name 变量名，带 '--'
 * @returns {{r:number,g:number,b:number,a:number}}
 */
function color(theme, name) {
    return parseColor(value(theme, name))
}

/**
 * 取某个主题下的颜色并叠到底色上（处理 alpha）。
 * @param {string} theme 'light' | 'dark'
 * @param {string} name 变量名，带 '--'
 * @param {string} bgName 底色变量名，带 '--'
 */
function colorOn(theme, name, bgName) {
    const fg = color(theme, name)
    const bg = color(theme, bgName)
    if (fg.a >= 1) return fg
    return {
        r: fg.r * fg.a + bg.r * (1 - fg.a),
        g: fg.g * fg.a + bg.g * (1 - fg.a),
        b: fg.b * fg.a + bg.b * (1 - fg.a),
        a: 1
    }
}

module.exports = {
    CSS_FILE,
    tokens,
    value,
    color,
    colorOn,
    parseColor,
    toHex
}
