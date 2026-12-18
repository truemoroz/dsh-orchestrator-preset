/**
 * Route-configuration guard mounted inside the `orchestrator` preset scope.
 *
 * It fails closed around the writer and reviewer model settings:
 *  - unconfigured models block the matching delegation instead of inheriting
 *    the parent Agent's ambient route;
 *  - a preset revision whose baked route no longer matches the live setting
 *    blocks with a "start a new session" message instead of silently keeping
 *    the old route or switching models;
 *  - a configured route that is not authorized by the Host subagent model
 *    allowlist is rejected before tool execution.
 *
 * Explicit authorized review overrides (provider/model/reasoning_effort in the
 * `subagent_review` call) are passed through to the native subagent tool, which
 * enforces the Host allowlist and exact-route preflight.
 */

export const name = 'orchestrator-route-guard'

export const inject = ['tools']

/** Stable denial codes for programmatic assertions and logs. */
export const ROUTE_GUARD_CODES = Object.freeze({
  unavailable: 'ORCHESTRATOR_MODEL_ROUTING_UNAVAILABLE',
  writerUnconfigured: 'ORCHESTRATOR_WRITER_MODEL_UNCONFIGURED',
  reviewerUnconfigured: 'ORCHESTRATOR_REVIEWER_MODEL_UNCONFIGURED',
  changed: 'ORCHESTRATOR_MODEL_SETTINGS_CHANGED',
  notAllowed: 'ORCHESTRATOR_MODEL_NOT_ALLOWED',
})

const hasText = value => typeof value === 'string' && value.length > 0

const routeOf = (value) => {
  if (typeof value !== 'object' || value === null) return undefined
  return hasText(value.provider) && hasText(value.model)
    ? { provider: value.provider, model: value.model }
    : undefined
}

const sameRoute = (left, right) => left !== undefined && right !== undefined
  && left.provider === right.provider && left.model === right.model

function denial(code, reason) {
  return { reason, info: { name: 'OrchestratorRouteDenied', code } }
}

/**
 * Evaluate one tool execution against the live writer/reviewer settings.
 * @param execution - tool execution carrying name and parsed arguments.
 * @param built - routes baked into the preset revision that owns the tool.
 * @param built.writerRoute - baked writer route, or null.
 * @param built.reviewerRoute - baked reviewer route, or null.
 * @param routing - live routing service, or undefined when unavailable.
 * @returns a guard denial, or undefined when the call may proceed.
 */
export function evaluateRouteGuard(execution, built, routing) {
  if (execution.name !== 'subagent' && execution.name !== 'subagent_review') return undefined
  if (routing === undefined || routing === null) {
    return denial(
      ROUTE_GUARD_CODES.unavailable,
      'Orchestrator model routing is unavailable; delegation is blocked. Reload the Orchestrator plugin or start a new session.',
    )
  }

  const args = typeof execution.arguments === 'object' && execution.arguments !== null ? execution.arguments : {}
  const explicitReview = execution.name === 'subagent_review'
    && (hasText(args.provider) || hasText(args.model) || hasText(args.reasoning_effort))
  if (explicitReview) return undefined

  const role = execution.name === 'subagent' ? 'writer' : 'reviewer'
  const current = role === 'writer' ? routing.writerRoute() : routing.reviewerRoute()
  if (current === undefined) {
    return denial(
      role === 'writer' ? ROUTE_GUARD_CODES.writerUnconfigured : ROUTE_GUARD_CODES.reviewerUnconfigured,
      `Orchestrator ${role} model is not configured. Open Settings → Plugins → Orchestrator and choose a provider and model for the ${role}; delegation is blocked until both are configured.`,
    )
  }

  const baked = role === 'writer' ? routeOf(built?.writerRoute) : routeOf(built?.reviewerRoute)
  if (!sameRoute(baked, current)) {
    return denial(
      ROUTE_GUARD_CODES.changed,
      `Orchestrator ${role} model settings changed since this session started. Start a new session to use the updated model.`,
    )
  }

  const authorizationError = typeof routing.authorizeRoute === 'function'
    ? routing.authorizeRoute(role, current)
    : 'Orchestrator model authorization is unavailable; delegation is blocked.'
  if (typeof authorizationError === 'string' && authorizationError.length > 0) {
    return denial(ROUTE_GUARD_CODES.notAllowed, authorizationError)
  }
  return undefined
}

/**
 * Install the route guard in the calling preset scope.
 * @param ctx - preset-scoped context carrying `tools`.
 * @param config - baked routes of the owning preset revision.
 */
export function apply(ctx, config = {}) {
  const built = {
    writerRoute: routeOf(config.writerRoute),
    reviewerRoute: routeOf(config.reviewerRoute),
  }
  ctx.effect(
    () => ctx.tools.guard(execution => evaluateRouteGuard(
      execution,
      built,
      typeof ctx.get === 'function' ? ctx.get('orchestratorPresetRouting') : undefined,
    )),
    'orchestrator-route-guard: configured model guard',
  )
}
