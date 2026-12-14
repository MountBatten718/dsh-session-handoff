// 2026-10-20 真机 Bug：子代理会话里健康度行永远卡在「正在读取会话用量…」、点重试没反应。
//
// 根因（本文件复现 = 证据）：`stats()` → `reporter.rowsFor` → `dtoFor` → `measure` →
// `controller.status` → `measureContext` 里 `await llm.resolveModelInfo(provider, model)`；
// 宿主某个服务对**子会话**的模型路由永不 settle ⇒ 整个 stats 挂起（既 resolve 也不 reject）。
// 修法：host 侧给 rowsFor 加有界等待（超时降级 + errors 记一条），绝不永久挂起。
//
// 纯 Node、注入假 ctx：不启停 DSH、不碰 ~/.dsh。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHandoffController } from '../lib/handoff-controller.mjs'
import { createHealthReporter } from '../lib/handoff-report.mjs'
import { createRpcService } from '../lib/handoff-rpc.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'
import { HOST_STATS_TIMEOUT_MS } from '../lib/constants.mjs'

/**
 * 造"子会话 + 某个宿主服务永不返回"的完整服务栈（controller + reporter + rpc）。
 * @param {object} options - 选项。
 * @param {boolean} [options.hangModelInfo] - `llm.resolveModelInfo` 是否永不 settle（复现真机）。
 * @returns {{service: object, resolveCalls: unknown[][]}} 服务与调用记录。
 */
function buildStack({ hangModelInfo = true } = {}) {
  const resolveCalls = []
  const childSession = {
    id: 'child-1',
    header: { title: '视觉设计师 慕美观 — 批量创作' },
    snapshotEvents: () => [],
    requestHeader: () => ({ config: { provider: 'opencode-go', model: 'subagent-model' } }),
  }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'child-1' ? childSession : undefined) }
      // 子会话没有 contextPressure 投影 ⇒ measureContext 会走 llm.resolveModelInfo 兜底
      if (name === 'sessionProjections') return { stateOf: () => undefined }
      if (name === 'llm') {
        return {
          resolveModelInfo: (provider, model) => {
            resolveCalls.push([provider, model])
            return hangModelInfo ? new Promise(() => {}) : Promise.resolve({ context: { contextWindow: 128000 } })
          },
        }
      }
      return undefined
    },
    on() {},
  }
  const config = resolveConfig({ summaryMode: 'structured' })
  const controller = createHandoffController({ ctx, logger: { info() {}, warn() {}, error() {} }, config })
  controller.start()
  const reporter = createHealthReporter({
    get: (name) => ctx.get(name),
    configOf: () => config,
    ledgerOf: () => controller.internals.ledger,
    measure: (session) => controller.status(session.id).then((status) => ({ usedTokens: status?.usedTokens, windowTokens: status?.windowTokens })),
    decide: (session) => controller.decideAuto(session),
    chainIndexOf: () => 1,
    handedOffOf: () => false,
    failuresOf: () => undefined,
  })
  const service = createRpcService({
    ctx,
    controller,
    configStore: { config, update: async () => ({ ok: true, rejected: [] }) },
    reporter,
    // 测试用短超时（生产默认 HOST_STATS_TIMEOUT_MS = 3000）。
    deps: { statsTimeoutMs: 60 },
  })
  return { service, resolveCalls }
}

test('复现证据：子会话 id + llm.resolveModelInfo 永不 settle ⇒ measureContext 挂住，且确实调用到该 await', async () => {
  const { service, resolveCalls } = buildStack({ hangModelInfo: true })
  // 用 60ms 有界等待之外的独立 race 观察"旧行为会挂住"的调用点：
  // 只要 resolveModelInfo 被调用且服务已返回（降级），就证明挂住点就在这里。
  const result = await service.stats(['child-1'])
  assert.equal(resolveCalls.length >= 1, true, '必须真的调到 llm.resolveModelInfo（挂住点证据）')
  assert.deepEqual(resolveCalls[0], ['opencode-go', 'subagent-model'])
  assert.ok(result, 'stats 必须有返回值')
})

test('host 有界返回：子会话 + 服务永不 settle ⇒ stats 在超时内降级返回（rows 空 + errors 记一条）', async () => {
  const { service } = buildStack({ hangModelInfo: true })
  const started = Date.now()
  const result = await service.stats(['child-1'])
  const elapsed = Date.now() - started

  assert.ok(elapsed < 1000, `stats 必须有界返回（实际 ${elapsed}ms）`)
  assert.deepEqual(result.rows, [], '超时降级：这一批健康度行暂时为空')
  assert.equal(result.errors.some((entry) => /读取会话用量超时/.test(entry.message)), true, '必须记一条可解释 error')
  // 出参形状不回归（strict codec 的必需键都在）
  for (const key of ['config', 'rows', 'docDir', 'docDirSource', 'decisions', 'errors', 'drain']) {
    assert.equal(Object.hasOwn(result, key), true, `stats 出参缺少 ${key}`)
  }
  assert.equal(HOST_STATS_TIMEOUT_MS, 3000, '生产默认有界等待 3 秒（测试注入的更短）')
})

test('不回归：服务正常返回时 stats 照常带出健康度行', async () => {
  const { service } = buildStack({ hangModelInfo: false })
  const result = await service.stats(['child-1'])
  assert.equal(result.rows.length, 1, '正常路径必须还有这一行')
  assert.equal(result.rows[0].sessionId, 'child-1')
  assert.equal(result.errors.some((entry) => /读取会话用量超时/.test(entry.message)), false)
})
