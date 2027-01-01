'use strict'
//
// 帧协议单元测试：验证长度前缀帧在「合并写」「拆开写」下都能正确还原。
// 不涉及网络，纯本地。
//
//   node scripts/p2p-frame-test.js
//

const assert = require('assert')
const { encodeFrame, FrameParser, FRAME_MEDIA } = require('../src/main/p2p')

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`  ok - ${name}`)
}

console.log('[frame] 帧协议测试')

// FrameParser.push() 返回**本次新增**的帧数组（不再有 p.frames 累积数组）。
// 帧头是 14 字节：type(1) + flags(1) + seq(8) + len(4)，
// encodeFrame(type, flags, seq, payload) —— seq 与媒体层的包序号同一体系，
// 解析后必须原样还原。
let seq = 0
function media(payload, flags = 0, s = ++seq) {
  return encodeFrame(FRAME_MEDIA, flags, s, payload)
}

check('单帧往返', () => {
  const p = new FrameParser()
  const payload = Buffer.from('hello-p2p')
  const frames = p.push(media(payload))
  assert.strictEqual(frames.length, 1)
  assert.strictEqual(frames[0].type, FRAME_MEDIA)
  assert.strictEqual(frames[0].payload.toString(), 'hello-p2p')
})

check('帧头的 seq 原样还原', () => {
  const p = new FrameParser()
  const frames = p.push(encodeFrame(FRAME_MEDIA, 0, 42, Buffer.from('x')))
  assert.strictEqual(frames.length, 1)
  assert.strictEqual(Number(frames[0].seq), 42)
})

check('帧头的 flags 原样还原', () => {
  const p = new FrameParser()
  const frames = p.push(encodeFrame(FRAME_MEDIA, 0x01, 7, Buffer.from('x')))
  assert.strictEqual(frames.length, 1)
  assert.strictEqual(frames[0].flags, 0x01)
})

check('两帧合并在一次 data 事件里', () => {
  const p = new FrameParser()
  const buf = Buffer.concat([
    media(Buffer.from('aaaa')),
    media(Buffer.from('bbbb')),
  ])
  const frames = p.push(buf)
  assert.strictEqual(frames.length, 2)
  assert.strictEqual(frames[0].payload.toString(), 'aaaa')
  assert.strictEqual(frames[1].payload.toString(), 'bbbb')
})

check('一帧被切成 3 段到达', () => {
  const p = new FrameParser()
  const frame = media(Buffer.from('0123456789'))
  assert.strictEqual(p.push(frame.subarray(0, 2)).length, 0)
  assert.strictEqual(p.push(frame.subarray(2, 7)).length, 0)
  const frames = p.push(frame.subarray(7))
  assert.strictEqual(frames.length, 1)
  assert.strictEqual(frames[0].payload.toString(), '0123456789')
})

check('随机切分 100 帧仍全部还原', () => {
  const payloads = []
  for (let i = 0; i < 100; i++) {
    const b = Buffer.alloc(1 + (i % 37))
    for (let j = 0; j < b.length; j++) b[j] = (i + j) & 0xff
    payloads.push(b)
  }
  const stream = Buffer.concat(payloads.map((b) => media(b)))
  const p = new FrameParser()
  const got = []
  // 随机切点
  let off = 0
  while (off < stream.length) {
    const size = 1 + Math.floor(Math.random() * 97)
    for (const f of p.push(stream.subarray(off, Math.min(off + size, stream.length)))) {
      got.push(f.payload)
    }
    off += size
  }
  assert.strictEqual(got.length, 100)
  for (let i = 0; i < 100; i++) {
    assert.ok(got[i].equals(payloads[i]), `第 ${i} 帧不一致`)
  }
})

check('空负载帧可解析', () => {
  const p = new FrameParser()
  const frames = p.push(media(Buffer.alloc(0)))
  assert.strictEqual(frames.length, 1)
  assert.strictEqual(frames[0].payload.length, 0)
})

check('push 只返回新增帧（不重复消费历史帧）', () => {
  // 曾经的真实 bug：push 返回累积数组，接收端把旧帧重复 emit，
  // 导致收到的字节被成倍放大。
  const p = new FrameParser()
  const seen = []
  const feed = (buf) => {
    for (const f of p.push(buf)) seen.push(f.payload.toString())
  }
  feed(media(Buffer.from('one')))
  feed(media(Buffer.from('two')))
  feed(Buffer.concat([
    media(Buffer.from('three')),
    media(Buffer.from('four')),
  ]))
  assert.deepStrictEqual(seen, ['one', 'two', 'three', 'four'])
})

console.log(`[frame] 全部通过（${passed} 项）`)
