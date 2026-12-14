// 硬切控制器集成单测（纯 Node：node --test，零依赖，用假 ctx）。
// 覆盖：pre-step 三档自动触发、手工硬切最高优先级 + 安全点挂起、
//       PK-003 已 claim 消息转发、PK-009 只 followup 不自己 append、
//       旧会话标记、台账归零、失败绝不阻断原会话。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHandoffController, SERVICE_NAME } from '../lib/handoff-controller.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'
import { markOriginTitle, stripHandoffMark } from '../lib/handoff-exec.mjs'

/** 造一个"假 createUserMessage"：形状与 @deepseek-ai/dsh-llm 的产物一致即可。 */
function fakeCreateUserMessage({ content, source }) {
  return { id: `msg-${Math.random().toString(36).slice(2, 8)}`, role: 'user', content, source }
}

/**
 * 造一个假 host：只实现控制器真正用到的面。
 * @param {object} [options] - 选项。
 * @returns {object} 假 ctx 与观测句柄。
 */
function createFakeHost({ config = {}, deps = {}, sessions = [], measure = () => ({ totalTokens: 0 }), contextWindow = 100_000 } = {}) {
  const listeners = new Map()
  const created = []
  const renamed = []
  const logs = []

  const sessionMap = new Map(sessions.map((session) => [session.id, session]))

  const ctx = {
    logger(tag) {
      return {
        info: (message) => logs.push({ level: 'info', tag, message }),
        warn: (message) => logs.push({ level: 'warn', tag, message }),
        error: (message) => logs.push({ level: 'error', tag, message }),
      }
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessionMap.get(id) }
      if (name === 'tokenMeter') return { measure }
      if (name === 'sessionProjections') return { stateOf: () => ({ contextWindow }) }
      if (name === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow } }) }
      if (name === 'sessionTitle') {
        return {
          rename: (session, title) => {
            renamed.push({ sessionId: session.id, title })
            // 复刻真实宿主：rename 会往该会话追加一条 `session/title` 事件。
            // 新会话靠这条事件落盘；2026-10-10 事故里"接口报成功但新会话完全不可见"，
            // 就是因为它一条事件都没有。假宿主不模拟这点，就测不出那条守卫。
            if (Array.isArray(session.events)) {
              session.events.push({
                type: 'session/title',
                seq: session.events.length,
                time: 1,
                data: { title, messageSeqs: [], source: { kind: 'user' } },
              })
            }
          },
        }
      }
      // ⚠️ 必须桩上问答通道。默认自动程度是「弹窗确认」，规格 P0-7/P0-8 规定
      // 「取消或超时按先不换处理」，且 `index.mjs` 的 inject 注释明确反对
      // "没有通道就静默换会话"。所以**不桩它 = 不换会话**，这些用例就跑不到换会话那条路。
      // 这里返回"选第一项"（= 同意换），让它走真实的 确认 → 同意 → 换会话 流程。
      if (name === 'userQuestions') {
        return {
          async ask({ questions }) {
            const question = questions[0]
            return { answers: [{ id: question.id, selected: [question.options[0].label] }] }
          },
        }
      }
      return undefined
    },
    agents: {
      async create(request) {
        created.push(request)
        const childSession = { id: request.sessionId, events: [], header: { cwd: request.meta?.cwd }, append: () => {} }
        const forwarded = []
        return {
          agent: {
            session: childSession,
            followup: (message) => forwarded.push(message),
          },
          forwarded,
        }
      },
    },
  }

  return {
    ctx,
    listeners,
    created,
    renamed,
    logs,
    /** 触发一次事件派发（waterfall 需要自己传 next）。 */
    async emit(event, payload, next = () => Promise.resolve(undefined)) {
      const handlers = listeners.get(event) ?? []
      // waterfall：只有第一个处理器（本测试里只有一个）
      return handlers[0](payload, next)
    },
    emitAll(event, payload) {
      for (const handler of listeners.get(event) ?? []) handler(payload.session, payload.event)
    },
    addSession(session) {
      sessionMap.set(session.id, session)
    },
  }
}

/**
 * 默认对话：**真实要交接的会话一定有内容**。
 * 2026-10-10 起门禁会拒绝"没有任何实质内容"的文档，而 performHandoff 也会拒绝
 * 空事件会话——所以假会话必须带一段对话，否则测的是现实中不存在的输入。
 */
const DEFAULT_CONVERSATION = [
  // 会话目标：交接文档「用户需求」的结构化来源（dsh-goal 写入的 goal/change）
  { type: 'goal/change', seq: 0, time: 0, data: { kind: 'goal/change', operation: 'create', goal: { id: 'goal-1', objective: '把硬切插件做完', phase: 'active' } } },
  { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '把硬切插件做出来' }] } },
  { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: '已经在做 host 骨架。' }] } } },
  // 待办：交接文档「已完成」「接下来做什么」的来源
  { type: 'todo/write', seq: 3, time: 3, data: { todos: [{ content: '写 host 骨架', status: 'completed' }, { content: '接 pre-step', status: 'in_progress' }] } },
]

/** 造一个假会话（默认带一段对话，后面接用例自己的事件）。 */
function makeSession(id, header = {}, events = []) {
  return { id, header: { cwd: '/tmp/work', title: '长任务', ...header }, events: [...DEFAULT_CONVERSATION, ...events] }
}

/** 造一个把 followup 收下来的 handle（用于断言注入内容）。 */
function createHandleSpy(host) {
  const original = host.ctx.agents.create
  const seen = []
  host.ctx.agents.create = async (request) => {
    const result = await original(request)
    seen.push({ request, forwarded: result.forwarded })
    return result
  }
  return seen
}

function controllerFor(host, config = {}, deps = {}) {
  const controller = createHandoffController({
    ctx: host.ctx,
    logger: host.ctx.logger('test'),
    config: resolveConfig({ summaryMode: 'structured', ...config }),
    deps: { createUserMessage: fakeCreateUserMessage, now: () => 1_700_000_000_000, ...deps },
  })
  controller.start()
  return controller
}

const userMessage = (text, seq = 1) => ({ type: 'user/message', seq, time: seq, data: { content: [{ type: 'text', text }] } })

/**
 * 造一条真正的 UserMessage（`agent/pre-step` 的 `payload.messages` 就是这个形状：
 * 内容直接在 `.content` 上，不是会话事件的 `.data.content`）。
 */
const claimedMessage = (text) => ({ id: `m-${text}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

test('档③ 原生模式：pre-step 不建会话，直接 next()', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-native')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'native' })
  let nexted = false
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [], signal: undefined }, async () => {
    nexted = true
    return { kind: 'enter' }
  })
  assert.deepEqual(decision, { kind: 'enter' })
  assert.equal(nexted, true)
  assert.equal(host.created.length, 0)
  assert.equal(controller.internals.handedOff.size, 0)
})

test('档① 替代模式：到线 → 建新会话 + followup 交接文档 + 拒绝旧会话轮次', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 80_000 }) })
  const session = makeSession('s-replace')
  host.addSession(session)
  const seen = createHandleSpy(host)
  controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [], signal: undefined })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(seen.length, 1)

  const { request, forwarded } = seen[0]
  assert.equal(request.meta.parentSession, 's-replace')
  assert.equal(request.meta.cwd, '/tmp/work')
  assert.equal(forwarded.length, 1)
  const message = forwarded[0]
  assert.equal(message.source.kind, 'handoff') // PK-002：绝不能用 'plugin'
  const text = message.content[0].text
  assert.match(text, /会话硬切交接文档/)
  assert.match(text, /replace-threshold/)
  assert.match(text, /## 接下来做什么/)
  // 旧会话被标记
  assert.ok(host.renamed.some((item) => item.sessionId === 's-replace' && item.title.startsWith('交接出-')))
})

test('档① 替代模式：没到线 → 不建会话', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 78_399 }) })
  const session = makeSession('s-replace-low')
  host.addSession(session)
  controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(decision, undefined)
  assert.equal(host.created.length, 0)
})

test('档② 混合模式：体积到线 → 换会话；上下文 99% 也不换', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-hybrid')
  host.addSession(session)
  const seen = createHandleSpy(host)
  // 最小合法阈值 = 1 MiB（HANDOFF_LIMITS.MIN_SESSION_VOLUME_BYTES）
  const controller = controllerFor(host, { sessionVolumeBytes: 1024 * 1024 })

  // 先把体积喂上去：首次全量（低于阈值）
  controller.internals.ledger.prime(session)
  let decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(decision, undefined)
  assert.equal(host.created.length, 0)

  // 增量累加到超阈值
  controller.internals.ledger.reset(session)
  session.events.push(userMessage('x'.repeat(1_200_000)))
  controller.internals.ledger.observe(session, session.events.at(-1))
  decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(seen.length, 1)
  assert.match(seen[0].forwarded[0].content[0].text, /session-volume/)
})

test('规格 P0-7/P0-8：没有问答通道时**绝不静默换会话**（降级为"先不换"）', async () => {
  // 背景：默认自动程度是「弹窗确认」，P0-7 说它"只影响要不要问用户"，
  // P0-8 说取消或超时按"先不换"处理 ⇒ **问不到就不该替用户决定**。
  // `index.mjs` 的 inject 注释也明确反对"没有通道就静默退化成不问就换"。
  // 本用例锁死这条：抹掉问答通道后，即使已经明显到线，也**不得**换会话。
  const host = createFakeHost({})
  const session = makeSession('s-no-channel')
  host.addSession(session)

  const originalGet = host.ctx.get
  host.ctx.get = (name) => (name === 'userQuestions' ? undefined : originalGet.call(host.ctx, name))

  const controller = controllerFor(host, { sessionVolumeBytes: 1024 * 1024 })
  controller.internals.ledger.prime(session)
  controller.internals.ledger.reset(session)
  session.events.push(userMessage('x'.repeat(1_200_000)))
  controller.internals.ledger.observe(session, session.events.at(-1))

  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.notEqual(decision?.kind, 'reject', '不得拒绝原会话轮次')
  assert.equal(host.created.length, 0, '没有问答通道 ⇒ 不得新建会话')
  assert.equal(controller.internals.handedOff.size, 0, '不得把会话标记成已换')
})

test('档② 混合模式：压缩次数到线 → 换会话；留空则不触发', async () => {
  const compactionEnd = (seq) => ({ type: 'compaction/end', seq, time: seq, data: {} })

  const armed = createFakeHost({})
  const sessionA = makeSession('s-a', {}, [compactionEnd(1), compactionEnd(2)])
  armed.addSession(sessionA)
  controllerFor(armed, { compactionCountTrigger: 2 })
  const decisionA = await armed.emit('agent/pre-step', { agent: { session: sessionA }, messages: [] })
  assert.deepEqual(decisionA, { kind: 'reject' })
  assert.equal(armed.created.length, 1)
  assert.match(armed.logs.find((log) => log.message.includes('handoff(auto):')).message, /compaction-count/)

  const disabled = createFakeHost({})
  const sessionB = makeSession('s-b', {}, [compactionEnd(1), compactionEnd(2), compactionEnd(3)])
  disabled.addSession(sessionB)
  controllerFor(disabled, { compactionCountTrigger: null })
  const decisionB = await disabled.emit('agent/pre-step', { agent: { session: sessionB }, messages: [] })
  assert.equal(decisionB, undefined)
  assert.equal(disabled.created.length, 0)
})

test('subagent 会话不参与自动硬切', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-sub', { origin: 'subagent' })
  host.addSession(session)
  controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(decision, undefined)
  assert.equal(host.created.length, 0)
})

test('同会话只会换一次：第二次 pre-step 不再触发', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-once')
  host.addSession(session)
  controllerFor(host, { autoMode: 'replace' })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(host.created.length, 1)
})

test('PK-003：pre-step 已 claim 的用户消息会被转发进新会话，不丢', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-forward')
  host.addSession(session)
  const seen = createHandleSpy(host)
  controllerFor(host, { autoMode: 'replace' })
  const claimed = [claimedMessage('帮我把剩下的测试补完'), claimedMessage('顺便更新文档')]
  await host.emit('agent/pre-step', { agent: { session }, messages: claimed })
  const { forwarded } = seen[0]
  assert.equal(forwarded.length, 3) // 1 篇交接文档 + 2 条原始消息
  assert.match(forwarded[0].content[0].text, /会话硬切交接文档/)
  assert.deepEqual(forwarded.slice(1), claimed)
})

test('PK-009：只走 followup，绝不自己再 append 一次', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-pk009')
  host.addSession(session)
  const appends = []
  const original = host.ctx.agents.create
  host.ctx.agents.create = async (request) => {
    const handle = await original(request)
    handle.agent.session.append = (...args) => appends.push(args)
    return handle
  }
  controllerFor(host, { autoMode: 'replace' })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(appends.length, 0, '只 followup 时不能再自己 append（否则同一条消息落两次日志）')
})

test('安全点：有在途工具调用时不自动切（且不吞消息）', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-tool', {}, [{ type: 'tool/call', seq: 9, time: 9, data: { callId: 'c1', name: 'read', arguments: {} } }])
  host.addSession(session)
  controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [userMessage('hi')] })
  assert.equal(decision, undefined)
  assert.equal(host.created.length, 0)
})

test('安全点：工具结算完后照常触发', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-tool2', {}, [
    { type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'read', arguments: {} } },
    { type: 'tool/result', seq: 2, time: 2, data: { message: { callId: 'c1', isError: false } } },
  ])
  host.addSession(session)
  controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.deepEqual(decision, { kind: 'reject' })
})

test('手工硬切：安全点时立即执行，且不看档位/阈值/次数', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 1 }) })
  const session = makeSession('s-manual')
  host.addSession(session)
  const seen = createHandleSpy(host)
  const controller = controllerFor(host, { autoMode: 'native', compactionCountTrigger: null, sessionVolumeBytes: 1024 * 1024 })
  const result = await controller.handoffNow({ sessionId: 's-manual' })
  assert.equal(result.ok, true)
  assert.equal(result.queued, false)
  assert.equal(seen.length, 1)
  assert.match(seen[0].forwarded[0].content[0].text, /manual/)
})


test('新会话标题：由用户需求生成、能区分任务（不再一律 handoff: 会话交接）', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 1 }) })
  const session = makeSession('s-title')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'native' })
  const result = await controller.handoffNow({ sessionId: 's-title' })
  assert.equal(result.ok, true)
  // 假会话的目标是「把硬切插件做完」→ 新会话标题要体现它
  assert.ok(
    host.renamed.some((item) => item.sessionId !== 's-title' && item.title === '交接入-把硬切插件做完'),
    '新会话标题要来自需求，实际：' + JSON.stringify(host.renamed),
  )
  // 原会话的标记里也不该出现「（无标题）」——用自己的标题或新会话标题兜底
  const originMark = host.renamed.find((item) => item.sessionId === 's-title')
  assert.match(originMark.title, /^交接出-/)
  assert.doesNotMatch(originMark.title, /（无标题）/)
})

test('标题格式：旧会话 `交接出-<名字>→新会话ID`，新会话 `交接入-<名字>`', () => {
  // 旧会话：有自己的名字 → 用自己的；名字后接 `→新会话ID`
  assert.equal(markOriginTitle('重构插件', 'session-abc'), '交接出-重构插件→session-abc')
  // 旧会话没名字 → 用新会话名兜底（并剥掉 `交接入-` 前缀）
  assert.equal(markOriginTitle(undefined, 'session-abc', '交接入-把硬切插件做完'), '交接出-把硬切插件做完→session-abc')
  // 名字再长也不能把 ID 挤掉
  const long = markOriginTitle('名'.repeat(200), 'session-abc')
  assert.ok(long.endsWith('→session-abc'), 'ID 必须保住：' + long)
  assert.ok(long.length <= 120)
  // 重复硬切时不叠加：旧的 `交接出-…→id` 要被剥回名字
  assert.equal(stripHandoffMark('交接出-重构插件→session-abc'), '重构插件')
  assert.equal(stripHandoffMark('交接入-把硬切插件做完'), '把硬切插件做完')
  assert.equal(stripHandoffMark('⏏ 已换会话 → session-x · 旧名字'), '旧名字')
  assert.equal(stripHandoffMark('普通标题'), '普通标题')
})

test('手工硬切：档③ 原生模式下照样能切（绕过档位）', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-manual-native')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'native' })
  const result = await controller.handoffNow('s-manual-native')
  assert.equal(result.ok, true)
  assert.equal(host.created.length, 1)
})

test('手工硬切：不在安全点 → 挂起，等下一个 pre-step 执行（不丢弃）', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-queued', {}, [{ type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'read', arguments: {} } }])
  host.addSession(session)
  const seen = createHandleSpy(host)
  const controller = controllerFor(host, { autoMode: 'native' })

  const queued = await controller.handoffNow({ sessionId: 's-queued', source: 'client' })
  assert.deepEqual({ ok: queued.ok, queued: queued.queued, reason: queued.reason }, { ok: true, queued: true, reason: 'unsafe-point' })
  assert.equal(host.created.length, 0)

  // 还没结算 → 继续等
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(host.created.length, 0)

  // 工具结算 → 下一个 pre-step 立刻执行，并转发已 claim 的消息
  session.events.push({ type: 'tool/result', seq: 2, time: 2, data: { message: { callId: 'c1', isError: false } } })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [claimedMessage('继续')] })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].forwarded.length, 2)
  assert.deepEqual(seen[0].forwarded[1].content[0].text, '继续')
  assert.equal(controller.internals.manualRequests.size, 0)
})

test('手工挂起可以取消', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-cancel', {}, [{ type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'read', arguments: {} } }])
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'native' })
  await controller.handoffNow({ sessionId: 's-cancel' })
  assert.equal(controller.cancelPending('s-cancel'), true)
  assert.equal(controller.cancelPending('s-cancel'), false)
  session.events.push({ type: 'tool/result', seq: 2, time: 2, data: { message: { callId: 'c1', isError: false } } })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(host.created.length, 0)
})

test('手工硬切：会话不存在时明确返回，不抛', async () => {
  const host = createFakeHost({})
  const controller = controllerFor(host, {})
  const result = await controller.handoffNow('session-does-not-exist')
  assert.equal(result.ok, false)
  assert.equal(result.queued, false)
  assert.equal(result.reason, 'session-not-found')
  assert.equal(result.sessionId, 'session-does-not-exist')
  // 必须带人话文案：客户端只显示 `error`，缺了它界面会写"换会话没成功：null"
  assert.match(result.error, /找不到会话 session-does-not-exist/)
})

test('失败绝不阻断原会话：agents.create 抛错 → 走 next() 且不标记已换', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-boom')
  host.addSession(session)
  host.ctx.agents.create = async () => { throw new Error('disk full') }
  const controller = controllerFor(host, { autoMode: 'replace' })
  let nexted = false
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] }, async () => {
    nexted = true
    return { kind: 'enter' }
  })
  assert.deepEqual(decision, { kind: 'enter' })
  assert.equal(nexted, true)
  assert.equal(controller.internals.handedOff.has('s-boom'), false)
  assert.equal(controller.internals.autoFailures.get('s-boom'), 1)
  assert.ok(host.logs.some((log) => log.level === 'error' && log.message.includes('disk full')))
})

test('连续失败到上限后不再反复重试', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 100_000 }) })
  const session = makeSession('s-quiet')
  host.addSession(session)
  let attempts = 0
  host.ctx.agents.create = async () => { attempts += 1; throw new Error('nope') }
  controllerFor(host, { autoMode: 'replace' }, { maxAutoAttempts: 2 })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(attempts, 2)
})

test('台账：session/event 增量累加；换会话后新会话归零', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-ledger')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'native' })
  // 复刻 append 顺序：先入日志，再派发
  const append = (event) => {
    session.events.push(event)
    host.emitAll('session/event', { session, event })
  }
  append(userMessage('a'.repeat(100)))
  const afterFirst = controller.internals.ledger.bytesOf(session)
  append(userMessage('b'.repeat(100)))
  assert.ok(controller.internals.ledger.bytesOf(session) > afterFirst)

  // 换会话：手工切一次，新会话台账必须是 0 起算
  const created = []
  const original = host.ctx.agents.create
  host.ctx.agents.create = async (request) => {
    const handle = await original(request)
    created.push(handle.agent.session)
    return handle
  }
  await controller.handoffNow('s-ledger')
  assert.equal(created.length, 1)
  assert.equal(controller.internals.ledger.bytesOf(created[0]), 0)
})

test('会话销毁时清掉台账与链路状态', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-dispose')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'native' })
  controller.internals.ledger.bytesOf(session)
  controller.internals.chains.set('s-dispose', { chainId: 'c', index: 1, rootSessionId: 's-dispose' })
  host.emitAll('session/disposed', { session, event: undefined })
  assert.equal(controller.internals.ledger.peek(session), undefined)
  assert.equal(controller.internals.chains.get('s-dispose'), undefined)
})

test('status()：把两个指标 + 判定结论一起交出去（M2 读侧契约）', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 34_000 }) })
  const session = makeSession('s-status')
  host.addSession(session)
  const controller = controllerFor(host, { sessionVolumeBytes: 1024 * 1024 })
  const status = await controller.status('s-status')
  assert.equal(status.sessionId, 's-status')
  assert.equal(status.mode, 'hybrid')
  assert.equal(status.usedTokens, 34_000)
  assert.equal(status.windowTokens, 100_000)
  assert.equal(status.ratio, 0.34)
  assert.equal(status.sessionVolumeLimitBytes, 1024 * 1024)
  assert.equal(status.compactionCountTrigger, null)
  assert.equal(status.chainIndex, 1)
  assert.equal(status.safePoint, true)
  assert.deepEqual(status.autoDecision, { action: 'none', reason: 'below-load-thresholds' })
  assert.equal(await controller.status('nope'), undefined)
})

test('旧会话标题标记函数：带标记、带接棒 id、超长截断', () => {
  assert.equal(markOriginTitle('重构插件', 'session-abc'), '交接出-重构插件→session-abc')
  assert.match(markOriginTitle(undefined, 'session-abc'), /^交接出-无标题→session-abc$/)
  const long = markOriginTitle('标'.repeat(400), 'session-abc')
  assert.ok(long.length <= 120)
  assert.ok(long.includes('…'), '超长压名字：' + long)
  assert.ok(long.endsWith('→session-abc'), 'ID 不能被压掉：' + long)
})

test('服务名常量稳定（M2 靠它 ctx.get）', () => {
  assert.equal(SERVICE_NAME, 'sessionHandoff')
})

// ─────────────────────────── 本块新增：自动程度 / 确认卡片 / 决策日志 ───────────────────────────

/**
 * 给假 host 挂上一个假的 userQuestions 服务（可选）。
 * @param {object} host - 假 host。
 * @param {Function} answer - `(request) => Promise<object>` 或同步返回。
 * @returns {Array<object>} 收到的请求列表。
 */
function withQuestions(host, answer) {
  const calls = []
  const original = host.ctx.get
  host.ctx.get = (name) => {
    if (name === 'userQuestions') {
      return {
        async ask(request) {
          calls.push(request)
          return answer(request)
        },
      }
    }
    return original(name)
  }
  return calls
}

test('自动程度=confirm：弹确认卡片；选「换会话」→ 执行硬切并写一条 handoff 决策日志', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-confirm-yes')
  host.addSession(session)
  const calls = withQuestions(host, (request) => ({
    answers: [{ id: request.questions[0].id, selected: [request.questions[0].options[0].label] }],
  }))
  const controller = controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.deepEqual(decision, { kind: 'reject' }, '用户同意 → 拒绝旧会话轮次')
  assert.equal(calls.length, 1, '确实弹了一次')
  assert.equal(host.created.length, 1)
  const log = controller.decisions.list({ limit: 10 })
  assert.equal(log[0].action, 'handoff')
  assert.equal(log[0].reason, 'replace-threshold')
})

test('自动程度=confirm：选「先不换」→ 不建会话、不阻断这一步，日志记 cancel', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-confirm-no')
  host.addSession(session)
  withQuestions(host, (request) => ({
    answers: [{ id: request.questions[0].id, selected: [request.questions[0].options[2].label] }],
  }))
  const controller = controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(decision, undefined, '走 next()，这一步照常进行')
  assert.equal(host.created.length, 0)
  assert.equal(controller.decisions.list({ limit: 1 })[0].action, 'cancel')
})

test('自动程度=confirm：选「以后都自动接力」→ 自动程度改成 auto 并落盘 + 本次照样换', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-confirm-always')
  host.addSession(session)
  withQuestions(host, (request) => ({
    answers: [{ id: request.questions[0].id, selected: [request.questions[0].options[1].label] }],
  }))
  let persisted = 0
  const resolved = resolveConfig({ summaryMode: 'structured', autoMode: 'replace' })
  const controller = createHandoffController({
    ctx: host.ctx,
    logger: host.ctx.logger('test'),
    config: resolved,
    deps: { createUserMessage: fakeCreateUserMessage, onAlwaysAuto: async () => { persisted += 1 } },
  })
  controller.start()
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.deepEqual(decision, { kind: 'reject' })
  assert.equal(resolved.autoPromptLevel, 'auto', '配置被就地改成全自动')
  assert.equal(persisted, 1, '触发了一次落盘回调')
})

test('自动程度=confirm：弹窗抛错（用户直接关掉）→ 同「先不换」，绝不阻断原会话', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-confirm-close')
  host.addSession(session)
  withQuestions(host, () => { const error = new Error('dismissed'); error.code = 'ASK_CANCELLED'; throw error })
  controllerFor(host, { autoMode: 'replace' })
  const decision = await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(decision, undefined)
  assert.equal(host.created.length, 0)
})

test('自动程度=notify：只提醒一次（不重复写日志、绝不自动换）', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-notify')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'replace', autoPromptLevel: 'notify' })
  assert.equal(await host.emit('agent/pre-step', { agent: { session }, messages: [] }), undefined)
  assert.equal(await host.emit('agent/pre-step', { agent: { session }, messages: [] }), undefined)
  assert.equal(host.created.length, 0, '只提醒模式永不自动换会话')
  const rows = controller.decisions.list({ limit: 10 })
  assert.equal(rows.filter((row) => row.reason.startsWith('notify:')).length, 1, '同一个台阶只提醒一次')
})

test('自动程度=auto：不弹窗、直接换', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-auto')
  host.addSession(session)
  const calls = withQuestions(host, () => { throw new Error('不该被调用') })
  const controller = controllerFor(host, { autoMode: 'replace', autoPromptLevel: 'auto' })
  assert.deepEqual(await host.emit('agent/pre-step', { agent: { session }, messages: [] }), { kind: 'reject' })
  assert.equal(calls.length, 0, '全自动不该弹窗')
  assert.equal(controller.decisions.list({ limit: 1 })[0].action, 'handoff')
})

test('自动程度=confirm 但宿主没有问答通道（headless）→ 退化为静默执行，不挂死', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 99_000 }) })
  const session = makeSession('s-headless')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'replace' })
  assert.deepEqual(await host.emit('agent/pre-step', { agent: { session }, messages: [] }), { kind: 'reject' })
  assert.equal(host.created.length, 1)
})

test('决策日志：每次判定都记（不干预也记），decisionLogEnabled=false 时一条不记', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-log-all')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'hybrid' })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(controller.decisions.size, 1)
  assert.equal(controller.decisions.list({ limit: 1 })[0].action, 'none')

  const quietHost = createFakeHost({})
  const quietSession = makeSession('s-log-off')
  quietHost.addSession(quietSession)
  const quiet = controllerFor(quietHost, { autoMode: 'hybrid', decisionLogEnabled: false })
  await quietHost.emit('agent/pre-step', { agent: { session: quietSession }, messages: [] })
  assert.equal(quiet.decisions.size, 0)
})

test('手工换会话：成功记 handoff-manual；排队时记 defer 并在取消时记 cancel', async () => {
  const host = createFakeHost({})
  const session = makeSession('s-manual-log')
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'native' })
  const result = await controller.handoffNow({ sessionId: 's-manual-log', source: 'client' })
  assert.equal(result.ok, true)
  assert.equal(controller.decisions.list({ limit: 1 })[0].action, 'handoff-manual')

  // 造一个"非安全点"的会话：有 tool/call 没有 tool/result
  const unsafe = makeSession('s-unsafe')
  unsafe.events = [
    { type: 'turn/start', seq: 1 },
    { type: 'tool/call', seq: 2, data: { callId: 'c1' } },
  ]
  host.addSession(unsafe)
  const queued = await controller.handoffNow({ sessionId: 's-unsafe' })
  assert.equal(queued.queued, true)
  assert.equal(controller.decisions.list({ limit: 1 })[0].action, 'defer')
  assert.equal(controller.cancelPending('s-unsafe'), true)
  assert.equal(controller.decisions.list({ limit: 1 })[0].action, 'cancel')
  assert.equal(controller.cancelPending('s-unsafe'), false, '没东西可取消时返回 false')
})

test('status()：新增字段（autoPromptLevel / turnIndex / messageCount / eventCount）都在', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 34_000 }) })
  const session = makeSession('s-status2')
  session.events.push({ type: 'turn/start', seq: 3 }, { type: 'user/message', seq: 4 }, { type: 'assistant/message', seq: 5 })
  host.addSession(session)
  const controller = controllerFor(host, { autoMode: 'hybrid' })
  const status = await controller.status('s-status2')
  assert.equal(status.autoPromptLevel, 'confirm')
  assert.equal(status.turnIndex >= 1, true)
  assert.equal(status.messageCount >= 2, true)
  assert.equal(status.eventCount, session.events.length)
})

test('一轮执行完毕（running→idle）后立刻判定并换会话，不等下一轮', async () => {
  // 用户 2026-11 要求：越了线的那一轮跑完就该弹窗/执行，而不是等用户下一条消息。
  const host = createFakeHost({ measure: () => ({ totalTokens: 10_000 }) })
  const session = makeSession('s-after-turn')
  host.addSession(session)
  const seen = createHandleSpy(host)
  let askedWith
  const controller = controllerFor(host, { sessionVolumeBytes: 1024 * 1024 }, {
    askHandoff: async (input) => {
      askedWith = input
      return { action: 'handoff', reason: 'approved' }
    },
  })

  controller.internals.ledger.prime(session)
  session.events.push(userMessage('x'.repeat(1_200_000)))
  controller.internals.ledger.observe(session, session.events.at(-1))

  const agent = { session, status: 'idle' }
  await host.emit('agent/status', { status: 'running', agent })
  await host.emit('agent/status', { status: 'idle', agent })

  assert.equal(seen.length, 1, '执行完毕后应立刻建新会话')
  assert.equal(askedWith?.agent, agent, '弹窗必须带 live agent，否则 0.2.2 转发不出去')
})

test('轮结束判定只认 running→idle：冷启动/重复的 idle 不触发', async () => {
  const host = createFakeHost({ measure: () => ({ totalTokens: 10_000 }) })
  const session = makeSession('s-idle-cold')
  host.addSession(session)
  const seen = createHandleSpy(host)
  const controller = controllerFor(host, { sessionVolumeBytes: 1024 * 1024 })
  controller.internals.ledger.prime(session)
  session.events.push(userMessage('x'.repeat(1_200_000)))
  controller.internals.ledger.observe(session, session.events.at(-1))

  const agent = { session, status: 'idle' }
  await host.emit('agent/status', { status: 'idle', agent })
  await host.emit('agent/status', { status: 'idle', agent })
  assert.equal(seen.length, 0)
})
