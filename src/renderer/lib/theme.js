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
 */
import { reactive } from 'vue'

/** localStorage 里的键 */
const STORAGE_KEY = 'hecate.theme'

/** 默认主题：浅色（保持现有外观不变） */
export const DEFAULT_THEME = 'light'

/** 可选主题（设置页里按这个顺序展示；label 走 i18n） */
export const THEMES = [
    { code: 'light', labelKey: 'theme.light' },
    { code: 'dark', labelKey: 'theme.dark' },
    { code: 'system', labelKey: 'theme.system' },
]

const VALID = new Set(THEMES.map((x) => x.code))

/** 响应式主题状态：pref = 用户选择，resolved = 实际生效 */
const state = reactive({ pref: DEFAULT_THEME, resolved: DEFAULT_THEME })

/** 系统是不是深色（prefers-color-scheme） */
function systemPrefersDark() {
    try {
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    } catch (e) {
        // 老环境不支持 matchMedia：按浅色处理
        return false
    }
}

/** 读出已保存的主题（没有保存记录 / 值非法 → 默认浅色） */
function readStoredTheme() {
    try {
        const v = window.localStorage.getItem(STORAGE_KEY)
        if (v && VALID.has(v)) return v
    } catch (e) {
        // 隐私模式 / 存储不可用：忽略，用默认主题
    }
    return DEFAULT_THEME
}

/** 偏好值 → 解析值 */
export function resolveTheme(pref) {
    if (pref === 'dark') return 'dark'
    if (pref === 'system') return systemPrefersDark() ? 'dark' : 'light'
    return 'light'
}

/**
 * 把解析后的主题落到 DOM 上，并通知主进程改窗口底色
 * （无边框窗口在首帧/缩放时露出的就是窗口底色，深色下露白底会很刺眼）。
 */
function apply() {
    const resolved = resolveTheme(state.pref)
    state.resolved = resolved
    try {
        const el = document.documentElement
        el.setAttribute('data-theme', resolved)
        // 让原生控件（滚动条、表单）也跟着换配色
        el.style.colorScheme = resolved
    } catch (e) {
        // 忽略
    }
    try {
        if (window.main && typeof window.main.setWindowBackground === 'function') {
            window.main.setWindowBackground(resolved)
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
    state.pref = readStoredTheme()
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
    const next = VALID.has(pref) ? pref : DEFAULT_THEME
    state.pref = next
    try {
        window.localStorage.setItem(STORAGE_KEY, next)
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
