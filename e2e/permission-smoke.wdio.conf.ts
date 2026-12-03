import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Capabilities, Options } from '@wdio/types'
import { startNativeDriver } from './support/nativeDriver'

const target = process.env.CARGO_TARGET_DIR
if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' || !target) {
  throw new Error('This test requires a GitHub-hosted Windows build with a dedicated target directory.')
}

let profile: string | undefined
let stop: (() => Promise<void>) | undefined

export const config: Options.Testrunner & Capabilities.WithRequestedTestrunnerCapabilities = {
  runner: 'local',
  hostname: '127.0.0.1',
  port: 4444,
  path: '/',
  specs: ['./specs/plugin-permission-smoke.spec.ts'],
  maxInstances: 1,
  logLevel: 'warn',
  framework: 'mocha',
  reporters: ['spec'],
  services: [],
  mochaOpts: { ui: 'bdd', timeout: 90_000 },
  capabilities: [
    {
      'wdio:enforceWebDriverClassic': true,
      'tauri:options': { application: join(target, 'debug', 'alethe.exe') },
    } as unknown as Capabilities.RequestedStandaloneCapabilities,
  ],
  onPrepare: async () => {
    profile = mkdtempSync(join(tmpdir(), 'alethe-permission-ci-'))
    process.env.ALETHE_PERMISSION_PROFILE = profile
    try {
      stop = await startNativeDriver({
        ALETHE_E2E: '1',
        ALETHE_APP_DATA_DIR: profile,
        // The Microsoft driver owns its temporary WebView2 profile.
      })
    } catch (error) {
      rmSync(profile, { recursive: true, force: true })
      throw error
    }
  },
  onComplete: async (exitCode) => {
    try {
      await stop?.()
    } finally {
      if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    }
    return exitCode
  },
}
