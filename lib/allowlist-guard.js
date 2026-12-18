/**
 * Shared tool-allowlist guard for preset-scoped parents.
 *
 * Each `applyAllowlistGuard` call owns its own bookkeeping and listeners, so
 * guards mounted in different preset scopes never share restriction state or
 * lift each other's Agent-scoped restrictions. Two mechanisms enforce one
 * preset's allowlist:
 *  1. A monotonic `ctx.tools.guard()` registered in that preset scope denies
 *     every tool name outside the static allowlist, including globally
 *     registered or third-party tools, at execution.
 *  2. For each live Agent composed under that preset id, a per-Agent
 *     `agent.ctx.tools.restrict({ allow })` hides inherited tools from the
 *     model. rc.1 rejects `allow` names that are not registered, so the
 *     visible allow filter contains every preset-owned static base tool plus
 *     only those optional globally registered tools that are currently known
 *     (`ctx.tools.getAll()`). Optional tools enter and leave the per-Agent
 *     allow filter on `tools/change` without lifting the restriction or
 *     widening it beyond the static allowlist.
 */

/**
 * Install the allowlist guard into one preset-scoped context.
 * @param ctx - preset-scoped context carrying `tools`, `agents`, and `agentPresets`.
 * @param options - preset identity, exact static allowlist, and denial factory.
 * @param options.presetId - preset id whose live Agents receive the restriction.
 * @param options.allowlist - exact model-facing tool names permitted when present.
 * @param options.optionalTools - allowlist names supplied by optional plugins and resolved from the unscoped tool view.
 * @param options.denial - build the monotonic guard result for a denied tool name.
 * @param options.label - diagnostic prefix for warnings and effect labels.
 */
export function applyAllowlistGuard(ctx, options) {
  const { presetId, allowlist, optionalTools = [], denial, label } = options
  const allowed = new Set(allowlist)
  const optional = new Set(optionalTools)
  let disposed = false
  const restrictions = new Map()
  const transitions = new WeakSet()

  const warn = (message, error) => {
    ctx.logger?.warn?.(`${label}: ${message}: ${error instanceof Error ? error.message : String(error)}`)
  }

  const readNames = (scope) => {
    try {
      return new Set(ctx.tools.getAll(scope).map(tool => tool.name))
    } catch (error) {
      warn(`could not read ${scope === undefined ? 'global' : 'Agent'} tool names`, error)
      return undefined
    }
  }

  const sameAllow = (left, right) => left.length === right.length
    && left.every((name, index) => name === right[index])

  const liftRestriction = (agent) => {
    const existing = restrictions.get(agent)
    if (existing === undefined) return
    restrictions.delete(agent)
    transitions.add(agent)
    try {
      existing.dispose()
    } catch (error) {
      warn(`could not lift inherited-tool restriction for agent "${agent.id}"`, error)
    } finally {
      transitions.delete(agent)
    }
  }

  const restoreOrConstrain = (agent, existing, nextAllow) => {
    // The requested allow set failed validation (for example a preset-owned
    // base tool disappeared while the Agent stayed alive). Constrain to tools
    // the Agent actually inherits right now, never leaving it unrestricted.
    const visible = readNames(agent)
    if (visible === undefined) return false
    const fallback = nextAllow.filter(name => visible.has(name))
    if (sameAllow(fallback, nextAllow)) return false
    if (fallback.length === 0 && existing !== undefined) {
      const fallbackAll = visible.size === 0 ? [] : [...visible].filter(name => allowed.has(name))
      if (fallbackAll.length === 0) return false
      try {
        restrictions.set(agent, {
          allow: fallbackAll,
          dispose: agent.ctx.tools.restrict({ allow: fallbackAll }),
        })
        return true
      } catch (error) {
        warn(`could not restore previous restriction for agent "${agent.id}"`, error)
        return false
      }
    }
    try {
      restrictions.set(agent, {
        allow: fallback,
        dispose: agent.ctx.tools.restrict({ allow: fallback }),
      })
      return true
    } catch (error) {
      warn(`could not constrain inherited tools for agent "${agent.id}"`, error)
      return false
    }
  }

  const replaceRestriction = (agent, existing, nextAllow) => {
    transitions.add(agent)
    try {
      if (existing !== undefined) {
        restrictions.delete(agent)
        try {
          existing.dispose()
        } catch (error) {
          warn(`could not lift inherited-tool restriction for agent "${agent.id}"`, error)
        }
      }
      try {
        restrictions.set(agent, {
          allow: nextAllow,
          dispose: agent.ctx.tools.restrict({ allow: nextAllow }),
        })
      } catch (error) {
        warn(`could not restrict inherited tools for agent "${agent.id}"`, error)
        // Fail closed: constrain to currently inherited allowlisted names if
        // the static set named something that is not currently registered.
        if (!restoreOrConstrain(agent, existing, nextAllow)) {
          warn(`no fallback restriction could be applied for agent "${agent.id}"`, error)
        }
      }
    } finally {
      transitions.delete(agent)
    }
  }

  const reconcileAgent = (agent) => {
    if (disposed || transitions.has(agent)) return
    const composed = ctx.agentPresets.composedPreset(agent.ctx)
    if (composed !== presetId) {
      // A blank Session may switch away from this preset before its first
      // turn. Lift this guard's Agent-scoped restriction so the next preset
      // keeps its own tool set.
      liftRestriction(agent)
      return
    }

    const existing = restrictions.get(agent)
    const global = readNames()
    if (global === undefined && existing !== undefined) return
    // Preset-owned base tools are always registered by this preset's rows.
    // Only optional (globally registered) allowlist names depend on runtime
    // presence, so they are included only while visible in the unscoped view.
    const nextAllow = allowlist.filter(name => !optional.has(name) || (global !== undefined && global.has(name)))
    if (existing !== undefined && sameAllow(existing.allow, nextAllow)) return
    replaceRestriction(agent, existing, nextAllow)
  }

  const sweep = () => {
    for (const agent of ctx.agents.list()) reconcileAgent(agent)
  }

  ctx.effect(
    () => ctx.tools.guard((execution) => (
      allowed.has(execution.name) ? undefined : denial(execution.name)
    )),
    `${label}: tool allowlist guard`,
  )

  ctx.effect(() => () => {
    disposed = true
    for (const agent of [...restrictions.keys()]) liftRestriction(agent)
  }, `${label}: release agent tool restrictions`)

  ctx.on('agent/created', ({ agent }) => {
    reconcileAgent(agent)
  })
  ctx.on('tools/change', sweep)
  ctx.on('agent/disposed', ({ agent }) => {
    // The agent scope owns its restriction effect; just drop the bookkeeping.
    restrictions.delete(agent)
  })

  // Cover agents that already exist when this plugin mounts or reloads.
  sweep()
}
