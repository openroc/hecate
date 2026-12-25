/**
 * 主题（浅色 / 深色 / 跟随系统）。
 *
 * 定位与语言一致：纯渲染层状态，存 localStorage（键 hecate.theme），
 * **不**走 DHT 那套「保存后重启生效」的 env 优先级体系（那是主进程的运行参数，
 * 写进 process.env 对主题没有意义）。
 *
 * 约定：
 *  - 偏好值（用户选的）：'light' | 'dark' | 'system'；
 *    非法值回落 'light'（保持现在的白色外观不变）。
 *  - 解析值（实际生效的）：'light' | 'dark'；
 *    'system' 时看 matchMedia('(prefers-color-scheme: dark)')。
 *  - 解析值写到 <html data-theme="...">，CSS 用 :root[data-theme='dark']
 *    覆盖设计系统的 CSS 变量（见 assets/styles.css）。
 *  - 跟随系统时监听 matchMedia 的 change 事件：系统切换主题后立即跟随。
 *  - 切换**立即生效**，不需要重启；也不卸载房间组件，不打断推流与播放。
 *
 * 解析逻辑只有一份：src/renderer/lib/theme-core.js（经典脚本，构建时原样内联进
 * index.html 的 <head>，首帧之前就写好 data-theme）。本文件只调用它，
 * 不再自己实现一遍 light/dark/system 的分支——两处实现迟早会走偏。
 */
import { reactive } from 'vue'

/** 主题核心（构建时由 index.html 内联进来） */
function core() {
    return typeof window !== 'undefined' && window.__hecateThemeCore ? window.__hecateThemeCore : null
}

/** 默认主题：浅色（保持现有外观不变） */
export const DEFAULT_THEME = 'light'

/** 可选主题（设置页里按这个顺序展示；label 走 i18n） */
export const THEMES = [
    { code: 'light', labelKey: 'theme.light' },
    { code: 'dark', labelKey: 'theme.dark' },
    { code: 'system', labelKey: 'theme.system' },
]

/** 响应式主题状态：pref = 用户选择，resolved = 实际生效 */
const state = reactive({ pref: DEFAULT_THEME, resolved: DEFAULT_THEME })

/** 偏好值 → 解析值（解析规则在 theme-core.js 里） */
export function resolveTheme(pref) {
    const c = core()
    if (!c) return DEFAULT_THEME
    return c.resolve(pref, c.prefersDark())
}

/**
 * 把解析后的主题落到 DOM 上，并通知主进程改窗口底色
 * （无边框窗口在首帧/缩放时露出的就是窗口底色，深色下露白底会很刺眼）。
 */
function apply() {
    const c = core()
    const resolved = c ? c.resolve(state.pref, c.prefersDark()) : DEFAULT_THEME
    state.resolved = resolved
    try {
        const el = document.documentElement
        if (c) c.applyTo(el, resolved)
        else {
            el.setAttribute('data-theme', resolved)
            el.style.colorScheme = resolved
        }
    } catch (e) {
        // 忽略
    }
    try {
        if (window.main && typeof window.main.setWindowBackground === 'function') {
            // 推的是**偏好值 + 解析值**：主进程要存偏好（'system' 也得原样存下来），
            // 窗口底色则按解析值来。
            window.main.setWindowBackground(state.pref, resolved)
        }
    } catch (e) {
        // 主进程不可用时忽略（不影响界面配色）
    }
    return resolved
}

/**
 * 初始化主题（在应用挂载前调用一次）。
 * @returns {string} 实际生效的主题（'light' | 'dark'）
 */
export function initTheme() {
    const c = core()
    state.pref = c ? c.readPref(window.localStorage) : DEFAULT_THEME
    apply()
    try {
        const mq = window.matchMedia('(prefers-color-scheme: dark)')
        const onChange = () => {
            if (state.pref === 'system') apply()
        }
        if (mq.addEventListener) mq.addEventListener('change', onChange)
        else if (mq.addListener) mq.addListener(onChange)
    } catch (e) {
        // 忽略
    }
    return state.resolved
}

/**
 * 切换主题：立即生效并持久化。
 * @param {string} pref 'light' | 'dark' | 'system'
 * @returns {string} 实际生效的主题
 */
export function setTheme(pref) {
    const c = core()
    const next = c ? c.normalizePref(pref) : DEFAULT_THEME
    state.pref = next
    try {
        window.localStorage.setItem(c ? c.STORAGE_KEY : 'hecate.theme', next)
    } catch (e) {
        // 存不了也不影响本次会话
    }
    return apply()
}

/** 当前用户选择的主题（响应式） */
export function currentTheme() {
    return state.pref
}

/** 当前实际生效的主题（响应式，'light' | 'dark'） */
export function resolvedTheme() {
    return state.resolved
}
