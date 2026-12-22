#!/usr/bin/env node
/**
 * Keyless unit check for the read-only reviewer guard and cross-preset guard
 * lifecycle isolation, including optional global tools.
 *
 * Verifies the reviewer allowlist and denial code, per-Agent restriction
 * ownership on `agent.ctx`, lifting on preset switch, that optional memory
 * tools never enter reviewer visibility, and that unloading one preset's guard
 * neither lifts nor reattaches the other preset's restrictions.
 */

import assert from 'node:assert/strict'
import { apply as applyOrchestrator, MEMORY_TOOLS, TEAM_TOOLS, TOOL_ALLOWLIST as ORCHESTRATOR_ALLOWLIST, PRESET_ID as ORCHESTRATOR_PRESET } from '../lib/guard.js'
import { apply as applyReviewer, TOOL_ALLOWLIST as REVIEWER_ALLOWLIST, PRESET_ID as REVIEWER_PRESET } from '../lib/reviewer-guard.js'

assert.deepEqual([...REVIEWER_ALLOWLIST], ['read', 'read_image', 'grep', 'glob'], 'reviewer allowlist is read-only')

// Both optional providers are absent from this runtime, so the base filter and
// the memory-arrival filter each exclude the names that are not registered yet.
const ORCHESTRATOR_BASE = ORCHESTRATOR_ALLOWLIST.filter(name => !MEMORY_TOOLS.includes(name) && !TEAM_TOOLS.includes(name) && name !== 'image_gen')
const ORCHESTRATOR_WITH_MEMORY = ORCHESTRATOR_ALLOWLIST.filter(name => !TEAM_TOOLS.includes(name) && name !== 'image_gen')
const BASE_NAMES = new Set([...ORCHESTRATOR_BASE, ...REVIEWER_ALLOWLIST])
const globalTools = new Set()
const listeners = new Map()
const agents = []

function emit(name, payload) {
  for (const listener of listeners.get(name) ?? []) listener(payload)
}

function makeAgent(id, composed) {
  const state = {
    id,
    restrictions: [],
    lifted: 0,
  }
  state.ctx = {
    composed,
    tools: {
      restrict(filter) {
        const known = new Set([...BASE_NAMES, ...globalTools])
        const unknown = filter.allow.filter(name => !known.has(name))
        assert.deepEqual(unknown, [], 'restrict allow names must be currently known')
        state.restrictions.push({
          filter,
          allow: [...filter.allow],
          active: true,
          kind: filter.allow.includes('subagent_review') ? 'orchestrator' : 'reviewer',
        })
        const entry = state.restrictions.at(-1)
        return () => {
          if (!entry.active) return
          entry.active = false
          state.lifted += 1
        }
      },
    },
  }
  return state
}

function makeGuardContext(guardCalls, effects, warnings) {
  return {
    logger: { warn: message => warnings.push(String(message)) },
    effect(execute) {
      const dispose = execute()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    tools: {
      guard(fn) {
        guardCalls.push(fn)
        return () => {}
      },
      restrict() {
        throw new Error('guards must not call ctx.tools.restrict on their own scope')
      },
      getAll(scope) {
        assert.equal(scope, undefined, 'guard reads optional availability from the unscoped tool view')
        return [...globalTools].map(name => ({ name }))
      },
    },
    agents: {
      list: () => agents,
    },
    agentPresets: {
      composedPreset: agentCtx => agentCtx.composed,
    },
    on(name, listener) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {}
    },
  }
}

const orchestratorGuardCalls = []
const reviewerGuardCalls = []
const orchestratorEffects = []
const reviewerEffects = []
const warnings = []

const orchestratorCtx = makeGuardContext(orchestratorGuardCalls, orchestratorEffects, warnings)
const reviewerCtx = makeGuardContext(reviewerGuardCalls, reviewerEffects, warnings)

const agent = makeAgent('agent-a', REVIEWER_PRESET)
const disposedAgent = makeAgent('agent-b', REVIEWER_PRESET)
agents.push(agent, disposedAgent)

applyOrchestrator(orchestratorCtx)
applyReviewer(reviewerCtx)

assert.equal(orchestratorGuardCalls.length, 1, 'orchestrator guard registered')
assert.equal(reviewerGuardCalls.length, 1, 'reviewer guard registered')

const orchestratorDeny = orchestratorGuardCalls[0]({ name: 'write' })
assert.equal(orchestratorDeny.info.code, 'ORCHESTRATOR_TOOL_DENIED', 'orchestrator guard owns its denial')
const reviewerDeny = reviewerGuardCalls[0]({ name: 'write' })
assert.equal(reviewerDeny.info.code, 'REVIEWER_TOOL_DENIED', 'reviewer guard denies write')
assert.equal(reviewerDeny.info.name, 'ReviewerToolDenied', 'reviewer denial names its guard')
for (const toolName of ['edit', 'apply_patch', 'bash', 'pwsh', 'run_code', 'image_gen', 'subagent', 'subagent_review', 'workflow', 'escape_write', 'skill', 'plugin_manager', ...MEMORY_TOOLS, 'memory_project', 'memory_home', 'memory_find_similar', 'memory_dream']) {
  assert.equal(reviewerGuardCalls[0]({ name: toolName })?.info.code, 'REVIEWER_TOOL_DENIED', `reviewer guard denies ${toolName}`)
}
for (const toolName of [...REVIEWER_ALLOWLIST]) {
  assert.equal(reviewerGuardCalls[0]({ name: toolName }), undefined, `reviewer guard allows ${toolName}`)
}
assert.equal(orchestratorGuardCalls[0]({ name: 'subagent_review' }), undefined, 'orchestrator guard allows review tool')
for (const toolName of MEMORY_TOOLS) {
  assert.equal(orchestratorGuardCalls[0]({ name: toolName }), undefined, `orchestrator guard statically allows ${toolName}`)
}
assert.equal(orchestratorGuardCalls[0]({ name: 'memory_project' }).info.code, 'ORCHESTRATOR_TOOL_DENIED', 'orchestrator guard denies other memory tools')

assert.equal(agent.restrictions.length, 1, 'reviewer restriction installed on agent.ctx')
assert.equal(agent.restrictions[0].kind, 'reviewer', 'only reviewer restriction attached under reviewer preset')
assert.deepEqual(agent.restrictions[0].allow, REVIEWER_ALLOWLIST, 'reviewer restriction keeps exact read-only allowlist')
assert.equal(disposedAgent.restrictions.length, 1, 'reviewer restriction installed for second agent')

// Switch the first Agent to orchestrator while the reviewer restriction is
// still active: the orchestrator restriction must still get the full base
// allowlist, never an intersection with the leaving preset's restriction.
agent.ctx.composed = ORCHESTRATOR_PRESET
emit('tools/change', {})
assert.equal(agent.restrictions.length, 2, 'orchestrator restriction added on preset switch')
assert.equal(agent.restrictions[0].active, false, 'reviewer restriction lifted on switch')
assert.equal(agent.restrictions[1].kind, 'orchestrator', 'orchestrator restriction attached')
assert.equal(agent.restrictions[1].active, true, 'orchestrator restriction active')
assert.deepEqual(agent.restrictions[1].allow, ORCHESTRATOR_BASE, 'orchestrator switch keeps full base allowlist before memory arrival')
assert.equal(agent.lifted, 1, 'reviewer restriction lifted once')

// Late optional memory tools enter the orchestrator filter but never the
// reviewer filter.
for (const toolName of MEMORY_TOOLS) globalTools.add(toolName)
emit('tools/change', {})
assert.equal(agent.restrictions.length, 3, 'orchestrator restriction replaced when optional tools arrive')
assert.equal(agent.restrictions[1].active, false, 'previous orchestrator restriction lifted')
assert.equal(agent.restrictions[2].active, true, 'new orchestrator restriction active')
assert.deepEqual(agent.restrictions[2].allow, ORCHESTRATOR_WITH_MEMORY, 'arrived memory tools enter orchestrator allow while absent team tools stay out')
assert.equal(disposedAgent.restrictions.length, 1, 'reviewer restriction not replaced by optional arrival')
assert.deepEqual(disposedAgent.restrictions[0].allow, REVIEWER_ALLOWLIST, 'reviewer allow stays exact read-only')

// A disposed Agent's scope owns its restriction effect; only bookkeeping is
// dropped, so the guard must not call the disposer on a dead scope.
emit('agent/disposed', { agent: disposedAgent })
assert.equal(disposedAgent.restrictions[0].active, true, 'agent/disposed keeps scope-owned restriction')
assert.equal(disposedAgent.lifted, 0, 'agent/disposed does not call disposer on dead scope')

// Unload only the reviewer guard while the orchestrator restriction is live:
// it must not touch the orchestrator restriction, and later tools/change
// events must not reattach reviewer restrictions.
for (const dispose of reviewerEffects.splice(0).reverse()) dispose()
assert.equal(agent.restrictions[2].active, true, 'reviewer unload does not lift orchestrator restriction')
assert.equal(agent.restrictions.length, 3, 'reviewer unload does not reattach restrictions')
emit('tools/change', {})
assert.equal(agent.restrictions.length, 3, 'disposed reviewer guard does not reattach restriction')
assert.equal(agent.restrictions[2].active, true, 'orchestrator restriction remains active after reviewer unload')

// Switch to standard and verify the still-live orchestrator guard lifts its
// restriction without resurrecting the unloaded reviewer guard.
agent.ctx.composed = 'standard'
emit('tools/change', {})
assert.equal(agent.restrictions[2].active, false, 'orchestrator guard lifts its restriction on switch away')
assert.equal(agent.restrictions.length, 3, 'reviewer guard remains unloaded while switching away')

// Unload the orchestrator guard: its remaining bookkeeping releases cleanly.
for (const dispose of orchestratorEffects.splice(0).reverse()) dispose()
emit('tools/change', {})
assert.equal(agent.restrictions.length, 3, 'disposed guards do not attach further restrictions')
assert.deepEqual(warnings, [], 'lifecycle produced no warnings')

console.log(JSON.stringify({
  passed: true,
  reviewerAllowlist: REVIEWER_ALLOWLIST,
  orchestratorAllowlist: ORCHESTRATOR_ALLOWLIST,
  orchestratorBaseAllowlist: ORCHESTRATOR_BASE,
  reviewerDenial: reviewerDeny.info,
  reviewerRestrictionLifted: agent.restrictions[0].active === false,
  orchestratorRestrictionLifted: agent.restrictions[2].active === false,
  disposedAgentLifted: disposedAgent.lifted,
  warnings,
}, null, 2))
