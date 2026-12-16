// Run from the repository root with node test/dom-browser.mjs and open the printed
// loopback URL. This exercises the real Chromium layout and event dispatch.
// No DSH profile, planner or network model is used.
import { createServer } from 'node:http'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { scanDomSnapshot, executeUiBridgeCommand } from './src/client/dom-bridge.ts'
      const results = document.querySelector('output')
      const check = (condition, label) => {
        results.textContent += (condition ? 'PASS' : 'FAIL') + '  ' + label + '\\n'
      }
      const command = (kind, args) =>
        executeUiBridgeCommand({ id: 'fixture', kind, args }, scanDomSnapshot().elementMap, {})
      const rowId = () => scanDomSnapshot().snapshot.elements.find(el => el.tag === 'button')?.id
      const start = rowId()
      const first = command('ui_read', { id: start })
      check(first.ok && first.data.text.includes('第一行') && !/私密|最后一行|compose|credential/.test(first.data.text), 'Only visible, non-editable text')
      check(scanDomSnapshot().snapshot.elements.filter(el => el.tag === 'button').length === 1, 'Clipped duplicate excluded')
      check(scanDomSnapshot().snapshot.elements.find(el => el.tag === 'select')?.valuePreview === '仅一次', 'Selected value')
      const down = command('ui_scroll', { id: start, direction: 'down' })
      check(down.ok && down.data.atEdge && down.data.delta === 100 && window.scrollY === 0, 'Only the intended panel scrolled')
      const next = rowId()
      check(next && next !== start && !command('ui_click', { id: start }).ok, 'Previous row ID is stale')
      const last = command('ui_read', { id: next })
      check(last.ok && last.data.text.includes('最后一行') && !last.data.text.includes('第一行'), 'Readback reflects scrolled content')
      check(!command('ui_scroll', { id: next, direction: 'down' }).ok, 'No false progress past the boundary')
      const up = command('ui_scroll', { id: next, direction: 'up' })
      check(up.ok && rowId() === start, 'Original control restored')
      const button = document.querySelector('button')
      button.textContent = '删除'
      check(!command('ui_click', { id: start }).ok && !button.dataset.clicked, 'Reused button changed label')
      button.textContent = '插件'
      check(command('ui_click', { id: rowId() }).ok && button.dataset.clicked === 'yes', 'Real button dispatch')
      const pick = async (id, expectedOption, option) => command('ui_select', { id, expectedOption, option })
      const field = () => scanDomSnapshot().snapshot.elements.find(el => el.tag === 'select')
      const select = document.querySelector('select')
      let changes = 0
      select.addEventListener('change', () => changes++)
      check((await pick(field().id, '仅一次', '每天')).ok && field().selectedOption === '每天' && changes === 1, 'Native select and change event')
      check(!(await pick(field().id, '仅一次', '仅一次')).ok && changes === 1, 'Stale choice rejected')
      select.options[1].disabled = true
      check(!(await pick(field().id, '每天', '仅一次')).ok && changes === 1, 'Disabled choice rejected')
      const row = document.createElement('span')
      row.style.setProperty('anchor-name', '--rule-row')
      row.innerHTML = '<button aria-haspopup="menu" aria-expanded="false"><span>重复</span> <span>一次</span></button>'
      document.body.insertBefore(row, results)
      const anchor = row.firstChild
      let labels = ['每天', '一次']
      let menu
      anchor.onclick = () => {
        if (menu) {
          menu.remove()
          menu = undefined
          anchor.setAttribute('aria-expanded', 'false')
          return
        }
        anchor.setAttribute('aria-expanded', 'true')
        menu = document.createElement('div')
        menu.setAttribute('role', 'menu')
        menu.style.setProperty('position-anchor', '--rule-row')
        for (const label of labels) {
          const option = document.createElement('button')
          option.setAttribute('role', 'menuitem')
          option.textContent = label
          option.onclick = () => { anchor.lastElementChild.textContent = label; anchor.click() }
          menu.appendChild(option)
        }
        document.body.insertBefore(menu, results)
      }
      const rule = () => scanDomSnapshot().snapshot.elements.find(el => el.label === '重复')
      const ruleId = rule()?.id
      check((await pick(ruleId, '一次', '每天')).ok && rule()?.id === ruleId && rule()?.selectedOption === '每天', 'Portalled DSH-style menu, same field on readback')
      labels = ['一次', '一次']
      check(!(await pick(ruleId, '每天', '一次')).ok && !menu && rule()?.selectedOption === '每天', 'Ambiguous menu closed without a change')
      check(!(await pick(ruleId, '每天', '插件')).ok && !menu && rule()?.selectedOption === '每天', 'No off-menu fallback')
      const editor = document.createElement('input')
      editor.id = 'reply'
      editor.setAttribute('aria-label', '草稿')
      document.body.insertBefore(editor, results)
      const type = (text, append = false) => command('ui_type', { selector: '#reply', text, append })
      const long = 'x'.repeat(95)
      const filled = await type(long)
      check(filled.ok && filled.data.valueMatches && !JSON.stringify(filled.data).includes(long), 'Full draft checked without echoing it')
      check((await type('末尾',true)).ok && editor.value === long + '末尾', 'Append retains existing value')
      editor.oninput = () => queueMicrotask(() => editor.value = long + 'changed')
      const rejected = await type(long + 'original')
      check(!rejected.ok && !rejected.data.valueMatches, 'A change beyond the preview is detected')
      editor.readOnly = true
      check(!(await type('no')).ok && editor.value === long + 'changed', 'Read-only field preserved')
      document.title = results.textContent.includes('FAIL') ? 'SkyDrive FAIL' : 'SkyDrive PASS'
    `,
  },
  bundle: true, write: false, platform: 'browser', format: 'esm',
})
const page = `<!doctype html><meta charset="utf-8"><title>SkyDrive DOM</title>
<style>
body{font:16px system-ui;margin:24px}main{overflow:auto;height:140px;width:330px;border:1px solid #888}
.row{height:120px;box-sizing:border-box}output{white-space:pre;display:block;margin-top:20px;font:14px/1.6 monospace}
</style>
<main>
<div class="row">第一行 <button onclick="this.dataset.clicked='yes'">插件</button>
<select><option>每天</option><option selected>仅一次</option></select>
<div contenteditable>compose</div><div class="sky-overlay-root">私密</div><input type=password value="credential"></div>
<div class="row" style="padding-top:70px">最后一行 <button>插件</button></div>
</main>
<output></output>
<script type="module">${bundle.outputFiles[0].text}</script>`
const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(page)
})
server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port))
setTimeout(() => server.close(), 180_000).unref()
