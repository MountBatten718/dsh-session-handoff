// truncateText 单测（纯 Node：node --test）。
//
// 规格（P1-7）：按 UTF-8 字节截断，超限时保留 头部 + 尾部，中间插入明确的省略标记；
// 返回值必须 ≤ maxBytes；maxBytes 非法/≤0 时原样返回；不切碎多字节字符。
// 这个函数是 `lib/llm.mjs` 里 `maxInputChars` 对"会话记忆 facts"生效的唯一手段。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { truncateText } from '../lib/summary.mjs'

const bytes = (text) => Buffer.byteLength(text, 'utf8')

test('truncateText：没超限 → 原样返回（一个字节都不改）', () => {
  assert.equal(truncateText('hello', 5), 'hello', '恰好等于上限也原样返回')
  assert.equal(truncateText('hello', 100), 'hello')
  assert.equal(truncateText('', 10), '')
})

test('truncateText：非法 maxBytes（0 / 负数 / NaN / Infinity / undefined / 字符串）→ 原样返回', () => {
  const text = 'x'.repeat(1000)
  assert.equal(truncateText(text, 0), text)
  assert.equal(truncateText(text, -1), text)
  assert.equal(truncateText(text, Number.NaN), text)
  assert.equal(truncateText(text, Number.POSITIVE_INFINITY), text)
  assert.equal(truncateText(text, undefined), text)
  assert.equal(truncateText(text, '100'), text)
})

test('truncateText：超限 → 头尾都保留 + 明确省略标记，且严格 ≤ maxBytes', () => {
  const head = 'HEAD-' + 'a'.repeat(400)
  const tail = 'b'.repeat(400) + '-TAIL'
  const text = `${head}${tail}`
  const maxBytes = 200
  const result = truncateText(text, maxBytes)

  assert.ok(bytes(result) <= maxBytes, `结果 ${bytes(result)} 字节必须 ≤ ${maxBytes}`)
  assert.match(result, /…（中间省略 \d+ 字节）…/, '必须有明确的省略标记，不能让人以为内容完整')
  assert.ok(result.startsWith('HEAD-'), '头部要保留（开头通常是需求原文）')
  assert.ok(result.endsWith('-TAIL'), '尾部要保留（最新状态/下一步往往在尾部）')
  assert.ok(result.length < text.length)
  // 省略量自洽：原字节 − 保留字节 = 标记里写的数字
  const omitted = Number(/中间省略 (\d+) 字节/.exec(result)[1])
  const withoutMarker = result.replace(/\n…（中间省略 \d+ 字节）…\n/, '')
  assert.equal(omitted, bytes(text) - bytes(withoutMarker))
})

test('truncateText：中文多字节 —— 不切碎字符、结果是合法 UTF-8', () => {
  const text = '会'.repeat(1000) // 3000 字节
  const maxBytes = 101 // 故意取非 3 的倍数
  const result = truncateText(text, maxBytes)

  assert.ok(bytes(result) <= maxBytes, `${bytes(result)} ≤ ${maxBytes}`)
  assert.match(result, /中间省略 \d+ 字节/)
  // 没有替换字符（U+FFFD），且重新编解码完全一致 = 没有截出半个码点
  assert.equal(result.includes('\uFFFD'), false, '不能把多字节字符切碎')
  assert.equal(Buffer.from(result, 'utf8').toString('utf8'), result)
})

test('truncateText：UTF-8 字节口径（不是 UTF-16 字符数）', () => {
  const text = '汉'.repeat(100) // 每字 3 字节 = 300 字节，但 .length = 100
  const result = truncateText(text, 150)
  assert.ok(bytes(result) <= 150)
  assert.ok(bytes(result) > 100, '按字节算预算，不是按 .length 截一半')
  assert.equal(result.includes('\uFFFD'), false)
})

test('truncateText：预算小到装不下标记 → 退化为纯头部截断，仍严格 ≤ maxBytes', () => {
  const text = 'x'.repeat(1000)
  const result = truncateText(text, 3)
  assert.equal(result, 'xxx')
  assert.ok(bytes(result) <= 3)
})

test('truncateText：emoji（代理对）也不切碎', () => {
  const text = '😀'.repeat(200) // 每字 4 字节
  const result = truncateText(text, 101)
  assert.ok(bytes(result) <= 101)
  assert.equal(result.includes('\uFFFD'), false)
  assert.equal(Buffer.from(result, 'utf8').toString('utf8'), result)
})
