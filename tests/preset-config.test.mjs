#!/usr/bin/env node
/**
 * Keyless unit check for preset declarations, settings shape, and
 * portability constraints.
 *
 * Asserts the writer and reviewer models come from configurable volatile
 * settings instead of hardcoded routes, omission stays fail-closed, the
 * writer invocation schema has no model fields, the reviewer allowlist is
 * unchanged, English preset names/descriptions are exported, and the source
 * contains no personal machine path or private route default.
 */

import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ORCHESTRATOR_DESCRIPTION,
  PERSONA_PREFIX,
  PRESET_ID,
  PRESET_NAMES,
  REVIEWER_DESCRIPTION,
  REVIEWER_PERSONA_PREFIX,
  REVIEWER_PRESET_ID,
  parseModelRoute,
  presetDefinition,
  reviewerPresetDefinition,
  sameModelRoute,
} from '../lib/presets.js'
import { MEMORY_TOOLS, TOOL_ALLOWLIST as ORCHESTRATOR_ALLOWLIST } from '../lib/guard.js'
import { TOOL_ALLOWLIST as REVIEWER_ALLOWLIST } from '../lib/reviewer-guard.js'

const libDir = fileURLToPath(new URL('../lib', import.meta.url))
const packageJson = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))

const row = (definition, id) => definition.plugins.find(entry => entry.id === id)

assert.equal(PRESET_ID, 'orchestrator', 'preset id preserved')
assert.equal(REVIEWER_PRESET_ID, 'orchestrator-reviewer', 'reviewer preset id preserved')
assert.equal(PRESET_NAMES.orchestrator, 'Orchestrator')
assert.equal(PRESET_NAMES.reviewer, 'Orchestrator: review')
assert.deepEqual([...MEMORY_TOOLS], ['memory_remember', 'memory_update', 'memory_search', 'memory_read'])

// No hardcoded private machine path or personal route default in lib/.
const forbidden = ['a6-deepseek-flash', 'deepseek-v4.1-flash-1017', 'gemini-4-neon', 'claude-opus-5-5', 'a6api', '/home/']
for (const file of readdirSync(libDir).filter(name => name.endsWith('.js'))) {
  const text = readFileSync(join(libDir, file), 'utf8')
  for (const needle of forbidden) {
    assert.equal(text.includes(needle), false, `${file} must not hardcode private default/path: ${needle}`)
  }
}
const indexSource = readFileSync(join(libDir, 'index.js'), 'utf8')
assert.equal(indexSource.includes('writerModel'), true, 'host Config exposes writerModel')
assert.equal(indexSource.includes('reviewerModel'), true, 'host Config exposes reviewerModel')
assert.equal(indexSource.includes('.volatile()'), true, 'model settings are live-volatile')
const clientSource = readFileSync(join(libDir, 'client.js'), 'utf8')
for (const marker of ['plugins.bundle.config', 'orchestrator-preset', 'subagent-model-selection-settings', 'Writer model', 'Reviewer model']) {
  assert.equal(clientSource.includes(marker), true, `client card includes ${marker}`)
}

assert.equal(packageJson.version, '0.7.1')
assert.equal(packageJson.exports['./client'], './lib/client.js')
assert.equal(packageJson.dsh.client.platform, 'web')
assert.equal(packageJson.peerDependencies['@deepseek-ai/schemastery'], '3.20.0')

const orchestrator = presetDefinition()
const reviewer = reviewerPresetDefinition()
assert.equal(orchestrator.id, 'orchestrator')
assert.equal(reviewer.id, 'orchestrator-reviewer')
assert.equal(orchestrator.name, 'Orchestrator')
assert.equal(reviewer.name, 'Orchestrator: review')
assert.equal(orchestrator.description, ORCHESTRATOR_DESCRIPTION)
assert.equal(reviewer.description, REVIEWER_DESCRIPTION)
assert.equal(/[\u0400-\u04FF]/.test(orchestrator.description), false, 'orchestrator description is English')
assert.equal(/[\u0400-\u04FF]/.test(reviewer.description), false, 'reviewer description is English')

// Unconfigured default: no ambient model is baked into either tool; the
// routing guard is configured with absent routes and therefore fails closed.
const defaultWriter = row(orchestrator, 'tool-subagent').config
const defaultReview = row(orchestrator, 'tool-subagent-review').config
assert.equal(defaultWriter.toolName, 'subagent')
assert.equal(defaultWriter.agentPreset, 'standard')
assert.equal(Object.hasOwn(defaultWriter, 'agentOptions'), false, 'unconfigured writer has no inherited default route')
assert.notEqual(defaultWriter.modelSelection, true, 'writer keeps no model-selection fields')
assert.notEqual(defaultWriter.modelDiscovery, true, 'writer keeps no model discovery')
assert.equal(defaultWriter.allowedAgentPresets, undefined, 'writer preset is not model-selectable')
assert.equal(defaultReview.toolName, 'subagent_review')
assert.equal(defaultReview.agentPreset, REVIEWER_PRESET_ID)
assert.equal(defaultReview.modelSelection, true, 'review exposes explicit route fields')
assert.equal(defaultReview.modelDiscovery, true, 'review exposes allowlist discovery')
assert.equal(Object.hasOwn(defaultReview, 'agentOptions'), false, 'unconfigured reviewer has no inherited default route')
assert.equal(defaultReview.allowedAgentPresets, undefined, 'review preset is not model-selectable')
assert.deepEqual(row(orchestrator, 'orchestrator-routing-guard').config, { writerRoute: null, reviewerRoute: null })

// The coordinator can manage goals; the reviewer remains read-only.
assert.deepEqual(row(orchestrator, 'command-goal'), { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' })
assert.equal(row(orchestrator, 'tool-goal').name, '@deepseek-ai/dsh-tool-goal')
assert.equal(row(reviewer, 'command-goal'), undefined, 'reviewer has no command-goal row')
assert.equal(reviewer.plugins.some(entry => entry.name === '@deepseek-ai/dsh-command-goal'), false, 'no goal command plugin in reviewer')
assert.equal(reviewer.plugins.some(entry => entry.name === '@deepseek-ai/dsh-tool-goal'), false, 'no goal tool plugin in reviewer')

// Configured presets bake the exact chosen routes; both settings are independent.
const writerRoute = { provider: 'example-writer', model: 'model-w' }
const reviewerRoute = { provider: 'example-reviewer', model: 'model-r' }
const configured = presetDefinition({ writerRoute, reviewerRoute })
assert.deepEqual(row(configured, 'tool-subagent').config.agentOptions, writerRoute)
assert.deepEqual(row(configured, 'tool-subagent-review').config.agentOptions, reviewerRoute)
assert.deepEqual(row(configured, 'orchestrator-routing-guard').config, { writerRoute, reviewerRoute })
assert.deepEqual(parseModelRoute({ provider: ' p ', model: ' m ' }), { provider: 'p', model: 'm' })
assert.equal(parseModelRoute({ provider: 'p' }), undefined)
assert.equal(parseModelRoute(null), undefined)
assert.equal(sameModelRoute(writerRoute, { ...writerRoute }), true)
assert.equal(sameModelRoute(writerRoute, reviewerRoute), false)
assert.equal(sameModelRoute(undefined, null), true)
assert.equal(sameModelRoute(writerRoute, undefined), false)

// The writer schema remains fixed: no model-selection configuration is
// enabled on it, and the review tool remains the only route-field tool.
assert.equal(row(orchestrator, 'tool-ask-user').name, '@deepseek-ai/dsh-tool-ask-user')
assert.equal(row(orchestrator, 'tool-subagent-control').config.interrupt, true)
assert.equal(row(orchestrator, 'planning').config.some(entry => entry.name === '@deepseek-ai/dsh-plan-mode'), true)
assert.equal(orchestrator.plugins.some(entry => entry.name === '@deepseek-ai/dsh-tool-bash' || entry.name === '@deepseek-ai/dsh-tool-pwsh'), false, 'no shell row in orchestrator')
assert.equal(orchestrator.plugins.some(entry => entry.id === 'orchestrator-guard'), true, 'orchestrator allowlist guard row present')
assert.equal(orchestrator.plugins.some(entry => entry.id === 'orchestrator-routing-guard'), true, 'orchestrator route guard row present')

for (const toolName of ['read', 'read_image', 'grep', 'glob', ...MEMORY_TOOLS, 'subagent', 'subagent_review', 'send_message', 'list_agents', 'wait_agent', 'list_subagent_models', 'todo_write', 'workflow']) {
  assert.equal(ORCHESTRATOR_ALLOWLIST.includes(toolName), true, `orchestrator allowlist includes ${toolName}`)
}
for (const toolName of [
  'ask_user_question', 'exit_plan_mode', 'interrupt_agent', 'job_list', 'job_output', 'job_kill',
  'skill', 'present', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'web_search', 'web_fetch', 'create_goal', 'get_goal', 'update_goal',
]) {
  assert.equal(ORCHESTRATOR_ALLOWLIST.includes(toolName), true, `orchestrator allowlist includes ${toolName}`)
  assert.equal(REVIEWER_ALLOWLIST.includes(toolName), false, `reviewer allowlist excludes ${toolName}`)
}
for (const toolName of ['memory_project', 'memory_home', 'memory_find_similar', 'memory_dream']) {
  assert.equal(ORCHESTRATOR_ALLOWLIST.includes(toolName), false, `orchestrator allowlist excludes ${toolName}`)
}
assert.deepEqual([...REVIEWER_ALLOWLIST], ['read', 'read_image', 'grep', 'glob'])
for (const toolName of MEMORY_TOOLS) {
  assert.equal(REVIEWER_ALLOWLIST.includes(toolName), false, `reviewer allowlist excludes ${toolName}`)
}

assert.equal(row(reviewer, 'tool-subagent'), undefined, 'reviewer cannot delegate')
assert.equal(row(reviewer, 'tool-subagent-review'), undefined, 'reviewer cannot spawn reviewers')
assert.equal(reviewer.plugins.some(entry => entry.name === '@deepseek-ai/dsh-tool-ask-user'), false, 'reviewer has no question tool')
assert.equal(reviewer.plugins.some(entry => entry.name === '@deepseek-ai/dsh-tool-bash' || entry.name === '@deepseek-ai/dsh-tool-pwsh'), false, 'reviewer has no shell row')
assert.equal(reviewer.plugins.some(entry => entry.name === '@deepseek-ai/dsh-tool-fs' && entry.config.write === true), false, 'reviewer fs is read-only')
assert.equal(reviewer.plugins.some(entry => entry.id === 'orchestrator-reviewer-guard'), true, 'reviewer guard row present')

const reviewerFs = row(reviewer, 'tool-fs').config
assert.equal(reviewerFs.read, true)
assert.equal(reviewerFs.readImage, true)
assert.equal(reviewerFs.write, false)
assert.equal(reviewerFs.edit, false)
assert.equal(reviewerFs.applyPatch, false)

const orchestratorFs = row(orchestrator, 'tool-fs').config
assert.equal(orchestratorFs.read, true)
assert.equal(orchestratorFs.readImage, true)
assert.equal(orchestratorFs.write, false)
assert.equal(orchestratorFs.edit, false)
assert.equal(orchestratorFs.applyPatch, false)

for (const phrase of ['Delegate code changes to subagent with a self-contained task', 'Do not call subagent_review unless', 'Do not ask routine questions', 'use the configured reviewer model', 'pass explicit provider and model only for such an override', 'never switch models silently']) {
  assert.equal(PERSONA_PREFIX.includes(phrase), true, `orchestrator persona includes: ${phrase}`)
}
for (const disallowed of ['gemini-4-neon/gemini-4-neon', 'anthropic/claude-opus-5-5', 'a6-deepseek-flash/deepseek-v4.1-flash-1017']) {
  assert.equal(PERSONA_PREFIX.includes(disallowed), false, `orchestrator persona does not hardcode ${disallowed}`)
}
assert.equal(REVIEWER_PERSONA_PREFIX.includes('never edit files, run commands, or delegate'), true, 'reviewer persona states read-only limit')
assert.equal(REVIEWER_PERSONA_PREFIX.includes('Do not ask questions'), true, 'reviewer persona avoids questions')

console.log(JSON.stringify({
  passed: true,
  version: packageJson.version,
  configuredWriterConfig: row(configured, 'tool-subagent').config,
  configuredReviewConfig: row(configured, 'tool-subagent-review').config,
  orchestratorName: orchestrator.name,
  reviewerName: reviewer.name,
  orchestratorDescription: orchestrator.description,
  reviewerDescription: reviewer.description,
  orchestratorAllowlist: ORCHESTRATOR_ALLOWLIST,
  memoryTools: MEMORY_TOOLS,
  reviewerAllowlist: REVIEWER_ALLOWLIST,
  personaWords: PERSONA_PREFIX.split(/\s+/).length,
  reviewerPersonaWords: REVIEWER_PERSONA_PREFIX.split(/\s+/).length,
}, null, 2))
