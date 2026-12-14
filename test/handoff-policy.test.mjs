// 三档判定逻辑单测（纯 Node：node --test，零依赖）。
// 覆盖：各档 × 各情况；档① 抢跑线；档② 两段判定链；档③ 永不自动；手工最高优先级。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  compactionTriggerArmed,
  decideAutoHandoff,
  decideManualHandoff,
  isAutoEligibleSession,
  resolveNativeThresholdTokens,
  resolveReplaceSwitchTokens,
} from '../lib/handoff-policy.mjs'

const WINDOW = 100_000
const VOLUME_LIMIT = 5 * 1024 * 1024

/** 造一份"什么都不该触发"的基线输入。 */
function base(overrides = {}) {
  return {
    mode: 'hybrid',
    usedTokens: 0,
    windowTokens: WINDOW,
    nativeThresholdTokens: undefined,
    nativeCompactionRatio: 0.8,
    replaceSafetyFactor: 0.98,
    sessionBytes: 0,
    sessionVolumeLimitBytes: VOLUME_LIMIT,
    compactionsSinceHandoff: 0,
    compactionCountTrigger: null,
    ...overrides,
  }
}

test('档① 替代模式：抢跑线 = 原生生效阈值 × 0.98', () => {
  // 读不到原生阈值 → 退化为 0.8 × 窗口 = 80000；切换线 = 80000 × 0.98 = 78400
  assert.equal(resolveNativeThresholdTokens({ windowTokens: WINDOW }), 80_000)
  assert.equal(resolveReplaceSwitchTokens({ windowTokens: WINDOW }), 78_400)
  // 读到原生阈值就用它（这里是 90000 → 切换线 88200）
  assert.equal(resolveNativeThresholdTokens({ windowTokens: WINDOW, nativeThresholdTokens: 90_000 }), 90_000)
  assert.equal(resolveReplaceSwitchTokens({ windowTokens: WINDOW, nativeThresholdTokens: 90_000 }), 88_200)
  // 窗口也读不到 → undefined（上层静默跳过）
  assert.equal(resolveReplaceSwitchTokens({}), undefined)
  assert.equal(resolveNativeThresholdTokens({ windowTokens: 0 }), undefined)
})

test('档①：到线换、不到线不换；量不到就静默不换', () => {
  const below = decideAutoHandoff(base({ mode: 'replace', usedTokens: 78_399 }))
  assert.deepEqual({ action: below.action, reason: below.reason }, { action: 'none', reason: 'below-replace-threshold' })

  const at = decideAutoHandoff(base({ mode: 'replace', usedTokens: 78_400 }))
  assert.equal(at.action, 'handoff')
  assert.equal(at.reason, 'replace-threshold')
  assert.equal(at.detail.switchTokens, 78_400)

  const above = decideAutoHandoff(base({ mode: 'replace', usedTokens: 95_000 }))
  assert.equal(above.action, 'handoff')

  // 量不到用量 → 不换（M1 §五 降级）
  assert.equal(decideAutoHandoff(base({ mode: 'replace', usedTokens: undefined })).reason, 'metric-unavailable')
  // 量不到窗口 → 不换
  assert.equal(decideAutoHandoff(base({ mode: 'replace', windowTokens: undefined })).reason, 'metric-unavailable')
})

test('档①：会话体积与压缩次数一律不影响判定', () => {
  const decision = decideAutoHandoff(base({
    mode: 'replace',
    usedTokens: 1,
    sessionBytes: VOLUME_LIMIT * 100,
    compactionsSinceHandoff: 999,
    compactionCountTrigger: 1,
  }))
  assert.equal(decision.action, 'none')
})

test('档② 混合模式：体积到线换（含刚好等于阈值）', () => {
  const below = decideAutoHandoff(base({ sessionBytes: VOLUME_LIMIT - 1 }))
  assert.deepEqual({ action: below.action, reason: below.reason }, { action: 'none', reason: 'below-load-thresholds' })

  const at = decideAutoHandoff(base({ sessionBytes: VOLUME_LIMIT }))
  assert.equal(at.action, 'handoff')
  assert.equal(at.reason, 'session-volume')

  const above = decideAutoHandoff(base({ sessionBytes: VOLUME_LIMIT * 3 }))
  assert.equal(above.reason, 'session-volume')
})

test('档② 混合模式：压缩次数到线换；留空永不因它触发', () => {
  const armed = decideAutoHandoff(base({ compactionsSinceHandoff: 2, compactionCountTrigger: 2 }))
  assert.equal(armed.action, 'handoff')
  assert.equal(armed.reason, 'compaction-count')

  const oneShort = decideAutoHandoff(base({ compactionsSinceHandoff: 1, compactionCountTrigger: 2 }))
  assert.equal(oneShort.action, 'none')

  // 留空（null）= 不启用
  const disabled = decideAutoHandoff(base({ compactionsSinceHandoff: 999, compactionCountTrigger: null }))
  assert.equal(disabled.action, 'none')
  assert.equal(compactionTriggerArmed({ compactionsSinceHandoff: 999, compactionCountTrigger: null }), false)
  assert.equal(compactionTriggerArmed({ compactionsSinceHandoff: 999, compactionCountTrigger: 0 }), false)
  assert.equal(compactionTriggerArmed({ compactionsSinceHandoff: 999, compactionCountTrigger: 1 }), true)
})

test('档② 混合模式：上下文占比不参与判定（交给原生压缩）', () => {
  const decision = decideAutoHandoff(base({ usedTokens: WINDOW * 0.99 }))
  assert.equal(decision.action, 'none')
  assert.equal(decision.reason, 'below-load-thresholds')
})

test('档② 混合模式：体积与次数都不达标时不动', () => {
  const decision = decideAutoHandoff(base({ sessionBytes: 1024, compactionsSinceHandoff: 1, compactionCountTrigger: 3 }))
  assert.deepEqual({ action: decision.action, reason: decision.reason }, { action: 'none', reason: 'below-load-thresholds' })
})

test('档② 两条触发线同时达标时，体积优先（判定链顺序）', () => {
  const decision = decideAutoHandoff(base({
    sessionBytes: VOLUME_LIMIT,
    compactionsSinceHandoff: 9,
    compactionCountTrigger: 1,
  }))
  assert.equal(decision.reason, 'session-volume')
})

test('档③ 原生模式：任何情况都不自动换会话', () => {
  const inputs = [
    base({ mode: 'native', usedTokens: WINDOW }),
    base({ mode: 'native', sessionBytes: VOLUME_LIMIT * 10 }),
    base({ mode: 'native', compactionsSinceHandoff: 99, compactionCountTrigger: 1 }),
    base({ mode: 'native', usedTokens: WINDOW, sessionBytes: VOLUME_LIMIT * 10, compactionsSinceHandoff: 99, compactionCountTrigger: 1 }),
  ]
  for (const input of inputs) {
    const decision = decideAutoHandoff(input)
    assert.deepEqual({ action: decision.action, reason: decision.reason }, { action: 'none', reason: 'native-mode' })
  }
})

test('未知档位防御性兜底：不换会话', () => {
  const decision = decideAutoHandoff(base({ mode: 'wat', usedTokens: WINDOW, sessionBytes: VOLUME_LIMIT * 9 }))
  assert.deepEqual({ action: decision.action, reason: decision.reason }, { action: 'none', reason: 'unknown-mode' })
})

test('手工硬切：安全点就换，且不看任何阈值/档位/次数', () => {
  const decision = decideManualHandoff({ safePoint: true })
  assert.equal(decision.action, 'handoff')
  assert.equal(decision.reason, 'manual')
})

test('手工硬切：不在安全点时挂起（不丢弃）', () => {
  assert.equal(decideManualHandoff({ safePoint: false }).action, 'defer')
  assert.equal(decideManualHandoff({ safePoint: false }).reason, 'unsafe-point')
  assert.equal(decideManualHandoff({}).action, 'defer')
})

test('subagent / 深委派会话不参与自动硬切', () => {
  assert.equal(isAutoEligibleSession({}), true)
  assert.equal(isAutoEligibleSession({ cwd: '/tmp', agentPreset: 'default' }), true)
  assert.equal(isAutoEligibleSession({ origin: 'subagent' }), false)
  assert.equal(isAutoEligibleSession({ delegationDepth: 1 }), false)
  assert.equal(isAutoEligibleSession({ delegationDepth: 0 }), true)
  assert.equal(isAutoEligibleSession(undefined), false)
  assert.equal(isAutoEligibleSession(null), false)
})
