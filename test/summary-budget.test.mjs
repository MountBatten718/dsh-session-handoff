// 摘要调用的"输出预算"回归（2026-10-14 真机事故）。
//
// 事故（黑匣子 handoff-trace.jsonl，2026-10-14T07:49）：
//   推理模型先把**输出预算**花在思考上，正文一个字都没写出来：
//     stage=narrate attempt=primary route=opencode-go/deepseek-v4.1-flash ms=37192 chars=0
//     error: summary output reached maxTokens 4000; high reasoning effort may have consumed the budget
//   两次尝试（primary 37s + trimmed 40s）全白烧，整篇交接文档降级成结构化拼装。
//
// 这个文件守住两件事：
//   1. 终态 `max-tokens` 必须翻译成**带数字**的可操作错误（调用方据此升级预算）；
//   2. 只有 reasoning 块、没有 text 块时，必须明确报"思考吃光预算"而不是静默当空摘要。

import test from 'node:test'
import assert from 'node:assert/strict'

import { generateSummary } from '../lib/llm.mjs'
import { setKernelLlmImporter } from '../lib/dsh-llm-bridge.mjs'

test.afterEach(() => setKernelLlmImporter(undefined))

/**
 * 造一个只实现 generateSummary 用到面的假内核（`BlockAssembler`）。
 * @param {{blocks: object[], finish: object}} shape - 装配结果与终态。
 * @returns {object} 假内核模块。
 */
function fakeKernel({ blocks, finish }) {
  return {
    BlockAssembler: class {
      constructor() {
        this.finish = finish
      }
      push() {}
      blocks() {
        return blocks
      }
    },
  }
}

/**
 * 造一个假 `ctx.llm`：`stream()` 只吐一个块，具体内容由假装配器决定。
 * @returns {object} 假 llm 服务。
 */
function fakeLlm() {
  return {
    stream: async function* stream() {
      yield { type: 'text-delta', text: 'x' }
    },
  }
}

/** 生成一次摘要（默认送一段会话记忆，走最常用的那条路径）。 */
function run(config, { blocks, finish }) {
  setKernelLlmImporter(async () => fakeKernel({ blocks, finish }))
  return generateSummary({
    llm: fakeLlm(),
    session: { id: 'session-x' },
    route: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    items: [],
    facts: '【会话目标】把硬切插件做完',
    config: { maxInputChars: 200000, reasoningEffort: 'inherit', ...config },
    signal: undefined,
  })
}

test('终态 max-tokens → 报错里必须带**真实预算数字**（调用方靠它升级）', async () => {
  await assert.rejects(
    run({ maxTokens: 4000 }, { blocks: [{ type: 'reasoning', text: '想了很久…' }], finish: { kind: 'max-tokens' } }),
    (error) => {
      assert.match(error.message, /reached maxTokens 4000/)
      return true
    },
  )
})

test('只有 reasoning、没有正文 → 明确报"思考吃光预算"，绝不静默返回空摘要', async () => {
  await assert.rejects(
    run({ maxTokens: 8000 }, { blocks: [{ type: 'reasoning', text: '想了很久…' }], finish: { kind: 'stop' } }),
    (error) => {
      assert.match(error.message, /only reasoning/)
      return true
    },
  )
})

test('正文正常 → 返回文本（回归：守卫不能把好路径也挡掉）', async () => {
  const result = await run({ maxTokens: 8000 }, {
    blocks: [{ type: 'reasoning', text: '想' }, { type: 'text', text: '## 用户需求\n把插件做完' }],
    finish: { kind: 'stop' },
  })
  assert.equal(result.text, '## 用户需求\n把插件做完')
})

test('宿主默认输出预算必须是 8000（4000 会被推理模型的思考吃光）', async () => {
  const { DEFAULTS, LIMITS } = await import('../lib/constants.mjs')
  assert.equal(DEFAULTS.MAX_TOKENS, 8000)
  assert.equal(DEFAULTS.MAX_TOKENS, LIMITS.MAX_MAX_TOKENS, '默认值就是内核允许的上限')
})
