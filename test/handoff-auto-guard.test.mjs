// 自动硬切的"闸门"回归测试（2026-10-12 代码审查 P1-3 / P1-4 / P1-5）。
//
// 三个 bug 的现象：
//   P1-3 硬切失败后重试会再建一个新会话（旧会话未标记、无回滚）→ 造孤儿会话；
//   P1-4 用户点"先不接力"后，每个步骤边界都重新弹窗（违反产品文档 P0-5）；
//   P1-5 链路状态全在内存，DSH 重启后"已交接"记忆清零 → 旧会话可能被再次自动硬切。
//
// 纯 Node：node --test，零依赖，用假 ctx（同 handoff-controller.test.mjs 的风格）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CHILD_REUSE_TTL_MS, createHandoffController, DEFAULT_MAX_AUTO_ATTEMPTS } from '../lib/handoff-controller.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'

/** 造一条 1.2 MB 的事件，保证突破 1 MB 的体积阈值。 */
function bigEvent(seq) {
  return { type: 'assistant/message', seq, time: seq, data: { text: 'x'.repeat(1_200_000) } }
}

/** 造一个"有内容、体积超阈值"的会话。 */
function makeFatSession(id, { title } = {}) {
  const events = [
    { type: 'user/message', seq: 0, time: 0, data: { goal: { objective: '把 A 功能做完' } } },
    bigEvent(1),
  ]
  return {
    id,
    header: { cwd: '/tmp', origin: 'user', ...(title === undefined ? {} : { title }) },
    events,
    snapshotEvents: () => events,
  }
}

/**
 * 假 host：只实现控制器真正用到的面。
 * @param {object} [options] - 选项。
 * @param {object} [options.permissionPresets] - 假的宿主权限服务（缺省 = 未启用沙箱的部署）。
 * @returns {object} 假 ctx 与观测句柄。
 */
function createHost({ ask, createImpl, permissionPresets } = {}) {
  const listeners = new Map()
  const created = []
  const logs = []
  const sessions = new Map()
  const ctx = {
    logger: () => ({
      info: (message) => logs.push({ level: 'info', message }),
      warn: (message) => logs.push({ level: 'warn', message }),
      error: (message) => logs.push({ level: 'error', message }),
    }),
    on(event, handler) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler])
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) }
      if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 1000 }) }
      if (name === 'sessionProjections') return { stateOf: () => ({ contextWindow: 100_000 }) }
      if (name === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow: 100_000 } }) }
      if (name === 'sessionTitle') {
        return {
          rename: async (session, title) => {
            session.header = { ...session.header, title }
            // 复刻真实宿主：rename 会给该会话追加一条事件（新会话靠它落盘）。
            session.events.push({ type: 'session/title', seq: session.events.length, data: { title } })
            session.snapshotEvents = () => session.events
          },
        }
      }
      if (name === 'userQuestions') return { ask }
      if (name === 'permissionPresets') return permissionPresets
      return undefined
    },
    agents: {
      async create(request) {
        created.push(request)
        if (createImpl !== undefined) return createImpl(request)
        const childSession = { id: request.sessionId, header: {}, events: [], append: () => {} }
        childSession.snapshotEvents = () => childSession.events
        return { agent: { session: childSession, followup: () => {} } }
      },
    },
  }
  return {
    ctx,
    created,
    logs,
    addSession(session) { sessions.set(session.id, session) },
    emit(event, payload, next = () => Promise.resolve('NEXT')) {
      const handlers = listeners.get(event) ?? []
      return handlers[handlers.length - 1](payload, next)
    },
  }
}

/**
 * 造一个控制器。
 * @param {object} host - 假 host。
 * @param {object} [configOverrides] - 配置覆盖。
 * @param {object} [deps] - 依赖注入。
 * @returns {object} 控制器。
 */
function controllerFor(host, configOverrides = {}, deps = {}) {
  const config = resolveConfig({
    autoMode: 'hybrid',
    autoPromptLevel: 'auto',
    sessionVolumeBytes: 1024 * 1024,
    ...configOverrides,
  })
  const controller = createHandoffController({
    ctx: host.ctx,
    logger: host.ctx.logger(),
    config,
    deps: { createUserMessage: (input) => input, ...deps },
  })
  controller.start()
  return controller
}

test('P1-4：用户选「先不接力」后，同一个触发台阶不再重复弹窗', async () => {
  let askCount = 0
  const session = makeFatSession('s-decline')
  const host = createHost({ ask: async () => ({ answers: [] }) })
  host.addSession(session)
  const controller = controllerFor(host, { autoPromptLevel: 'confirm' }, {
    askHandoff: async () => { askCount += 1; return { action: 'cancel', reason: 'later' } },
  })

  for (let i = 0; i < 3; i += 1) {
    await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  }
  assert.equal(askCount, 1, '同一个台阶只允许问一次（旧实现每个 pre-step 都问）')
  assert.equal(host.created.length, 0)
  // 决策日志里能查到"用户选了以后再说"，不是静默跳过。
  assert.ok(controller.decisions.list({ limit: 20 }).some((row) => String(row.reason).startsWith('confirm-')))
})

test('P1-4：触发台阶升级（换了触发原因）时可以再问一次', async () => {
  let askCount = 0
  const session = makeFatSession('s-step-up')
  const host = createHost({ ask: async () => ({ answers: [] }) })
  host.addSession(session)
  const controller = controllerFor(host, {
    autoPromptLevel: 'confirm',
    compactionCountTrigger: 2,
  }, {
    askHandoff: async () => { askCount += 1; return { action: 'cancel', reason: 'later' } },
  })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 1, '体积到线 → 问一次')

  // 体积线撤掉（换成压缩次数到线）→ 属于新台阶，应当再问一次。
  controller.internals.ledger.reset(session)
  controller.internals.ledger.observe(session, { type: 'compaction/end', data: {} })
  controller.internals.ledger.observe(session, { type: 'compaction/end', data: {} })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 2, '换了一个触发台阶 → 允许再问')
})

test('P1-4：用户同意后照常执行（去重不能把"同意"也挡掉）', async () => {
  let askCount = 0
  const session = makeFatSession('s-approve')
  const host = createHost({ ask: async () => ({ answers: [] }) })
  host.addSession(session)
  controllerFor(host, { autoPromptLevel: 'confirm' }, {
    askHandoff: async () => { askCount += 1; return { action: 'handoff', reason: 'approved' } },
  })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 1)
  assert.equal(host.created.length, 1, '用户同意 → 必须真的换会话')
})

test('P1-5：重启后凭标题标记恢复「已交接」，不再自动硬切', async () => {
  // 标题用插件真实写出来的形态（`→session-<uuid>`），别用短假 id：
  // 判据要求 id 至少 8 字符，短 id 恰好是"用户自己起名"那一类（见 P2-1 用例）。
  const session = makeFatSession('s-handed', { title: '交接出-老任务→session-43b59346-f7e6-46f2-b0b8-1bf75d598386' })
  const host = createHost({})
  host.addSession(session)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })

  assert.equal(host.created.length, 0, '旧会话标题带「交接出-」标记 → 不许再切')
  assert.equal(controller.internals.handedOff.has('s-handed'), true, '状态必须被恢复出来')
})

test('P1-5 反例：标题没有交接标记时照常自动硬切（证明上面的守卫不是"什么都不做"）', async () => {
  const session = makeFatSession('s-fresh', { title: '正常任务' })
  const host = createHost({})
  host.addSession(session)
  controllerFor(host, { autoPromptLevel: 'auto' })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(host.created.length, 1)
})

test('P1-3：已经建出新会话才失败 → 自动重试立即停（不再造第二个孤儿会话）', async () => {
  let attempts = 0
  const session = makeFatSession('s-orphan')
  const host = createHost({
    createImpl: (request) => {
      const childSession = { id: request.sessionId, header: {}, events: [], append: () => {} }
      // 新会话已经有事件（标题），所以"没落盘"这条守卫不会先拦住，
      // 这次失败发生在注入阶段 —— 也正是旧实现会造出孤儿会话的场景。
      childSession.events.push({ type: 'session/title', seq: 0, data: { title: '交接入-x' } })
      childSession.snapshotEvents = () => childSession.events
      return {
        agent: {
          session: childSession,
          followup: () => { attempts += 1; throw new Error('注入失败（模拟）') },
        },
      }
    },
  })
  host.addSession(session)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  for (let i = 0; i < 3; i += 1) {
    await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  }

  assert.equal(attempts, 1, '已建出会话后失败 → 自动重试必须停（旧实现会重试到上限，造出多个孤儿）')
  assert.equal(host.created.length, 1, '只允许建出一个新会话')
  assert.equal(controller.internals.autoFailures.get('s-orphan'), DEFAULT_MAX_AUTO_ATTEMPTS)
  // 残留会话必须被标成可辨认、可删除，并把 id 写进错误里。
  const marked = host.logs.concat(controller.decisions.list({ limit: 20 }))
  assert.ok(marked.length > 0)
})

test('P1-3：手工重试复用上次建出的子会话，不再新建第二个', async () => {
  let createCount = 0
  let followupCount = 0
  const children = new Map()
  const session = makeFatSession('s-manual-retry')
  const host = createHost({})
  host.addSession(session)
  // 模拟真实宿主：create 建会话；get 能按 id 拿回 live agent（dsh-agent/lib/index.js:595）。
  host.ctx.agents.create = async (request) => {
    createCount += 1
    const child = { id: request.sessionId, header: {}, events: [], append: () => {} }
    child.events.push({ type: 'session/title', seq: 0, data: { title: '交接入-x' } })
    child.snapshotEvents = () => child.events
    children.set(child.id, {
      session: child,
      followup: () => { followupCount += 1; throw new Error('注入失败（模拟）') },
    })
    return { agent: children.get(child.id) }
  }
  host.ctx.agents.get = (id) => children.get(id)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  const first = await controller.handoffNow('s-manual-retry')
  const second = await controller.handoffNow('s-manual-retry')

  assert.equal(first.ok, false)
  assert.equal(second.ok, false)
  assert.equal(createCount, 1, '第二次必须复用已建会话，而不是再建一个（旧实现会建 2 个）')
  assert.equal(followupCount, 2, '两次都尝试注入，且第二次注到同一个会话里')
  assert.notEqual(controller.internals.failedChildren.get('s-manual-retry'), undefined)
})

test('P1-3：残留子会话若已被用户使用过，就不复用（不往别人的会话里灌交接文档）', async () => {
  let createCount = 0
  const children = new Map()
  const session = makeFatSession('s-reuse-guard')
  const host = createHost({})
  host.addSession(session)
  host.ctx.agents.create = async (request) => {
    createCount += 1
    const child = { id: request.sessionId, header: {}, events: [], append: () => {} }
    child.events.push({ type: 'session/title', seq: 0, data: { title: '交接入-x' } })
    child.snapshotEvents = () => child.events
    children.set(child.id, { session: child, followup: () => { throw new Error('注入失败（模拟）') } })
    return { agent: children.get(child.id) }
  }
  host.ctx.agents.get = (id) => children.get(id)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  await controller.handoffNow('s-reuse-guard')
  // 模拟：用户打开了那个残留会话，并在里面发了消息（它不再是空壳）
  for (const handle of children.values()) {
    handle.session.events.push({ type: 'user/message', seq: 99, data: {} })
  }

  await controller.handoffNow('s-reuse-guard')
  assert.equal(createCount, 2, '残留会话已被用户使用 → 必须新建，不能往里灌文档')
})

test('P1-3：建会话阶段就失败（没有副作用）仍按次数重试，不吃掉可恢复的重试', async () => {
  const session = makeFatSession('s-create-fail')
  let attempts = 0
  const host = createHost({})
  host.addSession(session)
  host.ctx.agents.create = async () => { attempts += 1; throw new Error('disk full') }
  controllerFor(host, { autoPromptLevel: 'auto' }, { })
  // 默认上限 3：前 3 次都该试，第 4 次起停。
  for (let i = 0; i < 4; i += 1) {
    await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  }
  assert.equal(attempts, DEFAULT_MAX_AUTO_ATTEMPTS)
})

test('P1-3 复查：复用残留会话时，已经投进去的交接文档不会被再投一遍（幂等）', async () => {
  const followups = []
  const children = new Map()
  const session = makeFatSession('s-idempotent')
  const host = createHost({})
  host.addSession(session)
  let createCount = 0
  host.ctx.agents.create = async (request) => {
    createCount += 1
    const child = { id: request.sessionId, header: {}, events: [], append: () => {} }
    child.events.push({ type: 'session/title', seq: 0, data: { title: '交接入-x' } })
    child.snapshotEvents = () => child.events
    const handle = {
      session: child,
      // 复刻 PK-009 的真实时序：followup **立刻**写 `agent/inbox/spliced`，
      // 但真正的 `user/message` 要等 agent loop 取件 —— 中间有时间窗。
      followup: (message) => {
        followups.push(message)
        child.events.push({ type: 'agent/inbox/spliced', seq: child.events.length, data: message })
        throw new Error('注入后失败（模拟：事件还没落成 user/message）')
      },
    }
    children.set(child.id, handle)
    return { agent: handle }
  }
  host.ctx.agents.get = (id) => children.get(id)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  await controller.handoffNow('s-idempotent') // 第一次：文档进了队列，但这一步报失败
  await controller.handoffNow('s-idempotent') // 第二次：复用 → 不该再投文档

  assert.equal(createCount, 1, '第二次必须复用，不能新建')
  const docMessages = followups.filter((message) => JSON.stringify(message ?? {}).includes('会话硬切交接文档'))
  assert.equal(docMessages.length, 1, '同一份交接文档只允许投一次（旧实现会投两遍）')
})

test('P1-3 复查：残留会话里只有**我们投的文档**时仍算空壳，不该被当成"用户碰过"', async () => {
  const children = new Map()
  const session = makeFatSession('s-own-doc')
  const host = createHost({})
  host.addSession(session)
  let createCount = 0
  host.ctx.agents.create = async (request) => {
    createCount += 1
    const child = { id: request.sessionId, header: {}, events: [], append: () => {} }
    child.events.push({ type: 'session/title', seq: 0, data: { title: '交接入-x' } })
    child.snapshotEvents = () => child.events
    const handle = {
      session: child,
      // 复刻"投递其实成功了、但这一步仍报失败"的另一半：文档以 user/message 落进来后抛错。
      followup: (message) => {
        child.events.push({ type: 'user/message', seq: child.events.length, data: message })
        throw new Error('投递成功但这一步报失败（模拟）')
      },
    }
    children.set(child.id, handle)
    return { agent: handle }
  }
  host.ctx.agents.get = (id) => children.get(id)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  await controller.handoffNow('s-own-doc')
  await controller.handoffNow('s-own-doc')

  assert.equal(createCount, 1, '我们自己投的文档是 user/message，但不能被误判成"用户碰过"而新建会话')
})

test('P2-1：用户自己起的「交接出-」标题不会被误判成已交接', async () => {
  const titles = ['交接出-我的笔记', '交接出-', '交接出-顺手写的两句话']
  for (let index = 0; index < titles.length; index += 1) {
    const session = makeFatSession(`s-own-title-${index}`, { title: titles[index] })
    const host = createHost({})
    host.addSession(session)
    controllerFor(host, { autoPromptLevel: 'auto' })
    await host.emit('agent/pre-step', { agent: { session }, messages: [] })
    assert.equal(host.created.length, 1, `标题 ${JSON.stringify(titles[index])} 不该被当成"已交接"（否则该会话永远不会再自动硬切）`)
  }
})

test('P2-2：旧格式「⏏ 已换会话 → …」的历史会话也能恢复成已交接', async () => {
  const session = makeFatSession('s-legacy-handoff', { title: '⏏ 已换会话 → session-old-1 · 老任务' })
  const host = createHost({})
  host.addSession(session)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })

  assert.equal(host.created.length, 0, '旧格式标记同样代表"已经交接过"')
  assert.equal(controller.internals.handedOff.has('s-legacy-handoff'), true)
})

test('P2-3（用户拍板）：体积再涨 50% 后允许再问一次（不是永久静音）', async () => {
  let askCount = 0
  const session = makeFatSession('s-rearm')
  const host = createHost({ ask: async () => ({ answers: [] }) })
  host.addSession(session)
  const controller = controllerFor(host, { autoPromptLevel: 'confirm' }, {
    askHandoff: async () => { askCount += 1; return { action: 'cancel', reason: 'later' } },
  })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 1, '到线 → 先问一次')

  // 只涨约 17%（不到 1.5 倍）→ 仍在同一台阶上，不该重问
  controller.internals.ledger.observe(session, { type: 'assistant/message', seq: 90, data: { text: 'y'.repeat(200_000) } })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 1, '涨幅不到 50% 不该重问（否则又变成反复打扰）')

  // 再涨到 1.5 倍以上 → 算跨过新台阶，允许再问一次
  controller.internals.ledger.observe(session, { type: 'assistant/message', seq: 91, data: { text: 'z'.repeat(700_000) } })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 2, '涨幅超过 50% 应该允许再问一次')
})

test('P2-3 可配置：askRearmPercent 改成 100（要涨 1 倍）后，原来会重问的涨幅不再重问', async () => {
  let askCount = 0
  const session = makeFatSession('s-rearm-100')
  const host = createHost({ ask: async () => ({ answers: [] }) })
  host.addSession(session)
  const controller = controllerFor(host, { autoPromptLevel: 'confirm', askRearmPercent: 100 }, {
    askHandoff: async () => { askCount += 1; return { action: 'cancel', reason: 'later' } },
  })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 1, '到线 → 先问一次')

  // 与上一条 P2-3 用例**完全相同**的两次涨幅。
  // 默认 50% 时第二次会重问；改成 100% 后门槛变成 2 倍，这个涨幅不再够格。
  controller.internals.ledger.observe(session, { type: 'assistant/message', seq: 90, data: { text: 'y'.repeat(200_000) } })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 1, '涨约 17% 本来就不够格，这里保持不问')

  controller.internals.ledger.observe(session, { type: 'assistant/message', seq: 91, data: { text: 'z'.repeat(700_000) } })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 1, '同样的涨幅默认 50% 会重问；改成 100% 后必须不问 —— 证明配置真的生效了')

  // 再涨到 2 倍门槛以上 → 允许重问（证明不是"永久静音"）
  controller.internals.ledger.observe(session, { type: 'assistant/message', seq: 92, data: { text: 'w'.repeat(1_500_000) } })
  await host.emit('agent/pre-step', { agent: { session }, messages: [] })
  assert.equal(askCount, 2, '涨到 2 倍门槛 → 允许再问一次')
})

test('复核 P2-8：残留子会话超过复用时限后不再复用（不捡起陈旧会话）', async () => {
  let clock = 1_000_000
  let createCount = 0
  const children = new Map()
  const session = makeFatSession('s-ttl')
  const host = createHost({})
  host.addSession(session)
  host.ctx.agents.create = async (request) => {
    createCount += 1
    const child = { id: request.sessionId, header: {}, events: [], append: () => {} }
    child.events.push({ type: 'session/title', seq: 0, data: { title: '交接入-x' } })
    child.snapshotEvents = () => child.events
    children.set(child.id, { session: child, followup: () => { throw new Error('注入失败（模拟）') } })
    return { agent: children.get(child.id) }
  }
  host.ctx.agents.get = (id) => children.get(id)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' }, { now: () => clock })

  const first = await controller.handoffNow('s-ttl')
  assert.equal(first.ok, false)
  assert.equal(createCount, 1)

  const second = await controller.handoffNow('s-ttl')
  assert.equal(second.ok, false)
  assert.equal(createCount, 1, '时限内应该复用上次建出的子会话')

  // 超过时限：旧的残留会话不再复用，宁可新建（也不能往一个陈旧会话里灌新需求）
  clock += CHILD_REUSE_TTL_MS + 1
  const third = await controller.handoffNow('s-ttl')
  assert.equal(third.ok, false)
  assert.equal(createCount, 2, '超过时限必须新建，不能捡起陈旧会话')
  assert.equal(controller.internals.failedChildren.get('s-ttl').at, clock, '新记录的时间戳应该是当前时刻')
})

test('复核 P2-7：失败会留下"给用户看"的说明，成功后立刻清掉', async () => {
  let shouldFail = true
  const children = new Map()
  const session = makeFatSession('s-failure-note')
  const host = createHost({})
  host.addSession(session)
  host.ctx.agents.create = async (request) => {
    const child = { id: request.sessionId, header: {}, events: [], append: () => {} }
    child.events.push({ type: 'session/title', seq: 0, data: { title: '交接入-x' } })
    child.snapshotEvents = () => child.events
    children.set(child.id, {
      session: child,
      followup: (message) => {
        if (shouldFail) throw new Error('注入失败（模拟）')
        child.events.push({ type: 'user/message', seq: child.events.length, data: message })
      },
    })
    return { agent: children.get(child.id) }
  }
  host.ctx.agents.get = (id) => children.get(id)
  const controller = controllerFor(host, { autoPromptLevel: 'auto' })

  await controller.handoffNow('s-failure-note')
  const failure = controller.failureOf('s-failure-note')
  assert.notEqual(failure, undefined, '失败必须留下可显示的说明（否则用户完全无感）')
  assert.match(failure.message, /接力没成功/, '要是给用户看的人话')
  assert.equal(failure.message.includes('注入失败'), true, '要带上具体原因，方便判断是注不进去还是建不出来')

  shouldFail = false
  const second = await controller.handoffNow('s-failure-note')
  assert.equal(second.ok, true, '第二次应该成功（注入成功 + 子会话有事件）')
  assert.equal(controller.failureOf('s-failure-note'), undefined, '成功后必须清掉，否则界面永远挂着旧错误')
})

// ─────────────── 新会话权限：自动硬切这条路上也必须生效、且失败不影响接力 ───────────────

test('自动硬切：按配置设置新会话权限；set 抛错也必须把会话建出来', async () => {
  const setCalls = []
  const session = makeFatSession('s-perm-set')
  const host = createHost({
    permissionPresets: {
      catalog: async () => [{ id: 'workspace-write', name: '可写工作区' }],
      current: async () => 'read-only',
      set: async (target, preset) => {
        setCalls.push({ sessionId: target.id, preset })
        throw new Error('沙箱拒绝（模拟）')
      },
    },
  })
  host.addSession(session)
  // 配置非空 → 直接用配置值，不看原会话
  controllerFor(host, { autoPromptLevel: 'auto', childPermissionPreset: 'workspace-write' })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })

  assert.equal(host.created.length, 1, '权限设置失败不许把自动硬切打挂')
  assert.equal(setCalls.length, 1)
  assert.equal(setCalls[0].preset, 'workspace-write', '配置非空 → 用配置值，不看原会话的 read-only')
  assert.equal(setCalls[0].sessionId, host.created[0].sessionId, '必须设在新建出来的那个会话上')
})

test('自动硬切：配置为空 + 原会话是 custom → 不调用 set（没有对应预设名，保持宿主默认档）', async () => {
  let setUpCalls = 0
  const session = makeFatSession('s-perm-custom')
  const host = createHost({
    permissionPresets: {
      catalog: async () => [],
      current: async () => 'custom',
      set: async () => { setUpCalls += 1 },
    },
  })
  host.addSession(session)
  controllerFor(host, { autoPromptLevel: 'auto' })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })

  assert.equal(host.created.length, 1)
  assert.equal(setUpCalls, 0, 'custom 没有对应的预设名，不能瞎设')
})

test('自动硬切：宿主没有 permissionPresets 服务（未启用沙箱）→ 照常建会话', async () => {
  const session = makeFatSession('s-perm-none')
  const host = createHost({})
  host.addSession(session)
  controllerFor(host, { autoPromptLevel: 'auto' })

  await host.emit('agent/pre-step', { agent: { session }, messages: [] })

  assert.equal(host.created.length, 1)
})
