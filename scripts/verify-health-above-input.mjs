// 健康度行「在输入框上方 + 整体自适应居中」的验证。
//
// 用户要求（2026-10-10）："我想做到对话框上面，并且能够自适应整体居中展示"。
//
// 内核证据（逐字取自 DSH 0.2.0-rc.2 的 dsh-client-ui-conversation）：
//   · DOM 顺序：`children: [ …, renderSlot("conversation.input.dock", zone), inputBar ]`
//     ⇒ `conversation.input.dock` 的内容排在 **inputBar【之前】** ⇒ **输入框上方** ✅
//   · 外层容器：`.composerStack{gap:6px;flex-direction:column;display:flex}` —— 垂直列
//     ⇒ 列默认 `align-items:stretch` 会把条目拉满、内容贴左，
//        所以必须 CSS `align-self:center` 才能**整体居中**（这正是本插件 `.dsh-handoff-health` 上写的）。
//   · 对照：`conversation.composer.dock` 在 InputBar 内部的状态栏行（输入框【下方】），已弃用。
//
// 只读本仓库文件 + 真渲染量位置，不启动 DSH、不碰任何 profile。

import fs from 'node:fs'
import path from 'node:path'
import { chromium } from '/Users/yabai/npm/lib/node_modules/playwright-core/index.mjs'

const PLUGIN = '/Users/yabai/Desktop/CodexSpace/projects/dsh_plugins/dsh-session-handoff'
const CHROME = '/Users/yabai/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'

/** 从源码取真实 CSS（${CSS_NS} 换成真实命名空间）。 */
function pluginCss() {
  const ui = fs.readFileSync(path.join(PLUGIN, 'src/client/ui.ts'), 'utf8')
  const ns = /export const CSS_NS = '([^']+)'/.exec(ui)[1]
  const src = fs.readFileSync(path.join(PLUGIN, 'src/client/styles.ts'), 'utf8')
  const body = src.slice(src.indexOf('export const PLUGIN_CSS = `') + 'export const PLUGIN_CSS = `'.length)
  return body.slice(0, body.indexOf('`\n')).replaceAll('${CSS_NS}', ns)
}

const tokens = fs.readFileSync(path.join(PLUGIN, 'lib/client/tokens.css'), 'utf8')

const health = (level, conclusion) => `
  <div class="dsh-handoff-health" data-level="${level}">
    <div class="dsh-handoff-health-main">
      <span class="dsh-handoff-meter"><span class="dsh-handoff-meter-label">上下文</span><span class="dsh-handoff-meter-value">51%</span>
        <span class="dsh-handoff-bar" data-level="${level}"><span class="dsh-handoff-bar-track"><span class="dsh-handoff-bar-fill" style="width:51%"></span><span class="dsh-handoff-bar-marker" style="left:80%"></span></span></span></span>
      <span class="dsh-handoff-meter"><span class="dsh-handoff-meter-label">会话</span><span class="dsh-handoff-meter-value">526 KB</span>
        <span class="dsh-handoff-bar" data-level="${level}"><span class="dsh-handoff-bar-track"><span class="dsh-handoff-bar-fill" style="width:5%"></span><span class="dsh-handoff-bar-marker" style="left:80%"></span></span></span></span>
      <button class="dsh-handoff-verdict">${conclusion}</button>
      <button class="dsh-handoff-btn-primary">换会话</button>
    </div>
  </div>`

const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>${tokens}</style>
<style>${pluginCss()}</style>
<style>
  body{margin:0;background:var(--bg-app,#fff);font:13px/1.6 system-ui}
  /* ↓↓↓ 内核里逐字抄来的真实外层：垂直列（gap 6px） ↓↓↓ */
  .composerStack{--dsh-composer-stack-gap:6px;gap:var(--dsh-composer-stack-gap);flex-direction:column;display:flex;padding:16px;max-width:960px;margin:0 auto}
  /* 模拟"同一个槽位里别的插件的条目"（也挂在 conversation.input.dock） */
  .other-entry{display:flex;align-items:center;gap:6px;padding:4px 10px;border:1px solid var(--border-default,#ddd);border-radius:var(--radius-md,8px);color:var(--fg-secondary,#555);background:var(--bg-surface,#fff)}
  /* 输入框 */
  .inputbar{border:1px solid var(--border-default,#ddd);border-radius:14px;padding:14px;color:var(--fg-muted,#888);background:var(--bg-surface,#fff);min-height:64px}
  .dsh-handoff-btn-primary{border:0;border-radius:var(--radius-md,6px);background:var(--brand-500,#3b82f6);color:#fff;padding:2px 10px;font-size:var(--text-sm,13px);cursor:pointer;flex:none}
</style></head><body>
  <div class="composerStack" id="stack">
    <div class="other-entry" id="other">🧩 别的插件的条目（同槽位）</div>
    <!-- ↓ renderSlot("conversation.input.dock")：排在 inputBar 之前 = 输入框上方 -->
    ${health('ok', '🟢 健康')}
    <div class="inputbar" id="inputbar">发消息或创建任务，/ 调用指令，@ 文件或对话</div>
  </div>
</body></html>`

const outDir = '/tmp/dock-check'
fs.mkdirSync(outDir, { recursive: true })
const htmlPath = path.join(outDir, 'above-input.html')
fs.writeFileSync(htmlPath, html, 'utf8')

const browser = await chromium.launch({ executablePath: CHROME })
const page = await browser.newPage({ viewport: { width: 1280, height: 380 }, deviceScaleFactor: 2 })
const errors = []
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
page.on('pageerror', (e) => errors.push(String(e)))
await page.goto('file://' + htmlPath)

const r = await page.evaluate(() => {
  const rect = (sel) => { const e = document.querySelector(sel); const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) } }
  const h = document.querySelector('.dsh-handoff-health')
  return { stack: rect('#stack'), other: rect('#other'), health: rect('.dsh-handoff-health'), inputbar: rect('#inputbar'), alignSelf: getComputedStyle(h).alignSelf }
})

await page.locator('#stack').screenshot({ path: path.join(outDir, 'above-input.png') })
await browser.close()

const stackMid = r.stack.x + r.stack.w / 2
const healthMid = r.health.x + r.health.w / 2
console.log(`容器:        x=${r.stack.x} w=${r.stack.w}（中心 ${stackMid}）`)
console.log(`我们的健康度行: x=${r.health.x} w=${r.health.w}（中心 ${healthMid}）  align-self=${r.alignSelf}`)
console.log(`输入框:      y=${r.inputbar.y}  健康度行 y=${r.health.y}`)
console.log('')
console.log(`在输入框【上方】: ${r.health.y + r.health.h <= r.inputbar.y + 1 ? '✅' : '❌'}`)
console.log(`整体水平居中:     ${Math.abs(stackMid - healthMid) <= 3 ? '✅' : '❌'}（差 ${Math.abs(stackMid - healthMid)}px）`)
console.log(`宽度按内容自适应: ${r.health.w < r.stack.w - 8 ? '✅' : '❌'}（${r.health.w} < ${r.stack.w}）`)
console.log(`控制台报错: ${errors.length === 0 ? '0 ✅' : errors.join(' | ')}`)
console.log(`截图: ${path.join(outDir, 'above-input.png')}`)
