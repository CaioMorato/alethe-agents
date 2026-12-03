import { describe, expect, it } from 'vitest'

import { UPDATE_CHANNEL_ENABLED, checkForUpdate, installPendingUpdate, installRelease } from './updater'

describe('hardened update policy', () => {
  it('does not discover upstream updates', async () => {
    expect(UPDATE_CHANNEL_ENABLED).toBe(false)
    await expect(checkForUpdate()).resolves.toBeNull()
  })

  it('rejects both upgrade and older-release installation', async () => {
    await expect(installPendingUpdate()).rejects.toThrow('Updates are disabled')
    await expect(installRelease('1.7.5')).rejects.toThrow('Updates are disabled')
  })
})
