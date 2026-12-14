// 组件测试的 jsdom 环境兜底。
//
// 背景（2026-10-12 代码审查 P1-8 附带发现）：
//   Node 26 起全局多了实验性的 `localStorage`，未指定 `--localstorage-file` 时它**不可用**，
//   而且会遮蔽 jsdom 提供的 `window.localStorage` ⇒ 组件测试 `beforeEach` 里的
//   `window.localStorage.clear()` 直接抛 `TypeError: Cannot read properties of undefined`。
//   在 Node 22（CI 的版本）上没有这个全局，所以本机红、CI 绿的割裂不该用启动参数去补
//   （`--localstorage-file` 在 Node 22 上反而是未知选项）。
//
// 这里只在"localStorage 确实不可用"时补一个内存实现，行为与 jsdom 的 Storage 等价；
// 可用时**不动**宿主提供的实现，避免掩盖真实差异。

let localStorageAvailable = false
try {
  localStorageAvailable = typeof window !== 'undefined' && window.localStorage !== undefined && window.localStorage !== null
} catch {
  localStorageAvailable = false
}

if (!localStorageAvailable && typeof window !== 'undefined') {
  const store = new Map<string, string>()
  const storage = {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) as string) : null
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, String(value))
    },
  }
  Object.defineProperty(window, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
}
