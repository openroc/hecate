/*
 * 主题核心：偏好值 -> 解析值 -> 落到 <html data-theme>。
 *
 * 全项目**只有这一份**主题解析实现：
 *  - 构建/开发时，vite.config.mjs 里的 hecateThemeCore 插件把本文件**原样**内联到
 *    index.html 的 <head>，在首帧绘制之前跑（否则深色用户会先看到一帧白底）；
 *  - 渲染层 src/renderer/lib/theme.js 通过 window.__hecateThemeCore 调用同一份逻辑。
 *
 * 写成经典脚本（不用 ESM 的 import/export）是为了能被原样内联进 <script> 标签：
 * 一旦要做字符串改写（剥 export 之类），就等于又有了第二份实现。
 */
;(function () {
    'use strict'

    /** localStorage 里的键 */
    var STORAGE_KEY = 'hecate.theme'
    /** 默认主题：浅色（保持现有外观不变） */
    var DEFAULT_THEME = 'light'
    /** 可选偏好值 */
    var PREFERENCES = ['light', 'dark', 'system']

    /** 合法化偏好值（未设置 / 非法值 → 默认浅色） */
    function normalizePref(value) {
        return PREFERENCES.indexOf(value) >= 0 ? value : DEFAULT_THEME
    }

    /** 系统是不是深色（prefers-color-scheme） */
    function prefersDark() {
        try {
            return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
        } catch (e) {
            // 老环境不支持 matchMedia：按浅色处理
            return false
        }
    }

    /** 偏好值 → 解析值（'light' | 'dark'） */
    function resolve(pref, systemPrefersDark) {
        var p = normalizePref(pref)
        if (p === 'dark') return 'dark'
        if (p === 'system') {
            var dark = systemPrefersDark === undefined ? prefersDark() : !!systemPrefersDark
            return dark ? 'dark' : 'light'
        }
        return 'light'
    }

    /** 读出已保存的偏好值（没有保存记录 / 值非法 → 默认浅色） */
    function readPref(storage) {
        try {
            var v = storage && storage.getItem(STORAGE_KEY)
            if (v) return normalizePref(v)
        } catch (e) {
            // 隐私模式 / 存储不可用：忽略，用默认主题
        }
        return DEFAULT_THEME
    }

    /** 把解析值落到 <html> 上（data-theme + colorScheme，让原生控件也换配色） */
    function applyTo(el, resolved) {
        el.setAttribute('data-theme', resolved)
        el.style.colorScheme = resolved
    }

    window.__hecateThemeCore = {
        STORAGE_KEY: STORAGE_KEY,
        DEFAULT_THEME: DEFAULT_THEME,
        PREFERENCES: PREFERENCES,
        normalizePref: normalizePref,
        prefersDark: prefersDark,
        resolve: resolve,
        readPref: readPref,
        applyTo: applyTo
    }
})()
