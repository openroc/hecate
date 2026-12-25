'use strict'
//
// 主题解析「单一真源」自测。
//
// 背景：主题解析曾经有两份实现——index.html 的内联脚本一份，src/renderer/lib/theme.js 一份。
// 两份各写各的，久了必然走偏（review 里就是这么发现问题的）。
// 现在只有一份：src/renderer/lib/theme-core.js（经典脚本，构建时原样内联进 index.html）。
//
// 这个脚本检查三件事：
//  1. theme-core.js 的解析结果是对的（9 种组合：3 个偏好 × 深/浅系统）；
//  2. index.html 的首帧预置脚本用的是 theme-core，而不是自己再实现一遍；
//  3. theme.js 只是调用 theme-core，没有自己那套分支；
//  4. 如果 dist/index.html 在（构建过），确认构建产物里真的内联了核心、且没有残留注入标记。
//
// 用法：node scripts\theme-core-check.js
// 退出码：0 = 通过；1 = 有问题。

const fs = require('fs')
const path = require('path')
const vm = require('vm')

const ROOT = path.resolve(__dirname, '..')
const CORE_FILE = path.join(ROOT, 'src', 'renderer', 'lib', 'theme-core.js')
const INDEX_FILE = path.join(ROOT, 'index.html')
const THEME_JS = path.join(ROOT, 'src', 'renderer', 'lib', 'theme.js')
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html')

let failed = 0
function must(cond, msg) {
    if (cond) console.log('OK   ' + msg)
    else {
        console.error('FAIL ' + msg)
        failed++
    }
}

/** 造一个假的浏览器环境，跑 theme-core.js */
function loadCore(prefersDark) {
    const sandbox = {
        window: {
            matchMedia: (q) => ({ matches: q.includes('dark') ? !!prefersDark : false }),
        },
    }
    sandbox.window.window = sandbox.window
    vm.createContext(sandbox)
    vm.runInContext(fs.readFileSync(CORE_FILE, 'utf8'), sandbox, { filename: CORE_FILE })
    return sandbox.window.__hecateThemeCore
}

/** 从 index.html 里取出首帧预置脚本（<head> 里最后一段内联脚本） */
function extractBootstrap(html) {
    const scripts = []
    const re = /<script>([\s\S]*?)<\/script>/g
    let m
    while ((m = re.exec(html))) scripts.push(m[1])
    if (!scripts.length) throw new Error('index.html 里没有内联脚本')
    // 最后一段就是首帧预置脚本（核心是插件注入的，不在 index.html 源文件里）
    return scripts[scripts.length - 1]
}

/** 跑 index.html 的首帧预置脚本，返回它写到 <html> 上的东西 */
function runBootstrap(code, pref, prefersDark, core) {
    const el = { attrs: {}, style: {} }
    const doc = {
        documentElement: {
            setAttribute: (k, v) => { el.attrs[k] = v },
            style: el.style,
        },
    }
    const store = { value: pref }
    const win = {
        localStorage: {
            getItem: () => store.value,
            setItem: (k, v) => { store.value = v },
        },
        matchMedia: (q) => ({ matches: q.includes('dark') ? !!prefersDark : false }),
        // 首帧脚本依赖的核心（真实运行时由 vite 插件内联进来）
        __hecateThemeCore: core,
    }
    win.window = win
    const sandbox = { document: doc, window: win }
    vm.createContext(sandbox)
    vm.runInContext(code, sandbox, { filename: 'index.html#bootstrap' })
    return el
}

// 1) 核心的解析结果
const coreDark = loadCore(true)
const coreLight = loadCore(false)
must(coreDark.resolve('light') === 'light', "resolve('light') = light")
must(coreDark.resolve('dark') === 'dark', "resolve('dark') = dark")
must(coreDark.resolve('system') === 'dark', "resolve('system') 在系统深色时 = dark")
must(coreLight.resolve('system') === 'light', "resolve('system') 在系统浅色时 = light")
must(coreDark.resolve('system', false) === 'light', "resolve('system', false) = light（显式指定系统偏好）")
must(coreDark.resolve('bogus') === 'light', "resolve('bogus') 回落 light")
must(coreDark.normalizePref('bogus') === 'light', "normalizePref('bogus') = light")
must(coreDark.normalizePref('system') === 'system', "normalizePref('system') = system")
must(coreDark.STORAGE_KEY === 'hecate.theme', 'localStorage 键是 hecate.theme')
must(coreDark.readPref({ getItem: () => 'dark' }) === 'dark', "readPref 读出 'dark'")
must(coreDark.readPref({ getItem: () => 'bogus' }) === 'light', "readPref 对非法值回落 'light'")
must(coreDark.readPref(null) === 'light', 'readPref 在没有存储时回落 light')

// 2) index.html 的首帧脚本用的是核心
const html = fs.readFileSync(INDEX_FILE, 'utf8')
must(html.includes('<!--hecate:theme-core-->'), 'index.html 里有主题核心注入点')
const bootstrap = extractBootstrap(html)
must(bootstrap.includes('__hecateThemeCore'), '首帧脚本调用 window.__hecateThemeCore')
must(!/prefers-color-scheme/.test(bootstrap), '首帧脚本不再自己解析 prefers-color-scheme')
must(!/data-theme/.test(bootstrap.replace(/'data-theme'/g, '')) || bootstrap.includes('applyTo'), '首帧脚本通过核心落 data-theme')

const b1 = runBootstrap(bootstrap, 'dark', false, coreDark)
must(b1.attrs['data-theme'] === 'dark', '首帧脚本：偏好 dark → data-theme=dark')
const b2 = runBootstrap(bootstrap, 'light', true, coreLight)
must(b2.attrs['data-theme'] === 'light', '首帧脚本：偏好 light → data-theme=light')
const b3 = runBootstrap(bootstrap, 'system', true, coreDark)
must(b3.attrs['data-theme'] === 'dark', '首帧脚本：偏好 system + 系统深色 → data-theme=dark')
const b4 = runBootstrap(bootstrap, 'system', false, coreLight)
must(b4.attrs['data-theme'] === 'light', '首帧脚本：偏好 system + 系统浅色 → data-theme=light')
const b5 = runBootstrap(bootstrap, null, true, coreDark)
must(b5.attrs['data-theme'] === 'light', '首帧脚本：没有保存记录 → data-theme=light（与渲染层默认一致）')

// 3) theme.js 只调用核心，没有自己那套分支
const themeJs = fs.readFileSync(THEME_JS, 'utf8')
must(!/===\s*'dark'/.test(themeJs), "theme.js 里没有自己的 'dark' 分支")
must(!/\?\s*'dark'/.test(themeJs), "theme.js 里没有自己的 'dark' 三元分支")
must(!/===\s*'system'\s*\?/.test(themeJs), "theme.js 里没有自己的 'system' 解析分支")
must(themeJs.includes('__hecateThemeCore'), 'theme.js 使用 window.__hecateThemeCore')
must(/\.resolve\(/.test(themeJs), 'theme.js 通过核心解析主题')

// 4) 构建产物（如果构建过）
if (fs.existsSync(DIST_INDEX)) {
    const dist = fs.readFileSync(DIST_INDEX, 'utf8')
    must(dist.includes('__hecateThemeCore'), 'dist/index.html 里已内联主题核心')
    must(!dist.includes('<!--hecate:theme-core-->'), 'dist/index.html 里没有残留注入标记')
    const coreSrc = fs.readFileSync(CORE_FILE, 'utf8')
    must(dist.includes(coreSrc.trim().slice(0, 200)), 'dist/index.html 里的核心是原样内联的')
} else {
    console.log('跳过 dist 检查（还没构建）')
}

if (failed) {
    console.error(`FAILED: ${failed} 项不通过`)
    process.exit(1)
}
console.log('ALL OK: 主题解析只有一份实现，且行为正确')
