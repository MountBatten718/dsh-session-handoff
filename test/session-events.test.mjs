// 会话事件契约单测（纯 Node：node --test，零依赖）。
//
// 背景（2026-10-10 空交接文档事故）：
//   真实宿主 `Session` 类**没有 `.events` 属性**，只有 `snapshotEvents()`。
//   旧代码直读 `session.events` 并把它兜成空数组，于是交接文档 8 小节全空、
//   安全点判定恒为"安全"、`/handoff` 命令直接抛 `events is not iterable`。
//
// 这个文件专门守这条契约：**假会话只暴露 `snapshotEvents()`，不提供 `events` 属性**，
// 复刻真实宿主的形状，防止未来再退回"直读 .events"的写法。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EVENTS_UNAVAILABLE_REASON, sessionEvents } from '../lib/session-events.mjs'
import { isSafePoint } from '../lib/handoff-safety.mjs'
import { checkHandoffDocument, sectionBodyOf } from '../lib/handoff-doc.mjs'
import { performHandoff } from '../lib/handoff-exec.mjs'

const userEvent = (text, seq) => ({ type: 'user/message', seq, time: seq, data: { content: [{ type: 'text', text }] } })
const assistantEvent = (text, seq) => ({ type: 'assistant/message', seq, time: seq, data: { message: { content: [{ type: 'text', text }] } } })

/** 真实宿主形状：**只有 snapshotEvents()，没有 events 属性**。 */
function realContractSession({ id = 'session-real', events = [], header = {} } = {}) {
  const session = {
    id,
    header: { cwd: '/tmp/work', agentPreset: 'standard', title: '真实契约会话', ...header },
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
  }
  // 断言真实契约：这个假会话上确实没有 .events（加了就等于测试自己作弊）
  assert.equal('events' in session, false, '真实宿主形状不许带 events 属性')
  return session
}

/** 造一个只实现 performHandoff 真正用到面的假 ctx。 */
function fakeHost() {
  const created = []
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry' || name === 'sessionTitle' || name === 'agentPresets') return undefined
      return undefined
    },
    agents: {
      async create(request) {
        const forwarded = []
        created.push(request)
        return { agent: { session: { id: request.sessionId }, followup: (message) => forwarded.push(message) }, forwarded }
      },
    },
  }
  return { ctx, created }
}

const fakeCreateUserMessage = ({ content, source }) => ({ role: 'user', content, source })

test('sessionEvents：优先 snapshotEvents()，其次 events 数组，都没有则 undefined', () => {
  const events = [userEvent('你好', 1)]
  assert.deepEqual(sessionEvents({ snapshotEvents: () => events }), events)
  assert.deepEqual(sessionEvents({ events }), events)
  // snapshotEvents 抛错时退回 events（不许把读取失败变成崩溃）
  assert.deepEqual(sessionEvents({ snapshotEvents: () => { throw new Error('boom') }, events }), events)
  // snapshotEvents 返回非数组 → 不算可读
  assert.equal(sessionEvents({ snapshotEvents: () => null }), undefined)
  assert.equal(sessionEvents({}), undefined)
  assert.equal(sessionEvents(null), undefined)
  assert.equal(sessionEvents(undefined), undefined)
})

test('安全点：真实契约会话（只有 snapshotEvents）能读到事件，不再是"恒安全"', () => {
  const withCall = realContractSession({
    events: [{ type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'read' } }],
  })
  assert.equal(isSafePoint(sessionEvents(withCall)), false, '有在途工具调用 → 不安全')
  const settled = realContractSession({
    events: [
      { type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'read' } },
      { type: 'tool/result', seq: 2, time: 2, data: { message: { callId: 'c1' } } },
    ],
  })
  assert.equal(isSafePoint(sessionEvents(settled)), true)
  // 读不到的会话 → 保守判不安全（fail-closed）
  assert.equal(isSafePoint(sessionEvents({})), false)
})

test('performHandoff：真实契约会话（只有 snapshotEvents）能生成**有内容**的文档', async () => {
  const { ctx, created } = fakeHost()
  const session = realContractSession({
    events: [
      { type: 'goal/change', seq: 0, time: 0, data: { goal: { objective: '把硬切插件的会话事件读取接到真实宿主契约上，别再把会话原文当交接文档。' } } },
      userEvent('把硬切插件的会话事件读取接到真实宿主契约上。', 1),
      assistantEvent('已经定位根因：宿主 Session 没有 .events 属性。', 2),
      { type: 'todo/write', seq: 3, time: 3, data: { todos: [{ content: '定位根因', status: 'completed' }, { content: '补真契约回归用例', status: 'in_progress' }] } },
    ],
  })
  const result = await performHandoff({
    ctx,
    logger: undefined,
    config: { summaryMode: 'structured' },
    session,
    reason: 'manual',
    deps: { createUserMessage: fakeCreateUserMessage, newSessionId: () => 'session-child' },
  })
  assert.equal(result.ok, true)
  assert.equal(created.length, 1, '应当建了一个新会话')
  assert.equal(checkHandoffDocument(result.doc).ok, true, '生成的文档必须过门禁')
  // 2026-10-10 用户定调：文档不搬运会话原文 → 校验"已做 / 要做"这两类事实项
  assert.match(sectionBodyOf(result.doc, '已完成'), /定位根因/)
  assert.match(sectionBodyOf(result.doc, '接下来做什么'), /接下来要做：[\s\S]*- 补真契约回归用例/)
  assert.match(sectionBodyOf(result.doc, '用户需求'), /会话事件读取接到真实宿主契约上/, '「用户需求」来自会话目标（用户原话）')
})

test('performHandoff：读不到事件 → 拒绝硬切，且**不建新会话**', async () => {
  const { ctx, created } = fakeHost()
  const result = await performHandoff({
    ctx,
    logger: undefined,
    config: { summaryMode: 'structured' },
    session: realContractSession(), // 只有 snapshotEvents()，但也没有 events 属性 → 可读（空数组）
    reason: 'manual',
    deps: { createUserMessage: fakeCreateUserMessage },
  })
  // 空数组走的是另一条拒绝（no-events）
  assert.equal(result.ok, false)
  assert.equal(result.code, 'no-events')
  assert.equal(created.length, 0, '拒绝时不许建会话')

  const unreadable = await performHandoff({
    ctx,
    logger: undefined,
    config: { summaryMode: 'structured' },
    session: { id: 'session-no-reader', header: { cwd: '/tmp/work' } },
    reason: 'manual',
    deps: { createUserMessage: fakeCreateUserMessage },
  })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.code, 'events-unavailable')
  assert.equal(unreadable.error, EVENTS_UNAVAILABLE_REASON)
  assert.equal(created.length, 0, '拒绝时不许建会话')
})


test('模型叙事失败重试时**去掉 reasoningEffort**（某些模型不支持 off，2026-10-12 实测）', async () => {
  const session = realContractSession({
    events: [
      { type: 'goal/change', seq: 0, time: 0, data: { goal: { objective: '把硬切插件做完' } } },
      userEvent('把硬切插件做完', 1),
      { type: 'todo/write', seq: 2, time: 2, data: { todos: [{ content: '写骨架', status: 'completed' }] } },
    ],
  })
  const seen = []
  const { ctx } = fakeHost()
  const result = await performHandoff({
    ctx,
    config: { summaryMode: 'llm', reasoningEffort: 'off' },
    session,
    reason: 'manual',
    deps: {
      createUserMessage: ({ content, source }) => ({ role: 'user', content, source }),
      newSessionId: () => 'session-retry',
      // 第一次按配置的 'off' 调用 → 模拟"该模型不支持 off"被拒；第二次必须不再带 off
      narrate: async ({ config }) => {
        seen.push(config.reasoningEffort)
        if (config.reasoningEffort === 'off') throw new Error('provider does not support reasoning effort "off"')
        return '## 用户需求\n把硬切插件的交接文档修好'
      },
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(seen, ['off', 'inherit'], '第一次按配置、重试必须去掉该字段')
})

test('会话记忆足够时：预算被思考吃光 → 重试把 maxTokens 顶到上限（2026-10-14 真机）', async () => {
  // 真机黑匣子原话（handoff-trace.jsonl 2026-10-14）：
  //   primary  route=opencode-go/deepseek-v4.1-flash  ms=37192  chars=0
  //   error: summary output reached maxTokens 4000; high reasoning effort may have consumed the budget
  //   trimmed  ms=40451  chars=0（缩输入到 4 轮照样 0 字）
  // ⇒ 第一次按配置的小预算被思考吃光，重试必须把输出预算顶到上限，否则整篇降级。
  const session = realContractSession({
    events: [
      { type: 'goal/change', seq: 0, time: 0, data: { goal: { objective: '把硬切插件做完' } } },
      userEvent('继续。', 1),
      { type: 'todo/write', seq: 2, time: 2, data: { todos: [{ content: '写骨架', status: 'completed' }] } },
    ],
  })
  const seen = []
  const { ctx } = fakeHost()
  const result = await performHandoff({
    ctx,
    config: { summaryMode: 'llm', maxTokens: 4000 },
    session,
    reason: 'manual',
    deps: {
      createUserMessage: fakeCreateUserMessage,
      newSessionId: () => 'session-budget',
      narrate: async ({ config }) => {
        seen.push({ maxTokens: config.maxTokens, reasoningEffort: config.reasoningEffort })
        if (config.maxTokens <= 4000) throw new Error('summary output reached maxTokens 4000; high reasoning effort may have consumed the budget — raise maxTokens')
        return '## 用户需求\n把硬切插件的交接文档修好'
      },
    },
  })
  assert.equal(result.ok, true)
  assert.equal(seen.length, 2, '第一次失败后必须再试一次')
  assert.equal(seen[0].maxTokens, 4000, '第一次按配置的预算')
  assert.equal(seen[1].maxTokens, 8000, '重试必须把输出预算顶到上限（LIMITS.MAX_MAX_TOKENS）')
})

test('performHandoff：摘要返回空串要标记为"摘要失败"（不许静默）', async () => {
  const { ctx } = fakeHost()
  const session = realContractSession({
    events: [
      { type: 'goal/change', seq: 0, time: 0, data: { goal: { objective: '把硬切插件的会话事件读取接到真实宿主契约上，别再把会话原文当交接文档。' } } },
      userEvent('继续把门禁补齐。', 1),
      assistantEvent('好的。', 2),
      { type: 'todo/write', seq: 3, time: 3, data: { todos: [{ content: '补门禁用例', status: 'in_progress' }] } },
    ],
  })
  const result = await performHandoff({
    ctx,
    logger: undefined,
    config: { summaryMode: 'llm', provider: 'p', model: 'm' },
    session,
    reason: 'manual',
    deps: {
      createUserMessage: fakeCreateUserMessage,
      newSessionId: () => 'session-child',
      narrate: async () => '', // 模型"成功返回空"
    },
  })
  assert.equal(result.ok, true)
  assert.match(result.doc, /摘要生成失败/, '空摘要必须在文档头部留痕')
})
