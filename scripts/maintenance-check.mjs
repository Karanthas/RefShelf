// Run after vite build, with Playwright available to Node. No real host or network.
import assert from 'node:assert/strict'
import { join } from 'node:path'
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright')
const browser = await chromium.launch({executablePath: process.env.CHROMIUM_BIN})
const page = await browser.newPage({viewport:{width:960,height:640},locale:'zh-CN'})
page.setDefaultTimeout(3500)
const events = [], errors = []
const libraries = ['D:\\研究\\文献库','E:\\文献库','F:\\其他项目']
let status='first', latest=null, skipped, failInstall=false
const button = name=>page.getByRole('button',{name,exact:true})
const shot = async name=>{
  if (!process.env.SCREENSHOTS) return
  await page.waitForTimeout(350)
  await page.screenshot({path:join(process.env.SCREENSHOTS,name+'.png')})
}
try {
  page.on('pageerror', error=>errors.push(error.message))
  await page.route('**/*',route=>{
    const url = new URL(route.request().url())
    if(url.host!=='refshelf.local') return route.abort()
    return route.fulfill({path:join(process.argv[2] || 'dist',url.pathname)})
  })
  await page.exposeFunction('rpc',message=>{
    events.push(message)
    switch(message.op) {
      case 'storageInfo': return {status,defaultPath:'C:\\Library',name:'文献库',path:libraries[0]}
      case 'storageSize': return 8800000
      case 'snapshot': return {name:'文献库',projects:[],papers:[]}
      case 'bibSync': return []
      case 'checkUpdate': return {version:message.automatic && skipped===latest ? null : latest}
      case 'skipUpdate': skipped=message.version; return true
      case 'installUpdate':
        if(failInstall) throw Error('安装包校验失败')
        return false // native Cancel
      case 'uninstallApp': return false
      case 'uninstallLibraries': return libraries
      case 'ready': return null
      default: throw Error(message.op)
    }
  })
  await page.addInitScript(()=>{
    window.refshelfWindows=true
    window.webkit={messageHandlers:{paper:{postMessage:m=>window.rpc(m)}}}
  })
  await page.goto('https://refshelf.local/index.html')
  await button('检查更新').click()
  await page.getByText(/已是最新版本/).waitFor()
  await shot('first')
  latest='1.3.0'
  status='ready'
  await page.reload()
  await button('暂不更新').waitFor()
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),'暂不更新')
  await shot('update')
  await button('暂不更新').click()
  assert.equal(skipped,undefined)
  await page.reload()
  await button('跳过此版本').click()
  assert.equal(skipped,latest)
  await page.reload()
  await button('设置').click()
  await button('检查更新').click()
  await button('直接更新').click()
  await page.waitForFunction(()=>!document.body.innerText.includes('直接更新'))
  assert.deepEqual(events.find(m=>m.op==='installUpdate'),{op:'installUpdate',version:latest})
  await shot('settings')
  await button('卸载…').click()
  const checkboxes=page.locator('.uninstall-libraries input')
  await checkboxes.first().waitFor({state:'attached'})
  assert.equal(await checkboxes.count(),3)
  assert.equal(await checkboxes.first().isChecked(),false)
  await button('仅卸载软件').click()
  const uninstalls=()=>events.filter(m=>m.op==='uninstallApp')
  await button('卸载…').click()
  const labels=page.locator('.uninstall-libraries label')
  await labels.nth(0).click()
  await labels.nth(2).click()
  await shot('uninstall')
  await button('卸载并移除 2 个库').click()
  await button('卸载…').click()
  await button('取消').click()
  assert.deepEqual(uninstalls().map(m=>m.libraries),[[],[libraries[0],libraries[2]]])
  latest='1.3.1'
  await page.reload()
  failInstall=true
  await button('直接更新').click()
  await page.getByRole('alert').filter({hasText:'安装包校验失败'}).waitFor()
  await button('暂不更新').click()
  assert.equal(events.filter(m=>m.op==='checkUpdate'&&m.automatic).length,5)
  status='unavailable'
  latest=null
  await page.reload()
  await button('卸载…').click()
  await button('仅卸载软件').waitFor()
  await button('取消').click()
  assert.equal(uninstalls().length,2)
  assert.deepEqual(errors,[])
  console.log('OK: startup/manual update, defer, skip one version, handoff request, failed install, selected libraries, app-only, unavailable library, cancel')
} finally {await browser.close()}
