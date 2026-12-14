// R1 / R2 / R3（2026-10-14 v1.2）的行为锚点：新会话先给计划、子代理收尾、第 6 节。
//
// 规格：M1 技术文档 §11（含 §11.7 的 A3 用例表）；冻结清单 §5 / §6；裁决 ARB-1/3/4/11/12/13。
// 纯 Node（node --test），不启停 DSH、不碰 ~/.dsh：全部用假 ctx + 假时钟 + 假 sleep。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performHandoff } from '../lib/handoff-exec.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'
import { SUBAGENT_WRAP_UP_PROMPT, buildSubagentSection, drainSubagents, MANUAL_SUBAGENT_DRAIN_TIMEOUT_MIN } from '../lib/handoff-subagents.mjs'
import { DRAIN_SKIPPED_HOLD_MS, createDrainStateHolder } from '../lib/handoff-controller.mjs'
import { SUBAGENT_DOC_SECTION, HANDOFF_DOC_SECTIONS } from '../lib/handoff-doc.mjs'

const EVENT_LIST = [
  { type: 'user/message', seq: 0, time: 0, data: { goal: { objective: '把 A 功能做完' } } },
  { type: 'assistant/message', seq: 1, time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做了一半' }] } } },
]

/**
 * 造一个带子代理服务的假 ctx。
 *
 * @param {object} [options] - 选项。
 * @param {object[]} [options.entries] - `listChildren` 返回的目录条目。
 * @param {boolean} [options.withoutService] - 不挂 `subagents` 服务（测"服务缺失"）。
 * @param {Function} [options.promptImpl] - 自定义 `prompt`（测抛错）。
 * @param {Function} [options.interruptImpl] - 自定义 `interruptByParent`（测抛错）。
 * @param {Function} [options.stateOf] - 自定义 `sessionProjections.stateOf`（测 undefined 退化）。
 * @param {Set<string>} [options.resident] - `sessions.get(id)` 命中的 id（默认全部命中）。
 * @param {object[]} [options.relistEntries] - 第 2 次起的 `listChildren` 返回值（测 ARB-19 中途新增）。
 * @returns {object} ctx / 观测句柄 / deps。
 */
function createHost({ entries = [], withoutService = false, promptImpl, interruptImpl, stateOf, resident, relistEntries } = {}) {
  const order = []
  const prompts = []
  const interrupts = []
  const forwarded = []
  const childEvents = []
  const child = { id: 'session-child-1', header: {}, events: childEvents, append: () => {} }
  child.snapshotEvents = () => childEvents
  const session = { id: 'session-origin-1', header: { cwd: '/tmp', title: '老任务' }, snapshotEvents: () => EVENT_LIST }
  const live = resident ?? new Set(entries.map((entry) => entry.id))
  const timing = new Map()
  /** `listChildren` 调用次数（ARB-19 的中途 relist 判据）。 */
  let listCalls = 0

  const service = {
    async listChildren() {
      listCalls += 1
      if (listCalls > 1 && relistEntries !== undefined) return relistEntries
      return entries
    },
    async prompt(request) {
      order.push({ at: 'prompt', id: request.childSessionId, request })
      prompts.push(request)
      if (promptImpl !== undefined) await promptImpl(request)
    },
    interruptByParent(childId, parentId, mode) {
      order.push({ at: 'interrupt', id: childId })
      interrupts.push({ childId, parentId, mode })
      if (interruptImpl !== undefined) interruptImpl(childId, parentId, mode)
      return { accepted: true }
    },
  }

  const ctx = {
    get(name) {
      if (name === 'subagents') return withoutService ? undefined : service
      if (name === 'sessions') return { get: (id) => (live.has(id) ? { id } : undefined) }
      if (name === 'sessionProjections') {
        return {
          stateOf: stateOf ?? ((target, key) => (key === 'subagentTiming' ? timing.get(target?.id) : undefined)),
        }
      }
      if (name === 'sessionTitle') {
        return {
          rename: async (target, title) => {
            void title
            if (Array.isArray(target.events)) target.events.push({ type: 'session/title', seq: target.events.length, data: { title } })
          },
        }
      }
      return undefined
    },
    agents: {
      get: () => undefined,
      create: async (request) => {
        order.push({ at: 'create' })
        child.id = request.sessionId
        return {
          agent: {
            session: child,
            followup: (message) => {
              order.push({ at: 'inject' })
              forwarded.push(message)
            },
          },
        }
      },
    },
  }

  let clock = 1_700_000_000_000
  const stepMs = { value: 60000 }
  /** 假 sleep：只推时钟（可挂钩子在"睡"的时候改判定状态）。 */
  const sleeps = { count: 0, advancedMs: 0 }
  /** 本 host 的"睡的时候做什么"钩子（每个 host 独立，避免跨用例串）。 */
  let sleepHook
  return {
    ctx,
    session,
    order,
    prompts,
    interrupts,
    forwarded,
    timing,
    service,
    /** 假 sleep 的调用次数与累计推进毫秒（ARB-14：断言"没发生长时间等待"）。 */
    sleeps,
    deps: {
      createUserMessage: (input) => input,
      newSessionId: () => 'session-child-fixed',
      now: () => clock,
      // 假 sleep：只推时钟（可挂钩子在"睡"的时候改判定状态）。
      sleep: async () => {
        sleeps.count += 1
        sleeps.advancedMs += stepMs.value
        clock += stepMs.value
        if (sleepHook !== undefined) await sleepHook()
      },
      subagentPollMs: 1000,
    },
    setStep(ms) { stepMs.value = ms },
    setOnSleep(fn) { sleepHook = fn },
  }
}

/**
 * 判定"已交卷"的姿态：无进行中轮次 + 最近一轮正常结束。
 * `settledMs` 故意与基线（0）不同 —— ARB-16 规则②靠它认定"期间发生过新的一次 settle"。
 * @returns {object} timing 投影。
 */
function settledTiming() {
  return { settledMs: 100, lastTurnCompleted: true }
}

/** R7：正在跑的姿态（`active` 存在 = 有进行中的轮次）。 */
function runningTiming() {
  return { settledMs: 0, active: { since: 0 }, lastTurnCompleted: false }
}

test('R2 无子代理：不调 prompt / interrupt；文档仍是 5 小节、不含第 6 节', async () => {
  const host = createHost({ entries: [] })
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.equal(host.prompts.length, 0)
  assert.equal(host.interrupts.length, 0)
  assert.equal(result.doc.includes(`## ${SUBAGENT_DOC_SECTION}`), false)
  for (const title of HANDOFF_DOC_SECTIONS) {
    assert.ok(result.doc.includes(`## ${title}`), `缺少小节 ${title}`)
  }
})

test('R2 全部按时结束：prompt 调 1 次、不打断、建新会话发生在 drain 之后', async () => {
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: '写文档' }] })
  host.timing.set('child-a', { settledMs: 0, active: { since: 0 }, lastTurnCompleted: false })
  host.setOnSleep(async () => { host.timing.set('child-a', settledTiming()) })

  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(host.prompts.length, 1)
  assert.equal(host.prompts[0].mode, 'continuable')
  assert.equal(host.prompts[0].content[0].text, SUBAGENT_WRAP_UP_PROMPT)
  assert.equal(host.prompts[0].delivery, 'steer', '子代理在跑 → steer')
  assert.equal(host.interrupts.length, 0, '按时交卷不许打断')
  assert.ok(result.doc.includes(`## ${SUBAGENT_DOC_SECTION}`))
  assert.ok(result.doc.includes('- 子代理 写文档（写文档）—— 已交卷'))
  // A3 顺序断言：建新会话必须发生在 prompt 之后（drain 已结束）。
  const createIndex = host.order.findIndex((item) => item.at === 'create')
  const promptIndex = host.order.findIndex((item) => item.at === 'prompt')
  assert.ok(promptIndex >= 0 && createIndex > promptIndex, `create(${createIndex}) 必须在 prompt(${promptIndex}) 之后：${JSON.stringify(host.order)}`)
})

test('R2 部分超时：只打断未交卷者，行文案逐字「未交卷（等待 1 分钟后被打断）」', async () => {
  const host = createHost({
    entries: [
      { id: 'child-a', mode: 'continuable', label: 'A' },
      { id: 'child-b', mode: 'continuable', label: 'B' },
    ],
  })
  host.timing.set('child-a', { settledMs: 0, active: { since: 0 }, lastTurnCompleted: false })
  host.timing.set('child-b', { settledMs: 0, active: { since: 0 }, lastTurnCompleted: false })
  host.setOnSleep(async () => { host.timing.set('child-a', settledTiming()) })

  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.deepEqual(host.interrupts.map((item) => item.childId), ['child-b'], '只打断未交卷者')
  assert.equal(host.interrupts[0].mode, 'continuable')
  assert.equal(host.interrupts[0].parentId, 'session-origin-1')
  assert.ok(result.doc.includes('- 子代理 A（A）—— 已交卷'))
  assert.ok(result.doc.includes('- 子代理 B（B）—— 未交卷（等待 1 分钟后被打断）'))
  const createIndex = host.order.findIndex((item) => item.at === 'create')
  const interruptIndex = host.order.findIndex((item) => item.at === 'interrupt')
  assert.ok(interruptIndex >= 0 && createIndex > interruptIndex, '建新会话必须发生在打断之后')
})

test('R2 服务缺失：不抛；按无子代理处理（文档 5 小节）+ 一条 stats().errors 记录', async () => {
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }], withoutService: true })
  const errors = []
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true, '服务缺失绝不许把换会话拖垮')
  assert.equal(result.doc.includes(`## ${SUBAGENT_DOC_SECTION}`), false)
  assert.equal(host.prompts.length, 0)
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /子代理收尾没做成/)
  assert.equal(errors[0].sessionId, 'session-origin-1')
})

test('ARB-14 prompt 抛错：投递失败立刻移出等待集合 —— 不等待、不打断、直接放行，且有错误记录', async () => {
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    promptImpl: () => { throw new Error('subagent/unauthorized') },
  })
  // R7：只有在跑的子代理才会被请收尾；抛错后它仍在跑 ⇒ 算真失败，要留痕。
  host.timing.set('child-a', runningTiming())
  const errors = []
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 60 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true)
  // ARB-14 核心：一个都没投出去 ⇒ 一轮都不等（timeoutMin 是 60 分钟）。
  assert.equal(host.sleeps.count, 0, `不许发生任何等待，实际睡了 ${host.sleeps.count} 次`)
  assert.equal(host.sleeps.advancedMs, 0)
  assert.equal(host.interrupts.length, 0, '没投出去就不必打断（已记为未交卷）')
  assert.ok(result.doc.includes('未交卷（没走成收尾）'), 'ARB-20：投递失败要用第四种形态，不许谎称等待被打断')
  assert.equal(errors.length >= 1, true)
  assert.match(errors[0].message, /请子代理收尾失败/)
  assert.match(errors[0].message, /unauthorized/)
})

test('R2 interruptByParent 抛错：不抛穿；不再等待直接放行换会话', async () => {
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    interruptImpl: () => { throw new Error('gateway/bad-request') },
  })
  host.timing.set('child-a', runningTiming())
  const errors = []
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true)
  assert.equal(host.interrupts.length, 1)
  assert.equal(errors.length >= 1, true)
  assert.ok(result.doc.includes('- 子代理 A（A）—— 未交卷（等待 1 分钟后被打断）'))
})

test('R7 读不到运行状态（stateOf 恒 undefined）⇒ 视为没在跑：不 prompt、不等待、文档 5 小节、不报红条', async () => {
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    stateOf: () => undefined,
  })
  const errors = []
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true)
  assert.equal(host.prompts.length, 0, '判不了在跑 ⇒ 不叫醒子代理')
  assert.equal(host.sleeps.count, 0, '没有要等的对象 ⇒ 不等待')
  assert.equal(host.interrupts.length, 0)
  assert.equal(errors.length, 0, '读不到状态属于本地降级，不算失败，不弹红条')
  assert.equal(result.doc.includes(`## ${SUBAGENT_DOC_SECTION}`), false)
})

test('R7 没有子代理在跑（历史花名册里的 continuable 全部已结束）⇒ 直接换会话：不叫醒、不等待、不报错', async () => {
  // 真实现场：父会话目录里躺着 3 个九天前就干完的队友，继续照花名册叫醒它们既慢又贵。
  const host = createHost({
    entries: [
      { id: 'child-a', mode: 'continuable', label: '工程师' },
      { id: 'child-b', mode: 'continuable', label: 'QA' },
      { id: 'child-c', mode: 'continuable', label: '设计师' },
    ],
  })
  host.timing.set('child-a', settledTiming())
  host.timing.set('child-b', settledTiming())
  host.timing.set('child-c', settledTiming())
  const errors = []
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true)
  assert.equal(host.prompts.length, 0, '没人在跑 ⇒ 一个都不叫')
  assert.equal(host.interrupts.length, 0)
  assert.equal(host.sleeps.count, 0, '没人在跑 ⇒ 不等待')
  assert.equal(errors.length, 0, '没人在跑 ⇒ 不许弹红条')
  assert.equal(result.doc.includes(`## ${SUBAGENT_DOC_SECTION}`), false, '文档仍是 5 小节')
  for (const title of HANDOFF_DOC_SECTIONS) {
    assert.ok(result.doc.includes(`## ${title}`), `缺少小节 ${title}`)
  }
})

test('R7 宿主契约：prompt 的第二个参数必须是 AbortSignal（手工交接没有 signal 时兜底）', async () => {
  const seen = []
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    promptImpl: () => { throw new Error('stop here') },
  })
  host.timing.set('child-a', runningTiming())
  // 在 prompt 本身之外再包一层观察第二个参数：createHost 的 prompt 只收 request。
  const originalPrompt = host.service.prompt.bind(host.service)
  host.service.prompt = async (request, signal) => {
    seen.push(signal)
    return originalPrompt(request)
  }
  await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(seen.length, 1)
  assert.ok(seen[0] instanceof AbortSignal, `宿主要求必传 AbortSignal，实际拿到 ${String(seen[0])}`)
  assert.equal(seen[0].aborted, false)
})

test('R7 投递前目标已经停下 ⇒ 按已交卷处理，不报红条', async () => {
  const errors = []
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    promptImpl: () => { throw new Error('activation closing') },
  })
  host.timing.set('child-a', runningTiming())
  // 投递失败前，它自己结束了（active 消失、最近一轮正常结束）。
  const originalPrompt = host.service.prompt.bind(host.service)
  host.service.prompt = async (request) => {
    host.timing.set('child-a', settledTiming())
    return originalPrompt(request)
  }
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true)
  assert.equal(errors.length, 0, '刚好停下 = 已交卷，不许弹红条')
  assert.equal(host.sleeps.count, 0, '已经停下 ⇒ 不再等')
  assert.ok(result.doc.includes('- 子代理 A（A）—— 已交卷'))
})

test('R7 投递失败且运行状态读不到（unknown）⇒ 不许当已交卷，要按真失败上报', async () => {
  const errors = []
  // 前两次读投影正常（判在跑、取基线），投递失败后第三次开始读失败 → unknown。
  let stateCalls = 0
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    promptImpl: () => { throw new Error('gateway/internal') },
    stateOf: () => {
      stateCalls += 1
      if (stateCalls > 2) throw new Error('projection unavailable')
      return runningTiming()
    },
  })
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true)
  assert.equal(errors.length, 1, '判不了运行状态时，真失败必须留痕')
  assert.match(errors[0].message, /请子代理收尾失败/)
  assert.ok(result.doc.includes('- 子代理 A（A）—— 未交卷（没走成收尾）'))
  assert.equal(result.doc.includes('- 子代理 A（A）—— 已交卷'), false, 'unknown 不许记成已交卷')
})

test('R7 调用方开始前已取消 ⇒ 按 aborted 返回，不记"列子代理失败"', async () => {
  const errors = []
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  host.timing.set('child-a', runningTiming())
  host.service.listChildren = async () => { throw new Error('subagent listing was cancelled') }
  const controller = new AbortController()
  controller.abort()
  const result = await drainSubagents({
    ctx: host.ctx,
    session: { id: 'origin-1' },
    config: { subagentDrainTimeoutMin: 10 },
    reason: 'manual',
    signal: controller.signal,
    now: () => 0,
    sleep: async () => {},
    onError: (message) => errors.push(message),
  })

  assert.equal(result.aborted, true)
  assert.equal(errors.length, 0, '取消不是失败，不许弹红条')
  assert.equal(result.section, null)
})

test('R7 打断时目标已经停下 ⇒ 按已交卷处理，不报红条', async () => {
  const errors = []
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    interruptImpl: () => { throw new Error('subagent is gone') },
  })
  host.timing.set('child-a', runningTiming())
  // 到点打断的那一刻，它刚好自己结束了。
  const originalInterrupt = host.service.interruptByParent.bind(host.service)
  host.service.interruptByParent = (childId, parentId, mode) => {
    host.timing.set(childId, settledTiming())
    return originalInterrupt(childId, parentId, mode)
  }
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })

  assert.equal(result.ok, true)
  assert.equal(errors.length, 0, '已经停下 = 已交卷，不许弹红条')
  assert.ok(result.doc.includes('- 子代理 A（A）—— 已交卷'))
})

test('ARB-16 ②settledMs 与基线不同 ⇒ 期间发生过新的一次 settle，判已交卷并提前返回', async () => {
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  host.timing.set('child-a', { settledMs: 5, active: { since: 0 }, lastTurnCompleted: false })
  host.setOnSleep(async () => { host.timing.set('child-a', { settledMs: 6, lastTurnCompleted: true }) })

  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 10 }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(host.interrupts.length, 0, 'settledMs 变了 ⇒ 判已交卷，不打断')
  assert.ok(result.doc.includes('- 子代理 A（A）—— 已交卷'))
  assert.equal(host.sleeps.count, 1, '一轮就判定完成，提前返回')
})

test('R3 行形态：one-shot / unknown 不再驻留算已交卷，仍驻留用 ARB-12 的第三种形态', () => {
  const entries = [
    { id: 'c1', mode: 'one-shot', label: '一次性' },
    { id: 'c2', mode: 'unknown' },
  ]
  const section = buildSubagentSection({
    entries,
    status: new Map(),
    timeoutMin: 10,
    isResident: (id) => id === 'c2',
  })
  assert.equal(section, [
    '- 子代理 一次性（一次性）—— 已交卷',
    '- 子代理 (未命名)（(未提供)）—— 未交卷（该子代理不支持收尾）',
  ].join('\n'))
})

test('R1 childPlanFirst=true：首条消息含指令段，但 doc 与落盘副本不含', async () => {
  const host = createHost({ entries: [] })
  const persisted = []
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', childPlanFirst: true }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, persistDoc: async ({ doc }) => { persisted.push(doc); return { ok: true, path: '/tmp/x.md' } } },
  })

  assert.equal(result.ok, true)
  const first = host.forwarded[0].content[0].text
  assert.ok(first.includes('先出计划'), 'A2：首条消息必须含计划指令')
  assert.ok(first.includes('5 个关注点'), '计划必须按 5 个关注点出')
  assert.ok(first.startsWith(result.doc), '指令段必须拼在文档之后')
  assert.equal(result.doc.includes('## 先出计划，等我说"开始"'), false, 'doc 不含注入的指令段（正文里的计划规则是另一回事）')
  assert.equal(persisted[0].includes('## 先出计划，等我说"开始"'), false, '落盘副本不含注入的指令段')
})

test('R1 childPlanFirst=false：首条消息逐字等于文档（回归零变化）', async () => {
  const host = createHost({ entries: [] })
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', childPlanFirst: false }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(host.forwarded[0].content[0].text, result.doc)
  assert.equal(host.forwarded[0].content[0].text.includes('先给计划、等确认再动手'), false)
})

test('ARB-13：等待期每秒刷新 onDrainState，结束时置 null', async () => {
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  host.timing.set('child-a', { settledMs: 0, active: { since: 0 }, lastTurnCompleted: false })
  host.setOnSleep(async () => { host.timing.set('child-a', settledTiming()) })
  const states = []
  await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, onDrainState: (value) => states.push(value) },
  })

  const waiting = states.filter((value) => value !== null)
  assert.ok(waiting.length >= 1)
  assert.equal(waiting[0].phase, 'waiting')
  assert.equal(waiting[0].timeoutMin, MANUAL_SUBAGENT_DRAIN_TIMEOUT_MIN, '手动交接的等待上限已收紧')
  assert.equal(typeof waiting[0].waitedSec, 'number')
  assert.equal(states[states.length - 1], null, '收尾结束必须置 null')
})

test('R7 等待上限：手动点交接收紧到 2 分钟，自动触发仍用配置值', async () => {
  const manualHost = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  manualHost.timing.set('child-a', runningTiming())
  const manualStates = []
  let manualClock = 0
  const manual = await drainSubagents({
    ctx: manualHost.ctx,
    session: { id: 'origin-1' },
    config: { subagentDrainTimeoutMin: 10 },
    reason: 'manual',
    now: () => manualClock,
    sleep: async () => { manualClock += 60_000 },
    onError: () => {},
    onState: (value) => { if (value !== null) manualStates.push(value) },
  })
  assert.equal(manual.aborted, false)
  assert.equal(manualStates[0].timeoutMin, MANUAL_SUBAGENT_DRAIN_TIMEOUT_MIN)

  const autoHost = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  autoHost.timing.set('child-a', runningTiming())
  const autoStates = []
  let autoClock = 0
  await drainSubagents({
    ctx: autoHost.ctx,
    session: { id: 'origin-1' },
    config: { subagentDrainTimeoutMin: 10 },
    reason: 'replace-threshold',
    now: () => autoClock,
    sleep: async () => { autoClock += 60_000 },
    onError: () => {},
    onState: (value) => { if (value !== null) autoStates.push(value) },
  })
  assert.equal(autoStates[0].timeoutMin, 10, '自动触发沿用配置值')
})

// ─────────────── 第 2 轮打回：ARB-17 ~ ARB-21（QA 独立审查） ───────────────

test('ARB-17 prompt 永不 settle：watchdog 到点放行 —— performHandoff 有界返回、仍建新会话、有 errors', async () => {
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  host.timing.set('child-a', runningTiming())
  host.service.prompt = () => new Promise(() => {}) // 永不 settle
  const errors = []
  const startedAt = Date.now()
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 10 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, subagentWatchdogMs: 50, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })
  const elapsed = Date.now() - startedAt

  assert.equal(result.ok, true, '悬挂也必须放行换会话（绝不 reject）')
  assert.ok(elapsed < 3000, `必须有界返回，实际耗时 ${elapsed}ms`)
  assert.ok(host.order.some((item) => item.at === 'create'), '悬挂后仍必须建新会话')
  assert.equal(errors.length >= 1, true)
  assert.match(errors[0].message, /收尾整体超时/)
})

test('ARB-17 listChildren 永不 settle：watchdog 到点放行 —— 同样有界', async () => {
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  host.service.listChildren = () => new Promise(() => {}) // 永不 settle
  const errors = []
  const startedAt = Date.now()
  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 10 }),
    session: host.session,
    reason: 'manual',
    deps: { ...host.deps, subagentWatchdogMs: 50, recordError: (sessionId, message) => errors.push({ sessionId, message }) },
  })
  const elapsed = Date.now() - startedAt

  assert.equal(result.ok, true)
  assert.ok(elapsed < 3000, `必须有界返回，实际耗时 ${elapsed}ms`)
  assert.ok(host.order.some((item) => item.at === 'create'))
  assert.equal(errors.length >= 1, true)
  assert.match(errors[0].message, /收尾整体超时/)
})

test('ARB-18① 跳过分支必须把 phase:"skipped" 推到 wire 上（不是死枚举）', async () => {
  const states = []
  const ctx = { get: () => undefined } // subagents / sessionQuery 都没有 ⇒ 跳过分支
  const result = await drainSubagents({
    ctx,
    session: { id: 'origin-1' },
    config: { subagentDrainTimeoutMin: 10 },
    now: () => 0,
    sleep: async () => {},
    onState: (value) => states.push(value),
    onError: () => {},
  })

  assert.equal(result.skipped, true)
  assert.ok(states.some((value) => value !== null && value.phase === 'skipped'), `必须发出 skipped，实际：${JSON.stringify(states)}`)
  assert.equal(states[states.length - 1], null, '结束信号仍是 null')
})

test('ARB-18② 控制器持有者：skipped 驻留 ≥4 秒（> 客户端 3 秒轮询），其他状态即时清空', () => {
  assert.ok(DRAIN_SKIPPED_HOLD_MS > 3000, `驻留必须大于客户端 3 秒轮询周期，实际 ${DRAIN_SKIPPED_HOLD_MS}`)
  const timers = []
  const holder = createDrainStateHolder({
    setTimer: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer },
    clearTimer: (timer) => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1) },
  })

  const skipped = { phase: 'skipped', waitedSec: 0, timeoutMin: 10, interruptedCount: 0 }
  holder.push('s1', skipped)
  assert.deepEqual(holder.get(), skipped)
  holder.push('s1', null)
  assert.deepEqual(holder.get(), skipped, '结束信号后 skipped 必须继续可见（客户端下一轮还能拉到）')
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, DRAIN_SKIPPED_HOLD_MS)
  timers[0].fn() // 驻留到点
  assert.equal(holder.get(), null)

  // 非 skipped 状态：结束信号立刻清空（v1.1 行为不变）。
  holder.push('s1', { phase: 'waiting', waitedSec: 3, timeoutMin: 10, interruptedCount: 0 })
  holder.push('s1', null)
  assert.equal(holder.get(), null)
})

test('ARB-19 中途新冒出来的 continuable：也要 prompt + 记基线 + 到点被打断', async () => {
  const host = createHost({
    entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }],
    relistEntries: [
      { id: 'child-a', mode: 'continuable', label: 'A' },
      { id: 'child-new', mode: 'continuable', label: '新来的' },
    ],
    resident: new Set(['child-a', 'child-new']),
  })
  host.timing.set('child-a', { settledMs: 0, active: { since: 0 }, lastTurnCompleted: false })
  host.timing.set('child-new', runningTiming())
  host.setOnSleep(async () => { host.timing.set('child-a', settledTiming()) })

  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.deepEqual(host.prompts.map((item) => item.childSessionId), ['child-a', 'child-new'], '新冒出来的也必须被请收尾')
  assert.deepEqual(host.interrupts.map((item) => item.childId), ['child-new'], '到点只打断仍未交卷的新子代理')
  assert.ok(result.doc.includes('- 子代理 A（A）—— 已交卷'))
  assert.ok(result.doc.includes('- 子代理 新来的（新来的）—— 未交卷（等待 1 分钟后被打断）'))
})

test('ARB-20 降级①：服务不在但投影可读、且判不了在跑 ⇒ 跳过收尾（不报错），观察者仍要释放', async () => {
  const catalog = [{ id: 'cA', mode: 'continuable', label: 'A' }]
  const disposed = []
  const errors = []
  const ctx = {
    get: (name) => (name === 'sessionQuery'
      ? {
          observeSession: async () => ({
            projections: { values: { subagentCatalog: catalog } },
            dispose: () => disposed.push(true),
          }),
        }
      : undefined),
  }
  const result = await drainSubagents({
    ctx,
    session: { id: 'origin-1' },
    config: { subagentDrainTimeoutMin: 10 },
    now: () => 0,
    sleep: async () => {},
    onError: (message) => errors.push(message),
  })

  assert.equal(disposed.length, 1, '观察者必须释放')
  assert.equal(result.section, null, '判不了在跑 ⇒ 不列子代理小节')
  assert.equal(errors.length, 0, '读不到运行状态是本地降级，不算失败，不弹红条')
})

test('ARB-20 降级②：在跑但 subagents 服务不可用 ⇒ continuable 记「没走成收尾」，不误标"不支持收尾"', async () => {
  const catalog = [{ id: 'cA', mode: 'continuable', label: 'A' }]
  const errors = []
  const ctx = {
    get: (name) => {
      if (name === 'sessions') return { get: () => ({ id: 'cA' }) }
      if (name === 'sessionProjections') return { stateOf: () => ({ settledMs: 0, active: { since: 0 }, lastTurnCompleted: false }) }
      if (name === 'sessionQuery') {
        return { observeSession: async () => ({ projections: { values: { subagentCatalog: catalog } }, dispose: () => {} }) }
      }
      return undefined
    },
  }
  const result = await drainSubagents({
    ctx,
    session: { id: 'origin-1' },
    config: { subagentDrainTimeoutMin: 10 },
    now: () => 0,
    sleep: async () => {},
    onError: (message) => errors.push(message),
  })

  assert.ok(result.section.includes('- 子代理 A（A）—— 未交卷（没走成收尾）'), String(result.section))
  assert.equal(result.section.includes('该子代理不支持收尾'), false, 'continuable 不许被误标"不支持收尾"')
  assert.equal(result.skipped, true)
  assert.equal(errors.length, 1)
  assert.match(errors[0], /subagents 服务不可用/)
})

test('ARB-21 sessions.get() 返回 null 与 undefined 一视同仁（不算驻留 ⇒ 没在跑，不叫醒）', async () => {
  const host = createHost({ entries: [{ id: 'child-a', mode: 'continuable', label: 'A' }] })
  const originalGet = host.ctx.get.bind(host.ctx)
  host.ctx.get = (name) => (name === 'sessions' ? { get: () => null } : originalGet(name))

  const result = await performHandoff({
    ctx: host.ctx,
    config: resolveConfig({ summaryMode: 'structured', subagentDrainTimeoutMin: 1 }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(host.prompts.length, 0, 'null 也是"不在驻留" ⇒ 没在跑，不叫醒')
  assert.equal(host.interrupts.length, 0)
  assert.equal(result.doc.includes(`## ${SUBAGENT_DOC_SECTION}`), false, '文档仍是 5 小节')
})
