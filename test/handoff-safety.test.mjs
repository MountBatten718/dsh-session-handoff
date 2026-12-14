// 安全点判定单测（纯 Node：node --test，零依赖）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inFlightToolCallIds, isSafePoint } from '../lib/handoff-safety.mjs'

const call = (callId) => ({ type: 'tool/call', seq: 1, time: 1, data: { callId, name: 'read' } })
const result = (callId, isError = false) => ({
  type: 'tool/result',
  seq: 2,
  time: 2,
  data: { message: { callId, isError } },
})
const turnEnd = (turn = 1) => ({ type: 'turn/end', seq: 3, time: 3, data: { turn } })

test('空日志算安全；**读不到日志（undefined/null）算不安全**（保守，2026-10-10 事故补丁）', () => {
  assert.equal(isSafePoint([]), true)
  // 读不到 ≠ 安全：事故里 `session.events` 恒为 undefined，被当成"没有在途工具调用"，
  // 于是手工硬切可能在工具执行到一半时把会话切走。现在未知一律判不安全。
  assert.equal(isSafePoint(undefined), false)
  assert.equal(isSafePoint(null), false)
  assert.equal(isSafePoint([{ type: 'user/message', seq: 0, time: 0, data: {} }]), true)
  assert.equal(isSafePoint([null, 'x', 42]), true)
})

test('有 tool/call 没 tool/result → 不安全', () => {
  assert.deepEqual([...inFlightToolCallIds([call('a')])], ['a'])
  assert.equal(isSafePoint([call('a')]), false)
})

test('call 与 result 配对后 → 安全（含"先 result 再往前找 call"的逆序扫描）', () => {
  assert.equal(isSafePoint([call('a'), result('a')]), true)
  assert.equal(isSafePoint([call('a'), result('a'), call('b'), result('b')]), true)
  assert.equal(isSafePoint([call('a'), result('a'), call('b')]), false)
  assert.deepEqual([...inFlightToolCallIds([call('a'), result('a'), call('b')])], ['b'])
})

test('多个并发工具：只报没结果的那些', () => {
  const events = [call('a'), call('b'), call('c'), result('a'), result('c')]
  assert.deepEqual([...inFlightToolCallIds(events)].sort(), ['b'])
})

test('失败的 tool/result 也算已结算（isError 不影响安全点）', () => {
  assert.equal(isSafePoint([call('a'), result('a', true)]), true)
})

test('turn/end 是扫描屏障：轮次已封闭就不再追溯在途调用', () => {
  const events = [call('a'), turnEnd(), { type: 'user/message', seq: 4, time: 4, data: {} }]
  assert.equal(isSafePoint(events), true)
  // 但轮次内的新调用仍然会被发现
  assert.equal(isSafePoint([...events, call('b')]), false)
  assert.deepEqual([...inFlightToolCallIds([...events, call('b')])], ['b'])
})

test('缺 callId 的畸形事件被忽略，不制造假阳性', () => {
  assert.equal(isSafePoint([{ type: 'tool/call', seq: 1, time: 1, data: {} }]), true)
  assert.equal(isSafePoint([{ type: 'tool/result', seq: 2, time: 2, data: {} }]), true)
})

test('0.2.2 会话格式 v4：tool/result 用 message.toolCallId 也认作已结算', () => {
  // 2026-11 兼容性事故回归：v4 把字段改成 toolCallId，旧代码只认 message.callId，
  // 于是同一轮里只要有工具调用，之后的每一步都被误判成"有工具在跑"。
  const events = [
    call('call-v4'),
    { type: 'tool/result', seq: 2, time: 2, data: { message: { role: 'tool', toolCallId: 'call-v4' } } },
    { type: 'tool/call', seq: 3, time: 3, data: { callId: 'call-v4b', name: 'read' } },
    { type: 'tool/result', seq: 4, time: 4, data: { message: { role: 'tool', source: { kind: 'tool', callId: 'call-v4b' } } } },
  ]
  assert.equal(inFlightToolCallIds(events).size, 0)
  assert.equal(isSafePoint(events), true)
})

test('toolCallId 与 callId 混用（跨版本会话）也能正确配对', () => {
  const events = [
    call('old-1'),
    { type: 'tool/result', seq: 2, time: 2, data: { message: { callId: 'old-1' } } },
    { type: 'tool/call', seq: 3, time: 3, data: { callId: 'new-1', name: 'read' } },
    { type: 'tool/result', seq: 4, time: 4, data: { message: { toolCallId: 'new-1' } } },
  ]
  assert.equal(isSafePoint(events), true)
})
