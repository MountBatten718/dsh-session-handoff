// 交接文档单测（纯 Node：node --test，零依赖）。
// 覆盖：8 小节逐字骨架、结构门禁、结构化字段提取、摘要宽松解析、标题标记。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  EMPTY_SECTION_TEXT,
  HANDOFF_DOC_SECTIONS,
  HANDOFF_NARRATIVE_PROMPT,
  buildHandoffFacts,
  cleanUserAsk,
  deriveRequirementTitle,
  hasChinese,
  extractCompactionMemory,
  extractGoalTimeline,
  extractUserAsks,
  extractRecentUserQuotes,
  renderRecentUserQuotes,
  formatTurnOutline,
  parseNarrativeTitle,
  sanitizeTitleName,
  checkHandoffDocument,
  countSubstantiveSections,
  composeHandoffDocument,
  extractFailedCalls,
  extractTodos,
  extractTouchedFiles,
  parseSummarySections,
  safeIsoTime,
  safeStringify,
  sectionBodyOf,
} from '../lib/handoff-doc.mjs'
import { buildHandoffDocument, structuredSections } from '../lib/handoff-exec.mjs'
import { composeHandoffDoc } from '../lib/summary.mjs'

const userEvent = (text, seq) => ({ type: 'user/message', seq, time: seq, data: { content: [{ type: 'text', text }] } })
const assistantEvent = (text, seq) => ({ type: 'assistant/message', seq, time: seq, data: { message: { content: [{ type: 'text', text }] } } })
const toolCall = (callId, name, args, seq) => ({ type: 'tool/call', seq, time: seq, data: { callId, name, arguments: args } })
const toolResult = (callId, isError, seq) => ({ type: 'tool/result', seq, time: seq, data: { message: { callId, isError } } })

const META = {
  fromSession: 'session-origin',
  cwd: '/tmp/work',
  modelRoute: { provider: 'p', model: 'm' },
  agentPreset: 'default',
  trigger: { reason: 'session-volume', detail: { sessionBytes: 6_000_000 } },
  chain: { chainId: 'chain-1', index: 2 },
  createdAt: 1_700_000_000_000,
}

test('交接文档骨架：5 个标题逐字出现且顺序固定', () => {
  const doc = composeHandoffDocument({ meta: META, sections: {} })
  const indexes = HANDOFF_DOC_SECTIONS.map((title) => doc.indexOf(`## ${title}`))
  assert.ok(indexes.every((index) => index >= 0), '每个标题都必须出现')
  const sorted = [...indexes].sort((a, b) => a - b)
  assert.deepEqual(indexes, sorted, '标题顺序必须是 HANDOFF_DOC_SECTIONS 的顺序')
  assert.equal(checkHandoffDocument(doc).ok, false) // 「接下来做什么」空 → 门禁必须拒绝
})

test('空小节写成显式占位，不留白', () => {
  const doc = composeHandoffDocument({ meta: META, sections: {} })
  assert.equal(sectionBodyOf(doc, '用户需求'), EMPTY_SECTION_TEXT)
  assert.equal(sectionBodyOf(doc, '方案梗概'), EMPTY_SECTION_TEXT)
})

test('元信息进了文档头（来源 / cwd / 路由 / 触发原因 / 链路）', () => {
  const doc = composeHandoffDocument({ meta: META, sections: { 接下来做什么: '先把 lib/handoff-doc.mjs 的门禁补上测试。' } })
  assert.match(doc, /session-origin/)
  assert.match(doc, /\/tmp\/work/)
  assert.match(doc, /p\/m/)
  assert.match(doc, /session-volume/)
  assert.match(doc, /第 2 棒/)
})

test('门禁：5 节齐全、下一步 ≥ 10 字、且有实质内容才通过', () => {
  const good = composeHandoffDocument({
    meta: META,
    sections: {
      用户需求: '把硬切插件的会话事件读取接到真实宿主契约上。',
      方案梗概: '根因已定位：真实宿主 Session 没有 .events 属性。',
      接下来做什么: '接着把硬切控制器的集成测试补齐。',
    },
  })
  assert.deepEqual(checkHandoffDocument(good), { ok: true })

  const short = composeHandoffDocument({ meta: META, sections: { 接下来做什么: '继续' } })
  const gate = checkHandoffDocument(short)
  assert.equal(gate.ok, false)
  assert.equal(gate.code, 'next-step-too-short')

  const empty = checkHandoffDocument('')
  assert.equal(empty.code, 'empty')
  assert.equal(empty.ok, false)

  // 少一节（把标题写错）必须被拒
  const missing = good.replace('## 方案梗概', '## 关键决定')
  const missingGate = checkHandoffDocument(missing)
  assert.equal(missingGate.ok, false)
  assert.equal(missingGate.code, 'missing-sections')
  assert.match(missingGate.message, /方案梗概/)
})

test('内容判定：只有「接下来做什么」有内容（其余全空）→ 必须拒绝（2026-10-10 空文档事故的补丁）', () => {
  // 只有一条 turn/start 的会话：用户需求/方案梗概/已完成/涉及文件与产物全空，只剩兜底句
  const built = buildHandoffDocument({
    meta: META,
    events: [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }],
    sessionId: 'session-hollow',
  })
  assert.equal(built.ok, false)
  assert.equal(built.code, 'no-content')
  assert.match(built.error, /no substance/)
})

test('内容判定：正文里嵌了同名 5 小节标题，不许把真实内容误判成空（2026-10-10 实机踩到）', () => {
  // 真实场景：新会话的第一条消息本身就是一份交接文档，于是「用户需求」正文里
  // 也带着 `## 用户需求 / ## 方案梗概 / …` 这些行。若在渲染后的文本上"找标题取正文"，
  // 会命中嵌在正文里那份、把真实内容读成占位符「无」——一份好文档被门禁拒掉。
  const embedded = composeHandoffDocument({ meta: META, sections: { 接下来做什么: '先看一眼现状再动手。' } })
  const sections = {
    用户需求: embedded,
    方案梗概: '正在修 RPC 线形状，已经定位到归一化被绕过。',
    已完成: ['确认基线', '补回归用例'],
    接下来做什么: '接着把门禁的边界情况补上测试。',
  }
  assert.equal(countSubstantiveSections(sections), 3, '内容判定看小节对象，不该被正文里的标题带偏')

  const built = buildHandoffDocument({
    meta: META,
    events: [
      { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: embedded }] } },
      { type: 'assistant/message', seq: 2, time: 2, data: { message: { content: [{ type: 'text', text: '正在修 RPC 线形状。' }] } } },
      { type: 'todo/write', seq: 3, time: 3, data: { todos: [{ content: '确认基线', status: 'completed' }, { content: '补回归用例', status: 'in_progress' }] } },
    ],
    sessionId: 'session-embedded',
  })
  assert.equal(built.ok, true)
  assert.equal(checkHandoffDocument(built.doc).ok, true)
})

test('门禁：标题必须是独立的二级标题行，正文里提到不算', () => {
  const good = composeHandoffDocument({
    meta: META,
    sections: {
      用户需求: '把硬切插件的会话事件读取接到真实宿主契约上。',
      方案梗概: '根因已定位：真实宿主 Session 没有 .events 属性。',
      接下来做什么: '接着把结构门禁的边界情况补上测试。',
    },
  })
  assert.equal(checkHandoffDocument(good).ok, true)
  // 把某个标题行降级成正文（前面加字）→ 标题不再独立成行 → 必须被拒
  const demoted = good.replace('## 方案梗概', '正文里提到 方案梗概')
  const gate = checkHandoffDocument(demoted)
  assert.equal(gate.ok, false)
  assert.equal(gate.code, 'missing-sections')
  assert.match(gate.message, /方案梗概/)
})

test('结构化字段：todos 取最后一次快照，只把 completed 算作已完成', () => {
  const events = [
    { type: 'todo/write', seq: 1, time: 1, data: { todos: [{ content: '旧的第一项', status: 'completed' }] } },
    { type: 'todo/write', seq: 2, time: 2, data: { todos: [{ content: '读需求文档', status: 'completed' }, { content: '写实现', status: 'in_progress' }] } },
    userEvent('帮我把这个插件做完', 3),
    assistantEvent('好的，先读文档。', 4),
  ]
  const todos = extractTodos(events)
  assert.equal(todos.length, 2)
  const sections = structuredSections({ events })
  assert.deepEqual(sections.已完成, ['读需求文档'])
  assert.match(sections.接下来做什么, /接下来要做：[\s\S]*- 写实现/, '未完成的待办要进「接下来做什么」')
  // ⚠️ 2026-10-10 用户定调：**降级版不搬运会话原文**，用户需求/方案梗概只由模型写
  assert.equal(sections.用户需求, '')
  assert.equal(sections.方案梗概, '')
})

test('结构化字段：涉及文件与产物（路径 + 是干什么用的）与失败调用', () => {
  const events = [
    toolCall('c1', 'read', { file_path: '/a/b.mjs' }, 1),
    toolResult('c1', false, 2),
    toolCall('c2', 'edit', { file_path: '/a/b.mjs' }, 3),
    toolResult('c2', true, 4),
    toolCall('c3', 'read', { path: '/a/c.mjs' }, 5),
    toolResult('c3', false, 6),
    toolCall('c4', 'grep', { pattern: 'x' }, 7),
    toolResult('c4', false, 8),
  ]
  assert.deepEqual(extractTouchedFiles(events), ['/a/b.mjs', '/a/c.mjs'])
  assert.deepEqual(extractFailedCalls(events), ['edit'])
  const sections = structuredSections({ events })
  // ④ 涉及文件与产物：不只给路径，还要说清"这个文件干了什么"（改过的排前面）
  assert.deepEqual(sections.涉及文件与产物, [
    '/a/b.mjs —— 本会话改过',
    '/a/c.mjs —— 本会话查看过',
  ])
})

test('摘要宽松解析：认 8 节标题（含英文括注），认不到就丢给结构化兜底', () => {
  const summary = [
    '## 方案梗概 (current progress)',
    '已实现三档判定，还差客户端。',
    '',
    '## 接下来做什么',
    '把 M2 设置面板的 remote 契约接上。',
    '',
    '## 不认识的节',
    '忽略掉。',
  ].join('\n')
  const parsed = parseSummarySections(summary)
  assert.match(parsed.方案梗概, /已实现三档判定/)
  assert.match(parsed.接下来做什么, /M2 设置面板/)
  assert.equal(parsed.不认识的节, undefined)
  assert.deepEqual(parseSummarySections(''), {})
  assert.deepEqual(parseSummarySections(undefined), {})
})

// —— P2-13：parseSummarySections 静默丢叙事 ——
// 这组测试防的是：模型把标题和正文写进同一行（或用了 ###、标题带冒号/括注）时，
// 旧实现把该节正文算成空、整段丢弃，用户只看到文档缩水却没有任何报错。

test('P2-13 回归：标题单独成行（旧格式）的解析结果必须一字不变', () => {
  // 防的 bug：放宽解析时改坏了老格式（老格式是模型提示词明确要求的写法，绝不能回归）。
  const summary = [
    '## 用户需求',
    '把硬切插件的会话事件读取接到真实宿主契约上。',
    '',
    '## 已完成',
    '根因已定位。',
    '补了回归用例。',
    '',
    '## 接下来做什么',
    '跑 node --test 验收。',
  ].join('\n')
  assert.deepEqual(parseSummarySections(summary), {
    用户需求: '把硬切插件的会话事件读取接到真实宿主契约上。',
    已完成: '根因已定位。\n补了回归用例。',
    接下来做什么: '跑 node --test 验收。',
  })
})

test('P2-13 核心：标题与正文同一行必须解析出来，不再整节丢掉', () => {
  // 防的 bug：`## 用户需求 把 A 做完` 里正文被算成空 → 该节整段消失 → 静默丢叙事。
  const summary = [
    '## 用户需求 把 A 做完，别丢模型写的叙事。',
    '## 方案梗概：先定位根因，再补测试。',
    '## 已完成 改完了解析',
    '还补了同行标题的用例。',
    '## 接下来做什么 跑 node --test 验收。',
  ].join('\n')
  assert.deepEqual(parseSummarySections(summary), {
    用户需求: '把 A 做完，别丢模型写的叙事。',
    方案梗概: '先定位根因，再补测试。',
    // 同行正文与后续行都要保留（旧实现只会二选一，甚至两个都丢）
    已完成: '改完了解析\n还补了同行标题的用例。',
    接下来做什么: '跑 node --test 验收。',
  })
})

test('P2-13：### 三级标题、标题前后多余空白、行尾全角/半角冒号、英文括注都能认', () => {
  // 防的 bug：模型换了标题级别/加了空白或括注就被当成"模型没写"，退回结构化版。
  const summary = [
    '   ###   用户需求   ',
    '  把 A 做完。  ',
    '### 方案梗概 (plan)',
    '先定位根因。',
    '##  已完成 :',
    '补了用例。',
    '## 涉及文件与产物 [files]',
    'lib/handoff-doc.mjs —— 解析与门禁。',
    '### 接下来做什么：',
    '跑验收命令。',
  ].join('\n')
  assert.deepEqual(parseSummarySections(summary), {
    用户需求: '把 A 做完。',
    方案梗概: '先定位根因。',
    已完成: '补了用例。',
    涉及文件与产物: 'lib/handoff-doc.mjs —— 解析与门禁。',
    接下来做什么: '跑验收命令。',
  })
})

test('P2-13：既有的边界语义不许变（未知名小节是边界 / 先出现者优先 / 空正文不写）', () => {
  // 防的 bug：为了让同行正文可解析，把"未知名标题行当边界"或"先出现者优先"改掉——
  // 那会让上一节把未知小节的正文吞进来、或用后出现的一份覆盖先出现的。
  const withUnknown = ['## 用户需求', 'A', '## 不认识的节', '这段是未知小节的，不许并进上一节', '## 方案梗概', 'B'].join('\n')
  assert.deepEqual(parseSummarySections(withUnknown), { 用户需求: 'A', 方案梗概: 'B' })

  // 先出现者优先：同名标题出现两次，取第一次有正文的那次
  const duplicated = ['## 用户需求', '第一份', '## 用户需求', '第二份'].join('\n')
  assert.deepEqual(parseSummarySections(duplicated), { 用户需求: '第一份' })

  // 正文为空的节不写进结果（保持原行为）；同行正文也算正文，所以第一次就有内容
  const emptyFirst = ['## 已完成', '## 已完成', '补了用例。'].join('\n')
  assert.deepEqual(parseSummarySections(emptyFirst), { 已完成: '补了用例。' })
})

test('P2-13：完全不合格式时不许"假装成功"——返回空对象，交给结构化兜底', () => {
  // 防的 bug：解析器对认不出的东西做了猜测性兜底（旧注释声称"整段塞进某节"），
  // 那会让 caller 以为拿到了模型叙事。现在的约定是：认不出就是空对象 `{}`。
  assert.deepEqual(parseSummarySections('用户需求：把 A 做完\n方案梗概：随便写'), {})
  // 只有一行普通正文、连标题都没有
  assert.deepEqual(parseSummarySections('这是一段没有任何小节的模型输出。'), {})
  // 有标题行但不是这 5 个小节 → 认不出就空
  assert.deepEqual(parseSummarySections('## 关键决定\n决定用 A。'), {})
  assert.deepEqual(parseSummarySections('   \n\n'), {})
})

test('P2-14 门禁：传 sections 时不受"正文里嵌同名标题"影响；不传时仍按文本反解', () => {
  // 防的 bug：新会话第一条消息本身就是一份交接文档，于是「用户需求」正文里也带着
  // `## 接下来做什么` 这些行；文本反解（sectionBodyOf）会先撞上嵌在正文里的那一份，
  // 读出很短的正文 → 误判 next-step-too-short → 一份好文档被拒、模型叙事整篇丢掉。
  const embedded = composeHandoffDocument({ meta: META, sections: { 接下来做什么: '先看一眼。' } })
  const sections = {
    用户需求: embedded,
    方案梗概: '正在修 RPC 线形状，已经定位到归一化被绕过。',
    已完成: ['确认基线'],
    涉及文件与产物: ['lib/handoff-doc.mjs —— 解析与门禁。'],
    接下来做什么: '接着把门禁的边界情况补上测试。',
  }
  const doc = composeHandoffDocument({ meta: META, sections })

  // 文本路径确实被嵌在正文里的同名标题带偏（这就是要修的 bug 现场）
  assert.equal(sectionBodyOf(doc, '接下来做什么'), '先看一眼。')
  const textGate = checkHandoffDocument(doc)
  assert.equal(textGate.ok, false)
  assert.equal(textGate.code, 'next-step-too-short')

  // 传了结构化小节 → 以真小节为准 → 通过（返回值形状不变，仍是 {ok:true}）
  assert.deepEqual(checkHandoffDocument(doc, sections), { ok: true })

  // 结构化口径也会照样卡「标题齐全」与长度阈值，不是无条件放行
  const missingKey = { ...sections }
  delete missingKey.已完成
  const missingGate = checkHandoffDocument(doc, missingKey)
  assert.equal(missingGate.ok, false)
  assert.equal(missingGate.code, 'missing-sections')
  assert.match(missingGate.message, /已完成/)
  assert.equal(checkHandoffDocument(doc, { ...sections, 接下来做什么: '继续' }).code, 'next-step-too-short')
})

test('P2-14 门禁：sections 参数向后兼容（不传 / 传 null 仍走文本反解）', () => {
  // 防的 bug：加了可选参数后把旧调用方（只传 doc）搞挂，或让 null 走进结构化分支。
  const good = composeHandoffDocument({
    meta: META,
    sections: { 用户需求: '把 A 做完。', 接下来做什么: '接着把结构门禁的边界测试补齐。' },
  })
  assert.deepEqual(checkHandoffDocument(good), { ok: true })
  assert.deepEqual(checkHandoffDocument(good, null), { ok: true })
  assert.deepEqual(checkHandoffDocument(good, undefined), { ok: true })
  assert.deepEqual(checkHandoffDocument(''), { ok: false, code: 'empty', message: 'handoff document is empty' })
})

test('buildHandoffDocument：有模型摘要时用摘要，没有时结构化兜底且仍然过门禁', () => {
  const events = [
    userEvent('把硬切插件做出来', 1),
    assistantEvent('已经在做 host 骨架。', 2),
    { type: 'todo/write', seq: 3, time: 3, data: { todos: [{ content: '写 host 骨架', status: 'completed' }, { content: '接 pre-step', status: 'pending' }] } },
  ]
  const withNarrative = buildHandoffDocument({
    meta: META,
    events,
    sessionId: 'session-origin',
    narrative: '## 接下来做什么\n先跑通 pre-step 的自动触发集成测试。',
    summaryFailed: false,
  })
  assert.equal(withNarrative.ok, true)
  assert.match(sectionBodyOf(withNarrative.doc, '接下来做什么'), /pre-step 的自动触发/)

  const structured = buildHandoffDocument({ meta: META, events, sessionId: 'session-origin' })
  assert.equal(structured.ok, true)
  assert.equal(checkHandoffDocument(structured.doc).ok, true)
  assert.match(structured.doc, /session-origin/)
})

test('buildHandoffDocument：源会话一条事件都没有时**必须拒绝**（不许产出空文档，2026-10-10 事故补丁）', () => {
  const built = buildHandoffDocument({ meta: META, events: [], sessionId: 'session-empty' })
  assert.equal(built.ok, false)
  assert.equal(built.code, 'no-content')
})


test('buildHandoffFacts：把会话自己的结构化记忆（标题/目标/待办/文件）一起喂给模型', () => {
  const events = [
    { type: 'goal/change', seq: 0, time: 0, data: { goal: { objective: '把硬切插件做完' } } },
    { type: 'todo/write', seq: 1, time: 1, data: { todos: [{ content: '写骨架', status: 'completed' }, { content: '接 pre-step', status: 'pending' }] } },
    toolCall('c1', 'edit', { file_path: '/tmp/work/lib/a.mjs' }, 2),
    toolCall('c2', 'read', { file_path: '/tmp/work/lib/b.mjs' }, 3),
  ]
  const facts = buildHandoffFacts(events, { cwd: '/tmp/work', title: '硬切插件' })
  assert.match(facts, /【会话标题】\n硬切插件/)
  assert.match(facts, /【需求演进（会话目标的历次修订，用户原话，按时间顺序）】\n1\. 把硬切插件做完/)
  assert.match(facts, /已完成：[\s\S]*- 写骨架/)
  assert.match(facts, /未完成：[\s\S]*- 接 pre-step/)
  assert.match(facts, /lib\/a\.mjs（改过）/, '路径用相对工作目录')
  assert.match(facts, /lib\/b\.mjs（查看过）/)
})


test('extractCompactionMemory：读 DSH 自动压缩摘要（真实日志里是 JSON 字符串）', () => {
  const summary = JSON.stringify([
    { type: 'reasoning', text: '' },
    { type: 'text', text: '## Primary Request and Intent\n- Original goal: 做硬切插件\n## Pending Tasks\n- 接客户端' },
  ])
  const events = [{ type: 'compaction/summary', seq: 1, time: 1, data: { summary } }]
  const memory = extractCompactionMemory(events)
  assert.match(memory, /Original goal: 做硬切插件/)
  assert.match(memory, /Pending Tasks/)
  assert.doesNotMatch(memory, /"type"/, '不该把 JSON 原样留着')
  // 没有压缩摘要时返回空串（prune 不是记忆）
  assert.equal(extractCompactionMemory([{ type: 'compaction/prune', seq: 0, time: 0, data: {} }]), '')
  assert.equal(extractCompactionMemory([]), '')
})




test('cleanUserAsk：滤掉宿主注入（目标回合/运行时快照/队友消息/时间样板），只留用户原话', () => {
  assert.equal(cleanUserAsk('<goal_round>\nObjective: "做个插件"'), '')
  assert.equal(cleanUserAsk('Current runtime context. This snapshot supersedes earlier'), '')
  assert.equal(cleanUserAsk('Agent 8047a096 sent a message: 调研结论'), '')
  assert.equal(cleanUserAsk('Background subagent xyz finished and will do no further work'), '')
  assert.equal(cleanUserAsk('把插件做完\n\nTime sampled while preparing turn 3, step 1: 2026-10-10'), '把插件做完')
  assert.equal(cleanUserAsk('  真正的需求  '), '真正的需求')
})


test('parseNarrativeTitle：取模型给的会话标题，并从正文里去掉那一行', () => {
  const output = '标题：修复空交接文档\n\n## 用户需求\n把交接文档修好\n## 方案梗概\n…'
  const { title, rest } = parseNarrativeTitle(output)
  assert.equal(title, '修复空交接文档')
  assert.doesNotMatch(rest, /标题：/, '标题行不能留在正文里')
  assert.match(rest, /## 用户需求/)
  // 没给标题时不能瞎编
  assert.deepEqual(parseNarrativeTitle('## 用户需求\n把交接文档修好'), { title: '', rest: '## 用户需求\n把交接文档修好' })
  // `Title:` 英文写法也认；markdown 装饰会被清掉
  assert.equal(parseNarrativeTitle('Title: **Fix empty handoff doc**\n## 用户需求\n…').title, 'Fix empty handoff doc')
})


test('会话名必须是中文：英文标签要清掉，英文候选要让位给中文候选（2026-10-12 用户截图）', () => {
  // 真实事故：压缩记忆里是 `- Original goal: "去阅读代码review…"`，英文标签漏进了名字
  assert.equal(sanitizeTitleName('Original: "去阅读代码review的做法，先读文档"'), '去阅读代码review的做法，先读文档')
  assert.equal(sanitizeTitleName('**Original goal: 修好会话硬切插件的交接文档**'), '修好会话硬切插件的交接文档')
  assert.equal(sanitizeTitleName('title: Fix empty handoff'), 'Fix empty handoff')
  assert.equal(sanitizeTitleName('Goal:'), '')

  // 兜底标题：英文候选（记忆）与中文候选（会话标题）并存时，必须选中文
  const events = [
    { type: 'compaction/summary', seq: 1, time: 1, data: { summary: JSON.stringify([{ type: 'text', text: '## Primary Request and Intent\n- Original goal: Session handoff doc\n## Next Step\n- x' }]) } },
    { type: 'user/message', seq: 2, time: 2, data: { content: [{ type: 'text', text: '把硬切插件的交接文档修好' }] } },
  ]
  const title = deriveRequirementTitle(events, { headerTitle: '会话硬切项目' })
  assert.equal(title, '会话硬切项目')
  assert.ok(hasChinese(title))
  // 全是英文（用户自己写的英文）才允许英文
  const englishOnly = [{ type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'Fix the handoff plugin' }] } }]
  assert.equal(deriveRequirementTitle(englishOnly, { headerTitle: 'Handoff fixes' }), 'Handoff fixes')
})

test('parseNarrativeTitle：英文标签不能进名字（且仍是中文优先）', () => {
  assert.equal(parseNarrativeTitle('标题：Original: 去阅读代码review\n## 用户需求\n…').title, '去阅读代码review')
  assert.equal(parseNarrativeTitle('标题：修复空交接文档\n## 用户需求\n…').title, '修复空交接文档')
})
test('deriveRequirementTitle：模型没给标题时，用需求兜一个能区分的标题', () => {
  const withGoal = [
    { type: 'goal/change', seq: 1, time: 1, data: { goal: { objective: '做上下文硬切插件：到阈值就写交接文档并自动开新会话' } } },
  ]
  const derived = deriveRequirementTitle(withGoal)
  assert.match(derived, /^做上下文硬切插件：到阈值就写交接文档/)
  assert.ok(derived.endsWith('…'), '超长要截断并加省略号：' + derived)
  // 没有目标就用第一条用户要求
  const withAsk = [{ type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '把硬切插件做完' }] } }]
  assert.equal(deriveRequirementTitle(withAsk), '把硬切插件做完')
  // 没有目标时，优先用会话标题（DSH 自动生成的标题本身就是需求凝练），而不是硬拿第一句话
  const noGoal = [{ type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '等会儿，不是代码审查那个，你再去看一下' }] } }]
  assert.equal(deriveRequirementTitle(noGoal, { headerTitle: '会话硬切项目' }), '会话硬切项目')
  assert.equal(deriveRequirementTitle(noGoal, { headerTitle: '⏏ 已换会话 → session-x' }), '等会儿，不是代码审查那个，你再去看一下')
  // 没有目标、标题也是"已换会话"痕迹时，退到压缩记忆里的首要意图
  const withMemory = [
    { type: 'compaction/summary', seq: 1, time: 1, data: { summary: JSON.stringify([{ type: 'text', text: '## Primary Request and Intent\n- Original goal: 修好会话硬切插件的交接文档\n## Next Step\n- 重启验收' }]) } },
  ]
  assert.equal(deriveRequirementTitle(withMemory), '修好会话硬切插件的交接文档')
  assert.equal(deriveRequirementTitle([]), '')
})
test('需求演进：用户分多轮/改口，历次目标与历轮要求都要在（不能只取第一句）', () => {
  const events = [
    // 用户第一轮：模糊需求
    { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: '我想做个插件' }] } },
    { type: 'goal/change', seq: 2, time: 2, data: { goal: { objective: '我想做个插件' } } },
    // 第三轮：改口 + 说清
    { type: 'user/message', seq: 3, time: 3, data: { content: [{ type: 'text', text: '不是，你改我的目标干什么?我的目的就是要做硬切' }] } },
    { type: 'goal/change', seq: 4, time: 4, data: { goal: { objective: '做上下文硬切插件：到阈值就写交接文档并自动开新会话' } } },
    // 重复的 goal 不应重复列出
    { type: 'goal/change', seq: 5, time: 5, data: { goal: { objective: '做上下文硬切插件：到阈值就写交接文档并自动开新会话' } } },
  ]
  const timeline = extractGoalTimeline(events)
  assert.deepEqual(timeline, ['我想做个插件', '做上下文硬切插件：到阈值就写交接文档并自动开新会话'])

  const asks = extractUserAsks(events)
  assert.equal(asks.length, 2, '两条用户消息都要在')
  assert.match(asks[0], /我想做个插件/)
  assert.match(asks[1], /不是，你改我的目标干什么/)

  const facts = buildHandoffFacts(events, { title: '硬切插件' })
  assert.match(facts, /【需求演进/, '历次目标')
  assert.match(facts, /【用户历轮提出的要求/, '历轮要求')
  assert.match(facts, /1\. 我想做个插件/)
  assert.match(facts, /2\. 做上下文硬切插件/)
  assert.equal(/【对话原文/.test(facts), false, '不含成段会话原文')
})

test('用户历轮要求：超限时保头部 + 尾部（首尾是需求的关键）', () => {
  const events = []
  for (let i = 1; i <= 60; i += 1) {
    events.push({ type: 'user/message', seq: i, time: i, data: { content: [{ type: 'text', text: `第${i}轮要求` + 'x'.repeat(150) }] } })
  }
  const asks = extractUserAsks(events, { perAskChars: 160, limit: 1200 })
  assert.match(asks[0], /第1轮要求/, '头部要留')
  assert.match(asks[asks.length - 1], /第60轮要求/, '尾部要留')
  assert.ok(asks.some((ask) => /中间省略 \d+ 条/.test(ask)), '要标出省略')
  assert.ok(asks.length < 60)
})

test('formatTurnOutline：逐轮记忆只留"要什么/做了什么"的开头，不含成段原文', () => {
  const outline = { turns: [
    { turn: 1, seq: 10, prompt: '把硬切插件搬到新项目', response: '已经搬完，跑通了 222 项测试' + 'x'.repeat(500) },
    { turn: 2, seq: 40, prompt: '为什么文档是空的', response: '根因是宿主没有 session.events 属性' },
  ] }
  const memory = formatTurnOutline(outline)
  assert.match(memory, /第 1 轮 · 用户要什么：把硬切插件搬到新项目/)
  assert.match(memory, /做了\/进展：已经搬完/)
  assert.match(memory, /第 2 轮/)
  assert.ok(memory.length < 900, '长回复必须被截断：' + memory.length)
  assert.equal(formatTurnOutline({ turns: [] }), '')
  assert.equal(formatTurnOutline(undefined), '')
})

test('buildHandoffFacts：压缩记忆进【会话记忆】段（交接文档不再依赖会话原文）', () => {
  const summary = JSON.stringify([{ type: 'text', text: '## Primary Request and Intent\n- Original goal: 把硬切插件做完' }])
  const events = [{ type: 'compaction/summary', seq: 5, time: 5, data: { summary } }]
  const facts = buildHandoffFacts(events, { title: '硬切插件' })
  assert.match(facts, /【会话记忆（DSH 自动压缩摘要，含需求\/方案\/进度\/文件\/下一步）】/)
  assert.match(facts, /Original goal: 把硬切插件做完/)
})

test('buildHandoffFacts：没有任何结构化事实时返回空串（不塞废话）', () => {
  assert.equal(buildHandoffFacts([{ type: 'turn/start', seq: 0, time: 0, data: {} }]), '')
})

test('叙事提示的小节标题与文档骨架逐字对齐（对不上就会白丢信息）', () => {
  for (const title of ['方案梗概', '方案梗概', '接下来做什么', '方案梗概']) {
    assert.ok(HANDOFF_NARRATIVE_PROMPT.includes(`## ${title}`), `提示里应有 "## ${title}"`)
  }
})

// ─────────────────────────── P2-16：可抛异常的兜底 ───────────────────────────

test('safeStringify：循环引用 → 占位串；BigInt → 字符串；都绝不上抛', () => {
  assert.equal(safeStringify({ ok: true }), '{"ok":true}')
  assert.equal(safeStringify(10n), '"10"', 'BigInt 转字符串（保信息）')
  assert.equal(safeStringify({ bytes: 10n }), '{"bytes":"10"}')
  const loop = { name: 'loop' }
  loop.self = loop
  assert.equal(safeStringify(loop), '[unserializable]', '循环引用不能抛，退化成可读占位串')
  assert.equal(safeStringify(undefined), 'undefined')
  assert.equal(safeStringify(() => {}).startsWith('('), true, '顶层函数按 String() 兜底，不抛')
})

test('safeIsoTime：无效时间戳退化成当前时间，绝不抛 RangeError', () => {
  assert.equal(safeIsoTime(0), '1970-01-01T00:00:00.000Z')
  assert.equal(safeIsoTime(new Date(0)), '1970-01-01T00:00:00.000Z', 'Date 也吃')
  assert.equal(safeIsoTime(null, { now: () => 0 }), '1970-01-01T00:00:00.000Z', 'null 按"未提供"→ 当前时间')
  assert.equal(safeIsoTime(undefined, { now: () => 0 }), '1970-01-01T00:00:00.000Z')
  assert.equal(safeIsoTime(Number.NaN, { now: () => 1_700_000_000_000 }), '2023-11-14T22:13:20.000Z')
  assert.equal(safeIsoTime(Number.POSITIVE_INFINITY, { now: () => 0 }), '1970-01-01T00:00:00.000Z')
  assert.equal(safeIsoTime(1e20, { now: () => 0 }), '1970-01-01T00:00:00.000Z', '超出 Date 范围也不能抛')
  assert.equal(safeIsoTime(Number.NaN, { now: () => Number.NaN }), '1970-01-01T00:00:00.000Z', '连 now 都坏掉也退到纪元')
})

test('composeHandoffDocument：怪数据不抛（循环引用 detail / BigInt / createdAt:NaN），退化成可读文本', () => {
  const circular = { name: 'loop' }
  circular.self = circular
  const before = Date.now()
  const doc = composeHandoffDocument({
    meta: { ...META, trigger: { reason: 'session-volume', detail: circular }, createdAt: Number.NaN },
    sections: { 接下来做什么: '把 P2-16 的兜底测完。' },
  })
  assert.match(doc, /\[unserializable\]/, '循环引用 detail 退化成占位串，而不是让组装失败')
  const timeLine = /^- 生成时间：(.+)$/m.exec(doc)
  assert.notEqual(timeLine, null, '生成时间这一行必须还在')
  const generated = Date.parse(timeLine[1])
  assert.equal(Number.isNaN(generated), false, 'createdAt:NaN 必须退化成可解析的时间')
  assert.ok(generated >= before - 1000 && generated <= Date.now() + 1000, '口径选的是"当前时间"')

  const bigintDoc = composeHandoffDocument({
    meta: { ...META, trigger: { reason: 'x', detail: { bytes: 10n, nested: { n: 2n } } } },
    sections: {},
  })
  assert.match(bigintDoc, /（\{"bytes":"10","nested":\{"n":"2"\}\}）/, 'BigInt 转字符串后照常写进文档头')
})

// ─────────────────────────── P2-15：重复文本块的顺序 ───────────────────────────

test('formatTurnOutline：内容完全相同的重复块也按输入顺序输出（P2-15，不能用 indexOf 排序）', () => {
  // 四个块，第 1 / 第 4 块**逐字相同**（turn 缺省 → 都渲染成"第 ? 轮"）。
  // 超限时算法是"头部正序 push + 尾部倒序 push"，必须按真实下标排序；
  // 用 `blocks.indexOf(文本)` 会把第 4 块当成第 1 块，插到前面去。
  const line = (prompt) => `第 ? 轮 · 用户要什么：${prompt}`
  const first = line('DUP')
  const middle = line('Y'.repeat(126))
  const third = line('ZZZ')
  const outline = { turns: [
    { prompt: 'DUP' },
    { prompt: 'Y'.repeat(126) },
    { prompt: 'ZZZ' },
    { prompt: 'DUP' },
  ] }
  const memory = formatTurnOutline(outline, { limit: 200 })
  assert.deepEqual(memory.split('\n'), [first, middle, third, first], '顺序必须与输入一致')
  assert.ok(memory.indexOf(third) < memory.lastIndexOf(first), '重复块必须留在它真实的位置（最后），不能提前')
})


test('用户最近 5 轮原话：只取用户侧、清洗宿主注入、按旧→新、最多 5 条', () => {
  const events = [
    userEvent('第一轮：先做个原型。', 1),
    assistantEvent('好的。', 2),
    userEvent('第二轮：颜色改深一点。', 3),
    userEvent('Current runtime context. This snapshot supersedes earlier runtime-context snapshots.', 4), // 注入，必须过滤
    userEvent('第三轮：按钮放右下角。', 5),
    userEvent('第四轮：把标题改成中文。', 6),
    userEvent('第五轮：再加个撤销。', 7),
    userEvent('第六轮：最后再核对一遍。', 8),
  ]
  const quotes = extractRecentUserQuotes(events)
  assert.equal(quotes.length, 5)
  assert.deepEqual(quotes, [
    '第二轮：颜色改深一点。',
    '第三轮：按钮放右下角。',
    '第四轮：把标题改成中文。',
    '第五轮：再加个撤销。',
    '第六轮：最后再核对一遍。',
  ])
  // 渲染成加粗标签 + 编号列表（不是 ## 标题，避免被小节解析当边界丢掉）
  const block = renderRecentUserQuotes(quotes)
  assert.match(block, /^\*\*用户最近 5 轮原话（仅用户侧，原样）\*\*$/m)
  assert.match(block, /^1\. 第二轮：颜色改深一点。$/m)
  assert.doesNotMatch(block, /^#/m)
})

test('用户最近 5 轮原话：单条超长截断、总量超限从最旧开始丢、至少留一条', () => {
  const events = [
    userEvent('旧'.repeat(50), 1),
    userEvent('新'.repeat(50), 2),
  ]
  const tight = extractRecentUserQuotes(events, { count: 2, perQuoteChars: 10, totalChars: 30 })
  assert.equal(tight.length, 1, '总量只放得下一条时，丢旧的、留最新的')
  assert.equal(tight[0], `${'新'.repeat(10)}…`)
})

test('交接文档必定附带用户最近 5 轮原话（确定性附加，不靠模型）', () => {
  const events = [
    userEvent('第一轮：先做登录。', 1),
    userEvent('第二轮：加验证码。', 2),
    userEvent('第三轮：文案改成中文。', 3),
    userEvent('第四轮：按钮圆角。', 4),
    userEvent('第五轮：再加个退出。', 5),
    { type: 'todo/write', seq: 6, time: 6, data: { todos: [{ content: '补单测', status: 'in_progress' }] } },
  ]
  const built = buildHandoffDocument({ meta: META, events, sessionId: 'session-origin' })
  assert.equal(built.ok, true)
  assert.match(built.doc, /用户最近 5 轮原话（仅用户侧，原样）/)
  for (const text of ['第一轮：先做登录。', '第五轮：再加个退出。']) {
    assert.ok(built.doc.includes(text), `原话必须原样出现：${text}`)
  }
  // 不能因为附加了原话就把 5 个小节结构改掉
  assert.equal(HANDOFF_DOC_SECTIONS.every((title) => built.doc.includes(`## ${title}`)), true)
})

test('/handoff 命令的交接文档也附用户原话', () => {
  const doc = composeHandoffDoc({ sourceId: 'session-x', summary: '摘要正文', recentUserQuotes: ['甲的要求', '乙的要求'] })
  assert.match(doc, /用户最近 2 轮原话（仅用户侧，原样）/)
  assert.match(doc, /1\. 甲的要求/)
  assert.match(doc, /2\. 乙的要求/)
})


test('2026-11-21 文档重排：接手须知在正文最前、原话单独成节、断点来自事件', () => {
  const events = [
    userEvent('用户要求一', 1),
    userEvent('用户要求二', 2),
    assistantEvent('最后一次动作的说明', 3),
    { type: 'todo/write', seq: 4, time: 4, data: { todos: [{ content: '重拍截图', status: 'in_progress' }] } },
    { type: 'turn/end', seq: 5, time: 5, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
  ]
  const built = buildHandoffDocument({ meta: { ...META, title: '无限画布 UI' }, events, sessionId: 'session-refactor' })
  assert.equal(built.ok, true)
  const doc = built.doc
  const reception = doc.indexOf('## 接手须知（先看这一段）')
  const firstSection = doc.indexOf('## 用户需求')
  assert.ok(reception >= 0 && reception < firstSection, '接手须知必须在 5 个小节之前')
  assert.match(doc, /旧会话停在：最后一次动作的说明/)
  assert.match(doc, /最后一条用户指令：用户要求二/)
  assert.match(doc, /上一轮结束状态：被你中止/)
  assert.match(doc, /你的第一个动作：重拍截图/)
  const quotes = doc.indexOf('## 用户最近 2 轮原话（仅用户侧，原样）')
  assert.ok(quotes > doc.indexOf('## 接下来做什么'), '用户原话单独成节，排在 5 个小节之后')
  assert.match(doc, /1\. 用户要求一/)
  assert.match(doc, /2\. 用户要求二/)
})

test('2026-11-21 文档上限：已完成最多 5 条，超出部分折叠成一句话', () => {
  const events = [
    userEvent('做点事', 1),
    { type: 'todo/write', seq: 2, time: 2, data: { todos: Array.from({ length: 8 }, (_, index) => ({ content: `已完成 ${index + 1}`, status: 'completed' })) } },
    { type: 'user/message', seq: 3, time: 3, data: { content: [{ type: 'text', text: '## 用户需求\n把活干完。' }] } },
  ]
  const built = buildHandoffDocument({ meta: META, events, sessionId: 'session-caps' })
  assert.equal(built.ok, true)
  assert.match(built.doc, /已完成 5/)
  assert.doesNotMatch(built.doc, /已完成 6/)
  assert.match(built.doc, /还有 3 项已完成/)
})
