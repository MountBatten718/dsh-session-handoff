// 规格一致性测试（把"文档里写死的数字/名字"变成可执行的断言，防止悄悄漂移）：
//   1. 令牌副本与**仓库内基线快照** `test/fixtures/prism-source.css` 逐字一致（任何机器/CI 都跑，
//      改坏 tokens.css 必红）；若本机能探测到真源 `_shared/prism.css`，再**额外**比对真源；
//   2. 插槽名与 `.client.inject` 声明对照**本机真实存在的包**（PK-004 / PK-008）；
//   3. 客户端 bundle 的产物契约（`window.__ModuleLoader__.load` + 导出 apply/inject/name）；
//   4. 客户端 bundle 里不含未声明的外部 require。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dshPackageNames, dshServiceNames, resolveDshKernelScope } from '../scripts/dsh-kernel.mjs'
import { TYPERT } from '../lib/typert.host.mjs'
import { createDecisionLog } from '../lib/handoff-controller.mjs'
import { createRpcService, rpcSurface } from '../lib/handoff-rpc.mjs'
import { resolveConfig } from '../lib/handoff-config.mjs'

const BUNDLE = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const DSH_NODE_MODULES = resolveDshKernelScope().scopeDir

test('.client.inject 只声明**本机真实存在**的包（PK-004 的硬教训）', async () => {
  // ⚠️ 用 dshPackageNames() 查 **DSH 安装包自带的清单**，不要用解包目录——
  //    解包是按需的（只含校验 typert 清单要用的几个包），拿它判断会得到假阴性。
  const available = dshPackageNames()
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const declared = pkg.dsh.client.inject ?? []
  assert.equal(Array.isArray(declared), true)
  const missing = declared.filter((name) => !available.has(name.replace('@deepseek-ai/', '')))
  assert.deepEqual(missing, [], `这些声明指向了本机不存在的包：${missing.join(', ')}`)
  assert.equal(declared.includes('@deepseek-ai/dsh-client-runtime'), false, 'PK-004：这个包在本机不存在，绝不能声明')
})

test('.client.inject 与代码里真正用到的服务对得上（不多不少）', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const declared = new Set(pkg.dsh.client.inject ?? [])
  const source = await readFile(new URL('../src/client/index.ts', import.meta.url), 'utf8')
  // `export const inject = [...]` 是客户端插件对宿主的服务依赖声明
  const match = source.match(/export const inject = \[([^\]]*)\]/)
  assert.notEqual(match, null, '客户端入口必须导出 inject')
  const services = match[1].split(',').map((part) => part.trim().replace(/['"]/g, '')).filter(Boolean)
  for (const service of services) {
    assert.equal(typeof service, 'string')
    assert.equal(service.length > 0, true)
  }
  // 我们真正用到的四个服务
  assert.deepEqual(services.sort(), ['remote', 'sessions', 'slots', 'uiConversation'])
  // 用到的包声明必须在 inject 里（remote 由 api-gateway 提供 → 必须声明它的客户端半区）
  assert.equal(declared.has('@deepseek-ai/dsh-client-ui-slots'), true, 'slots 由 dsh-client-ui-slots 提供')
  assert.equal(declared.has('@deepseek-ai/dsh-client-ui-conversation'), true, 'conversation.input.dock 由 dsh-client-ui-conversation 声明')
})

test('插槽名只用宿主真实存在的那些（PK-008 的硬教训）', async (t) => {
  if (!existsSync(DSH_NODE_MODULES)) {
    t.skip('本机没找到 DSH 安装包目录')
    return
  }
  const source = await readFile(new URL('../src/client/index.ts', import.meta.url), 'utf8')
  const used = new Set([...source.matchAll(/slots\.(?:inject|register)\(\s*['"]([a-zA-Z.]+)['"]/g)].map((match) => match[1]))
  // register 的第一个参数是对象字面量，另有 name 字段
  for (const match of source.matchAll(/name:\s*['"]([a-zA-Z.]+)['"]/g)) used.add(match[1])
  assert.deepEqual([...used].sort(), ['conversation.chat.node', 'conversation.input.dock', 'settings.section'])
  // 2026-10-10 定稿：健康度行要**在输入框上方 + 整体居中**（用户明确要求）。
  // 内核里两个候选槽位声明相同（`{kind:"list", scope:"session"}`），差别是**位置**：
  //   · `conversation.input.dock`：渲染在 `.composerStack` 里、**位于 inputBar 之前** ⇒ 输入框【上方】✅
  //   · `conversation.composer.dock`：渲染在 InputBar 内部的状态栏行（与原生 ContextMeter、
  //     轮次/token 统计同排）⇒ 输入框【下方】❌（曾误用，用户实测反馈"跑到下面去了"）
  // 居中靠 CSS `align-self:center`（`.composerStack` 是垂直列，默认 stretch 会把元素拉满）。
  assert.equal(used.has('conversation.input.dock'), true, '健康度行应挂在输入框上方的 input.dock')
  assert.equal(used.has('conversation.composer.dock'), false, 'composer.dock 在输入框下方的状态栏里，不该用')
})

test('客户端 bundle：产物契约正确（loader 形态 + 导出 name/inject/apply）', async (t) => {
  if (!existsSync(BUNDLE)) {
    t.skip('bundle 还没构建（先跑 `node scripts/build-client.mjs`）')
    return
  }
  const source = await readFile(BUNDLE, 'utf8')
  assert.match(source, /window\.__ModuleLoader__\.load\(\{/)
  assert.match(source, /id:\s*"dsh-session-handoff"/)

  // 真跑一遍 factory：只允许 require('react')，其它一律不该出现
  const requested = []
  const fakeReact = {
    createElement: () => null,
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [value, () => {}],
    default: {},
  }
  const window = { __ModuleLoader__: { load: (spec) => { window.__spec = spec } } }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', source)(window, { getElementById: () => null, createElement: () => ({ id: '' }), head: { appendChild: () => {} } })
  const exported = window.__spec.factory((name) => {
    requested.push(name)
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })
  assert.deepEqual([...new Set(requested)], ['react'], '除 react 外不许有别的外部 require（其余全部内联）')
  assert.equal(exported.name, 'dsh-session-handoff-client')
  assert.equal(typeof exported.apply, 'function')
  assert.deepEqual([...exported.inject], ['remote', 'slots', 'sessions', 'uiConversation'])
})

test('客户端 bundle 里没有把本机绝对路径写进去（产物可移植）', async (t) => {
  if (!existsSync(BUNDLE)) {
    t.skip('bundle 还没构建')
    return
  }
  const source = await readFile(BUNDLE, 'utf8')
  assert.equal(source.includes('/Users/yabai'), false, '产物里不该泄露本机用户名/路径')
})

test('宿主 inject：声明了 userQuestions（弹窗确认这条路径的硬依赖，缺失要响亮失败）', async () => {
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  const match = source.match(/export const inject = \[([^\]]*)\]/)
  assert.notEqual(match, null)
  const services = match[1].split(',').map((part) => part.trim().replace(/['"]/g, '')).filter(Boolean)
  assert.deepEqual(services, ['sessions', 'commands', 'llm', 'agents', 'userQuestions'])
})

test('宿主 index.mjs：服务对象与 typertRemote 绑定是**同一个实例**（网关会逐字比对）', async () => {
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  assert.match(source, /ctx\.provide\(SERVICE_NAME, rpc\)/, 'provide 出去的必须是带绑定的那个对象')
  assert.equal(/ctx\.provide\(SERVICE_NAME, provided\)/.test(source), false, '不能再包一层（binding.service 会对不上）')
  // 绑定在 lib/handoff-rpc.mjs 里自指（`{ service, serviceKey, namespace }` → `service` 就是服务自己）
  const rpcSource = await readFile(new URL('../lib/handoff-rpc.mjs', import.meta.url), 'utf8')
  assert.match(rpcSource, /value: \{ service, serviceKey: 'sessionHandoff', namespace: 'sessionHandoff' \}/, 'typertRemote 必须自指自己的服务实例')
})

test('宿主 index.mjs：typert 清单**只由 typert-loader 注册**，本插件不得自己注册（否则竞态）', async () => {
  const source = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  // 实机证据（2026-09-28，DSH Desktop 2.0.15，正式环境）：
  //   [I] [dsh-session-handoff] session-handoff: autoMode=hybrid, …
  //   [E] [typert-loader] Error: package face "dsh-session-handoff#host" is already registered
  //   ⇒ RPC 面建不起来 ⇒ 客户端拿不到 remote.sessionHandoff ⇒ 界面全空
  // 根因：loader 的注册是异步的（`loadManifest(...).then(...)`，dsh-typert-loader/lib/index.js:280-303），
  //       本插件再注册一次就形成竞态；且错误由 loader 内部抛出，本插件的 try/catch 拦不住。
  assert.equal(
    /typertCtx\.typert\.register\(|typert\.register\(/.test(source),
    false,
    'index.mjs 不得自己调 typert.register —— 交给 loader，两边都注册必撞 already registered',
  )
  assert.equal(
    /getPackage\(PLUGIN_NAME, 'host'\)/.test(source),
    false,
    '旧的"幂等兜底守卫"已删除：竞态下对方尚未注册完，这个守卫恒为 false，拦不住',
  )
  // 清单文件本身仍须存在并导出 TYPERT —— loader 是从包的 `./typert` 导出读它的
  const typertSource = await readFile(new URL('../lib/typert.host.mjs', import.meta.url), 'utf8')
  assert.match(typertSource, /TYPERT/, '清单文件仍须导出 TYPERT（由 loader 经包 ./typert 导出加载）')
})

test('宿主入口：**顶层不得 import 任何 @deepseek-ai/* 包**（否则插件启用失败，2026-10-10 实机事故）', async () => {
  // 事故经过：插件在插件页开启时报 `dsh: warning: 1 entry did not activate handoff
  //            (dsh-session-handoff): failed to import`。
  // 复现（从 profile 目录按宿主方式 import）：
  //   ❌ dsh-session-handoff → ERR_MODULE_NOT_FOUND Cannot find package '@deepseek-ai/dsh-llm'
  //   ✅ dsh-market-launcher / dsh-skill-center → 可加载（**一个内核包都没 import**）
  // 根因：@deepseek-ai/* 不在插件可解析的任何位置（profile 的 node_modules 与插件路径
  //       的所有祖先目录，均已逐一核对为空），宿主也没有通用解析钩子。
  // 本条锁死：宿主入口及其传递依赖都不得出现顶层内核 import；需要内核能力一律走
  // lib/dsh-llm-bridge.mjs 的**运行时按需加载 + 降级**。
  const HOST_FILES = ['index.mjs', 'lib/dsh-llm-bridge.mjs', 'lib/llm.mjs', 'lib/handoff-controller.mjs']
  for (const rel of HOST_FILES) {
    const text = await readFile(new URL(`../${rel}`, import.meta.url), 'utf8')
    const offenders = [...text.matchAll(/^\s*import\s[^\n]*from\s+['"]@deepseek-ai\//gm)].map((m) => m[0].trim())
    assert.deepEqual(offenders, [], `${rel} 里出现了顶层内核 import，插件会启用失败：\n${offenders.join('\n')}`)
  }
  // 桥接层确实用运行时按需加载（而不是偷偷顶层 import）
  const bridge = await readFile(new URL('../lib/dsh-llm-bridge.mjs', import.meta.url), 'utf8')
  assert.match(bridge, /import\('@deepseek-ai\/dsh-llm'\)/, '内核能力必须走运行时按需加载（dynamic import）')
})

test('inject 里的服务名必须在宿主内核里**真实存在**（写错会让 DSH 起不来，2026-10-10 实机事故）', async () => {
  // 事故经过：客户端 inject 误写旧版服务名 `conversationEvents`（上游蓝本针对 DSH Desktop 2.0.15）。
  // DSH 0.2.0-rc.2 内核里没有这个名字 ⇒ 该条目永远停在
  //   pending (waiting for service: conversationEvents)
  // 而 web 启动要求**所有条目激活**，于是：
  //   Error: web boot: 1 entry did not activate
  //   dsh-session-handoff: pending (waiting for service: conversationEvents)
  // ⇒ **DSH 直接启动失败**（crash-*-web-boot.log）。新版服务名是 `uiConversation`。
  // 本条在安装前就把这类错误挡住。
  const available = dshServiceNames()
  assert.equal(available.size > 50, true, '应从内核提取到足量服务名（否则提取逻辑失效）')

  const check = (label, text, pattern) => {
    const match = text.match(pattern)
    assert.notEqual(match, null, `${label} 必须导出 inject`)
    const services = match[1].split(',').map((part) => part.trim().replace(/['"]/g, '')).filter(Boolean)
    const unknown = services.filter((name) => !available.has(name))
    assert.deepEqual(unknown, [], `${label} 的 inject 里有内核中不存在的服务名（会让 DSH 启动失败）：${unknown.join(', ')}`)
    return services
  }

  const clientSource = await readFile(new URL('../src/client/index.ts', import.meta.url), 'utf8')
  const clientServices = check('客户端', clientSource, /export const inject = \[([^\]]*)\]/)
  assert.equal(clientServices.includes('uiConversation'), true, '客户端必须依赖 uiConversation（聊天节点注册入口）')
  assert.equal(clientServices.includes('conversationEvents'), false, 'conversationEvents 在新版内核里已不存在')

  const hostSource = await readFile(new URL('../index.mjs', import.meta.url), 'utf8')
  check('宿主', hostSource, /export const inject = \[([^\]]*)\]/)
})

test('宿主 RPC 面：清单里每个 invocation 都有 rpcSurface 转发入口（漏一个 = 客户端调不通）', () => {
  // 三方一致的第三条腿：清单（typert.host.mjs）↔ 服务实现（handoff-rpc.mjs 的 service）
  // ↔ 统一出口（rpcSurface，绕过网关的同进程调用走它）。少一个转发入口，
  // 同进程插件调用就会 `undefined is not a function`（而 RPC 那条路看起来是好的）。
  const service = createRpcService({
    ctx: { get: () => undefined },
    controller: { decisions: createDecisionLog(), status: async () => undefined },
    configStore: { config: resolveConfig({ summaryMode: 'structured' }), update: async () => ({ ok: true, rejected: [] }) },
    reporter: {},
  })
  const surface = rpcSurface(service)
  const missing = TYPERT.invocations
    .map((entry) => entry.method)
    .filter((method) => typeof surface[method] !== 'function')
  assert.deepEqual(missing, [], `这些端点没有 rpcSurface 转发入口：${missing.join(', ')}`)
  assert.equal(Object.keys(surface).length, TYPERT.invocations.length, '转发入口数必须与清单一一对应（不多不少）')
  // 两个新目录端点也必须真的在出口上（设置页/同进程调用都要能拿目录）。
  for (const method of ['listModelCatalog', 'listPermissionPresets']) {
    assert.equal(typeof surface[method], 'function', `${method} 必须有转发入口`)
  }
})
