/**
 * dsh-orchestrator-preset host plugin.
 *
 * Registers two portable agent presets in the live `agentPresets` registry:
 *  - `orchestrator`: a read/search parent that delegates file changes to the
 *    configured writer model through the shipped `standard` coding preset and
 *    authorized reviews to the read-only `orchestrator-reviewer` preset;
 *  - `orchestrator-reviewer`: an independent read-only review child with no
 *    shell, edit, delegation, or global arbitrary tools.
 *
 * Writer and reviewer models are two independent volatile plugin settings
 * (`writerModel`, `reviewerModel`). They default to unconfigured and fail
 * closed: delegation is denied with a clear message until both provider and
 * model are configured, and configured routes must be authorized by the Host
 * subagent model-selection setting when it is enabled.
 */

import z from '@deepseek-ai/schemastery'
import {
  PRESET_ID,
  PRESET_NAMES,
  REVIEWER_PRESET_ID,
  parseModelRoute,
  presetDefinition,
  reviewerPresetDefinition,
  sameModelRoute,
} from './presets.js'

export * from './presets.js'

export const name = 'orchestrator-preset'

export const inject = ['agentPresets']

const ModelRouteSchema = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
})

const OptionalModelRoute = z.union([ModelRouteSchema, z.const(undefined)])

/**
 * Host plugin configuration. Both fields are independently live-editable in
 * the Web plugin settings page. Omission means unconfigured, which blocks the
 * corresponding delegation instead of inheriting an ambient model.
 */
export const Config = z.object({
  writerModel: OptionalModelRoute.volatile().description('Provider and model used by the Orchestrator writer subagent (`subagent`).'),
  reviewerModel: OptionalModelRoute.volatile().description('Provider and model used by the Orchestrator read-only reviewer subagent (`subagent_review`) when no explicit authorized override is supplied.'),
})

const readVolatile = (value) => (typeof value?.get === 'function' ? value.get() : value)

/**
 * Register the presets on host boot and rebuild their revisions when either
 * model setting changes. Existing Sessions retain the preset revision they
 * joined; the routing guard rejects stale revisions and asks for a new Session
 * so a model change is never a silent fallback or an ambiguous switch.
 * @param ctx - host context carrying `agentPresets`.
 * @param config - resolved plugin config with live volatile route fields.
 */
export function apply(ctx, config = {}) {
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  const currentRoutes = () => ({
    writerRoute: parseModelRoute(readVolatile(config.writerModel)),
    reviewerRoute: parseModelRoute(readVolatile(config.reviewerModel)),
  })

  const authorizeRoute = (role, route) => {
    const selection = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined
    if (selection === undefined || typeof selection.allowedRoutes !== 'function') return undefined
    let allowed
    try {
      allowed = selection.allowedRoutes()
    } catch (error) {
      return `Host subagent model selection settings are invalid: ${error instanceof Error ? error.message : String(error)}`
    }
    if (allowed === undefined) return undefined
    if (!Array.isArray(allowed)) return 'Host subagent model selection returned an invalid route list.'
    if (allowed.some(candidate => candidate?.provider === route.provider && candidate?.model === route.model)) return undefined
    return `Configured ${role} model "${route.provider}/${route.model}" is not authorized for subagents. Add it to the Host subagent model allowlist or choose an authorized model.`
  }

  const state = {
    current: undefined,
    disposed: false,
    queue: Promise.resolve(),
  }

  ctx.provide('orchestratorPresetRouting', {
    writerRoute: () => currentRoutes().writerRoute,
    reviewerRoute: () => currentRoutes().reviewerRoute,
    authorizeRoute,
    builtRoutes: () => state.current === undefined ? null : {
      writerRoute: state.current.routes.writerRoute ?? null,
      reviewerRoute: state.current.routes.reviewerRoute ?? null,
    },
  })

  const sameRoutes = (left, right) => sameModelRoute(left.writerRoute, right.writerRoute)
    && sameModelRoute(left.reviewerRoute, right.reviewerRoute)

  const unregister = async (entry) => {
    for (const dispose of [...entry.disposers].reverse()) await dispose()
  }

  const sync = () => {
    if (state.disposed) return state.queue
    const wanted = currentRoutes()
    if (state.current !== undefined && sameRoutes(state.current.routes, wanted)) return state.queue
    const run = async () => {
      if (state.disposed) return
      const nextRoutes = currentRoutes()
      if (state.current !== undefined && sameRoutes(state.current.routes, nextRoutes)) return
      const previous = state.current
      state.current = undefined
      if (previous !== undefined) await unregister(previous)
      if (state.disposed) return
      const disposers = []
      try {
        for (const definition of [presetDefinition(nextRoutes), reviewerPresetDefinition()]) {
          disposers.push(await ctx.agentPresets.register(definition))
        }
      } catch (error) {
        for (const dispose of [...disposers].reverse()) await dispose()
        ctx.logger?.warn?.(`orchestrator-preset: could not register updated presets: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      state.current = { routes: nextRoutes, disposers }
    }
    state.queue = state.queue.then(run, run)
      .catch(error => ctx.logger?.warn?.(`orchestrator-preset: preset refresh failed: ${error instanceof Error ? error.message : String(error)}`))
    return state.queue
  }

  ctx.effect(async () => {
    const off = ctx.on('loader/volatile-update', () => { void sync() })
    await sync()
    return async () => {
      state.disposed = true
      off()
      await state.queue.catch(() => {})
      const previous = state.current
      state.current = undefined
      if (previous !== undefined) await unregister(previous)
    }
  }, 'orchestrator-preset: agent preset declarations')
}
