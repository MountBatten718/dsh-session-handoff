import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'jsdom',
    // ⚠️ 只收 `.test.tsx`：项目里绝大多数测试是 `node:test` 的 `.test.mjs`，
    //    不限制的话 `vitest run` 会把它们全扫进来、报一堆 "No test suite found"。
    include: ['test/**/*.test.tsx'],
    // Node 26 的全局 localStorage 会遮蔽 jsdom 的（见该文件的注释）；在 setup 里只在
    // 确实不可用时补一个内存实现，Node 22（CI）上不会改变任何行为。
    setupFiles: ['./test/setup/jsdom-storage.ts'],
    environmentOptions: {
      jsdom: {
        // 给 jsdom 一个明确 origin：opaque origin 下 `window.localStorage` 也不可用。
        url: 'http://localhost/',
      },
    },
  },
})
