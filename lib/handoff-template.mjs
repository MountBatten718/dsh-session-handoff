// 交接模板（设置页可改的提示词）与它的默认值。
//
// 2026-11-21 起改成**单一来源**：模板只有一份（配置里的 `handoffTemplate`），
// 插件升级时如果默认模板变了（版本号 = 默认文本的哈希），就用新默认**覆盖**旧模板
// ——用户手改的也覆盖。这是用户明确要求："新的覆盖旧的，只保留一份最新的"。
//
// 纯常量模块（只依赖 constants.mjs），零副作用，可被客户端 bundle 安全内联。

import { HANDOFF_DOC_SECTION_TITLES } from './constants.mjs'

/**
 * 默认交接模板（提示词）。
 *
 * 小节标题必须与 `HANDOFF_DOC_SECTION_TITLES` 逐字一致——宿主靠标题把小节解析出来，
 * 对不上会退回结构化兜底（不会翻车，但会丢信息）。
 *
 * 2026-11-21 改版：不再让模型列长清单；明确每节的字数/条数上限，
 * 「接下来做什么」第一条必须是能直接执行的具体动作。断点、进度、文件、用户原话
 * 由插件确定性补上，模型只管写"目标/方案/已完成/接下来"的文字。
 */
export const HANDOFF_TEMPLATE_DEFAULT = [
  '你在为"会话硬切"写一份交接文档：下一个**全新的会话**要靠它接着干，它看不到你们之前的对话。',
  '输入是【会话记忆】——DSH 自己维护的结构化记忆：会话标题、用户原始需求、压缩摘要、逐轮「要什么/做了什么」、待办快照、碰过的文件。**这不是对话原文**，不要假设你看过完整对话。',
  '第一行先给**这个新会话**起个标题，格式：`标题：<不超过 20 字的**中文**短语>`（用户原话就是英文时才用英文）——要从用户需求凝练、能**一眼区分这是哪件事**，不要用"会话交接""硬切""继续任务"这类放在哪都行的通用词，也不要出现 Original/goal/title 这类英文标签。',
  '然后空一行，再只输出下面 5 个小节，标题逐字照抄（含 ## 前缀），不要输出别的小节、不要开场白、不要代码块：',
  ...HANDOFF_DOC_SECTION_TITLES.map((title) => `## ${title}`),
  '「必读」：新会话先读 `~/司法体系规范/宪法.md` 和 `~/司法体系规范/通用工作手册.md`（该目录是 CodexSpace/司法体系规范的快捷方式，指向同一份文件），并作为最高指示执行。',
  '断点（停在哪、第一个动作）、当前进度、关键文件、用户最近 5 轮原话由插件**确定性补上**；你写正文时不要重复这些内容。',
  '各节要求（不要超长，全文控制在 2500 字内）：',
  '「用户需求」（≤300 字）：用户最终要什么、这一棒只做什么、明确不做什么；把已定的关键决策写进来。需求改过口的写最终结论，不要逐条流水账，不要编造。',
  '「方案梗概」（≤200 字）：方案的核心思路、关键取舍、不能改的约束；有设计文档的写路径。',
  '「已完成」（≤5 条）：只写做完且验证过的项，每条一句话（改了什么、验证到什么程度）。',
  '「涉及文件与产物」（≤8 条）：`路径 —— 用途`，标清"已完成 / 进行中 / 改了没验证"。',
  '「接下来做什么」（≤3 条）：从旧会话最后停下的地方接着写；**第 1 条必须是马上能执行的具体动作**（带文件/命令），不要写"继续推进"这种空话；范围只限这一棒，其他模块不要列。',
  '用对话本身的语言书写；只说对话里出现过的事实，不要编造。',
].join('\n')

/** 简单稳定的字符串哈希（FNV-1a 32 位），用来判断默认模板有没有变过。纯 JS，客户端可内联。 */
function hashTemplate(text) {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return `t${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * 当前默认模板的版本号（默认文本的哈希）。
 *
 * 插件加载时拿它和配置里的 `handoffTemplateVersion` 比：
 * - 不一样 → 用新的默认模板覆盖旧模板（用户手改的也覆盖），并把版本号写回配置；
 * - 一样 → 保留现有模板（用户改过的内容是新的，不覆盖）。
 */
export const HANDOFF_TEMPLATE_VERSION = hashTemplate(HANDOFF_TEMPLATE_DEFAULT)

/**
 * 计算「模板要不要升级」的补丁。
 *
 * 单一模板语义：配置里的 `handoffTemplateVersion` 和当前默认模板的版本不一致时，
 * 用新默认**覆盖**旧模板（用户手改的也覆盖）；一致就不动。
 *
 * @param {{version?: string, template?: string}} input - 配置里的版本与模板。
 * @returns {{handoffTemplate: string, handoffTemplateVersion: string}|undefined} 需要写回的补丁。
 */
export function templateUpgradePatch({ version, template } = {}) {
  if (version === HANDOFF_TEMPLATE_VERSION) return undefined
  return {
    handoffTemplate: HANDOFF_TEMPLATE_DEFAULT,
    handoffTemplateVersion: HANDOFF_TEMPLATE_VERSION,
  }
}

/**
 * 取出真正生效的模板；空 / 纯空白时返回 undefined，交给调用方回落到默认模板。
 *
 * 2026-11-21 起配置里的模板始终有值（加载时会自动补默认），这里保留兜底只为兼容
 * 旧配置和手工改 profile 的情况。
 *
 * @param {unknown} value - 配置里的 `handoffTemplate`（可能是 undefined / 任意类型）。
 * @returns {string|undefined} 去空格后非空的模板；否则 undefined。
 */
export function effectiveHandoffTemplate(value) {
  if (typeof value !== 'string') return undefined
  return value.trim().length > 0 ? value : undefined
}
