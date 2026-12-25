'use strict'
//
// 用户设置（持久化到 Electron 的 userData 目录）
//
// 为什么要有这一层：
//  1. 原来引导节点只能靠环境变量 / hecate.config.json 在**启动前**注入，
//     GUI 用户没法改；这里提供「设置」页面能改的入口。
//  2. 配置文件放在 userData 而不是 exe 同级目录：装到 Program Files 时
//     exe 同级目录不可写，userData 一定是用户可写的。
//
// 生效策略（用户 2026-12-25 选定）：**保存后重启应用生效**。
// 原因是 DHT 是进程内懒创建的共享单例，换引导节点等于换一整个 DHT 实例，
// 在直播过程中重建会打断正在进行的房间。所以这里只做「持久化 + 启动时读取」，
// 不做运行期热切换。
//

const fs = require('fs')
const path = require('path')

/** 配置文件名（放在 userData 下） */
const SETTINGS_FILE = 'hecate.settings.json'

/** 设置项定义：键 -> { key, type, default } */
const FIELDS = {
    bootstrap: { key: 'HECATE_DHT_BOOTSTRAP', type: 'string', default: '' },
    dhtPort: { key: 'HECATE_DHT_PORT', type: 'string', default: '' },
    firewalled: { key: 'HECATE_DHT_FIREWALLED', type: 'bool', default: false },
}

/** @returns {string} 设置文件的绝对路径 */
function settingsPath(app) {
    return path.join(app.getPath('userData'), SETTINGS_FILE)
}

/**
 * 读取设置文件。
 *
 * 关键点：要区分「用户保存过这个键」和「用户从没碰过这个键」。
 * 用户在设置页把引导节点**留空**（= 用默认公网节点）也是一种明确的保存，
 * 它必须能覆盖同目录的 hecate.config.json，所以光看值不够，还要看键在不在。
 *
 * @returns {{values:object, present:object}} values = 归一化后的值；
 *          present[name] = 这个键是否是用户显式保存过的
 */
function readSettingsFile(app) {
    const values = {}
    const present = {}
    for (const name of Object.keys(FIELDS)) {
        values[name] = FIELDS[name].default
        present[name] = false
    }
    try {
        const raw = fs.readFileSync(settingsPath(app), 'utf8')
        const obj = JSON.parse(raw)
        for (const [name, def] of Object.entries(FIELDS)) {
            if (obj && Object.prototype.hasOwnProperty.call(obj, name)) {
                values[name] = normalizeValue(def, obj[name])
                present[name] = true
            }
        }
    } catch (err) {
        // 没有文件 / 读不了 / 解析失败，都用默认值
    }
    return { values, present }
}

/**
 * 读取设置（只取值）。文件不存在或损坏时返回默认值（不抛错）。
 * @returns {object}
 */
function readSettings(app) {
    return readSettingsFile(app).values
}

/**
 * 写入设置（覆盖式）。写之前做一次归一化，避免脏数据进磁盘。
 * @returns {{ok:boolean, error?:string, settings?:object}}
 */
function writeSettings(app, patch) {
    try {
        const cur = readSettings(app)
        const next = {}
        for (const [name, def] of Object.entries(FIELDS)) {
            const raw = patch && Object.prototype.hasOwnProperty.call(patch, name)
                ? patch[name]
                : cur[name]
            next[name] = normalizeValue(def, raw)
        }
        const file = settingsPath(app)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8')
        return { ok: true, settings: next, file }
    } catch (err) {
        return { ok: false, error: err.message }
    }
}

/** 按字段定义归一化一个值 */
function normalizeValue(def, raw) {
    if (def.type === 'bool') {
        if (typeof raw === 'boolean') return raw
        const s = String(raw == null ? '' : raw).trim().toLowerCase()
        return s === '1' || s === 'true' || s === 'yes' || s === 'on'
    }
    if (def.type === 'string') {
        if (raw == null) return def.default
        return String(raw).trim()
    }
    return def.default
}

/**
 * 单点解析：算出每个设置项**本次运行实际生效的值**，以及它的来源。
 *
 * 优先级（从高到低）：
 *  1. external —— 启动时外部注入的环境变量。脚本化调用方明确指定的，
 *                 不该被 GUI 设置页改掉。
 *  2. settings —— 设置页保存过的值。**用户显式留空也算保存过**
 *                 （留空 = 用默认公网节点），所以这里看的是 present 而不是值。
 *  3. config   —— 同目录 hecate.config.json 里的旧配置（老版本唯一的配置途径）。
 *  4. default  —— 内置默认值。
 *
 * @param {object} opts
 * @param {object} opts.saved    设置文件里的值
 * @param {object} opts.present  哪些键是用户显式保存过的
 * @param {object} opts.external 启动时的环境变量
 * @param {object} opts.config   配置文件里的环境变量形式（{HECATE_DHT_BOOTSTRAP: '...'}）
 * @returns {{effective:object, source:object}} source[name] ∈ external/settings/config/default
 */
function resolveSettings(opts) {
    const saved = (opts && opts.saved) || {}
    const present = (opts && opts.present) || {}
    const external = (opts && opts.external) || {}
    const config = (opts && opts.config) || {}

    const effective = {}
    const source = {}
    for (const [name, def] of Object.entries(FIELDS)) {
        let src = 'default'
        let raw
        if (external[def.key] !== undefined) {
            src = 'external'
            raw = external[def.key]
        } else if (present[name]) {
            src = 'settings'
            raw = saved[name]
        } else if (config[def.key] !== undefined) {
            src = 'config'
            raw = config[def.key]
        }
        source[name] = src
        effective[name] =
            def.type === 'bool'
                ? toBool(raw, def.default)
                : raw === undefined || raw === null
                    ? def.default
                    : String(raw).trim()
    }
    return { effective, source }
}

/**
 * 把解析结果写回环境变量。
 *
 * - external / config 来源的**不动**（外部值已经写进 process.env，配置文件也在
 *   loadLocalConfig 里写进去了）。
 * - settings 来源的**覆盖** process.env（哪怕值是空串，表示回到默认值）。
 * - default 来源的**删掉** process.env 里这个键（空值 = 用内置默认）。
 *
 * @param {{effective:object, source:object}} resolution
 * @param {object} env 通常就是 process.env
 */
function applyToEnv(resolution, env) {
    for (const [name, def] of Object.entries(FIELDS)) {
        const src = resolution.source[name]
        if (src === 'external' || src === 'config') continue
        const v = resolution.effective[name]
        if (def.type === 'bool') {
            if (v) env[def.key] = '1'
            else delete env[def.key]
        } else {
            const s = String(v == null ? '' : v).trim()
            if (s) env[def.key] = s
            else delete env[def.key]
        }
    }
}

/** 宽松地转成布尔值 */
function toBool(raw, fallback) {
    if (typeof raw === 'boolean') return raw
    if (raw === undefined || raw === null || raw === '') return fallback
    const s = String(raw).trim().toLowerCase()
    return s === '1' || s === 'true' || s === 'yes' || s === 'on'
}

/**
 * 校验设置值，返回给 UI 的错误列表（空数组表示没问题）。
 *
 * 注意：这里返回的是**结构化错误**（错误码 + 参数），不是写死的中文句子——
 * 界面支持中英双语，文案由渲染层按当前语言翻译（错误码与
 * src/renderer/lib/i18n.js 里的 err.* 一一对应）。
 *
 * @returns {Array<{code:string, value?:string}>}
 */
function validateSettings(settings) {
    const errors = []
    const boot = String((settings && settings.bootstrap) || '').trim()
    if (boot) {
        for (const item of boot.split(',')) {
            const s = item.trim()
            if (!s) continue
            const idx = s.lastIndexOf(':')
            const host = idx > 0 ? s.slice(0, idx) : s
            const port = idx > 0 ? Number.parseInt(s.slice(idx + 1), 10) : 49737
            if (!host) {
                errors.push({ code: 'err.bootstrapHostMissing', value: s })
            } else if (!Number.isFinite(port) || port <= 0 || port > 65535) {
                errors.push({ code: 'err.bootstrapPortInvalid', value: s })
            }
        }
    }
    const port = String((settings && settings.dhtPort) || '').trim()
    if (port) {
        const n = Number.parseInt(port, 10)
        if (!Number.isFinite(n) || n < 0 || n > 65535) {
            errors.push({ code: 'err.dhtPortInvalid' })
        }
    }
    return errors
}

module.exports = {
    FIELDS,
    SETTINGS_FILE,
    settingsPath,
    readSettings,
    readSettingsFile,
    writeSettings,
    resolveSettings,
    applyToEnv,
    validateSettings,
}
