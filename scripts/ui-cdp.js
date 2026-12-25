'use strict'
//
// UI 检查脚本：用 CDP 驱动 hecate-app 的窗口
//
// 做的事：
//  - dump：读 .app 的渲染文本（可选择性地只看某个选择器）。
//    选择器没有匹配到元素就直接报错退出；确实允许缺失时写 "optional": true。
//  - expect：断言一个表达式成立，不成立就报错退出（用来防「选择器写错却静默通过」）。
//  - click：按可见文本点击一个按钮
//  - clickSel：按 CSS 选择器点击
//  - fill：往 input 里填值
//  - wait：等一段时间（毫秒）
//  - shot：截图存 PNG
//  - eval：在页面里执行一段表达式
//  - box：取某个元素的盒模型几何 + display / visibility / z-index
//
// 前提：目标实例带 --remote-debugging-port=<port> 启动。
//
// 用法：
//   node scripts\ui-cdp.js <port> <outPrefix> '<stepsJSON>'
//   node scripts\ui-cdp.js <port> <outPrefix> '@steps.json'
//   例：node scripts\ui-cdp.js 9361 H:\out\pub '[{"dump":".app"},{"clickText":"创建直播间"}]'
//

const http = require('http')
const fs = require('fs')
const path = require('path')
const WebSocket = require('ws')

function getJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let body = ''
            res.on('data', (c) => (body += c))
            res.on('end', () => {
                try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
            })
        }).on('error', reject)
    })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
    const port = process.argv[2]
    const outPrefix = process.argv[3] || 'ui'
    const stepsArg = process.argv[4] || '[]'
    const steps = stepsArg.startsWith('@')
        ? JSON.parse(fs.readFileSync(stepsArg.slice(1), 'utf8'))
        : JSON.parse(stepsArg)

    const list = await getJson(`http://127.0.0.1:${port}/json/list`)
    const page =
        list.find((t) => t.type === 'page' && /index\.html/.test(t.url)) ||
        list.find((t) => t.type === 'page')
    if (!page) throw new Error('找不到 page target: ' + JSON.stringify(list.map((t) => t.type + ' ' + t.url)))

    const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 256 * 1024 * 1024 })
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej) })

    let id = 0
    const pending = new Map()
    ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString())
        if (msg.method === 'Runtime.consoleAPICalled') {
            const args = (msg.params.args || [])
                .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type))
                .join(' ')
            console.log(`[console:${msg.params.type}] ${args}`)
            return
        }
        if (msg.method === 'Runtime.exceptionThrown') {
            const d = msg.params.exceptionDetails
            console.log(`[exception] ${d.exception ? d.exception.description : d.text}`)
            return
        }
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id)
            pending.delete(msg.id)
            if (msg.error) reject(new Error(JSON.stringify(msg.error)))
            else resolve(msg.result)
        }
    })
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const mid = ++id
            pending.set(mid, { resolve, reject })
            ws.send(JSON.stringify({ id: mid, method, params }))
        })

    const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', {
            expression,
            returnByValue: true,
            awaitPromise: true,
        })
        if (r.exceptionDetails) {
            const d = r.exceptionDetails
            throw new Error(
                'eval 出错: ' +
                    (d.exception && d.exception.description ? d.exception.description : d.text)
            )
        }
        return r.result ? r.result.value : undefined
    }

    // dump：读某个选择器的渲染文本。
    // 选择器没有匹配到元素时**直接报错**——以前这里只打印 "(no element X)" 就继续往下跑，
    // 于是「选择器写错」和「元素真的不存在」在日志里长得一模一样，回归脚本就静默失效了。
    // 确实允许缺失的地方，用步骤里的 "optional": true 显式声明。
    const dump = async (selector, optional) => {
        const sel = selector || '.app'
        const expr = `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? el.innerText.trim() : null; })()`
        const text = await evaluate(expr)
        console.log(`--- 渲染文本 [${sel}] ---`)
        if (text === null || text === undefined) {
            if (optional) {
                console.log(`(选择器无匹配: ${sel})`)
                return ''
            }
            throw new Error('选择器无匹配: ' + sel)
        }
        console.log(text)
        return text
    }

    // expect：断言页面上某个表达式成立，不成立就报错退出
    const expect = async (spec) => {
        const expr = typeof spec === 'string' ? spec : spec.expr
        const desc = (typeof spec === 'string' ? '' : spec.desc) || expr
        const v = await evaluate(expr)
        const ok = !!v
        console.log(`[expect] ${ok ? 'OK  ' : 'FAIL'} ${desc}${ok ? '' : ' -> ' + JSON.stringify(v)}`)
        if (!ok) throw new Error('断言不成立: ' + desc)
        return v
    }

    const clickText = async (text) => {
        const expr = `(() => {
            const nodes = Array.from(document.querySelectorAll('button, .role-card, .switch'));
            const hit = nodes.find((n) => (n.innerText || '').trim().includes(${JSON.stringify(text)}));
            if (!hit) return 'NOT_FOUND:' + ${JSON.stringify(text)};
            hit.click();
            return 'CLICKED:' + (hit.innerText || '').trim();
        })()`
        const r = await evaluate(expr)
        console.log(`[click] ${text} -> ${r}`)
        if (String(r).startsWith('NOT_FOUND')) throw new Error('点不到元素: ' + text)
        return r
    }

    const fill = async (selector, value) => {
        const expr = `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return 'NOT_FOUND';
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(el, ${JSON.stringify(value)});
            el.dispatchEvent(new Event('input', { bubbles: true }));
            return 'OK:' + el.value;
        })()`
        const r = await evaluate(expr)
        console.log(`[fill] ${selector} = ${r}`)
        return r
    }

    const clickSel = async (selector) => {
        const expr = `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return 'NOT_FOUND';
            el.click();
            return 'CLICKED:' + (el.getAttribute('title') || el.innerText || '');
        })()`
        const r = await evaluate(expr)
        console.log(`[clickSel] ${selector} -> ${r}`)
        if (String(r).startsWith('NOT_FOUND')) throw new Error('找不到元素: ' + selector)
        return r
    }

    const box = async (selector) => {
        const expr = `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return 'NOT_FOUND';
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return JSON.stringify({ top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height), display: cs.display, visible: cs.visibility, z: cs.zIndex });
        })()`
        const r = await evaluate(expr)
        console.log(`[box] ${selector} = ${r}`)
        return r
    }

    const shot = async (name) => {
        const r = await send('Page.captureScreenshot', { format: 'png' })
        const file = path.join(outPrefix + '-' + name + '.png')
        fs.writeFileSync(file, Buffer.from(r.data, 'base64'))
        console.log(`[shot] ${file}`)
        return file
    }

    // 模拟系统偏好（prefers-color-scheme），用来验证「跟随系统」这一档
    const emulateMedia = async (spec) => {
        const features = []
        if (spec && spec.colorScheme) {
            features.push({ name: 'prefers-color-scheme', value: spec.colorScheme })
        }
        await send('Emulation.setEmulatedMedia', { features })
        console.log(`[emulateMedia] prefers-color-scheme = ${(spec && spec.colorScheme) || 'reset'}`)
    }

    await send('Page.enable')
    await send('Runtime.enable')

    for (const step of steps) {
        if (step.dump !== undefined) await dump(step.dump, step.optional)
        else if (step.expect !== undefined) await expect(step.expect)
        else if (step.clickText) await clickText(step.clickText)
        else if (step.clickSel) await clickSel(step.clickSel)
        else if (step.box) await box(step.box)
        else if (step.fill) await fill(step.fill.selector, step.fill.value)
        else if (step.wait) await sleep(step.wait)
        else if (step.shot) await shot(step.shot)
        else if (step.emulateMedia) await emulateMedia(step.emulateMedia)
        else if (step.eval) console.log('[eval]', await evaluate(step.eval))
    }

    ws.close()
}

main().catch((e) => {
    console.error('FAILED:', e.message)
    process.exit(1)
})
