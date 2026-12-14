// 运行期配置存储测试（设置页改完立刻生效 + 先校验后落盘 + 只接受界面可改的键）。

import test from 'node:test'
import assert from 'node:assert/strict'

import { EDITABLE_CONFIG_KEYS, HANDOFF_DEFAULTS, HANDOFF_LIMITS, pickEditable, resolveConfig } from '../lib/handoff-config.mjs'
import { createConfigPersist, createConfigStore } from '../lib/handoff-store.mjs'

test('config：新增的界面键都有默认值（默认 8MB / 弹窗确认 / 落盘开 / 决策日志开）', () => {
  const resolved = resolveConfig({})
  assert.equal(resolved.autoPromptLevel, 'confirm')
  // 8 MB 是 2026-10-10 用用户真实会话日志校准的结果（76 份：中位 0.92MB / P90 4.77MB / 最大 14.31MB）。
  // 原拍的 20 MB 已证伪——历史最重会话才 14.31 MB，那条线永远不会触发。
  assert.equal(resolved.sessionVolumeBytes, 8 * 1024 * 1024, '默认 8 MB（真实数据校准）')
  assert.equal(resolved.handoffDocPersist, true)
  assert.equal(resolved.handoffDocDir, '')
  assert.equal(resolved.decisionLogEnabled, true)
  assert.equal(resolved.confirmTimeoutMs, HANDOFF_DEFAULTS.confirmTimeoutMs)
  assert.equal(HANDOFF_DEFAULTS.autoPromptLevel, 'confirm')
})

test('config：界面键的非法值照样响亮抛错（不静默降级）', () => {
  assert.throws(() => resolveConfig({ autoPromptLevel: 'maybe' }), /autoPromptLevel must be one of/)
  assert.throws(() => resolveConfig({ confirmTimeoutMs: 10 }), /confirmTimeoutMs must be a number in/)
  assert.throws(() => resolveConfig({ handoffDocPersist: 'yes' }), /handoffDocPersist must be a boolean/)
  assert.throws(() => resolveConfig({ decisionLogEnabled: 1 }), /decisionLogEnabled must be a boolean/)
  assert.throws(() => resolveConfig({ handoffDocDir: 5 }), /handoffDocDir must be a string/)
})

test('pickEditable：界面不该改的键（timeoutMs…）一律丢弃并报出来；provider/model 现已放开', () => {
  // 2026-10-12：设置页新增「新会话模型」，provider/model 从"界面不该改"改为"可改"（见产品文档 §九）。
  const { patch, rejected } = pickEditable({ autoMode: 'replace', provider: 'deepseek-official', model: 'deepseek-v4.1-flash', timeoutMs: 1, nope: true })
  assert.deepEqual(Object.keys(patch).sort(), ['autoMode', 'model', 'provider'])
  assert.deepEqual(rejected, ['nope', 'timeoutMs'])
})

test('pickEditable：空串 / null 的压缩次数修正线 = 不启用；数字字符串也认', () => {
  assert.equal(pickEditable({ compactionCountTrigger: '' }).patch.compactionCountTrigger, null)
  assert.equal(pickEditable({ compactionCountTrigger: null }).patch.compactionCountTrigger, null)
  assert.equal(pickEditable({ compactionCountTrigger: '3' }).patch.compactionCountTrigger, 3)
  assert.equal(pickEditable({ sessionVolumeBytes: '20971520' }).patch.sessionVolumeBytes, 20 * 1024 * 1024)
  assert.throws(() => pickEditable({ sessionVolumeBytes: 'abc' }), /must be a number/)
  assert.throws(() => pickEditable(null), /must be a plain object/)
})

test('P2-22：数值键一律 Math.round（恒等三元已清理，行为不变）', () => {
  // 清理前是 `key === 'sessionVolumeBytes' ? Math.round(n) : Math.round(n)`，两边完全一样。
  assert.equal(pickEditable({ sessionVolumeBytes: 2097152.6 }).patch.sessionVolumeBytes, 2097153)
  assert.equal(pickEditable({ sessionVolumeBytes: 2097152.4 }).patch.sessionVolumeBytes, 2097152)
  assert.equal(pickEditable({ confirmTimeoutMs: 120000.4 }).patch.confirmTimeoutMs, 120000)
  assert.equal(pickEditable({ confirmTimeoutMs: '90000' }).patch.confirmTimeoutMs, 90000)
})

test('store：update 是"先校验、再落盘、最后生效"——校验失败时内存与磁盘都不动', async () => {
  const persisted = []
  const store = createConfigStore({
    initial: { autoMode: 'hybrid' },
    deps: { persist: async (raw) => { persisted.push(raw) } },
  })
  const before = store.config.autoMode

  const bad = await store.update({ sessionVolumeBytes: 1 })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /sessionVolumeBytes must be a number in/)
  assert.equal(store.config.autoMode, before)
  assert.equal(persisted.length, 0, '校验不过绝不落盘')

  const good = await store.update({ autoMode: 'replace' })
  assert.equal(good.ok, true)
  assert.equal(store.config.autoMode, 'replace')
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].autoMode, 'replace')
})

test('store：config 是**同一个对象**（就地更新），持有旧引用的一方永远读到最新值', async () => {
  const store = createConfigStore({ initial: {} })
  const held = store.config
  await store.update({ autoMode: 'native' })
  assert.equal(store.config, held, '对象身份不变')
  assert.equal(held.autoMode, 'native', '旧引用也读到新值')
})

test('store：落盘失败 → 不生效（宁可报错，也不做"内存生效、磁盘没存"的假成功）', async () => {
  const store = createConfigStore({ initial: {}, deps: { persist: async () => { throw new Error('disk full') } } })
  const result = await store.update({ autoMode: 'replace' })
  assert.equal(result.ok, false)
  assert.match(result.error, /persist failed: disk full/)
  assert.equal(store.config.autoMode, 'hybrid', '仍是默认值')
})

test('store：订阅者能收到变更；订阅者抛错不影响配置更新', async () => {
  const store = createConfigStore({ initial: {} })
  const seen = []
  store.subscribe((config) => { seen.push(config.autoMode) })
  store.subscribe(() => { throw new Error('订阅者自己炸了') })
  await store.update({ autoMode: 'replace' })
  await store.update({ autoMode: 'native' })
  assert.deepEqual(seen, ['replace', 'native'])
})

test('EDITABLE_CONFIG_KEYS 里不含任何"界面不该改"的键', () => {
  // 2026-10-12：provider/model 已放开（设置页要选新会话模型）。
  // ⚠️ `reasoningEffort` 必须**继续留在这里**：它是「摘要调用的思考强度」（默认 inherit），
  //    与设置页新增的「新会话推理强度」`childReasoningEffort` 是**两个不同的键**，
  //    同名会让 `lib/llm.mjs` 把空串当成真实取值发给模型。
  for (const forbidden of ['timeoutMs', 'maxTokens', 'maxInputChars', 'turns', 'reasoningEffort', 'replaceSafetyFactor', 'nativeCompactionRatio']) {
    assert.equal(EDITABLE_CONFIG_KEYS.includes(forbidden), false, `${forbidden} 不该出现在界面可改清单里`)
  }
  // 新会话那三个键反过来必须在可改清单里
  for (const editable of ['provider', 'model', 'childReasoningEffort', 'childPermissionPreset']) {
    assert.equal(EDITABLE_CONFIG_KEYS.includes(editable), true, `${editable} 应该能被设置页改`)
  }
})

test('HANDOFF_LIMITS：会话体积下限与设置页输入范围一致（1 MB ~ 512 MB）', () => {
  assert.equal(HANDOFF_LIMITS.MIN_SESSION_VOLUME_BYTES, 1024 * 1024)
  assert.equal(HANDOFF_LIMITS.MAX_SESSION_VOLUME_BYTES, 512 * 1024 * 1024)
})

test('P1-11：并发 update 不丢写（后一个基于前一个的结果，两个键都留下）', async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const persisted = []
  const store = createConfigStore({
    initial: { autoMode: 'hybrid' },
    // persist 里有 await，正是"并发时互相覆盖"的窗口
    deps: { persist: async (raw) => { await sleep(20); persisted.push({ ...raw }) } },
  })

  const [first, second] = await Promise.all([
    store.update({ autoMode: 'replace' }),
    store.update({ autoPromptLevel: 'auto' }),
  ])

  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(store.raw().autoMode, 'replace', 'autoMode 不能被后一次更新覆盖掉')
  assert.equal(store.raw().autoPromptLevel, 'auto')
  assert.deepEqual(persisted[persisted.length - 1], { autoMode: 'replace', autoPromptLevel: 'auto' })
})

test('「跟随原会话」要真的清空：provider/model 送空串 → 键被删掉，新会话回到跟随', async () => {
  const persisted = []
  const store = createConfigStore({ initial: {}, deps: { persist: async (next) => { persisted.push(next) } } })
  // 先固定一个模型
  await store.update({ provider: 'deepseek-official', model: 'deepseek-v4.1-flash' })
  assert.equal(store.config.provider, 'deepseek-official')
  assert.equal(store.config.model, 'deepseek-v4.1-flash')

  // 再改回「跟随原会话」：界面会送空串
  const back = await store.update({ provider: '', model: '' })
  assert.equal(back.ok, true)
  // 清空后 resolveConfig 给的是 undefined = "没有固定模型"（而不是留着旧值）
  assert.equal(store.config.provider, undefined, '清空必须真的生效，不能"本次不修改"')
  assert.equal(store.config.model, undefined)
  assert.equal(Object.hasOwn(persisted.at(-1), 'provider'), false, '落盘的那份里也不该再有 provider')

  // ⚠️ 只清一半（一个有值一个为空）→ 仍然由"必须成对"响亮报错，不静默凑一对
  const half = await store.update({ provider: 'deepseek-official', model: '' })
  assert.equal(half.ok, false)
  assert.match(String(half.error), /must be configured together/)
})

test('pickEditable：清空与"改成 null"是两回事（对 compactionCountTrigger 不误伤）', () => {
  // provider 空串 → cleared；compactionCountTrigger 的 null → 是合法值，不是删除
  const picked = pickEditable({ provider: '', model: '', compactionCountTrigger: null })
  assert.deepEqual(picked.cleared, ['model', 'provider'])
  assert.deepEqual(picked.patch, { compactionCountTrigger: null })
})

test('交接模板：保存非空模板后清空 → 配置键被删掉、兜底生效（不是留个空串）', async () => {
  const persisted = []
  const store = createConfigStore({ initial: {}, deps: { persist: async (next) => { persisted.push(next) } } })

  const saved = await store.update({ handoffTemplate: '我的交接模板' })
  assert.equal(saved.ok, true)
  assert.equal(store.config.handoffTemplate, '我的交接模板')
  assert.deepEqual(store.raw().handoffTemplate, '我的交接模板', '保存后要写进原始配置（会落盘）')

  const cleared = await store.update({ handoffTemplate: '   ' })
  assert.equal(cleared.ok, true)
  assert.equal(store.config.handoffTemplate, '', '纯空白按「没设置」处理')
  assert.equal(Object.hasOwn(persisted.at(-1), 'handoffTemplate'), false, '落盘的那份里不该留空串键')
})

test('真实落盘语义（configEditor.edit 整体写回）：清空模板必须把键从 profile 里删掉，重启不能复活', async () => {
  // 复刻宿主 `configEditor.edit(entry, change)` 的语义：next = change(current)，然后**整体写回**。
  // 2026-11-11 复核发现的 P1：旧实现 persist 里 `{...current, ...nextRaw}` 会把 current
  // 里残留的旧 handoffTemplate 又带回去，于是"清空"只在当次运行生效，重启复活。
  let profileConfig = { autoMode: 'hybrid', handoffTemplate: '旧的自定义模板' }
  const editor = {
    entries: () => [{ options: { name: 'dsh-session-handoff' }, config: profileConfig }],
    edit: async (_entry, change) => { profileConfig = change(profileConfig) },
  }
  const persist = createConfigPersist({
    ctx: { get: (name) => (name === 'configEditor' ? editor : undefined) },
    pluginName: 'dsh-session-handoff',
  })
  const store = createConfigStore({ initial: profileConfig, deps: { persist } })

  // 1) 保存自定义模板 → 落盘
  assert.equal((await store.update({ handoffTemplate: '我的模板' })).ok, true)
  assert.equal(profileConfig.handoffTemplate, '我的模板')

  // 2) 清空 → 运行期回 ''、profile 里**键必须消失**
  assert.equal((await store.update({ handoffTemplate: '   ' })).ok, true)
  assert.equal(store.config.handoffTemplate, '')
  assert.equal(Object.hasOwn(profileConfig, 'handoffTemplate'), false, '清空必须真的从 profile 删键（否则重启复活旧模板）')

  // 3) 模拟重启：用落盘后的 profile 重新建 store/解析 → 仍是空 = 内置模板兜底
  const reloaded = resolveConfig(profileConfig)
  assert.equal(reloaded.handoffTemplate, '')
})

test('真实落盘语义：provider/model 改回「跟随原会话」同样不能复活（同一处修复）', async () => {
  let profileConfig = { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' }
  const editor = {
    entries: () => [{ options: { name: 'dsh-session-handoff' }, config: profileConfig }],
    edit: async (_entry, change) => { profileConfig = change(profileConfig) },
  }
  const persist = createConfigPersist({
    ctx: { get: (name) => (name === 'configEditor' ? editor : undefined) },
    pluginName: 'dsh-session-handoff',
  })
  const store = createConfigStore({ initial: profileConfig, deps: { persist } })
  assert.equal((await store.update({ provider: '', model: '' })).ok, true)
  assert.equal(Object.hasOwn(profileConfig, 'provider'), false)
  assert.equal(Object.hasOwn(profileConfig, 'model'), false)
})
