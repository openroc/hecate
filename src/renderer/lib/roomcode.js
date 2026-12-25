//
// 房间码工具
//
// 用户 2026-12-25 选定：**6 位短码**（如 A3F9C2）。
// 之前是 16 字节随机 hex（32 个字符），根本没法口头传达。
//
// 字母表用 Crockford base32：去掉了 I / L / O / U 四个容易看错的字符。
// 32^6 ≈ 10.7 亿种组合，作为房间名够用。
//
// 归一化规则（重要，两端必须一致才能算出同一个 topic）：
//  - 去掉首尾空白与中间的空白
//  - 去掉 `hecate://` 前缀
//  - 形如 6 位纯字母数字的**短码**统一转大写（用户手输大小写不一致时能对上）
//  - 其它长度的房间名**原样保留**（兼容既有的 r1 / g1 / smoke-v6-01 等测试房间）
//  - `#` 之后是房间密钥（secret），**不参与大小写转换**
//
// 注意：主播端与观众端用的是**同一个**归一化函数，
// 所以「主播用 HECATE_ROOM_ID=audpbg、观众手输 audpbg」这种组合也能对上。
//

/** Crockford base32：去掉 I / L / O / U */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** 短码长度 */
export const ROOM_CODE_LENGTH = 6

/** 去掉 hecate:// 前缀 */
function stripScheme(s) {
    return s.replace(/^hecate:\/\//i, '')
}

/**
 * 生成一个随机短码。
 * 用 crypto.getRandomValues：对字母表 32 取模没有偏置（32 是 2 的幂）。
 */
export function randomRoomCode(length = ROOM_CODE_LENGTH) {
    const bytes = new Uint8Array(length)
    if (window.crypto && window.crypto.getRandomValues) {
        window.crypto.getRandomValues(bytes)
    } else {
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = Math.floor(Math.random() * 256)
        }
    }
    let out = ''
    for (const b of bytes) out += ALPHABET[b % ALPHABET.length]
    return out
}

/**
 * 归一化用户输入的房间码。
 * @param {string} raw
 * @returns {string}
 */
export function normalizeRoomInput(raw) {
    let s = String(raw == null ? '' : raw).trim()
    if (!s) return ''
    s = stripScheme(s)
    // 去掉空白（只动名字部分，密钥部分保持原样）
    const hashIdx = s.indexOf('#')
    let name = hashIdx >= 0 ? s.slice(0, hashIdx) : s
    let secret = hashIdx >= 0 ? s.slice(hashIdx + 1) : ''
    name = name.replace(/\s+/g, '')
    // 短码（6 位纯字母数字）统一大写；其它长度保持原样
    if (/^[0-9A-Za-z]{6}$/.test(name)) name = name.toUpperCase()
    return secret ? `${name}#${secret}` : name
}

/** 房间码是否合法（归一化后非空） */
export function isValidRoomCode(raw) {
    const s = normalizeRoomInput(raw)
    const name = s.split('#')[0]
    return name.length > 0
}

/** 分享链接 */
export function roomLink(roomCode) {
    return `hecate://${roomCode}`
}
