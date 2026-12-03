import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { before, describe, it } from 'mocha'

const id = 'ci.permission-smoke'
const name = 'CI Permission Smoke'
const toggleSelector = `[role="switch"][aria-label="Enable ${name}"]`
const frameSelector = `iframe[src*="/${id}/__alethe_sandbox.html"][hidden]`

type Bridge = { invoke: (command: string, args: Record<string, unknown>) => Promise<unknown> }
async function native<T>(command: 'plugins_dir' | 'plugin_storage_read', args = {}): Promise<T> {
  return (await browser.execute((cmd, input) => {
    const bridge = (window as unknown as { __TAURI_INTERNALS__?: Bridge }).__TAURI_INTERNALS__
    if (!bridge) throw new Error('The real Tauri bridge is missing')
    return bridge.invoke(cmd, input)
  }, command, args)) as T
}

async function ownStorage() {
  const body = await native<string | null>('plugin_storage_read', { id })
  return JSON.parse(body || '{}') as {
    result?: { stored: string; ping: string; undeclaredPermission: string }
    heartbeat?: number
  }
}

function verifyDescendant(root: string, child: string) {
  const rel = relative(realpathSync(root), child)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Refusing to write outside the disposable profile')
  }
}

async function finishOnboarding() {
  const input = await $('#onboarding-name')
  if (!(await input.waitForDisplayed({ timeout: 8000 }).catch(() => false))) return
  await input.setValue('Disposable CI profile')
  for (let n = 0; n < 10; n++) {
    const next = await $('[role="dialog"] button[class*="buttonPrimary"]')
    if (!(await next.isExisting())) break
    await next.click()
    await browser.pause(150)
  }
  await input.waitForExist({ reverse: true, timeout: 10_000 })
  await browser.keys('Escape')
}

describe('Normal plugin permissions in Windows WebView2', () => {
  before(async () => {
    await $('#root').waitForExist({ timeout: 20_000 })
    const profile = process.env.ALETHE_PERMISSION_PROFILE
    if (!profile) throw new Error('Disposable profile not assigned')
    const dir = await native<string>('plugins_dir')
    verifyDescendant(profile, dir)
    mkdirSync(dir, { recursive: true })
    const canonical = realpathSync(dir)
    verifyDescendant(profile, canonical)
    const pluginDir = join(canonical, id)
    mkdirSync(pluginDir)
    writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({
      id, name, version: '1.0.0', apiVersion: 4, kind: 'ui',
      description: 'Synthetic CI fixture; no networking, files, or subprocesses',
      entry: 'main.js', activation: ['onStartupFinished'], capabilities: ['invoke:ping'],
    }))
    copyFileSync(new URL('../fixtures/permission-smoke/main.js', import.meta.url), join(pluginDir, 'main.js'))
    await browser.refresh()
    await finishOnboarding()
    await $('button[aria-label="Preferences"]').click()
    await $('nav[aria-label="Preferences"]').$('button*=Plugins').click()
    await $(toggleSelector).waitForExist({ timeout: 20_000 })
  })

  it('allows own storage and the declared ping after explicit consent', async () => {
    expect(await $(toggleSelector).getAttribute('aria-checked')).toBe('false')
    await $(toggleSelector).click()
    const consent = await $('button=Enable plugin')
    await consent.waitForExist({ timeout: 10_000 })
    await consent.click()
    await $(frameSelector).waitForExist({ timeout: 20_000 })
    await browser.waitUntil(async () => Boolean((await ownStorage()).result), { timeout: 20_000 })
    const result = (await ownStorage()).result
    expect(result?.stored).toBe('synthetic-profile-data')
    expect(result?.ping).toBe('pong')
  })

  it('denies normal workspace access that was not declared', async () => {
    expect((await ownStorage()).result?.undeclaredPermission).toContain('capability_denied:')
    expect((await ownStorage()).result?.undeclaredPermission).toContain('workspace.read')
  })

  it('removes the sandbox and stops further own-storage updates after disabling', async () => {
    await browser.waitUntil(async () => ((await ownStorage()).heartbeat ?? 0) >= 2, { timeout: 10_000 })
    expect(await $(toggleSelector).getAttribute('aria-checked')).toBe('true')
    await $(toggleSelector).click()
    await $(frameSelector).waitForExist({ reverse: true, timeout: 15_000 })
    await browser.pause(600)
    const final = (await ownStorage()).heartbeat
    expect(final).toBeGreaterThanOrEqual(2)
    await browser.pause(1400)
    expect((await ownStorage()).heartbeat).toBe(final)
    expect(await $(toggleSelector).getAttribute('aria-checked')).toBe('false')
  })
})
