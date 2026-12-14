// R6（2026-10-20 止血，主理人裁决）：**子代理会话禁止手动接力**。
//
// 判据只用内核对强制字段 / 自描述投影，**绝不用标题**：
// ① `session.header.origin === 'subagent'`（内核强制校验）
// ② `sessionProjections.stateOf(session,'subagent') != null`
// 手工路径此前没有这道守卫 ⇒ 在子代理会话点「换会话」会建出"父亲是子代理"的普通会话（谱系乱掉）。
// 这里锁死：宿主侧必须 throw（防绕过、不建会话），自动路径守卫不动。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRpcService } from '../lib/handoff-rpc.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'
import { isAutoEligibleSession, isSubagentSession } from '../lib/handoff-policy.mjs'
import { SUBAGENT_TEXTS } from '../lib/constants.mjs'

/**
 * 造一个只测"守卫"的服务栈（控制器是间谍，`agents.create` 也是 spies）。
 * @param {object} options - 选项。
 * @param {object} [options.header] - 会话头。
 * @param {object|null} [options.projection] - `stateOf(session,'subagent')` 的返回值。
 * @returns {{service: object, calls: object}} 服务与调用记录。
 */
function buildStack({ header = { title: '视觉设计师 慕美观 — 批量创作' }, projection = null } = {}) {
  const calls = { controllerHandoff: 0, agentsCreate: 0, lastRequest: undefined }
  const session = { id: 'child-1', header, snapshotEvents: () => [], requestHeader: () => undefined }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'child-1' ? session : undefined) }
      if (name === 'sessionProjections') return { stateOf: (_session, key) => (key === 'subagent' ? projection : undefined) }
      if (name === 'agents') return { create: () => { calls.agentsCreate += 1 }, get: () => undefined }
      return undefined
    },
    on() {},
  }
  const controller = {
    decisions: { list: () => [], add: () => {} },
    drain: () => null,
    handoffNow: async (request) => {
      calls.controllerHandoff += 1
      calls.lastRequest = request
      return { ok: true, queued: false, childSessionId: null, reason: null, error: null }
    },
    cancelPending: () => false,
  }
  const service = createRpcService({
    ctx,
    controller,
    configStore: { config: resolveConfig({ summaryMode: 'structured' }), update: async () => ({ ok: true, rejected: [] }) },
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
    deps: {},
  })
  return { service, calls }
}

test('R6 守卫：header.origin=subagent ⇒ handoffNow 抛逐字错误，且不建会话（agents.create 0 次）', async () => {
  const { service, calls } = buildStack({ header: { title: '任意标题', origin: 'subagent' } })
  await assert.rejects(
    service.handoffNow('child-1', 'client'),
    (error) => error instanceof Error && error.message === '子代理会话不能接力：请在主会话里操作。',
    '必须是主理人裁决的逐字文案',
  )
  assert.equal(calls.agentsCreate, 0, '绝不能建会话')
  assert.equal(calls.controllerHandoff, 0, '必须在 controller.handoffNow 之前拒绝，不改任何状态')
})

test('R6 守卫：只有 subagent 投影（header 无 origin）也拒绝 —— 判据是两者组合', async () => {
  const { service, calls } = buildStack({ header: { title: '任意标题' }, projection: { identity: { id: 'sub-1', parent: 'root' } } })
  await assert.rejects(service.handoffNow('child-1', 'client'), /子代理会话不能接力/)
  assert.equal(calls.agentsCreate, 0)
  assert.equal(calls.controllerHandoff, 0)
})

test('R6 守卫：判据绝不看标题 —— 标题像子代理但 header/投影都不是 ⇒ 照常放行', async () => {
  const { service, calls } = buildStack({ header: { title: '视觉设计师 慕美观 — 批量创作' }, projection: null })
  const result = await service.handoffNow('child-1', 'client')
  assert.equal(result.ok, true)
  assert.equal(calls.controllerHandoff, 1, '普通会话必须零回归')
  assert.equal(calls.lastRequest.sessionId, 'child-1')
})

test('R6 回归：自动路径既有守卫不动（isAutoEligibleSession）', () => {
  assert.equal(isAutoEligibleSession({ origin: 'subagent' }), false)
  assert.equal(isAutoEligibleSession({ origin: 'main' }), true)
  assert.equal(isAutoEligibleSession({ delegationDepth: 1 }), false)
  assert.equal(isAutoEligibleSession(undefined), false)
})

test('R6 判据单元：header.origin 与投影**身份对象**任一成立即子代理会话', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' }, projection: null }), true)
  assert.equal(isSubagentSession({ header: {}, projection: { identity: { id: 'sub-1' } } }), true)
  assert.equal(isSubagentSession({ header: {}, projection: { state: { identity: { id: 'sub-1' } } } }), true)
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: null }), false)
  assert.equal(isSubagentSession({}), false)
  assert.equal(isSubagentSession(undefined), false)
})

// ⚠️ 2026-10-21 事故锁（task-35）：普通会话投影返回 {}（空对象）**绝不能**判成子代理。
test('事故回归：普通会话 + 投影返回 {} ⇒ 不算子代理（按钮不能再被误置灰）', () => {
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: {} }), false, '空对象不是身份')
  assert.equal(isSubagentSession({ header: {}, projection: {} }), false)
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: { identity: null } }), false, 'identity 为 null 才算不是')
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: { identity: undefined } }), false)
  // 整条链路：服务层 stats 里这一行必须是 subagent:false
})

test('事故回归：普通会话 + 投影 {} ⇒ handoffNow 照常放行（端到端）', async () => {
  const { service, calls } = buildStack({ header: { origin: 'main', title: '普通主会话' }, projection: {} })
  const result = await service.handoffNow('child-1', 'client')
  assert.equal(result.ok, true)
  assert.equal(calls.controllerHandoff, 1, '普通会话必须能点、能真的换')
  assert.equal(calls.agentsCreate, 0)
})

test('fail-open：投影结构异常 / 判据抛错 ⇒ 当普通会话放行', () => {
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: 'oops' }), false)
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: 42 }), false)
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: { identity: [] } }), false, '数组不是身份对象')
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: { identity: 'str' } }), false)
  // 抛错（getter 抛）⇒ fail-open
  const hostile = {}
  Object.defineProperty(hostile, 'identity', { get() { throw new Error('boom') } })
  assert.equal(isSubagentSession({ header: { origin: 'main' }, projection: hostile }), false)
})

test('R6 文案逐字（主理人裁决冻结）', () => {
  assert.equal(SUBAGENT_TEXTS.DISABLED_HINT, '子代理会话不参与会话接力，请在主会话里操作。')
  assert.equal(SUBAGENT_TEXTS.REJECT, '子代理会话不能接力：请在主会话里操作。')
})
