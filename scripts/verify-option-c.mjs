// 方案 C 的真实验证：**用插件真实 CSS**（不是手写内联覆盖）验证「输入框上方 + 紧凑条目同一行」。
//
// 关键：场景里槽位外壳保持**宿主原样的内联 `style="display:contents"`**，
// 完全靠 `src/client/styles.ts` 的 `PLUGIN_CSS` 里那条
//   `div[data-slot="conversation.input.dock"]:has(> .dsh-handoff-health){display:flex !important;…}`
// 去覆盖它（内联样式必须用 `!important` 才赢得过）。这样测的才是**真正要发布的 CSS**。
//
// 容器 CSS 逐字取自 DSH 0.2.0-rc.2：
//   · 槽位外壳：`ANCHOR_STYLE = { display: "contents" }`
//   · 外层：`.composerStack{gap:6px;flex-direction:column;display:flex}`
//   · 输入卡：`.card{flex-direction:column;gap:12px;padding-top:8px;display:flex}`
//   · 宿主全宽面板（待办/队列）按真实宽度 `width:calc(100% - …)` 模拟
//
// 只读本仓库文件 + 真渲染，不启动 DSH、不碰任何 profile。

import fs from 'node:fs'
import path from 'node:path'
import { chromium } from '/Users/yabai/npm/lib/node_modules/playwright-core/index.mjs'

const PLUGIN = '/Users/yabai/Desktop/CodexSpace/projects/dsh_plugins/dsh-session-handoff'
const CHROME = '/Users/yabai/Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'

function pluginCss() {
  const ui = fs.readFileSync(path.join(PLUGIN, 'src/client/ui.ts'), 'utf8')
  const ns = /export const CSS_NS = '([^']+)'/.exec(ui)[1]
  const src = fs.readFileSync(path.join(PLUGIN, 'src/client/styles.ts'), 'utf8')
  const body = src.slice(src.indexOf('export const PLUGIN_CSS = `') + 'export const PLUGIN_CSS = `'.length)
  return body.slice(0, body.indexOf('`\n')).replaceAll('${CSS_NS}', ns)
}
const tokens = fs.readFileSync(path.join(PLUGIN, 'lib/client/tokens.css'), 'utf8')

const health = (level, conclusion, ctx) => `
  <div class="dsh-handoff-health" data-level="${level}">
    <div class="dsh-handoff-health-main">
      <span class="dsh-handoff-meter"><span class="dsh-handoff-meter-label">上下文</span><span class="dsh-handoff-meter-value">${ctx}</span>
        <span class="dsh-handoff-bar" data-level="${level}"><span class="dsh-handoff-bar-track"><span class="dsh-handoff-bar-fill" style="width:${ctx}"></span><span class="dsh-handoff-bar-marker" style="left:80%"></span></span></span></span>
      <span class="dsh-handoff-meter"><span class="dsh-handoff-meter-label">会话</span><span class="dsh-handoff-meter-value">12 MB</span>
        <span class="dsh-handoff-bar" data-level="${level}"><span class="dsh-handoff-bar-track"><span class="dsh-handoff-bar-fill" style="width:60%"></span><span class="dsh-handoff-bar-marker" style="left:80%"></span></span></span></span>
      <button class="dsh-handoff-verdict">${conclusion}</button>
      <button class="dsh-handoff-btn-primary">换会话</button>
    </div>
  </div>`

const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><style>${tokens}</style>
<style>${pluginCss()}</style>
<style>
  body{margin:0;background:#fff;font:13px/1.7 system-ui;--dsh-composer-card-max-width:900px}
  /* 故意让外层【满窗口宽】——复刻真实条件：composerStack 没有 max-width，输入卡自己居中 */
  .page{padding:18px}
  /* ↓↓↓ 内核里逐字抄来的真实外层：垂直列 ↓↓↓ */
  .composerStack{--dsh-composer-stack-gap:6px;gap:var(--dsh-composer-stack-gap);flex-direction:column;display:flex}
  .host-panel{box-sizing:border-box;width:calc(100% - 4px);padding:8px 12px;border:1px dashed var(--border-strong,#cbd5e1);border-radius:10px;color:#64748b;background:#f8fafc;font-size:12px}
  .card{box-sizing:border-box;max-width:var(--dsh-composer-card-max-width);margin:0 auto;width:100%;border:1px solid var(--border-default,#e5e7eb);border-radius:16px;padding:16px 14px;color:#94a3b8;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.05);min-height:56px}
  /* ↓↓↓ 逐字抄自 dsh-cost-meter 的真实样式：注意它写死了 width:100% ↓↓↓ */
  .cm-qstrip{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px;width:100%;max-width:var(--dsh-chat-content-width,720px);margin:0 auto;box-sizing:border-box}
  .other-chip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border:1px solid var(--border-default,#e5e7eb);border-radius:999px;color:#475569;background:#fff;white-space:nowrap;font-size:12px}
  .dsh-handoff-btn-primary{border:0;border-radius:8px;background:var(--brand-500,#5b5bd6);color:#fff;padding:3px 12px;font-size:13px;cursor:pointer;flex:none}
</style></head><body>
<div class="page">
  <div class="composerStack" id="stack">
    <div class="host-panel" id="panelTodo">☑ 待办面板（宿主自带，整宽）</div>
    <!-- ↓ 宿主原样：内联 display:contents，靠插件 CSS 的 !important 覆盖 ↓ -->
    <div data-slot="conversation.input.dock" id="slot" style="display:contents">
      <span class="other-chip" id="chipA">🧩 别的插件 A</span>
      <span class="cm-qstrip" id="qstrip">Go 5h ● 12%</span>
      ${health('warn', '🟠 还能撑约 8 轮', '61%')}
      <span class="other-chip" id="chipB">📎 别的插件 B</span>
    </div>
    <div class="host-panel" id="panelQueue">⏳ 队列面板（宿主自带，整宽）</div>
    <div class="card" id="card">发消息或创建任务，/ 调用指令，@ 文件或对话</div>
  </div>
</div>
</body></html>`

const outDir = '/tmp/dock-check'
fs.mkdirSync(outDir, { recursive: true })
const htmlPath = path.join(outDir, 'option-c-real.html')
fs.writeFileSync(htmlPath, html, 'utf8')

const browser = await chromium.launch({ executablePath: CHROME })
const page = await browser.newPage({ viewport: { width: 1100, height: 420 }, deviceScaleFactor: 2 })
const errors = []
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
page.on('pageerror', (e) => errors.push(String(e)))
await page.goto('file://' + htmlPath)

const r = await page.evaluate(() => {
  const box = (sel) => { const e = document.querySelector(sel); const b = e.getBoundingClientRect(); return { x: Math.round(b.x), cy: Math.round(b.y + b.height / 2), w: Math.round(b.width), top: Math.round(b.top), bottom: Math.round(b.bottom) } }
  const slot = document.getElementById('slot')
  const kids = [...slot.children].map((el) => {
    const b = el.getBoundingClientRect()
    return { name: el.id || el.className.split(' ')[0], x: Math.round(b.x), cy: Math.round(b.y + b.height / 2), w: Math.round(b.width) }
  })
  return {
    slotDisplay: getComputedStyle(slot).display,
    kids,
    todo: box('#panelTodo'), queue: box('#panelQueue'), card: box('#card'), slot: box('#slot'),
  }
})

await page.locator('#stack').screenshot({ path: path.join(outDir, 'option-c-real.png') })
await browser.close()

const spread = Math.max(...r.kids.map((k) => k.cy)) - Math.min(...r.kids.map((k) => k.cy))
const qstripW = r.kids.find((k) => k.name.includes('cm-qstrip'))?.w
const inOrder = r.kids[0].x < r.kids[1].x && r.kids[1].x < r.kids[2].x
console.log(`槽位外壳 computed display = ${r.slotDisplay}  （宿主内联是 contents；被插件 CSS 覆盖成 flex）`)
console.log(`槽位内条目: ${r.kids.map((k) => `${k.name}(x=${k.x},宽=${k.w},中心y=${k.cy})`).join('  ')}`)
console.log('')
console.log(`① 插件 CSS 成功覆盖宿主内联样式: ${r.slotDisplay === 'flex' ? '✅' : '❌'}`)
console.log(`② 紧凑条目并排成一行（垂直中心差 ${spread}px ≤ 3）: ${spread <= 3 ? '✅' : '❌'}`)
console.log(`③ 横向依次排列: ${inOrder ? '✅' : '❌'}`)
console.log(`④ 在输入框【上方】（我们 bottom=${Math.max(...r.kids.map((k) => k.cy))} < 输入卡 top=${r.card.top}）: ${r.todo.top < r.card.top && r.card.top > Math.max(...r.kids.map((k) => k.cy)) ? '✅' : '❌'}`)
console.log(`⑤ 宿主整宽面板仍各占一行: ${r.todo.top < r.queue.top && r.queue.top < r.card.top ? '✅' : '❌'}`)
const cardMid = r.card.x + r.card.w / 2
console.log(`⑥ 带子宽度不超过输入卡（${r.slot.w} ≤ ${r.card.w}）: ${r.slot.w <= r.card.w + 1 ? '✅' : '❌'}`)
console.log(`⑦ 与输入框左右对齐（带子中心 ${Math.round(r.slot.x + r.slot.w / 2)} vs 输入卡中心 ${Math.round(cardMid)}）: ${Math.abs((r.slot.x + r.slot.w / 2) - cardMid) <= 2 ? '✅' : '❌'}`)
console.log(`控制台报错: ${errors.length === 0 ? '0 ✅' : errors.join(' | ')}`)
console.log(`截图: ${path.join(outDir, 'option-c-real.png')}`)
