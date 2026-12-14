// 定位本机 DSH 安装包里的内核模块，供测试**只读**使用。
//
// ⚠️ 环境安全硬约束（见项目踩坑日志顶部的同名章节）：
//   本模块**只读** DSH 安装包，不加载 DSH 运行时、不启服务、不碰任何 profile。
//
// 为什么要这么绕：
//   2026-10-10 之前的测试把应用路径写死成 `/Applications/DSH Desktop.app/...`。
//   新版 DSH 换成了 `/Applications/DeepSeek Harness.app`，内核被打进 **app.asar**，
//   于是 `existsSync` 为假 → 测试 `t.skip()` → **静默跳过**。
//   "清单过宿主真实校验器"这条最关键的验证就此**悄悄失效**（假绿）。
//   本模块把"找内核 + 必要时从 asar 解出来"收敛到一处，让测试**要么真跑、要么响亮地报错**。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 候选应用根目录（按优先级）。 */
const APP_ROOTS = [
  '/Applications/DeepSeek Harness.app/Contents/Resources',
  '/Applications/DSH Desktop.app/Contents/Resources',
]

/** 校验清单 / 网关契约所需的起步包（其余依赖按需自动补齐）。 */
const SEED_PACKAGES = [
  'dsh-typert-loader',
  'dsh-typert-registry',
  'dsh-api-gateway',
  'schemastery',
  'cordis',
  'cosmokit',
  'zod',
]

/**
 * 读 asar 头，返回 { header, dataStart }（asar 的数据区起点 = 8 + headerSize）。
 * @param {string} asarPath - asar 文件路径。
 * @returns {{header: object, dataStart: number, fd: number}} 头部、数据起点、文件描述符。
 */
function openAsar(asarPath) {
  const fd = fs.openSync(asarPath, 'r')
  const head = Buffer.alloc(16)
  fs.readSync(fd, head, 0, 16, 0)
  const jsonSize = head.readUInt32LE(12)
  const headerSize = head.readUInt32LE(4)
  const hb = Buffer.alloc(jsonSize)
  fs.readSync(fd, hb, 0, jsonSize, 16)
  return { header: JSON.parse(hb.toString('utf8').replace(/\0+$/g, '')), dataStart: 8 + headerSize, fd }
}

/**
 * 在 asar 头里按路径找节点。
 * @param {object} header - asar 头。
 * @param {string} p - 以 / 分隔的路径。
 * @returns {object|null} 节点或 null。
 */
function asarNode(header, p) {
  let n = header.files
  for (const seg of p.split('/')) {
    if (!n || !n[seg]) return null
    n = n[seg].files ?? n[seg]
  }
  return n
}

/**
 * 把一个 asar 子目录整棵解到目标目录。
 * @param {{header: object, dataStart: number, fd: number}} asar - 已打开的 asar。
 * @param {string} from - asar 内的源路径。
 * @param {string} toDir - 目标目录。
 * @returns {number} 写出的文件数。
 */
function extractTree(asar, from, toDir) {
  const root = asarNode(asar.header, from)
  if (root === null) return 0
  let count = 0
  const walk = (tree, rel) => {
    for (const [name, entry] of Object.entries(tree)) {
      const abs = path.join(toDir, rel, name)
      if (entry.files) {
        fs.mkdirSync(abs, { recursive: true })
        walk(entry.files, path.join(rel, name))
      } else if (entry.offset !== undefined) {
        const buf = Buffer.alloc(entry.size)
        fs.readSync(asar.fd, buf, 0, entry.size, asar.dataStart + Number(entry.offset))
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, buf)
        count += 1
      }
    }
  }
  fs.mkdirSync(toDir, { recursive: true })
  walk(root, '')
  return count
}

/**
 * 解析出可被 Node 直接 import 的 `@deepseek-ai` 目录。
 *
 * 顺序：① 已解包的目录（最快）→ ② asar（解到缓存目录，按需补齐依赖闭包）。
 * @param {string} [cacheRoot] - asar 解包缓存目录，默认放系统临时目录。
 * @returns {{scopeDir: string, source: string, asarPath?: string}} 作用域目录与来源说明。
 * @throws {Error} 找不到任何 DSH 安装包时抛错（**响亮**，不静默跳过）。
 */
export function resolveDshKernelScope(cacheRoot = path.join(os.tmpdir(), 'dsh-kernel-scope')) {  for (const root of APP_ROOTS) {
    if (!fs.existsSync(root)) continue
    // ① 已解包：直接用
    const unpacked = path.join(root, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai')
    if (fs.existsSync(unpacked)) {
      const hasLoader = fs.existsSync(path.join(unpacked, 'dsh-typert-loader', 'package.json'))
      if (hasLoader) return { scopeDir: unpacked, source: `unpacked:${root}` }
    }
    // ② asar：解到缓存
    const asarPath = path.join(root, 'app.asar')
    if (!fs.existsSync(asarPath)) continue
    const extractRoot = path.join(cacheRoot, path.basename(root).replace(/\s+/g, '-'))
    const scopeDir = path.join(extractRoot, 'node_modules', '@deepseek-ai')
    if (!fs.existsSync(path.join(scopeDir, 'dsh-typert-loader', 'package.json'))) {
      const asar = openAsar(asarPath)
      try {
        for (const pkg of SEED_PACKAGES) extractTree(asar, `dsh/node_modules/@deepseek-ai/${pkg}`, path.join(scopeDir, pkg))
      } finally {
        fs.closeSync(asar.fd)
      }
    }
    return { scopeDir, source: `asar:${asarPath}`, asarPath, extractRoot }
  }
  throw new Error(`没找到任何 DSH 安装包（找过：${APP_ROOTS.join(' / ')}）`)
}

/** `node_modules` 目录名（解析包路径时的锚点）。 */
const NODE_MODULES_SEGMENT = 'node_modules'

/** 合法的包名/作用域名片段：不得为空、不得以 `.` 开头（挡掉 `.` / `..`）、不得含路径分隔符。 */
const SAFE_NAME = /^[^/@\s.\\][^/\s\\]*$/

/**
 * 判断一个字符串是不是**裸包名**（`zod` / `@scope/pkg`），而不是文件路径。
 * @param {string} candidate - 待判断的字符串。
 * @returns {boolean} 是裸包名则为 true。
 */
function isBarePackageSpec(candidate) {
  const parts = candidate.split('/')
  if (candidate.startsWith('@')) {
    return parts.length === 2 && SAFE_NAME.test(parts[0].slice(1)) && SAFE_NAME.test(parts[1])
  }
  return parts.length === 1 && SAFE_NAME.test(parts[0])
}

/**
 * 从一个（绝对或 file://）路径里**反推**包名；拿不准就返回 undefined，绝不猜。
 * @param {string} candidate - 形如 `/…/node_modules/zod/index.js` 或 `/…/app.asar/node_modules/@scope/pkg/dist/x.js`。
 * @returns {string|undefined} `zod` / `@scope/pkg`，或 undefined。
 */
function packageNameFromPath(candidate) {
  const normalized = candidate.replace(/^file:\/\//, '').replace(/\\/g, '/')
  const parts = normalized.split('/').filter((segment) => segment.length > 0)
  // 取**最后一个** node_modules：嵌套依赖（`…/node_modules/a/node_modules/b/x.js`）里它才是真正的归属。
  const anchor = parts.lastIndexOf(NODE_MODULES_SEGMENT)
  if (anchor === -1) return undefined
  const name = parts[anchor + 1]
  if (name === undefined) return undefined
  if (!name.startsWith('@')) return SAFE_NAME.test(name) ? name : undefined
  if (!SAFE_NAME.test(name.slice(1))) return undefined
  const sub = parts[anchor + 2]
  if (sub === undefined || !SAFE_NAME.test(sub)) return undefined
  // 作用域包的边界天然歧义：`…/node_modules/@scope/index.js` 既可能是「@scope 作用域下叫 index.js 的包」，
  // 也可能是「包 @scope 的入口文件」。Node 报的路径必然以**解析到的文件**结尾，所以要求再往后至少有一段，
  // 拿不准就返回 undefined（宁可不兜底，也不解包错东西）。
  if (parts[anchor + 3] === undefined) return undefined
  return `${name}/${sub}`
}

/**
 * 从 `import` 失败的错误消息里解析**缺失的包名**，供 `withAutoDeps` 决定去 asar 里解哪个包。
 *
 * 两种形态都要认：
 *   · Node ≤ 25：`Cannot find package 'zod' imported from …`            → 直接是包名；
 *   · Node 26 ：`Cannot find package '/…/node_modules/zod/index.js' …`   → 变成了**绝对路径**
 *               （包目录在、入口文件不在时就会这样报），必须从路径反推。
 * 只有能**确凿**定位到 `node_modules` 下的包时才返回名字；其余一律返回 undefined ⇒ 调用方保持原样抛错。
 * @param {unknown} message - `error?.message`。
 * @returns {string|undefined} 包名（`zod` / `@scope/pkg`），或 undefined。
 */
export function packageSpecFromError(message) {
  const text = typeof message === 'string' ? message : ''
  const match = /Cannot find (?:package|module) '([^']+)'/.exec(text)
  if (match === null) return undefined
  const candidate = match[1]
  if (isBarePackageSpec(candidate)) return candidate
  return packageNameFromPath(candidate)
}

/**
 * 按需补齐一个缺失包的依赖，然后重试（最多 maxRounds 轮）。
 *
 * 用法：把可能因缺包而失败的动态 import 包成 `run()`，缺包时本函数会从 asar 解出后让你重跑。
 * @param {{asarPath?: string, extractRoot?: string, scopeDir: string}} scope - resolveDshKernelScope 的结果。
 * @param {() => Promise<T>} run - 执行体。
 * @param {number} [maxRounds] - 最大补齐轮数。
 * @returns {Promise<T>} 执行体结果。
 * @template T
 */
export async function withAutoDeps(scope, run, maxRounds = 24) {
  for (let round = 0; round < maxRounds; round += 1) {
    try {
      return await run()
    } catch (error) {
      // ⚠️ Node 26 起，缺包报错可能是**绝对路径**而非包名，必须经 packageSpecFromError 归一化。
      const spec = packageSpecFromError(error?.message)
      if (spec === undefined || scope.asarPath === undefined) throw error
      // ⚠️ 落点必须按 spec 的层级决定：
      //   `@deepseek-ai/x` → <scopeDir>/x（scopeDir 本身就是 …/node_modules/@deepseek-ai）
      //   `zod` / `@other/x` → <nodeModules>/<spec>（**不能再往 @deepseek-ai 里塞**，
      //                        否则 Node 永远解析不到，补齐循环会一直空转）
      const nodeModulesRoot = path.dirname(scope.scopeDir)
      const target = spec.startsWith('@deepseek-ai/')
        ? path.join(scope.scopeDir, spec.slice('@deepseek-ai/'.length))
        : path.join(nodeModulesRoot, spec)
      const asar = openAsar(scope.asarPath)
      let added = 0
      try {
        added = extractTree(asar, `dsh/node_modules/${spec}`, target)
      } finally {
        fs.closeSync(asar.fd)
      }
      if (added === 0) throw error
    }
  }
  throw new Error('补齐依赖闭包超过上限')
}

/**
 * 本机 DSH 安装包里**存在哪些** `@deepseek-ai/*` 包（只读清单，不落盘、不解包）。
 *
 * 用途：像 `.client.inject 只声明本机真实存在的包` 这类断言，要问的是
 * "这个包在 DSH 安装里存不存在"，**不是**"我们有没有把它解出来"。
 * 用解包目录来判断会得到假阴性（解包是**按需**的，只含校验清单要用的那几个）。
 * @param {string} [cacheRoot] - 与 resolveDshKernelScope 相同的缓存根。
 * @returns {Set<string>} 包名集合（不含 `@deepseek-ai/` 前缀）。
 */
export function dshPackageNames(cacheRoot = path.join(os.tmpdir(), 'dsh-kernel-scope')) {
  const names = new Set()
  for (const root of APP_ROOTS) {
    if (!fs.existsSync(root)) continue
    const prefix = 'dsh/node_modules/@deepseek-ai/'
    // ① 解包目录
    const unpacked = path.join(root, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai')
    if (fs.existsSync(unpacked)) {
      for (const name of fs.readdirSync(unpacked)) names.add(name)
    }
    // ② asar 内的清单
    const asarPath = path.join(root, 'app.asar')
    if (fs.existsSync(asarPath)) {
      const asar = openAsar(asarPath)
      try {
        const scope = asarNode(asar.header, 'dsh/node_modules/@deepseek-ai')
        for (const name of Object.keys(scope ?? {})) names.add(name)
      } finally {
        fs.closeSync(asar.fd)
      }
    }
  }
  return names
}

/**
 * 从 DSH 安装包里提取**全部真实服务名**（`super(ctx, "NAME")` 形态）。
 *
 * 用途：插件 `inject` 里写错服务名是**致命**的——宿主会让该条目永远停在
 * `pending (waiting for service: X)`，而 web 启动要求所有条目激活 ⇒ **DSH 启动失败**
 * （2026-10-10 实机事故：客户端 inject 写了旧版的 `conversationEvents`）。
 * 有了这份名单，测试就能在安装前把这类错误挡住。
 *
 * 只读 asar 清单 + 文件内容，不落盘、不加载运行时。
 * @param {string} [cacheRoot] - 与 resolveDshKernelScope 相同的缓存根（未使用，保持签名一致）。
 * @returns {Set<string>} 服务名集合。
 */
export function dshServiceNames(cacheRoot = path.join(os.tmpdir(), 'dsh-kernel-scope')) {
  const names = new Set()
  for (const root of APP_ROOTS) {
    if (!fs.existsSync(root)) continue
    const asarPath = path.join(root, 'app.asar')
    if (!fs.existsSync(asarPath)) continue
    const asar = openAsar(asarPath)
    try {
      const scopePath = 'dsh/node_modules/@deepseek-ai'
      const scope = asarNode(asar.header, scopePath)
      for (const pkg of Object.keys(scope ?? {})) {
        for (const rel of [
          'lib/client.js',
          'lib/client.browser.js',
          'lib/client.node.js',
          'lib/index.js',
          'client.js',
          'index.js',
        ]) {
          const entry = asarNode(asar.header, `${scopePath}/${pkg}/${rel}`)
          if (entry === null || entry.offset === undefined) continue
          const buf = Buffer.alloc(entry.size)
          fs.readSync(asar.fd, buf, 0, entry.size, asar.dataStart + Number(entry.offset))
          const text = buf.toString('utf8')
          // DSH 0.3.0-rc.1 起客户端服务改用模板串登记（`super(ctx, \`slots\`)`），
          // 并允许额外参数；三种引号都要认，否则 client 服务名会被漏掉一大片。
          for (const match of text.matchAll(
            /super\(\s*ctx\s*,\s*(?:`([A-Za-z][A-Za-z0-9]*)`|'([A-Za-z][A-Za-z0-9]*)'|"([A-Za-z][A-Za-z0-9]*)")\s*[,)]/g,
          )) {
            names.add(match[1] ?? match[2] ?? match[3])
          }
        }
      }
    } finally {
      fs.closeSync(asar.fd)
    }
  }
  return names
}
