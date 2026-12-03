// This fork must never install an upstream binary over the reviewed build.
export const UPDATE_CHANNEL_ENABLED = false

export type UpdateInfo = {
  version: string
  currentVersion: string
  notes: string | null
  date: string | null
}

export type UpdateProgress = { downloaded: number; total: number }

export async function checkForUpdate(): Promise<UpdateInfo | null> {
  return null
}

function updatesDisabled(): never {
  throw new Error('Updates are disabled for this hardened build. Use a separately verified installer.')
}

export async function installPendingUpdate(
  _onProgress?: (progress: UpdateProgress) => void,
): Promise<void> {
  updatesDisabled()
}

export async function installRelease(
  _version: string,
  _onProgress?: (progress: UpdateProgress) => void,
): Promise<void> {
  updatesDisabled()
}
