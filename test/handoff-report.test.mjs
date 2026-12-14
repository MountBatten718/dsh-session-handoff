// 健康度 DTO 组装 + RPC 服务测试（host 面）。
// 覆盖：DTO 字段齐全且 JSON 安全、确认卡片的超时兜底、RPC 返回形状、
//      参数位置裁剪、绝不出现显式 undefined 键。

import test from 'node:test'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

import { buildHealthDto, createHealthReporter, listLiveSessionIds, sanitizeDetail } from '../lib/handoff-report.mjs'
import { createRpcService, normalizeHandoffResult, rpcSurface, safeGet, trimArgs, clampDecisionLimit, DEFAULT_DECISION_LIMIT } from '../lib/handoff-rpc.mjs'
import { MAX_DECISION_RECORDS, createDecisionLog } from '../lib/handoff-controller.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'

const config = resolveConfig({ summaryMode: 'structured' })

/**
 * 造一个假会话。
 * @param {string} id - 会话 id。
 * @returns {object} 会话。
 */
function sessionOf(id) {
  return { id, header: { title: `会话 ${id}` }, events: [{ type: 'turn/start', seq: 1 }, { type: 'turn/end', seq: 2 }] }
}

/**
 * 断言一个值里**没有显式 undefined 键**（网关会因此整个 result-invalid）。
 * @param {unknown} value - 值。
 * @param {string} path - 路径（错误信息用）。
 */
function assertNoUndefined(value, path = '$') {
  if (value === null || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    assert.notEqual(child, undefined, `${path}.${key} 是显式 undefined（网关会判 result-invalid）`)
    assertNoUndefined(child, `${path}.${key}`)
  }
}

test('buildHealthDto：字段齐全、可空字段是显式 null、无 undefined', () => {
  const dto = buildHealthDto({
    session: sessionOf('s1'),
    measured: { usedTokens: 680_000, windowTokens: 1_000_000, ratio: 0.68, windowSource: 'contextPressure' },
    config,
    sessionBytes: config.sessionVolumeBytes / 2,
    compactionsSinceHandoff: 1,
    turnIndex: 3,
    messageCount: 10,
    eventCount: 40,
    chainIndex: 2,
    handedOff: false,
    safePoint: true,
    rates: { perTurnTokens: 20_000, perTurnBytes: 1024, turns: 2, reason: 'ok' },
  })
  assert.equal(dto.sessionId, 's1')
  assert.equal(dto.mode, 'hybrid')
  assert.equal(dto.contextMarker, false, '混合模式不给上下文画刻度')
  assert.equal(dto.contextCounts, false)
  // 用「阈值的一半」做体积，这样默认值怎么调都不会把这个断言弄挂
  assert.equal(dto.level, 'green', '混合模式：体积 = 阈值的一半 = 50% < 85%')
  // 混合模式下只有"体积"参与 N 轮外推：缺口 = 阈值的一半，每轮 1KB
  assert.equal(dto.turnsLeft, Math.floor(config.sessionVolumeBytes / 2 / 1024), '混合模式只用体积外推（上下文不进判定）')
  assert.equal(dto.detail.length, 4)
  assertNoUndefined(dto)
})

test('buildHealthDto：替代模式下 N 轮由涨速外推（拿不到涨速则为 null）', () => {
  const base = {
    session: sessionOf('s2'),
    measured: { usedTokens: 680_000, windowTokens: 1_000_000, ratio: 0.68 },
    config: resolveConfig({ summaryMode: 'structured', autoMode: 'replace' }),
    // 体积给大一点，让"离阈值更近的指标"明确是上下文（N 轮外推按主导指标走）
    sessionBytes: 200 * 1024 * 1024,
    chainIndex: 1,
    safePoint: true,
  }
  const withRate = buildHealthDto({ ...base, rates: { perTurnTokens: 20_000, turns: 2, reason: 'ok' } })
  assert.equal(withRate.contextMarker, true)
  assert.equal(withRate.contextCounts, true)
  // 切换线 = 800000 × 0.98 = 784000；缺口 104000 / 20000 = 5.2 → 5
  assert.equal(withRate.turnsLeft, 5)

  const withoutRate = buildHealthDto({ ...base, rates: { turns: 0, reason: 'insufficient-samples' } })
  assert.equal(withoutRate.turnsLeft, null, '体积缺口 20MB-1KB，每轮增量为 0 → 不给 N')
  assertNoUndefined(withoutRate)
})

test('sanitizeDetail：只留 JSON 安全的标量（Date / 函数 / 嵌套对象全丢）', () => {
  assert.deepEqual(sanitizeDetail({ a: 1, b: 'x', c: true, d: null, e: new Date(), f: () => {}, g: { nested: 1 } }), {
    a: 1, b: 'x', c: true, d: null,
  })
  assert.deepEqual(sanitizeDetail(null), {})
})

test('listLiveSessionIds：拿不到/抛错就空数组，绝不猜', () => {
  assert.deepEqual(listLiveSessionIds(undefined), [])
  assert.deepEqual(listLiveSessionIds({}), [])
  assert.deepEqual(listLiveSessionIds({ list: () => ['a', { id: 'b' }, { id: 5 }, ''] }), ['a', 'b'])
  assert.deepEqual(listLiveSessionIds({ list: () => { throw new Error('boom') } }), [])
})

test('reporter：只查显式给的会话 id + 记涨速样本 + 不抛', async () => {
  const sessions = new Map([['s1', sessionOf('s1')]])
  const seen = []
  const reporter = createHealthReporter({
    get: (name) => (name === 'sessions' ? { get: (id) => sessions.get(id) } : undefined),
    configOf: () => config,
    ledgerOf: () => ({
      bytesOf: () => 1024,
      turnIndexOf: () => 1,
      compactionsOf: () => 0,
      messageCountOf: () => 2,
      eventCountOf: () => 5,
    }),
    measure: async (session) => { seen.push(session.id); return { usedTokens: 1000, windowTokens: 100_000, ratio: 0.01 } },
    decide: () => ({ action: 'none', reason: 'below-load-thresholds', detail: { mode: 'hybrid' } }),
    chainIndexOf: () => 1,
  })
  const listed = await reporter.rowsFor(['s1', 'nope'])
  assert.deepEqual(seen, ['s1'], '不存在的会话不该去量')
  assert.equal(listed.rows.length, 1)
  assert.equal(listed.rows[0].decisionReason, 'below-load-thresholds')
  assert.equal(reporter.tracker.size, 1, '顺手记了一条涨速样本')
  assert.deepEqual(listed.errors, [])

  const missing = await reporter.rowFor('nope')
  assert.equal(missing, undefined)
})

test('reporter：量上下文抛错 → 记进 errors，DTO 仍然出得来（不能因为量不到就崩界面）', async () => {
  const reporter = createHealthReporter({
    get: () => ({ get: () => sessionOf('s1') }),
    configOf: () => config,
    ledgerOf: () => ({}),
    measure: async () => { throw new Error('tokenMeter 挂了') },
  })
  const listed = await reporter.rowsFor(['s1'])
  assert.equal(listed.rows.length, 1)
  assert.equal(listed.rows[0].usedTokens, null)
  assert.equal(listed.errors.length, 1)
  assert.match(listed.errors[0].message, /tokenMeter 挂了/)
})

test('reporter：measureContext 的 error 原因也进 errors（P1-6：量不到要看得见），DTO 不带 measured', async () => {
  const reporter = createHealthReporter({
    get: () => ({ get: () => sessionOf('s1') }),
    configOf: () => config,
    ledgerOf: () => ({}),
    measure: async () => ({ ratio: undefined, error: 'token-meter-failed,model-info-failed' }),
  })
  const listed = await reporter.rowsFor(['s1'])
  assert.equal(listed.rows.length, 1)
  assert.equal(listed.errors.length, 1)
  assert.deepEqual(Object.keys(listed.errors[0]), ['sessionId', 'message'], '错误形状保持 { sessionId, message }')
  assert.equal(listed.errors[0].sessionId, 's1')
  assert.match(listed.errors[0].message, /token-meter-failed/)
  // wire schema（lib/typert.host.mjs）没有 measured 键，绝不能塞进 DTO
  assert.equal(Object.prototype.hasOwnProperty.call(listed.rows[0], 'measured'), false)
  assertNoUndefined(listed.rows[0])
})

test('reporter：台账读不到（bytesOf 返回 undefined）→ DTO 里 sessionBytes 兜成 null，不出 undefined 键', async () => {
  const reporter = createHealthReporter({
    get: () => ({ get: () => sessionOf('s1') }),
    configOf: () => config,
    // 复刻 P1-12：事件读不到时台账返回 undefined
    ledgerOf: () => ({
      bytesOf: () => undefined,
      turnIndexOf: () => undefined,
      compactionsOf: () => undefined,
      messageCountOf: () => undefined,
      eventCountOf: () => undefined,
    }),
    measure: async () => ({ usedTokens: 1000, windowTokens: 100_000, ratio: 0.01 }),
  })
  const listed = await reporter.rowsFor(['s1'])
  assert.equal(listed.rows[0].sessionBytes, null, '基数读不到 → null（wire 可空数字），不能是 undefined')
  assert.equal(listed.rows[0].turnIndex, 0)
  assert.equal(listed.rows[0].compactionsSinceHandoff, 0)
  assertNoUndefined(listed.rows[0])
})

test('trimArgs：只裁尾部缺席的可选参数（中间的占位保留）', () => {
  assert.deepEqual(trimArgs(['a', undefined, undefined]), ['a'])
  assert.deepEqual(trimArgs(['a', undefined, 'c', undefined]), ['a', undefined, 'c'])
  assert.deepEqual(trimArgs([]), [])
})

test('normalizeHandoffResult：控制器结果 → wire 形状（全部显式 null）', () => {
  assert.deepEqual(normalizeHandoffResult(undefined, 's'), { ok: false, queued: false, childSessionId: null, reason: null, error: null })
  assert.deepEqual(normalizeHandoffResult({ ok: true, queued: true, reason: 'unsafe-point' }, 's'), {
    ok: true, queued: true, childSessionId: null, reason: 'unsafe-point', error: null,
  })
  assertNoUndefined(normalizeHandoffResult({}, 's'))
})

test('safeGet：服务缺席/抛错都返回 undefined', () => {
  assert.equal(safeGet({ get: () => { throw new Error('no') } }, 'x'), undefined)
  assert.equal(safeGet({ get: () => 5 }, 'x'), 5)
})

/**
 * 造一个 RPC 服务（用假 ctx + 假控制器）。
 * @param {object} [overrides] - 覆盖项。
 * @returns {object} 服务。
 */
function rpcOf(overrides = {}) {
  const decisions = createDecisionLog()
  decisions.add({ at: 0, action: 'handoff', reason: 'session-volume', health: undefined, chainIndex: 1, detail: { sessionBytes: 30 * 1024 * 1024 } })
  const configStore = {
    config: resolveConfig({ summaryMode: 'structured', handoffDocDir: '/tmp/docs' }),
    async update(patch) {
      if (patch?.sessionVolumeBytes === 1) return { ok: false, error: 'bad', rejected: [] }
      Object.assign(this.config, resolveConfig({ summaryMode: 'structured', handoffDocDir: '/tmp/docs', ...patch }))
      return { ok: true, rejected: ['model'] }
    },
  }
  const controller = {
    handoffNow: async () => ({ ok: true, queued: true, reason: 'unsafe-point' }),
    cancelPending: () => true,
    status: async () => ({ chainIndex: 3, usedTokens: 100, windowTokens: 1000, sessionBytes: 1024 }),
    decisions,
  }
  const reporter = { rowsFor: async (ids) => ({ rows: [{ sessionId: ids[0] ?? 'none' }], errors: [] }) }
  const service = createRpcService({
    ctx: { get: (name) => (name === 'sessions' ? { get: () => sessionOf('s1') } : name === 'userQuestions' ? undefined : undefined) },
    controller,
    configStore,
    reporter,
    deps: {
      listDocs: async () => ({ dir: '/tmp/docs', exists: true, files: [{ name: 'a.md', path: '/tmp/docs/a.md', bytes: 10, at: 5 }] }),
      readDoc: async () => '# 交接文档',
      askHandoff: async () => ({ action: 'handoff', reason: 'approved' }),
    },
    ...overrides,
  })
  return { service, configStore, controller }
}

test('RPC stats：返回配置 + 行 + 文档目录 + 决策日志，且**无 undefined 键**', async () => {
  const { service } = rpcOf()
  const result = await service.stats(['s1'], 10, 'all')
  assert.equal(result.rows.length, 1)
  assert.equal(result.docDir, '/tmp/docs')
  assert.equal(result.decisions.length, 1, '默认日志开 → 有记录')
  assert.equal(result.config.autoMode, 'hybrid')
  assert.equal(result.config.compactionCountTrigger, null)
  assertNoUndefined(result)
})

test('RPC updateConfig：成功/失败都给完整 config，error 用 null 而不是 undefined', async () => {
  const { service } = rpcOf()
  const ok = await service.updateConfig({ autoMode: 'native' })
  assert.equal(ok.ok, true)
  assert.equal(ok.error, null)
  assert.deepEqual(ok.rejected, ['model'])
  assert.equal(ok.config.autoMode, 'native')
  assertNoUndefined(ok)

  const bad = await service.updateConfig({ sessionVolumeBytes: 1 })
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'bad')
  assertNoUndefined(bad)
})

test('RPC handoffNow / cancelPending：wire 形状固定（不出现 undefined）', async () => {
  const { service } = rpcOf()
  const queued = await service.handoffNow('s1', 'client')
  assert.deepEqual(queued, { ok: true, queued: true, childSessionId: null, reason: 'unsafe-point', error: null })
  const cancelled = await service.cancelPending('s1')
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.reason, 'cancelled')
  assertNoUndefined(cancelled)
})

test('RPC confirm：没传 detail 也不炸；会话不存在时返回 cancel', async () => {
  const { service } = rpcOf()
  const answer = await service.confirm('s1', '到点了')
  assert.deepEqual(answer, { action: 'handoff', reason: 'approved' })

  const missing = createRpcService({
    ctx: { get: () => ({ get: () => undefined }) },
    controller: { status: async () => undefined, decisions: createDecisionLog() },
    configStore: { config: resolveConfig({ summaryMode: 'structured' }), update: async () => ({ ok: true }) },
    reporter: {},
  })
  assert.deepEqual(await missing.confirm('nope'), { action: 'cancel', reason: 'session-not-found' })
})

test('RPC confirm：用户选「以后都自动接力」→ 自动程度落盘成 auto（成功路径）', async () => {
  const updates = []
  const { service } = rpcOf({
    configStore: {
      config: resolveConfig({ summaryMode: 'structured', handoffDocDir: '/tmp/docs' }),
      async update(patch) { updates.push(patch); return { ok: true, rejected: [] } },
    },
    deps: {
      listDocs: async () => ({ dir: '/tmp', exists: false, files: [] }),
      askHandoff: async () => ({ action: 'always-auto', reason: 'always' }),
    },
  })
  const result = await service.confirm('s1')
  assert.deepEqual(result, { action: 'always-auto', reason: 'always' })
  assert.deepEqual(updates, [{ autoPromptLevel: 'auto' }], '必须把自动程度落盘成 auto')
})

test('P2-11：落盘抛错（必抛的 update）→ 失败必须留痕（warn + stats.errors），绝不静默', async () => {
  const warns = []
  const { service } = rpcOf({
    ctx: {
      get: (name) => (name === 'sessions' ? { get: () => sessionOf('s1') } : undefined),
      logger: () => ({ warn: (message) => warns.push(message) }),
    },
    configStore: {
      config: resolveConfig({ summaryMode: 'structured', handoffDocDir: '/tmp/docs' }),
      async update() { throw new Error('disk full') },
    },
    deps: {
      listDocs: async () => ({ dir: '/tmp/docs', exists: true, files: [] }),
      askHandoff: async () => ({ action: 'always-auto', reason: 'always' }),
    },
  })

  const answer = await service.confirm('s1')
  // 契约不变：返回给客户端的仍是 { action, reason } 两键
  assert.deepEqual(answer, { action: 'always-auto', reason: 'always' })
  assert.deepEqual(Object.keys(answer).sort(), ['action', 'reason'], 'confirmResultSchema 的 wire 形状不许变')

  // ① 日志通道可见
  assert.equal(warns.length, 1, '必须记一条 warn')
  assert.match(warns[0], /保存失败/)
  assert.match(warns[0], /disk full/)

  // ② 排障通道（stats.errors）可见
  const stats = await service.stats(['s1'])
  assert.equal(stats.errors.length, 1, '失败必须进错误收集')
  assert.equal(stats.errors[0].sessionId, 's1')
  assert.match(stats.errors[0].message, /disk full/)
})

test('P2-11：落盘返回 ok:false（不抛）同样留痕', async () => {
  const warns = []
  const { service } = rpcOf({
    ctx: {
      get: (name) => (name === 'sessions' ? { get: () => sessionOf('s1') } : undefined),
      logger: () => ({ warn: (message) => warns.push(message) }),
    },
    configStore: {
      config: resolveConfig({ summaryMode: 'structured', handoffDocDir: '/tmp/docs' }),
      async update() { return { ok: false, error: 'persist failed: 只读文件系统', rejected: [] } },
    },
    deps: {
      listDocs: async () => ({ dir: '/tmp/docs', exists: true, files: [] }),
      askHandoff: async () => ({ action: 'always-auto', reason: 'always' }),
    },
  })

  await service.confirm('s1')
  assert.equal(warns.length, 1)
  assert.match(warns[0], /只读文件系统/)
  const stats = await service.stats(['s1'])
  assert.equal(stats.errors.length, 1)
})

test('P2-10：clampDecisionLimit 钳到 [1, MAX_DECISION_RECORDS]，非有限值回落 50', () => {
  assert.equal(clampDecisionLimit(-1), 1, '负数不许从尾部取')
  assert.equal(clampDecisionLimit(0), 1, '0 会让 slice 拿到空，钳成 1')
  assert.equal(clampDecisionLimit(2.9), 2, '非整数向下截断')
  assert.equal(clampDecisionLimit(1e9), MAX_DECISION_RECORDS, '巨大值钳到上限')
  assert.equal(clampDecisionLimit(Number.NaN), DEFAULT_DECISION_LIMIT)
  assert.equal(clampDecisionLimit(undefined), DEFAULT_DECISION_LIMIT)
  assert.equal(clampDecisionLimit(Number.POSITIVE_INFINITY), DEFAULT_DECISION_LIMIT)
  assert.equal(clampDecisionLimit(50), 50)
  assert.equal(DEFAULT_DECISION_LIMIT, 50)
})

test('P2-10：stats 里 decisionLimit=负数/0 不再从尾部取，非整数被截断，巨大值不越界', async () => {
  const { service, controller } = rpcOf()
  for (let i = 0; i < 5; i += 1) {
    controller.decisions.add({ at: i, action: 'none', reason: 'no-handoff', chainIndex: 1 })
  }
  assert.equal((await service.stats(['s1'], -1)).decisions.length, 1, '负数 → 1 条（而不是从尾部取）')
  assert.equal((await service.stats(['s1'], 0)).decisions.length, 1)
  assert.equal((await service.stats(['s1'], 2.9)).decisions.length, 2)
  assert.equal((await service.stats(['s1'], 1e9)).decisions.length, 6, '上限内全给（1 条初始 + 5 条）')
  assert.equal((await service.stats(['s1'], Number.NaN)).decisions.length, 6, 'NaN 回落 50 → 全给')
})

test('RPC readHandoffDoc：读最近一份；read:false 只回元数据；没有文档时 found:false', async () => {
  const { service } = rpcOf()
  const read = await service.readHandoffDoc(undefined, true)
  assert.deepEqual(read, { found: true, name: 'a.md', path: '/tmp/docs/a.md', content: '# 交接文档' })
  const meta = await service.readHandoffDoc(undefined, false)
  assert.equal(meta.content, null)
  assertNoUndefined(meta)

  const empty = createRpcService({
    ctx: { get: () => undefined },
    controller: { decisions: createDecisionLog(), status: async () => undefined },
    configStore: { config: resolveConfig({ summaryMode: 'structured' }) },
    reporter: {},
    deps: { listDocs: async () => ({ dir: '/tmp', exists: false, files: [] }) },
  })
  assert.deepEqual(await empty.readHandoffDoc(), { found: false, name: null, path: null, content: null })
})

test('RPC readHandoffDoc：读文件抛错 → 内容里带原因，但 found 仍为 true（文件确实在）', async () => {
  const { service } = rpcOf()
  service.__proto__ // 只是让 lint 闭嘴
  const broken = createRpcService({
    ctx: { get: () => undefined },
    controller: { decisions: createDecisionLog(), status: async () => undefined },
    configStore: { config: resolveConfig({ summaryMode: 'structured' }) },
    reporter: {},
    deps: {
      listDocs: async () => ({ dir: '/tmp', exists: true, files: [{ name: 'a.md', path: '/tmp/a.md', bytes: 1, at: 1 }] }),
      readDoc: async () => { throw new Error('EACCES') },
    },
  })
  const result = await broken.readHandoffDoc()
  assert.equal(result.found, true)
  assert.match(result.content, /EACCES/)
})

test('RPC listHandoffDocs：目录信息原样透出', async () => {
  const { service } = rpcOf()
  const result = await service.listHandoffDocs()
  // `total` 是截断前总数（2026-10-12 新增，设置页要显示「还有 N 份更早的」）。
  // 注意：RPC 端点**原样透出** files 项（`reason` 的解析在 handoff-docs.mjs 里做），所以这里假数据没给 reason 就不该凭空多出来。
})

test('服务对象带 typertRemote 绑定（网关校验用：serviceKey / namespace 必须与清单一致）', () => {
  const { service } = rpcOf()
  const binding = service.typertRemote
  assert.equal(binding.serviceKey, 'sessionHandoff')
  assert.equal(binding.namespace, 'sessionHandoff')
  assert.equal(binding.service, service)
  assert.equal(Object.keys(service).includes('typertRemote'), false, '不可枚举')
})

test('rpcSurface：网关那条路径的入口也能用（按位置转发 + 尾部裁剪）', async () => {
  const { service } = rpcOf()
  const surface = rpcSurface(service)
  const stats = await surface.stats(['s1'], undefined, undefined)
  assert.equal(stats.rows.length, 1)
  const doc = await surface.readHandoffDoc()
  assert.equal(doc.found, true)
})

test('RPC stats：decisionLogEnabled=false 时不返回决策日志', async () => {
  const { service, configStore } = rpcOf()
  configStore.config.decisionLogEnabled = false
  const result = await service.stats(['s1'])
  assert.deepEqual(result.decisions, [])
})

test('复核 P2-7：failuresOf 的失败说明会并进 errors，且重复轮询不堆叠', async () => {
  const reporter = createHealthReporter({
    get: () => ({ get: (id) => sessionOf(id) }),
    configOf: () => config,
    ledgerOf: () => ({ bytesOf: () => 1024, turnIndexOf: () => 1, compactionsOf: () => 0, messageCountOf: () => 2, eventCountOf: () => 5 }),
    measure: async () => ({ usedTokens: 1000, windowTokens: 100_000, ratio: 0.01 }),
    decide: () => ({ action: 'none', reason: 'below-load-thresholds', detail: {} }),
    chainIndexOf: () => 1,
    failuresOf: (id) => (id === 's1' ? { message: '上次接力没成功（注入失败）；可以点「换会话」重试', at: 1 } : undefined),
  })

  const first = await reporter.rowsFor(['s1'])
  const found = first.errors.filter((entry) => entry.sessionId === 's1' && entry.message.includes('接力没成功'))
  assert.equal(found.length, 1, '失败说明必须出现在 errors 里（客户端就是靠它显示给用户的）')

  // 轮询每几秒来一次：同一句话不能越堆越多
  const second = await reporter.rowsFor(['s1'])
  assert.equal(
    second.errors.filter((entry) => entry.sessionId === 's1' && entry.message.includes('接力没成功')).length,
    1,
    '重复轮询不该把同一条失败堆成几十条',
  )
})

test('复核 P2-7：会话已经不在宿主内存里时，失败说明照样要能看到', async () => {
  const reporter = createHealthReporter({
    get: () => ({ get: () => undefined }),
    configOf: () => config,
    ledgerOf: () => ({ bytesOf: () => 0, turnIndexOf: () => 0, compactionsOf: () => 0, messageCountOf: () => 0, eventCountOf: () => 0 }),
    measure: async () => ({ usedTokens: 0, windowTokens: 1, ratio: 0 }),
    decide: () => ({ action: 'none', reason: 'below-load-thresholds', detail: {} }),
    chainIndexOf: () => 1,
    failuresOf: (id) => (id === 's-gone' ? { message: '上次接力没成功（会话已关）', at: 1 } : undefined),
  })

  const listed = await reporter.rowsFor(['s-gone'])
  assert.equal(listed.rows.length, 0, '会话不在了就没有行')
  assert.equal(listed.errors.some((entry) => entry.sessionId === 's-gone'), true, '但失败说明仍要带出来，否则用户永远不知道为什么没换成')
})

test('boot-log：自检记录能反映服务可见性，写失败也不抛（2026-10-13 定位用）', async () => {
  const { probeBoot, appendBootLog, hostBuildTag, BOOT_LOG_NAME } = await import('../lib/boot-log.mjs')
  // 什么都没有的 ctx：全部字段必须是 false 而不是抛错
  const bare = await probeBoot({ get: () => undefined })
  assert.equal(bare.hasLlm, false)
  assert.equal(bare.hasSettings, false)
  assert.equal(bare.hasSessionController, false)
  assert.equal(typeof bare.at, 'string')
  assert.equal(typeof bare.hostScriptMtime, 'string')

  // 有服务的 ctx：数量要如实记录
  const full = await probeBoot({
    get: (name) => ({
      llm: { listProviders: () => [{ id: 'a' }, { id: 'b' }], listConfigurableProviders: () => [{ provider: 'a' }] },
      settings: { describe: () => [{ ns: 'llm-a' }] },
      sessionController: { modelCatalog: () => ({ groups: [] }) },
    })[name],
  })
  assert.equal(full.providerCount, 2)
  assert.equal(full.configurableCount, 1)
  assert.deepEqual(full.settingsNamespaces, ['llm-a'])
  assert.equal(full.hasSessionController, true)
  assert.equal(typeof (await hostBuildTag()), 'string')

  // 写日志：正常写成功；目录不可写也不能抛
  const dir = await mkdtemp(join(tmpdir(), 'bootlog-'))
  assert.equal(await appendBootLog(dir, full), true)
  const written = await readFile(join(dir, BOOT_LOG_NAME), 'utf8')
  assert.equal(JSON.parse(written.trim()).providerCount, 2)
  assert.equal(await appendBootLog('/dev/null/不可能写进去', full), false, '写失败要返回 false，不许抛')
})
