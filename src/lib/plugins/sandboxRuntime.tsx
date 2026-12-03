// This bundle runs only in the opaque-origin plugin frame. Never import host stores or IPC here.
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { createRoot } from 'react-dom/client'

import type { SandboxContext, SandboxPluginModule as Plugin } from './types'

let plugin: Plugin | undefined
let port: MessagePort | undefined
let nextId = 0
const pending = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: number }
>()
const handlers = new Map<number, (value: unknown) => void>()

// The sandbox has its own React instance, DOM, and module registrations.
Object.defineProperty(window, 'alethe', {
  value: Object.freeze({
    apiVersion: 4,
    react: React,
    jsxRuntime,
    registerPlugin: (_id: string, module: Plugin) => {
      if (!plugin) plugin = module
    },
  }),
  writable: false,
  configurable: false,
})

function request(kind: string, method: string, args: unknown[]): Promise<unknown> {
  if (!port || pending.size >= 64) return Promise.reject(new Error('sandbox_rpc_unavailable'))
  const id = ++nextId
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id)
      reject(new Error('sandbox_rpc_timeout'))
    }, 30_000)
    pending.set(id, { resolve, reject, timer })
    port!.postMessage({ kind, id, method, args })
  })
}

window.addEventListener(
  'message',
  async function init(event: MessageEvent) {
    if (
      event.source !== parent ||
      event.data?.kind !== 'alethe:sandbox:init' ||
      !event.ports[0] ||
      port
    )
      return
    port = event.ports[0]
    const { manifest, mode, viewId, props, entry, styles } = event.data
    const context: SandboxContext = {
      id: manifest.id,
      manifest,
      call: (method, ...args) => request('call', method, args) as Promise<never>,
      dispose: async (handle) => {
        await request('unsubscribe', '', [handle])
      },
      subscribe: async (method, args, handler) => {
        // The subscription id is chosen here before the host can emit an event.
        const subscription = ++nextId
        handlers.set(subscription, handler)
        try {
          await request('subscribe', method, [subscription, ...args])
        } catch (error) {
          handlers.delete(subscription)
          throw error
        }
        return () => {
          handlers.delete(subscription)
          void request('unsubscribe', '', [subscription])
        }
      },
    }
    port.onmessage = async ({ data }) => {
      if (data?.kind === 'event') {
        handlers.get(data.id)?.(data.value)
        return
      }
      if (data?.kind === 'run') {
        try {
          await plugin?.commands?.[data.commandId]?.(context)
          port!.postMessage({ kind: 'ran', id: data.id })
        } catch (error) {
          port!.postMessage({ kind: 'ran', id: data.id, error: String(error) })
        }
        return
      }
      if (data?.kind === 'dispose') {
        try {
          await plugin?.deactivate?.(context)
        } finally {
          port?.close()
        }
        return
      }
      if (data?.kind !== 'result') return
      const waiter = pending.get(data.id)
      if (!waiter) return
      pending.delete(data.id)
      clearTimeout(waiter.timer)
      if (typeof data.error === 'string') waiter.reject(new Error(data.error))
      else waiter.resolve(data.value)
    }
    port.start()
    try {
      if (styles) {
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = styles
        document.head.appendChild(link)
      }
      const script = document.createElement('script')
      script.src = entry
      await new Promise<void>((resolve, reject) => {
        script.onload = () => resolve()
        script.onerror = () => reject(new Error('sandbox_plugin_load_failed'))
        document.head.appendChild(script)
      })
      if (!plugin) throw new Error('sandbox_plugin_not_registered')
      if (mode === 'service') await plugin.activate?.(context)
      else {
        const Component = plugin.views?.[viewId]
        if (!Component) throw new Error(`sandbox_missing_view:${viewId}`)
        createRoot(document.getElementById('root')!).render(
          React.createElement(Component, { ...props, context }),
        )
      }
      port.postMessage({ kind: 'ready' })
    } catch (error) {
      port.postMessage({ kind: 'failed', error: String(error) })
    }
  },
  { once: false },
)
