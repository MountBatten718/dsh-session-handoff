// RPC 可选入参的 `acceptsUndefined` 回归测试（2026-10-12 代码审查 P1-2）。
//
// 现象：设置页「查看已有交接文档」永远点不通。
// 链路（三段都来自宿主源码）：
//   1) 客户端调用 `readHandoffDoc(undefined, true)`；
//   2) 客户端网关 `if (value !== void 0) args[parameter.wire] = value`
//      ⇒ undefined 参数**根本不上线**，线上只有 `{ read: true }`；
//   3) 宿主 `assertExactArguments` 只在 `parameter.acceptsUndefined === true`
//      （或 `codec.mode === 'src-json'`）时放行缺席；本插件 codec 全是 strict
//      ⇒ 判 `missing "name"` ⇒ `gateway/arguments-invalid`。
//
// 纯 Node：node --test。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TYPERT } from '../lib/typert.host.mjs'

test('P1-2：所有"可省略"的入参都必须带 acceptsUndefined:true', () => {
  const offenders = []
  for (const invocation of TYPERT.invocations) {
    for (const parameter of invocation.parameters ?? []) {
      // "可省略"的判据：codec 接受 undefined（本插件用 optional(...) 包过）。
      let optionalCodec = false
      try {
        optionalCodec = parameter.codec.create().parse(undefined) === undefined
      } catch {
        optionalCodec = false
      }
      if (optionalCodec && parameter.acceptsUndefined !== true) {
        offenders.push(`${invocation.method}.${parameter.wire}`)
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `这些可选入参缺 acceptsUndefined，调用方一省略就 arguments-invalid：${offenders.join(', ')}`,
  )
})

test('P1-2：readHandoffDoc 的 name/read 都允许省略（这是"查看交接文档"能用的前提）', () => {
  const invocation = TYPERT.invocations.find((entry) => entry.method === 'readHandoffDoc')
  assert.ok(invocation, '清单里必须有 readHandoffDoc')
  for (const wire of ['name', 'read']) {
    const parameter = invocation.parameters.find((entry) => entry.wire === wire)
    assert.ok(parameter, `缺参数 ${wire}`)
    assert.equal(parameter.acceptsUndefined, true, `${wire} 必须允许缺席（客户端会传 undefined）`)
    assert.equal(parameter.codec.create().parse(undefined), undefined, `${wire} 的 codec 必须接受 undefined`)
  }
})

test('P1-2：stats 的三个可选入参同样允许省略', () => {
  const invocation = TYPERT.invocations.find((entry) => entry.method === 'stats')
  for (const wire of ['sessionIds', 'decisionLimit', 'decisionFilter']) {
    const parameter = invocation.parameters.find((entry) => entry.wire === wire)
    assert.ok(parameter, `缺参数 ${wire}`)
    assert.equal(parameter.acceptsUndefined, true, `${wire} 必须允许缺席`)
  }
})

test('P1-2：必填入参不许被顺手放水（防止把必填也标成可省略）', () => {
  const mustBeRequired = [
    'updateConfig.patch',
    'handoffNow.sessionId',
    'cancelPending.sessionId',
    'confirm.sessionId',
  ]
  for (const key of mustBeRequired) {
    const [method, wire] = key.split('.')
    const invocation = TYPERT.invocations.find((entry) => entry.method === method)
    const parameter = invocation.parameters.find((entry) => entry.wire === wire)
    assert.ok(parameter, `缺参数 ${key}`)
    assert.notEqual(parameter.acceptsUndefined, true, `${key} 是必填，不能放行缺席`)
  }
})
