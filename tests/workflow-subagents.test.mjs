import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startWorkflowChild, WORKFLOW_DENIAL_CODES } from '../lib/workflow-subagents.js'
import { ROUTE_GUARD_CODES } from '../lib/route-guard.js'

const writer = { provider: 'writer-provider', model: 'writer-model' }

function fixture(liveRoute = writer, authorizationError) {
  const calls = []
  return {
    calls,
    ctx: {
      orchestratorWorkflowHostSubagents: {
        async startActivation(spec) {
          calls.push(spec)
          return spec
        },
      },
      get: () => ({ writerRoute: () => liveRoute, authorizeRoute: () => authorizationError }),
    },
  }
}

test('workflow starts Standard children on the configured Writer route', async () => {
  const { ctx, calls } = fixture()
  const spec = { provider: 'spawn', parent: {}, prompt: [], delivery: 'caller' }
  await startWorkflowChild(ctx, { writerRoute: writer }, spec)
  assert.deepEqual(calls, [{ ...spec, agentPreset: 'standard', agentOptions: writer }])
})

test('workflow does not dispatch a child on a mismatched, stale or unauthorized route', async () => {
  for (const [scope, options, code] of [
    [fixture(), { agentOptions: { model: 'other' } }, WORKFLOW_DENIAL_CODES.route],
    [fixture(), { provider: 'fork' }, WORKFLOW_DENIAL_CODES.provider],
    [fixture(), { agentPreset: 'orchestrator-reviewer' }, WORKFLOW_DENIAL_CODES.preset],
    [fixture({ ...writer, model: 'new' }), {}, ROUTE_GUARD_CODES.changed],
    [fixture(writer, 'Route no longer authorized'), {}, ROUTE_GUARD_CODES.notAllowed],
  ]) {
    await assert.rejects(startWorkflowChild(scope.ctx, { writerRoute: writer }, { provider: 'spawn', ...options }), { code })
    assert.deepEqual(scope.calls, [])
  }
})
