// performHandoff 拆分后的行为锚点（P2-18 长函数拆分配套回归）。
//
// 这些用例是**新增**的：在拆分前，test/ 下没有 handoff-exec.test.mjs。
// 目的：把拆分最容易被碰坏的三件事钉死——
//   ① 返回结构与调用顺序（幂等：已有文档不许再投一遍）；
//   ② 失败路径的收尾（子会话必须打上可辨认的标题）；
//   ③ 黑匣子（trace）的阶段名与顺序（排障依据，改了等于破坏可观测性）。
//
// 纯 Node：node --test。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performHandoff } from '../lib/handoff-exec.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'
import { HANDOFF_DOC_MARKER } from '../lib/handoff-doc.mjs'

const EVENT_LIST = [
  { type: 'user/message', seq: 0, time: 0, data: { goal: { objective: '把 A 功能做完' } } },
  { type: 'assistant/message', seq: 1, time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做了一半' }] } } },
]

/**
 * 造一个能走完硬切全流程的假 ctx。
 * @param {object} [options] - 选项。
 * @param {Function} [options.persistDoc] - 落盘实现。
 * @param {object} [options.existingSession] - 残留子会话（测复用）。
 * @param {boolean} [options.followupThrows] - 让注入抛错（测失败收尾）。
 * @param {object} [options.requestHeader] - 原会话的 requestHeader() 返回（测模型路由/推理强度）。
 * @param {object} [options.permissionPresets] - 假的宿主权限服务（缺省 = 部署没启用沙箱）。
 * @returns {object} ctx 与观测句柄。
 */
function createCtx({ persistDoc, existingSession, followupThrows, requestHeader, permissionPresets } = {}) {
  const forwarded = []
  const renamed = []
  const logs = []
  const childEvents = []
  /** `agents.create` 收到的原始请求（断言 agentOptions / meta 用）。 */
  const createdRequests = []
  const child = { id: 'session-child-1', header: {}, events: childEvents, append: () => {} }
  child.snapshotEvents = () => childEvents
  const session = {
    id: 'session-origin-1',
    header: { cwd: '/tmp', title: '老任务' },
    snapshotEvents: () => EVENT_LIST,
    ...(requestHeader === undefined ? {} : { requestHeader: () => requestHeader }),
  }
  const existingAgent = existingSession === undefined
    ? undefined
    : { session: existingSession, followup: (message) => forwarded.push(message) }
  const ctx = {
    get(name) {
      if (name === 'sessionTitle') {
        return {
          rename: async (target, title) => {
            renamed.push({ sessionId: target.id, title })
            if (Array.isArray(target.events)) target.events.push({ type: 'session/title', seq: target.events.length, data: { title } })
          },
        }
      }
      if (name === 'permissionPresets') return permissionPresets
      return undefined
    },
    agents: {
      get: (id) => (existingAgent !== undefined && existingAgent.session.id === id ? existingAgent : undefined),
      create: async (request) => {
        createdRequests.push(request)
        child.id = request.sessionId
        return {
          agent: {
            session: child,
            followup: (message) => {
              if (followupThrows) throw new Error('followup 失败')
              forwarded.push(message)
            },
          },
        }
      },
    },
  }
  return {
    ctx,
    session,
    child,
    forwarded,
    renamed,
    logs,
    createdRequests,
    deps: {
      createUserMessage: (input) => input,
      newSessionId: () => 'session-child-fixed',
      now: () => 1700000000000,
      ...(persistDoc === undefined ? {} : { persistDoc }),
    },
  }
}

/**
 * 造一个假的宿主权限服务（记录 set 调用）。
 * @param {object} [options] - 选项。
 * @param {string} [options.current] - `current()` 的返回。
 * @param {Function} [options.setImpl] - 自定义 `set` 实现（测抛错路径）。
 * @returns {{service: object, calls: Array<{session: object, preset: unknown}>}} 服务与调用记录。
 */
function fakePermissionPresets({ current = 'read-only', setImpl } = {}) {
  const calls = []
  return {
    calls,
    service: {
      catalog: async () => [{ id: 'read-only', name: '只读' }, { id: 'workspace-write', name: '可写工作区' }],
      current: async () => current,
      set: async (session, preset) => {
        calls.push({ session, preset })
        if (setImpl !== undefined) await setImpl(session, preset)
      },
    },
  }
}

/** 假 logger。 */
function fakeLogger(logs) {
  return {
    info: (message) => logs.push({ level: 'info', message }),
    warn: (message) => logs.push({ level: 'warn', message }),
    error: (message) => logs.push({ level: 'error', message }),
  }
}

test('P2-18：成功路径的返回结构、标题标记与转发顺序不变', async () => {
  const host = createCtx({ persistDoc: async () => ({ ok: true, path: '/tmp/handoff-docs/x.md' }) })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    forwardMessages: [{ id: 'm1' }, null, { id: 'm2' }],
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(result.childSessionId, 'session-child-fixed')
  assert.equal(result.forwarded, 2, '被 claim 的用户消息必须转发，null 跳过')
  assert.equal(result.persistedPath, '/tmp/handoff-docs/x.md')
  assert.equal(typeof result.doc, 'string')
  assert.deepEqual(host.renamed.map((item) => item.title), [
    '交接入-把 A 功能做完',
    '交接出-老任务→session-child-fixed',
  ])
  assert.equal(host.forwarded.length, 3, '1 份交接文档 + 2 条被 claim 的用户消息')
})

test('P2-18：复用残留子会话时已有交接文档则跳过重投（幂等）', async () => {
  const childEvents = [
    { type: 'agent/inbox/spliced', seq: 0, time: 0, data: { message: { content: [{ type: 'text', text: `x ${HANDOFF_DOC_MARKER} x` }] } } },
  ]
  const existingSession = { id: 'session-existing-1', header: {}, events: childEvents, snapshotEvents: () => childEvents }
  const host = createCtx({ existingSession })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    existingChildSessionId: 'session-existing-1',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(result.childSessionId, 'session-existing-1', '必须复用残留会话，不新建')
  assert.equal(result.forwarded, 0)
  assert.equal(host.forwarded.length, 0, '文档已在会话里，不能再投一遍')
  assert.ok(host.logs.some((log) => log.message.includes('already carries the handoff document')))
})

test('P2-18：注入失败时返回 inject 失败结构，并给残次子会话打上可辨认标题', async () => {
  const host = createCtx({ followupThrows: true })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, false)
  assert.equal(result.stage, 'inject')
  assert.equal(result.childSessionId, 'session-child-fixed')
  assert.match(result.error, /交接文档注入失败/)
  assert.ok(host.renamed.some((item) => item.title === '交接失败·可删除'), '失败子会话必须被标记')
})

test('P2-18：黑匣子阶段名与顺序不变（可观测性契约）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'handoff-trace-'))
  const previousHome = process.env.DSH_HOME
  const previousTrace = process.env.DSH_HANDOFF_TRACE
  process.env.DSH_HOME = home
  process.env.DSH_HANDOFF_TRACE = 'on'
  try {
    const host = createCtx()
    const result = await performHandoff({
      ctx: host.ctx,
      logger: fakeLogger(host.logs),
      config: resolveConfig({ summaryMode: 'structured' }),
      session: host.session,
      reason: 'manual',
      deps: host.deps,
    })
    assert.equal(result.ok, true)
    const raw = readFileSync(join(home, 'session-handoff-docs', 'handoff-trace.jsonl'), 'utf8')
    const stages = raw.trim().split('\n').map((line) => JSON.parse(line).stage)
    assert.deepEqual(stages, [
      'start', 'route', 'document', 'created', 'permission', 'workspace', 'child-title',
      'injected', 'doc-persist', 'origin-mark', 'child-events', 'done',
    ])
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousTrace === undefined) delete process.env.DSH_HANDOFF_TRACE
    else process.env.DSH_HANDOFF_TRACE = previousTrace
    rmSync(home, { recursive: true, force: true })
  }
})

// ─────────────── 新会话的推理强度（2026-10-12 方案：配置为空 = 跟随原会话） ───────────────

test('推理强度：配置为空时跟随原会话，写进 agents.create 的 agentOptions', async () => {
  const host = createCtx({ requestHeader: { config: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.equal(host.createdRequests.length, 1)
  assert.deepEqual(host.createdRequests[0].agentOptions, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
  })
})

test('推理强度：配置非空时用配置值，不看原会话', async () => {
  const host = createCtx({ requestHeader: { config: { provider: 'p', model: 'm', reasoningEffort: 'high' } } })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured', childReasoningEffort: 'max' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.equal(host.createdRequests[0].agentOptions.reasoningEffort, 'max')
})

test('推理强度：原会话也读不到时**不带这个键**（绝不传 undefined）', async () => {
  const host = createCtx({ requestHeader: { config: { provider: 'p', model: 'm' } } })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  const options = host.createdRequests[0].agentOptions
  assert.deepEqual(options, { provider: 'p', model: 'm' })
  assert.equal(Object.hasOwn(options, 'reasoningEffort'), false)
})

test('推理强度：连模型路由都没有时，agentOptions 整个都不传（与旧版一致）', async () => {
  const host = createCtx()
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.equal(Object.hasOwn(host.createdRequests[0], 'agentOptions'), false)
  assert.equal(Object.hasOwn(host.createdRequests[0], 'reasoningEffort'), false)
})

// ─────────────── 新会话的权限（2026-10-12 方案：失败绝不影响硬切） ───────────────

test('权限：配置为空 + 原会话是 read-only → 新会话被设成 read-only', async () => {
  const presets = fakePermissionPresets({ current: 'read-only' })
  const host = createCtx({ permissionPresets: presets.service })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.equal(presets.calls.length, 1)
  assert.equal(presets.calls[0].preset, 'read-only')
  assert.equal(presets.calls[0].session, host.child, '必须设在**新会话**上')
})

test('权限：配置为空 + 原会话是 custom → 不调用 set，并记一条 warn 说明按默认档', async () => {
  const presets = fakePermissionPresets({ current: 'custom' })
  const host = createCtx({ permissionPresets: presets.service })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.equal(presets.calls.length, 0, 'custom 没有对应预设名，不能瞎设')
  assert.ok(host.logs.some((log) => log.level === 'warn' && log.message.includes('自定义权限')))
})

test('权限：配置非空 → 直接用配置值（连原会话都不读）', async () => {
  let currentReads = 0
  const presets = fakePermissionPresets({ current: 'read-only' })
  presets.service.current = async () => { currentReads += 1; return 'read-only' }
  const host = createCtx({ permissionPresets: presets.service })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured', childPermissionPreset: 'danger-full-access' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(presets.calls.map((call) => call.preset), ['danger-full-access'])
  assert.equal(currentReads, 0)
})

test('权限：set 抛错 → 硬切仍然成功（权限没设上不是致命错误）', async () => {
  const presets = fakePermissionPresets({ current: 'workspace-write', setImpl: () => { throw new Error('沙箱拒绝') } })
  const host = createCtx({ permissionPresets: presets.service })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true, '权限失败不许把接力拖垮')
  assert.equal(result.childSessionId, 'session-child-fixed')
  assert.ok(host.logs.some((log) => log.level === 'warn' && log.message.includes('沙箱拒绝')))
})

test('权限：宿主没有 permissionPresets 服务（未启用沙箱）→ 不设置也不报警失败', async () => {
  const host = createCtx()
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })
  assert.equal(result.ok, true)
  assert.equal(host.logs.some((log) => log.level === 'error'), false)
})
