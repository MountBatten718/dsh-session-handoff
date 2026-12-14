// 纯函数单测：`packageSpecFromError`（从 import 失败的**错误消息**里还原缺失包的包名）。
//
// 背景（独立复核员发现的既有缺陷，不是本轮改动引入）：
//   Node 26 的 `ERR_MODULE_NOT_FOUND` 在"包目录存在、入口文件缺失"时报的是**绝对路径**，
//   不再是包名：
//     Node ≤ 25 ：Cannot find package 'zod' imported from …
//     Node 26   ：Cannot find package '/…/node_modules/zod/index.js' imported from …
//   于是旧实现（直接取正则捕获组当包名）在 Node 26 上拿到路径 → 去 asar 里找 `dsh/node_modules//abs/path`
//   → 解出 0 个文件 → 兜底失效、照样抛错。
//
// ⚠️ 本文件**不依赖**本机 DSH 安装：只测纯函数 + 构造出来的错误消息。
//    真实 asar 的端到端验证在 test/typert-manifest.test.mjs / test/spec-conformance.test.mjs。

import test from 'node:test'
import assert from 'node:assert/strict'

import { packageSpecFromError } from '../scripts/dsh-kernel.mjs'

test('Node ≤ 25 形态：消息里直接是包名 → 原样返回', () => {
  assert.equal(packageSpecFromError("Cannot find package 'zod' imported from /repo/probe.mjs"), 'zod')
  assert.equal(
    packageSpecFromError("Cannot find package '@scope/pkg' imported from /repo/probe.mjs"),
    '@scope/pkg',
  )
})

test('Node 26 形态：绝对路径 → 反推普通包名', () => {
  assert.equal(
    packageSpecFromError(
      "Cannot find package '/private/tmp/dsh-e2e/node_modules/zod/index.js' imported from /private/tmp/dsh-e2e/probe.mjs",
    ),
    'zod',
  )
  // 真实 DSH 安装包里的形态（app.asar 段 + dsh/node_modules）
  assert.equal(
    packageSpecFromError(
      "Cannot find package '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/ws/index.js' imported from /tmp/scope/x.js",
    ),
    'ws',
  )
})

test('Node 26 形态：绝对路径 → 反推作用域包名', () => {
  assert.equal(
    packageSpecFromError("Cannot find package '/…/node_modules/@scope/pkg/dist/x.js' imported from /repo/probe.mjs"),
    '@scope/pkg',
  )
  assert.equal(
    packageSpecFromError(
      "Cannot find module '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-typert-loader/lib/index.js' imported from /tmp/x.js",
    ),
    '@deepseek-ai/dsh-typert-loader',
  )
})

test('Node 26 形态：exports 指向缺失文件时报的是 Cannot find module（也要认）', () => {
  assert.equal(
    packageSpecFromError("Cannot find module '/private/tmp/proj/node_modules/@scope/pkg/dist/x.js' imported from /private/tmp/proj/probe2.mjs"),
    '@scope/pkg',
  )
  assert.equal(packageSpecFromError("Cannot find module '/private/tmp/proj/node_modules/zod/index.js' imported from /p.mjs"), 'zod')
})

test('嵌套 node_modules：取最后一个（真正归属的那个包）', () => {
  assert.equal(
    packageSpecFromError("Cannot find package '/a/node_modules/foo/node_modules/bar/index.js' imported from /a/x.js"),
    'bar',
  )
})

test('无关错误消息 → undefined（不误判）', () => {
  assert.equal(packageSpecFromError('ENOENT: no such file or directory, open /tmp/x'), undefined)
  assert.equal(packageSpecFromError('Unexpected token } in JSON'), undefined)
  assert.equal(packageSpecFromError('Cannot find package zod imported from /repo/x.mjs'), undefined)
  assert.equal(packageSpecFromError(''), undefined)
})

test('路径里没有 node_modules → 不瞎猜，返回 undefined', () => {
  assert.equal(packageSpecFromError("Cannot find module '/private/tmp/proj/nope.js' imported from /tmp/probe.mjs"), undefined)
  assert.equal(packageSpecFromError("Cannot find package '/private/tmp/proj/foo/index.js' imported from /tmp/probe.mjs"), undefined)
  assert.equal(packageSpecFromError("Cannot find module './relative.js' imported from /tmp/probe.mjs"), undefined)
})

test('路径穿越 / 非法包名 → undefined（宁可不兜底，也不解包错东西）', () => {
  assert.equal(packageSpecFromError("Cannot find package '/a/node_modules/../evil/index.js' imported from /x.js"), undefined)
  assert.equal(packageSpecFromError("Cannot find package '/a/node_modules/./evil/index.js' imported from /x.js"), undefined)
  assert.equal(packageSpecFromError("Cannot find package '/a/node_modules/@scope/index.js' imported from /x.js"), undefined)
  assert.equal(packageSpecFromError("Cannot find package '/a/node_modules/' imported from /x.js"), undefined)
})

test('非字符串输入（error?.message 为 undefined / null / 对象）→ undefined', () => {
  assert.equal(packageSpecFromError(undefined), undefined)
  assert.equal(packageSpecFromError(null), undefined)
  assert.equal(packageSpecFromError({ message: "Cannot find package 'zod'" }), undefined)
})
