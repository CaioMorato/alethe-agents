import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const { ALETHE_APP_DATA_DIR: root, ALETHE_CDP_PORT: port, GITHUB_ACTIONS } = process.env
assert(process.platform === 'win32' && GITHUB_ACTIONS === 'true' && root && /^\d{4,5}$/.test(port || ''))
const endpoint = 'http://127.0.0.1:' + port
const id = 'ci.permission-smoke'
const name = 'CI Permission Smoke'
async function wait(check, what, timeout = 20000) {
  const deadline = Date.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await sleep(250)
  } while (Date.now() < deadline)
  throw new Error('Timed out: ' + what)
}
const page = await wait(async () => {
  try {
    const response = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(1200) })
    if (!response.ok) return false
    return (await response.json()).find((p) => p.type === 'page' && /^https?:\/\/tauri\.localhost(?:[/:]|$)/.test(p.url))
  } catch {
    return false
  }
}, 'real Alethe page in the local WebView2 debugger', 30000)
const url = new URL(page.webSocketDebuggerUrl)
assert(url.protocol === 'ws:' && url.hostname === '127.0.0.1' && url.port === port, 'Non-local debugger rejected')
const socket = new WebSocket(url)
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Debugger connection timed out')), 5000)
  socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
  socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Debugger connection failed')) }, { once: true })
})
let serial = 0
const pending = new Map()
socket.addEventListener('message', ({ data }) => {
  const reply = JSON.parse(data)
  pending.get(reply.id)?.(reply)
})
async function call(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++serial
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('Debugger command timed out: ' + method))
    }, 10000)
    pending.set(id, (reply) => {
      clearTimeout(timer)
      pending.delete(id)
      if (reply.error) reject(new Error(reply.error.message))
      else resolve(reply.result)
    })
    socket.send(JSON.stringify({ id, method, params }))
  })
}
async function inspect(fn, ...args) {
  const result = await call('Runtime.evaluate', {
    expression: '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')',
    awaitPromise: true, returnByValue: true,
  })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
  return result.result.value
}
const bridgeReady = () => inspect(() => !!document.querySelector('#root') && !!window.__TAURI_INTERNALS__)
const attr = (sel, key) => inspect((s, k) => document.querySelector(s)?.getAttribute(k), sel, key)
const press = (sel, label = null) => inspect((s, t) => {
  const e = t === null ? document.querySelector(s) : [...document.querySelectorAll(s)].find((v) => v.textContent.trim() === t)
  if (!e || e.disabled) return false
  e.click()
  return true
}, sel, label)
const storage = async () => JSON.parse((await inspect((name) =>
  window.__TAURI_INTERNALS__.invoke('plugin_storage_read', { id: name }), id)) || '{}')
const frame = 'iframe[src*="/' + id + '/__alethe_sandbox.html"][hidden]'
const toggle = '[role="switch"][aria-label="Enable ' + name + '"]'
const frameExists = () => inspect((s) => !!document.querySelector(s), frame)

try {
  await wait(bridgeReady, 'Tauri bridge')
  const dir = await inspect(() => window.__TAURI_INTERNALS__.invoke('plugins_dir'))
  const within = (child) => {
    const path = relative(realpathSync(root), child)
    assert(path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path), 'Profile directory is not isolated')
  }
  within(dir)
  mkdirSync(dir, { recursive: true })
  const canonical = realpathSync(dir)
  within(canonical)
  const fixture = join(canonical, id)
  mkdirSync(fixture)
  writeFileSync(join(fixture, 'plugin.json'), JSON.stringify({
    id, name, version: '1.0.0', apiVersion: 4, kind: 'ui',
    description: 'Synthetic CI fixture', entry: 'main.js',
    activation: ['onStartupFinished'], capabilities: ['invoke:ping'],
  }))
  copyFileSync(new URL('../e2e/fixtures/permission-smoke/main.js', import.meta.url), join(fixture, 'main.js'))
  await call('Page.reload', { ignoreCache: true })
  await sleep(1300)
  await wait(bridgeReady, 'app after refresh')
  if (await inspect(() => !!document.querySelector('#onboarding-name'))) {
    await inspect(() => {
      const e = document.querySelector('#onboarding-name')
      e.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, 'Disposable CI profile')
      e.dispatchEvent(new Event('input', { bubbles: true }))
      e.dispatchEvent(new Event('change', { bubbles: true }))
    })
    for (let n = 0; n < 10; n++) {
      if (!(await press('[role="dialog"] button[class*="buttonPrimary"]'))) break
      await sleep(200)
    }
    await wait(async () => !(await inspect(() => !!document.querySelector('#onboarding-name'))), 'onboarding finish')
  }
  await wait(() => press('button[aria-label="Preferences"]'), 'Preferences button')
  await wait(() => press('nav[aria-label="Preferences"] button', 'Plugins'), 'Plugins tab')
  await wait(async () => (await attr(toggle, 'aria-checked')) === 'false', 'fixture disabled by default')
  assert(await press(toggle))
  await wait(() => press('button', 'Enable plugin'), 'explicit enable confirmation')
  await wait(frameExists, 'sandbox frame after explicit consent')
  const result = await wait(async () => (await storage()).result, 'plugin result')
  assert.equal(result.stored, 'synthetic-profile-data')
  assert.equal(result.ping, 'pong')
  console.log('PASS 1/3: storage and declared ping after explicit consent')
  assert.match(result.undeclaredPermission, /capability_denied:.*workspace\.read/)
  console.log('PASS 2/3: undeclared workspace read denied')
  await wait(async () => ((await storage()).heartbeat ?? 0) >= 2, 'active storage updates')
  assert.equal(await attr(toggle, 'aria-checked'), 'true')
  assert(await press(toggle))
  await wait(async () => !(await frameExists()), 'sandbox frame removal')
  await sleep(600)
  const stopped = (await storage()).heartbeat
  assert(stopped >= 2)
  await sleep(1400)
  assert.equal((await storage()).heartbeat, stopped)
  assert.equal(await attr(toggle, 'aria-checked'), 'false')
  console.log('PASS 3/3: disabling removes sandbox and stops storage updates')
} finally {
  socket.close()
}
