// tsdown 客户端 bundle 配置（**正式发布路径**）：
// 输出 DSH 客户端模块系统要求的 CJS factory 形态
// （`window.__ModuleLoader__.load({ id, factory })`），react 走外部（由宿主平台模块表提供），
// 其余全部内联。与官方 `clientBundle` 预设的产物契约一致。
//
// ⚠️ 本机**没有为本项目装 node_modules**（任务书禁止 `npm install`），所以这条路径没跑过；
//    零依赖的兜底路径是 `node scripts/build-client.mjs`（产物契约完全相同，
//    已在 `test/spec-conformance.test.mjs` 里逐条断言）。
import { defineConfig } from 'tsdown'

export default defineConfig({
  name: 'dsh-session-handoff/client',
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  dts: false,
  sourcemap: true,
  clean: false,
  external: ['react'],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: 'dsh-session-handoff', factory: (require) => {`,
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
})
