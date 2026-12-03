import type * as React from 'react'
import { createElement, useEffect, useRef } from 'react'
import type * as jsxRuntime from 'react/jsx-runtime'

import type { PluginManifest } from '../tauri'
import { pluginSandboxAuthorize } from '../tauri/plugins'
import styles from './PluginSandbox.module.css'
import {
  isSafeRpcArguments,
  SANDBOX_API_VERSION,
  SANDBOX_EVENTS,
  sandboxMethod,
} from './sandboxProtocol'
import type { Disposable, PluginContext, PluginModule, SandboxPluginModule } from './types'

export type AletheGlobal = {
  apiVersion: number
  react: typeof React
  jsxRuntime: typeof jsxRuntime
  registerPlugin: (id: string, module: SandboxPluginModule) => void
}

function usesLocalhostScheme(): boolean {
  return typeof navigator !== 'undefined' && /Windows|Android/i.test(navigator.userAgent)
}

export function pluginAssetUrl(
  pluginId: string,
  file: string,
  localhostScheme = usesLocalhostScheme(),
): string {
  const path = file.split('/').map(encodeURIComponent).join('/')
  return `${localhostScheme ? `http://alethe-plugin.localhost/${encodeURIComponent(pluginId)}` : `alethe-plugin://${encodeURIComponent(pluginId)}`}/${path}`
}

type Frame = {
  element: HTMLIFrameElement
  ready: Promise<void>
  run: (command: string) => Promise<void>
  dispose: () => void
}

/** Each MessagePort is permanently bound to a host-created context. Caller-supplied ids and
 * manifests never participate in dispatch. External code never runs in the parent document. */
function createFrame(
  context: PluginContext,
  mode: 'service' | 'view',
  viewId?: string,
  props?: unknown,
  pool: Set<Frame> = new Set(),
): Frame {
  const frame = document.createElement('iframe')
  frame.title = context.manifest.name
  frame.className = styles.frame
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.setAttribute('referrerpolicy', 'no-referrer')
  frame.setAttribute(
    'allow',
    "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'",
  )
  if (mode === 'service') frame.hidden = true
  const channel = new MessageChannel()
  const subscriptions = new Map<number, Disposable>()
  const runs = new Map<
    number,
    { resolve: () => void; reject: (error: Error) => void; timer: number }
  >()
  let disposed = false
  let readySettled = false
  let active = 0
  let requests = 0
  let epoch = Date.now()
  let nextRun = 0
  let nextDisposable = -1
  let accept: () => void
  let reject: (error: Error) => void
  const ready = new Promise<void>((resolve, fail) => {
    accept = resolve
    reject = fail
  })
  const timer = window.setTimeout(() => destroy(new Error('sandbox_load_timeout')), 15_000)

  function destroy(error = new Error('sandbox_disposed')) {
    if (disposed) return
    disposed = true
    window.clearTimeout(timer)
    for (const sub of subscriptions.values()) release(sub)
    subscriptions.clear()
    for (const run of runs.values()) {
      clearTimeout(run.timer)
      run.reject(error)
    }
    runs.clear()
    channel.port1.close()
    channel.port2.close()
    frame.remove()
    pool.delete(owned)
    if (!readySettled) {
      readySettled = true
      reject(error)
    }
  }

  function release(sub: Disposable) {
    try {
      sub.dispose()
    } catch {
      /* Dispose the rest even if a host cleanup fails. */
    } finally {
      const index = context.subscriptions?.indexOf(sub) ?? -1
      if (index >= 0) context.subscriptions.splice(index, 1)
    }
  }

  channel.port1.onmessage = async ({ data }: MessageEvent) => {
    if (disposed || !data || typeof data !== 'object') return
    if (Date.now() - epoch > 1000) {
      epoch = Date.now()
      requests = 0
    }
    if (++requests > 120) {
      destroy(new Error('sandbox_rate_limit'))
      return
    }
    if (data.kind === 'ready') {
      if (!readySettled) {
        readySettled = true
        clearTimeout(timer)
        accept()
      }
      return
    }
    if (data.kind === 'failed') {
      destroy(new Error(String(data.error).slice(0, 1000)))
      return
    }
    if (data.kind === 'ran') {
      const run = runs.get(data.id)
      if (run) {
        runs.delete(data.id)
        clearTimeout(run.timer)
        if (data.error) run.reject(new Error(String(data.error)))
        else run.resolve()
      }
      return
    }
    if (!Number.isSafeInteger(data.id) || data.id <= 0 || !isSafeRpcArguments(data.args)) return
    const reply = (value?: unknown, error?: string) => {
      if (!disposed) channel.port1.postMessage({ kind: 'result', id: data.id, value, error })
    }
    if (data.kind === 'unsubscribe') {
      const sub = subscriptions.get(data.args[0])
      if (sub) release(sub)
      subscriptions.delete(data.args[0])
      reply()
      return
    }
    if (
      !['call', 'subscribe'].includes(data.kind) ||
      typeof data.method !== 'string' ||
      active >= 32
    ) {
      reply(undefined, 'sandbox_invalid_request')
      return
    }
    active++
    try {
      const method = sandboxMethod(context, data.method, (id) => makeView(context, id, pool))
      // Native code checks the stored manifest and current enabled state on each call.
      await pluginSandboxAuthorize(context.id, data.method, data.args)
      if (disposed) return
      if (data.kind === 'subscribe') {
        if (!SANDBOX_EVENTS.includes(data.method as never) || subscriptions.size >= 128)
          throw new Error('sandbox_invalid_subscription')
        const [id, ...args] = data.args
        if (!Number.isSafeInteger(id) || id <= 0 || subscriptions.has(id))
          throw new Error('sandbox_invalid_subscription')
        const subscription = method(...args, (value: unknown) => {
          if (!disposed) channel.port1.postMessage({ kind: 'event', id, value })
        }) as Disposable
        subscriptions.set(id, subscription)
        reply()
      } else {
        if (SANDBOX_EVENTS.includes(data.method as never))
          throw new Error('sandbox_subscription_required')
        const value = await method(...data.args)
        if (
          value &&
          typeof value === 'object' &&
          'dispose' in value &&
          typeof value.dispose === 'function'
        ) {
          if (disposed) {
            release(value as Disposable)
            return
          }
          if (subscriptions.size >= 128) {
            release(value as Disposable)
            throw new Error('sandbox_subscription_limit')
          }
          const id = nextDisposable--
          subscriptions.set(id, value as Disposable)
          reply(id)
        } else reply(value)
      }
    } catch (error) {
      reply(undefined, String(error).slice(0, 1000))
    } finally {
      active--
    }
  }
  channel.port1.start()
  frame.addEventListener(
    'load',
    () => {
      if (disposed) return
      frame.contentWindow?.postMessage(
        {
          kind: 'alethe:sandbox:init',
          manifest: context.manifest,
          mode,
          viewId,
          props,
          entry: pluginAssetUrl(context.id, context.manifest.entry!),
          styles: context.manifest.styles
            ? pluginAssetUrl(context.id, context.manifest.styles)
            : undefined,
        },
        '*',
        [channel.port2],
      )
    },
    { once: true },
  )
  frame.src = pluginAssetUrl(context.id, '__alethe_sandbox.html')
  const owned: Frame = {
    element: frame,
    ready,
    dispose: () => destroy(),
    run: async (commandId) => {
      await ready
      if (disposed || runs.size >= 32) throw new Error('sandbox_unavailable')
      const id = ++nextRun
      await new Promise<void>((resolve, rejectRun) => {
        const timer = window.setTimeout(() => {
          runs.delete(id)
          rejectRun(new Error('sandbox_command_timeout'))
        }, 30_000)
        runs.set(id, { resolve, reject: rejectRun, timer })
        channel.port1.postMessage({ kind: 'run', id, commandId })
      })
    },
  }
  pool.add(owned)
  return owned
}

function makeView(context: PluginContext, viewId: string, pool: Set<Frame>) {
  if (typeof viewId !== 'string' || viewId.length > 200) throw new Error('sandbox_invalid_view')
  function IsolatedView(props: object) {
    const container = useRef<HTMLDivElement>(null)
    const serialized = JSON.stringify(props)
    useEffect(() => {
      const surface = createFrame(context, 'view', viewId, JSON.parse(serialized), pool)
      container.current?.appendChild(surface.element)
      void surface.ready.catch(() => surface.dispose())
      return () => surface.dispose()
    }, [serialized])
    return createElement('div', { ref: container, className: styles.frame })
  }
  return IsolatedView
}

export async function loadLocalPlugin(manifest: PluginManifest): Promise<PluginModule> {
  if (!manifest.entry) throw new Error(`missing_entry:${manifest.id}`)
  if (manifest.apiVersion !== SANDBOX_API_VERSION)
    throw new Error(`sandbox_api_upgrade_required:${manifest.id}:4`)
  const frames = new Set<Frame>()
  return {
    activate: async (context) => {
      const service = createFrame(context, 'service', undefined, undefined, frames)
      document.body.appendChild(service.element)
      try {
        for (const view of manifest.contributes?.views ?? []) {
          context.registerView(view.id, makeView(context, view.id, frames))
        }
        for (const command of manifest.contributes?.commands ?? [])
          context.registerCommand(command.id, () => service.run(command.id))
        await service.ready
      } catch (error) {
        for (const frame of frames) frame.dispose()
        frames.clear()
        throw error
      }
    },
    deactivate: () => {
      for (const frame of frames) frame.dispose()
      frames.clear()
    },
  }
}

/** Test seam: the privileged page intentionally exposes no window.alethe API. */
export function resetLocalTransportForTests(): void {
  /* Frames belong to their plugin lifecycle. */
}
