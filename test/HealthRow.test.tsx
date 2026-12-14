// 健康度行的组件级测试（vitest + jsdom）。
//
// 为什么要有它：健康度行的轮询、代次守卫、失败提示条都发生在 React 渲染里，
// 而 `test/client-view.test.mjs` 只测纯函数、不渲染组件（此前是明确的覆盖缺口）。
// 这里补最小必要的两条：
//   1. 宿主带回来的"上次接力失败"必须真的显示在界面上（复核 P2-7 的可见性闭环）；
//   2. 没有失败时不许凭空多出一条红条。
//
// 顺带覆盖 P2-7：会话 id 匹配不到时**不许**拿别的会话的行来显示。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HealthRow } from '../src/client/index.ts'

/** 健康度行组件的属性类型（不导出类型也能取到）。 */
type HealthRowProps = Parameters<typeof HealthRow>[0]

/**
 * 造一行最小合法 DTO（形状与宿主 `buildHealthDto` 一致）。
 * @param overrides - 覆盖字段。
 * @returns DTO。
 */
function dtoOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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

/**
 * 造一个只提供 `remote.sessionHandoff.stats` 的客户端上下文。
 * @param rows - 健康度行。
 * @param errors - 宿主带回来的错误/失败说明。
 * @returns 上下文。
 */
function ctxOf(rows: unknown[], errors: Array<{ sessionId: string; message: string }>, drain: unknown = null): HealthRowProps['ctx'] {
  const payload = {
    config: {},
    rows,
    docDir: '/tmp/docs',
    docDirSource: 'dsh-home',
    decisions: [],
    errors,
    // R2（ARB-13）：默认 null（旧宿主缺席也按没在收尾处理）。
    drain,
  }
  const ctx = {
    get: (name: string) => (name === 'remote.sessionHandoff'
      ? { stats: async () => ({ ok: true, value: payload }) }
      : undefined),
  }
  return ctx as unknown as HealthRowProps['ctx']
}

afterEach(() => {
  cleanup()
})

describe('HealthRow', () => {
  it('把宿主带回来的"上次接力失败"显示在界面上（复核 P2-7）', async () => {
    const message = '上次接力没成功（注入失败）；可以点「换会话」重试'
    render(<HealthRow ctx={ctxOf([dtoOf()], [{ sessionId: 's1', message }])} sessionId="s1" />)

    await waitFor(() => {
      expect(screen.queryByText(message)).not.toBeNull()
    })
  })

  it('没有失败时不显示失败条', async () => {
    render(<HealthRow ctx={ctxOf([dtoOf()], [])} sessionId="s1" />)

    // 先等到行渲染出来（出现「换会话」按钮），确认不是因为"还没加载"才没有红条
    await waitFor(() => {
      expect(screen.queryByText('换会话')).not.toBeNull()
    })
    expect(screen.queryByText(/上次接力没成功/)).toBeNull()
  })

  it('会话 id 匹配不到时不拿别的会话的行来顶（复核 P2-7 的反例）', async () => {
    render(<HealthRow ctx={ctxOf([dtoOf({ sessionId: 'other' })], [])} sessionId="s1" />)

    await waitFor(() => {
      expect(screen.queryByText(/正在读取会话用量|读取不到会话用量/)).not.toBeNull()
    })
    // 别的会话那行不该被显示成当前会话
    expect(screen.queryByText('换会话')).toBeNull()
  })

  it('R2：drain.phase=waiting 时显示逐字进度文案（不是静态文案，N 真的在涨）', async () => {
    render(<HealthRow ctx={ctxOf([dtoOf()], [], { phase: 'waiting', waitedSec: 42, timeoutMin: 10, interruptedCount: 0 })} sessionId="s1" />)

    await waitFor(() => {
      expect(screen.queryByText('等子代理交卷（已等 42 秒，最多 10 分钟）…')).not.toBeNull()
    })
  })

  it('R2：drain.phase=interrupted / skipped 的两条文案逐字', async () => {
    const first = render(<HealthRow ctx={ctxOf([dtoOf()], [], { phase: 'interrupted', waitedSec: 600, timeoutMin: 10, interruptedCount: 2 })} sessionId="s1" />)
    await waitFor(() => {
      expect(screen.queryByText('已打断 2 个子代理，等它们写完文档')).not.toBeNull()
    })
    first.unmount()

    render(<HealthRow ctx={ctxOf([dtoOf()], [], { phase: 'skipped', waitedSec: 0, timeoutMin: 10, interruptedCount: 0 })} sessionId="s1" />)
    await waitFor(() => {
      expect(screen.queryByText('子代理收尾没做成，直接换会话')).not.toBeNull()
    })
  })

  it('R2：drain === null 时不出现任何收尾文案（与 v1.1 表现完全一致）', async () => {
    render(<HealthRow ctx={ctxOf([dtoOf()], [], null)} sessionId="s1" />)

    await waitFor(() => {
      expect(screen.queryByText('换会话')).not.toBeNull()
    })
    expect(screen.queryByText(/等子代理交卷/)).toBeNull()
    expect(screen.queryByText(/已打断/)).toBeNull()
    expect(screen.queryByText('子代理收尾没做成，直接换会话')).toBeNull()
  })

  it('老会话刚点开时：先拿不到数据，稍后自己出现（不用手点「重试」）', async () => {
    let calls = 0
    const ctx = {
      get: (name: string) => (name === 'remote.sessionHandoff'
        ? {
            stats: async () => {
              calls += 1
              // 第一次：宿主那侧还没把这个老会话注册进来 → 空列表（既不是错误、也没有数据）
              const rows = calls === 1 ? [] : [dtoOf()]
              return {
                ok: true,
                value: { config: {}, rows, docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [] },
              }
            },
          }
        : undefined),
    } as unknown as HealthRowProps['ctx']

    render(<HealthRow ctx={ctx} sessionId="s1" />)

    // 一开始是空态（就是用户截图里那个"要点重试"的样子）
    expect(screen.queryByText(/正在读取会话用量/)).not.toBeNull()

    // 关键：**不点任何按钮**，界面应该靠快轮询自己出现
    await waitFor(() => {
      expect(screen.queryByText('换会话')).not.toBeNull()
    }, { timeout: 4000 })
    expect(calls).toBeGreaterThan(1)
  })
})

// ─────────────── P1-3：drain 文案的本地显示 latch（2026-10-14） ───────────────
//
// 契约（M2 §10.3）：第三条文案「子代理收尾没做成，直接换会话」**至少渲染一次且停留 ≥3 秒**。
// host 侧 skipped 只在 wire 上驻留 4000ms，客户端轮询 3s（退避时更久）⇒ 必须靠本地 latch。

describe('HealthRow · drain latch（P1-3）', () => {
  /** 造一个"第 N 次 stats 返回不同 drain"的上下文。 */
  function ctxSeq(drainOf: (call: number) => unknown): HealthRowProps['ctx'] {
    let calls = 0
    return {
      get: (name: string) => (name === 'remote.sessionHandoff'
        ? {
            stats: async () => {
              calls += 1
              return {
                ok: true,
                value: { config: {}, rows: [dtoOf()], docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [], drain: drainOf(calls) },
              }
            },
          }
        : undefined),
    } as unknown as HealthRowProps['ctx']
  }

  /** 冲掉 stats() 的异步链（假定时器下 waitFor 不可用，手动刷微任务）。 */
  async function flush(): Promise<void> {
    for (let index = 0; index < 8; index += 1) {
      await act(async () => { await Promise.resolve() })
    }
  }

  it('收到一次 skipped 后宿主返回 null：文案仍渲染，且驻留 ≥3 秒', async () => {
    vi.useFakeTimers()
    try {
      const skipped = { phase: 'skipped', waitedSec: 0, timeoutMin: 10, interruptedCount: 0 }
      render(<HealthRow ctx={ctxSeq((call) => (call === 1 ? skipped : null))} sessionId="s1" />)
      await flush()
      expect(screen.queryByText('子代理收尾没做成，直接换会话')).not.toBeNull()

      // 推进到下一次轮询（宿主此时已返回 null）——latch 还不该放行。
      await act(async () => { vi.advanceTimersByTime(3000) })
      await flush()
      expect(screen.queryByText('子代理收尾没做成，直接换会话')).not.toBeNull()

      // 总时长越过 3.5 秒驻留下限后才允许消失。
      await act(async () => { vi.advanceTimersByTime(600) })
      await flush()
      expect(screen.queryByText('子代理收尾没做成，直接换会话')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('从未收到过 drain ⇒ 不渲染任何收尾文案（不凭空显示）', async () => {
    vi.useFakeTimers()
    try {
      render(<HealthRow ctx={ctxSeq(() => null)} sessionId="s1" />)
      await flush()
      expect(screen.queryByText('子代理收尾没做成，直接换会话')).toBeNull()
      expect(screen.queryByText(/等子代理交卷/)).toBeNull()
      expect(screen.queryByText(/已打断/)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('waiting / interrupted 行为不回归：新状态续期，文案逐字', async () => {
    vi.useFakeTimers()
    try {
      const waiting = { phase: 'waiting', waitedSec: 42, timeoutMin: 10, interruptedCount: 0 }
      const interrupted = { phase: 'interrupted', waitedSec: 600, timeoutMin: 10, interruptedCount: 2 }
      render(<HealthRow ctx={ctxSeq((call) => (call === 1 ? waiting : interrupted))} sessionId="s1" />)
      await flush()
      expect(screen.queryByText('等子代理交卷（已等 42 秒，最多 10 分钟）…')).not.toBeNull()

      await act(async () => { vi.advanceTimersByTime(3000) })
      await flush()
      expect(screen.queryByText('已打断 2 个子代理，等它们写完文档')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

// ─────────────── R4（2026-10-17）：手动换会话卡片 · 留言 · 技能面板 ───────────────

describe('HealthRow · R4 手动换会话卡片', () => {
  /** 造一个记录 RPC 调用的上下文。 */
  function cardCtx(options: { skills?: unknown[]; listSkillsError?: string } = {}) {
    const calls = { handoffNow: [] as unknown[][], listSkills: [] as unknown[][] }
    const skills = options.skills ?? [
      { name: 'alpha', displayName: '阿尔法', description: '一句话', group: 'local', ref: 'alpha' },
      { name: 'market-x', displayName: '市场X', description: '市场的一句话', group: 'market', ref: 'market-x' },
    ]
    const remote = {
      stats: async () => ({ ok: true, value: { config: {}, rows: [dtoOf()], docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [], drain: null } }),
      handoffNow: async (...args: unknown[]) => { calls.handoffNow.push(args); return { ok: true, value: { ok: true, queued: false, childSessionId: 'child-1', reason: null, error: null } } },
      listSkills: async (...args: unknown[]) => {
        calls.listSkills.push(args)
        return options.listSkillsError === undefined
          ? { ok: true, value: { skills } }
          : { ok: false, error: { message: options.listSkillsError } }
      },
    }
    const ctx = { get: (name: string) => (name === 'remote.sessionHandoff' ? remote : undefined) } as unknown as HealthRowProps['ctx']
    return { ctx, calls }
  }

  it('A1：点「换会话」只出卡片 —— 零 RPC（不调 handoffNow、不调 listSkills）', async () => {
    const { ctx, calls } = cardCtx()
    render(<HealthRow ctx={ctx} sessionId="s1" />)

    fireEvent.click(await screen.findByText('换会话'))
    await waitFor(() => {
      expect(screen.queryByText('要现在换会话吗？')).not.toBeNull()
    })
    expect(screen.queryByText('给下一个会话留一句话')).not.toBeNull()
    expect(calls.handoffNow.length).toBe(0)
    expect(calls.listSkills.length).toBe(0)
  })

  it('A1：点「取消」不换会话，草稿保留（再开卡片还在）', async () => {
    const { ctx, calls } = cardCtx()
    render(<HealthRow ctx={ctx} sessionId="s1" />)

    fireEvent.click(await screen.findByText('换会话'))
    const note = await screen.findByLabelText('给下一个会话留一句话') as HTMLTextAreaElement
    fireEvent.change(note, { target: { value: '别动界面' } })
    fireEvent.click(await screen.findByText('取消'))
    await waitFor(() => { expect(screen.queryByText('要现在换会话吗？')).toBeNull() })
    expect(calls.handoffNow.length).toBe(0)

    fireEvent.click(await screen.findByText('换会话'))
    await waitFor(() => {
      expect((screen.getByLabelText('给下一个会话留一句话') as HTMLTextAreaElement).value).toBe('别动界面')
    })
  })

  it('A2：确认时把留言原样作为第三参送 host（不 trim）', async () => {
    const { ctx, calls } = cardCtx()
    render(<HealthRow ctx={ctx} sessionId="s1" />)

    fireEvent.click(await screen.findByText('换会话'))
    fireEvent.change(await screen.findByLabelText('给下一个会话留一句话'), { target: { value: '  a  b\n\nc  ' } })
    const confirmButtons = screen.getAllByText('换会话')
    fireEvent.click(confirmButtons[confirmButtons.length - 1] as HTMLElement)
    await waitFor(() => { expect(calls.handoffNow.length).toBe(1) })
    const firstCall = calls.handoffNow[0] as unknown[]
    expect(firstCall[0]).toBe('s1')
    expect(firstCall[1]).toBe('client')
    expect((firstCall[2] as { note?: string }).note).toBe('  a  b\n\nc  ')
  })

  it('A5/A6：技能面板点一行插入逐字 ` /技能名 `、面板不关、可连点；Esc 关面板', async () => {
    const { ctx, calls } = cardCtx()
    render(<HealthRow ctx={ctx} sessionId="s1" />)

    fireEvent.click(await screen.findByText('换会话'))
    // 面板打开前不拉技能目录（零 RPC 直到用户点「技能」）
    expect(calls.listSkills.length).toBe(0)
    fireEvent.click(await screen.findByText(/技能/))
    await waitFor(() => { expect(screen.queryByText('本地安装')).not.toBeNull() })
    expect(calls.listSkills.length).toBe(1)
    expect(screen.queryByText('市场安装')).not.toBeNull()

    fireEvent.mouseDown(screen.getByText('阿尔法'))
    const note = screen.getByLabelText('给下一个会话留一句话') as HTMLTextAreaElement
    await waitFor(() => { expect(note.value).toBe(' /alpha ') })
    // 面板不关：还能接着点第二个
    expect(screen.queryByText('本地安装')).not.toBeNull()
    fireEvent.mouseDown(screen.getByText('市场X'))
    await waitFor(() => { expect(note.value).toBe(' /alpha  /market-x ') })

    // Esc 只关面板、不关卡片
    fireEvent.keyDown(screen.getByPlaceholderText('搜索技能'), { key: 'Escape' })
    await waitFor(() => { expect(screen.queryByText('本地安装')).toBeNull() })
    expect(screen.queryByText('要现在换会话吗？')).not.toBeNull()

    // 确认时把技能引用带上（只存引用）
    const confirmButtons = screen.getAllByText('换会话')
    fireEvent.click(confirmButtons[confirmButtons.length - 1] as HTMLElement)
    await waitFor(() => { expect(calls.handoffNow.length).toBe(1) })
    expect(((calls.handoffNow[0] as unknown[])[2] as { skillRefs?: string[] }).skillRefs).toEqual(['alpha', 'market-x'])
  })

  it('A5：技能目录读不到 ⇒ 面板显示错误态，不阻塞换会话', async () => {
    const { ctx } = cardCtx({ listSkillsError: 'registry absent' })
    render(<HealthRow ctx={ctx} sessionId="s1" />)

    fireEvent.click(await screen.findByText('换会话'))
    fireEvent.click(await screen.findByText(/技能/))
    await waitFor(() => { expect(screen.queryByText(/读不到技能目录/)).not.toBeNull() })
    // 卡片仍在，可直接确认
    expect(screen.queryByText('要现在换会话吗？')).not.toBeNull()
  })
})

// ─────────────── R4 补（task-27）：卡片视觉与原型 1:1 ───────────────

describe('HealthRow · R4 补 视觉对齐原型', () => {
  /** 与上组同构的最小上下文。 */
  function visualCtx() {
    const calls = { handoffNow: [] as unknown[][], listSkills: [] as unknown[][] }
    const remote = {
      stats: async () => ({ ok: true, value: { config: {}, rows: [dtoOf()], docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [], drain: null } }),
      handoffNow: async (...args: unknown[]) => { calls.handoffNow.push(args); return { ok: true, value: { ok: true, queued: false, childSessionId: 'child-1', reason: null, error: null } } },
      listSkills: async (...args: unknown[]) => {
        calls.listSkills.push(args)
        return {
          ok: true,
          value: {
            skills: [
              { name: 'alpha', displayName: '阿尔法', description: '一句话', group: 'local', ref: 'alpha' },
              { name: 'market-x', displayName: '市场X', description: '市场的一句话', group: 'market', ref: 'market-x' },
            ],
          },
        }
      },
    }
    const ctx = { get: (name: string) => (name === 'remote.sessionHandoff' ? remote : undefined) } as unknown as HealthRowProps['ctx']
    return { ctx, calls }
  }

  it('技能「星形」按钮 + 每行显示名首字图标（原型 .skill-row-ico）', async () => {
    const { ctx } = visualCtx()
    render(<HealthRow ctx={ctx} sessionId="s1" />)
    fireEvent.click(await screen.findByText('换会话'))

    const skillButton = screen.getByRole('button', { name: /技能/ })
    expect(skillButton.querySelector('svg')).not.toBeNull()

    fireEvent.click(skillButton)
    await waitFor(() => { expect(screen.queryByText('本地安装')).not.toBeNull() })
    expect(screen.queryByText('阿')).not.toBeNull()
    expect(screen.queryByText('市')).not.toBeNull()
  })

  it('留言框：rows=2，高度落在 52–88px（2 行起、4 行封顶）', async () => {
    const { ctx } = visualCtx()
    render(<HealthRow ctx={ctx} sessionId="s1" />)
    fireEvent.click(await screen.findByText('换会话'))

    const note = await screen.findByLabelText('给下一个会话留一句话') as HTMLTextAreaElement
    expect(note.getAttribute('rows')).toBe('2')
    fireEvent.change(note, { target: { value: '一\n二\n三\n四\n五\n六' } })
    await waitFor(() => {
      const height = Number.parseFloat(note.style.height === '' ? '0' : note.style.height)
      expect(height).toBeGreaterThanOrEqual(52)
      expect(height).toBeLessThanOrEqual(88)
    })
  })

  it('交接文档预览：默认收起、可展开；有留言出现 0. 交接人留言且内容实时跟随、小节数联动；空留言消失；零 RPC', async () => {
    const { ctx, calls } = visualCtx()
    render(<HealthRow ctx={ctx} sessionId="s1" />)
    fireEvent.click(await screen.findByText('换会话'))

    // 默认收起；5 个小节（无留言）
    expect(screen.queryByText('7 个小节 · 默认收起')).not.toBeNull()
    expect(screen.queryByText('0. 交接人留言')).toBeNull()
    expect(screen.queryByText('1. 用户需求')).not.toBeNull()

    // 点摘要展开
    fireEvent.click(screen.getByText('看看要交给新会话的交接文档'))
    await waitFor(() => {
      const details = screen.getByText('看看要交给新会话的交接文档').closest('details') as HTMLDetailsElement
      expect(details.open).toBe(true)
    })

    // 输入留言 ⇒ 最上面出现 0 条 + 内容实时跟随 + 6 个小节
    const note = await screen.findByLabelText('给下一个会话留一句话') as HTMLTextAreaElement
    fireEvent.change(note, { target: { value: '先跑测试' } })
    await waitFor(() => { expect(screen.queryByText('0. 交接人留言')).not.toBeNull() })
    expect(screen.queryByText('8 个小节 · 默认收起')).not.toBeNull()
    expect(screen.getAllByText('先跑测试').length).toBeGreaterThan(0)

    // 改内容 ⇒ 预览跟着变
    fireEvent.change(note, { target: { value: '改成这样' } })
    await waitFor(() => { expect(screen.getAllByText('改成这样').length).toBeGreaterThan(0) })

    // 清空 ⇒ 该条消失、回到 5 个小节
    fireEvent.change(note, { target: { value: '' } })
    await waitFor(() => { expect(screen.queryByText('0. 交接人留言')).toBeNull() })
    expect(screen.queryByText('7 个小节 · 默认收起')).not.toBeNull()

    // 预览纯视觉：全程零 RPC
    expect(calls.handoffNow.length).toBe(0)
    expect(calls.listSkills.length).toBe(0)
  })
})

// ─────────────── 2026-10-20 真机 Bug：子会话 stats 挂起 / 重试无反应 ───────────────

describe('HealthRow · stats 有界失败态与「重试」语义', () => {
  it('超时给出可解释失败态；「重试」连点不叠加请求，超时后重试能真的重新发起并显示', async () => {
    let mode: 'hang' | 'ok' = 'hang'
    let calls = 0
    const remote = {
      stats: async () => {
        calls += 1
        if (mode === 'hang') return new Promise(() => {}) // 宿主对子会话永不返回（既不 resolve 也不 reject）
        return { ok: true, value: { config: {}, rows: [dtoOf()], docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [], drain: null } }
      },
      handoffNow: async () => ({ ok: true, value: { ok: true, queued: false, childSessionId: 'c', reason: null, error: null } }),
    }
    const ctx = { get: (name: string) => (name === 'remote.sessionHandoff' ? remote : undefined) } as unknown as HealthRowProps['ctx']

    render(<HealthRow ctx={ctx} sessionId="s1" statsTimeoutMs={40} />)

    // 初始：正在读取
    await waitFor(() => { expect(screen.queryByText('正在读取会话用量…')).not.toBeNull() })

    // 在途时连点「重试」⇒ 不叠加请求（仍只有最初那 1 次）
    const retry = screen.getByText('重试')
    fireEvent.click(retry)
    fireEvent.click(retry)
    fireEvent.click(retry)
    expect(calls).toBe(1)

    // 超时后：可解释失败态（不是永远转圈），且仍可重试
    await waitFor(() => { expect(screen.queryByText(/秒内没读出来会话用量/)).not.toBeNull() }, { timeout: 2000 })
    expect(screen.queryByText('重试')).not.toBeNull()

    // 宿主恢复正常后点「重试」⇒ 真的重新发起、界面切到健康度行
    mode = 'ok'
    fireEvent.click(screen.getByText('重试'))
    await waitFor(() => { expect(screen.queryByText('换会话')).not.toBeNull() }, { timeout: 3000 })
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText(/秒内没读出来会话用量/)).toBeNull()
  })
})

// ─────────────── R6（2026-10-20 止血）：子代理会话禁止手动换会话 ───────────────

describe('HealthRow · R6 子代理会话守卫', () => {
  /** 造一个带 `subagent` 标记的上下文。 */
  function guardCtx(subagent: boolean) {
    const calls = { handoffNow: 0 }
    const remote = {
      stats: async () => ({ ok: true, value: { config: {}, rows: [dtoOf({ subagent })], docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [], drain: null } }),
      handoffNow: async () => { calls.handoffNow += 1; return { ok: true, value: { ok: true, queued: false, childSessionId: 'c', reason: null, error: null } } },
    }
    const ctx = { get: (name: string) => (name === 'remote.sessionHandoff' ? remote : undefined) } as unknown as HealthRowProps['ctx']
    return { ctx, calls }
  }

  it('子代理会话：「换会话」置灰 + 逐字悬停提示 + 点击不发 RPC；健康度数字照常显示', async () => {
    const { ctx, calls } = guardCtx(true)
    render(<HealthRow ctx={ctx} sessionId="s1" />)

    const button = await screen.findByText('换会话') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(button.getAttribute('title')).toBe('子代理会话不参与会话接力，请在主会话里操作。')

    fireEvent.click(button)
    expect(calls.handoffNow).toBe(0)
    // 健康度照常显示（不因禁用而变成空态）：aria-label 里有结论
    await waitFor(() => { expect(document.querySelector('[aria-label*="上下文占用"]')).not.toBeNull() })
  })

  it('事故回归：宿主没给 subagent 字段（旧版本）⇒ 按钮必须可用（字段缺失 ≠ 子代理）', async () => {
    const remote = {
      stats: async () => ({ ok: true, value: { config: {}, rows: [dtoOf()], docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [], drain: null } }),
      handoffNow: async () => ({ ok: true, value: { ok: true, queued: false, childSessionId: 'c', reason: null, error: null } }),
    }
    const ctx = { get: (name: string) => (name === 'remote.sessionHandoff' ? remote : undefined) } as unknown as HealthRowProps['ctx']
    render(<HealthRow ctx={ctx} sessionId="s1" />)
    const button = await screen.findByText('换会话') as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('title')).toBe('手工换会话（优先级最高）')
  })

  it('普通会话零回归：「换会话」可用，点击照常出卡片、不发 RPC', async () => {
    const { ctx, calls } = guardCtx(false)
    render(<HealthRow ctx={ctx} sessionId="s1" />)

    const button = await screen.findByText('换会话') as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('title')).toBe('手工换会话（优先级最高）')
    fireEvent.click(button)
    await waitFor(() => { expect(screen.queryByText('要现在换会话吗？')).not.toBeNull() })
    expect(calls.handoffNow).toBe(0)
  })
})
