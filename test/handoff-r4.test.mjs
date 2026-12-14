// R4（2026-10-17）手动换会话：留言入档 + 技能引用（A2 / A3 / A4 / D1 / D3 / D4 / PK-030）。
//
// 纯 Node（node --test）：假 ctx + 真临时文件（只写 CodexSpace/tmp，不碰 ~/.dsh）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeHandoffDocument, checkHandoffDocument, countSubstantiveSections, HANDOFF_DOC_SECTIONS, HANDOFF_NOTE_SECTION } from '../lib/handoff-doc.mjs'
import { normalizeNote, normalizeSkillRefs } from '../lib/handoff-note.mjs'
import { createRpcService, skillGroupOfPath, truncateOneLine } from '../lib/handoff-rpc.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'
import { MAX_NOTE_CHARS, R4_TEXTS } from '../lib/constants.mjs'
import { performHandoff } from '../lib/handoff-exec.mjs'

const META = {
  fromSession: 's1',
  cwd: '/tmp',
  modelRoute: { provider: 'p', model: 'm' },
  agentPreset: undefined,
  trigger: { reason: 'manual' },
  chain: { chainId: 'c', index: 1 },
  createdAt: 1700000000000,
}

const SECTIONS = Object.fromEntries(HANDOFF_DOC_SECTIONS.map((title) => [title, title === '接下来做什么' ? '继续把测试跑通并更新交接文档' : `内容 ${title}`]))

test('A2：留言逐字符原样进文档（含双空格 / 空行 / 尾换行 / 一整行 ## 用户需求）', () => {
  const note = 'a  b\n\n## 用户需求\nc 你\n'
  const doc = composeHandoffDocument({ meta: META, sections: SECTIONS, noteSection: note })
  assert.ok(doc.includes(`## ${HANDOFF_NOTE_SECTION}\n${note}\n`), '留言必须原样直插（含尾换行）')
  // 位置：头部之后、5 小节之前
  const noteIndex = doc.indexOf(`## ${HANDOFF_NOTE_SECTION}`)
  const userIndex = doc.indexOf('## 用户需求')
  assert.ok(noteIndex > 0 && userIndex > noteIndex, '留言节必须排在 ## 用户需求 之前')
  // 结构化门禁不受留言里的假标题影响（真实调用路径传 sections）
  assert.equal(checkHandoffDocument(doc, SECTIONS).ok, true)
})

test('A3：留空 ⇒ 整节不出现（连「（无）」都不写），仍是 5 小节', () => {
  for (const empty of [undefined, '']) {
    const doc = composeHandoffDocument({ meta: META, sections: SECTIONS, noteSection: empty })
    assert.equal(doc.includes(HANDOFF_NOTE_SECTION), false)
    for (const title of HANDOFF_DOC_SECTIONS) assert.ok(doc.includes(`## ${title}`))
  }
})

test('A4：留言节不计入实体小节计数；门禁阈值一个字不改', () => {
  // 留言再长也不进 sections ⇒ countSubstantiveSections 完全不受影响
  const before = countSubstantiveSections(SECTIONS)
  const doc = composeHandoffDocument({ meta: META, sections: SECTIONS, noteSection: '很长很长的留言'.repeat(50) })
  assert.equal(countSubstantiveSections(SECTIONS), before)
  assert.equal(HANDOFF_DOC_SECTIONS.length, 5, '既有的 5 小节数组不能动')
  assert.equal(HANDOFF_DOC_SECTIONS.includes(HANDOFF_NOTE_SECTION), false, '留言节不许进 HANDOFF_DOC_SECTIONS')
  // 全空 sections + 超长留言：`接下来做什么` 仍被门禁卡住（留言不豁免它）
  const emptySections = Object.fromEntries(HANDOFF_DOC_SECTIONS.map((title) => [title, '']))
  const gated = composeHandoffDocument({ meta: META, sections: emptySections, noteSection: '留言'.repeat(300) })
  assert.equal(checkHandoffDocument(gated, emptySections).code, 'next-step-too-short')
  assert.equal(countSubstantiveSections(emptySections), 0)
})

test('host 归一化：留言零改写、按码点截 500、纯空白 = 没留言', () => {
  assert.deepEqual(normalizeNote('  a  b\n\nc  '), { note: '  a  b\n\nc  ', truncated: false }, '不 trim、不折叠空白')
  assert.deepEqual(normalizeNote('   '), { note: undefined, truncated: false }, '纯空白 = 没留言')
  assert.deepEqual(normalizeNote(''), { note: undefined, truncated: false })
  assert.deepEqual(normalizeNote(123), { note: undefined, truncated: false })
  const long = '字'.repeat(MAX_NOTE_CHARS + 10)
  const cut = normalizeNote(long)
  assert.equal(Array.from(cut.note).length, MAX_NOTE_CHARS)
  assert.equal(cut.truncated, true)
  // emoji 按码点截：不能把代理对劈开
  const emoji = '😀'.repeat(3)
  assert.equal(normalizeNote(emoji).note, emoji)
})

test('host 归一化：skillRefs 去重 / 限长 / 只存引用；非数组 ⇒ 没有', () => {
  assert.deepEqual(normalizeSkillRefs(['a', 'a', 'b']).skillRefs, ['a', 'b'])
  assert.deepEqual(normalizeSkillRefs('x'), { skillRefs: undefined, dropped: 0 })
  assert.deepEqual(normalizeSkillRefs(['', 'a']).skillRefs, ['a'])
  assert.equal(normalizeSkillRefs(Array.from({ length: 60 }, (_, i) => `s${i}`)).skillRefs.length <= 50, true)
})

test('D1 分组：<发布者>--<技能名> ⇒ market；local--<name> 与其他 ⇒ local', () => {
  assert.equal(skillGroupOfPath('/home/u/.dsh/skills/opencode-go--anti-fraud/SKILL.md'), 'market')
  assert.equal(skillGroupOfPath('/home/u/.dsh/skills/local--my-skill/SKILL.md'), 'local')
  assert.equal(skillGroupOfPath('/home/u/.dsh/skills/plain-skill/SKILL.md'), 'local')
  assert.equal(skillGroupOfPath(undefined), 'local')
})

test('说明截断：超长说明截成一句话（不返回 undefined）', () => {
  assert.equal(truncateOneLine('短说明'), '短说明')
  assert.equal(Array.from(truncateOneLine('x'.repeat(300))).length <= 121, true)
})

test('D4 listSkills：显示名读 SKILL.md 头部 display_name（D3），失败回落 name；分组按 D1；裸值', async () => {
  // 临时物按《宪法》§4.3 放工作区 `CodexSpace/tmp/`，不放系统 /tmp。
  const tmpRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tmp')
  const dir = join(tmpRoot, `r4-skills-${process.pid}`)
  mkdirSync(join(dir, 'opencode-go--anti-fraud'), { recursive: true })
  mkdirSync(join(dir, 'plain-skill'), { recursive: true })
  writeFileSync(join(dir, 'opencode-go--anti-fraud', 'SKILL.md'), '---\nname: anti-fraud\ndisplay_name: 反欺诈助手\ndescription: x\n---\n正文\n')
  writeFileSync(join(dir, 'plain-skill', 'SKILL.md'), '# 没有 frontmatter\n')
  try {
    const service = createRpcService({
      ctx: {
        get: (name) => (name === 'sessionSkillCatalog'
          ? {
              list: async () => ({
                skills: [
                  { name: 'anti-fraud', path: join(dir, 'opencode-go--anti-fraud', 'SKILL.md'), description: '一句话说明' },
                  { name: 'plain-skill', path: join(dir, 'plain-skill', 'SKILL.md'), description: '普通' },
                  { name: 'no-path', description: '没有 path' },
                ],
              }),
            }
          : undefined),
      },
      controller: { decisions: { list: () => [] } },
      configStore: { config: resolveConfig({}), update: async () => ({ ok: true, rejected: [] }) },
      reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
    })
    const result = await service.listSkills('s1')
    // 裸值：只有 skills 一个键（PK-030：不许 {ok,value} 信封）
    assert.deepEqual(Object.keys(result), ['skills'])
    const byName = Object.fromEntries(result.skills.map((entry) => [entry.name, entry]))
    assert.equal(byName['anti-fraud'].displayName, '反欺诈助手', 'D3：显示名要读 SKILL.md 头部')
    assert.equal(byName['anti-fraud'].group, 'market', 'D1：<发布者>--<技能名> ⇒ market')
    assert.equal(byName['anti-fraud'].ref, 'anti-fraud')
    assert.equal(byName['plain-skill'].displayName, 'plain-skill', '没有 display_name ⇒ 回落 name')
    assert.equal(byName['plain-skill'].group, 'local')
    assert.equal(byName['no-path'].group, 'local', '没有 path ⇒ 本地安装兜底')
    assert.deepEqual(result.skills.map((entry) => entry.group), ['local', 'local', 'market'], '组顺序固定：本地在前、市场在后')
    assert.equal(result.skills[result.skills.length - 1].group, 'market', '市场安装组排在最后')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('D4 listSkills：服务缺失 / 内核抛错 一律 throw（客户端翻成面板错误态）', async () => {
  const build = (ctx) => createRpcService({ ctx, controller: { decisions: { list: () => [] } }, configStore: { config: resolveConfig({}), update: async () => ({ ok: true, rejected: [] }) }, reporter: { rowsFor: async () => ({ rows: [], errors: [] }) } })
  await assert.rejects(build({ get: () => undefined }).listSkills('s1'), /没有 skills\/list 端点/)
  await assert.rejects(build({ get: (name) => (name === 'sessionSkillCatalog' ? { list: async () => { throw new Error('registry absent') } } : undefined) }).listSkills('s1'), /读取技能目录失败/)
})

test('RPC handoffNow：第三参可选，归一化后交给控制器；不传时等于旧行为', async () => {
  const seen = []
  const build = () => createRpcService({
    ctx: { get: () => undefined },
    controller: { decisions: { list: () => [] }, handoffNow: async (request) => { seen.push(request); return { ok: true, queued: false, childSessionId: 'c1' } } },
    configStore: { config: resolveConfig({}), update: async () => ({ ok: true, rejected: [] }) },
    reporter: { rowsFor: async () => ({ rows: [], errors: [] }) },
  })
  const oldWay = await build().handoffNow('s1', 'client')
  assert.deepEqual(Object.keys(oldWay).sort(), ['childSessionId', 'error', 'ok', 'queued', 'reason'], '出参形状不变（裸值、无信封）')
  assert.equal(seen[0].note, undefined, '不传第三参 ⇒ 不塞 note（逐字节等于旧行为）')
  await build().handoffNow('s1', 'client', { note: '  原文  ', skillRefs: ['a', 'a'] })
  assert.equal(seen[1].note, '  原文  ', '留言零改写')
  assert.deepEqual(seen[1].skillRefs, ['a'])
})

test('R4 文案常量逐字（清单 §1）', () => {
  assert.equal(R4_TEXTS.CARD_TITLE, '要现在换会话吗？')
  assert.equal(R4_TEXTS.NOTE_LABEL, '给下一个会话留一句话')
  assert.equal(R4_TEXTS.SKILL_GROUP_LOCAL, '本地安装')
  assert.equal(R4_TEXTS.SKILL_GROUP_MARKET, '市场安装')
  assert.equal(R4_TEXTS.CONFIRM, '换会话')
  assert.equal(R4_TEXTS.CANCEL, '取消')
})

test('A2 端到端：performHandoff 把留言原样写进文档，且不走叙事模型', async () => {
  const events = [
    { type: 'user/message', seq: 0, time: 0, data: { goal: { objective: '把 A 做完' } } },
    { type: 'assistant/message', seq: 1, time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做了一半' }] } } },
  ]
  const childEvents = []
  const child = { id: 'c1', header: {}, events: childEvents, append: () => {} }
  child.snapshotEvents = () => childEvents
  const session = { id: 's1', header: { cwd: '/tmp', title: '老任务' }, snapshotEvents: () => events }
  let narrateCalls = 0
  const ctx = {
    get: (name) => (name === 'sessionTitle'
      ? { rename: async (target, title) => { if (Array.isArray(target.events)) target.events.push({ type: 'session/title', data: { title } }) } }
      : undefined),
    agents: { get: () => undefined, create: async (request) => { child.id = request.sessionId; return { agent: { session: child, followup: () => {} } } } },
  }
  const note = 'a  b\n\nc 你\n'
  const result = await performHandoff({
    ctx,
    config: resolveConfig({ summaryMode: 'structured' }),
    session,
    reason: 'manual',
    note,
    deps: {
      createUserMessage: (input) => input,
      newSessionId: () => 'child-1',
      now: () => 1700000000000,
      narrate: async () => { narrateCalls += 1; return undefined },
    },
  })
  assert.equal(result.ok, true)
  assert.ok(result.doc.includes(`## ${HANDOFF_NOTE_SECTION}\n${note}\n`), '留言逐字符进文档')
  assert.equal(narrateCalls, 0, '留言不经过叙事模型')
})


test('QA P2：绕过 RPC 直调 performHandoff 时，纯空白留言必须被视为没留言（不产出一节空格）', async () => {
  const events = [
    { type: 'user/message', seq: 0, time: 0, data: { goal: { objective: '把 A 做完' } } },
    { type: 'assistant/message', seq: 1, time: 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: '做了一半' }] } } },
  ]
  const childEvents = []
  const child = { id: 'c1', header: {}, events: childEvents, append: () => {} }
  child.snapshotEvents = () => childEvents
  const session = { id: 's1', header: { cwd: '/tmp', title: '老任务' }, snapshotEvents: () => events }
  const ctx = {
    get: (name) => (name === 'sessionTitle'
      ? { rename: async (target, title) => { if (Array.isArray(target.events)) target.events.push({ type: 'session/title', data: { title } }) } }
      : undefined),
    agents: { get: () => undefined, create: async (request) => { child.id = request.sessionId; return { agent: { session: child, followup: () => {} } } } },
  }
  const result = await performHandoff({
    ctx,
    config: resolveConfig({ summaryMode: 'structured' }),
    session,
    reason: 'manual',
    // 故意传纯空白（模拟绕过 RPC 归一化直调）
    note: '   \n\t  ',
    deps: { createUserMessage: (input) => input, newSessionId: () => 'child-1', now: () => 1700000000000 },
  })
  assert.equal(result.ok, true)
  assert.equal(result.doc.includes(HANDOFF_NOTE_SECTION), false, '纯空白留言不许产出留言节')
})

test('接线守卫（2026-12-05 留言丢失事故）：index.mjs 的 handoffNow 双签名适配器两条分支都必须透传第三参', async () => {
  // 事故回顾：旧适配器对象分支只传 (sessionId, source)、位置分支只传 (sessionId)，
  // 网关送来的 options（留言 + 技能引用）从来没进过 RPC 服务 ⇒ 交接文档里
  // 「交接人留言」一节从未出现过。这里守住两件事：
  //   1) 位置调用（网关）三分支原样透传；
  //   2) 对象调用（同进程插件）把 note / skillRefs 拼回第三参。
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  assert.match(source, /: rpcHandoffNow\(request, sourceArg, optionsArg\)\)/,
    '位置调用分支必须三参透传（source 与 options 不许丢）')
  assert.match(source, /note: request\.note \?\? optionsArg\?\.note/,
    '对象调用分支必须把 note 拼回第三参')
  assert.match(source, /skillRefs: request\.skillRefs \?\? optionsArg\?\.skillRefs/,
    '对象调用分支必须把 skillRefs 拼回第三参')
})
