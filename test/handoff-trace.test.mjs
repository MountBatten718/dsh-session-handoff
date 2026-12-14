// 硬切黑匣子单测（纯 Node：node --test，零依赖）。
//
// 守四件事：① 开着的时候确实能追加写盘；② **测试环境默认关闭**，
// 免得跑单测时把诊断记录写进用户真实的 `~/.dsh`；
// ③ P2-2：长字符串（交接文档正文）在 push 时统一脱敏，绝不写进黑匣子；
// ④ P2-1：超过大小上限时轮转成 `.1`（用注入的假 fs，不碰真实磁盘）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_FIELD_CHARS,
  MAX_TRACE_BYTES,
  TRACE_DIR_NAME,
  TRACE_FILE_NAME,
  TRACE_ROTATED_SUFFIX,
  createTrace,
  resolveTraceHome,
  sanitizeTraceData,
} from '../lib/handoff-trace.mjs'

const tempHome = () => mkdtempSync(join(tmpdir(), 'handoff-trace-'))

test('黑匣子：开启时追加写盘，且重复 flush 不重复写', () => {
  const home = tempHome()
  const trace = createTrace({ dshHome: home, env: {}, now: () => 1_700_000_000_000 })
  assert.equal(trace.enabled, true)
  trace.push('start', { sessionId: 's-1', eventCount: 3 })
  trace.push('done', { ok: true })
  trace.flush()

  const path = join(home, TRACE_DIR_NAME, TRACE_FILE_NAME)
  const lines = readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].stage, 'start')
  assert.equal(lines[0].eventCount, 3)
  assert.equal(lines[1].ok, true)
  assert.match(lines[0].at, /^2023-11-14T/)

  trace.flush()
  assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 2, '重复 flush 不许重复写')
})

test('黑匣子：测试环境默认关闭；显式 DSH_HANDOFF_TRACE=on 可强制打开', () => {
  const home = tempHome()
  const path = join(home, TRACE_DIR_NAME, TRACE_FILE_NAME)

  const off = createTrace({ dshHome: home, env: { NODE_TEST_CONTEXT: 'child-v8' } })
  assert.equal(off.enabled, false)
  off.push('start', {})
  off.flush()
  assert.equal(existsSync(path), false, '测试环境不许往真实目录写诊断文件')

  const on = createTrace({ dshHome: home, env: { NODE_TEST_CONTEXT: 'child-v8', DSH_HANDOFF_TRACE: 'on' } })
  assert.equal(on.enabled, true)
  on.push('start', {})
  on.flush()
  assert.equal(existsSync(path), true)

  const forcedOff = createTrace({ dshHome: home, env: { DSH_HANDOFF_TRACE: 'off' } })
  assert.equal(forcedOff.enabled, false)
})

test('resolveTraceHome：DSH_HOME 优先，否则回落 ~/.dsh', () => {
  assert.equal(resolveTraceHome({ DSH_HOME: '/tmp/other-dsh' }), '/tmp/other-dsh')
  assert.match(resolveTraceHome({}), /\.dsh$/)
})

/**
 * 造一个能观测轮转的假 fs（绝不碰真实磁盘）。
 * @param {{size?: number, failRename?: boolean}} [options] - 选项。
 * @returns {object} 假 fs 与观测句柄。
 */
function createFakeFs({ size = 0, failRename = false } = {}) {
  const state = { size }
  const writes = []
  const renames = []
  return {
    state,
    writes,
    renames,
    statSync: () => ({ size: state.size }),
    mkdirSync: () => {},
    rmSync: () => {},
    renameSync: (from, to) => {
      renames.push({ from, to })
      if (failRename) throw new Error('EPERM: fake rename failed')
      state.size = 0 // 轮转后主文件是新的空文件
    },
    appendFileSync: (path, data) => {
      writes.push({ path, data })
      state.size += data.length
    },
  }
}

// —— P2-2：统一脱敏 ——

test('P2-2：push 时长字符串被脱敏、短字符串原样保留', () => {
  const trace = createTrace({ dshHome: tempHome(), env: {} })
  const doc = '交接文档正文'.repeat(500) // 3000 字符，模拟整份交接文档
  trace.push('done', { doc, sessionId: 's-1', route: 'deepseek/chat', elapsedMs: 42 })

  const [line] = trace.lines
  assert.equal(line.doc, `[omitted ${doc.length} chars]`, '长文档正文必须变成省略标记')
  assert.equal(line.sessionId, 's-1')
  assert.equal(line.route, 'deepseek/chat')
  assert.equal(line.elapsedMs, 42)
  assert.equal(JSON.stringify(line).includes(doc.slice(0, 40)), false, '正文片段一个字符都不许落进黑匣子')
})

test(`P2-2：阈值边界 —— ${MAX_FIELD_CHARS} 字符原样、${MAX_FIELD_CHARS + 1} 字符脱敏`, () => {
  const keep = 'a'.repeat(MAX_FIELD_CHARS)
  const drop = 'b'.repeat(MAX_FIELD_CHARS + 1)
  assert.equal(sanitizeTraceData(keep), keep)
  assert.equal(sanitizeTraceData(drop), `[omitted ${MAX_FIELD_CHARS + 1} chars]`)
})

test('P2-2：嵌套对象/数组里的长字符串也被递归脱敏', () => {
  const long = 'x'.repeat(1000)
  const clean = sanitizeTraceData({
    error: 'boom',
    chain: { chainId: 'c-1', docs: [long, { nested: [long], short: 'ok' }] },
  })
  assert.equal(clean.error, 'boom')
  assert.equal(clean.chain.chainId, 'c-1')
  assert.equal(clean.chain.docs[0], '[omitted 1000 chars]')
  assert.equal(clean.chain.docs[1].nested[0], '[omitted 1000 chars]')
  assert.equal(clean.chain.docs[1].short, 'ok')
  assert.equal(JSON.stringify(clean).includes(long), false)
})

test('P2-2：循环引用不抛，替换成 [circular]', () => {
  const node = { stage: 'loop' }
  node.self = node
  const array = ['short']
  array.push(array)

  assert.doesNotThrow(() => sanitizeTraceData(node))
  assert.equal(sanitizeTraceData(node).self, '[circular]')
  assert.equal(sanitizeTraceData(array)[1], '[circular]')

  const trace = createTrace({ dshHome: tempHome(), env: {} })
  assert.doesNotThrow(() => trace.push('cyclic', node))
  assert.equal(trace.lines[0].self, '[circular]')
})

test('P2-2：共享引用（非循环）不被误判成 [circular]', () => {
  const shared = { id: 'shared-1' }
  const clean = sanitizeTraceData({ a: shared, b: shared })
  assert.deepEqual(clean.a, { id: 'shared-1' })
  assert.deepEqual(clean.b, { id: 'shared-1' })
})

// —— P2-1：大小上限与轮转（注入假 fs）——

test(`P2-1：超过 ${MAX_TRACE_BYTES} 字节时轮转成 ${TRACE_ROTATED_SUFFIX}，新内容写进新文件`, () => {
  const home = tempHome()
  const fake = createFakeFs({ size: MAX_TRACE_BYTES + 1 })
  const trace = createTrace({ dshHome: home, env: {}, fs: fake })
  const path = join(home, TRACE_DIR_NAME, TRACE_FILE_NAME)

  trace.push('done', { ok: true })
  trace.flush()

  assert.equal(fake.renames.length, 1, '超限必须轮转一次')
  assert.equal(fake.renames[0].from, path)
  assert.equal(fake.renames[0].to, `${path}${TRACE_ROTATED_SUFFIX}`)
  assert.equal(fake.writes.length, 1, '轮转后本次内容照写')
  assert.equal(fake.writes[0].path, path)
  assert.equal(JSON.parse(fake.writes[0].data.trim()).stage, 'done')
  assert.equal(trace.lines.length, 0, '写完清空缓冲')
})

test('P2-1：未超上限时不轮转，直接追加', () => {
  const home = tempHome()
  const fake = createFakeFs({ size: MAX_TRACE_BYTES }) // 边界：等于上限不算超
  const trace = createTrace({ dshHome: home, env: {}, fs: fake })

  trace.push('start', { sessionId: 's-1' })
  trace.flush()

  assert.equal(fake.renames.length, 0, '未超限不许轮转')
  assert.equal(fake.writes.length, 1)
})

test('P2-1：轮转失败不丢本次内容（直接追加到原文件）', () => {
  const home = tempHome()
  const fake = createFakeFs({ size: MAX_TRACE_BYTES + 1, failRename: true })
  const trace = createTrace({ dshHome: home, env: {}, fs: fake })

  trace.push('done', { ok: true })
  assert.doesNotThrow(() => trace.flush())

  assert.equal(fake.renames.length, 1)
  assert.equal(fake.writes.length, 1, '轮转失败也必须把本次内容写下去')
  assert.equal(fake.writes[0].path, join(home, TRACE_DIR_NAME, TRACE_FILE_NAME))
})

test('P2-1：fs 全部抛错时 flush 静默吞掉，不影响硬切', () => {
  const boom = () => { throw new Error('EACCES: fake') }
  const trace = createTrace({
    dshHome: tempHome(),
    env: {},
    fs: { statSync: boom, mkdirSync: boom, renameSync: boom, rmSync: boom, appendFileSync: boom },
  })
  trace.push('start', {})
  assert.doesNotThrow(() => trace.flush())
})
