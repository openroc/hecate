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

check('单帧往返', () => {
  const p = new FrameParser()
  const payload = Buffer.from('hello-p2p')
  p.push(encodeFrame(FRAME_MEDIA, payload))
  assert.strictEqual(p.frames.length, 1)
  assert.strictEqual(p.frames[0].type, FRAME_MEDIA)
  assert.strictEqual(p.frames[0].payload.toString(), 'hello-p2p')
})

check('两帧合并在一次 data 事件里', () => {
  const p = new FrameParser()
  const buf = Buffer.concat([
    encodeFrame(FRAME_MEDIA, Buffer.from('aaaa')),
    encodeFrame(FRAME_MEDIA, Buffer.from('bbbb')),
  ])
  p.push(buf)
  assert.strictEqual(p.frames.length, 2)
  assert.strictEqual(p.frames[0].payload.toString(), 'aaaa')
  assert.strictEqual(p.frames[1].payload.toString(), 'bbbb')
})

check('一帧被切成 3 段到达', () => {
  const p = new FrameParser()
  const frame = encodeFrame(FRAME_MEDIA, Buffer.from('0123456789'))
  p.push(frame.subarray(0, 2))
  assert.strictEqual(p.frames.length, 0)
  p.push(frame.subarray(2, 7))
  assert.strictEqual(p.frames.length, 0)
  p.push(frame.subarray(7))
  assert.strictEqual(p.frames.length, 1)
  assert.strictEqual(p.frames[0].payload.toString(), '0123456789')
})

check('随机切分 100 帧仍全部还原', () => {
  const payloads = []
  for (let i = 0; i < 100; i++) {
    const b = Buffer.alloc(1 + (i % 37))
    for (let j = 0; j < b.length; j++) b[j] = (i + j) & 0xff
    payloads.push(b)
  }
  const stream = Buffer.concat(payloads.map((b) => encodeFrame(FRAME_MEDIA, b)))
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
  p.push(encodeFrame(FRAME_MEDIA, Buffer.alloc(0)))
  assert.strictEqual(p.frames.length, 1)
  assert.strictEqual(p.frames[0].payload.length, 0)
})

check('push 只返回新增帧（不重复消费历史帧）', () => {
  // 曾经的真实 bug：push 返回累积数组，接收端把旧帧重复 emit，
  // 导致收到的字节被成倍放大。
  const p = new FrameParser()
  const seen = []
  const feed = (buf) => {
    for (const f of p.push(buf)) seen.push(f.payload.toString())
  }
  feed(encodeFrame(FRAME_MEDIA, Buffer.from('one')))
  feed(encodeFrame(FRAME_MEDIA, Buffer.from('two')))
  feed(Buffer.concat([
    encodeFrame(FRAME_MEDIA, Buffer.from('three')),
    encodeFrame(FRAME_MEDIA, Buffer.from('four')),
  ]))
  assert.deepStrictEqual(seen, ['one', 'two', 'three', 'four'])
})

console.log(`[frame] 全部通过（${passed} 项）`)
