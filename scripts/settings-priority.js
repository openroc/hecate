//
// 设置优先级验证
//
// 验证「单点解析 resolveSettings + applyToEnv」的行为：
//   1. 什么都没有            -> default（引导节点空 = 默认公网）
//   2. 设置页显式留空 + 有 hecate.config.json -> settings（留空必须能盖住配置文件）
//   3. 设置页有值 + 有 hecate.config.json      -> settings
//   4. 外部环境变量 + 设置页有值               -> external（脚本化调用方优先）
//   5. firewalled=false + 配置文件里是 1        -> settings（false 也算显式保存）
//
// 用法：node scripts/settings-priority.js
//

'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')

const settings = require('../src/main/settings.js')

let failures = 0

function check(label, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected)
    if (!ok) failures++
    console.log(
        `${ok ? 'PASS' : 'FAIL'}  ${label}\n        实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`
    )
}

/** 建一个临时 userData 目录当应用目录 */
function fakeApp(dir) {
    return { getPath: () => dir }
}

/**
 * 模拟一次启动：
 *  - settings 文件内容（对象或 null = 不存在）
 *  - 配置文件里的值（对象）
 *  - 外部环境变量（对象）
 */
function runBoot({ saved, config, external }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hecate-set-'))
    if (saved) {
        fs.writeFileSync(
            path.join(dir, settings.SETTINGS_FILE),
            JSON.stringify(saved, null, 2) + '\n',
            'utf8'
        )
    }

    // 主进程里的顺序：先读配置文件写进 process.env，再按优先级解析
    const env = Object.assign({}, external)
    const configEnv = {}
    for (const [k, v] of Object.entries(config || {})) {
        if (env[k] === undefined) {
            env[k] = String(v)
            configEnv[k] = String(v)
        }
    }

    const file = settings.readSettingsFile(fakeApp(dir))
    const resolution = settings.resolveSettings({
        saved: file.values,
        present: file.present,
        external: external || {},
        config: configEnv,
    })
    settings.applyToEnv(resolution, env)

    const out = {
        source: resolution.source,
        effective: resolution.effective,
        envBootstrap: env.HECATE_DHT_BOOTSTRAP,
        envFirewalled: env.HECATE_DHT_FIREWALLED,
    }
    fs.rmSync(dir, { recursive: true, force: true })
    return out
}

// 1. 什么都没有
{
    const r = runBoot({ saved: null, config: {}, external: {} })
    check('1 空配置 -> 来源 default', r.source.bootstrap, 'default')
    check('1 空配置 -> 引导节点为空（=默认公网）', r.effective.bootstrap, '')
    check('1 空配置 -> 环境变量里没有 bootstrap', r.envBootstrap, undefined)
}

// 2. 设置页显式留空，配置文件里有自建节点
{
    const r = runBoot({
        saved: { bootstrap: '', dhtPort: '', firewalled: false },
        config: { HECATE_DHT_BOOTSTRAP: '192.168.3.52:49737' },
        external: {},
    })
    check('2 留空能盖住配置文件 -> 来源 settings', r.source.bootstrap, 'settings')
    check('2 留空能盖住配置文件 -> 生效值为空', r.effective.bootstrap, '')
    check('2 留空能盖住配置文件 -> 环境变量被清掉', r.envBootstrap, undefined)
}

// 3. 设置页有值
{
    const r = runBoot({
        saved: { bootstrap: '10.0.0.1:1234', dhtPort: '', firewalled: false },
        config: { HECATE_DHT_BOOTSTRAP: '192.168.3.52:49737' },
        external: {},
    })
    check('3 设置页优先于配置文件 -> 生效值', r.effective.bootstrap, '10.0.0.1:1234')
    check('3 设置页优先于配置文件 -> 环境变量', r.envBootstrap, '10.0.0.1:1234')
}

// 4. 外部环境变量优先
{
    const r = runBoot({
        saved: { bootstrap: '10.0.0.1:1234', dhtPort: '', firewalled: false },
        config: {},
        external: { HECATE_DHT_BOOTSTRAP: '9.9.9.9:1111' },
    })
    check('4 外部环境变量优先 -> 来源 external', r.source.bootstrap, 'external')
    check('4 外部环境变量优先 -> 生效值', r.effective.bootstrap, '9.9.9.9:1111')
    check('4 外部环境变量优先 -> 环境变量没被改', r.envBootstrap, '9.9.9.9:1111')
}

// 5. firewalled=false 也要能盖住配置文件里的 1
{
    const r = runBoot({
        saved: { bootstrap: '', dhtPort: '', firewalled: false },
        config: { HECATE_DHT_FIREWALLED: '1' },
        external: {},
    })
    check('5 firewalled=false 覆盖配置 -> 来源 settings', r.source.firewalled, 'settings')
    check('5 firewalled=false 覆盖配置 -> 生效值 false', r.effective.firewalled, false)
    check('5 firewalled=false 覆盖配置 -> 环境变量被清掉', r.envFirewalled, undefined)
}

// 6. 只在配置文件里有值（设置页从没保存过）-> config
{
    const r = runBoot({
        saved: null,
        config: { HECATE_DHT_BOOTSTRAP: '192.168.3.52:49737' },
        external: {},
    })
    check('6 只有配置文件 -> 来源 config', r.source.bootstrap, 'config')
    check('6 只有配置文件 -> 生效值', r.effective.bootstrap, '192.168.3.52:49737')
    check('6 只有配置文件 -> 环境变量保留', r.envBootstrap, '192.168.3.52:49737')
}

// 7. 端口项同理
{
    const r = runBoot({
        saved: { bootstrap: '', dhtPort: '', firewalled: false },
        config: { HECATE_DHT_PORT: '49755' },
        external: {},
    })
    check('7 端口留空覆盖配置 -> 来源 settings', r.source.dhtPort, 'settings')
    check('7 端口留空覆盖配置 -> 生效值自动', r.effective.dhtPort, '')
}

console.log(failures ? `\n${failures} 项未通过` : '\n全部通过')
process.exit(failures ? 1 : 0)
