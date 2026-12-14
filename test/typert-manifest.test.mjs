// Typert 清单测试：用**宿主真实的 loader 校验器**验证清单合法，
// 并锁住"清单 method ↔ 服务方法 ↔ 客户端贡献"三方一致（防止悄悄改名导致端点 404）。
//
// ⚠️ 本测试**只读** DSH 安装包里的校验器代码（不加载 DSH 运行时、不启服务、不碰任何 profile），
//    符合`项目踩坑日志.md`顶部的环境安全硬约束。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import { TYPERT } from '../lib/typert.host.mjs'
import { createRpcService } from '../lib/handoff-rpc.mjs'
import { createDecisionLog } from '../lib/handoff-controller.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'
import { resolveDshKernelScope, withAutoDeps } from '../scripts/dsh-kernel.mjs'

// ⚠️ 不再硬编码应用路径。
// 2026-10-10：原来写死 `/Applications/DSH Desktop.app/...`，新版 DSH 换成
// `/Applications/DeepSeek Harness.app` 且内核进了 app.asar，于是本文件里
// "过宿主真实校验器"和"客户端贡献"两条**静默 skip 了整整一轮**（假绿）。
// 现在统一走 `scripts/dsh-kernel.mjs`：找不到就**响亮报错**，不静默跳过。
const KERNEL = resolveDshKernelScope()

test('清单：package 名与包的 name 一致（loader 会逐字比对）', async () => {
  const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(TYPERT.package, pkg.name)
  assert.equal(TYPERT.face, 'host')
  assert.equal(Array.isArray(TYPERT.schemas), true)
  assert.equal(pkg.exports['./typert'], './lib/typert.host.mjs', '包必须导出 ./typert（typert-loader 只认这个键）')
})

test('清单：通过宿主 dsh-typert-loader 的真实校验器', async () => {
  // 内核在 asar 里时，先把需要的包解到临时目录再 import（见 scripts/dsh-kernel.mjs）。
  const loader = await withAutoDeps(KERNEL, async () =>
    import(pathToFileURL(`${KERNEL.scopeDir}/dsh-typert-loader/lib/index.js`).href),
  )
  const validated = loader.validateTypertManifest('dsh-session-handoff', TYPERT)
  assert.equal(validated.invocations.length, 10, '0.2.0-rc.2 的真实校验器必须接受全部 10 个方法')
})

test('清单：每个 invocation 的 id / namespace / service 都对，且方法名与 RPC 服务对得上', () => {
  const service = createRpcService({
    ctx: { get: () => undefined },
    controller: { decisions: createDecisionLog(), status: async () => undefined, handoffNow: async () => ({}), cancelPending: () => false },
    configStore: { config: resolveConfig({ summaryMode: 'structured' }), update: async () => ({ ok: true, rejected: [] }) },
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
  })
  const names = new Set(TYPERT.invocations.map((entry) => entry.method))
  assert.deepEqual([...names].sort(), [
    'cancelPending', 'confirm', 'handoffNow', 'listHandoffDocs', 'listModelCatalog', 'listPermissionPresets',
    'listSkills', 'readHandoffDoc', 'stats', 'updateConfig',
  ])
  for (const entry of TYPERT.invocations) {
    assert.equal(entry.service, 'sessionHandoff')
    assert.equal(entry.namespace, 'sessionHandoff')
    assert.equal(entry.id, `dsh-session-handoff#sessionHandoff/${entry.method}`)
    assert.equal(entry.invocation.kind, 'direct', '全部走 direct（不需要 Context 作用域）')
    // 服务实例上必须真的有这个方法（名字对不上就会 gateway/method-unavailable）
    assert.equal(typeof service[entry.method], 'function', `服务缺少方法 ${entry.method}`)
  }
})

test('清单：绑定三件套一致（typertRemote.serviceKey/namespace 与清单逐字相同）', () => {
  const service = createRpcService({
    ctx: { get: () => undefined },
    controller: { decisions: createDecisionLog(), status: async () => undefined },
    configStore: { config: resolveConfig({ summaryMode: 'structured' }), update: async () => ({ ok: true, rejected: [] }) },
    reporter: {},
  })
  const binding = service.typertRemote
  const namespace = new Set(TYPERT.invocations.map((entry) => entry.namespace))
  assert.deepEqual([...namespace], [binding.namespace])
  assert.deepEqual([...new Set(TYPERT.invocations.map((entry) => entry.service))], [binding.serviceKey])
})

test('清单：每个 codec 都是 strict 且 create() 返回可 parse 的对象（loader 与网关都要求）', () => {
  for (const entry of TYPERT.invocations) {
    for (const parameter of entry.parameters) {
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create, 'function')
      assert.equal(typeof parameter.codec.typeSymbol, 'string')
      assert.equal(typeof parameter.codec.create().parse, 'function')
    }
    assert.equal(entry.result.mode, 'strict')
    assert.equal(typeof entry.result.create().parse, 'function')
  }
})

test('清单：入参 codec 会真的拒绝错类型（不是空壳）', () => {
  const stats = TYPERT.invocations.find((entry) => entry.method === 'stats')
  const sessionIds = stats.parameters.find((parameter) => parameter.wire === 'sessionIds')
  assert.deepEqual(sessionIds.codec.create().parse(['a', 'b']), ['a', 'b'])
  assert.throws(() => sessionIds.codec.create().parse('a'), /expected array/)
  assert.throws(() => sessionIds.codec.create().parse([1]), /expected string/)
  assert.equal(sessionIds.codec.create().parse(undefined), undefined, '可选参数缺席必须放过')

  const update = TYPERT.invocations.find((entry) => entry.method === 'updateConfig')
  const patch = update.parameters[0]
  assert.deepEqual(patch.codec.create().parse({ a: 1, b: 'x', c: true, d: null }), { a: 1, b: 'x', c: true, d: null })
  assert.throws(() => patch.codec.create().parse({ a: { nested: 1 } }), /expected scalar/)
})

test('清单：返回 codec 会拒绝"该 null 不 null"的坏形状（挡住 undefined 键事故）', () => {
  const stats = TYPERT.invocations.find((entry) => entry.method === 'stats').result.create()
  const good = {
    config: {
      enabled: true, autoMode: 'hybrid', autoPromptLevel: 'confirm', summaryMode: 'llm', sessionVolumeBytes: 1,
      compactionCountTrigger: null, confirmTimeoutMs: 1, askRearmPercent: 50, handoffDocPersist: true,
      decisionLogEnabled: true,
      // 新会话的模型 / 推理强度 / 权限档（configWire 总是带出来；空串 = 跟随原会话）。
      provider: '', model: '', childReasoningEffort: '', childPermissionPreset: '',
      // 2026-10-14 v1.2：R1 开关 / R2 分钟数（configWire 总是带出来）。
      childPlanFirst: true, subagentDrainTimeoutMin: 10,
      // 2026-11-11：交接模板（空串 = 没设置，用内置模板兜底；configWire 总是带出来）。
      handoffTemplate: '',
    },
    rows: [],
    docDir: '/tmp',
    docDirSource: 'dsh-home',
    decisions: [],
    errors: [],
    // R2（ARB-13）：没有进行中的收尾 = 显式 null。
    drain: null,
  }
  assert.deepEqual(stats.parse(good), good)
  assert.throws(() => stats.parse({ ...good, rows: [{ v: 1 }] }), /missing key/)
  assert.throws(() => stats.parse({ ...good, extraKey: 1 }), /unexpected key/)
  // drain 是必填键：缺席 / 坏形状都要红（不能留防线空档）。
  const withoutDrain = { ...good }
  delete withoutDrain.drain
  assert.throws(() => stats.parse(withoutDrain), /missing key "drain"/)
  assert.throws(() => stats.parse({ ...good, drain: { phase: 'waiting' } }), /missing key/)
  assert.throws(() => stats.parse({ ...good, drain: { phase: 'waiting', waitedSec: 1, timeoutMin: 10, interruptedCount: 0, extra: 1 } }), /unexpected key/)
})

test('客户端贡献：descriptors 与宿主清单**逐字对应**且字段齐全（缺字段会让 remote.<ns> 挂不上）', async () => {
  // 2026-10-10 实机事故：描述符原来只写了 `{ method, parameters }`。
  // 新版客户端网关 `dsh-api-gateway/lib/client.js` 的 `mountContribution` 会
  // **按 `descriptor.namespace` 分组**再 `installNamespace(namespace, descriptors)`，
  // `namespace` 缺失 ⇒ 建不出 `remote.sessionHandoff`，设置页只看到
  // 「宿主半边的 remote.sessionHandoff 没挂上」。正确形状见 `dsh-cost-meter/lib/client.js`。
  assert.ok(existsSync(KERNEL.scopeDir), 'DSH 内核作用域目录必须存在')
  const source = await readFile(new URL('../src/client/index.ts', import.meta.url), 'utf8')
  const block = source.slice(source.indexOf('const CONTRIBUTION = {'))

  // ① 方法必须与宿主清单一一对应
  const methods = [...block.matchAll(/descriptor\('([A-Za-z]+)'\)/g)].map((match) => match[1])
  const hostMethods = TYPERT.invocations.map((entry) => entry.method)
  // 客户端不能声明宿主没有的方法（多一个 mount 会失败）。
  const orphans = methods.filter((method) => !hostMethods.includes(method))
  assert.deepEqual(orphans, [], `客户端声明了宿主清单里没有的方法：${orphans.join(', ')}`)

  // 宿主端点一个都不许少（少一个就是 unresolved endpoint）。
  // ⚠️ 2026-10-12：`listModelCatalog` / `listPermissionPresets` 落地期间这里**短暂放宽过**，
  //    客户端接线完成后已恢复严格 —— 允许缺席等于给"两边不一致"开后门（假绿）。
  const missingOnClient = hostMethods.filter((method) => !methods.includes(method))
  assert.deepEqual(missingOnClient, [], `客户端漏接了宿主端点：${missingOnClient.join(', ')}`)

  // ② 描述符骨架必备字段（id / service / namespace / invocation）且取值与宿主清单逐字一致
  const builder = source.slice(source.indexOf('function descriptor('), source.indexOf('const CONTRIBUTION = {'))
  for (const field of ['id:', 'service:', 'namespace:', 'invocation:']) {
    assert.match(builder, new RegExp(field), `描述符骨架缺少必备字段 ${field}`)
  }
  const ns = /namespace: '([^']+)'/.exec(builder)
  const svc = /service: '([^']+)'/.exec(builder)
  assert.equal(ns?.[1], TYPERT.invocations[0].namespace, 'namespace 必须与宿主清单逐字一致')
  assert.equal(svc?.[1], TYPERT.invocations[0].service, 'service 必须与宿主清单逐字一致')
  assert.equal(builder.includes('dsh-session-handoff#sessionHandoff/'), true, 'id 必须是 <package>#<namespace>/<method> 形态')

  // ③ 每个描述符都要有 result codec（cost-meter 每条都有）
  assert.equal((block.match(/result: codec\(/g) ?? []).length, methods.length, '每个描述符都必须带 result codec')

  // ④ client codec 必须是 strict，且 param 必须带 name/wire/source
  const codecBody = source.slice(source.indexOf('function codec('), source.indexOf('function param('))
  assert.match(codecBody, /mode: 'strict'/, '客户端 codec 必须是 strict')
  const paramBody = source.slice(source.indexOf('function param('), source.indexOf('function descriptor('))
  assert.match(paramBody, /name,\s*wire: name,\s*source: 'json'/, 'param 必须带 name / wire / source')
})

test('清单 model.services 的 members 覆盖全部 invocation（loader 要求文档齐全）', () => {
  const members = TYPERT.model.services[0].members.map((member) => member.name).sort()
  const methods = TYPERT.invocations.map((entry) => entry.method).sort()
  assert.deepEqual(members, methods)
  for (const member of TYPERT.model.services[0].members) {
    assert.equal(typeof member.signature, 'string')
    assert.equal(member.kind, 'method')
  }
})

test('清单：能真的注册进宿主注册表，且 10 个端点全部可查（端到端，不只结构）', async () => {
  // 这是本文件里**最接近真机**的一条：不只看清单结构合法，而是拿 DSH 0.2.0-rc.2
  // **真实的 TypertRegistry** 建一个 Context，把清单真注册进去，再逐个端点查回来。
  // 上次搞出"界面全空"的就是这一环（PK-010），所以必须锁死。
  // 全程只读安装包 + 纯内存，不加载 DSH 运行时、不启服务、不碰任何 profile。
  const result = await withAutoDeps(KERNEL, async () => {
    const cordis = await import(pathToFileURL(`${KERNEL.scopeDir}/cordis/lib/index.js`).href)
    const Context = cordis.Context ?? cordis.default
    const registryModule = await import(
      pathToFileURL(`${KERNEL.scopeDir}/dsh-typert-registry/lib/index.js`).href
    )
    const { TypertRegistry } = registryModule
    const { TYPERT } = await import('../lib/typert.host.mjs')

    const ctx = new Context()
    const registry = new TypertRegistry(ctx)
    ctx.set('typert', registry)
    registry.register(TYPERT)

    const methods = ['stats', 'updateConfig', 'handoffNow', 'cancelPending', 'confirm', 'listHandoffDocs', 'readHandoffDoc', 'listModelCatalog', 'listPermissionPresets', 'listSkills']
    return methods.map((method) => {
      const endpoint = `sessionHandoff/${method}`
      return { endpoint, found: registry.local.get(endpoint) !== undefined }
    })
  })

  const missing = result.filter((row) => !row.found).map((row) => row.endpoint)
  assert.deepEqual(missing, [], `这些端点注册后查不到，客户端会 404：${missing.join(', ')}`)
  assert.equal(result.length, 10)
})
