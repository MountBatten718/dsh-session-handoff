// 投影读取兼容层：DSH 0.3 只有 getProjections，0.2 只有 stateOf/snapshot。
// 本测试锁死四种形态的判定，防止回归到"只认 stateOf、在 0.3 上静默读空"。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { canReadProjections, readProjection } from '../lib/projection-read.mjs'

const session = { id: 'session-x' }

test('0.3 形态：getProjections 的 values 里取键', () => {
  const registry = {
    getProjections(_session, keys) {
      assert.deepEqual(keys, ['turnOutline'])
      return { values: { turnOutline: { turns: [{ turn: 1 }] } }, meta: { turnOutline: { error: false } } }
    },
  }
  assert.deepEqual(readProjection(registry, session, 'turnOutline'), { turns: [{ turn: 1 }] })
})

test('0.3 形态：单元报错时返回 undefined（不把半截状态当结果）', () => {
  const registry = {
    getProjections: () => ({ values: {}, meta: { subagent: { error: true } } }),
  }
  assert.equal(readProjection(registry, session, 'subagent'), undefined)
})

test('0.3 形态：键未注册时返回 undefined', () => {
  const registry = { getProjections: () => ({ values: {}, meta: {} }) }
  assert.equal(readProjection(registry, session, 'nope'), undefined)
})

test('0.2 形态：只有 stateOf 时按单键读', () => {
  const registry = { stateOf: (_session, key) => (key === 'contextPressure' ? { contextWindow: 100_000 } : undefined) }
  assert.deepEqual(readProjection(registry, session, 'contextPressure'), { contextWindow: 100_000 })
})

test('旧构建形态：只有 snapshot 时按 values 读', () => {
  const registry = { snapshot: () => ({ values: { subagent: { mode: 'one-shot' } }, meta: {} }) }
  assert.deepEqual(readProjection(registry, session, 'subagent'), { mode: 'one-shot' })
})

test('服务缺失 / 会话缺失：一律 undefined，不抛', () => {
  assert.equal(readProjection(undefined, session, 'subagent'), undefined)
  assert.equal(readProjection({}, session, 'subagent'), undefined)
  assert.equal(readProjection({ stateOf: () => ({}) }, undefined, 'subagent'), undefined)
})

test('底层读取抛错时向上抛（调用方要靠它记录失败原因）', () => {
  const registry = { getProjections: () => { throw new Error('projection down') } }
  assert.throws(() => readProjection(registry, session, 'subagent'), /projection down/)
})

test('canReadProjections 只认三种真实读法', () => {
  assert.equal(canReadProjections(undefined), false)
  assert.equal(canReadProjections({}), false)
  assert.equal(canReadProjections({ getProjections: () => ({}) }), true)
  assert.equal(canReadProjections({ stateOf: () => ({}) }), true)
  assert.equal(canReadProjections({ snapshot: () => ({}) }), true)
})
