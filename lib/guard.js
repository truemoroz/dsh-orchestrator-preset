/**
 * Tool-allowlist plugin mounted inside the `orchestrator` preset scope.
 *
 * The parent keeps read/search and delegation only: `subagent` is the fixed
 * Flash writer tool and `subagent_review` is the read-only review tool. Both
 * execution and model-visible schema are restricted by the shared allowlist
 * guard, including against globally registered tools.
 *
 * The delegated children run in their own presets (`standard` and
 * `orchestrator-reviewer`), so the orchestrator allowlist does not apply to
 * them.
 */

import { applyAllowlistGuard } from './allowlist-guard.js'

export const name = 'orchestrator-guard'

export const inject = ['tools', 'agents', 'agentPresets']

/** Preset id whose agents this plugin guards. */
export const PRESET_ID = 'orchestrator'

/** Exact global meow-memory tools allowed when the optional plugin is present. */
export const MEMORY_TOOLS = Object.freeze([
  'memory_remember',
  'memory_update',
  'memory_search',
  'memory_read',
])

/** Exact task-board tools supplied by the optional Agent Teams plugin. */
export const TEAM_TOOLS = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
])

/**
 * Exact model-facing tools available to an orchestrator parent. Names here
 * come from orchestrator preset rows or, for `MEMORY_TOOLS` and `TEAM_TOOLS`,
 * from optional globally registered plugins.
 */
export const TOOL_ALLOWLIST = Object.freeze([
  'read',
  'read_image',
  'grep',
  'glob',
  'memory_remember',
  'memory_update',
  'memory_search',
  'memory_read',
  'subagent',
  'subagent_review',
  'send_message',
  'list_agents',
  'wait_agent',
  'list_subagent_models',
  'todo_write',
  ...TEAM_TOOLS,
])

function denial(toolName) {
  return {
    reason: `Tool "${toolName}" is not in the Orchestrator tool allowlist. The orchestrator only reads, searches, and delegates to its writer or reviewer subagent tools.`,
    info: {
      name: 'OrchestratorToolDenied',
      code: 'ORCHESTRATOR_TOOL_DENIED',
    },
  }
}

export function apply(ctx) {
  applyAllowlistGuard(ctx, {
    presetId: PRESET_ID,
    allowlist: TOOL_ALLOWLIST,
    optionalTools: [...MEMORY_TOOLS, ...TEAM_TOOLS],
    denial,
    label: 'orchestrator-guard',
  })
}
