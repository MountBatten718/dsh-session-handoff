// 客户端纯逻辑测试（不渲染 React，不需要 jsdom）：
// DTO → 视图模型、颜色/文案、进度条几何、远程返回归一化、设置页提交校验、
// 以及"代码里不许硬编码色值/字号"的静态扫描。
//
// ⚠️ 诚实说明：**UI 组件的渲染没有单测覆盖**——本机没有为本项目装
//    `@testing-library/react` + `jsdom`（任务书禁止 `npm install`），
//    所以 `.tsx`/`h()` 渲染路径只能靠类型检查 + 真机验收。
//    这里测的是**所有能纯算的部分**，不假装渲染测过了。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import {
  DOC_LIST_LIMIT,
  DANGER_PERMISSION,
  FOLLOW_VALUE,
  HEALTH_BACKOFF_MAX_MS,
  HEALTH_POLL_MS,
  HEALTH_WARMUP_MAX_TRIES,
  HEALTH_WARMUP_MS,
  MODE_CARDS,
  PERMISSION_PRESET_LABELS,
  PROMPT_LEVELS,
  ariaSummary,
  buildConfigPatch,
  buildModelOptions,
  buildPermissionOptions,
  buildSessionDefaultsPatch,
  bytesToMb,
  clamp01,
  clampNoteByCodePoints,
  filterSkills,
  detailTimeLine,
  docListViewModel,
  docRowOf,
  docTriggerReasonOf,
  DRAIN_LATCH_MS,
  EMPTY_DRAIN_LATCH,
  drainBannerTextOf,
  drainDraftOf,
  latchDrain,
  draftSyncDecision,
  effortOptionsOf,
  formatDocFullTime,
  formatDocTime,
  handoffPreviewOf,
  healthFromDto,
  insertSkillText,
  noteCountIsFull,
  noteAutoGrowHeightPx,
  noteCountText,
  pushSkillRef,
  skillGroupLabel,
  skillInitialOf,
  skillGroupsOf,
  isStaleEpoch,
  mbToBytes,
  modelValueOf,
  nextChoiceForModel,
  nextPollStep,
  parseHandoffDocName,
  permissionPresetLabel,
  pickRowForSession,
  rearmDraftOf,
  sameConfig,
  sessionDraftFromConfig,
  shortTriggerReason,
  splitModelValue,
  unwrapRemote,
  viewModelOf,
} from '../src/client/view.ts'

/**
 * 造一行宿主 DTO。
 * @param {object} [overrides] - 覆盖项。
 * @returns {object} DTO。
 */
function dtoOf(overrides = {}) {
  return {
    v: 2,
    sessionId: 's1',
    title: 't',
    mode: 'hybrid',
    autoPromptLevel: 'confirm',
    safePoint: true,
    handedOff: false,
    chainIndex: 2,
    usedTokens: 680_000,
    windowTokens: 1_000_000,
    windowSource: 'contextPressure',
    contextRatio: 0.68,
    nativeThresholdTokens: 800_000,
    contextLimitTokens: 800_000,
    contextLimitRatio: 0.8,
    contextMarker: false,
    contextCounts: false,
    sessionBytes: 12 * 1024 * 1024,
    sessionVolumeLimitBytes: 20 * 1024 * 1024,
    compactionsSinceHandoff: 1,
    compactionCountTrigger: null,
    turnIndex: 3,
    messageCount: 10,
    eventCount: 40,
    perTurnTokens: 20_000,
    perTurnBytes: null,
    rateTurns: 2,
    rateReason: 'ok',
    level: 'green',
    turnsLeft: 8,
    turnsLeftReason: 'extrapolated',
    detail: [],
    decisionAction: 'none',
    decisionReason: 'below-load-thresholds',
    decisionDetail: {},
    ...overrides,
  }
}

test('viewModel：左侧上下文百分比 + 进度条长度（钳到 0~1）', () => {
  const model = viewModelOf(dtoOf({ mode: 'replace', contextMarker: true }))
  assert.equal(model.context.text, '68%')
  assert.equal(model.context.fill, 0.68)
  assert.equal(model.volume.text, '12.0 MB')
  assert.equal(model.volume.fill, 0.6)
  assert.equal(model.volume.marker, 1, '体积条的阈值刻度在 100% 处')
})

test('viewModel：混合模式**既不画刻度线、也不画条**；替代模式两者都有，刻度在阈值比例处', () => {
  const hybrid = viewModelOf(dtoOf({ mode: 'hybrid', contextMarker: false }))
  assert.equal(hybrid.context.marker, undefined)
  assert.equal(hybrid.context.fill, undefined, '混合模式上下文归原生压缩管，画无刻度条会误导')
  assert.equal(hybrid.context.text, '68%', '数字还是要给')

  const replace = viewModelOf(dtoOf({ mode: 'replace', contextMarker: true, contextLimitRatio: 0.784 }))
  assert.equal(replace.context.marker, 0.784)
  assert.equal(replace.context.fill, 0.68)
})

test('viewModel：结论句与颜色由**同一份**纯函数算（与宿主侧口径一致）', () => {
  const warn = viewModelOf(dtoOf({ sessionBytes: 18 * 1024 * 1024, perTurnBytes: 1024 * 1024, turnsLeft: 8 }))
  assert.equal(warn.level, 'warning')
  assert.equal(warn.levelToken, 'warn')
  assert.match(warn.conclusion.text, /🟠/)

  const danger = viewModelOf(dtoOf({ sessionBytes: 21 * 1024 * 1024 }))
  assert.equal(danger.level, 'danger')
  assert.match(danger.conclusion.text, /建议现在就换/)
})

test('viewModel：脏数据不把进度条拉出容器；量不到就显示「—」', () => {
  const model = viewModelOf(dtoOf({ mode: 'replace', contextMarker: true, contextRatio: 3, usedTokens: 3_000_000, sessionBytes: 100 * 1024 * 1024 }))
  assert.equal(model.context.fill, 1, '超过 100% 钳到 1')
  assert.equal(model.volume.fill, 1)
  const unknown = viewModelOf(dtoOf({ usedTokens: null, windowTokens: null, contextRatio: null, sessionBytes: null }))
  assert.equal(unknown.context.text, '—')
  assert.equal(unknown.volume.text, '—')
})

test('clamp01：非数字当 0，负数当 0，超 1 当 1', () => {
  assert.equal(clamp01(undefined), 0)
  assert.equal(clamp01(Number.NaN), 0)
  assert.equal(clamp01(-1), 0)
  assert.equal(clamp01(0.5), 0.5)
  assert.equal(clamp01(2), 1)
})

test('healthFromDto：直接吃宿主 DTO 就能重算（两侧共用一份 computeHealth）', () => {
  const health = healthFromDto(dtoOf({ mode: 'replace', contextMarker: true }))
  assert.equal(health.context.limitTokens, 784_000)
  assert.equal(health.contextCounts, true)
})

test('ariaSummary：屏幕阅读器能听懂的两个指标 + 状态', () => {
  const summary = ariaSummary(viewModelOf(dtoOf()))
  assert.match(summary, /上下文占用 68%/)
  assert.match(summary, /会话体积 12.0 MB/)
  assert.match(summary, /状态：健康/)
})

test('unwrapRemote：网关两种返回形状都能吃；坏形状给一句人话', () => {
  assert.deepEqual(unwrapRemote({ ok: true, value: { a: 1 } }), { ok: true, value: { a: 1 } })
  assert.deepEqual(unwrapRemote({ ok: false, error: { message: 'boom' } }), { ok: false, error: 'boom' })
  assert.deepEqual(unwrapRemote({ ok: false, error: 'plain' }), { ok: false, error: 'plain' })
  assert.equal(unwrapRemote(null).ok, false)
  assert.match(unwrapRemote(undefined).error, /没有返回结果/)
  assert.match(unwrapRemote({ ok: true }).value === undefined ? 'x' : 'y', /x/, 'value 缺席也算成功但空')
})

test('MB ↔ 字节互转：设置页输入框用', () => {
  assert.equal(bytesToMb(20 * 1024 * 1024), 20)
  assert.equal(bytesToMb(12 * 1024 * 1024 + 512 * 1024), 12.5)
  assert.equal(bytesToMb(undefined), 20)
  assert.equal(mbToBytes(20), 20 * 1024 * 1024)
  assert.equal(mbToBytes('1.5'), 1.5 * 1024 * 1024)
  assert.equal(mbToBytes('abc'), 0)
})

test('buildConfigPatch：正常提交只带界面键；压缩次数留空 = null', () => {
  const result = buildConfigPatch({
    enabled: true,
    autoMode: 'replace',
    autoPromptLevel: 'auto',
    sessionVolumeMb: '20',
    compactionTrigger: '',
    handoffDocPersist: true,
    decisionLogEnabled: false,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.patch, {
    enabled: true,
    autoMode: 'replace',
    sessionVolumeBytes: 20 * 1024 * 1024,
    compactionCountTrigger: null,
    autoPromptLevel: 'auto',
    // 没填「再涨多少才重问」= 用宿主配置模块里的默认值（不是客户端自己写死的一个数）
    askRearmPercent: 50,
    // R2：没填「等子代理交卷的最长时间」同样回落到宿主配置模块里的默认值
    subagentDrainTimeoutMin: 10,
    handoffDocPersist: true,
    decisionLogEnabled: false,
  })
})

test('buildConfigPatch：「再涨多少才重问」要按配置模块的范围校验（留空用默认值）', () => {
  // 正常值：原样带上
  const good = buildConfigPatch({ sessionVolumeMb: '20', askRearmPercent: '120' })
  assert.equal(good.ok, true)
  assert.equal(good.patch.askRearmPercent, 120)

  // 留空 / 不给 → 默认值
  assert.equal(buildConfigPatch({ sessionVolumeMb: '20', askRearmPercent: '' }).patch.askRearmPercent, 50)
  assert.equal(buildConfigPatch({ sessionVolumeMb: '20' }).patch.askRearmPercent, 50)

  // 越界 / 小数 → 前端就挡住（宿主还会再挡一道）
  assert.match(buildConfigPatch({ sessionVolumeMb: '20', askRearmPercent: '5' }).error, /10 ~ 500/)
  assert.match(buildConfigPatch({ sessionVolumeMb: '20', askRearmPercent: '999' }).error, /10 ~ 500/)
  assert.match(buildConfigPatch({ sessionVolumeMb: '20', askRearmPercent: '50.5' }).error, /10 ~ 500/)
})

test('buildConfigPatch：非法输入在前端就被挡住（不往宿主送脏数据）', () => {
  assert.match(buildConfigPatch({ sessionVolumeMb: 'abc' }).error, /大于 0 的数字/)
  assert.match(buildConfigPatch({ sessionVolumeMb: 0.5 }).error, /1 MB ~ 512 MB/)
  assert.match(buildConfigPatch({ sessionVolumeMb: 600 }).error, /1 MB ~ 512 MB/)
  assert.match(buildConfigPatch({ sessionVolumeMb: '20', compactionTrigger: '0' }).error, /1 ~ 100/)
  assert.match(buildConfigPatch({ sessionVolumeMb: '20', compactionTrigger: '3.5' }).error, /1 ~ 100/)
})

test('模式卡：三张、书面用语、有"什么时候会换会话"、混合模式带推荐', () => {
  assert.deepEqual(MODE_CARDS.map((card) => card.id), ['replace', 'hybrid', 'native'])
  for (const card of MODE_CARDS) {
    assert.equal(typeof card.title, 'string')
    assert.equal(typeof card.description, 'string')
    assert.match(card.when, /什么时候会换会话/)
  }
  assert.equal(MODE_CARDS.find((card) => card.id === 'hybrid').recommended, true)
  // 替代模式必须带那条琥珀警示（S1 明写）
  assert.match(MODE_CARDS.find((card) => card.id === 'replace').warning, /关闭原生自动压缩/)
})

test('自动程度：三选一、默认是弹窗确认、每项都有一句人话', () => {
  assert.deepEqual(PROMPT_LEVELS.map((level) => level.id), ['notify', 'confirm', 'auto'])
  for (const level of PROMPT_LEVELS) assert.equal(typeof level.description, 'string')
})

// ─────────────────── P2-7：健康度行不许显示"别的会话"的数据 ───────────────────

test('pickRowForSession：只认精确匹配的当前会话；匹配不到就是 undefined（P2-7）', () => {
  // 这条 bug 的真实场景：健康度行挂载早期 sessionId 还是空串，
  // `useStats(ctx, [])` 让宿主返回**所有 live 会话**，原来的 `?? rows[0]` 把
  // rows[0]（别的会话）的用量/体积当成当前会话显示。
  const rows = [
    dtoOf({ sessionId: 'someone-else', sessionBytes: 3 * 1024 * 1024 }),
    dtoOf({ sessionId: 'mine', sessionBytes: 12 * 1024 * 1024 }),
  ]

  assert.equal(pickRowForSession(rows, 'mine')?.sessionId, 'mine', '精确命中自己的那一行')
  assert.equal(pickRowForSession(rows, 'someone-else')?.sessionBytes, 3 * 1024 * 1024, '命中的是那一个 id 的行，不是第一行')
  assert.equal(pickRowForSession(rows, 'not-in-list'), undefined, '匹配不到必须 undefined——**不许**退回 rows[0]')
  assert.equal(pickRowForSession(rows, ''), undefined, 'sessionId 为空（挂载早期）时返回 undefined，绝不拿 rows[0] 顶替')
  assert.equal(pickRowForSession(rows, undefined), undefined)
  assert.equal(pickRowForSession(rows, null), undefined)
  assert.equal(pickRowForSession(undefined, 'mine'), undefined, 'stats 还没回来也是 undefined')
  assert.equal(pickRowForSession([], 'mine'), undefined)
})

// ─────────────────── P2-8：draft 要跟宿主走；保存失败要回滚 ───────────────────

/**
 * 造一份宿主 config（键名与 `ConfigPayload` 一致）。
 * @param {object} [overrides] - 覆盖项。
 * @returns {object} config。
 */
function configOf(overrides = {}) {
  return {
    enabled: true,
    autoMode: 'hybrid',
    autoPromptLevel: 'confirm',
    summaryMode: 'brief',
    sessionVolumeBytes: 20 * 1024 * 1024,
    compactionCountTrigger: null,
    confirmTimeoutMs: 30_000,
    handoffDocPersist: true,
    decisionLogEnabled: true,
    ...overrides,
  }
}

test('sameConfig：逐键比较（值一样就不该触发 setState 重渲染）', () => {
  assert.equal(sameConfig(configOf(), configOf()), true, '新对象但值一样 = 没变化')
  assert.equal(sameConfig(configOf(), configOf({ enabled: false })), false)
  assert.equal(sameConfig(configOf(), configOf({ extra: 1 })), false, '键集合不同也算不同')
  assert.equal(sameConfig(undefined, undefined), true)
  assert.equal(sameConfig(undefined, configOf()), false)
})

test('draftSyncDecision：宿主变了且用户没在编辑才同步；用户在编辑时不许覆盖草稿（P2-8）', () => {
  const host = configOf()
  // 首次拿到宿主配置：draft 还是 undefined ⇒ 同步。
  assert.deepEqual(
    draftSyncDecision({ host, draft: undefined, dirty: false }),
    { sync: true, clearPending: false },
  )
  // 值没变（每 3 秒轮询一次的新对象）⇒ 不同步，避免无意义重渲染。
  assert.deepEqual(
    draftSyncDecision({ host, draft: configOf(), dirty: false }),
    { sync: false, clearPending: false },
  )
  // 用户改了还没落盘 ⇒ 宿主变化也不覆盖用户草稿。
  assert.deepEqual(
    draftSyncDecision({ host: configOf({ enabled: false }), draft: configOf({ enabled: true }), dirty: true }),
    { sync: false, clearPending: false },
  )
  // 用户没在编辑、宿主真变了 ⇒ 同步（这正是原来 `if (draft !== undefined) return` 丢掉的路径）。
  assert.deepEqual(
    draftSyncDecision({ host: configOf({ enabled: false }), draft: configOf({ enabled: true }), dirty: false }),
    { sync: true, clearPending: false },
  )
  // 宿主还没有配置 ⇒ 什么都不动。
  assert.deepEqual(
    draftSyncDecision({ host: undefined, draft: configOf(), dirty: false }),
    { sync: false, clearPending: false },
  )
})

test('draftSyncDecision：保存成功后的"等回声"——旧 stats 不许把刚保存的值顶回去（P2-8）', () => {
  const before = configOf({ enabled: true })
  const after = configOf({ enabled: false })
  const pending = { before, after }

  // ① 一次 3 秒轮询里已经发出去的旧响应（还是保存前那份）⇒ 丢弃 + 继续等。
  //    没有这条守卫，用户会看到开关"自己弹回去"。
  assert.deepEqual(
    draftSyncDecision({ host: before, draft: after, dirty: false, pending }),
    { sync: false, clearPending: false },
  )
  // ② 回声到了（宿主 config 已经是保存后那份）⇒ 结束等待；草稿已经等于它，不用再 setState。
  assert.deepEqual(
    draftSyncDecision({ host: after, draft: after, dirty: false, pending }),
    { sync: false, clearPending: true },
  )
  // ③ 等回声期间用户又改了一笔（dirty）⇒ 不覆盖草稿，但等待状态可以结束了。
  assert.deepEqual(
    draftSyncDecision({ host: after, draft: configOf({ enabled: true, autoMode: 'native' }), dirty: true, pending }),
    { sync: false, clearPending: true },
  )
  // ④ 等回声期间宿主来了个"既不是旧值也不是新值"的更新 ⇒ 视为新信息，按 dirty 规则同步。
  assert.deepEqual(
    draftSyncDecision({ host: configOf({ autoMode: 'native' }), draft: after, dirty: false, pending }),
    { sync: true, clearPending: true },
  )
})

// ─────────────────── P2-9：轮询不能因为一次抛错就永久停摆 ───────────────────

test('nextPollStep：成功/失败/抛错三条路**都要**给出下一次延时（P2-9）', () => {
  // 成功：回到基础间隔。
  const ok = nextPollStep({ outcome: 'ok', backoffMs: HEALTH_BACKOFF_MAX_MS, hidden: false })
  assert.equal(ok.delayMs, HEALTH_POLL_MS)
  assert.equal(ok.backoffMs, HEALTH_POLL_MS)
  // 业务失败：退避加倍。
  const failed = nextPollStep({ outcome: 'fail', backoffMs: HEALTH_POLL_MS, hidden: false })
  assert.equal(failed.delayMs, HEALTH_POLL_MS * 2)
  assert.equal(failed.backoffMs, HEALTH_POLL_MS * 2)
  // ⚠️ 抛错：这是原 bug 的死点（`void tick().then(schedule)` 抛错后 schedule 永不执行）。
  //    这里必须和"业务失败"一样排下一次，且延时有限、为正。
  const thrown = nextPollStep({ outcome: 'throw', backoffMs: HEALTH_POLL_MS, hidden: false })
  assert.equal(thrown.delayMs, HEALTH_POLL_MS * 2)
  assert.equal(Number.isFinite(thrown.delayMs) && thrown.delayMs > 0, true, '抛错也必须排下一次，轮询才不停摆')
  // 没有任何结局会给出"停止"（延时永远有限且 > 0）。
  for (const outcome of ['ok', 'fail', 'throw']) {
    const step = nextPollStep({ outcome, backoffMs: 1234, hidden: false })
    assert.equal(Number.isFinite(step.delayMs) && step.delayMs > 0, true, `${outcome} 必须续期`)
    assert.equal(Number.isFinite(step.backoffMs) && step.backoffMs > 0, true, `${outcome} 的退避值要可用`)
  }
  // 退避封顶。
  assert.equal(nextPollStep({ outcome: 'fail', backoffMs: 40_000, hidden: false }).delayMs, HEALTH_BACKOFF_MAX_MS)
  // 页面隐藏：统一用长间隔（不该 3 秒一次空转）。
  assert.equal(nextPollStep({ outcome: 'ok', backoffMs: HEALTH_POLL_MS, hidden: true }).delayMs, HEALTH_BACKOFF_MAX_MS)
})

test('isStaleEpoch：旧代次的响应必须丢弃（P2-9）', () => {
  assert.equal(isStaleEpoch(1, 1), false, '同一代次：可用')
  assert.equal(isStaleEpoch(1, 2), true, 'key/sessionId 变了（代次 +1）：旧响应作废')
  assert.equal(isStaleEpoch(2, 1), true)
})

test('nextPollStep：当前会话还没数据时走快轮询，让界面自己出现（不用用户手点「重试」）', () => {
  // 第一次"等数据"：快轮询，而且**不退避**（这不是错误）
  const first = nextPollStep({ outcome: 'warming', backoffMs: HEALTH_POLL_MS, hidden: false, warmupTried: 0 })
  assert.equal(first.delayMs, HEALTH_WARMUP_MS, '等数据时要快，否则用户以为坏了')
  assert.equal(first.backoffMs, HEALTH_POLL_MS, '等数据不是错误，不该退避')
  assert.equal(first.warmupTried, 1)

  // 之前的退避涨到多大都不影响 warming（否则老会话会越等越久）
  const inherited = nextPollStep({ outcome: 'warming', backoffMs: HEALTH_BACKOFF_MAX_MS, hidden: false, warmupTried: 3 })
  assert.equal(inherited.delayMs, HEALTH_WARMUP_MS)

  // 试够次数后回落常规间隔，避免对着一个永远拿不到的会话高频空转
  const exhausted = nextPollStep({ outcome: 'warming', backoffMs: HEALTH_POLL_MS, hidden: false, warmupTried: HEALTH_WARMUP_MAX_TRIES })
  assert.equal(exhausted.delayMs, HEALTH_POLL_MS)
  assert.equal(exhausted.warmupTried, 0)

  // 页面隐藏时不快轮询
  assert.equal(
    nextPollStep({ outcome: 'warming', backoffMs: HEALTH_POLL_MS, hidden: true, warmupTried: 0 }).delayMs,
    HEALTH_BACKOFF_MAX_MS,
  )

  // 拿到数据后计数清零
  assert.equal(nextPollStep({ outcome: 'ok', backoffMs: HEALTH_POLL_MS, hidden: false, warmupTried: 5 }).warmupTried, 0)

  // warming 也必须续期（有限且 > 0）——"不许停摆"这条对四种结局都成立
  for (const outcome of ['ok', 'warming', 'fail', 'throw']) {
    const step = nextPollStep({ outcome, backoffMs: 1234, hidden: false, warmupTried: 0 })
    assert.equal(Number.isFinite(step.delayMs) && step.delayMs > 0, true, `${outcome} 必须续期`)
  }
})

// ─────────────────────── 静态扫描：没有硬编码色值/字号 ───────────────────────

test('客户端源码里**没有**硬编码色值（#rgb / rgb() / hsl()）', async () => {
  const dir = fileURLToPath(new URL('../src/client/', import.meta.url))
  const files = (await readdir(dir)).filter((name) => /\.tsx?$/.test(name) && name !== 'styles.ts')
  const offenders = []
  for (const name of files) {
    const source = await readFile(`${dir}${name}`, 'utf8')
    for (const match of source.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g)) {
      offenders.push(`${name}: ${match[0]}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('客户端源码里**没有**硬编码字号（font-size: 13px 这类；styles.ts 只允许引用令牌）', async () => {
  const dir = fileURLToPath(new URL('../src/client/', import.meta.url))
  const files = (await readdir(dir)).filter((name) => /\.tsx?$/.test(name))
  const offenders = []
  for (const name of files) {
    const source = await readFile(`${dir}${name}`, 'utf8')
    // 允许 px 出现在宽度/高度/圆角/线宽上（开关 32×18 是硬性规格），
    // **不允许**出现在 font-size / font: 上。
    for (const match of source.matchAll(/font-size\s*:\s*[0-9]+px|font\s*:\s*[^;]*[0-9]+px/g)) {
      offenders.push(`${name}: ${match[0]}`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('样式里引用的每个 CSS 变量都在令牌文件里有定义（引用完整性）', async () => {
  const styles = await readFile(fileURLToPath(new URL('../src/client/styles.ts', import.meta.url)), 'utf8')
  const used = new Set([...styles.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]))
  const defined = new Set([...styles.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]))
  // 白名单：**宿主提供**的变量（定义在会话根节点上，我们会话里的元素能继承到）。
  //   --dsh-chat-content-width      ← .ST7X_W_embeddedBody / .ST7X_W_root
  //   --dsh-composer-card-max-width ← 同上（输入卡的最大宽度，我们那条横向带子要与输入框对齐时要用）
  const HOST_VARS = new Set(['--dsh-chat-content-width', '--dsh-composer-card-max-width'])
  const missing = [...used].filter((name) => !defined.has(name) && !HOST_VARS.has(name))
  assert.deepEqual(missing, [], `这些变量没有定义：${missing.join(', ')}`)
  assert.equal(used.size > 20, true, '应该真的引用了不少令牌')
})

test('rearmDraftOf：宿主缺这个字段时回落到默认值（绝不拼出 "undefined"）', () => {
  assert.equal(rearmDraftOf({ askRearmPercent: 120 }), '120')
  // ⚠️ 真实事故（2026-10-12 真机）：宿主版本比客户端旧 → 新字段缺席 →
  //    若直接 String(undefined) 得到 "undefined"，`<input type="number">` 只认数字，
  //    于是显示成**空框**，用户输入保存后看到"内容消失"。
  assert.equal(rearmDraftOf({}), '50', '缺字段 → 用配置模块里的默认值')
  assert.equal(rearmDraftOf(undefined), '50')
  assert.equal(rearmDraftOf({ askRearmPercent: null }), '50')
  assert.equal(rearmDraftOf({ askRearmPercent: Number.NaN }), '50')
  assert.notEqual(rearmDraftOf({}), 'undefined')
})

// ═══════════ 2026-10-12 新增：S1「新会话用什么样的」+ 交接文档列表 ═══════════

/**
 * 造一份模型目录（形状与宿主 `listModelCatalog()` 一致）。
 * @param [overrides] - 覆盖项。
 * @returns 目录。
 */
function catalogOf(overrides = {}) {
  return {
    default: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
    groups: [
      {
        id: 'deepseek-official',
        name: 'DeepSeek 官方',
        models: [
          { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' },
          { id: 'deepseek-v4.1', name: 'DeepSeek-V4.1', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
        ],
      },
      { id: 'other', name: '另一家', models: [{ id: 'x1', name: 'X1', efforts: [{ id: 'only', name: 'Only' }] }] },
    ],
    failures: [{ id: 'broken', name: '坏掉的供应商', message: '连接超时' }],
  }
}

test('模型下拉：第一项是「跟随原会话（当前模型显示名）」，下面按供应商分组（照原型）', () => {
  const built = buildModelOptions({ catalog: catalogOf(), current: {} })
  assert.equal(built.follow.value, FOLLOW_VALUE)
  assert.equal(built.follow.label, '跟随原会话（DeepSeek-V4.1-Flash）')
  assert.deepEqual(built.groups.map((group) => group.label), ['DeepSeek 官方', '另一家'])
  assert.deepEqual(built.groups[0].options.map((option) => option.value), ['deepseek-official|deepseek-v4.1-flash', 'deepseek-official|deepseek-v4.1'])
  assert.deepEqual(built.groups[0].options.map((option) => option.label), ['DeepSeek-V4.1-Flash', 'DeepSeek-V4.1'])
})

test('模型下拉：目录**局部失败**要给出原因（不许静默变空）；不在目录里的当前模型要有兜底项', () => {
  const failed = buildModelOptions({ catalog: catalogOf() })
  assert.match(failed.hints.join(''), /坏掉的供应商.*连接超时/)

  // 配置里写着一个目录里没有的模型：不能因此让下拉变空，得把它显示出来。
  const unknown = buildModelOptions({ catalog: catalogOf(), current: { provider: 'gone', model: 'retired-model' } })
  assert.deepEqual(unknown.extra.map((option) => option.value), ['gone|retired-model'])
  assert.equal(unknown.extra[0].label, 'retired-model')

  // 完全没有目录（宿主旧版本 / 还没就绪）：至少还有「跟随原会话」这一项。
  const empty = buildModelOptions({ catalog: undefined })
  assert.equal(empty.follow.label, '跟随原会话')
  assert.deepEqual(empty.groups, [])
})

test('模型下拉值：provider 与 model 必须成对，否则算跟随原会话', () => {
  assert.deepEqual(splitModelValue('p|m'), { follow: false, provider: 'p', model: 'm' })
  assert.equal(splitModelValue(FOLLOW_VALUE).follow, true)
  assert.equal(splitModelValue('').follow, true)
  assert.equal(splitModelValue('p').follow, true)
  assert.equal(modelValueOf({ provider: 'p', model: 'm' }), 'p|m')
  assert.equal(modelValueOf({ provider: 'p' }), FOLLOW_VALUE)
  assert.equal(modelValueOf(undefined), FOLLOW_VALUE)
})

test('推理强度：选项跟着所选模型变，且**全部可选**（含模型选「跟随原会话」时；原型 #effortSelect 无 disabled）', () => {
  const follow = effortOptionsOf({ catalog: catalogOf(), modelValue: FOLLOW_VALUE })
  assert.equal(follow.follow.label, '跟随原会话（Low）', '跟随模型时括号里是目录给的默认档位')
  assert.deepEqual(follow.options.map((option) => option.value), ['low', 'high'])
  // 2026-10-14 真机纠偏：旧实现把这里全部 disabled，但原型 #effortSelect 的 option 没有任何 disabled，
  // 且宿主 resolveRoute() 里 childReasoningEffort 与 provider/model 各自独立 ⇒ 跟随时也能指定档位。
  assert.equal(follow.options.every((option) => option.disabled !== true), true, '模型跟随时档位同样可选')

  const specific = effortOptionsOf({ catalog: catalogOf(), modelValue: 'deepseek-official|deepseek-v4.1', currentEffort: 'high' })
  assert.deepEqual(specific.options.map((option) => option.value), ['low', 'high', 'max'], '换成 V4.1 后档位表跟着它变（多出 Max）')
  assert.equal(specific.options.every((option) => option.disabled !== true), true, '具体模型时档位可选')
})

test('推理强度联动：换模型后旧档位不被支持就回落到「跟随原会话」，支持就保留', () => {
  const choice = { model: 'deepseek-official|deepseek-v4.1', effort: 'max', permission: FOLLOW_VALUE }
  // V4.1 有 max ⇒ 换到另一个也有 max 的模型时保留。
  const sameEfforts = nextChoiceForModel({ choice, catalog: catalogOf(), nextModelValue: 'deepseek-official|deepseek-v4.1' })
  assert.equal(sameEfforts.effort, 'max')
  // 换到只有 low/high 的 Flash ⇒ max 不被支持，回落跟随。
  const downgraded = nextChoiceForModel({ choice, catalog: catalogOf(), nextModelValue: 'deepseek-official|deepseek-v4.1-flash' })
  assert.equal(downgraded.effort, FOLLOW_VALUE)
  // 换回「跟随原会话」模型 ⇒ 推理强度也必须是跟随（且自定义档位禁用）。
  const backToFollow = nextChoiceForModel({ choice, catalog: catalogOf(), nextModelValue: FOLLOW_VALUE })
  assert.equal(backToFollow.effort, FOLLOW_VALUE)
  assert.equal(backToFollow.model, FOLLOW_VALUE)
})

test('权限下拉：内置中文名 + 三个档位；未知 id 用宿主 name 兜底', () => {
  assert.equal(permissionPresetLabel('read-only'), '仅可查看')
  assert.equal(permissionPresetLabel('workspace-write'), '工作区内修改')
  assert.equal(permissionPresetLabel('danger-full-access'), '完全权限')
  assert.equal(permissionPresetLabel('custom-1', '自定义档位'), '自定义档位')
  assert.equal(permissionPresetLabel('custom-1'), 'custom-1')
  assert.equal(permissionPresetLabel(undefined), '未知档位')
  assert.equal(PERMISSION_PRESET_LABELS['danger-full-access'], '完全权限')

  const built = buildPermissionOptions({
    presets: { supported: true, presets: [{ id: 'read-only', name: 'RO' }, { id: 'workspace-write', name: 'WW' }, { id: 'danger-full-access', name: 'DFA' }] },
    current: '',
  })
  assert.equal(built.follow.label, '跟随原会话', '拿不到"当前档位"时退化成不带括号，不瞎猜')
  assert.deepEqual(built.options.map((option) => option.label), ['仅可查看', '工作区内修改', '完全权限'])
  assert.equal(built.supported, true)
  assert.equal(built.hint, undefined)
})

test('权限下拉：选到「完全权限」需要确认；服务不支持时要把原因说出来', () => {
  const supported = buildPermissionOptions({ presets: { supported: true, presets: [{ id: DANGER_PERMISSION, name: '完全权限' }], current: DANGER_PERMISSION } })
  assert.equal(supported.follow.label, '跟随原会话（完全权限）', '宿主给了 current 就能显示括号内容')
  assert.equal(supported.options[0].value, DANGER_PERMISSION)

  const unsupported = buildPermissionOptions({ presets: { supported: false, reason: '这台机器上的 DSH 不让改权限', presets: [] } })
  assert.equal(unsupported.supported, false)
  assert.equal(unsupported.hint, '这台机器上的 DSH 不让改权限')
  assert.deepEqual(unsupported.options, [], '不支持时不给可选档位，但第一项跟随仍在')

  const silent = buildPermissionOptions({ presets: { supported: false, presets: [] } })
  assert.match(silent.hint, /不支持/, '宿主没给理由也要有一句人话，不许静默变空')
})

test('新会话三项：全默认「跟随原会话」时**一个键都不送**（与加这个区之前完全一致）', () => {
  const built = buildSessionDefaultsPatch({
    choice: { model: FOLLOW_VALUE, effort: FOLLOW_VALUE, permission: FOLLOW_VALUE },
    host: {},
  })
  assert.deepEqual(built.patch, {})
  assert.deepEqual(built.keys, [])

  // 宿主本来就是空串（旧版本 config 里就是空）也一样：不送。
  const built2 = buildSessionDefaultsPatch({
    choice: { model: FOLLOW_VALUE, effort: FOLLOW_VALUE, permission: FOLLOW_VALUE },
    host: { provider: '', model: '', childReasoningEffort: '', childPermissionPreset: '' },
  })
  assert.deepEqual(built2.keys, [])
})

test('新会话三项：选中具体模型时 provider 与 model **一起**送；回到跟随送空串', () => {
  const picked = buildSessionDefaultsPatch({
    choice: { model: 'deepseek-official|deepseek-v4.1', effort: 'max', permission: FOLLOW_VALUE },
    host: {},
  })
  assert.deepEqual(picked.patch, { provider: 'deepseek-official', model: 'deepseek-v4.1', childReasoningEffort: 'max' })
  assert.deepEqual(picked.keys, ['provider', 'model', 'childReasoningEffort'])

  // 只改权限：不能顺手把没变的模型/强度也带上。
  const onlyPermission = buildSessionDefaultsPatch({
    choice: { model: FOLLOW_VALUE, effort: FOLLOW_VALUE, permission: DANGER_PERMISSION },
    host: {},
  })
  assert.deepEqual(onlyPermission.patch, { childPermissionPreset: DANGER_PERMISSION })

  // 从具体模型改回跟随：provider/model 都送空串，强度也回落到空串。
  const back = buildSessionDefaultsPatch({
    choice: { model: FOLLOW_VALUE, effort: FOLLOW_VALUE, permission: FOLLOW_VALUE },
    host: { provider: 'p', model: 'm', childReasoningEffort: 'high', childPermissionPreset: 'read-only' },
  })
  assert.deepEqual(back.patch, { provider: '', model: '', childReasoningEffort: '', childPermissionPreset: '' })
})

test('新会话三项：模型「跟随原会话」时，推理强度**照样能单独送**（宿主侧两者各自独立生效）', () => {
  // 2026-10-14 真机纠偏：旧实现把这里强行压成空串（注释写"模型跟随 ⇒ 强度不可能单独生效"），
  // 但宿主 `resolveRoute()` 是**分开**算的：provider/model 为空只表示"模型跟随原会话"，
  // `childReasoningEffort` 非空就照样发给新会话的 agentOptions（M1 技术文档 §十 同口径）。
  // 原型 #effortSelect 也没有 disabled ⇒ "模型跟随 + 单独指定强度"是合法用法。
  const built = buildSessionDefaultsPatch({
    choice: { model: FOLLOW_VALUE, effort: 'high', permission: FOLLOW_VALUE },
    host: { childReasoningEffort: '' },
  })
  assert.deepEqual(built.patch, { childReasoningEffort: 'high' })
  assert.deepEqual(built.keys, ['childReasoningEffort'])
  // 模型这一项仍然是"不送"（保持跟随）—— 两项互不牵连。
  assert.equal(Object.hasOwn(built.patch, 'provider'), false)
  assert.equal(Object.hasOwn(built.patch, 'model'), false)
})

test('sessionDraftFromConfig：宿主 config → 三项下拉（缺字段 = 跟随）', () => {
  assert.deepEqual(sessionDraftFromConfig({ provider: 'p', model: 'm', childReasoningEffort: 'max', childPermissionPreset: 'read-only' }), {
    model: 'p|m',
    effort: 'max',
    permission: 'read-only',
  })
  assert.deepEqual(sessionDraftFromConfig(undefined), { model: FOLLOW_VALUE, effort: FOLLOW_VALUE, permission: FOLLOW_VALUE })
  assert.deepEqual(sessionDraftFromConfig({ provider: '', model: '', childReasoningEffort: '', childPermissionPreset: '' }), {
    model: FOLLOW_VALUE,
    effort: FOLLOW_VALUE,
    permission: FOLLOW_VALUE,
  })
})

// ─────────────────── 交接文档列表：时间 / 会话短码 / 失败态 / 上限 ───────────────────

test('交接文档行：时间按 MM-DD HH:mm、会话短码从文件名解析、大小用 formatBytes', () => {
  const at = new Date(2026, 9, 12, 13, 30, 0).getTime()
  const row = docRowOf({ name: 'whatever.md', bytes: 8.2 * 1024, at }, '手工接力')
  assert.equal(row.when, '10-12 13:30')
  assert.equal(row.size, '8.2 KB')
  assert.equal(row.who, 'whatever · 手工接力', '文件名认不出短码时用文件名兜底')

  const named = docRowOf({ name: '2026-10-12T05-30-00-000Z-session-1b523ee9.md', bytes: 7.9 * 1024, at }, '混合模式到线')
  assert.equal(named.who, 'session-1b523ee9 · 混合模式到线', '照原型：会话短码 · 触发原因')
  assert.equal(named.reason, '混合模式到线')

  // 触发原因还没读回来（列表刚出来）：只显示短码，不显示" · undefined"。
  assert.equal(docRowOf({ name: '2026-10-12T05-30-00-000Z-session-1b523ee9.md', bytes: 1024, at }).who, 'session-1b523ee9')

  // 坏数据不许抛：时间给 —，大小给 —。
  const broken = docRowOf({ name: '', bytes: Number.NaN, at: Number.NaN })
  assert.equal(broken.when, '—')
  assert.equal(broken.size, '—')
})

test('交接文档时间格式化：列表用 MM-DD HH:mm，详情卡用 YYYY-MM-DD HH:mm', () => {
  const at = new Date(2026, 9, 12, 13, 30, 0).getTime()
  assert.equal(formatDocTime(at), '10-12 13:30')
  assert.equal(formatDocFullTime(at), '2026-10-12 13:30')
  assert.equal(formatDocTime(undefined), '—')
  assert.equal(formatDocFullTime(0), '—')
  assert.equal(detailTimeLine(at, 'session-1b523ee9'), '2026-10-12 13:30 · session-1b523ee9')
  assert.equal(detailTimeLine(at, undefined), '2026-10-12 13:30')
})

test('文件名解析：认得出宿主 `docFileName()` 的 `<ISO>-<短码>.md`，认不出不抛', () => {
  const parts = parseHandoffDocName('2026-10-12T05-30-00-000Z-session-1b523ee9.md')
  assert.equal(parts.at, Date.UTC(2026, 9, 12, 5, 30, 0, 0))
  assert.equal(parts.sessionCode, 'session-1b523ee9')
  assert.deepEqual(parseHandoffDocName('随手改的名字.md'), { at: undefined, sessionCode: '随手改的名字' })
  assert.deepEqual(parseHandoffDocName(undefined), { at: undefined, sessionCode: undefined })
})

test('触发原因：文档头部的原始代码收敛成短标签；人话也能截短', () => {
  assert.equal(shortTriggerReason('manual'), '手工接力')
  assert.equal(shortTriggerReason('session-volume'), '会话体积到线', '与宿主 lib/handoff-docs.mjs 的 REASON_LABELS 对齐')
  assert.equal(shortTriggerReason('compaction-count'), '压缩次数到线')
  assert.equal(shortTriggerReason('replace-threshold'), '替代模式到线')
  assert.equal(shortTriggerReason('会话体积到线了（12.0 MB）→ 换会话'), '会话体积到线了')
  assert.equal(shortTriggerReason(''), undefined)
  assert.equal(shortTriggerReason(undefined), undefined)

  const markdown = ['📋 会话硬切交接文档（session handoff）', '', '- 来源会话：`session-1b523ee9`', '- 触发原因：manual（{"safePoint":true}）', '', '## 任务目标'].join('\n')
  assert.equal(docTriggerReasonOf(markdown), '手工接力')
  assert.equal(docTriggerReasonOf('没有头部字段'), undefined)
  assert.equal(docTriggerReasonOf(undefined), undefined)
})

test('文档列表视图模型：正常列表按时间倒序、失败态给原因、空列表给说明', () => {
  const at = (day) => new Date(2026, 9, day, 8, 0, 0).getTime()
  const view = docListViewModel({
    result: {
      ok: true,
      value: {
        dir: '/tmp/docs',
        exists: true,
        files: [
          { name: '2026-10-11T00-00-00-000Z-session-aaa.md', bytes: 2048, at: at(11) },
          { name: '2026-10-12T00-00-00-000Z-session-bbb.md', bytes: 4096, at: at(12) },
        ],
      },
    },
    reasons: { '2026-10-12T00-00-00-000Z-session-bbb.md': '手工接力' },
  })
  assert.equal(view.ok, true)
  assert.equal(view.dir, '/tmp/docs')
  assert.equal(view.total, 2)
  assert.deepEqual(view.rows.map((row) => row.who), ['session-bbb · 手工接力', 'session-aaa'], '新的在最上面')
  assert.equal(view.empty, undefined)
  assert.equal(view.more, undefined, '没到上限就不显示"还有更早的"')

  // 宿主 2026-10-12 起直接在 files[] 里给 reason：用它，不必读正文。
  const fromHost = docListViewModel({
    result: {
      ok: true,
      value: {
        dir: '/tmp/docs',
        exists: true,
        files: [{ name: '2026-10-12T00-00-00-000Z-session-bbb.md', bytes: 4096, at: at(12), reason: '手工接力' }],
      },
    },
  })
  assert.equal(fromHost.rows[0].who, 'session-bbb · 手工接力')
  assert.equal(fromHost.rows[0].reason, '手工接力')
})

test('文档列表视图模型：目录不存在 / 一份都没有 / 读失败，三种都不是"静默变空"', () => {
  const missing = docListViewModel({ result: { ok: true, value: { dir: '/tmp/nope', exists: false, files: [] } } })
  assert.match(missing.empty, /存储目录还不存在：\/tmp\/nope/)

  const none = docListViewModel({ result: { ok: true, value: { dir: '/tmp/docs', exists: true, files: [] } } })
  assert.match(none.empty, /还没有交接文档/)

  const failed = docListViewModel({ result: { ok: false, error: 'RPC 没有返回结果' } })
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.rows, [])
  assert.match(failed.error, /读取交接文档目录失败：RPC 没有返回结果/)
})

test('文档列表视图模型：到上限时底部提示「还有 N 份更早的」（宿主给了 total 才有 N）', () => {
  const files = Array.from({ length: DOC_LIST_LIMIT }, (_, index) => ({
    name: `2026-10-12T00-00-${String(index).padStart(2, '0')}-000Z-session-${index}.md`,
    bytes: 1024,
    at: 1_700_000_000_000 + index,
  }))
  const withTotal = docListViewModel({ result: { ok: true, value: { dir: '/tmp/docs', exists: true, files, total: DOC_LIST_LIMIT + 3 } } })
  assert.equal(withTotal.more, '还有 3 份更早的 —— 点「打开存储目录」看全部')

  const withoutTotal = docListViewModel({ result: { ok: true, value: { dir: '/tmp/docs', exists: true, files } } })
  assert.equal(withoutTotal.more, '还有更早的 —— 点「打开存储目录」看全部', '宿主没给 total 时不瞎编数字')
  assert.equal(withoutTotal.total, DOC_LIST_LIMIT)
})

test('目录是空的（不是失败、是根本没数据）也要给出可解释的提示，不许静默变空', () => {
  // 2026-10-12 真机：宿主 listProviders/listModels 拿不到 ⇒ groups 与 failures 都是空数组，
  // 下拉里只剩「跟随原会话」，用户完全不知道为什么。
  const modelOptions = buildModelOptions({ catalog: { default: { provider: '', model: '' }, groups: [], failures: [] } })
  assert.deepEqual(modelOptions.groups, [])
  assert.equal(modelOptions.hints.some((h) => h.includes('没读到可用模型')), true, '模型目录空时必须说明原因')

  // 权限同理：服务在、但档位列表为空
  const permissionOptions = buildPermissionOptions({ presets: { supported: true, presets: [] } })
  assert.deepEqual(permissionOptions.options, [])
  assert.equal(
    typeof permissionOptions.hint === 'string' && permissionOptions.hint.includes('没读到可用的权限档位'),
    true,
    '权限档位空时必须说明原因',
  )

  // 反过来：真有数据时不该出现这些提示（防止提示变成噪音）
  const withData = buildModelOptions({
    catalog: {
      default: { provider: 'p', model: 'm' },
      groups: [{ id: 'p', name: '供应商', models: [{ id: 'm', name: '模型', efforts: [] }] }],
      failures: [],
    },
  })
  assert.equal(withData.hints.length, 0)
})

// ─────────────── 2026-10-14 v1.2：R1 开关 / R2 分钟数 / drain 运行期文案 ───────────────

test('buildConfigPatch：R2 分钟数留空 = 默认值；0 / 65 / 小数 / 非数被拒且文案逐字（ARB-6）', () => {
  assert.equal(buildConfigPatch({ sessionVolumeMb: '20' }).patch.subagentDrainTimeoutMin, 10)
  assert.equal(buildConfigPatch({ sessionVolumeMb: '20', subagentDrainTimeoutMin: '' }).patch.subagentDrainTimeoutMin, 10)
  assert.equal(buildConfigPatch({ sessionVolumeMb: '20', subagentDrainTimeoutMin: '30' }).patch.subagentDrainTimeoutMin, 30)
  for (const bad of ['0', '65', '-1', '10.5', 'abc', '999']) {
    const result = buildConfigPatch({ sessionVolumeMb: '20', subagentDrainTimeoutMin: bad })
    assert.equal(result.ok, false, `${bad} 必须被拒`)
    // 逐字冻结文案（ARB-6），不接受标点/连字符变体。
    assert.equal(result.error, '请输入 1–60 之间的整数（分钟）')
  }
})

test('drainDraftOf：字段缺席 / 非法值一律回落配置模块的默认值（不显示 undefined）', () => {
  assert.equal(drainDraftOf({ subagentDrainTimeoutMin: 30 }), '30')
  assert.equal(drainDraftOf({ subagentDrainTimeoutMin: null }), '10')
  assert.equal(drainDraftOf({}), '10')
  assert.equal(drainDraftOf(undefined), '10')
  assert.equal(drainDraftOf({ subagentDrainTimeoutMin: Number.NaN }), '10')
})

test('drainBannerTextOf：三条 phase 文案逐字，null / 未知 phase 不渲染', () => {
  assert.equal(
    drainBannerTextOf({ phase: 'waiting', waitedSec: 42, timeoutMin: 10, interruptedCount: 0 }),
    '等子代理交卷（已等 42 秒，最多 10 分钟）…',
  )
  assert.equal(
    drainBannerTextOf({ phase: 'interrupted', waitedSec: 600, timeoutMin: 10, interruptedCount: 2 }),
    '已打断 2 个子代理，等它们写完文档',
  )
  assert.equal(
    drainBannerTextOf({ phase: 'skipped', waitedSec: 0, timeoutMin: 10, interruptedCount: 0 }),
    '子代理收尾没做成，直接换会话',
  )
  // drain === null（v1.1 回归）与旧宿主缺席 ⇒ 什么都不渲染。
  assert.equal(drainBannerTextOf(null), undefined)
  assert.equal(drainBannerTextOf(undefined), undefined)
  assert.equal(drainBannerTextOf({ phase: 'future', waitedSec: 1, timeoutMin: 1, interruptedCount: 0 }), undefined)
})

// ─────────────── P1-3：drain 文案的本地显示 latch（2026-10-14） ───────────────

test('latchDrain：收到非空 drain 后宿主返回 null，仍继续显示到 3.5 秒', () => {
  assert.equal(DRAIN_LATCH_MS >= 3500, true, '必须 ≥3500ms（覆盖 host 的 4000ms 窗口、满足"停留 ≥3 秒"）')
  const skipped = { phase: 'skipped', waitedSec: 0, timeoutMin: 10, interruptedCount: 0 }
  const shown = latchDrain({ previous: EMPTY_DRAIN_LATCH, incoming: skipped, now: 1000 })
  assert.deepEqual(shown.value, skipped)
  assert.equal(shown.until, 1000 + DRAIN_LATCH_MS)

  // 宿主已返回 null：驻留期内继续显示
  const stillShown = latchDrain({ previous: shown, incoming: null, now: 3000 })
  assert.deepEqual(stillShown.value, skipped)
  const stillShown2 = latchDrain({ previous: stillShown, incoming: null, now: shown.until - 1 })
  assert.deepEqual(stillShown2.value, skipped)

  // 到期后才允许清空
  const cleared = latchDrain({ previous: stillShown2, incoming: null, now: shown.until })
  assert.equal(cleared.value, null)
})

test('latchDrain：从未收到过 drain ⇒ 始终不渲染（不凭空显示）', () => {
  let state = latchDrain({ previous: EMPTY_DRAIN_LATCH, incoming: null, now: 0 })
  assert.equal(state.value, null)
  state = latchDrain({ previous: state, incoming: undefined, now: 10_000 })
  assert.equal(state.value, null)
})

test('latchDrain：新状态会续期；未知 phase 当没收到（不 latch 空白）', () => {
  const waiting = { phase: 'waiting', waitedSec: 3, timeoutMin: 10, interruptedCount: 0 }
  const first = latchDrain({ previous: EMPTY_DRAIN_LATCH, incoming: waiting, now: 0 })
  const interrupted = { phase: 'interrupted', waitedSec: 10, timeoutMin: 10, interruptedCount: 2 }
  const second = latchDrain({ previous: first, incoming: interrupted, now: 1000 })
  assert.deepEqual(second.value, interrupted)
  assert.equal(second.until, 1000 + DRAIN_LATCH_MS, '每次收到非空都续期')

  const unknown = latchDrain({ previous: EMPTY_DRAIN_LATCH, incoming: { phase: 'future', waitedSec: 0, timeoutMin: 1, interruptedCount: 0 }, now: 0 })
  assert.equal(unknown.value, null, '未知 phase 渲染不出文案 ⇒ 不许 latch')
})

// ─────────────── R4（2026-10-17）：手动卡片 · 留言区 · 技能面板（纯函数） ───────────────

test('R4 insertSkillText：逐字 ` /技能名 `（前后各一空格），插到光标处', () => {
  const atEnd = insertSkillText({ note: '前面', name: 'feishu-cli' })
  assert.equal(atEnd.note, '前面 /feishu-cli ')
  const inMiddle = insertSkillText({ note: '前后', name: 'x', start: 1, end: 1 })
  assert.equal(inMiddle.note, '前 /x 后')
  assert.equal(inMiddle.caret, 5, '光标落在插入段之后')
  // 可重复插、同一技能可再插、不设上限
  const twice = insertSkillText({ note: insertSkillText({ note: '', name: 'a' }).note, name: 'a' })
  assert.equal(twice.note, ' /a  /a ')
})

test('R4 留言计数与截断：已输入 N / 500；到 500 停录并标红', () => {
  assert.equal(noteCountText(''), '已输入 0 / 500')
  assert.equal(noteCountText('abc'), '已输入 3 / 500')
  assert.equal(noteCountIsFull('x'.repeat(500)), true)
  assert.equal(noteCountIsFull('x'.repeat(499)), false)
  assert.equal(Array.from(clampNoteByCodePoints('字'.repeat(600))).length, 500)
  assert.equal(clampNoteByCodePoints('短'), '短', '不超限时逐字不变')
})

test('R4 技能过滤与分组：本地在前、市场在后；搜不到返回空', () => {
  const skills = [
    { name: 'b', displayName: 'B', description: '', group: 'market', ref: 'b' },
    { name: 'a', displayName: '本地A', description: 'x', group: 'local', ref: 'a' },
  ]
  assert.deepEqual(filterSkills(skills, '本地').map((s) => s.name), ['a'])
  assert.deepEqual(filterSkills(skills, '').length, 2, '空搜索 = 全部')
  assert.deepEqual(filterSkills(skills, 'zzz'), [])
  const groups = skillGroupsOf(skills)
  assert.deepEqual(groups.map((g) => g.label), ['本地安装', '市场安装'])
  assert.equal(skillGroupLabel('market'), '市场安装')
  assert.equal(skillGroupLabel('local'), '本地安装')
})

test('R4 pushSkillRef：去重且保持首次出现顺序', () => {
  assert.deepEqual(pushSkillRef([], 'a'), ['a'])
  assert.deepEqual(pushSkillRef(['a'], 'a'), ['a'])
  assert.deepEqual(pushSkillRef(['a'], 'b'), ['a', 'b'])
})

// ─────────────── R4 补（task-27）：卡片视觉 1:1 的纯函数 ───────────────

test('R4 补 留言框自动增高：2 行起（52px）、4 行封顶（88px）、中间按内容', () => {
  assert.equal(noteAutoGrowHeightPx(0), 52, '空/量不到 ⇒ 2 行基线')
  assert.equal(noteAutoGrowHeightPx(40), 52, '不到 2 行 ⇒ 52')
  assert.equal(noteAutoGrowHeightPx(70), 70, '2–4 行之间按内容长高')
  assert.equal(noteAutoGrowHeightPx(120), 88, '超过 4 行 ⇒ 88 封顶（内滚）')
  assert.equal(noteAutoGrowHeightPx(Number.NaN), 52)
})

test('R4 补 技能行图标：取显示名首字（按码点，空名回落「技」）', () => {
  assert.equal(skillInitialOf('高级软件开发专家团'), '高')
  assert.equal(skillInitialOf('Excel 表格处理'), 'E')
  assert.equal(skillInitialOf(''), '技', '空名字不能渲染空白方块')
  assert.equal(skillInitialOf('   '), '技')
  assert.equal(skillInitialOf('😀技能'), '😀', 'emoji 不能被劈成半个')
})

test('R4 补 文档预览：留言条在首位且内容实时跟随；空留言时没有该条、小节数联动', () => {
  const titles = ['用户需求', '方案梗概', '已完成', '涉及文件与产物', '接下来做什么']
  const empty = handoffPreviewOf({ note: '', sectionTitles: titles })
  assert.equal(empty.items.length, 7, '接手须知 + 5 个固定小节 + 用户原话')
  assert.equal(empty.items.some((item) => item.n.includes('交接人留言')), false, '空留言时不许出现 0. 交接人留言')
  assert.equal(empty.hint, '7 个小节 · 默认收起')
  assert.deepEqual(empty.items.map((item) => item.n), ['接手须知', '1. 用户需求', '2. 方案梗概', '3. 已完成', '4. 涉及文件与产物', '5. 接下来做什么', '6. 用户最近 5 轮原话'])

  const filled = handoffPreviewOf({ note: '先跑测试\n再动界面', sectionTitles: titles })
  assert.equal(filled.items.length, 8)
  assert.equal(filled.items[0].n, '接手须知', '接手须知排最上面')
  assert.equal(filled.items[1].n, '0. 交接人留言', '留言条排在接手须知之后')
  assert.equal(filled.items[1].c, '先跑测试\n再动界面', '内容实时跟随输入（逐字，含换行）')
  assert.equal(filled.hint, '8 个小节 · 默认收起')
  assert.deepEqual(filled.items.slice(1).map((item) => item.n), ['0. 交接人留言', '1. 用户需求', '2. 方案梗概', '3. 已完成', '4. 涉及文件与产物', '5. 接下来做什么', '6. 用户最近 5 轮原话'])
})


test('R4 工程提示语收进常量：客户端不再硬编码这 4 条（值逐字不变）', async () => {
  const { R4_HINTS } = await import('../lib/constants.mjs')
  assert.equal(R4_HINTS.SKILL_LOADING, '正在读取技能…')
  assert.equal(R4_HINTS.SKILL_LIST_FAILED, '读不到技能目录：')
  assert.equal(R4_HINTS.NOTE_FULL, '留言已满 500 字，插不进去了')
  assert.equal(R4_HINTS.LIST_SKILLS_UNSUPPORTED, '宿主版本较旧，没有 listSkills 这个方法')

  const dir = fileURLToPath(new URL('../src/client/', import.meta.url))
  const indexSource = await readFile(`${dir}index.ts`, 'utf8')
  // 只看代码、不看注释（注释里提到这些文案是正常的修复说明）
  const codeOnly = indexSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  for (const literal of Object.values(R4_HINTS)) {
    assert.equal(codeOnly.includes(literal), false, `客户端 index.ts 不该硬编码「${literal}」（应从 R4_HINTS 取）`)
  }
})
