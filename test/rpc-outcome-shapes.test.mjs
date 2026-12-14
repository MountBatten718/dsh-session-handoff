// RPC **出参**形状回归测试（2026-10-12 代码审查 P2-4 / P2-5）。
//
// 为什么要有这个文件：
//   以前 `strictCodec` 只有 `parse`，没有 `encode` ⇒ 宿主
//   `encodeRpcResult` 走 `codec.encode?.(value) ?? value`，直接原样放行
//   ⇒ 出参**零校验**。而当时的 `decisionSchema` 又与真实决策记录不一致
//   （漏了 `detail`），一旦出参开始校验，整条 `stats` 会被拒 ⇒ 健康度行与设置页同时空白。
//
// 这个文件从**真实构造函数**出发产出 DTO，再走一遍宿主真实的出参路径
// （`codec.encode?.(value) ?? value`），把"声明与实现不一致"当场抓出来。
//
// 纯 Node：node --test。

import test from 'node:test'
import assert from 'node:assert/strict'
import { TYPERT } from '../lib/typert.host.mjs'
import { createConfigStore } from '../lib/handoff-store.mjs'
import { normalizePermissionPresets } from '../lib/handoff-rpc.mjs'
import { createHealthReporter } from '../lib/handoff-report.mjs'
import { createRpcService, normalizeHandoffResult } from '../lib/handoff-rpc.mjs'
import { reduceDecision } from '../lib/handoff-health.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'

/**
 * 取某个端点的出参 **codec**（注意：`codec.create()` 返回的是 schema，不是 codec 本身）。
 * @param {string} method - 方法名。
 * @returns {object} codec。
 */
function codecOf(method) {
  const invocation = TYPERT.invocations.find((entry) => entry.method === method)
  assert.ok(invocation, `清单里没有 ${method}`)
  return invocation.result
}

/**
 * 走一遍**宿主真实的出参路径**：`codec.encode?.(value) ?? value`。
 * @param {string} method - 方法名。
 * @param {unknown} value - 返回值。
 * @returns {unknown} 编码后的值。
 */
function encodeLikeHost(method, value) {
  const codec = codecOf(method)
  return codec.encode === undefined ? value : codec.encode(value)
}

/** 造一个假 ctx（RPC 面只用到 sessions / userQuestions）。 */
function fakeCtx() {
  return {
    get(name) {
      if (name === 'sessions') return { get: (id) => ({ id, header: { title: 't' }, snapshotEvents: () => [] }) }
      return undefined
    },
  }
}

/** 造一整套 RPC 依赖（含真实 reporter，走真实 DTO 构造）。 */
function buildService() {
  const configStore = createConfigStore({ initial: {} })
  const controller = {
    decisions: {
      list: () => [reduceDecision({
        at: Date.UTC(2026, 9, 12, 3, 0, 0),
        action: 'handoff-manual',
        reason: 'manual',
        health: { context: { ratio: 0.42 }, volume: { bytes: 1024 } },
        chainIndex: 2,
        // 明细里带嵌套对象：旧 schema 用 record(scalar) 就会拒
        detail: { childSessionId: 'session-x', nested: { a: 1 }, list: [1, 'two', null] },
      })],
    },
    async status() {
      return { usedTokens: 1000, windowTokens: 2000, ratio: 0.5, chainIndex: 2, sessionBytes: 2048 }
    },
    async handoffNow() {
      return { ok: true, queued: false, childSessionId: 'session-child-1', reason: 'manual' }
    },
    cancelPending: () => true,
  }
  const reporter = createHealthReporter({
    get: fakeCtx().get,
    configOf: () => configStore.config,
    ledgerOf: () => ({
      bytesOf: () => 1024,
      compactionsOf: () => 0,
      turnIndexOf: () => 1,
      messageCountOf: () => 2,
      eventCountOf: () => 3,
    }),
    measure: async () => ({ usedTokens: 1000, windowTokens: 2000, ratio: 0.5 }),
    decide: async () => ({ action: 'none', reason: 'below-load-thresholds', detail: {} }),
    chainIndexOf: () => 2,
    handedOffOf: () => false,
  })
  const service = createRpcService({
    ctx: fakeCtx(),
    controller,
    configStore,
    reporter,
    deps: {
      // `reason` 是宿主解析出来的触发原因短标签，列表行要显示它（必填字段，不许漏）。
      listDocs: async () => ({ dir: '/tmp/docs', exists: true, files: [{ name: 'a.md', path: '/tmp/docs/a.md', bytes: 12, at: 1, reason: '手工接力' }] }),
      readDoc: async () => '# doc',
    },
  })
  return service
}

test('P2-4：出参 codec 必须真的带 encode（不然宿主 `?? value` 直接放行，防线是空的）', () => {
  const missing = TYPERT.invocations
    .filter((entry) => typeof entry.result?.encode !== 'function')
    .map((entry) => entry.method)
  assert.deepEqual(missing, [], `这些端点的出参 codec 缺 encode：${missing.join(', ')}`)
})

test('P2-5：真实决策记录（含 detail）能过 stats 出参校验', async () => {
  const service = buildService()
  const stats = await service.stats(['s1'])
  assert.equal(stats.decisions.length, 1)
  assert.deepEqual(Object.keys(stats.decisions[0]).includes('detail'), true)
  // 不抛就是过了
  encodeLikeHost('stats', stats)
})

test('P2-5：stats 的完整出参（含健康度行 / 配置 / 错误）过校验', async () => {
  const service = buildService()
  const stats = await service.stats(['s1'])
  assert.equal(stats.rows.length, 1, '健康度行必须真的产出（否则这条测试是空转）')
  assert.equal(typeof stats.rows[0].level, 'string')
  encodeLikeHost('stats', stats)
})

test('出参校验：updateConfig / handoffNow / cancelPending 三路形状都过', async () => {
  const service = buildService()
  encodeLikeHost('updateConfig', await service.updateConfig({ autoMode: 'replace' }))
  encodeLikeHost('handoffNow', await service.handoffNow('s1', 'client'))
  encodeLikeHost('cancelPending', await service.cancelPending('s1'))
  // 归一化函数的三条分支
  encodeLikeHost('handoffNow', normalizeHandoffResult({ ok: true, queued: true, reason: 'unsafe-point', sessionId: 's1' }, 's1'))
  encodeLikeHost('handoffNow', normalizeHandoffResult({ ok: false, error: 'boom' }, 's1'))
})

test('出参校验：文档读/列两条端点过', async () => {
  const service = buildService()
  encodeLikeHost('readHandoffDoc', await service.readHandoffDoc(undefined, true))
  encodeLikeHost('listHandoffDocs', await service.listHandoffDocs())
  encodeLikeHost('confirm', { action: 'cancel', reason: 'timeout' })
})

test('出参校验会真的拒绝坏形状（证明 encode 不是空壳）', () => {
  assert.throws(() => encodeLikeHost('handoffNow', { ok: 'yes', queued: false, childSessionId: null, reason: null, error: null }), /expected boolean/)
  assert.throws(() => encodeLikeHost('confirm', { action: 'cancel' }), /missing key "reason"/)
  assert.throws(() => encodeLikeHost('stats', { config: {}, rows: [], docDir: '/tmp', docDirSource: 'x', decisions: [], errors: [], extra: 1 }), /unexpected key "extra"/)
})

test('askRearmPercent：configWire 必须带出该字段（缺了就当场红，不留防线空档）', async () => {
  const service = buildService()
  const stats = await service.stats(['s1'])
  // `configWire()` 已列举它；这里断言它**真的带出来了**。
  // 故意不写成"缺席也放行"：那正是 P2-4/P2-5 的教训——出参防线一旦留空档，
  // 字段漏传就永远没人发现（当时 decisionSchema 漏了 detail 就是这么埋下的）。
  assert.equal(Object.hasOwn(stats.config, 'askRearmPercent'), true, 'configWire 必须带出该字段')
  assert.equal(Number.isInteger(stats.config.askRearmPercent), true)
  encodeLikeHost('stats', stats)

  // 必须是整数：小数当场被拒（证明字段不是摆设）
  assert.throws(
    () => encodeLikeHost('stats', { ...stats, config: { ...stats.config, askRearmPercent: 50.5 } }),
    /expected integer/,
  )
  // 缺席同样被拒 —— 这道防线没有"漏传也放过"的后门
  const withoutIt = { ...stats, config: { ...stats.config } }
  delete withoutIt.config.askRearmPercent
  assert.throws(() => encodeLikeHost('stats', withoutIt), /missing key/)
})

// ─────────────── 设置页的两个目录端点（2026-10-12 方案：模型目录 / 权限档位） ───────────────

/**
 * 造一个只带指定宿主服务的假 ctx（两个目录端点只吃 `ctx.get`）。
 * @param {Record<string, unknown>} services - 服务表。
 * @returns {object} 假 ctx。
 */
function catalogCtx(services) {
  return { get: (name) => services[name] }
}

/**
 * 造一个只够跑两个目录端点的 RPC 服务。
 * @param {Record<string, unknown>} services - 服务表。
 * @returns {object} RPC 服务。
 */
function buildCatalogService(services) {
  return createRpcService({
    ctx: catalogCtx(services),
    controller: {},
    configStore: { config: resolveConfig({ summaryMode: 'structured' }), update: async () => ({ ok: true, rejected: [] }) },
    reporter: {},
  })
}

const MODEL_CATALOG = {
  default: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
  routableProviders: ['opencode-go'],
  groups: [
    {
      id: 'opencode-go',
      name: 'OpenCode Go',
      models: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'V4.1 Flash',
          description: '快模型',
          reasoning: { efforts: [{ id: 'off', name: '关' }, { id: 'high', name: '高', description: 'x' }], defaultEffort: 'high' },
        },
        // 没有 reasoning 的模型：必须给空数组（不是 undefined、不是缺席）。
        { id: 'plain-model', name: 'Plain' },
      ],
    },
  ],
  failures: [{ id: 'broken', name: 'Broken', message: '无法路由' }],
}

test('listModelCatalog：宿主服务缺失 → 仍返回**裸空目录+诊断**（不是错误，更不是信封）', async () => {
  // v1.2（2026-10-13 真机）改了这里的行为：以前"拿不到 sessionController"就直接报错，
  // 但真机上插件 ctx **本来就拿不到**它 —— 报错等于这个功能永远不可用。
  // 现在改为退路（用 llm + settings 自己组），连 llm 都没有时也只是空目录 + 诊断。
  const service = buildCatalogService({})
  const result = await service.listModelCatalog()
  assert.deepEqual(result.groups, [])
  assert.match(result.diagnosis, /sessionController 无/)
  // ⚠️ PK-030：绝不能是 `{ok,value}` 信封 —— 网关自己会加，服务再加就是双层（真机下拉为空的根因）。
  assert.equal(Object.hasOwn(result, 'ok'), false, '必须返回裸值，不许包 {ok,value}')
  encodeLikeHost('listModelCatalog', result)
})

test('listModelCatalog：宿主调用抛错 → 直接抛（由网关翻成 {ok:false,error}，不再自己包信封）', async () => {
  const service = buildCatalogService({ sessionController: { modelCatalog: () => { throw new Error('boom') } } })
  await assert.rejects(service.listModelCatalog(), /读取模型目录失败：boom/)
})

test('listModelCatalog：正常时 efforts 被拍平成 [{id,name}]，没有 reasoning 的模型给空数组', async () => {
  const service = buildCatalogService({ sessionController: { modelCatalog: async () => MODEL_CATALOG } })
  const result = await service.listModelCatalog()
  const model = result.groups[0].models[0]
  assert.deepEqual(model.efforts, [{ id: 'off', name: '关' }, { id: 'high', name: '高' }], 'description 不进 wire')
  assert.equal(model.defaultEffort, 'high')
  assert.deepEqual(result.groups[0].models[1].efforts, [])
  assert.equal(Object.hasOwn(result.groups[0].models[1], 'defaultEffort'), false)
  assert.equal(result.default.reasoningEffort, 'high')
  assert.deepEqual(result.failures, [{ id: 'broken', name: 'Broken', message: '无法路由' }])
  encodeLikeHost('listModelCatalog', result)
})

test('listModelCatalog：出参 codec 是真的在把关（坏形状当场拒）', () => {
  assert.throws(
    () => encodeLikeHost('listModelCatalog', { default: { provider: 'p', model: 'm' }, groups: [{ id: 'g', name: 'G', models: [{ id: 'x', name: 'X' }] }], failures: [] }),
    /missing key "efforts"/,
  )
  assert.throws(
    () => encodeLikeHost('listModelCatalog', { default: { provider: 'p', model: 'm' }, groups: [], failures: [], extra: 1 }),
    /unexpected key "extra"/,
  )
  // 信封形态（旧 bug）现在**必须**被拒：`ok` 是多余键 ⇒ 无法再悄悄退回双层信封。
  assert.throws(
    () => encodeLikeHost('listModelCatalog', { ok: true, value: { default: { provider: 'p', model: 'm' }, groups: [], failures: [] } }),
    /unexpected key "ok"/,
  )
})

test('listPermissionPresets：服务缺失 → supported:false（未启用沙箱不是错误）', async () => {
  const service = buildCatalogService({})
  const result = await service.listPermissionPresets()
  assert.equal(result.supported, false)
  assert.deepEqual(result.presets, [])
  assert.match(result.reason, /未启用沙箱/)
  encodeLikeHost('listPermissionPresets', result)
})

test('listPermissionPresets：正常时取 id/name；catalog 抛错 → 抛出', async () => {
  const service = buildCatalogService({
    permissionPresets: {
      catalog: async () => [
        { id: 'read-only', name: '只读' },
        { id: 'workspace-write', name: '可写工作区' },
        { id: 'danger-full-access', name: '完全访问' },
      ],
    },
  })
  const result = await service.listPermissionPresets()
  assert.equal(result.supported, true)
  assert.deepEqual(result.presets, [
    { id: 'read-only', name: '只读' },
    { id: 'workspace-write', name: '可写工作区' },
    { id: 'danger-full-access', name: '完全访问' },
  ])
  assert.equal(Object.hasOwn(result, 'reason'), false, 'supported:true 时不该带 reason（可选字段缺席）')
  assert.equal(Object.hasOwn(result, 'ok'), false, '必须返回裸值，不许包 {ok,value}')
  encodeLikeHost('listPermissionPresets', result)

  const failing = buildCatalogService({ permissionPresets: { catalog: () => { throw new Error('沙箱挂了') } } })
  await assert.rejects(failing.listPermissionPresets(), /读取权限档位失败：沙箱挂了/)
  // 出参 codec 也在把关
  assert.throws(() => encodeLikeHost('listPermissionPresets', { supported: 'yes', presets: [] }), /expected boolean/)
})

test('configWire：新会话的模型 / 推理强度 / 权限档必须带出来（设置页要显示当前值）', async () => {
  const service = buildService()
  const stats = await service.stats(['s1'])
  assert.equal(stats.config.provider, '', '没配置时是空串，不是 undefined（网关会拒 undefined）')
  assert.equal(stats.config.model, '')
  assert.equal(stats.config.childReasoningEffort, '')
  assert.equal(stats.config.childPermissionPreset, '')
  encodeLikeHost('stats', stats)

  const configured = createRpcService({
    ctx: fakeCtx(),
    controller: { decisions: { list: () => [] } },
    configStore: { config: resolveConfig({ provider: 'p', model: 'm', childReasoningEffort: 'max', childPermissionPreset: 'read-only' }), update: async () => ({ ok: true, rejected: [] }) },
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
  })
  const configuredStats = await configured.stats([])
  assert.equal(configuredStats.config.provider, 'p')
  assert.equal(configuredStats.config.model, 'm')
  assert.equal(configuredStats.config.childReasoningEffort, 'max')
  assert.equal(configuredStats.config.childPermissionPreset, 'read-only')
  encodeLikeHost('stats', configuredStats)
})

test('listHandoffDocs：带回 total（截断前的总数），设置页才能显示「还有 N 份更早的」', async () => {
  const service = createRpcService({
    ctx: fakeCtx(),
    controller: { decisions: { list: () => [] }, status: async () => ({}), handoffNow: async () => ({}), cancelPending: () => false, failureOf: () => undefined },
    configStore: createConfigStore({ initial: {} }),
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
    deps: {
      // 宿主只列了 50 份，但目录里其实有 73 份 → total 必须是 73
      listDocs: async () => ({ dir: '/tmp/docs', exists: true, files: [{ name: 'a.md', path: '/a.md', bytes: 1, at: 1, reason: '' }], total: 73 }),
    },
  })
  const listed = await service.listHandoffDocs()
  assert.equal(listed.total, 73)
  encodeLikeHost('listHandoffDocs', listed)
})

test('listPermissionPresets：带回默认档位 current（字符串 id）—— 设置页的「跟随原会话（xxx）」靠它', async () => {
  const service = createRpcService({
    ctx: { get: (name) => (name === 'permissionPresets' ? {
      catalog: async () => ({
        options: [], defaultOptions: [],
        defaultPreset: 'workspace-write',
        presets: { 'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: 'workspace-write', description: 'x' } },
      }),
    } : undefined) },
    controller: { decisions: { list: () => [] }, status: async () => ({}), handoffNow: async () => ({}), cancelPending: () => false, failureOf: () => undefined },
    configStore: createConfigStore({ initial: {} }),
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
  })
  const result = await service.listPermissionPresets()
  assert.equal(result.current, 'workspace-write', '必须是字符串 id（中文名由客户端映射）')
  encodeLikeHost('listPermissionPresets', result)
})

test('权限预设归一化：必须按宿主**真实** catalog 形状（options）读，别读不存在的 presets', () => {
  // 2026-10-12 真机 bug：宿主 `permissionPresets.catalog()` 返回 `{options, defaultOptions, defaultPreset}`，
  // 早期实现读的是 `catalog.presets`（不存在）⇒ 设置页下拉里只剩「跟随原会话」。
  const real = {
    options: [
      { id: 'read-only', name: 'read-only', description: 'x' },
      { id: 'workspace-write', name: 'workspace-write', description: 'x' },
      { id: 'danger-full-access', name: 'danger-full-access', description: 'x' },
    ],
    defaultOptions: [{ id: 'workspace-write', name: 'workspace-write' }],
    defaultPreset: 'workspace-write',
  }
  const presets = normalizePermissionPresets(real)
  assert.deepEqual(presets.map((p) => p.id), ['read-only', 'workspace-write', 'danger-full-access'])

  // 旧形状（直接给数组 / 给 presets）也仍然认
  assert.deepEqual(normalizePermissionPresets([{ id: 'a', name: 'A' }]).map((p) => p.id), ['a'])
  assert.deepEqual(normalizePermissionPresets({ presets: [{ id: 'b', name: 'B' }] }).map((p) => p.id), ['b'])
})

/** 造一个「目录空、但设置里手填了模型」的假 ctx（复现 2026-10-13 真机）。 */
function fakeCtxWithCustomModels({ catalogGroups = [], customModels = [], efforts } = {}) {
  return {
    get: (name) => {
      if (name === 'sessionController') {
        return { modelCatalog: async () => ({ default: { provider: 'p1', model: 'm1' }, routableProviders: catalogGroups.map((g) => g.id), groups: catalogGroups, failures: [] }) }
      }
      if (name === 'settings') {
        return { describe: () => [{ ns: 'llm-p1', value: { provider1: { models: customModels } } }] }
      }
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'p1' }],
          listConfigurableProviders: () => [{ provider: 'p1', displayName: 'DeepSeek', settingsNs: 'llm-p1', settingsPath: ['provider1'] }],
          resolveModelInfo: async () => ({ reasoning: { efforts: efforts ?? [] } }),
        }
      }
      return undefined
    },
  }
}

function serviceWith(ctx) {
  return createRpcService({
    ctx,
    controller: { decisions: { list: () => [] }, status: async () => ({}), handoffNow: async () => ({}), cancelPending: () => false, failureOf: () => undefined },
    configStore: createConfigStore({ initial: {} }),
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
  })
}

test('listModelCatalog：适配器列不出模型时，补上「设置里手填的自定义模型目录」（真机根因）', async () => {
  // 复现：DSH 有 4 个供应商 / 6 个模型，但 modelCatalog() 的 groups 是空的
  //（适配器 listModels 只走"远端发现"，不带用户手填的目录）
  const service = serviceWith(fakeCtxWithCustomModels({
    catalogGroups: [],
    customModels: [
      { id: 'qwen3.8-flash', name: 'Qwen3.8 Flash' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
    ],
    efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
  }))
  const result = await service.listModelCatalog()
  const group = result.groups.find((g) => g.id === 'p1')
  assert.ok(group, '供应商分组应该被补出来')
  assert.deepEqual(group.models.map((m) => m.id), ['qwen3.8-flash', 'deepseek-v4.1-flash'])
  assert.equal(group.models[0].name, 'Qwen3.8 Flash')
  // 档位（推理强度）目录里没有，问适配器补齐
  assert.deepEqual(group.models[0].efforts, [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }])
  // 有模型了就不该再出"空目录诊断"
  assert.equal(result.diagnosis, undefined)
  encodeLikeHost('listModelCatalog', result)
})

test('listModelCatalog：目录里已有的模型不重复加；适配器问不到档位就给空数组（不编）', async () => {
  const service = serviceWith(fakeCtxWithCustomModels({
    catalogGroups: [{ id: 'p1', name: 'DeepSeek', models: [{ id: 'm1', name: 'M1', efforts: [] }] }],
    customModels: [{ id: 'm1', name: 'M1 别名' }, { id: 'm2', name: 'M2' }],
    efforts: undefined,
  }))
  const result = await service.listModelCatalog()
  const group = result.groups.find((g) => g.id === 'p1')
  assert.deepEqual(group.models.map((m) => m.id), ['m1', 'm2'], '已有的 m1 不能重复出现，m2 要补上')
  assert.equal(group.models[0].name, 'M1', '已有条目的名字不被覆盖')
  assert.deepEqual(group.models[1].efforts, [], '问不到档位就是空数组，不编')
})

test('listModelCatalog：真的一个模型都没有时，才附上带数字的诊断', async () => {
  const service = serviceWith(fakeCtxWithCustomModels({ catalogGroups: [], customModels: [] }))
  const result = await service.listModelCatalog()
  assert.equal(result.groups.length, 0)
  assert.match(result.diagnosis, /本机供应商 1 个/)
  encodeLikeHost('listModelCatalog', result)
})

test('listModelCatalog：拿不到 sessionController 时，用 llm + settings 自己组目录（v1.2 真机修复）', async () => {
  const service = serviceWith({
    get: (name) => {
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'p1', name: 'DeepSeek' }, { id: 'p2', name: '小米' }],
          listConfigurableProviders: () => [{ provider: 'p1', displayName: 'DeepSeek', settingsNs: 'llm-p1', settingsPath: ['provider1'] }],
          listModels: async (id) => (id === 'p1' ? [] : [{ id: 'm2', name: 'M2' }]),
          resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }),
        }
      }
      if (name === 'settings') {
        return { describe: () => [{ ns: 'llm-p1', value: { provider1: { models: [{ id: 'qwen3.8-flash', name: 'Qwen3.8 Flash' }] } } }] }
      }
      return undefined // ← 关键：没有 sessionController（真机就是这样）
    },
  })
  const result = await service.listModelCatalog()
  assert.deepEqual(result.groups.find((g) => g.id === 'p1').models.map((m) => m.id), ['qwen3.8-flash'], '适配器列不出 → 用设置里的自定义目录补')
  assert.deepEqual(result.groups.find((g) => g.id === 'p2').models.map((m) => m.id), ['m2'], '适配器给得出的直接用')
  assert.equal(result.diagnosis, undefined, '有模型就不出诊断')
  encodeLikeHost('listModelCatalog', result)
})

test('listModelCatalog：连 llm 都没有时，返回成功+空目录+诊断（不抛穿）', async () => {
  const service = serviceWith({ get: () => undefined })
  const result = await service.listModelCatalog()
  assert.equal(result.groups.length, 0)
  assert.match(result.diagnosis, /sessionController 无/)
  encodeLikeHost('listModelCatalog', result)
})

test('configWire：R1/R2 两个新键必须带出来（设置页要显示当前值）', async () => {
  const stats = await buildService().stats(['s1'])
  assert.equal(stats.config.childPlanFirst, true)
  assert.equal(stats.config.subagentDrainTimeoutMin, 10)
  encodeLikeHost('stats', stats)

  const configured = createRpcService({
    ctx: fakeCtx(),
    controller: { decisions: { list: () => [] } },
    configStore: { config: resolveConfig({ childPlanFirst: false, subagentDrainTimeoutMin: 30 }), update: async () => ({ ok: true, rejected: [] }) },
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
  })
  const configuredStats = await configured.stats([])
  assert.equal(configuredStats.config.childPlanFirst, false)
  assert.equal(configuredStats.config.subagentDrainTimeoutMin, 30)
  encodeLikeHost('stats', configuredStats)
})

test('stats.drain（ARB-13）：没有收尾时是显式 null；进行中时是四字段对象且过 codec', async () => {
  const idle = await buildService().stats(['s1'])
  assert.equal(idle.drain, null)
  encodeLikeHost('stats', idle)

  const draining = createRpcService({
    ctx: fakeCtx(),
    controller: {
      decisions: { list: () => [] },
      drain: () => ({ phase: 'waiting', waitedSec: 3, timeoutMin: 10, interruptedCount: 0 }),
    },
    configStore: { config: resolveConfig({}), update: async () => ({ ok: true, rejected: [] }) },
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
  })
  const busy = await draining.stats([])
  assert.deepEqual(busy.drain, { phase: 'waiting', waitedSec: 3, timeoutMin: 10, interruptedCount: 0 })
  encodeLikeHost('stats', busy)
  // 坏形状必须被 codec 拒（不留防线空档）。
  assert.throws(() => encodeLikeHost('stats', { ...busy, drain: { phase: 'waiting' } }), /missing key/)
  assert.throws(() => encodeLikeHost('stats', { ...busy, drain: { ...busy.drain, extra: 1 } }), /unexpected key/)
})
