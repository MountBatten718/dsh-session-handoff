// 内核桥接层单测（P2-17）：失败**不留在缓存里**（下次可重试）+ 原始错误作为 cause 带上。
//
// 本文件不依赖真实内核模块是否装得上：把加载器做成可注入依赖，模拟
// "宿主解析器就绪前失败、就绪之后成功"的时序。

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  kernelLlmAvailable,
  loadKernelLlm,
  setKernelLlmImporter,
} from '../lib/dsh-llm-bridge.mjs'

// 每个用例后恢复默认加载器，避免用例之间互相污染。
test.afterEach(() => setKernelLlmImporter(undefined))

test('加载失败不留在缓存里（第二次会真的重试），并保留原始 cause', async () => {
  const rootCause = new Error('Cannot find package @deepseek-ai/dsh-llm')
  let calls = 0
  setKernelLlmImporter(async () => {
    calls += 1
    throw rootCause
  })

  await assert.rejects(loadKernelLlm(), (error) => {
    assert.match(error.message, /无法加载宿主内核模块 @deepseek-ai\/dsh-llm/, '要给人话错误')
    assert.equal(error.cause, rootCause, '原始错误必须作为 cause 保留（旧实现直接丢了）')
    return true
  })
  assert.equal(calls, 1)

  // 关键：失败后缓存必须被清空 —— 第二次调用要真的再试一次（旧实现永久缓存失败）。
  await assert.rejects(loadKernelLlm(), (error) => error.cause === rootCause)
  assert.equal(calls, 2, '第一次失败后必须允许重试')
})

test('第一次失败（解析器没就绪）、第二次成功：不会永久降级', async () => {
  let calls = 0
  const fakeKernel = { BlockAssembler: class BlockAssembler {} }
  setKernelLlmImporter(async () => {
    calls += 1
    if (calls === 1) throw new Error('宿主解析器还没就绪')
    return fakeKernel
  })

  assert.equal(await kernelLlmAvailable(), false, '第一次不可用')
  assert.equal(await kernelLlmAvailable(), true, '失败被清出缓存后第二次能成功')
  assert.equal(calls, 2)

  assert.equal(await loadKernelLlm(), fakeKernel, '成功结果被缓存复用')
  assert.equal(calls, 2, '成功后不该重复 import')
})

test('成功结果复用同一个 Promise（不重复加载）', async () => {
  let calls = 0
  const fakeKernel = { BlockAssembler: class BlockAssembler {} }
  setKernelLlmImporter(() => {
    calls += 1
    return Promise.resolve(fakeKernel)
  })
  const [first, second] = await Promise.all([loadKernelLlm(), loadKernelLlm()])
  assert.equal(first, fakeKernel)
  assert.equal(second, fakeKernel)
  assert.equal(calls, 1)
})

test('默认加载器（真实内核不可解析）也只降级、不抛', async () => {
  setKernelLlmImporter(undefined)
  const available = await kernelLlmAvailable()
  // 本仓库不装 @deepseek-ai/* ⇒ 正常应为 false；即便某些机器装上了也只允许是布尔值。
  assert.equal(typeof available, 'boolean')
  if (available === false) {
    await assert.rejects(loadKernelLlm(), (error) => {
      assert.equal(error.cause === undefined || error.cause === null, false, '降级错误必须带 cause')
      return true
    })
  }
})
