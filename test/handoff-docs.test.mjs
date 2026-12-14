// 交接文档落盘测试：目录解析（**绝不写用户项目目录**）、文件名、列目录、读失败降级。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_DOC_DIR_NAME,
  MAX_LISTED_DOCS,
  docFileName,
  listHandoffDocs,
  persistHandoffDoc,
  resolveDocDir,
  resolveDshHome,
  reasonLabelOf,
} from '../lib/handoff-docs.mjs'

test('resolveDshHome：DSH_HOME 优先，其次 ~/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '/tmp/dsh-dev' }), '/tmp/dsh-dev')
  assert.match(resolveDshHome({}), /\.dsh$/)
})

test('resolveDocDir：配置优先；否则落在 DSH 数据目录下（NG-3：绝不写用户项目目录）', () => {
  const configured = resolveDocDir({ configuredDir: '/tmp/my-docs' })
  assert.deepEqual(configured, { dir: '/tmp/my-docs', source: 'configured' })

  const fallback = resolveDocDir({ configuredDir: '   ', dshHome: '/tmp/dsh-home' })
  assert.equal(fallback.source, 'dsh-home')
  assert.equal(fallback.dir, `/tmp/dsh-home/${DEFAULT_DOC_DIR_NAME}`)

  const fromEnv = resolveDocDir({ env: { DSH_HOME: '/tmp/dev-home' } })
  assert.equal(fromEnv.dir, `/tmp/dev-home/${DEFAULT_DOC_DIR_NAME}`)
})

test('resolveDocDir：**相对路径**被拒绝并回退默认目录（P2-6：不许写进用户项目目录）', () => {
  // 落盘接线后这条才真正可触发：相对路径会以进程 cwd（用户项目目录）为基准。
  const relative = resolveDocDir({ configuredDir: 'handoff-docs', dshHome: '/tmp/dsh-home' })
  assert.equal(relative.dir, `/tmp/dsh-home/${DEFAULT_DOC_DIR_NAME}`, '相对路径必须回退，不能以 cwd 为基准')
  assert.equal(relative.source, 'dsh-home')
  assert.equal(relative.ignoredConfiguredDir, 'handoff-docs', '要能被调用方看见并告警')

  // 绝对路径照常生效
  const absolute = resolveDocDir({ configuredDir: '/tmp/ok-docs', dshHome: '/tmp/dsh-home' })
  assert.deepEqual(absolute, { dir: '/tmp/ok-docs', source: 'configured' })
})

test('docFileName：时间戳 + 会话短码，且**不含路径分隔符**（防目录穿越）', () => {
  const name = docFileName({ sessionId: '../../etc/passwd', at: 0 })
  assert.equal(name.includes('/'), false)
  assert.equal(name.includes('..'), false)
  assert.match(name, /\.md$/)
  assert.match(name, /^1970-01-01T00-00-00-000Z-etcpasswd\.md$/, '非 [A-Za-z0-9_-] 一律剔除后剩下的短码')
})

test('persistHandoffDoc：正常落盘返回路径；写盘失败只回 ok:false（不回滚换会话）', async () => {
  const writes = []
  const ok = await persistHandoffDoc({
    dir: '/tmp/docs',
    fileName: 'a.md',
    content: '# hi',
    deps: {
      mkdir: async (dir, options) => { writes.push(['mkdir', dir, options]) },
      writeFile: async (path, content, encoding) => { writes.push(['write', path, content, encoding]) },
    },
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.path, '/tmp/docs/a.md')
  assert.deepEqual(writes[0], ['mkdir', '/tmp/docs', { recursive: true }])

  const failed = await persistHandoffDoc({
    dir: '/tmp/docs',
    fileName: 'a.md',
    content: 'x',
    deps: { mkdir: async () => {}, writeFile: async () => { throw new Error('EACCES') } },
  })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /EACCES/)
})

test('listHandoffDocs：目录不存在 → exists:false 且不抛；只列 .md 且新的在前', async () => {
  const missing = await listHandoffDocs({ dir: '/nope', deps: { readdir: async () => { throw new Error('ENOENT') } } })
  assert.deepEqual(missing, { dir: '/nope', exists: false, files: [] })

  const listed = await listHandoffDocs({
    dir: '/tmp/docs',
    deps: {
      readdir: async () => ['old.md', 'new.md', 'note.txt'],
      stat: async (path) => ({ isFile: () => true, size: path.includes('new.md') ? 200 : 100, mtimeMs: path.includes('new.md') ? 2000 : 1000 }),
    },
  })
  assert.equal(listed.exists, true)
  assert.deepEqual(listed.files.map((file) => file.name), ['new.md', 'old.md'])
  assert.equal(listed.files[0].bytes, 200)
})

test('listHandoffDocs：stat 抛错的条目直接跳过（不因为一个坏文件列不出来）', async () => {
  const listed = await listHandoffDocs({
    dir: '/tmp/docs',
    deps: {
      readdir: async () => ['bad.md', 'good.md'],
      stat: async (path) => {
        if (path.includes('bad.md')) throw new Error('EIO')
        return { isFile: () => true, size: 1, mtimeMs: 2 }
      },
    },
  })
  assert.deepEqual(listed.files.map((file) => file.name), ['good.md'])
})

test('MAX_LISTED_DOCS 是个有限值（面板不该把几万份文档一次拉回来）', () => {
  assert.equal(Number.isFinite(MAX_LISTED_DOCS), true)
  assert.equal(MAX_LISTED_DOCS <= 200, true)
})

test('docFileName：无效 at（NaN / Infinity）不抛，退回当前时间且格式保持稳定（P2-16）', () => {
  const before = Date.now()
  const name = docFileName({ sessionId: 'session-abc', at: Number.NaN })
  assert.match(name, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-session-abc\.md$/, '时间戳 + 短码格式必须稳定')
  // 把文件名里的时间戳还原成 ISO 再解析，确认用的是"当前时间"而不是 epoch
  const stamp = name.slice(0, 24).replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
  const parsed = Date.parse(stamp)
  assert.equal(Number.isNaN(parsed), false)
  assert.ok(parsed >= before - 1000 && parsed <= Date.now() + 1000, 'NaN 必须退回当前时间')

  // 有效 at 与兜底路径共用同一份 safeIsoTime 口径（格式逐字一致）
  assert.equal(docFileName({ sessionId: 'session-abc', at: 0 }), '1970-01-01T00-00-00-000Z-session-abc.md')
  assert.equal(docFileName({ sessionId: 'session-abc', at: Number.POSITIVE_INFINITY }) !== '', true)
})


test('reasonLabelOf：从文档头部解析触发原因，认不出就返回空串（不猜）', () => {
  assert.equal(reasonLabelOf('# 会话硬切交接文档\n\n- 触发原因：manual（{"source":"client"}）'), '手工接力')
  assert.equal(reasonLabelOf('- 触发原因：session-volume（{}）'), '会话体积到线')
  assert.equal(reasonLabelOf('- 触发原因：compaction-count'), '压缩次数到线')
  assert.equal(reasonLabelOf('- 触发原因：replace-threshold'), '替代模式到线')
  // 未知原因 / 没有这一行 / 非字符串：一律空串，让界面少显示个标签，不要瞎猜
  assert.equal(reasonLabelOf('- 触发原因：something-new'), '')
  assert.equal(reasonLabelOf('# 没有触发原因行'), '')
  assert.equal(reasonLabelOf(undefined), '')
})

test('listHandoffDocs：每项都带 reason（读头部解析；读失败也不影响列出文档）', async () => {
  const listed = await listHandoffDocs({
    dir: '/tmp/docs',
    deps: {
      readdir: async () => ['a.md', 'b.md'],
      stat: async (p) => ({ isFile: () => true, size: 10, mtimeMs: p.endsWith('a.md') ? 2 : 1 }),
      readHead: async (p) => {
        if (p.endsWith('a.md')) return '- 触发原因：manual'
        throw new Error('读不动（模拟）')
      },
    },
  })
  assert.equal(listed.files[0].name, 'a.md')
  assert.equal(listed.files[0].reason, '手工接力')
  assert.equal(listed.files[1].reason, '', '读不出来的那份也要照样列出来，只是没有标签')
})
