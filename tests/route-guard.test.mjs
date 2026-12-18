#!/usr/bin/env node
/**
 * Keyless unit check for the configured-model route guard.
 *
 * Verifies fail-closed unconfigured/stale/unauthorized route denials and that
 * explicit authorized review overrides pass through to the native subagent
 * tool's allowlist and preflight checks.
 */

import assert from 'node:assert/strict'
import { apply, evaluateRouteGuard, ROUTE_GUARD_CODES } from '../lib/route-guard.js'

const writerRoute = { provider: 'writer-provider', model: 'writer-model' }
const reviewerRoute = { provider: 'reviewer-provider', model: 'reviewer-model' }
const built = { writerRoute, reviewerRoute }

const makeRouting = (overrides = {}) => ({
  writerRoute: () => writerRoute,
  reviewerRoute: () => reviewerRoute,
  authorizeRoute: () => undefined,
  ...overrides,
})

assert.equal(evaluateRouteGuard({ name: 'read', arguments: {} }, built, makeRouting()), undefined, 'non-delegation tools are unaffected')

const unavailable = evaluateRouteGuard({ name: 'subagent', arguments: {} }, built, undefined)
assert.equal(unavailable.info.code, ROUTE_GUARD_CODES.unavailable, 'missing routing service fails closed')

const writerOk = evaluateRouteGuard({ name: 'subagent', arguments: {} }, built, makeRouting())
assert.equal(writerOk, undefined, 'configured authorized writer route passes')

const reviewerOk = evaluateRouteGuard({ name: 'subagent_review', arguments: {} }, built, makeRouting())
assert.equal(reviewerOk, undefined, 'configured authorized reviewer route passes')

const writerUnconfigured = evaluateRouteGuard({ name: 'subagent', arguments: {} }, built, makeRouting({ writerRoute: () => undefined }))
assert.equal(writerUnconfigured.info.code, ROUTE_GUARD_CODES.writerUnconfigured)
assert.match(writerUnconfigured.reason, /not configured/i)
assert.match(writerUnconfigured.reason, /Settings → Plugins → Orchestrator/)
assert.match(writerUnconfigured.reason, /blocked/i)

const reviewerUnconfigured = evaluateRouteGuard({ name: 'subagent_review', arguments: {} }, built, makeRouting({ reviewerRoute: () => undefined }))
assert.equal(reviewerUnconfigured.info.code, ROUTE_GUARD_CODES.reviewerUnconfigured)
assert.match(reviewerUnconfigured.reason, /reviewer model is not configured/i)

const staleWriter = evaluateRouteGuard(
  { name: 'subagent', arguments: {} },
  { writerRoute: { provider: 'old', model: 'old' }, reviewerRoute },
  makeRouting(),
)
assert.equal(staleWriter.info.code, ROUTE_GUARD_CODES.changed)
assert.match(staleWriter.reason, /Start a new session/i)

const staleFromUnconfigured = evaluateRouteGuard(
  { name: 'subagent', arguments: {} },
  { writerRoute: null, reviewerRoute },
  makeRouting(),
)
assert.equal(staleFromUnconfigured.info.code, ROUTE_GUARD_CODES.changed, 'old unconfigured revision asks for new session after configuration')

const staleReviewer = evaluateRouteGuard(
  { name: 'subagent_review', arguments: {} },
  { writerRoute, reviewerRoute: { provider: 'old', model: 'old' } },
  makeRouting(),
)
assert.equal(staleReviewer.info.code, ROUTE_GUARD_CODES.changed)

const unauthorizedWriter = evaluateRouteGuard(
  { name: 'subagent', arguments: {} },
  built,
  makeRouting({ authorizeRoute: (role, route) => `Configured ${role} model "${route.provider}/${route.model}" is not authorized for subagents.` }),
)
assert.equal(unauthorizedWriter.info.code, ROUTE_GUARD_CODES.notAllowed)
assert.match(unauthorizedWriter.reason, /not authorized/i)

const unauthorizedReviewer = evaluateRouteGuard(
  { name: 'subagent_review', arguments: {} },
  built,
  makeRouting({ authorizeRoute: (role, route) => `Configured ${role} model "${route.provider}/${route.model}" is not authorized for subagents.` }),
)
assert.equal(unauthorizedReviewer.info.code, ROUTE_GUARD_CODES.notAllowed)

// Explicit authorized review overrides bypass only the default-route checks;
// the native subagent tool enforces Host allowlist authorization and preflight.
const explicitPair = evaluateRouteGuard(
  { name: 'subagent_review', arguments: { provider: 'override-provider', model: 'override-model' } },
  { writerRoute: null, reviewerRoute: null },
  makeRouting({ reviewerRoute: () => undefined }),
)
assert.equal(explicitPair, undefined, 'explicit provider/model override proceeds even when default is unconfigured')

const explicitEffort = evaluateRouteGuard(
  { name: 'subagent_review', arguments: { reasoning_effort: 'high' } },
  { writerRoute: null, reviewerRoute: null },
  makeRouting({ reviewerRoute: () => undefined }),
)
assert.equal(explicitEffort, undefined, 'partial explicit fields reach native pairing validation')

const emptyExplicit = evaluateRouteGuard(
  { name: 'subagent_review', arguments: { provider: '', model: '', reasoning_effort: '' } },
  built,
  makeRouting({ reviewerRoute: () => undefined }),
)
assert.equal(emptyExplicit.info.code, ROUTE_GUARD_CODES.reviewerUnconfigured, 'empty route fields count as omitted')

const writerExplicitIgnored = evaluateRouteGuard(
  { name: 'subagent', arguments: { provider: 'ignored', model: 'ignored' } },
  built,
  makeRouting({ writerRoute: () => undefined }),
)
assert.equal(writerExplicitIgnored.info.code, ROUTE_GUARD_CODES.writerUnconfigured, 'writer has no override fields')

// apply() installs a scoped guard and reads the live routing service lazily.
const guardCalls = []
const effects = []
const routing = makeRouting()
const ctx = {
  effect(execute, label) {
    const dispose = execute()
    if (typeof dispose === 'function') effects.push(dispose)
    void label
  },
  tools: {
    guard(fn) {
      guardCalls.push(fn)
      return () => {}
    },
  },
  get(name) {
    return name === 'orchestratorPresetRouting' ? routing : undefined
  },
}
apply(ctx, { writerRoute, reviewerRoute })
assert.equal(guardCalls.length, 1, 'route guard registers one monotonic guard')
assert.equal(guardCalls[0]({ name: 'subagent', arguments: {} }), undefined)
assert.equal(guardCalls[0]({ name: 'subagent_review', arguments: { provider: 'p', model: 'm' } }), undefined)
assert.equal(guardCalls[0]({ name: 'read', arguments: {} }), undefined)

console.log(JSON.stringify({
  passed: true,
  codes: ROUTE_GUARD_CODES,
  checks: [
    'non-delegation unaffected',
    'missing routing fails closed',
    'configured routes pass',
    'unconfigured writer/reviewer deny',
    'stale revisions deny with new-session message',
    'unauthorized configured routes deny',
    'explicit review overrides pass through',
    'writer cannot use override fields',
    'apply registers guard',
  ],
}, null, 2))
