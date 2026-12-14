// RPC 线上形状单测（纯 Node：node --test，零依赖）。
//
// 背景（2026-10-10 实机事故 · "按钮点了没反应"）：
//   `index.mjs` 曾经把 `handoffNow` / `cancelPending` 覆盖成"直接返回控制器原始结果"，
//   绕过了 `handoff-rpc.mjs` 的 `normalizeHandoffResult()`。而宿主与客户端的编解码是**严格**的：
//     - 多一个键 → `unexpected key`（控制器结果带了 `sessionId`）
//     - 少一个键 → `missing key`（失败/排队结果没有 `childSessionId`）
//   ⇒ 响应校验失败 ⇒ 客户端 `await remote.handoffNow(...)` 直接 reject（且没有 try/catch）
//     ⇒ 界面既不提示成功也不提示失败，按钮永远卡在"处理中…"。
//
// 本文件用**宿主清单里的真实返回 codec**守住这条线：控制器的结果必须先归一化再上线。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { TYPERT } from '../lib/typert.host.mjs'
import { normalizeHandoffResult } from '../lib/handoff-rpc.mjs'

/** 清单里 `handoffNow` 的返回 codec（与运行时用的是同一个）。 */
const resultCodec = TYPERT.invocations.find((entry) => entry.method === 'handoffNow').result.create()

/** 控制器会返回的几种原始形状（都带 `sessionId`，失败/排队还没有 `childSessionId`）。 */
const rawSuccess = { ok: true, queued: false, childSessionId: 'session-child', reason: 'manual', sessionId: 'session-origin' }
const rawQueued = { ok: true, queued: true, reason: 'unsafe-point', sessionId: 'session-origin' }
const rawFailed = { ok: false, queued: false, reason: 'events-unavailable', error: '读不到会话事件', sessionId: 'session-origin' }

test('线上形状：控制器原始结果**不能**直接上线（这条就是那个 bug）', () => {
  for (const [name, raw] of [['成功', rawSuccess], ['排队', rawQueued], ['失败', rawFailed]]) {
    assert.throws(
      () => resultCodec.parse(raw),
      /unexpected key|missing key/,
      `${name}路径的原始结果必须被严格 codec 拒绝（否则说明 codec 变松了，本测试要重新评估）`,
    )
  }
})

test('线上形状：归一化之后必须被严格 codec 接受（成功/排队/失败三种都要）', () => {
  for (const [name, raw] of [['成功', rawSuccess], ['排队', rawQueued], ['失败', rawFailed]]) {
    const wire = normalizeHandoffResult(raw, 'session-origin')
    assert.deepEqual(Object.keys(wire).sort(), ['childSessionId', 'error', 'ok', 'queued', 'reason'], `${name}：只许有 schema 里的 5 个键`)
    assert.doesNotThrow(() => resultCodec.parse(wire), `${name}：归一化结果必须能过严格 codec`)
  }
  // 归一化要补 null、不许出现 undefined
  assert.deepEqual(normalizeHandoffResult(rawQueued, 's'), { ok: true, queued: true, childSessionId: null, reason: 'unsafe-point', error: null })
  assert.deepEqual(normalizeHandoffResult(rawFailed, 's'), { ok: false, queued: false, childSessionId: null, reason: 'events-unavailable', error: '读不到会话事件' })
})

test('接线守卫：index.mjs 注入的 handoffNow/cancelPending 必须走归一化实现', async () => {
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  // 反面：不许再把控制器原始结果直接塞进 RPC 服务对象
  assert.doesNotMatch(
    source,
    /handoffNow:\s*\([^)]*\)\s*=>\s*controller\.handoffNow\(/,
    'index.mjs 不许把 RPC 端点直接接到 controller 上（会绕过 normalizeHandoffResult）',
  )
  assert.doesNotMatch(source, /cancelPending:\s*\([^)]*\)\s*=>\s*controller\.cancelPending\(/)
  // 正面：注入前先抓住 RPC 服务自己的（已归一化）实现
  assert.match(source, /rpcHandoffNow\s*=\s*rpc\.handoffNow\.bind\(rpc\)/)
  assert.match(source, /rpcCancelPending\s*=\s*rpc\.cancelPending\.bind\(rpc\)/)
})
