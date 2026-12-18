/**
 * Tool-allowlist plugin mounted inside the `orchestrator-reviewer` preset
 * scope. The reviewer child is read-only: it can inspect the workspace with
 * read/search tools only, and cannot reach shell, edit, delegation, or
 * globally registered arbitrary tools at either schema or execution time.
 */

import { applyAllowlistGuard } from './allowlist-guard.js'

export const name = 'orchestrator-reviewer-guard'

export const inject = ['tools', 'agents', 'agentPresets']

/** Preset id whose agents this plugin guards. */
export const PRESET_ID = 'orchestrator-reviewer'

/** Exact model-facing tools available to a review child. */
export const TOOL_ALLOWLIST = Object.freeze([
  'read',
  'read_image',
  'grep',
  'glob',
])

function denial(toolName) {
  return {
    reason: `Tool "${toolName}" is not in the read-only reviewer tool allowlist. The reviewer only reads and searches the workspace; it cannot edit files, run commands, or delegate.`,
    info: {
      name: 'ReviewerToolDenied',
      code: 'REVIEWER_TOOL_DENIED',
    },
  }
}

export function apply(ctx) {
  applyAllowlistGuard(ctx, {
    presetId: PRESET_ID,
    allowlist: TOOL_ALLOWLIST,
    denial,
    label: 'orchestrator-reviewer-guard',
  })
}
