// 交接文档落盘接线回归测试（2026-10-12 代码审查 P1-1）。
//
// 审查发现：`lib/handoff-docs.mjs` 的 `persistHandoffDoc` 写好了，但**生产代码零调用点**，
// 设置页的"交接文档落盘"开关和"查看已有交接文档"入口实际都是空的。
// 修复：落盘实现由宿主侧（index.mjs）注入 `deps.persistDoc`，本模块只调用、不 import fs，
// 这样纯 Node 单测不会真的往磁盘写东西。
//
// 纯 Node：node --test。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performHandoff } from '../lib/handoff-exec.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'

const EVENT_LIST = [
  { type: 'user/message', seq: 0, time: 0, data: { goal: { objective: '把 A 功能做完' } } },
  { type: 'assistant/message', seq: 1, time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做了一半' }] } } },
]

/**
 * 造一个能走完硬切全流程的假 ctx。
 * @param {object} [options] - 选项。
 * @returns {object} ctx 与观测句柄。
 */
function createCtx({ persistDoc } = {}) {
  const forwarded = []
  const renamed = []
  const logs = []
  const childEvents = []
  const child = { id: 'session-child-1', header: {}, events: childEvents, append: () => {} }
  child.snapshotEvents = () => childEvents
  const session = {
    id: 'session-origin-1',
    header: { cwd: '/tmp', title: '老任务' },
    snapshotEvents: () => EVENT_LIST,
  }
  const ctx = {
    get(name) {
      if (name === 'sessionTitle') {
        return {
          rename: async (target, title) => {
            renamed.push({ sessionId: target.id, title })
            target.events.push({ type: 'session/title', seq: target.events.length, data: { title } })
          },
        }
      }
      return undefined
    },
    agents: {
      create: async (request) => {
        child.id = request.sessionId
        return { agent: { session: child, followup: (message) => forwarded.push(message) } }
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
    deps: {
      createUserMessage: (input) => input,
      ...(persistDoc === undefined ? {} : { persistDoc }),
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

test('P1-1：注入成功后真的调用落盘，并把落盘路径带回结果', async () => {
  const calls = []
  const host = createCtx({
    persistDoc: async (input) => {
      calls.push(input)
      return { ok: true, path: '/tmp/handoff-docs/2026-x.md' }
    },
  })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(calls.length, 1, '落盘必须被调用一次（旧实现零调用点）')
  assert.equal(calls[0].session.id, 'session-origin-1')
  assert.match(calls[0].doc, /## 用户需求/)
  assert.match(calls[0].doc, /## 接下来做什么/)
  assert.equal(result.persistedPath, '/tmp/handoff-docs/2026-x.md')
})

test('P1-1：落盘失败不阻断接力（文档是副本，接力本身已经成功）', async () => {
  const host = createCtx({
    persistDoc: async () => { throw new Error('磁盘满了') },
  })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true, '落盘失败不能让整次硬切失败')
  assert.equal(result.persistedPath ?? null, null)
  assert.ok(host.logs.some((log) => log.level === 'warn' && log.message.includes('磁盘满了')))
})

test('P1-1：落盘返回失败（不抛）时也照常接力，并记一条 warn', async () => {
  const host = createCtx({
    persistDoc: async () => ({ ok: false, error: 'permission denied' }),
  })
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.ok(host.logs.some((log) => log.level === 'warn' && log.message.includes('permission denied')))
})

test('P1-1：开关关掉时（宿主不注入 persistDoc）不落盘、也不报错', async () => {
  const host = createCtx({})
  const result = await performHandoff({
    ctx: host.ctx,
    logger: fakeLogger(host.logs),
    config: resolveConfig({ summaryMode: 'structured' }),
    session: host.session,
    reason: 'manual',
    deps: host.deps,
  })

  assert.equal(result.ok, true)
  assert.equal(result.persistedPath ?? null, null)
  assert.equal(host.logs.some((log) => log.level === 'warn' && log.message.includes('persist')), false)
})
