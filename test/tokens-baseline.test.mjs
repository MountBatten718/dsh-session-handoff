// 设计令牌基线校验（从 spec-conformance.test.mjs 拆出来，2026-10-12 独立复核 P2-6）。
//
// 为什么必须单独一个文件：`spec-conformance.test.mjs` 在**模块顶层**调用
// `resolveDshKernelScope()`（它要探测本机 DSH 安装包），因此在没有装 DSH 的机器/CI 上
// 必然抛错 ⇒ 那个文件被 `test:ci` 排除。而"令牌副本是否漂移"这条**根本不需要 DSH**，
// 留在里面等于"恒跑"只在本机成立、CI 上仍会漏 —— 那正是 P1-10 要消灭的假绿。
//
// 本文件零宿主依赖：任何机器、任何 CI 上都能跑；改坏 `lib/client/tokens.css` 必红。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const TOKENS_COPY = fileURLToPath(new URL('../lib/client/tokens.css', import.meta.url))
/** 仓库内基线快照：真源 `_shared/prism.css` 的原样副本，保证"改坏即红"在任何机器上都成立。 */
const TOKENS_BASELINE = fileURLToPath(new URL('./fixtures/prism-source.css', import.meta.url))

/**
 * 解析设计令牌真源 `_shared/prism.css`（可移植解析，收敛在这一个小函数里）。
 *
 * 优先级：① 环境变量 `HANDOFF_TOKENS_SOURCE` → ② 相对本仓库的候选路径
 * （文档目录与本仓库同处 `<...>/projects/` 下时命中）→ ③ 无。
 * **刻意不写死本机绝对路径**：写死正是 P1-10 假绿的根因。
 * 一个候选都不存在时返回 null：只跳过"与真源比对"这一步；仓库内基线比对恒跑。
 *
 * @returns {string|null} 真源绝对路径；未探测到时为 null。
 */
function resolveTokensSource() {
  const candidates = [
    process.env.HANDOFF_TOKENS_SOURCE,
    fileURLToPath(new URL('../../../DSH会话硬切插件/产品与开发文档/模块化文档四件套/_shared/prism.css', import.meta.url)),
  ]
  return candidates.find((candidate) => typeof candidate === 'string' && candidate.length > 0 && existsSync(candidate)) ?? null
}

/**
 * 算文件 md5。
 * @param {string} path - 路径。
 * @returns {Promise<string>} md5。
 */
async function md5Of(path) {
  return createHash('md5').update(await readFile(path)).digest('hex')
}

test('令牌副本与仓库内基线 test/fixtures/prism-source.css **逐字一致**（md5 + 逐字节；任何机器/CI 都跑，改坏 tokens.css 必红）', async () => {
  assert.equal(existsSync(TOKENS_BASELINE), true, `缺少仓库内基线快照：${TOKENS_BASELINE}（应从设计文档的 _shared/prism.css 原样复制）`)
  const copy = await readFile(TOKENS_COPY)
  const baseline = await readFile(TOKENS_BASELINE)
  assert.equal(await md5Of(TOKENS_COPY), await md5Of(TOKENS_BASELINE), 'md5 不一致：lib/client/tokens.css 已偏离基线快照')
  assert.equal(copy.equals(baseline), true, `逐字节不一致：tokens.css=${copy.length} 字节，基线=${baseline.length} 字节`)
})

test('【源文件比对（可选）】令牌副本与设计文档真源 prism.css 逐字一致（真源探测不到时只跳过本条的源文件比对；基线比对已在上一条执行）', async (t) => {
  const sourcePath = resolveTokensSource()
  if (sourcePath === null) {
    const message = '未探测到设计令牌真源 prism.css（HANDOFF_TOKENS_SOURCE 未设置且候选路径均不存在）'
      + ' ⇒ 跳过【源文件比对】。仓库内基线比对已执行，lib/client/tokens.css 漂移在任何机器上仍会红。'
    console.log(`[tokens-baseline] ${message}`)
    t.skip(message)
    return
  }
  assert.equal(await md5Of(TOKENS_COPY), await md5Of(sourcePath), `${sourcePath} 与 lib/client/tokens.css 不一致（改了样式没同步）`)
})

test('令牌副本里两个主题都在（:root 与 .dark，都换同名变量）', async () => {
  const css = await readFile(TOKENS_COPY, 'utf8')
  assert.match(css, /^:root\s*\{/m)
  assert.match(css, /^\.dark\s*\{/m)
  // 只有"颜色/背景/文字/边框"这一类语义令牌在 .dark 里换值；字号/间距/圆角不分主题（正常）。
  const dark = css.slice(css.indexOf('.dark {'))
  for (const token of ['--brand-500', '--warning', '--error', '--bg-surface', '--fg-primary', '--border-strong', '--shadow-md']) {
    assert.equal(css.slice(0, css.indexOf('.dark {')).includes(`${token}:`), true, `${token} 应该定义在 :root 里`)
    assert.equal(dark.includes(`${token}:`), true, `${token} 应该在 .dark 里换值（组件因此不必写暗色分支）`)
  }
  assert.equal(dark.includes('--space-3:'), false, '间距不分主题，不该在 .dark 里重复定义')
})
