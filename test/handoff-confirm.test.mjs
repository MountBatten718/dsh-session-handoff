// 换会话确认卡片测试（S3）：完整 API 契约、**自传超时**、取消/超时都折成"先不换"。
//
// 权威依据：G2 排查报告 §B1/B2 + PK-006（审批弹窗有轮次约束，必须用问答弹窗）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIRM_TIMEOUT_MS, askForHandoff, createTimedSignal } from '../lib/handoff-confirm.mjs'
import { CARD_LABELS } from '../lib/handoff-health.mjs'

/**
 * 造一个假的 userQuestions 服务。
 * @param {Function} answer - `(request) => Promise<object>`。
 * @returns {object} 服务 + 收到的请求。
 */
function fakeQuestions(answer) {
  const calls = []
  return {
    calls,
    async ask(request) {
      calls.push(request)
      return answer(request)
    },
  }
}

const health = {
  level: 'warning',
  context: { ratio: 0.68, usedTokens: 680_000, windowTokens: 1_000_000 },
  volume: { bytes: 12 * 1024 * 1024, limitBytes: 20 * 1024 * 1024 },
}

test('ask：请求体形状照 plan-mode（questions 非空、有 header/question/detail/options）', async () => {
  const questions = fakeQuestions(() => ({ answers: [{ id: 'session-handoff-confirm', selected: [CARD_LABELS.handoff] }] }))
  const answer = await askForHandoff({ userQuestions: questions, health, chainIndex: 2, reasonLabel: '会话体积到线了', detail: '交接文档预览' })
  assert.deepEqual(answer, { action: 'handoff', reason: 'approved' })

  const request = questions.calls[0]
  assert.equal(request.questions.length, 1)
  const question = request.questions[0]
  assert.equal(question.id, 'session-handoff-confirm')
  assert.equal(question.header, '会话接力')
  assert.equal(question.options.length, 3)
  assert.equal(question.options[0].recommended, true)
  assert.equal(question.intent, undefined, '刻意不传 intent（换会话不是审批语义）')
  assert.match(question.detail, /本链第 2 棒/)
  assert.match(question.detail, /交接文档预览/)
})

test('ask：**必须**自传带超时的 AbortSignal（ask() 自身没有超时）', async () => {
  let seenSignal
  const questions = fakeQuestions((request) => {
    seenSignal = request.signal
    return { answers: [{ id: 'session-handoff-confirm', selected: [CARD_LABELS.later] }] }
  })
  await askForHandoff({ userQuestions: questions, health, timeoutMs: 1000 })
  assert.equal(seenSignal instanceof AbortSignal, true, '传下去的必须是 AbortSignal')
  assert.equal(seenSignal.aborted, false)
})

test('ask：三个选项分别折成 handoff / always-auto / cancel', async () => {
  const of = (label) => fakeQuestions(() => ({ answers: [{ id: 'session-handoff-confirm', selected: [label] }] }))
  assert.equal((await askForHandoff({ userQuestions: of(CARD_LABELS.handoff), health })).action, 'handoff')
  assert.equal((await askForHandoff({ userQuestions: of(CARD_LABELS.always), health })).action, 'always-auto')
  assert.equal((await askForHandoff({ userQuestions: of(CARD_LABELS.later), health })).action, 'cancel')
})

test('ask：用户直接关掉（ASK_CANCELLED）→ 等同"先不换"，不抛', async () => {
  const questions = fakeQuestions(() => {
    const error = new Error('dismissed')
    error.code = 'ASK_CANCELLED'
    throw error
  })
  assert.deepEqual(await askForHandoff({ userQuestions: questions, health }), { action: 'cancel', reason: 'cancelled' })
})

test('ask：超时 → abort signal 被触发，结果折成 cancel/timeout（不会永远挂住这一步）', async () => {
  const questions = fakeQuestions((request) => new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }))
  const answer = await askForHandoff({
    userQuestions: questions,
    health,
    timeoutMs: 5,
    setTimeoutFn: (fn) => { const handle = setTimeout(fn, 5); return handle },
  })
  assert.deepEqual(answer, { action: 'cancel', reason: 'timeout' })
})

test('ask：没有问答通道（headless）→ 直接 cancel，绝不静默换会话', async () => {
  assert.deepEqual(await askForHandoff({ userQuestions: undefined, health }), { action: 'cancel', reason: 'no-question-channel' })
  assert.deepEqual(await askForHandoff({ userQuestions: {}, health }), { action: 'cancel', reason: 'no-question-channel' })
})

test('ask：自由输入认肯定词，认不出来就当"不换"（容错但不误切）', async () => {
  const custom = (text) => fakeQuestions(() => ({ answers: [{ id: 'session-handoff-confirm', selected: [], custom: text }] }))
  assert.equal((await askForHandoff({ userQuestions: custom('换吧'), health })).action, 'handoff')
  assert.equal((await askForHandoff({ userQuestions: custom('先不换'), health })).action, 'cancel')
})

test('ask：其它错误也不抛，带原因折成 cancel', async () => {
  const questions = fakeQuestions(() => { throw new Error('UI provider crashed') })
  const answer = await askForHandoff({ userQuestions: questions, health })
  assert.equal(answer.action, 'cancel')
  assert.match(answer.reason, /error:UI provider crashed/)
})

test('createTimedSignal：父 signal 已 abort → 立刻是 aborted；父 signal 之后 abort → 跟着 abort', () => {
  const parent = new AbortController()
  parent.abort(new Error('pre-step cancelled'))
  const pre = createTimedSignal({ signal: parent.signal, timeoutMs: 10_000 })
  assert.equal(pre.signal.aborted, true)
  pre.done()

  const late = new AbortController()
  const timed = createTimedSignal({ signal: late.signal, timeoutMs: 10_000 })
  assert.equal(timed.signal.aborted, false)
  late.abort()
  assert.equal(timed.signal.aborted, true)
  timed.done()
})

test('createTimedSignal：done() 会清掉定时器（不留悬挂定时器、之后不再 abort）', async () => {
  let fired = 0
  const timed = createTimedSignal({
    timeoutMs: 5,
    setTimeoutFn: (fn) => setTimeout(() => { fired += 1; fn() }, 5),
  })
  timed.done()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(fired, 0, '定时器已被 clearTimeout 取消')
  assert.equal(timed.signal.aborted, false)
})

test('DEFAULT_CONFIRM_TIMEOUT_MS 是个合理的有限值（默认 2 分钟）', () => {
  assert.equal(Number.isFinite(DEFAULT_CONFIRM_TIMEOUT_MS), true)
  assert.equal(DEFAULT_CONFIRM_TIMEOUT_MS, 120_000)
})

test('P2-23：超时默认值只有 config 一个来源（本模块不再自带 120*1000 字面量）', async () => {
  const { HANDOFF_DEFAULTS } = await import('../lib/handoff-config.mjs')
  const { readFile } = await import('node:fs/promises')
  assert.equal(DEFAULT_CONFIRM_TIMEOUT_MS, HANDOFF_DEFAULTS.confirmTimeoutMs, '必须与 config 的默认值是同一个值')
  const source = await readFile(new URL('../lib/handoff-confirm.mjs', import.meta.url), 'utf8')
  assert.equal(/120\s*\*\s*1000/.test(source), false, '本模块不许再写死一份超时字面量（会与 config 分叉）')
})

test('P1-13：宿主完全不响应 signal 时，超时也能自己结算（不再把会话挂死）', async () => {
  // 宿主 ask 永不 settle 的极端情况：只靠 AbortSignal 是等不到返回的。
  const userQuestions = { ask: () => new Promise(() => {}) }
  const startedAt = Date.now()
  const answer = await askForHandoff({ userQuestions, health: {}, timeoutMs: 20 })
  const elapsed = Date.now() - startedAt

  assert.equal(answer.action, 'cancel')
  assert.equal(answer.reason, 'timeout')
  assert.ok(elapsed < 2000, `必须在超时后立刻结算，不等宿主（实际 ${elapsed}ms）`)
})
