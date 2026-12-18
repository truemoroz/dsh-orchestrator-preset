#!/usr/bin/env node
/**
 * Keyless unit check for guard.js lifecycle ownership and optional-tool
 * visibility updates.
 *
 * Verifies that per-Agent restrictions are installed through `agent.ctx`
 * (never the guard plugin's own context), only include currently registered
 * allow names, update when optional global tools arrive/leave without lifting
 * the restriction, are lifted on preset switch or plugin unload, and that a
 * disposed Agent simply drops its bookkeeping because its scope owns the
 * restriction effect.
 */

import assert from 'node:assert/strict'
import { apply, MEMORY_TOOLS, PRESET_ID, TOOL_ALLOWLIST } from '../lib/guard.js'

const BASE_ALLOWLIST = TOOL_ALLOWLIST.filter(name => !MEMORY_TOOLS.includes(name))
const listeners = new Map()
const effects = []
const guardCalls = []
const warnings = []
const globalTools = new Set()
const agents = []

const ctx = {
  logger: { warn: message => warnings.push(String(message)) },
  effect(execute, label) {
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
      throw new Error('guard must not call ctx.tools.restrict on its own scope')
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

function emit(name, payload) {
  for (const listener of listeners.get(name) ?? []) listener(payload)
}

function makeAgent(id) {
  const state = {
    id,
    composed: PRESET_ID,
    restrictions: [],
    lifted: 0,
  }
  state.ctx = {
    composed: PRESET_ID,
    tools: {
      restrict(filter) {
        const known = new Set([...BASE_ALLOWLIST, ...globalTools])
        const unknown = filter.allow.filter(name => !known.has(name))
        assert.deepEqual(unknown, [], 'restrict allow names must be currently known')
        assert.equal(filter.deny, undefined, 'allow-only restriction')
        state.restrictions.push({ filter, allow: [...filter.allow], active: true })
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

const agent = makeAgent('agent-a')
agents.push(agent)

apply(ctx)

assert.equal(guardCalls.length, 1, 'one monotonic guard registered')
assert.equal(guardCalls[0]({ name: 'read' }), undefined, 'allowlisted tool passes')
assert.equal(guardCalls[0]({ name: 'subagent_review' }), undefined, 'review delegation tool passes')
assert.equal(guardCalls[0]({ name: 'list_subagent_models' }), undefined, 'model discovery tool passes')
for (const toolName of MEMORY_TOOLS) {
  assert.equal(guardCalls[0]({ name: toolName }), undefined, `static guard allows optional ${toolName}`)
}
assert.equal(guardCalls[0]({ name: 'memory_project' }).info.code, 'ORCHESTRATOR_TOOL_DENIED', 'other memory tools denied')
assert.equal(guardCalls[0]({ name: 'write' }).info.code, 'ORCHESTRATOR_TOOL_DENIED', 'non-allowlisted tool denied')
assert.equal(guardCalls[0]({ name: 'ask_user_question' }).info.code, 'ORCHESTRATOR_TOOL_DENIED', 'removed question tool denied')

assert.equal(agent.restrictions.length, 1, 'restriction installed on agent.ctx without optional tools')
assert.deepEqual(agent.restrictions[0].allow, BASE_ALLOWLIST, 'absent optional tools are excluded from allow')

// Late optional arrival: replace the restriction, never lift it to no filter.
for (const toolName of MEMORY_TOOLS) globalTools.add(toolName)
emit('tools/change', {})
assert.equal(agent.restrictions.length, 2, 'restriction replaced when optional tools arrive')
assert.equal(agent.restrictions[0].active, false, 'previous restriction disposer ran')
assert.equal(agent.restrictions[0].lifted, undefined)
assert.equal(agent.lifted, 1, 'old restriction lifted once during replacement')
assert.equal(agent.restrictions[1].active, true, 'new restriction active after optional arrival')
assert.deepEqual(agent.restrictions[1].allow, TOOL_ALLOWLIST, 'arrived optional tools enter allow filter')

// Late removal: optional names leave the allow filter again.
for (const toolName of MEMORY_TOOLS) globalTools.delete(toolName)
emit('tools/change', {})
assert.equal(agent.restrictions.length, 3, 'restriction replaced when optional tools leave')
assert.equal(agent.restrictions[1].active, false, 'restriction with removed tools lifted')
assert.equal(agent.restrictions[2].active, true, 'replacement restriction active after removal')
assert.deepEqual(agent.restrictions[2].allow, BASE_ALLOWLIST, 'removed optional tools leave allow filter')
assert.equal(agent.lifted, 2, 'replacement lifted exactly once')

// Re-add: visibility follows again.
for (const toolName of MEMORY_TOOLS) globalTools.add(toolName)
emit('tools/change', {})
assert.equal(agent.restrictions.length, 4, 'restriction replaced when optional tools return')
assert.deepEqual(agent.restrictions[3].allow, TOOL_ALLOWLIST, 'returned optional tools enter allow filter')
assert.equal(agent.lifted, 3, 'replacement lifted exactly once')

agent.ctx.composed = 'standard'
emit('tools/change', {})
assert.equal(agent.lifted, 4, 'switching away lifts restriction')
assert.equal(agent.restrictions[3].active, false, 'restriction disposer ran')

agent.ctx.composed = PRESET_ID
emit('tools/change', {})
assert.equal(agent.restrictions.length, 5, 'switching back reattaches once')
assert.equal(agent.restrictions[4].active, true, 'reattached restriction active')
assert.deepEqual(agent.restrictions[4].allow, TOOL_ALLOWLIST, 'reattached restriction keeps live optional tools')

const disposedAgent = makeAgent('agent-b')
agents.push(disposedAgent)
emit('agent/created', { agent: disposedAgent })
assert.equal(disposedAgent.restrictions.length, 1, 'restriction installed for newly created second agent')
assert.equal(disposedAgent.restrictions[0].active, true, 'second agent restriction active')
emit('agent/disposed', { agent: disposedAgent })
assert.equal(disposedAgent.restrictions[0].active, true, 'agent/disposed keeps scope-owned effect')
assert.equal(disposedAgent.lifted, 0, 'agent/disposed does not call disposer on dead scope')

// Plugin unload/HMR: every surviving restriction owned by live agents is
// lifted, and a later tools/change cannot reattach it.
for (const dispose of effects.splice(0).reverse()) dispose()
assert.equal(agent.lifted, 5, 'plugin disposal lifts surviving restriction')
assert.equal(agent.restrictions[4].active, false, 'latest restriction disposed')
assert.equal(disposedAgent.lifted, 0, 'disposed agent restriction was not touched')
emit('tools/change', {})
assert.equal(agent.restrictions.length, 5, 'disposed guard does not reattach restriction')
assert.deepEqual(warnings, [], 'lifecycle produced no warnings')

console.log(JSON.stringify({
  passed: true,
  allowlist: TOOL_ALLOWLIST,
  baseAllowlist: BASE_ALLOWLIST,
  memoryTools: MEMORY_TOOLS,
  agentRestrictions: agent.restrictions.length,
  agentLifted: agent.lifted,
  disposedAgentLifted: disposedAgent.lifted,
}, null, 2))
