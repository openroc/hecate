'use strict'
//
// 生成应用图标文件
//
// 输入：src/renderer/assets/hecate-icon.svg（手写 SVG，唯一的设计源）
// 输出：
//   build/icon.png          512x512，electron-builder 的 win.icon 也可用它
//   build/icon.ico          16/32/48/64/128/256 多尺寸，给 exe 图标用
//   public/favicon.ico      浏览器/窗口标题栏图标
//
// 为什么要自己渲染：Electron 不带 SVG 光栅化工具，第三方依赖又没必要。
// 这里用 Electron 自己的 Chromium 把 SVG 渲染成 PNG，再用 nativeImage 缩放，
// 最后手写 ICO 容器（Vista 以后支持 ICO 内嵌 PNG）。
//
// 用法：npx electron scripts/make-icon.js
//

const fs = require('fs')
const path = require('path')
const { app, BrowserWindow, nativeImage } = require('electron')

const ROOT = path.join(__dirname, '..')
const SVG_PATH = path.join(ROOT, 'src', 'renderer', 'assets', 'hecate-icon.svg')
const BUILD_DIR = path.join(ROOT, 'build')
const PNG_PATH = path.join(BUILD_DIR, 'icon.png')
const ICO_PATH = path.join(BUILD_DIR, 'icon.ico')
const FAVICON_PATH = path.join(ROOT, 'public', 'favicon.ico')

/** ICO 里放的尺寸 */
const ICO_SIZES = [16, 32, 48, 64, 128, 256]

/**
 * 拼一个多尺寸 ICO 容器。
 * 结构：ICONDIR(6) + ICONDIRENTRY(16 x n) + 各图 PNG 数据
 */
function buildIco(images) {
    const count = images.length
    const header = Buffer.alloc(6)
    header.writeUInt16LE(0, 0) // reserved
    header.writeUInt16LE(1, 2) // type = 1 (icon)
    header.writeUInt16LE(count, 4)

    let offset = 6 + count * 16
    const entries = []
    const blobs = []
    for (const img of images) {
        const e = Buffer.alloc(16)
        const dim = img.size >= 256 ? 0 : img.size // 256 记作 0
        e.writeUInt8(dim, 0)
        e.writeUInt8(dim, 1)
        e.writeUInt8(0, 2) // 调色板数
        e.writeUInt8(0, 3) // reserved
        e.writeUInt16LE(1, 4) // color planes
        e.writeUInt16LE(32, 6) // bits per pixel
        e.writeUInt32LE(img.buffer.length, 8)
        e.writeUInt32LE(offset, 12)
        offset += img.buffer.length
        entries.push(e)
        blobs.push(img.buffer)
    }
    return Buffer.concat([header, ...entries, ...blobs])
}

async function renderSvg() {
    const svg = fs.readFileSync(SVG_PATH, 'utf8')
    const html =
        '<!doctype html><html><head><meta charset="utf-8">' +
        '<style>html,body{margin:0;padding:0;width:512px;height:512px;' +
        'background:transparent;overflow:hidden}svg{display:block}</style>' +
        `</head><body>${svg}</body></html>`

    const win = new BrowserWindow({
        width: 512,
        height: 512,
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        webPreferences: { offscreen: false },
    })
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    // 等一帧，确保 SVG 已经画出来
    await new Promise((resolve) => setTimeout(resolve, 400))
    // 注意：透明窗口上带裁剪矩形地 capturePage 会抛 UnknownVizError，
    // 直接整窗截图即可（窗口本来就是 512x512）。
    const image = await win.webContents.capturePage()
    const png = image.toPNG()
    win.destroy()
    return png
}

app.whenReady().then(async () => {
    try {
        const png512 = await renderSvg()
        fs.mkdirSync(BUILD_DIR, { recursive: true })
        fs.writeFileSync(PNG_PATH, png512)
        console.log(`wrote ${PNG_PATH} (${png512.length} B)`)

        const base = nativeImage.createFromBuffer(png512)
        const images = ICO_SIZES.map((size) => ({
            size,
            buffer: size === 512 ? png512 : base.resize({ width: size, height: size }).toPNG(),
        }))
        const ico = buildIco(images)
        fs.writeFileSync(ICO_PATH, ico)
        console.log(`wrote ${ICO_PATH} (${ico.length} B, sizes=${ICO_SIZES.join('/')})`)

        fs.mkdirSync(path.dirname(FAVICON_PATH), { recursive: true })
        fs.writeFileSync(FAVICON_PATH, ico)
        console.log(`wrote ${FAVICON_PATH} (${ico.length} B)`)
    } catch (err) {
        console.error('make-icon failed:', err)
        app.exit(1)
        return
    }
    app.exit(0)
})
