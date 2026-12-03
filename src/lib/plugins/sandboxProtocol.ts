import type { ComponentType } from 'react'

import policy from './sandboxPolicy.json'
import type { PluginContext } from './types'

export const SANDBOX_API_VERSION = 4
export const MAX_RPC_BYTES = 1024 * 1024

// Deliberately explicit: never resolve a plugin-supplied property path on the host.
export const SANDBOX_METHODS = [
  'storage.read',
  'storage.get',
  'storage.set',
  'storage.remove',
  'storage.clear',
  'workspace.snapshot',
  'workspace.focusTerminal',
  'workspace.closeTerminal',
  'workspace.openAgentTerminal',
  'workspace.writeToTerminal',
  'terminals.sessions',
  'terminals.size',
  'terminals.write',
  'terminals.submit',
  'terminals.interrupt',
  'terminals.readScreen',
  'terminals.focus',
  'terminals.restart',
  'agents.label',
  'agents.accent',
  'agents.transcript',
  'agents.decidePermission',
  'voice.inputDevices',
  'voice.nativeLocales',
  'voice.modelStates',
  'voice.prepare',
  'voice.startCapture',
  'voice.captureLevel',
  'voice.vadStatus',
  'voice.prepareVad',
  'voice.stopCapture',
  'voice.stopAndTranscribe',
  'voice.transcribePartial',
  'voice.speak',
  'voice.prefetch',
  'voice.stop',
  'voice.pause',
  'voice.resume',
  'voice.setMuted',
  'voice.voices',
  'voice.setTargets',
  'voice.hookedSessions',
  'voice.setConversationHooks',
  'voice.providers',
  'voice.openSettings',
  'voice.hud.show',
  'voice.hud.hide',
  'voice.hud.publish',
  'voice.hud.setShortcut',
  'ui.revealView',
  'ui.openModal',
  'ui.toast',
  'locale',
  'appearance',
  't',
  'invoke',
  'registerMessages',
  'ui.suspendKeybindings',
  'contributes.theme',
  'contributes.pane',
  'contributes.modal',
  'contributes.agentProvider',
  'contributes.overlay',
  'contributes.settings',
] as const

export const SANDBOX_EVENTS = [
  'onAppearanceChange',
  'terminals.onChange',
  'terminals.onOutput',
  'terminals.onExit',
  'agents.onHook',
  'agents.onPermissionReleased',
  'voice.onStart',
  'voice.onEnd',
  'voice.onProgress',
  'voice.hud.onAction',
  'voice.hud.onMoved',
  'voice.hud.onShortcut',
  'listen',
] as const

export function isSafeRpcArguments(args: unknown): args is unknown[] {
  if (!Array.isArray(args) || args.length > 16) return false
  try {
    const body = JSON.stringify(args)
    return (
      body.length <= MAX_RPC_BYTES &&
      !body.includes('"__proto__"') &&
      !body.includes('"constructor"') &&
      !body.includes('"prototype"')
    )
  } catch {
    return false
  }
}

/** Enumerated paths only; the object is the host-created, identity-bound context. */
export function sandboxMethod(
  context: PluginContext,
  name: string,
  makeView?: (id: string) => ComponentType<object>,
): (...args: unknown[]) => unknown {
  if (![...SANDBOX_METHODS, ...SANDBOX_EVENTS].includes(name as never)) {
    throw new Error('sandbox_unknown_method')
  }
  if (name === 'invoke') {
    return (command, args) => {
      if (typeof command !== 'string' || !policy.allowedInvokeCommands.includes(command))
        throw new Error('sandbox_forbidden_command')
      return context.invoke(command, args as Record<string, unknown> | undefined)
    }
  }
  if (name.startsWith('contributes.')) {
    return (input) => {
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('sandbox_invalid_contribution')
      const definition = { ...input } as Record<string, unknown>
      if (typeof definition.id !== 'string' || definition.id.length > 200)
        throw new Error('sandbox_invalid_contribution')
      const kind = name.slice('contributes.'.length)
      if (['pane', 'modal', 'overlay', 'settings'].includes(kind)) {
        if (typeof definition.viewId !== 'string' || !makeView)
          throw new Error('sandbox_invalid_view')
        definition.component = makeView(definition.viewId)
        delete definition.viewId
        if (kind === 'settings') {
          const title = String(definition.title ?? '')
          const description = String(definition.description ?? '')
          definition.title = () => title
          definition.description = () => description
        }
        if (kind === 'pane' && typeof definition.fallback !== 'string') delete definition.fallback
      }
      if (kind === 'agentProvider') delete definition.icon
      return context.contributes[kind as keyof typeof context.contributes](definition as never)
    }
  }
  const parts = name.split('.')
  let owner: unknown = context
  for (const part of parts.slice(0, -1)) owner = (owner as Record<string, unknown>)[part]
  const method = (owner as Record<string, unknown>)[parts.at(-1)!]
  if (typeof method !== 'function') throw new Error('sandbox_unknown_method')
  return method.bind(owner) as (...args: unknown[]) => unknown
}
