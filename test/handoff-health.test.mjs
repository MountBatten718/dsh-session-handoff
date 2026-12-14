// 健康度纯函数测试：三色判定、N 轮外推、文案格式化、明细表、确认卡片状态机、决策日志。
// 规格依据：M2 设计文档 §一 S2 + S2-明细 + §二 交互流程。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import {
  CARD_LABELS,
  WARN_FACTOR,
  buildConfirmQuestion,
  computeHealth,
  computeRates,
  conclusionOf,
  createRateTracker,
  detailRows,
  estimateTurnsLeft,
  filterDecisions,
  formatBytes,
  formatClock,
  formatCount,
  formatFacts,
  formatPercent,
  humanReason,
  levelFor,
  normalizeTrigger,
  paceOf,
  reduceCardAnswer,
  reduceDecision,
  worstLevel,
} from '../lib/handoff-health.mjs'
import { HANDOFF_DEFAULTS } from '../lib/handoff-config.mjs'
import { resolveNativeThresholdTokens } from '../lib/handoff-policy.mjs'
import { MAX_DECISION_RECORDS, createDecisionLog } from '../lib/handoff-controller.mjs'

// ─────────────────────────── 三色判定 ───────────────────────────

test('三色判定：绿 < 阈值×0.85 ≤ 琥珀 < 阈值 ≤ 红', () => {
  assert.equal(levelFor({ value: 0, limit: 100 }), 'green')
  assert.equal(levelFor({ value: WARN_FACTOR * 100 - 1, limit: 100 }), 'green')
  assert.equal(levelFor({ value: WARN_FACTOR * 100, limit: 100 }), 'warning', '恰好 85% 属于琥珀')
  assert.equal(levelFor({ value: 99.9, limit: 100 }), 'warning')
  assert.equal(levelFor({ value: 100, limit: 100 }), 'danger', '恰好到线即红')
  assert.equal(levelFor({ value: 200, limit: 100 }), 'danger')
})

test('三色判定：输入不可用（NaN / 阈值 0 / 缺失）→ undefined，不瞎判', () => {
  assert.equal(levelFor({ value: undefined, limit: 100 }), undefined)
  assert.equal(levelFor({ value: 50, limit: undefined }), undefined)
  assert.equal(levelFor({ value: 50, limit: 0 }), undefined)
  assert.equal(levelFor({ value: Number.NaN, limit: 100 }), undefined)
})

test('worstLevel：两指标取最差', () => {
  assert.equal(worstLevel('green', 'warning'), 'warning')
  assert.equal(worstLevel('warning', 'danger'), 'danger')
  assert.equal(worstLevel('danger', 'green'), 'danger')
  assert.equal(worstLevel('green', 'green'), 'green')
})

test('worstLevel：全空**不再**解释成 green（P1-6），交给 computeHealth 显式裁决', () => {
  assert.equal(worstLevel(undefined, undefined), undefined)
  assert.equal(worstLevel(), undefined)
  assert.equal(worstLevel(undefined, 'unexpected'), undefined)
  // 有一个可用就照常返回它
  assert.equal(worstLevel(undefined, 'warning'), 'warning')
})

test('computeHealth：两指标取最差（体积红 + 上下文绿 → 整体红）', () => {
  const health = computeHealth({
    mode: 'replace',
    usedTokens: 100,
    windowTokens: 1000,
    nativeThresholdTokens: 800,
    replaceSafetyFactor: 0.98,
    sessionBytes: 30 * 1024 * 1024,
    sessionVolumeLimitBytes: 20 * 1024 * 1024,
  })
  assert.equal(health.level, 'danger')
  // 替代模式：上下文阈值 = 原生 800 × 0.98 = 784，应画刻度线
  assert.equal(health.context.limitTokens, 784)
  assert.equal(health.context.showMarker, true)
  assert.equal(health.contextCounts, true)
})

test('computeHealth：混合模式**不画**上下文刻度线，且上下文不参与颜色（规格明写）', () => {
  const health = computeHealth({
    mode: 'hybrid',
    usedTokens: 990,
    windowTokens: 1000,
    nativeThresholdTokens: 800,
    sessionBytes: 1024,
    sessionVolumeLimitBytes: 20 * 1024 * 1024,
  })
  assert.equal(health.context.showMarker, false, '混合模式不给上下文画阈值刻度')
  assert.equal(health.contextCounts, false)
  assert.equal(health.level, 'green', '上下文 99% 也不该把混合模式的结论染红（交给原生压缩）')
})

test('computeHealth：读不到原生阈值 → 退化为 0.8 × 生效窗口（§十六 16.1）', () => {
  const health = computeHealth({ mode: 'replace', usedTokens: 100, windowTokens: 1000 })
  assert.equal(health.context.limitTokens, 784, '0.8 × 1000 × 0.98')
})

test('computeHealth：量不到窗口 → 阈值与占比都留空（不猜、不除零）', () => {
  const health = computeHealth({ mode: 'replace', usedTokens: 100 })
  assert.equal(health.context.ratio, undefined)
  assert.equal(health.context.limitTokens, undefined)
  assert.equal(health.context.showMarker, false)
})

// ─────────────── 「量不到」不能显示成健康（P1-6） ───────────────

test('computeHealth：两个指标都量不到 → measured=false + level=warning（不是 green）', () => {
  const health = computeHealth({ mode: 'replace', usedTokens: undefined, sessionBytes: undefined })
  assert.equal(health.measured, false)
  assert.equal(health.level, 'warning', '未知必须是保守的琥珀，绝不能是绿色')

  // 混合模式（默认档）同样：体积读不到、上下文也读不到 → 未知
  const hybridUnknown = computeHealth({ mode: 'hybrid' })
  assert.equal(hybridUnknown.measured, false)
  assert.equal(hybridUnknown.level, 'warning')

  // 有阈值但没当前值（体积阈值在、台账读不到）也不算"量到"
  const noBytes = computeHealth({ mode: 'hybrid', sessionVolumeLimitBytes: 20 * 1024 * 1024 })
  assert.equal(noBytes.measured, false)
  assert.equal(noBytes.level, 'warning')
})

test('computeHealth：任一指标可用 → measured=true，且不会因为另一个缺失而误报 warning', () => {
  // 只有上下文可用（体积读不到）：替代模式下按上下文着色
  const contextOnly = computeHealth({
    mode: 'replace',
    usedTokens: 100,
    windowTokens: 1000,
    nativeThresholdTokens: 800,
  })
  assert.equal(contextOnly.measured, true)
  assert.equal(contextOnly.level, 'green', '用量很低就是绿，不能因为体积读不到就染琥珀')

  // 只有体积可用（上下文读不到）：按体积着色
  const volumeOnly = computeHealth({ mode: 'hybrid', sessionBytes: 1024, sessionVolumeLimitBytes: 20 * 1024 * 1024 })
  assert.equal(volumeOnly.measured, true)
  assert.equal(volumeOnly.level, 'green')

  // 只有体积可用且已到线 → danger（依然 measured=true，不因缺上下文而退化成未知）
  const volumeDanger = computeHealth({ mode: 'hybrid', sessionBytes: 30 * 1024 * 1024, sessionVolumeLimitBytes: 20 * 1024 * 1024 })
  assert.equal(volumeDanger.measured, true)
  assert.equal(volumeDanger.level, 'danger')
})

test('conclusionOf：measured=false 时给人话「读不到用量」，不显示「🟢 健康」', () => {
  const unknown = conclusionOf({
    health: computeHealth({ mode: 'replace' }),
    turnsLeft: { metric: null, reason: 'no-metric' },
  })
  assert.equal(unknown.level, 'warning')
  assert.doesNotMatch(unknown.text, /健康/)
  assert.doesNotMatch(unknown.text, /🟢/)
  assert.match(unknown.text, /读不到用量/)

  // 量得到的时候文案照旧（回归保护）
  const green = conclusionOf({
    health: computeHealth({ mode: 'replace', usedTokens: 100, windowTokens: 1000, nativeThresholdTokens: 800 }),
    turnsLeft: {},
  })
  assert.equal(green.text, '🟢 健康')
})

// ─────────────────────────── N 轮外推 ───────────────────────────

test('N 轮外推：Δ用量 ÷ Δ轮次 → 还能撑约 N 轮', () => {
  const tracker = createRateTracker({ now: (() => { let t = 0; return () => (t += 1000) })() })
  tracker.observe('s1', { turnIndex: 0, usedTokens: 100_000 })
  tracker.observe('s1', { turnIndex: 2, usedTokens: 160_000 })
  const rates = computeRates({ tracker, sessionId: 's1', turnIndex: 4, usedTokens: 220_000 })
  // Δ轮次 = (4-0)+1 = 5 → 每轮 (220000-100000)/5 = 24000
  assert.equal(rates.turns, 5)
  assert.equal(rates.perTurnTokens, 24_000)

  const health = computeHealth({ mode: 'replace', usedTokens: 220_000, windowTokens: 1_000_000, nativeThresholdTokens: 800_000 })
  const turnsLeft = estimateTurnsLeft({ health, perTurnTokens: rates.perTurnTokens })
  // 切换线 = 800000 × 0.98 = 784000；缺口 = 784000-220000 = 564000；564000/24000 = 23.5 → 23
  assert.equal(turnsLeft.metric, 'context')
  assert.equal(turnsLeft.n, 23)
})

test('N 轮外推：拿不到涨速 → 不给 N，只报"距阈值距离"（设计文档的退化路径）', () => {
  const health = computeHealth({ mode: 'replace', usedTokens: 700_000, windowTokens: 1_000_000, nativeThresholdTokens: 800_000 })
  const turnsLeft = estimateTurnsLeft({ health, perTurnTokens: undefined })
  assert.equal(turnsLeft.n, undefined)
  assert.equal(turnsLeft.reason, 'no-rate')
  assert.equal(turnsLeft.remainingTokens, 84_000, '784000 - 700000')
})

test('N 轮外推：增量为 0（不涨）→ 0 而不是负数，并给出 flat 定性', () => {
  const health = computeHealth({ mode: 'replace', usedTokens: 100_000, windowTokens: 1_000_000, nativeThresholdTokens: 800_000 })
  const turnsLeft = estimateTurnsLeft({ health, perTurnTokens: 0 })
  assert.equal(turnsLeft.reason, 'no-rate')
  assert.equal(paceOf({ perTurn: 0, gap: 10, n: undefined }), 'flat')
})

test('N 轮外推：已到线 → n=0 / reached', () => {
  const health = computeHealth({ mode: 'hybrid', usedTokens: 10, windowTokens: 100, sessionBytes: 30 * 1024 * 1024, sessionVolumeLimitBytes: 20 * 1024 * 1024 })
  const turnsLeft = estimateTurnsLeft({ health, perTurnBytes: 1024 })
  assert.equal(turnsLeft.metric, 'volume')
  assert.equal(turnsLeft.n, 0)
  assert.equal(turnsLeft.reason, 'reached')
})

test('涨速台账：窗口外的老样本会被剔掉，基线用窗口内最早的一条', () => {
  let clock = 0
  const tracker = createRateTracker({ now: () => clock, windowMs: 10_000 })
  tracker.observe('s', { turnIndex: 0, usedTokens: 10 })
  clock = 20_000
  tracker.observe('s', { turnIndex: 1, usedTokens: 30 })
  clock = 21_000
  tracker.observe('s', { turnIndex: 1, usedTokens: 40 })
  assert.equal(tracker.baseline('s').usedTokens, 30, '第一条已出窗口')
  assert.equal(tracker.latest('s').usedTokens, 40)
})

test('computeRates：样本不足（只有一条）→ 明确报 insufficient-samples', () => {
  const tracker = createRateTracker({ now: () => 1 })
  tracker.observe('s', { turnIndex: 0, usedTokens: 10 })
  assert.equal(computeRates({ tracker, sessionId: 's' }).reason, 'insufficient-samples')
  assert.equal(computeRates({ tracker: undefined, sessionId: 's' }).reason, 'no-tracker')
})

// ─────────────────────────── 文案格式化 ───────────────────────────

test('格式化：百分比 / 字节 / 千分位', () => {
  assert.equal(formatPercent(0.68), '68%')
  assert.equal(formatPercent(0.6849, 1), '68.5%')
  assert.equal(formatPercent(undefined), '—')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(812 * 1024), '812 KB')
  assert.equal(formatBytes(12.3 * 1024 * 1024), '12.3 MB')
  assert.equal(formatBytes(12 * 1024 * 1024), '12.0 MB')
  assert.equal(formatBytes(200 * 1024 * 1024), '200 MB')
  assert.equal(formatBytes(1024 * 1024 * 1024 * 2), '2.00 GB')
  assert.equal(formatBytes(undefined), '—')
  assert.equal(formatCount(1240), '1,240')
  assert.equal(formatCount(undefined), '—')
})

test('结论句：三色文案 + 涨得快时追加「· 涨得偏快」', () => {
  const green = conclusionOf({ health: { level: 'green', context: {}, volume: {} }, turnsLeft: {} })
  assert.equal(green.text, '🟢 健康')

  const warn = conclusionOf({
    health: { level: 'warning', context: { windowTokens: 1_000_000 }, volume: {} },
    turnsLeft: { n: 8, metric: 'context', remainingTokens: 100_000 },
  })
  assert.equal(warn.text, '🟠 还能撑约 8 轮', '设计文档的示例文案')

  const fast = conclusionOf({
    health: { level: 'warning', context: { windowTokens: 1_000_000 }, volume: {} },
    turnsLeft: { n: 2, metric: 'context', perTurn: 50_000, remainingTokens: 100_000 },
  })
  assert.match(fast.text, /涨得偏快/)

  const danger = conclusionOf({ health: { level: 'danger', context: {}, volume: {} }, turnsLeft: {} })
  assert.equal(danger.text, '🔴 建议现在就换')

  const degraded = conclusionOf({
    health: { level: 'warning', context: { windowTokens: 1_000_000 }, volume: {} },
    turnsLeft: { metric: 'context', remainingTokens: 120_000, reason: 'no-rate' },
  })
  assert.match(degraded.text, /快到线了/)
  assert.match(degraded.text, /12%/, '还差 120000/1000000 = 12%')
})

test('paceOf：只对"有涨速"的样本定性，没有涨速不硬编', () => {
  assert.equal(paceOf({ perTurn: 10, gap: 100, n: 10 }), 'normal')
  assert.equal(paceOf({ perTurn: 10, gap: 100, n: 2 }), 'fast')
  assert.equal(paceOf({ perTurn: 10, gap: 100, n: 30 }), 'calm')
  assert.equal(paceOf({ perTurn: undefined, gap: undefined, n: undefined }), 'unknown')
})

// ─────────────────────────── 明细表（S2-明细） ───────────────────────────

test('明细表：只有「当前 / 阈值 / 距离」四行，且**不做占用构成分解**', () => {
  const health = computeHealth({
    mode: 'replace',
    usedTokens: 680_000,
    windowTokens: 1_000_000,
    nativeThresholdTokens: 800_000,
    sessionBytes: 12 * 1024 * 1024,
    sessionVolumeLimitBytes: 20 * 1024 * 1024,
  })
  const { rows } = detailRows({
    health,
    compactionsSinceHandoff: 1,
    compactionCountTrigger: 2,
    messageCount: 1240,
    eventCount: 3400,
  })
  assert.deepEqual(rows.map((row) => row.label), ['上下文', '会话体积', '已压缩次数', '消息 / 事件条数'])
  assert.equal(rows[0].current, '68%（680,000 / 1,000,000）')
  assert.match(rows[0].distance, /还差 104,000 token/)
  assert.equal(rows[1].current, '12.0 MB')
  assert.equal(rows[1].limit, '20.0 MB')
  assert.match(rows[1].distance, /还差 8.0 MB/)
  assert.equal(rows[2].limit, '修正线 2 次')
  assert.equal(rows[3].distance, '仅供参考，不参与判定')
  // 图片/附件**不许**单独出现（用户明确要求已并入会话体积）
  assert.equal(rows.some((row) => /图片|附件/.test(row.label)), false)
})

test('明细表：已到线时距离写「已到线」，不留负数', () => {
  const health = computeHealth({ mode: 'replace', usedTokens: 900_000, windowTokens: 1_000_000, nativeThresholdTokens: 800_000 })
  const { rows } = detailRows({ health })
  assert.equal(rows[0].distance, '已到线')
})

// ─────────────────────────── 事实行 + 确认卡片 ───────────────────────────

test('事实行：用量 / 体积 / 本链第几棒 / 触发原因都带全', () => {
  const health = computeHealth({ mode: 'replace', usedTokens: 680_000, windowTokens: 1_000_000, nativeThresholdTokens: 800_000, sessionBytes: 12 * 1024 * 1024, sessionVolumeLimitBytes: 20 * 1024 * 1024 })
  const facts = formatFacts({ health, chainIndex: 2, thresholdLabel: '会话体积到线了' })
  assert.match(facts, /当前用量 68%/)
  assert.match(facts, /会话体积 12.0 MB/)
  assert.match(facts, /本链第 2 棒/)
  assert.match(facts, /触发原因：会话体积到线了/)
})

test('确认卡片：三个选项 + 推荐标记 + 不传 intent（不碰审批语义）', () => {
  const question = buildConfirmQuestion({ reason: '会话体积到线了', facts: '当前用量 68%', detail: '交接文档预览' })
  assert.equal(question.options.length, 3)
  assert.equal(question.options[0].label, CARD_LABELS.handoff)
  assert.equal(question.options[0].recommended, true)
  assert.equal(question.intent, undefined, '刻意不传 intent：换会话不是审批语义（PK-006）')
  assert.match(question.detail, /交接文档预览/)
  assert.match(question.question, /会话体积到线了/)
})

test('确认卡片状态机：三个选项 + 自由输入 + 取消/超时', () => {
  assert.deepEqual(reduceCardAnswer({ kind: 'handoff' }), { action: 'handoff', reason: 'approved' })
  assert.deepEqual(reduceCardAnswer({ kind: 'always' }), { action: 'always-auto', reason: 'always' })
  assert.deepEqual(reduceCardAnswer({ kind: 'later' }), { action: 'cancel', reason: 'later' })
  assert.deepEqual(reduceCardAnswer({ kind: 'cancelled' }), { action: 'cancel', reason: 'cancelled' })
  assert.deepEqual(reduceCardAnswer({ kind: 'timeout' }), { action: 'cancel', reason: 'timeout' })
  assert.equal(reduceCardAnswer({ kind: 'custom', custom: '先不换' }).action, 'cancel')
  assert.equal(reduceCardAnswer({ kind: 'custom', custom: '换吧' }).action, 'handoff')
  assert.equal(reduceCardAnswer({ kind: 'custom', custom: 'yes' }).action, 'handoff')
  assert.equal(reduceCardAnswer({ kind: 'unanswered' }).action, 'cancel', '没选就当不换，绝不瞎猜')
  assert.equal(reduceCardAnswer({ kind: 'handoff', label: CARD_LABELS.always }).action, 'handoff')
})

test('normalizeTrigger：留空 / 0 / 非法值一律折成"不启用"', () => {
  assert.equal(normalizeTrigger(null), null)
  assert.equal(normalizeTrigger(''), null)
  assert.equal(normalizeTrigger(undefined), null)
  assert.equal(normalizeTrigger(0), null)
  assert.equal(normalizeTrigger('abc'), null)
  assert.equal(normalizeTrigger(3), 3)
  assert.equal(normalizeTrigger(3.7), 3)
})

// ─────────────────────────── 决策日志（S7） ───────────────────────────

test('决策日志：六类动作都有书面名，理由是大白话', () => {
  assert.equal(reduceDecision({ at: 0, action: 'handoff' }).label, '硬切接力')
  assert.equal(reduceDecision({ at: 0, action: 'handoff-manual' }).label, '手工换会话')
  assert.equal(reduceDecision({ at: 0, action: 'cancel' }).label, '取消（用户没换）')
  assert.match(humanReason({ reason: 'session-volume', detail: { sessionBytes: 30 * 1024 * 1024 } }), /会话体积到线了/)
  assert.match(humanReason({ reason: 'compaction-count', detail: { compactionsSinceHandoff: 3, compactionCountTrigger: 2 } }), /压缩了 3 次/)
  assert.match(humanReason({ reason: 'replace-threshold' }), /98%/)
  assert.match(humanReason({ reason: 'manual' }), /优先级最高/)
  assert.match(humanReason({ reason: 'below-load-thresholds' }), /不干预/)
  assert.match(humanReason({ reason: 'metric-unavailable' }), /量不到/)
  assert.match(humanReason({ reason: 'unsafe-point' }), /挂起/)
})

test('决策日志：内存环形，超上限丢最老的；筛选只看换过的 / 只看没换的', () => {
  const log = createDecisionLog({ max: 3 })
  for (let index = 0; index < 5; index += 1) {
    log.add({ at: index, action: index % 2 === 0 ? 'handoff' : 'none', reason: 'x' })
  }
  assert.equal(log.size, 3)
  const listed = log.list({ limit: 10 })
  assert.equal(listed.length, 3)
  assert.equal(listed[0].at, 4, '新的在前')
  assert.equal(log.list({ filter: 'handoff' }).every((row) => row.action === 'handoff'), true)
  assert.equal(log.list({ filter: 'none' }).every((row) => row.action !== 'handoff'), true)
  assert.equal(MAX_DECISION_RECORDS >= 50, true)
})

test('filterDecisions 与 formatClock', () => {
  const rows = [{ action: 'handoff' }, { action: 'none' }, { action: 'handoff-manual' }]
  assert.equal(filterDecisions(rows, 'all').length, 3)
  assert.equal(filterDecisions(rows, 'handoff').length, 2)
  assert.equal(filterDecisions(rows, 'none').length, 1)
  assert.match(formatClock(Date.UTC(2026, 0, 1, 0, 0, 0)), /^\d{2}:\d{2}:\d{2}$/)
  assert.equal(formatClock(undefined), '—')
})

// ─────────────── P2-3：0.8 兜底比例单一来源（不再有第二份硬编码） ───────────────

test('computeHealth 的兜底比例与 HANDOFF_DEFAULTS / policy 同源（P2-3）', () => {
  // 读不到原生阈值时：health 的 nativeThresholdTokens 必须 = windowTokens × 配置里的比例，
  // 与 `handoff-policy.resolveNativeThresholdTokens` 逐值一致（同一个常量，两侧不会漂移）。
  const native = resolveNativeThresholdTokens({ windowTokens: 1000 })
  assert.equal(native, Math.floor(1000 * HANDOFF_DEFAULTS.nativeCompactionRatio))

  const health = computeHealth({ mode: 'replace', usedTokens: 0, windowTokens: 1000 })
  assert.equal(health.context.limitTokens, Math.floor(native * 0.98), '与 policy 的兜底口径一致')
  // 改默认比例常量 → 上面两个断言会跟着变（都读同一份 HANDOFF_DEFAULTS），不存在第二份硬编码。

  // 调用方显式传比例时以传入值为准
  const custom = computeHealth({ mode: 'replace', usedTokens: 0, windowTokens: 1000, nativeCompactionRatio: 0.5 })
  assert.equal(custom.context.limitTokens, Math.floor(Math.floor(1000 * 0.5) * 0.98))

  // 传了原生阈值时仍以阈值为准（兜底比例不参与）
  const explicit = computeHealth({ mode: 'replace', usedTokens: 0, windowTokens: 1000, nativeThresholdTokens: 800 })
  assert.equal(explicit.context.limitTokens, 784)
})

test('handoff-health.mjs 源码里不存在第二份兜底比例字面量（P2-3 防回归）', async () => {
  const source = await readFile(new URL('../lib/handoff-health.mjs', import.meta.url), 'utf8')
  assert.equal(/\b0\.8\b/.test(source), false, '兜底比例必须来自 HANDOFF_DEFAULTS.nativeCompactionRatio，不许再硬编码 0.8')
})


test('取消类原因不再落到默认句：先不换 / 超时 / 弹窗失败 各说各的', () => {
  assert.match(humanReason({ reason: 'confirm-later' }), /先不换/)
  assert.match(humanReason({ reason: 'confirm-timeout' }), /超时/)
  assert.match(humanReason({ reason: 'confirm-cancelled' }), /关掉/)
  assert.match(humanReason({ reason: 'confirm-no-question-channel' }), /通道不可用/)
  assert.match(humanReason({ reason: 'confirm-error:no user-questions answerer accepted the request' }), /弹窗请求失败/)
  // 兜底句仍然只用于真正未知的原因
  assert.match(humanReason({ reason: 'some-unknown-reason' }), /没有满足换会话的条件/)
})
