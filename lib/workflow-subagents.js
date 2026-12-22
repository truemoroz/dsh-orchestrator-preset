/**
 * Scoped `subagents` facade mounted beside the stock PTC workflow engine.
 *
 * rc.1's workflow engine reaches subagents through exactly two service
 * methods: `getProvider(name)` to resolve the configured provider and
 * `startActivation(spec)` per script child. The Orchestrator mounts that
 * engine inside a Cordis group that isolates `subagents`, so the engine sees
 * this facade instead of the host service while every other consumer in the
 * preset — and the rest of the application — keeps the real one.
 *
 * The facade forwards to the real host `subagents` service and pins each
 * child to the configured Writer route. It fails closed with the same live
 * setting plus preset-revision authorization the delegation guard uses, so a
 * workflow child can never run on an ambient, stale, unauthorized, or
 * script-chosen route.
 */

import { evaluateRouteGuard } from './route-guard.js'

export const name = 'orchestrator-workflow-subagents'
export const inject = ['orchestratorWorkflowHostSubagents']

/** Provider the preset pins for workflow children; matches the mounted spawn provider. */
export const WORKFLOW_PROVIDER = 'spawn'

/** Child preset workflow children run under; never inherited from the parent. */
export const WORKFLOW_CHILD_PRESET = 'standard'

/** Stable denial codes for programmatic assertions and logs. */
export const WORKFLOW_DENIAL_CODES = Object.freeze({
  unavailable: 'ORCHESTRATOR_WORKFLOW_UNAVAILABLE',
  provider: 'ORCHESTRATOR_WORKFLOW_PROVIDER_DENIED',
  preset: 'ORCHESTRATOR_WORKFLOW_PRESET_DENIED',
  route: 'ORCHESTRATOR_WORKFLOW_ROUTE_DENIED',
})

/** Thrown for a workflow child that must not start. `code` stays machine-routable. */
export class WorkflowChildDenied extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'WorkflowChildDenied'
    this.code = code
  }
}

const hasText = value => typeof value === 'string' && value.length > 0

const routeOf = (value) => {
  if (typeof value !== 'object' || value === null) return undefined
  return hasText(value.provider) && hasText(value.model)
    ? { provider: value.provider, model: value.model }
    : undefined
}

const sameRoute = (left, right) => left !== undefined && right !== undefined
  && left.provider === right.provider && left.model === right.model

const denial = (code, reason) => new WorkflowChildDenied(reason, code)

/**
 * Validate and start one workflow child under the pinned Writer route.
 *
 * Every script child re-runs the live-setting and preset-revision
 * authorization, so a route changed mid-session fails the child instead of
 * silently inheriting the parent's model.
 * @param ctx - preset-scoped context inside the `subagents`-isolated group.
 * @param built - routes baked into this preset revision.
 * @param built.writerRoute - baked Writer route, or undefined.
 * @param spec - activation spec supplied by the workflow engine.
 * @returns the host activation started for the child.
 * @throws {WorkflowChildDenied} for an unavailable host, a foreign provider or
 *   preset, a stale/unauthorized/unconfigured Writer route, or a
 *   script-supplied route that differs from the Writer route.
 */
export async function startWorkflowChild(ctx, built, spec) {
  const host = ctx.orchestratorWorkflowHostSubagents
  if (host === undefined) {
    throw denial(
      WORKFLOW_DENIAL_CODES.unavailable,
      'The host subagent service is unavailable; workflow children are blocked. Reload the Orchestrator plugin or start a new session.',
    )
  }

  const provider = hasText(spec?.provider) ? spec.provider : WORKFLOW_PROVIDER
  if (provider !== WORKFLOW_PROVIDER) {
    throw denial(
      WORKFLOW_DENIAL_CODES.provider,
      `Workflow children run under the "${WORKFLOW_PROVIDER}" provider; "${provider}" is not permitted.`,
    )
  }

  if (spec?.agentPreset !== undefined && spec.agentPreset !== WORKFLOW_CHILD_PRESET) {
    throw denial(
      WORKFLOW_DENIAL_CODES.preset,
      `Workflow children run under the "${WORKFLOW_CHILD_PRESET}" preset; "${spec.agentPreset}" is not permitted.`,
    )
  }

  const routing = typeof ctx.get === 'function' ? ctx.get('orchestratorPresetRouting') : undefined
  const routeDenial = evaluateRouteGuard({ name: 'subagent', arguments: {} }, built, routing)
  if (routeDenial !== undefined) throw denial(routeDenial.info.code, routeDenial.reason)

  const approved = built.writerRoute
  const requested = spec?.agentOptions
  const override = routeOf(requested)
  if ((hasText(requested?.provider) || hasText(requested?.model)) && !sameRoute(override, approved)) {
    throw denial(
      WORKFLOW_DENIAL_CODES.route,
      'Workflow scripts cannot choose a child model route; every workflow child uses the configured Writer model.',
    )
  }

  return host.startActivation({
    ...spec,
    provider: WORKFLOW_PROVIDER,
    agentPreset: WORKFLOW_CHILD_PRESET,
    agentOptions: { provider: approved.provider, model: approved.model },
  })
}

/**
 * Provide the two-method `subagents` facade to the isolated engine scope.
 * @param ctx - preset-scoped context inside the `subagents`-isolated group.
 * @param config - baked routes of the owning preset revision.
 * @param config.writerRoute - baked Writer route, or null when unconfigured.
 */
export function apply(ctx, config = {}) {
  const built = {
    writerRoute: routeOf(config.writerRoute),
    reviewerRoute: null,
  }
  ctx.provide('subagents', {
    getProvider: providerName => providerName === WORKFLOW_PROVIDER
      ? ctx.orchestratorWorkflowHostSubagents.getProvider(providerName)
      : undefined,
    startActivation: spec => startWorkflowChild(ctx, built, spec),
  })
}
