// 交接模板（2026-11-11）：用户可改的提示词 + **兜底**行为回归。
//
// 用户要求：设置页能改交接模板并保存；但用户没设置时功能必须照常——
// 也就是"空 / 纯空白"一律回落到内置提示词，绝不能把提示词送成空串导致模型没有指令。
// 这个文件守住三件事：
//   1. 内置模板只有**一份**（设置页展示/填入的与宿主兜底的是同一份文本）；
//   2. `effectiveHandoffTemplate` 的空值口径一致；
//   3. `generateSummary` 在 system 为空 / 缺失 / 纯空白时**一定**回落到内置提示。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { setKernelLlmImporter } from '../lib/dsh-llm-bridge.mjs'
import { generateSummary, HANDOFF_SYSTEM_PROMPT } from '../lib/llm.mjs'
import { HANDOFF_NARRATIVE_PROMPT } from '../lib/handoff-doc.mjs'
import { HANDOFF_TEMPLATE_DEFAULT, HANDOFF_TEMPLATE_VERSION, effectiveHandoffTemplate, templateUpgradePatch } from '../lib/handoff-template.mjs'
import { HANDOFF_DOC_SECTION_TITLES } from '../lib/constants.mjs'
import { buildHandoffDocument } from '../lib/handoff-exec.mjs'

test.afterEach(() => setKernelLlmImporter(undefined))

/** 假内核装配器：只实现 generateSummary 真正调用的面。 */
function fakeKernel() {
  return {
    BlockAssembler: class {
      push() {}
      blocks() {
        return [{ type: 'text', text: '## 用户需求\n把设置页加个交接模板。' }]
      }

      get finish() {
        return { kind: 'stop' }
      }
    },
  }
}

/**
 * 造一个假 `ctx.llm`，顺便把 `stream(options)` 收到的 options 记下来（看 system 用）。
 * @param {{options?: object}} capture - 捕获对象。
 * @returns {object} 假 llm 服务。
 */
function fakeLlm(capture) {
  return {
    stream: async function* stream(options) {
      capture.options = options
      yield { type: 'text-delta', text: 'x' }
    },
  }
}

/**
 * 跑一次摘要调用（system 由 config 决定）。
 * @param {object} config - 额外 config。
 * @returns {Promise<{options: object}>} 捕获到的调用参数。
 */
async function summarize(config) {
  setKernelLlmImporter(async () => fakeKernel())
  const capture = {}
  await generateSummary({
    llm: fakeLlm(capture),
    session: { id: 'session-x' },
    route: { provider: 'p', model: 'm' },
    items: [],
    facts: '【会话目标】测试交接模板兜底',
    config: { maxInputChars: 200000, maxTokens: 8000, reasoningEffort: 'inherit', ...config },
    signal: undefined,
  })
  return capture
}

test('内置模板只有一份：设置页展示的 HANDOFF_TEMPLATE_DEFAULT 就是自动硬切用的提示词', () => {
  assert.equal(HANDOFF_NARRATIVE_PROMPT, HANDOFF_TEMPLATE_DEFAULT, '两处各抄一份迟早漂移')
  for (const title of HANDOFF_DOC_SECTION_TITLES) {
    assert.ok(HANDOFF_TEMPLATE_DEFAULT.includes(`## ${title}`), `内置模板必须含 "## ${title}"（否则解析不到小节）`)
  }
})

test('effectiveHandoffTemplate：非字符串 / 空串 / 纯空白 = 没设置（undefined）', () => {
  assert.equal(effectiveHandoffTemplate(undefined), undefined)
  assert.equal(effectiveHandoffTemplate(null), undefined)
  assert.equal(effectiveHandoffTemplate(''), undefined)
  assert.equal(effectiveHandoffTemplate('   \n\t '), undefined)
  assert.equal(effectiveHandoffTemplate(123), undefined, '类型错也不该在这里抛错：按没设置兜底')
})

test('effectiveHandoffTemplate：非空模板原样返回（不 trim 用户内容）', () => {
  const custom = '  只输出三小节。\\n'
  assert.equal(effectiveHandoffTemplate(custom), custom)
})

test('generateSummary 兜底：没设置 system / 空串 / 纯空白 → 内置 HANDOFF_SYSTEM_PROMPT（手动 /handoff 路径不变）', async () => {
  for (const config of [{}, { system: '' }, { system: '   \n ' }, { system: undefined }]) {
    const { options } = await summarize(config)
    assert.equal(options.system, HANDOFF_SYSTEM_PROMPT, `${JSON.stringify(config)} 时必须回落到内置提示`)
  }
})

test('generateSummary：用户保存了模板 → 原样用用户的（不再拼内置提示）', async () => {
  const custom = '照我的模板写交接文档，只保留 5 个小节标题。'
  const { options } = await summarize({ system: custom })
  assert.equal(options.system, custom)
})

test('接线守卫：自动硬切与手动 /handoff 都必须走「用户模板优先、内置兜底」', async () => {
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  assert.match(
    source,
    /system: effectiveHandoffTemplate\(cfg\.handoffTemplate\) \?\? HANDOFF_NARRATIVE_PROMPT/,
    '自动硬切路径必须「用户模板优先、没设置回落内置」',
  )
  assert.match(
    source,
    /system: effectiveHandoffTemplate\(resolved\.handoffTemplate\)/,
    '手动 /handoff 路径也必须带上用户模板（空时 generateSummary 内部兜底）',
  )
})

test('降级回归：用户模板写成自由文本（没有 5 个 ## 标题）时，自动硬切仍产出可用的交接文档', () => {
  const events = [
    { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '把设置页加个交接模板' }] } },
    { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: '在做。' }] } } },
    { type: 'todo/write', seq: 3, time: 3, data: { todos: [{ content: '写配置面', status: 'completed' }, { content: '写设置页', status: 'pending' }] } },
  ]
  for (const narrative of ['这是用户自己的模板，只写了一句话，没有任何小节标题。', undefined]) {
    const built = buildHandoffDocument({
      meta: { fromSession: 'session-origin', cwd: '/tmp/work' },
      events,
      sessionId: 'session-origin',
      narrative,
      summaryFailed: narrative === undefined,
    })
    assert.equal(built.ok, true, `narrative=${String(narrative)} 时必须降级成功，而不是报错`)
    for (const title of HANDOFF_DOC_SECTION_TITLES) {
      assert.ok(built.doc.includes(`## ${title}`), `降级后仍要有 "## ${title}"`)
    }
  }
})

test('接线守卫：手动 /handoff 的命令处理器必须读**运行期**配置（设置页保存后立即生效）', async () => {
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  assert.match(source, /handleHandoff\(invocation, \{ ctx, logger, resolved: live, persistDoc \}\)/,
    '传加载期快照会导致设置页保存的模板对手动 /handoff 不生效')
})

test('默认模板写明「用户最近 5 轮原话由插件确定性补上」', () => {
  assert.match(HANDOFF_TEMPLATE_DEFAULT, /用户最近 5 轮原话/)
  assert.match(HANDOFF_TEMPLATE_DEFAULT, /确定性补上/)
  assert.match(HANDOFF_TEMPLATE_DEFAULT, /不要重复/)
})


test('模板单一来源：版本不一致 → 用新默认覆盖旧模板（用户改过的也覆盖）', () => {
  const patch = templateUpgradePatch({ version: 'old-version', template: '用户改过的旧模板' })
  assert.deepEqual(patch, {
    handoffTemplate: HANDOFF_TEMPLATE_DEFAULT,
    handoffTemplateVersion: HANDOFF_TEMPLATE_VERSION,
  })
})

test('模板单一来源：版本一致 → 不动（保留用户当前内容）', () => {
  assert.equal(templateUpgradePatch({ version: HANDOFF_TEMPLATE_VERSION, template: '用户改过的模板' }), undefined)
  assert.equal(templateUpgradePatch({ version: HANDOFF_TEMPLATE_VERSION, template: '' }), undefined)
})

test('模板单一来源：旧配置没有版本号 → 视为需要升级', () => {
  const patch = templateUpgradePatch({ version: '', template: '' })
  assert.equal(patch?.handoffTemplateVersion, HANDOFF_TEMPLATE_VERSION)
})
