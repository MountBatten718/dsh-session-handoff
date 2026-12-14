// 配置校验单测（纯 Node：node --test，零依赖，不 import @deepseek-ai 包）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTO_MODES,
  EDITABLE_CONFIG_KEYS,
  HANDOFF_DEFAULTS,
  HANDOFF_LIMITS,
  KNOWN_CONFIG_KEYS,
  SUMMARY_MODES,
  pickEditable,
  resolveConfig,
  validateConfigKeys,
} from '../lib/handoff-config.mjs'
import { MAX_HANDOFF_TEMPLATE_CHARS } from '../lib/constants.mjs'

test('已知键全部通过校验（含新增的硬切策略键）', () => {
  assert.doesNotThrow(() => validateConfigKeys({}))
  const all = Object.fromEntries(KNOWN_CONFIG_KEYS.map((key) => [key, undefined]))
  assert.doesNotThrow(() => validateConfigKeys(all))
  for (const key of ['autoMode', 'sessionVolumeBytes', 'compactionCountTrigger', 'replaceSafetyFactor', 'nativeCompactionRatio', 'summaryMode']) {
    assert.ok(KNOWN_CONFIG_KEYS.includes(key), `${key} 应在已知键清单里`)
  }
})

test('未知键必须显式拒绝，且一次列全', () => {
  assert.throws(() => validateConfigKeys({ bogus: 1 }), /unknown config key\(s\) "bogus"/)
  assert.throws(
    () => validateConfigKeys({ zeta: 1, alpha: 2 }),
    (error) => {
      assert.match(error.message, /unknown config key\(s\) "alpha", "zeta"/)
      assert.match(error.message, /known keys are/)
      return true
    },
  )
  // 未知键即便插件被关掉也必须抛（不允许"关掉就静默"）。
  assert.throws(() => resolveConfig({ enabled: false, nope: true }), /unknown config key\(s\) "nope"/)
})

test('配置不是对象时显式拒绝', () => {
  assert.throws(() => validateConfigKeys(null), /config must be a plain object/)
  assert.throws(() => validateConfigKeys([]), /config must be a plain object/)
  assert.throws(() => validateConfigKeys('x'), /config must be a plain object/)
})

test('空配置补齐全部默认值', () => {
  const resolved = resolveConfig({})
  assert.equal(resolved.autoMode, HANDOFF_DEFAULTS.autoMode)
  assert.equal(resolved.autoMode, 'hybrid')
  assert.equal(resolved.summaryMode, 'llm')
  assert.equal(resolved.sessionVolumeBytes, HANDOFF_DEFAULTS.sessionVolumeBytes)
  assert.equal(resolved.compactionCountTrigger, null)
  assert.equal(resolved.replaceSafetyFactor, 0.98)
  assert.equal(resolved.nativeCompactionRatio, 0.8)
  assert.equal(resolved.enabled, true)
})

test('三档模式只认 replace/hybrid/native', () => {
  assert.deepEqual([...AUTO_MODES], ['replace', 'hybrid', 'native'])
  for (const mode of AUTO_MODES) assert.equal(resolveConfig({ autoMode: mode }).autoMode, mode)
  assert.throws(() => resolveConfig({ autoMode: 'auto' }), /autoMode must be one of replace\|hybrid\|native/)
  assert.throws(() => resolveConfig({ summaryMode: 'magic' }), /summaryMode must be one of llm\|structured/)
  assert.deepEqual([...SUMMARY_MODES], ['llm', 'structured'])
})

test('会话体积阈值必须是区间内的整数', () => {
  assert.throws(() => resolveConfig({ sessionVolumeBytes: 1 }), /sessionVolumeBytes must be a number in/)
  assert.throws(
    () => resolveConfig({ sessionVolumeBytes: HANDOFF_LIMITS.MAX_SESSION_VOLUME_BYTES + 1 }),
    /sessionVolumeBytes must be a number in/,
  )
  assert.throws(() => resolveConfig({ sessionVolumeBytes: 1024.5 }), /sessionVolumeBytes must be an integer/)
  assert.equal(resolveConfig({ sessionVolumeBytes: 1024 * 1024 }).sessionVolumeBytes, 1024 * 1024)
})

test('安全阀 A：留空 = 不启用；0 与负数显式拒绝', () => {
  assert.equal(resolveConfig({ compactionCountTrigger: null }).compactionCountTrigger, null)
  // 设置面板空输入框会送空串，等价于留空
  assert.equal(resolveConfig({ compactionCountTrigger: '' }).compactionCountTrigger, null)
  assert.equal(resolveConfig({ compactionCountTrigger: 3 }).compactionCountTrigger, 3)
  assert.throws(() => resolveConfig({ compactionCountTrigger: 0 }), /0 is meaningless/)
  assert.throws(() => resolveConfig({ compactionCountTrigger: -1 }), /must be a number in \[1, 100\]/)
  assert.throws(() => resolveConfig({ compactionCountTrigger: 2.5 }), /must be an integer or null/)
})

test('档① 系数与原生兜底比例必须在区间内', () => {
  assert.throws(() => resolveConfig({ replaceSafetyFactor: 1 }), /replaceSafetyFactor must be a number in/)
  assert.throws(() => resolveConfig({ replaceSafetyFactor: 0.1 }), /replaceSafetyFactor must be a number in/)
  assert.equal(resolveConfig({ replaceSafetyFactor: 0.9 }).replaceSafetyFactor, 0.9)
  assert.throws(() => resolveConfig({ nativeCompactionRatio: 1 }), /nativeCompactionRatio must be a number in/)
  assert.equal(resolveConfig({ nativeCompactionRatio: 0.5 }).nativeCompactionRatio, 0.5)
})


test('思考强度默认必须是 inherit：某些模型不支持 "off" 会被直接拒绝（2026-10-12 黑匣子实测）', async () => {
  const { DEFAULTS } = await import('../lib/constants.mjs')
  assert.equal(DEFAULTS.REASONING_EFFORT, 'inherit', 'opencode-go/deepseek-v4.1-flash 不支持 off，传了就整个调用失败')
  assert.equal(resolveConfig({}).reasoningEffort, 'inherit')
})

test('上游命令面配置项仍然照旧校验', () => {
  assert.throws(() => resolveConfig({ turns: 0 }), /turns must be an integer in \[1, 200\]/)
  assert.throws(() => resolveConfig({ reasoningEffort: 'ultra' }), /reasoningEffort must be one of/)
  assert.throws(() => resolveConfig({ provider: 'p' }), /provider and model must be configured together/)
  assert.throws(() => resolveConfig({ provider: 'p', model: '' }), /must be non-empty strings/)
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /enabled must be a boolean/)
  const resolved = resolveConfig({ turns: 3, provider: 'p', model: 'm' })
  assert.equal(resolved.turns, 3)
  assert.deepEqual({ provider: resolved.provider, model: resolved.model }, { provider: 'p', model: 'm' })
})

// ─────────────── askRearmPercent：「先不接力」后再涨多少才重问（2026-10-12 用户要求可配置） ───────────────

test('askRearmPercent：默认 50（＝原来的 1.5 倍行为），且默认值只有一处来源', () => {
  assert.equal(HANDOFF_DEFAULTS.askRearmPercent, 50)
  assert.equal(resolveConfig({}).askRearmPercent, HANDOFF_DEFAULTS.askRearmPercent)
  assert.equal(resolveConfig({}).askRearmPercent, 50)
  assert.ok(KNOWN_CONFIG_KEYS.includes('askRearmPercent'), '不在已知键清单里会被 validateConfigKeys 直接拒掉')
})

test('askRearmPercent：越界钳制到边界（10 / 500），不抛错', () => {
  assert.equal(HANDOFF_LIMITS.MIN_ASK_REARM_PERCENT, 10)
  assert.equal(HANDOFF_LIMITS.MAX_ASK_REARM_PERCENT, 500)
  assert.equal(resolveConfig({ askRearmPercent: 1 }).askRearmPercent, 10, '低于 10 → 钳到 10')
  assert.equal(resolveConfig({ askRearmPercent: 9 }).askRearmPercent, 10)
  assert.equal(resolveConfig({ askRearmPercent: 10 }).askRearmPercent, 10, '边界值原样保留')
  assert.equal(resolveConfig({ askRearmPercent: 500 }).askRearmPercent, 500, '边界值原样保留')
  assert.equal(resolveConfig({ askRearmPercent: 501 }).askRearmPercent, 500, '高于 500 → 钳到 500')
  assert.equal(resolveConfig({ askRearmPercent: 99999 }).askRearmPercent, 500)
  assert.equal(resolveConfig({ askRearmPercent: -3 }).askRearmPercent, 10)
})

test('askRearmPercent：非整数取整（四舍五入）；设置页的字符串输入也接受', () => {
  assert.equal(resolveConfig({ askRearmPercent: 33.2 }).askRearmPercent, 33)
  assert.equal(resolveConfig({ askRearmPercent: 33.5 }).askRearmPercent, 34)
  assert.equal(resolveConfig({ askRearmPercent: 33.7 }).askRearmPercent, 34)
  assert.equal(resolveConfig({ askRearmPercent: '120' }).askRearmPercent, 120)
  assert.equal(resolveConfig({ askRearmPercent: '120.6' }).askRearmPercent, 121)
  assert.equal(resolveConfig({ askRearmPercent: 4.4 }).askRearmPercent, 10, '取整后仍越界 → 继续钳制')
})

test('askRearmPercent：非有限值（NaN / ±Infinity / undefined / null / 空串）回落 50', () => {
  assert.equal(resolveConfig({ askRearmPercent: undefined }).askRearmPercent, 50)
  assert.equal(resolveConfig({ askRearmPercent: null }).askRearmPercent, 50)
  assert.equal(resolveConfig({ askRearmPercent: Number.NaN }).askRearmPercent, 50)
  assert.equal(resolveConfig({ askRearmPercent: Number.POSITIVE_INFINITY }).askRearmPercent, 50)
  assert.equal(resolveConfig({ askRearmPercent: Number.NEGATIVE_INFINITY }).askRearmPercent, 50)
  assert.equal(resolveConfig({ askRearmPercent: '' }).askRearmPercent, 50, '设置页空输入框 = 用默认值')
  assert.equal(resolveConfig({ askRearmPercent: 'abc' }).askRearmPercent, 50)
})

test('askRearmPercent：真正的类型错误要抛带上下文的错（不静默吞）', () => {
  const pattern = /askRearmPercent must be a number in \[10, 500\]/
  assert.throws(() => resolveConfig({ askRearmPercent: true }), pattern)
  assert.throws(() => resolveConfig({ askRearmPercent: {} }), pattern)
  assert.throws(() => resolveConfig({ askRearmPercent: [] }), pattern)
})

test('askRearmPercent：在可编辑白名单里（否则设置页改不了它）', () => {
  assert.ok(EDITABLE_CONFIG_KEYS.includes('askRearmPercent'), '不在 EDITABLE_CONFIG_KEYS 里设置页就改不了')
  const picked = pickEditable({ askRearmPercent: 120, timeoutMs: 5000 })
  assert.deepEqual(picked.patch, { askRearmPercent: 120 })
  assert.deepEqual(picked.rejected, ['timeoutMs'], '不该改的键仍然要被拒绝')
})

// ─────────────── 新会话的模型 / 推理强度 / 权限档（2026-10-12 方案） ───────────────

test('新会话配置：默认值只有一处来源，且都是空串（＝跟随原会话）', () => {
  assert.equal(HANDOFF_DEFAULTS.childReasoningEffort, '')
  assert.equal(HANDOFF_DEFAULTS.childPermissionPreset, '')
  const resolved = resolveConfig({})
  assert.equal(resolved.childReasoningEffort, '')
  assert.equal(resolved.childPermissionPreset, '')
  // provider / model 的默认仍是"没配置"（undefined），不能变成空串（会撞"必须成对"校验）。
  assert.equal(resolved.provider, undefined)
  assert.equal(resolved.model, undefined)
})

test('新会话配置：两个键都在已知键清单里（不补会被 validateConfigKeys 拒掉）', () => {
  for (const key of ['childReasoningEffort', 'childPermissionPreset']) {
    assert.ok(KNOWN_CONFIG_KEYS.includes(key), `${key} 应在已知键清单里`)
  }
  assert.doesNotThrow(() => resolveConfig({ childReasoningEffort: 'high', childPermissionPreset: 'read-only' }))
})

test('新会话配置：空串 / undefined / null 都解析成空串（＝跟随原会话）', () => {
  for (const value of ['', undefined, null]) {
    assert.equal(resolveConfig({ childReasoningEffort: value }).childReasoningEffort, '')
    assert.equal(resolveConfig({ childPermissionPreset: value }).childPermissionPreset, '')
  }
  assert.equal(resolveConfig({ childReasoningEffort: 'max' }).childReasoningEffort, 'max')
  assert.equal(resolveConfig({ childPermissionPreset: 'workspace-write' }).childPermissionPreset, 'workspace-write')
})

test('新会话配置：非字符串要抛带上下文的错（不静默吞、也不写死档位名）', () => {
  assert.throws(() => resolveConfig({ childReasoningEffort: 5 }), /childReasoningEffort must be a string/)
  assert.throws(() => resolveConfig({ childPermissionPreset: {} }), /childPermissionPreset must be a string/)
  assert.throws(() => resolveConfig({ childPermissionPreset: ['read-only'] }), /childPermissionPreset must be a string/)
  // 档位名合法性**不**在内核里写死：档位目录由宿主的 permissionPresets.catalog() 决定，
  // 写死会让宿主增删档位时把我们自己的启动搞挂。
  assert.equal(resolveConfig({ childPermissionPreset: 'future-preset-name' }).childPermissionPreset, 'future-preset-name')
  assert.equal(resolveConfig({ childReasoningEffort: 'ultra' }).childReasoningEffort, 'ultra')
})

test('新会话配置：provider / model / 两个 child 键都在可编辑白名单里（设置页要能改）', () => {
  for (const key of ['provider', 'model', 'childReasoningEffort', 'childPermissionPreset']) {
    assert.ok(EDITABLE_CONFIG_KEYS.includes(key), `${key} 不在可编辑白名单里，设置页改不了`)
  }
  // 摘要调用的思考强度仍然**不该**被设置页改（它是内部调优项，改坏会让摘要整个失败）。
  assert.equal(EDITABLE_CONFIG_KEYS.includes('reasoningEffort'), false)
})

test('新会话配置：pickEditable 收下 provider/model 与两个 child 键，并过滤掉界面不该改的键', () => {
  const picked = pickEditable({
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    childReasoningEffort: 'high',
    childPermissionPreset: 'read-only',
    reasoningEffort: 'off',
    turns: 3,
  })
  assert.deepEqual(picked.patch, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    childReasoningEffort: 'high',
    childPermissionPreset: 'read-only',
  })
  assert.deepEqual(picked.rejected, ['reasoningEffort', 'turns'].sort())
})

test('新会话配置：pickEditable 把"留空"的 provider/model 当"本次不修改"（不抛 must be non-empty）', () => {
  const cleared = pickEditable({ provider: '', model: '' })
  assert.deepEqual(cleared.patch, {}, '空串 = 跟随原会话；store 不能删键，只能当不改')
  assert.deepEqual(cleared.rejected, [])
  // 只填一半仍然要响亮失败（resolveConfig 的"必须成对"），不静默凑一对。
  const half = pickEditable({ provider: 'p', model: '' })
  assert.deepEqual(half.patch, { provider: 'p' })
  assert.throws(() => resolveConfig(half.patch), /provider and model must be configured together/)
})

// ─────────────── 2026-10-14 v1.2：childPlanFirst / subagentDrainTimeoutMin ───────────────

test('R1 childPlanFirst：默认 true、只有显式 false 才关；默认值单一来源在 constants', () => {
  assert.equal(HANDOFF_DEFAULTS.childPlanFirst, true)
  assert.equal(resolveConfig({}).childPlanFirst, true)
  assert.equal(resolveConfig({ childPlanFirst: false }).childPlanFirst, false)
  assert.equal(resolveConfig({ childPlanFirst: undefined }).childPlanFirst, true)
  assert.ok(KNOWN_CONFIG_KEYS.includes('childPlanFirst'))
  assert.ok(EDITABLE_CONFIG_KEYS.includes('childPlanFirst'))
})

test('R2 subagentDrainTimeoutMin：默认 10、范围 1–60、越界钳制、非有限值回落', () => {
  assert.equal(HANDOFF_DEFAULTS.subagentDrainTimeoutMin, 10)
  assert.equal(HANDOFF_LIMITS.MIN_SUBAGENT_DRAIN_TIMEOUT_MIN, 1)
  assert.equal(HANDOFF_LIMITS.MAX_SUBAGENT_DRAIN_TIMEOUT_MIN, 60)
  assert.equal(resolveConfig({}).subagentDrainTimeoutMin, 10)
  // 加载期口径照 askRearmPercent：越界钳制、空串/NaN 回落默认。
  assert.equal(resolveConfig({ subagentDrainTimeoutMin: 0 }).subagentDrainTimeoutMin, 1)
  assert.equal(resolveConfig({ subagentDrainTimeoutMin: 65 }).subagentDrainTimeoutMin, 60)
  assert.equal(resolveConfig({ subagentDrainTimeoutMin: 30 }).subagentDrainTimeoutMin, 30)
  assert.equal(resolveConfig({ subagentDrainTimeoutMin: '' }).subagentDrainTimeoutMin, 10)
  assert.equal(resolveConfig({ subagentDrainTimeoutMin: Number.NaN }).subagentDrainTimeoutMin, 10)
  assert.equal(resolveConfig({ subagentDrainTimeoutMin: '30' }).subagentDrainTimeoutMin, 30)
  assert.ok(KNOWN_CONFIG_KEYS.includes('subagentDrainTimeoutMin'))
  assert.ok(EDITABLE_CONFIG_KEYS.includes('subagentDrainTimeoutMin'))
})

test('R2 pickEditable：越界（0 / 65）**抛错拒绝**，照 sessionVolumeBytes 的越界口径', () => {
  assert.deepEqual(pickEditable({ subagentDrainTimeoutMin: 10 }).patch, { subagentDrainTimeoutMin: 10 })
  assert.throws(() => pickEditable({ subagentDrainTimeoutMin: 0 }), /subagentDrainTimeoutMin must be a number in \[1, 60\]/)
  assert.throws(() => pickEditable({ subagentDrainTimeoutMin: 65 }), /subagentDrainTimeoutMin must be a number in \[1, 60\]/)
})

test('R1/R2 pickEditable：childPlanFirst 只收布尔，字符串一律响亮拒绝', () => {
  assert.deepEqual(pickEditable({ childPlanFirst: false }).patch, { childPlanFirst: false })
  assert.throws(() => pickEditable({ childPlanFirst: 'false' }), /childPlanFirst must be a boolean/)
})

// ─────────────── 2026-11-11：交接模板 handoffTemplate（设置页可改，空 = 内置兜底） ───────────────

test('交接模板：默认空串（＝没设置，用内置模板兜底），且在已知键/可改键清单里', () => {
  assert.equal(HANDOFF_DEFAULTS.handoffTemplate, '')
  assert.equal(resolveConfig({}).handoffTemplate, '')
  assert.equal(resolveConfig({ handoffTemplate: undefined }).handoffTemplate, '')
  assert.ok(KNOWN_CONFIG_KEYS.includes('handoffTemplate'))
  assert.ok(EDITABLE_CONFIG_KEYS.includes('handoffTemplate'))
})

test('交接模板：非空模板原样保留；纯空白按「没设置」归零（兜底不能被空格弄没）', () => {
  const custom = '只输出下面 5 个小节，标题逐字照抄。'
  assert.equal(resolveConfig({ handoffTemplate: custom }).handoffTemplate, custom)
  assert.equal(resolveConfig({ handoffTemplate: '' }).handoffTemplate, '')
  assert.equal(resolveConfig({ handoffTemplate: '   \n\t  ' }).handoffTemplate, '')
})

test('交接模板：类型错误 / 超长响亮拒绝（加载期与设置页补丁同一口径）', () => {
  assert.throws(() => resolveConfig({ handoffTemplate: 123 }), /handoffTemplate must be a string/)
  assert.throws(() => resolveConfig({ handoffTemplate: true }), /handoffTemplate must be a string/)
  const tooLong = 'x'.repeat(MAX_HANDOFF_TEMPLATE_CHARS + 1)
  assert.throws(() => resolveConfig({ handoffTemplate: tooLong }), /at most \d+ characters/)
  assert.throws(() => pickEditable({ handoffTemplate: tooLong }), /at most \d+ characters/)
  assert.throws(() => pickEditable({ handoffTemplate: 42 }), /handoffTemplate must be a string/)
})

test('交接模板 pickEditable：空 / 纯空白 = 清掉这个键（恢复内置兜底），非空原样保留', () => {
  for (const empty of ['', '   ']) {
    const filtered = pickEditable({ handoffTemplate: empty })
    assert.deepEqual(filtered.patch, {}, '空模板不进 patch（不是写成空串）')
    assert.deepEqual(filtered.cleared, ['handoffTemplate'], '空模板必须走 cleared，真正删掉配置键')
  }
  const kept = pickEditable({ handoffTemplate: '我的模板' })
  assert.deepEqual(kept.patch, { handoffTemplate: '我的模板' })
  assert.deepEqual(kept.cleared, [])
})
