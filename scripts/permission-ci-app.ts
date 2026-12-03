// @ts-nocheck
// Copied into src only for the disposable Windows CI build; never included in normal builds.
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'

const id = 'ci.permission-smoke'
const name = 'CI Permission Smoke'
const reportId = 'ci.permission-report'
const toggle = '[role="switch"][aria-label="Enable ' + name + '"]'
const selector = 'iframe[src*="/' + id + '/__alethe_sandbox.html"][hidden]'
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function wait(check, label, timeout = 18000) {
  const deadline = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await later(125)
  } while (Date.now() < deadline)
  throw new Error('Timed out: ' + label)
}
function verify(condition, message) {
  if (!condition) throw new Error(message)
}
function click(selector, label) {
  const button = label === undefined
    ? document.querySelector(selector)
    : [...document.querySelectorAll(selector)].find((e) => e.textContent.trim() === label)
  if (!button || button.disabled || !button.getClientRects().length) return false
  button.click()
  return true
}
function clickPreferenceCategory(label) {
  const nodes = document.querySelectorAll('nav[aria-label="Preferences"] button strong')
  const heading = [...nodes].find((e) => e.textContent.trim() === label)
  const button = heading?.closest('button')
  if (!button || button.disabled || !button.getClientRects().length) return false
  button.click()
  return true
}
const checked = () => document.querySelector(toggle)?.getAttribute('aria-checked')
const frame = () => Boolean(document.querySelector(selector))
const storage = async () => JSON.parse((await invoke('plugin_storage_read', { id })) || '{}')

async function run() {
  if (getCurrentWebviewWindow().label !== 'main' || !navigator.userAgent.includes('Windows')) return
  const nativeDir = (await invoke('plugins_dir')).replaceAll('\\', '/')
  if (!/\/alethe-permissions-internal-[0-9a-f-]+\/profiles\/ci-permissions-only\/plugins$/i.test(nativeDir)) return
  const passed = []
  let stage = 'connected to the real main WebView2 window'
  const record = (status, error) => invoke('plugin_storage_write', {
    id: reportId, body: JSON.stringify({ status, stage, passed, error }),
  })
  await record('running')
  try {
    stage = 'onboarding and preferences'
    await wait(() => document.querySelector('#root')?.childElementCount, 'React startup')
    await later(1000)
    const input = document.querySelector('#onboarding-name')
    if (input) {
      input.focus()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Disposable CI profile')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      for (let i = 0; i < 10; i++) {
        if (!click('[role="dialog"] button[class*="buttonPrimary"]')) break
        await later(250)
      }
      await wait(() => !document.querySelector('#onboarding-name'), 'onboarding finish')
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    }
    await wait(() => click('button[aria-label="Preferences"]'), 'Preferences button')
    await wait(() => clickPreferenceCategory('Plugins'), 'Plugins page')
    stage = 'explicit plugin approval and own storage'
    await wait(() => checked() === 'false', 'fixture initially disabled')
    verify(click(toggle), 'Enable switch was not clickable')
    await wait(() => click('button', 'Enable plugin'), 'explicit consent prompt')
    await wait(frame, 'sandbox after approval')
    const result = await wait(async () => (await storage()).result, 'fixture report')
    verify(result.stored === 'synthetic-profile-data' && result.ping === 'pong', 'Own storage or declared ping failed')
    passed.push('own-storage-and-declared-ping')
    await record('running')
    stage = 'undeclared workspace permission'
    verify(/capability_denied:.*workspace\.read/.test(result.undeclaredPermission), 'Expected explicit capability denial')
    passed.push('undeclared-workspace-denied')
    await record('running')
    stage = 'revocation'
    await wait(async () => ((await storage()).heartbeat ?? 0) >= 2, 'active plugin heartbeat')
    verify(checked() === 'true' && click(toggle), 'Enabled switch unavailable')
    await wait(() => !frame(), 'frame removal after Disable')
    await later(600)
    const stopped = (await storage()).heartbeat
    await later(1400)
    verify(stopped >= 2 && (await storage()).heartbeat === stopped && checked() === 'false', 'Storage or sandbox remained active after disable')
    passed.push('frame-removed-and-writes-revoked')
    await record('passed')
  } catch (e) {
    await record('failed', String(e))
  }
}

void run().catch((e) => console.error('CI permission test failed before evidence could be recorded:', e))
