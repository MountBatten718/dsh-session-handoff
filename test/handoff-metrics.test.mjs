// 两个可测指标的单测（纯 Node：node --test，零依赖）。
// 覆盖：会话体积增量累加（喂一串事件验证累计字节）、上下文占比（打桩 tokenMeter /
// sessionProjections / llm）、压缩次数计数的归零口径（换会话后归零）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  contextRatio,
  createSessionLedger,
  eventBytes,
  isSuccessfulCompaction,
  measureContext,
  utf8Bytes,
} from '../lib/handoff-metrics.mjs'

/**
 * 造一个假会话：events 是**活数组**（append 会 push 进去），
 * 复刻 dsh-session `append()` 的顺序：先 push 进 log，再派发 session/event。
 */
function fakeSession(id, initialEvents = []) {
  const session = { id, events: [...initialEvents] }
  const listeners = []
  return {
    session,
    onEvent(listener) {
      listeners.push(listener)
    },
    /** 复刻 append：先入日志，再派发（dsh-session/lib/index.js:1426-1433）。 */
    append(event) {
      session.events.push(event)
      for (const listener of listeners) listener(session, event)
      return event
    },
  }
}

const userMessage = (text) => ({
  type: 'user/message',
  seq: 0,
  time: 1,
  data: { content: [{ type: 'text', text }] },
})

test('utf8Bytes 按 UTF-8 计字节（中文 3 字节）', () => {
  assert.equal(utf8Bytes('abc'), 3)
  assert.equal(utf8Bytes('会话'), 6)
  assert.equal(utf8Bytes(''), 0)
})

test('eventBytes 用 JSON 序列化长度，坏事件退化为 0 而不是抛错', () => {
  const event = { type: 'user/message', seq: 3, time: 1, data: { content: [{ type: 'text', text: 'hi' }] } }
  assert.equal(eventBytes(event), utf8Bytes(JSON.stringify(event)))
  assert.equal(eventBytes(null), 0)
  assert.equal(eventBytes(undefined), 0)
  assert.equal(eventBytes('x'), 0)
  const circular = { type: 'x', seq: 1, time: 1, data: {} }
  circular.data.self = circular
  assert.equal(eventBytes(circular), 0)
  assert.equal(eventBytes({ type: 'x', seq: 1, time: 1, data: { big: 1n } }), utf8Bytes(JSON.stringify({ type: 'x', seq: 1, time: 1, data: { big: '1' } })))
})

test('会话体积：首次全量累加（把监听之前的老事件也算上）', () => {
  const old = [userMessage('a'), userMessage('b')]
  const harness = fakeSession('s1', old)
  const ledger = createSessionLedger()
  const expected = old.reduce((sum, event) => sum + eventBytes(event), 0)
  assert.equal(ledger.bytesOf(harness.session), expected)
  assert.equal(ledger.peek(harness.session).bytes, expected)
  // 幂等：再读一次不会翻倍
  assert.equal(ledger.bytesOf(harness.session), expected)
  assert.equal(ledger.size, 1)
})

test('会话体积：之后逐条增量累加（喂一串事件验证累计字节）', () => {
  const harness = fakeSession('s2', [userMessage('first')])
  const ledger = createSessionLedger()
  harness.onEvent((session, event) => ledger.observe(session, event))

  const initial = ledger.bytesOf(harness.session)
  const fed = [userMessage('one'), userMessage('two'), userMessage('三'), { type: 'turn/end', seq: 9, time: 2, data: { turn: 1 } }]
  let running = initial
  for (const event of fed) {
    const size = eventBytes(event)
    harness.append(event)
    running += size
    // 每喂一条都比对一次，确保是"增量"而不是"重算"或"漏算"
    assert.equal(ledger.bytesOf(harness.session), running)
  }
  assert.equal(ledger.bytesOf(harness.session), initial + fed.reduce((sum, event) => sum + eventBytes(event), 0))
  // 台账里的条数与日志条数一致（没有重复计数）
  assert.equal(harness.session.events.length, 1 + fed.length)
})

test('会话体积：未登记时第一条事件触发全量（不重复计数已入日志的那条）', () => {
  const harness = fakeSession('s3', [userMessage('a')])
  const ledger = createSessionLedger()
  // 故意不先读：直接 observe（事件此时已在日志里，复刻 append 的顺序）
  const event = userMessage('b')
  harness.session.events.push(event)
  ledger.observe(harness.session, event)
  const expected = harness.session.events.reduce((sum, item) => sum + eventBytes(item), 0)
  assert.equal(ledger.bytesOf(harness.session), expected)
})

test('会话体积：用注入的测量函数可以做到完全确定性', () => {
  const harness = fakeSession('s4', [{ type: 'user/message', seq: 0, time: 0, data: {} }])
  const ledger = createSessionLedger({ measureEvent: () => 10 })
  harness.onEvent((session, event) => ledger.observe(session, event))
  assert.equal(ledger.bytesOf(harness.session), 10)
  harness.append({ type: 'user/message', seq: 1, time: 1, data: {} })
  harness.append({ type: 'user/message', seq: 2, time: 2, data: {} })
  assert.equal(ledger.bytesOf(harness.session), 30)
})

test('压缩次数：只认成功的 compaction/end（失败收尾带 error）', () => {
  const success = { type: 'compaction/end', seq: 1, time: 1, data: { compactionId: 'c1' } }
  const failed = { type: 'compaction/end', seq: 2, time: 2, data: { compactionId: 'c2', error: { message: 'boom' } } }
  const start = { type: 'compaction/start', seq: 3, time: 3, data: { compactionId: 'c3' } }
  assert.equal(isSuccessfulCompaction(success), true)
  assert.equal(isSuccessfulCompaction(failed), false)
  assert.equal(isSuccessfulCompaction(start), false)
  assert.equal(isSuccessfulCompaction(undefined), false)

  const harness = fakeSession('s5', [success, failed, start])
  const ledger = createSessionLedger()
  assert.equal(ledger.compactionsOf(harness.session), 1)

  harness.onEvent((session, event) => ledger.observe(session, event))
  harness.append(success)
  harness.append(failed)
  assert.equal(ledger.compactionsOf(harness.session), 2)
})

test('压缩次数归零口径：换会话后归零，且之后的压缩重新从 0 起算', () => {
  const success = (seq) => ({ type: 'compaction/end', seq, time: seq, data: {} })
  const origin = fakeSession('origin', [success(1), success(2)])
  const ledger = createSessionLedger()
  assert.equal(ledger.compactionsOf(origin.session), 2)

  // 换会话：新会话第一次进场就 reset（即使它有创建期的少量事件）
  const child = fakeSession('child', [{ type: 'session/end-seed', seq: 0, time: 0, data: {} }])
  ledger.reset(child.session)
  assert.equal(ledger.compactionsOf(child.session), 0)
  assert.equal(ledger.bytesOf(child.session), 0)

  child.onEvent((session, event) => ledger.observe(session, event))
  child.append({ type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '交接文档' }] } })
  assert.ok(ledger.bytesOf(child.session) > 0)
  assert.equal(ledger.compactionsOf(child.session), 0)
  child.append(success(2))
  assert.equal(ledger.compactionsOf(child.session), 1)
  // 旧会话的计数不受影响（各自独立）
  assert.equal(ledger.compactionsOf(origin.session), 2)

  ledger.forget(child.session)
  assert.equal(ledger.peek(child.session), undefined)
})

test('contextRatio：不可测时 undefined，可测时就是除法', () => {
  assert.equal(contextRatio({ usedTokens: 68_000, windowTokens: 100_000 }), 0.68)
  assert.equal(contextRatio({ usedTokens: 0, windowTokens: 100_000 }), 0)
  assert.equal(contextRatio({ usedTokens: undefined, windowTokens: 100_000 }), undefined)
  assert.equal(contextRatio({ usedTokens: 68_000, windowTokens: undefined }), undefined)
  assert.equal(contextRatio({ usedTokens: 68_000, windowTokens: 0 }), undefined)
  assert.equal(contextRatio({ usedTokens: Number.NaN, windowTokens: 100 }), undefined)
})

test('measureContext：分母优先 contextPressure.contextWindow', async () => {
  const measured = await measureContext({
    tokenMeter: { measure: () => ({ totalTokens: 68_000 }) },
    sessionProjections: { stateOf: () => ({ contextWindow: 100_000, pressureTokens: 68_000 }) },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 999_999 } }) },
    session: { id: 's' },
    route: { provider: 'p', model: 'm' },
  })
  assert.equal(measured.usedTokens, 68_000)
  assert.equal(measured.windowTokens, 100_000)
  assert.equal(measured.windowSource, 'contextPressure')
  assert.equal(measured.ratio, 0.68)
})

test('measureContext：投影缺失时兜底 resolveModelInfo', async () => {
  const calls = []
  const measured = await measureContext({
    tokenMeter: { measure: () => ({ totalTokens: 34_000 }) },
    sessionProjections: { stateOf: () => undefined },
    llm: {
      resolveModelInfo: async (provider, model) => {
        calls.push([provider, model])
        return { context: { contextWindow: 200_000 } }
      },
    },
    session: { id: 's' },
    route: { provider: 'p', model: 'm' },
  })
  assert.deepEqual(calls, [['p', 'm']])
  assert.equal(measured.windowTokens, 200_000)
  assert.equal(measured.windowSource, 'resolveModelInfo')
  assert.equal(measured.ratio, 0.17)
})

test('measureContext：两条路都拿不到就不给比率（不猜、不除零）', async () => {
  const measured = await measureContext({
    tokenMeter: { measure: () => ({}) },
    sessionProjections: { stateOf: () => ({ contextWindow: 0 }) },
    llm: { resolveModelInfo: async () => ({}) },
    session: { id: 's' },
    route: { provider: 'p', model: 'm' },
  })
  assert.equal(measured.usedTokens, undefined)
  assert.equal(measured.windowTokens, undefined)
  assert.equal(measured.ratio, undefined)
})

test('measureContext：服务抛错也绝不能打崩调用方', async () => {
  const measured = await measureContext({
    tokenMeter: { measure: () => { throw new Error('meter down') } },
    sessionProjections: { stateOf: () => { throw new Error('projection down') } },
    llm: { resolveModelInfo: async () => { throw new Error('llm down') } },
    session: { id: 's' },
    route: { provider: 'p', model: 'm' },
  })
  assert.equal(measured.ratio, undefined)
})

test('measureContext：成功时**不带** error 键（保持既有形状不变）', async () => {
  const measured = await measureContext({
    tokenMeter: { measure: () => ({ totalTokens: 68_000 }) },
    sessionProjections: { stateOf: () => ({ contextWindow: 100_000 }) },
    session: { id: 's' },
  })
  assert.equal(Object.prototype.hasOwnProperty.call(measured, 'error'), false)
})

test('measureContext：服务抛错 → 带回 error 原因（P1-6：失败不能被空 catch 吞掉）', async () => {
  const allDown = await measureContext({
    tokenMeter: { measure: () => { throw new Error('meter down') } },
    sessionProjections: { stateOf: () => { throw new Error('projection down') } },
    llm: { resolveModelInfo: async () => { throw new Error('llm down') } },
    session: { id: 's' },
    route: { provider: 'p', model: 'm' },
  })
  assert.equal(allDown.ratio, undefined)
  assert.match(allDown.error, /token-meter-failed/)
  assert.match(allDown.error, /context-projection-failed/)
  assert.match(allDown.error, /model-info-failed/)

  // 只有 token 计量挂：只报这一条
  const meterOnly = await measureContext({
    tokenMeter: { measure: () => { throw new Error('meter down') } },
    sessionProjections: { stateOf: () => ({ contextWindow: 100_000 }) },
    session: { id: 's' },
  })
  assert.equal(meterOnly.error, 'token-meter-failed')
  assert.equal(meterOnly.windowTokens, 100_000, '一个服务挂了不该影响另一个指标的测量')
})

test('台账：事件读不到 → 全部返回 undefined（不是 0），且不写缓存；恢复后重试拿到真值', () => {
  const ledger = createSessionLedger()
  const session = { id: 'blind' } // 既没有 snapshotEvents()，也没有 events 数组
  assert.equal(ledger.bytesOf(session), undefined)
  assert.equal(ledger.compactionsOf(session), undefined)
  assert.equal(ledger.turnIndexOf(session), undefined)
  assert.equal(ledger.messageCountOf(session), undefined)
  assert.equal(ledger.eventCountOf(session), undefined)
  assert.equal(ledger.peek(session), undefined, '读不到绝不能写 0 基线（否则永久低估）')
  assert.equal(ledger.size, 0)

  // 观察者路径同样不许写 0 基线
  const observer = createSessionLedger()
  const blind = { id: 'blind-observe' }
  observer.observe(blind, userMessage('x'))
  assert.equal(observer.peek(blind), undefined)
  assert.equal(observer.size, 0)

  // 事件恢复可读后，下一次调用重新 prime，拿到真实值（不是残留的 0）
  const events = [userMessage('a'), userMessage('b'), { type: 'turn/start', seq: 2, time: 2, data: {} }]
  session.events = events
  const expected = events.reduce((sum, event) => sum + eventBytes(event), 0)
  assert.equal(ledger.bytesOf(session), expected)
  assert.equal(ledger.turnIndexOf(session), 1)
  assert.equal(ledger.messageCountOf(session), 2)
  assert.equal(ledger.eventCountOf(session), 3)
})

test('台账：事件读不到时 prime() 返回 undefined，不登记；空数组是「真的空会话」→ 0', () => {
  const ledger = createSessionLedger()
  assert.equal(ledger.prime({ id: 'blind' }), undefined)
  assert.equal(ledger.size, 0)
  // 空 events 数组是明确的"读到了、就是空"，回归为 0
  assert.equal(ledger.bytesOf({ id: 'empty', events: [] }), 0)
  assert.equal(ledger.size, 1)
})

test('measureContext：投影抛错但兜底成功 → 窗口取兜底值，同时保留失败原因', async () => {
  const measured = await measureContext({
    tokenMeter: { measure: () => ({ totalTokens: 34_000 }) },
    sessionProjections: { stateOf: () => { throw new Error('projection down') } },
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 200_000 } }) },
    session: { id: 's' },
    route: { provider: 'p', model: 'm' },
  })
  assert.equal(measured.windowTokens, 200_000)
  assert.equal(measured.windowSource, 'resolveModelInfo')
  assert.equal(measured.error, 'context-projection-failed')
})
