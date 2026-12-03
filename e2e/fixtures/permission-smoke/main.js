window.alethe.registerPlugin('ci.permission-smoke', {
  async activate(context) {
    await context.call('storage.set', 'example', 'synthetic-profile-data')
    const stored = await context.call('storage.get', 'example', null)
    const ping = await context.call('invoke', 'ping')
    let undeclaredPermission = 'unexpectedly-allowed'
    try {
      await context.call('workspace.snapshot')
    } catch (error) {
      undeclaredPermission = String(error)
    }
    await context.call('storage.set', 'result', { stored, ping, undeclaredPermission })
    let beat = 0
    const timer = setInterval(() => {
      void context.call('storage.set', 'heartbeat', ++beat).catch(() => clearInterval(timer))
    }, 350)
    return () => clearInterval(timer)
  },
})
