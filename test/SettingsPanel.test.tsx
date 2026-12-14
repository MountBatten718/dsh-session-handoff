// 设置页（S1）的组件级测试（vitest + jsdom）。
//
// 为什么要有它：本轮新增的三块（新会话三项下拉 / 「完全权限」确认弹窗 / 交接文档列表）
// 都是**渲染里才成立**的行为，`test/client-view.test.mjs` 只覆盖纯函数：
//   1. 三项下拉的文案与「跟随原会话」默认值要逐字照原型；
//   2. 选「完全权限」必须先弹确认、**取消要回退到之前的选项**、确认才落地；
//   3. 「查看已有交接文档」默认收起、点开出列表、点某一行展开全文。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SettingsPanel } from '../src/client/index.ts'
import { HANDOFF_TEMPLATE_DEFAULT } from '../lib/handoff-template.mjs'

/** 设置页组件的属性类型（不导出类型也能取到）。 */
type SettingsPanelProps = Parameters<typeof SettingsPanel>[0]

/** 造一份宿主 config（键名与 `ConfigPayload` 一致）。 */
function configOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    autoMode: 'hybrid',
    autoPromptLevel: 'confirm',
    summaryMode: 'brief',
    sessionVolumeBytes: 20 * 1024 * 1024,
    compactionCountTrigger: null,
    confirmTimeoutMs: 30_000,
    askRearmPercent: 50,
    handoffDocPersist: true,
    decisionLogEnabled: true,
    provider: '',
    model: '',
    childReasoningEffort: '',
    childPermissionPreset: '',
    // 2026-10-14 v1.2：R1 开关 / R2 分钟数。
    childPlanFirst: true,
    subagentDrainTimeoutMin: 10,
    // 2026-11-11：交接模板（空串 = 用内置模板兜底）。
    handoffTemplate: '',
    ...overrides,
  }
}

/** 造一份模型目录（形状与宿主 `listModelCatalog()` 一致）。 */
function catalogOf() {
  return {
    default: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' },
    groups: [
      {
        id: 'deepseek-official',
        name: 'DeepSeek 官方',
        models: [
          { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
          { id: 'deepseek-v4.1', name: 'DeepSeek-V4.1', efforts: [{ id: 'low', name: 'Low' }, { id: 'max', name: 'Max' }] },
        ],
      },
    ],
    failures: [],
  }
}

/**
 * 造一个假的客户端上下文（只实现设置页真正用到的那几个远程方法）。
 * @param config - 宿主 config。
 * @param update - `updateConfig` 的替身。
 * @returns 上下文。
 */
function ctxOf(config: Record<string, unknown>, update: (patch: Record<string, unknown>) => Promise<unknown>): SettingsPanelProps['ctx'] {
  const remote = {
    stats: async () => ({
      ok: true,
      value: { config, rows: [], docDir: '/tmp/docs', docDirSource: 'dsh-home', decisions: [], errors: [] },
    }),
    updateConfig: update,
    listModelCatalog: async () => ({ ok: true, value: catalogOf() }),
    listPermissionPresets: async () => ({
      ok: true,
      value: { supported: true, presets: [{ id: 'read-only', name: 'RO' }, { id: 'workspace-write', name: 'WW' }, { id: 'danger-full-access', name: 'DFA' }] },
    }),
    listHandoffDocs: async () => ({
      ok: true,
      value: {
        dir: '/tmp/docs',
        exists: true,
        files: [
          // 宿主 2026-10-12 起直接在 files[] 里给触发原因短标签
          { name: '2026-10-12T05-30-00-000Z-session-1b523ee9.md', path: '/tmp/docs/a.md', bytes: 8.2 * 1024, at: new Date(2026, 9, 12, 13, 30).getTime(), reason: '手工接力' },
          { name: '2026-10-11T03-02-00-000Z-session-58aa65c8.md', path: '/tmp/docs/b.md', bytes: 7.9 * 1024, at: new Date(2026, 9, 11, 11, 2).getTime() },
        ],
      },
    }),
    readHandoffDoc: async (name?: string) => ({
      ok: true,
      value: { found: true, name: name ?? null, path: '/tmp/docs/a.md', content: '📋 会话硬切交接文档（session handoff）\n\n- 触发原因：manual\n\n## 任务目标\n把设置页改好。\n' },
    }),
  }
  return { get: (name: string) => (name === 'remote.sessionHandoff' ? remote : undefined) } as unknown as SettingsPanelProps['ctx']
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SettingsPanel · 新会话用什么样的', () => {
  it('文案逐字照原型：卡片标题 / 说明 / 三行标题与辅助说明 / 底部提示', async () => {
    render(<SettingsPanel ctx={ctxOf(configOf(), async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))} />)

    await waitFor(() => {
      expect(screen.queryByText('新会话用什么样的')).not.toBeNull()
    })
    expect(screen.queryByText('新会话模型')).not.toBeNull()
    expect(screen.queryByText('推理强度')).not.toBeNull()
    expect(screen.queryByText('新会话的工作权限')).not.toBeNull()
    expect(screen.queryByText(/第一项是「跟随原会话」/)).not.toBeNull()
    expect(screen.queryByText(/选项跟着上面的模型变/)).not.toBeNull()
    expect(screen.queryByText(/选「完全权限」时会弹一次确认/)).not.toBeNull()
    expect(screen.queryByText(/只影响新开出来的会话/)).not.toBeNull()
  })

  it('模型下拉第一项是「跟随原会话（当前模型）」，三个下拉默认都选跟随（不碰宿主 = 行为与现在一致）', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const model = await screen.findByLabelText('新会话模型') as HTMLSelectElement
    await waitFor(() => {
      expect((model.options[0] as HTMLOptionElement).textContent).toBe('跟随原会话（DeepSeek-V4.1-Flash）')
    })
    expect(model.value).toBe('follow')
    expect((screen.getByLabelText('推理强度') as HTMLSelectElement).value).toBe('follow')
    expect((screen.getByLabelText('新会话的工作权限') as HTMLSelectElement).value).toBe('follow')
    // 默认什么都没改 ⇒ 一个 patch 都不该发（这正是"与现在完全一致"的含义）
    expect(update).not.toHaveBeenCalled()
  })

  it('选中具体模型：provider 与 model 一起送；推理强度档位跟着这个模型变', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const model = await screen.findByLabelText('新会话模型') as HTMLSelectElement
    await waitFor(() => {
      expect(model.querySelector('optgroup')).not.toBeNull()
    })
    fireEvent.change(model, { target: { value: 'deepseek-official|deepseek-v4.1' } })

    await waitFor(() => {
      expect(update).toHaveBeenCalledWith({ provider: 'deepseek-official', model: 'deepseek-v4.1' })
    })
    const effort = await screen.findByLabelText('推理强度') as HTMLSelectElement
    await waitFor(() => {
      expect([...effort.options].map((option) => option.value)).toEqual(['follow', 'low', 'max'])
    })
  })

  it('模型选「跟随原会话」时：推理强度的自定义档位**照样可选、选了就发出去**（照原型 #effortSelect，没有 disabled）', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const effort = await screen.findByLabelText('推理强度') as HTMLSelectElement
    await waitFor(() => {
      expect([...effort.options].length).toBeGreaterThan(1)
    })
    const custom = [...effort.options].filter((option) => option.value !== 'follow')
    expect(custom.length).toBeGreaterThan(0)
    // 旧实现断言这里是 true；但原型 #effortSelect 四个 option 都没有 disabled，宿主也支持独立指定档位。
    expect(custom.every((option) => option.disabled)).toBe(false)

    // 真的选得动：选 High 要把 childReasoningEffort 发出去（模型仍留「跟随原会话」）
    fireEvent.change(effort, { target: { value: 'high' } })
    await waitFor(() => {
      expect(update).toHaveBeenCalledWith({ childReasoningEffort: 'high' })
    })
  })
})

describe('SettingsPanel · 「完全权限」确认弹窗', () => {
  it('选到完全权限先弹确认（不落地）；取消 → 回退到之前的选项、什么也不发', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const perm = await screen.findByLabelText('新会话的工作权限') as HTMLSelectElement
    await waitFor(() => {
      expect([...perm.options].map((option) => option.value)).toEqual(['follow', 'read-only', 'workspace-write', 'danger-full-access'])
    })
    fireEvent.change(perm, { target: { value: 'danger-full-access' } })

    // 弹窗文案逐字照原型
    await waitFor(() => {
      expect(screen.queryByText('给新会话「完全权限」？')).not.toBeNull()
    })
    expect(screen.queryByText('取消')).not.toBeNull()
    expect(screen.queryByText('我了解，用完全权限')).not.toBeNull()
    expect(update).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText('取消'))
    await waitFor(() => {
      expect(screen.queryByText('给新会话「完全权限」？')).toBeNull()
    })
    // 回退：下拉还是之前那个选项（follow），且没有任何请求发出去
    expect((screen.getByLabelText('新会话的工作权限') as HTMLSelectElement).value).toBe('follow')
    expect(update).not.toHaveBeenCalled()
  })

  it('点「我了解，用完全权限」才落地（childPermissionPreset 送 danger-full-access）', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ childPermissionPreset: 'danger-full-access' }) } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const perm = await screen.findByLabelText('新会话的工作权限') as HTMLSelectElement
    await waitFor(() => {
      expect([...perm.options].map((option) => option.value)).toContain('danger-full-access')
    })
    fireEvent.change(perm, { target: { value: 'danger-full-access' } })
    fireEvent.click(await screen.findByText('我了解，用完全权限'))

    await waitFor(() => {
      expect(update).toHaveBeenCalledWith({ childPermissionPreset: 'danger-full-access' })
    })
  })
})

describe('SettingsPanel · 交接文档列表', () => {
  it('「已有交接文档 共 N 份」+ 两个按钮；默认收起，点开才出行', async () => {
    render(<SettingsPanel ctx={ctxOf(configOf(), async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))} />)

    await waitFor(() => {
      expect(screen.queryByText(/共 2 份/)).not.toBeNull()
    })
    expect(screen.queryByText('查看已有交接文档')).not.toBeNull()
    expect(screen.queryByText('打开存储目录')).not.toBeNull()
    // 默认收起：行的时间/短码一个都不该在
    expect(screen.queryByText('session-1b523ee9 · 手工接力')).toBeNull()

    fireEvent.click(screen.getByText('查看已有交接文档'))
    await waitFor(() => {
      expect(screen.queryByText('10-12 13:30')).not.toBeNull()
    })
    // 会话短码 + 触发原因（触发原因来自文档正文头部，读回来之后补上）
    await waitFor(() => {
      expect(screen.queryByText('session-1b523ee9 · 手工接力')).not.toBeNull()
    })
    expect(screen.queryByText('8.2 KB')).not.toBeNull()
  })

  it('点某一行 → 下方展开这一份全文（文档卡片）', async () => {
    render(<SettingsPanel ctx={ctxOf(configOf(), async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))} />)

    fireEvent.click(await screen.findByText('查看已有交接文档'))
    const row = await screen.findByText('session-1b523ee9 · 手工接力')
    fireEvent.click(row)

    await waitFor(() => {
      expect(screen.queryByText('会话硬切交接文档（session handoff）')).not.toBeNull()
    })
    expect(screen.queryByText(/把设置页改好/)).not.toBeNull()
    // 详情卡的时间行：YYYY-MM-DD HH:mm · 会话短码
    expect(screen.queryByText('2026-10-12 13:30 · session-1b523ee9')).not.toBeNull()
  })
})

describe('SettingsPanel · R1/R2 新增两行（2026-10-14 v1.2）', () => {
  it('两行文案逐字照原型：行标题 / 辅助说明 / 开关右侧文字 / 分钟单位', async () => {
    render(<SettingsPanel ctx={ctxOf(configOf(), async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))} />)

    await waitFor(() => {
      expect(screen.queryByText('新会话先提交计划')).not.toBeNull()
    })
    expect(screen.queryByText('换会话前，等子代理交卷的最长时间')).not.toBeNull()
    expect(screen.queryByText('读完交接文档后先给计划，确认后再动手。')).not.toBeNull()
    expect(screen.queryByText(/先请子代理收尾、写它自己的交接文档/)).not.toBeNull()
    // 开关右侧文字：开 = 已开启（页面上其它开关也有同样文字，这里只要求出现）
    expect(screen.queryAllByText('已开启').length).toBeGreaterThan(0)
    expect((screen.getByLabelText('新会话先提交计划') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true')
    // R2 数字框：默认 10 + 单位「分钟」
    const drain = screen.getByLabelText('换会话前，等子代理交卷的最长时间') as HTMLInputElement
    expect(drain.value).toBe('10')
    expect(drain.min).toBe('1')
    expect(drain.max).toBe('60')
  })

  it('R1：开关即时写入 childPlanFirst（关 = 已关闭）', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ childPlanFirst: false }) } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const planSwitch = await screen.findByLabelText('新会话先提交计划')
    fireEvent.click(planSwitch)

    await waitFor(() => {
      expect(update).toHaveBeenCalledWith({ childPlanFirst: false })
    })
  })

  it('R2：改分钟数点「保存这几项」→ 送 subagentDrainTimeoutMin', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ subagentDrainTimeoutMin: 30 }) } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const drain = await screen.findByLabelText('换会话前，等子代理交卷的最长时间') as HTMLInputElement
    fireEvent.change(drain, { target: { value: '30' } })
    fireEvent.click(await screen.findByText('保存这几项'))

    await waitFor(() => {
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ subagentDrainTimeoutMin: 30 }))
    })
  })

  it('R2：0 / 65 被前端挡住并给出逐字文案（ARB-6），不往宿主送', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const drain = await screen.findByLabelText('换会话前，等子代理交卷的最长时间') as HTMLInputElement
    fireEvent.change(drain, { target: { value: '65' } })
    fireEvent.click(await screen.findByText('保存这几项'))

    await waitFor(() => {
      expect(screen.queryByText('请输入 1–60 之间的整数（分钟）')).not.toBeNull()
    })
    expect(update).not.toHaveBeenCalled()
  })
})

describe('SettingsPanel · 交接模板（2026-11-11）', () => {
  it('模块在：文本域**显示当前生效的内置模板**（不是空框），并标明兜底状态', async () => {
    render(<SettingsPanel ctx={ctxOf(configOf(), async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))} />)

    await screen.findByText('交接模板')
    const input = screen.getByLabelText('交接模板') as HTMLTextAreaElement
    expect(input.value).toBe(HANDOFF_TEMPLATE_DEFAULT)
    expect(input.value).toContain('## 用户需求')
    expect(screen.queryByText(/当前：默认模板/)).not.toBeNull()
    expect(screen.queryByText(/模板只有这一份/)).not.toBeNull()
  })

  it('已保存自定义模板时：文本域显示它（持久化展示最新生效的那份）', async () => {
    render(<SettingsPanel ctx={ctxOf(configOf({ handoffTemplate: '旧模板内容' }), async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ handoffTemplate: '旧模板内容' }) } }))} />)

    const input = await screen.findByLabelText('交接模板') as HTMLTextAreaElement
    await waitFor(() => { expect(input.value).toBe('旧模板内容') })
    expect(screen.queryByText(/当前：你保存的模板/)).not.toBeNull()
  })

  it('保存：把用户写的模板原样送给宿主', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ handoffTemplate: '只输出三小节。' }) } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const input = await screen.findByLabelText('交接模板') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '只输出三小节。' } })
    fireEvent.click(screen.getByText('保存模板'))

    await waitFor(() => {
      expect(update).toHaveBeenCalledWith({ handoffTemplate: '只输出三小节。' })
    })
  })

  it('重置为默认：立即把默认模板写回配置', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ handoffTemplate: '' }) } }))
    render(<SettingsPanel ctx={ctxOf(configOf({ handoffTemplate: '旧模板' }), update)} />)

    await screen.findByText(/当前：你保存的模板/)
    fireEvent.click(screen.getByText('重置为默认'))

    await waitFor(() => {
      expect(update).toHaveBeenCalledWith({ handoffTemplate: HANDOFF_TEMPLATE_DEFAULT })
    })
  })

  it('保存模板时，不会把别的还没保存的数字输入冲掉（2026-11-11 复核 P2-4）', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ handoffTemplate: '新模板' }) } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const mb = await screen.findByLabelText('会话体积阈值') as HTMLInputElement
    fireEvent.change(mb, { target: { value: '30' } })
    const template = screen.getByLabelText('交接模板') as HTMLTextAreaElement
    fireEvent.change(template, { target: { value: '新模板' } })
    fireEvent.click(screen.getByText('保存模板'))

    await waitFor(() => { expect(update).toHaveBeenCalledWith({ handoffTemplate: '新模板' }) })
    // 体积 30 是用户先改、还没点「保存这几项」的草稿，保存模板不能把它冲回 20。
    await waitFor(() => { expect(mb.value).toBe('30') })
  })

  it('模板还没保存时，点别的开关不会把正在写的模板冲掉', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    const input = await screen.findByLabelText('交接模板') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '我正在写的模板' } })
    fireEvent.click(screen.getByLabelText('启用会话接力'))

    await waitFor(() => { expect(update).toHaveBeenCalled() })
    // 其它控件保存成功后，host 返回的 config 里没有这段文字——但它是用户没保存的草稿，不能被冲掉。
    await waitFor(() => { expect(input.value).toBe('我正在写的模板') })
  })

  it('保存默认模板：把默认模板原文写回配置（单一模板）', async () => {
    const update = vi.fn(async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf({ handoffTemplate: '' }) } }))
    render(<SettingsPanel ctx={ctxOf(configOf(), update)} />)

    await screen.findByLabelText('交接模板')
    fireEvent.click(screen.getByText('保存模板'))

    await waitFor(() => { expect(update).toHaveBeenCalledWith({ handoffTemplate: HANDOFF_TEMPLATE_DEFAULT }) })
  })

  it('「查看默认模板」能展开原文', async () => {
    render(<SettingsPanel ctx={ctxOf(configOf(), async () => ({ ok: true, value: { ok: true, error: null, rejected: [], config: configOf() } }))} />)
    await screen.findByText('交接模板')
    fireEvent.click(screen.getByText('查看默认模板'))
    await waitFor(() => {
      const preview = document.querySelector('.dsh-handoff-doc-preview')
      expect(preview?.textContent).toContain('## 接下来做什么')
    })
  })
})
