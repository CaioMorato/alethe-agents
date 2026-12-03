import { type ChildProcess, spawn } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'

export async function startNativeDriver(
  env: Record<string, string>,
  port = 4444,
): Promise<() => Promise<void>> {
  const child: ChildProcess = spawn(
    process.env.ALETHE_TAURI_DRIVER || 'tauri-driver',
    ['--port', String(port)],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'], shell: false },
  )
  let failed: Error | undefined
  child.once('error', (error) => {
    failed = error
  })
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5000)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      child.kill()
    })
  }
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (failed) throw failed
      if (child.exitCode !== null) throw new Error('tauri-driver exited before becoming ready')
      try {
        const response = await fetch(`http://127.0.0.1:${port}/status`, {
          signal: AbortSignal.timeout(500),
        })
        if (response.ok && (await response.json()).value?.ready === true) return stop
      } catch {
        /* The child may still be binding its socket. */
      }
      await pause(100)
    }
    throw new Error('tauri-driver did not become ready on loopback')
  } catch (error) {
    await stop()
    throw error
  }
}
