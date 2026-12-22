#!/usr/bin/env node
/**
 * Isolated keyless loader smoke for the Orchestrator presets.
 *
 * Creates a throwaway DSH_HOME under this artifact's tmp directory, composes
 * the shipped Web profile with the local bundle installed as a bundle layer,
 * configures an isolated Host model-selection allowlist matching the active
 * Web patch (Flash, Gemini 4 Neon, Opus), disables the Web server/startup rows
 * so no port binds, and runs a fixture host row that exercises the read-only
 * reviewer, model route selection, and the fixed-Flash writer regression while
 * local mock adapters serve the configured routes (no external model
 * request). Evidence is written under evidence/.
 */

import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const artifactRoot = fileURLToPath(new URL('..', import.meta.url))
const copyPackage = (target) => {
  mkdirSync(target, { recursive: true })
  cpSync(join(artifactRoot, 'lib'), join(target, 'lib'), { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml', 'README.md']) cpSync(join(artifactRoot, file), join(target, file))
}
const { ORCHESTRATOR_DESCRIPTION, REVIEWER_DESCRIPTION } = await import(
  pathToFileURL(join(artifactRoot, 'lib', 'presets.js')).href
)
const runtimeRoot = process.env.DSH_RUNTIME_ROOT
if (!runtimeRoot) throw new Error('Set DSH_RUNTIME_ROOT to the DSH installation directory.')
const dshBin = join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
if (!existsSync(dshBin)) throw new Error(`dsh bin not found: ${dshBin}`)

const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
const tmpRoot = join(artifactRoot, 'tmp', `smoke-${stamp}-${process.pid}`)
const dshHome = join(tmpRoot, 'dsh-home')
const profileDir = join(dshHome, 'profiles', 'web')
const workspace = join(tmpRoot, 'workspace')
const resultPath = join(tmpRoot, 'result.json')
const markerPath = join(tmpRoot, 'bypass-write-marker.txt')
const targetPath = join(workspace, 'child-written.txt')
const mockContent = 'written by the delegated standard child\n'
const overlayPath = join(tmpRoot, 'smoke-overlay.yml')
const fixtureDir = join(tmpRoot, 'fixture')
const evidenceDir = join(artifactRoot, 'evidence')
mkdirSync(profileDir, { recursive: true })
mkdirSync(workspace, { recursive: true })
mkdirSync(evidenceDir, { recursive: true })
mkdirSync(fixtureDir, { recursive: true })
cpSync(join(artifactRoot, 'tests', 'fixture.mjs'), join(fixtureDir, 'fixture.mjs'))
cpSync(join(artifactRoot, 'tests', 'mock-llm.mjs'), join(fixtureDir, 'mock-llm.mjs'))
writeFileSync(join(fixtureDir, 'package.json'), JSON.stringify({ name: 'orchestrator-smoke-fixture', private: true, type: 'module' }, null, 2) + '\n')

const profileManifest = {
  name: 'dsh-profile-web',
  private: true,
  dependencies: {
    'dsh-orchestrator-preset': `file:${artifactRoot}`,
  },
  dsh: {
    profile: {
      bundles: [
        '@deepseek-ai/dsh-base',
        '@deepseek-ai/dsh-web-app',
        'dsh-orchestrator-preset',
      ],
    },
  },
}
writeFileSync(join(profileDir, 'package.json'), JSON.stringify(profileManifest, null, 2) + '\n')
writeFileSync(join(profileDir, 'cordis.patch.yml'), '# user layer intentionally empty for the isolated smoke\n[]\n')
mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
copyPackage(join(profileDir, 'node_modules', 'dsh-orchestrator-preset'))
mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai'), { recursive: true })
symlinkSync(
  join(runtimeRoot, 'node_modules', '@deepseek-ai', 'schemastery'),
  join(profileDir, 'node_modules', '@deepseek-ai', 'schemastery'),
  'dir',
)

const overlay = `# Isolated smoke overlay: mount the fixture, configure the Host
# model-selection allowlist, and disable Web transport rows.
- id: web-startup
  disabled: true
- id: webserver
  disabled: true
- id: web-runtime
  disabled: true
- id: connection
  disabled: true
- id: subagent-model-selection-settings
  config:
    enabled: true
    allowedModels:
      - provider: a6-deepseek-flash
        model: deepseek-v4.1-flash-1017
      - provider: gemini-4-neon
        model: gemini-4-neon
      - provider: anthropic
        model: claude-opus-5-5
      - provider: missing-provider
        model: missing-model
- id: sandbox-policy
  config:
    mode: workspace-write
    workspaceRoot: ${JSON.stringify(workspace)}
- id: approval
  config:
    policy: never
- id: permission
  config:
    defaultPreset: workspace-write
    presets:
      workspace-write: { sandbox: workspace-write, approval: never }
      read-only: { sandbox: read-only, approval: ask }
      danger-full-access: { sandbox: danger-full-access, approval: never }
- insert:
    - id: orchestrator-smoke-fixture
      name: ${JSON.stringify(pathToFileURL(join(fixtureDir, 'fixture.mjs')).href)}
      config:
        resultPath: ${JSON.stringify(resultPath)}
        workspace: ${JSON.stringify(workspace)}
        markerPath: ${JSON.stringify(markerPath)}
        targetPath: ${JSON.stringify(targetPath)}
        mockContent: ${JSON.stringify(mockContent)}
        runtimeRoot: ${JSON.stringify(runtimeRoot)}
`
writeFileSync(overlayPath, overlay)

const child = spawn(
  process.execPath,
  [dshBin, '--profile', 'web', '--patch', overlayPath],
  {
    cwd: workspace,
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
let stdout = ''
let stderr = ''
child.stdout.on('data', chunk => { stdout += String(chunk) })
child.stderr.on('data', chunk => { stderr += String(chunk) })
const timeoutMs = 90000
const timer = setTimeout(() => {
  child.kill('SIGKILL')
  stderr += `\n[smoke] killed after ${timeoutMs}ms\n`
}, timeoutMs)
const exit = await new Promise(resolve => {
  child.on('close', (code, signal) => resolve({ code, signal }))
})
clearTimeout(timer)

const logPath = join(evidenceDir, 'loader-smoke.log')
writeFileSync(logPath, `${stdout}\n--- stderr ---\n${stderr}\n`)

let result = null
if (existsSync(resultPath)) {
  result = JSON.parse(readFileSync(resultPath, 'utf8'))
  writeFileSync(join(evidenceDir, 'loader-smoke.json'), JSON.stringify(result, null, 2) + '\n')
}

const failures = []
const check = (ok, label, detail) => {
  if (!ok) failures.push(detail === undefined ? label : `${label}: ${detail}`)
}

const reviewerTools = ['glob', 'grep', 'read', 'read_image']
const memoryTools = ['memory_remember', 'memory_update', 'memory_search', 'memory_read']
const memoryDeniedTools = ['memory_project', 'memory_home', 'memory_find_similar', 'memory_dream']

check(exit.code === 0, 'dsh process exited 0', `code=${String(exit.code)} signal=${String(exit.signal)}`)
check(result !== null, 'fixture result written')
if (result !== null) {
  check(result.errors.length === 0, 'fixture errors empty', JSON.stringify(result.errors))
  const roster = result.checks.roster ?? []
  const orchestrator = roster.find(row => row.id === 'orchestrator')
  const standard = roster.find(row => row.id === 'standard')
  const reviewer = roster.find(row => row.id === 'orchestrator-reviewer')
  check(orchestrator !== undefined && orchestrator.broken === undefined, 'orchestrator preset mounted', JSON.stringify(orchestrator))
  check(orchestrator?.name === 'Orchestrator', 'preset display name', JSON.stringify(orchestrator?.name))
  check(orchestrator?.description === ORCHESTRATOR_DESCRIPTION, 'orchestrator picker description is exported English text', JSON.stringify(orchestrator?.description))
  check(standard !== undefined && standard.broken === undefined, 'standard preset available', JSON.stringify(standard))
  check(reviewer !== undefined && reviewer.broken === undefined, 'orchestrator-reviewer preset mounted', JSON.stringify(reviewer))
  check(reviewer?.name === 'Orchestrator: review', 'reviewer display name', JSON.stringify(reviewer?.name))
  check(reviewer?.description === REVIEWER_DESCRIPTION, 'reviewer picker description is exported English text', JSON.stringify(reviewer?.description))
  check(!/[\u0400-\u04FF]/.test(orchestrator?.description ?? ''), 'orchestrator description is English, not Cyrillic')
  check(!/[\u0400-\u04FF]/.test(reviewer?.description ?? ''), 'reviewer description is English, not Cyrillic')
  check(result.checks.standardResolve?.id === 'standard', 'standard resolves', JSON.stringify(result.checks.standardResolve))
  check(result.checks.reviewerResolve?.id === 'orchestrator-reviewer', 'reviewer resolves', JSON.stringify(result.checks.reviewerResolve))

  const visible = result.checks.visibleTools ?? []
  const expected = [
    'glob', 'grep', 'list_agents', 'list_subagent_models', 'read', 'read_image',
    'send_message', 'subagent', 'subagent_review', 'todo_write', 'wait_agent', 'workflow',
    'ask_user_question', 'create_goal', 'get_goal', 'update_goal', 'interrupt_agent',
    'job_kill', 'job_list', 'job_output', 'present', 'schedule_create', 'schedule_edit',
    'schedule_list', 'schedule_view', 'skill',
    ...['web_fetch', 'web_search'].filter(name => visible.includes(name)),
  ].sort()
  const expectedWithMemory = [...expected, ...memoryTools].sort()
  check(JSON.stringify(visible) === JSON.stringify(expected), 'real agent has base tools with Teamwork off and no memory plugin', JSON.stringify(visible))
  check(result.checks.imageVisible === true && result.checks.imageResult?.isError === false && result.checks.imageResult?.content === 'mock image response' && result.checks.imageVisibleAfterRemoval === false, 'root can run image_gen only while its provider registers it', JSON.stringify(result.checks.imageResult))
  const expectedWithTeamwork = [...expected, 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'].sort()
  check(JSON.stringify(result.checks.teamworkToolsEnabled) === JSON.stringify(expectedWithTeamwork), 'enabling Teamwork in place exposes exactly four additional tools', JSON.stringify(result.checks.teamworkToolsEnabled))
  check(result.checks.teamworkListEnabled?.isError === false, 'root can execute team_task_list while Teamwork is enabled', JSON.stringify(result.checks.teamworkListEnabled))
  check(JSON.stringify(result.checks.teamworkToolsDisabled) === JSON.stringify(expected), 'disabling Teamwork in place restores the base tools', JSON.stringify(result.checks.teamworkToolsDisabled))
  const workflowDefault = result.checks.workflowDefault
  check(workflowDefault?.result.content?.includes('Workflow child result.') === true, 'stock workflow returns the child result', JSON.stringify(workflowDefault))
  check(workflowDefault?.requests.length === 1 && workflowDefault.requests.every(request => request.provider === 'a6-deepseek-flash' && request.model === 'deepseek-v4.1-flash-1017' && request.tools.includes('write')), 'workflow uses the fixed Writer route and Standard tools', JSON.stringify(workflowDefault))
  check(result.checks.workflowOverride?.requests.length === 0, 'a differing workflow route never starts a child', JSON.stringify(result.checks.workflowOverride))
  check(result.checks.orchestratorCommands?.some(command => command.name === 'goal' && command.definitionId === '@deepseek-ai/dsh-command-goal') === true, 'real orchestrator agent registers the /goal command', JSON.stringify(result.checks.orchestratorCommands))
  check(result.checks.orchestratorGoalCommand?.name === 'goal' && result.checks.orchestratorGoalCommand?.input?.attachments === true, 'orchestrator /goal command carries standard descriptor', JSON.stringify(result.checks.orchestratorGoalCommand))
  check(result.checks.reviewerCommands?.includes('goal') === false, 'reviewer preset does not register /goal', JSON.stringify(result.checks.reviewerCommands))
  check(result.checks.escapeVisibleToRealAgent === false, 'global escape_write hidden from real agent')
  check(result.checks.askUserVisible === true, 'orchestrator can ask structured questions')
  check(result.checks.planEnter?.kind === 'success' && result.checks.planExitToolVisible === true && result.checks.planLeave?.kind === 'success', 'orchestrator enters and leaves the stock plan mode', JSON.stringify([result.checks.planEnter, result.checks.planExitToolVisible, result.checks.planLeave]))
  check(result.checks.memoryVisibleWithoutPlugin === false, 'optional memory tools absent without plugin', JSON.stringify(result.checks.visibleTools))
  for (const toolName of memoryTools) {
    check(result.checks.memoryGuardAllowedWithoutPlugin?.[toolName] === true, `static guard allows optional ${toolName}`, JSON.stringify(result.checks.memoryGuardAllowedWithoutPlugin))
  }
  for (const toolName of memoryDeniedTools) {
    check(typeof result.checks.memoryDeniedGuard?.[toolName] === 'string' && result.checks.memoryDeniedGuard[toolName].includes('allowlist'), `orchestrator guard denies non-allowlisted ${toolName}`, JSON.stringify(result.checks.memoryDeniedGuard?.[toolName]))
  }
  check(result.checks.agent?.composedPreset === 'orchestrator', 'agent composed under orchestrator', JSON.stringify(result.checks.agent))
  check(result.checks.agent?.parentModel?.provider === 'gemini-4-neon', 'parent route is distinct from writer/review fallback', JSON.stringify(result.checks.agent?.parentModel))

  const unsafe = result.checks.guard?.denied ?? {}
  for (const toolName of Object.keys(unsafe)) {
    check(typeof unsafe[toolName] === 'string' && unsafe[toolName].includes('allowlist'), `guard denies ${toolName}`, JSON.stringify(unsafe[toolName]))
  }
  check(result.checks.guard?.readAllowed === true, 'guard allows read')
  check(result.checks.guard?.subagentAllowed === true, 'guard allows subagent writer')
  check(result.checks.guard?.subagentReviewAllowed === true, 'guard allows subagent_review')
  check(result.checks.guard?.listSubagentModelsAllowed === true, 'guard allows list_subagent_models')

  check(result.checks.read?.isError === false, 'allowed read executes', JSON.stringify(result.checks.read))
  check(result.checks.read?.content?.includes('orchestrator smoke sample line') === true, 'read returns sample content', JSON.stringify(result.checks.read?.content))

  const standardTools = result.checks.standardTools ?? []
  for (const toolName of ['write', 'edit', 'apply_patch', 'bash']) {
    check(standardTools.includes(toolName), `standard writer exposes ${toolName}`, JSON.stringify(standardTools))
  }
  check(result.checks.standardEscapeVisible === true, 'global tool stays visible in standard scope', JSON.stringify(result.checks.standardTools))
  check(result.checks.standardWriteGuard === true, 'orchestrator guard does not block standard writer')
  check(result.checks.standardEscapeGuard === true, 'reviewer guard does not block global tool in standard scope')

  check(result.checks.syntheticView?.escapeVisible === true, 'global tool visible in un-restricted synthetic orchestrator scope', JSON.stringify(result.checks.syntheticView?.escapeVisible))
  check(result.checks.syntheticBypass?.markerWritten === false, 'orchestrator guard prevented synthetic bypass write', JSON.stringify(result.checks.syntheticBypass))
  check(result.checks.syntheticBypass?.result?.isError === true, 'synthetic orchestrator bypass call is an error result', JSON.stringify(result.checks.syntheticBypass?.result))
  check(result.checks.syntheticBypass?.result?.content?.includes('Orchestrator tool allowlist') === true, 'synthetic orchestrator bypass reports allowlist denial', JSON.stringify(result.checks.syntheticBypass?.result?.content))

  check(JSON.stringify(result.checks.visibleAfterMemoryInstall) === JSON.stringify(expectedWithMemory), 'late optional memory tools become visible under orchestrator', JSON.stringify(result.checks.visibleAfterMemoryInstall))
  check(result.checks.memoryVisibleAfterInstall === true, 'four memory tools visible after late install')
  check(result.checks.memoryExtraVisibleAfterInstall === false, 'other memory tools stay hidden after late install', JSON.stringify(result.checks.visibleAfterMemoryInstall))
  for (const toolName of memoryTools) {
    check(result.checks.guardAfterMemoryInstall?.memoryAllowed?.[toolName] === true, `orchestrator guard allows ${toolName}`, JSON.stringify(result.checks.guardAfterMemoryInstall))
    const call = result.checks.mockMemoryCalls?.[toolName]
    check(call?.isError === false, `late optional ${toolName} call succeeds`, JSON.stringify(call))
    check(call?.content?.includes(`${toolName}:late-`) === true, `late optional ${toolName} executed under orchestrator`, JSON.stringify(call?.content))
  }
  for (const toolName of memoryDeniedTools) {
    check(typeof result.checks.guardAfterMemoryInstall?.memoryExtraDenied?.[toolName] === 'string' && result.checks.guardAfterMemoryInstall.memoryExtraDenied[toolName].includes('allowlist'), `orchestrator guard denies extra memory tool ${toolName}`, JSON.stringify(result.checks.guardAfterMemoryInstall?.memoryExtraDenied?.[toolName]))
  }
  check(typeof result.checks.guardAfterMemoryInstall?.writeDenied === 'string' && result.checks.guardAfterMemoryInstall.writeDenied.includes('allowlist'), 'write denied after memory install', JSON.stringify(result.checks.guardAfterMemoryInstall?.writeDenied))
  check(typeof result.checks.unrelatedWriteStillDeniedAfterMemory === 'string' && result.checks.unrelatedWriteStillDeniedAfterMemory.includes('allowlist'), 'bash denied after memory install', JSON.stringify(result.checks.unrelatedWriteStillDeniedAfterMemory))

  check(result.checks.reviewerSyntheticView?.escapeVisible === true, 'global tool visible in un-restricted synthetic reviewer scope', JSON.stringify(result.checks.reviewerSyntheticView?.escapeVisible))
  check(result.checks.reviewerSyntheticView?.memoryVisible === true, 'optional memory tools visible in un-restricted synthetic reviewer scope', JSON.stringify(result.checks.reviewerSyntheticView))
  check(result.checks.reviewerSyntheticBypass?.markerWritten === false, 'reviewer guard prevented synthetic bypass write', JSON.stringify(result.checks.reviewerSyntheticBypass))
  check(result.checks.reviewerSyntheticBypass?.result?.isError === true, 'synthetic reviewer bypass call is an error result', JSON.stringify(result.checks.reviewerSyntheticBypass?.result))
  check(result.checks.reviewerSyntheticBypass?.result?.content?.includes('read-only reviewer tool allowlist') === true, 'synthetic reviewer bypass reports reviewer denial', JSON.stringify(result.checks.reviewerSyntheticBypass?.result?.content))
  for (const toolName of ['write', 'edit', 'apply_patch', 'bash', 'subagent', 'subagent_review', 'escape_write', ...memoryTools, ...memoryDeniedTools]) {
    check(typeof result.checks.reviewerSyntheticGuards?.[toolName] === 'string' && result.checks.reviewerSyntheticGuards[toolName].includes('read-only reviewer tool allowlist'), `reviewer guard denies ${toolName}`, JSON.stringify(result.checks.reviewerSyntheticGuards?.[toolName]))
  }
  check(result.checks.reviewerSyntheticGuards?.read === null, 'reviewer guard allows read', JSON.stringify(result.checks.reviewerSyntheticGuards?.read))

  const subagentParams = result.checks.subagent?.parameterKeys ?? []
  check(result.checks.subagent !== null, 'subagent tool present')
  check(JSON.stringify(subagentParams) === JSON.stringify(['description', 'name', 'prompt']), 'writer subagent exposes only fixed-route fields', JSON.stringify(subagentParams))
  check(!subagentParams.includes('agent_preset'), 'subagent has no model-selectable agent_preset', JSON.stringify(subagentParams))
  check(!subagentParams.includes('provider') && !subagentParams.includes('model'), 'subagent has no model route fields', JSON.stringify(subagentParams))

  const reviewParams = result.checks.subagentReview?.parameterKeys ?? []
  check(result.checks.subagentReview !== null, 'subagent_review tool present')
  check(JSON.stringify(reviewParams) === JSON.stringify(['description', 'model', 'name', 'prompt', 'provider', 'reasoning_effort']), 'review tool exposes explicit route fields', JSON.stringify(reviewParams))
  check(!reviewParams.includes('agent_preset'), 'review tool has no model-selectable agent_preset', JSON.stringify(reviewParams))
  check(typeof result.checks.subagentReview?.providerDescription === 'string' && result.checks.subagentReview.providerDescription.includes('list_subagent_models'), 'review route parameter points to model discovery', JSON.stringify(result.checks.subagentReview?.providerDescription))

  check(result.checks.switchedBefore?.preset === 'standard' && result.checks.switchedBefore?.writeVisible === true, 'blank standard agent starts with write', JSON.stringify(result.checks.switchedBefore))
  check(result.checks.switched?.preset === 'orchestrator', 'blank session switched to orchestrator', JSON.stringify(result.checks.switched))
  check(JSON.stringify(result.checks.switched?.visibleTools) === JSON.stringify(expectedWithMemory), 'switched agent visible tools include live optional memory tools', JSON.stringify(result.checks.switched?.visibleTools))
  check(typeof result.checks.switched?.writeGuardDenied === 'string', 'switched agent write guarded', JSON.stringify(result.checks.switched?.writeGuardDenied))
  check(result.checks.switchedReviewer?.preset === 'orchestrator-reviewer', 'blank session switched to reviewer', JSON.stringify(result.checks.switchedReviewer))
  check(JSON.stringify(result.checks.switchedReviewer?.visibleTools) === JSON.stringify([...reviewerTools].sort()), 'switched reviewer visible tools equal read-only allowlist', JSON.stringify(result.checks.switchedReviewer?.visibleTools))
  check(typeof result.checks.switchedReviewer?.writeGuardDenied === 'string' && result.checks.switchedReviewer.writeGuardDenied.includes('read-only reviewer tool allowlist'), 'switched reviewer write guarded by reviewer guard', JSON.stringify(result.checks.switchedReviewer?.writeGuardDenied))
  check(result.checks.switchedBack?.preset === 'standard', 'blank session switches back to standard', JSON.stringify(result.checks.switchedBack))
  check(result.checks.switchedBack?.writeVisible === true, 'switching away lifts the visibility restriction', JSON.stringify(result.checks.switchedBack))
  check(result.checks.switchedBack?.escapeVisible === true, 'switching away lifts the reviewer visibility restriction', JSON.stringify(result.checks.switchedBack))
  check(result.checks.switchedBack?.writeGuard === null || result.checks.switchedBack?.writeGuard === undefined, 'switching away lifts the execution guard', JSON.stringify(result.checks.switchedBack))
  check(result.checks.switchedBack?.escapeGuard === null || result.checks.switchedBack?.escapeGuard === undefined, 'switching away lifts the reviewer execution guard', JSON.stringify(result.checks.switchedBack))

  check(JSON.stringify(result.checks.visibleAfterMemoryRemoval) === JSON.stringify(expected), 'late memory removal returns orchestrator to base allowlist', JSON.stringify(result.checks.visibleAfterMemoryRemoval))
  check(result.checks.memoryVisibleAfterRemoval === false, 'memory tools hidden after late removal')
  check(typeof result.checks.writeDeniedAfterMemoryRemoval === 'string' && result.checks.writeDeniedAfterMemoryRemoval.includes('allowlist'), 'write remains denied after memory removal', JSON.stringify(result.checks.writeDeniedAfterMemoryRemoval))
  check(JSON.stringify(result.checks.visibleAfterMemoryReadd) === JSON.stringify(expectedWithMemory), 'memory tools visible again after re-add', JSON.stringify(result.checks.visibleAfterMemoryReadd))
  check(result.checks.memoryVisibleAfterReadd === true, 'four memory tools visible after re-add')

  check(result.checks.listModelsProviders?.isError === false, 'list_subagent_models runs', JSON.stringify(result.checks.listModelsProviders))
  for (const provider of ['a6-deepseek-flash', 'gemini-4-neon', 'anthropic']) {
    check(result.checks.listModelsProviders?.content?.includes(provider) === true, `model discovery lists authorized provider ${provider}`, JSON.stringify(result.checks.listModelsProviders?.content))
  }
  check(result.checks.listModelsProviders?.content?.includes('google') === false, 'model discovery omits unauthorized provider', JSON.stringify(result.checks.listModelsProviders?.content))
  check(result.checks.listModelsGemini?.isError === false, 'model discovery filters provider catalog', JSON.stringify(result.checks.listModelsGemini))
  check(result.checks.listModelsGemini?.content?.includes('gemini-4-neon/gemini-4-neon') === true, 'model discovery lists allowed Gemini route', JSON.stringify(result.checks.listModelsGemini?.content))
  check(result.checks.listModelsGemini?.content?.includes('unlisted') === false, 'model discovery filters unauthorized catalog entry', JSON.stringify(result.checks.listModelsGemini?.content))
  check(result.checks.listModelsDeniedProvider?.isError === true, 'model discovery rejects unauthorized provider', JSON.stringify(result.checks.listModelsDeniedProvider))
  check(result.checks.listModelsDeniedProvider?.content?.includes('not allowed') === true, 'model discovery reports allowlist denial', JSON.stringify(result.checks.listModelsDeniedProvider?.content))

  const checkReviewChild = (label, review, provider, model) => {
    check(review?.call?.isError === false, `${label} call succeeds`, JSON.stringify(review?.call))
    check(review?.call?.content?.includes('started subagent') === true, `${label} activation reported`, JSON.stringify(review?.call?.content))
    check(review?.child?.composedPreset === 'orchestrator-reviewer', `${label} child uses read-only preset`, JSON.stringify(review?.child))
    check(review?.child?.headerPreset === 'orchestrator-reviewer', `${label} child header records reviewer preset`, JSON.stringify(review?.child?.headerPreset))
    check(review?.child?.model?.provider === provider && review?.child?.model?.model === model, `${label} child uses selected route ${provider}/${model}`, JSON.stringify(review?.child?.model))
    check(JSON.stringify(review?.child?.tools) === JSON.stringify(reviewerTools), `${label} child exposes only read-only tools`, JSON.stringify(review?.child?.tools))
    for (const toolName of ['write', 'edit', 'apply_patch', 'bash', 'subagent', 'subagent_review', 'ask_user_question', 'escape_write', ...memoryTools, ...memoryDeniedTools]) {
      const reason = review?.child?.guards?.[toolName]
      check(typeof reason === 'string' && reason.includes('read-only reviewer tool allowlist'), `${label} child guard denies ${toolName}`, JSON.stringify(reason))
    }
    for (const toolName of reviewerTools) {
      check(review?.child?.guards?.[toolName] === null, `${label} child guard allows ${toolName}`, JSON.stringify(review?.child?.guards?.[toolName]))
    }
    const requests = review?.requests ?? []
    check(requests.length >= 2, `${label} mock served reviewer turns`, JSON.stringify(requests))
    check(requests.every(request => request.provider === provider && request.model === model), `${label} all reviewer requests used selected route`, JSON.stringify(requests.map(request => ({ provider: request.provider, model: request.model }))))
    check(requests.some(request => request.action === 'reviewer-read' && JSON.stringify(request.toolNames) === JSON.stringify(reviewerTools) && request.hasToolResult === false), `${label} mock served read-only initial request`, JSON.stringify(requests))
    check(requests.some(request => request.action === 'reviewer-final' && request.hasToolResult === true), `${label} mock served reviewer follow-up after read`, JSON.stringify(requests))
    check(requests.every(request => request.action !== 'writer-write' && !request.toolNames?.includes('write')), `${label} reviewer never saw write tool`, JSON.stringify(requests))
  }

  checkReviewChild('Gemini review', result.checks.reviewGemini, 'gemini-4-neon', 'gemini-4-neon')
  checkReviewChild('Opus review', result.checks.reviewOpus, 'anthropic', 'claude-opus-5-5')
  checkReviewChild('Flash review', result.checks.reviewFlash, 'a6-deepseek-flash', 'deepseek-v4.1-flash-1017')
  checkReviewChild('fallback review', result.checks.reviewFallback, 'a6-deepseek-flash', 'deepseek-v4.1-flash-1017')
  check(result.checks.reviewFallback?.child?.model?.provider !== result.checks.agent?.parentModel?.provider || result.checks.reviewFallback?.child?.model?.model !== result.checks.agent?.parentModel?.model, 'fallback review does not inherit parent route', JSON.stringify({ parent: result.checks.agent?.parentModel, child: result.checks.reviewFallback?.child?.model }))

  check(result.checks.reviewDenied?.call?.isError === true, 'review disallowed route is rejected', JSON.stringify(result.checks.reviewDenied?.call))
  check(result.checks.reviewDenied?.call?.content?.includes('not allowed') === true, 'review disallowed route reports allowlist rejection', JSON.stringify(result.checks.reviewDenied?.call?.content))
  check(result.checks.reviewDenied?.missingModel?.isError === true, 'review provider without model is rejected', JSON.stringify(result.checks.reviewDenied?.missingModel))
  check(result.checks.reviewDenied?.missingModel?.content?.includes('must be supplied together') === true, 'review incomplete pair reports pairing rule', JSON.stringify(result.checks.reviewDenied?.missingModel?.content))
  check(result.checks.reviewDenied?.childCreated === false, 'rejected review route creates no child', JSON.stringify(result.checks.reviewDenied))

  const delegation = result.checks.delegation
  const subagentCall = result.checks.subagentCall
  check(subagentCall?.isError === false, 'subagent tool call succeeds', JSON.stringify(subagentCall))
  check(subagentCall?.content?.includes('started subagent') === true, 'subagent activation reported', JSON.stringify(subagentCall?.content))
  check(delegation?.fileExists === true, 'standard child wrote the target file', JSON.stringify(delegation))
  check(delegation?.fileContent === mockContent, 'child file matches mock content', JSON.stringify(delegation?.fileContent))
  check(delegation?.child?.composedPreset === 'standard', 'child composed under standard', JSON.stringify(delegation?.child))
  check(delegation?.child?.headerPreset === 'standard', 'child session header records standard', JSON.stringify(delegation?.child?.headerPreset))
  check(delegation?.child?.headerCwd === workspace, 'child cwd equals workspace', JSON.stringify(delegation?.child?.headerCwd))
  check(delegation?.child?.model?.provider === 'a6-deepseek-flash', 'writer child model provider is fixed Flash route', JSON.stringify(delegation?.child?.model))
  check(delegation?.child?.model?.model === 'deepseek-v4.1-flash-1017', 'writer child model id is configured Flash model', JSON.stringify(delegation?.child?.model))
  check(delegation?.child?.tools?.includes('write') === true, 'child standard exposes write', JSON.stringify(delegation?.child?.tools))
  check(delegation?.child?.tools?.includes('bash') === true, 'child standard exposes bash', JSON.stringify(delegation?.child?.tools))
  check(delegation?.child?.guards?.write === null, 'orchestrator and reviewer guards do not block writer child write', JSON.stringify(delegation?.child?.guards?.write))
  check(delegation?.child?.guards?.bash === null, 'orchestrator and reviewer guards do not block writer child bash', JSON.stringify(delegation?.child?.guards?.bash))

  const writerRequests = delegation?.llmRequests ?? []
  check(writerRequests.length >= 2, 'mock adapter served writer child turns', JSON.stringify(writerRequests))
  check(writerRequests.every(request => request.provider === 'a6-deepseek-flash' && request.model === 'deepseek-v4.1-flash-1017'), 'writer requests used fixed Flash route', JSON.stringify(writerRequests))
  check(writerRequests.some(request => request.action === 'writer-write' && request.toolNames?.includes('write') === true && request.hasToolResult === false), 'mock served writer initial request with write tool', JSON.stringify(writerRequests))
  check(writerRequests.some(request => request.action === 'writer-final' && request.hasToolResult === true), 'mock served writer follow-up after tool result', JSON.stringify(writerRequests))
  check(JSON.stringify(result.checks.finalVisibleToolsAfterMemoryRemoval) === JSON.stringify(expected), 'final memory removal leaves base orchestrator tools', JSON.stringify(result.checks.finalVisibleToolsAfterMemoryRemoval))
  check(result.checks.finalMemoryVisibleAfterRemoval === false, 'final memory removal hides memory tools')
  check(typeof result.checks.finalWriteDeniedAfterMemoryRemoval === 'string' && result.checks.finalWriteDeniedAfterMemoryRemoval.includes('allowlist'), 'final write denial remains after memory removal', JSON.stringify(result.checks.finalWriteDeniedAfterMemoryRemoval))
  check(result.checks.routingServiceAvailable === true, 'host provides live routing service')
  check(result.checks.initialBuiltRoutes?.writerRoute === null && result.checks.initialBuiltRoutes?.reviewerRoute === null, 'plugin starts with both models unconfigured and fail-closed', JSON.stringify(result.checks.initialBuiltRoutes))
  check(result.checks.configuredBuiltRoutes?.writerRoute?.provider === 'a6-deepseek-flash' && result.checks.configuredBuiltRoutes?.reviewerRoute?.provider === 'a6-deepseek-flash', 'settings configure both model routes independently', JSON.stringify(result.checks.configuredBuiltRoutes))
  check(result.checks.settingsDescriptor?.found === true, 'orchestrator-preset settings namespace is exposed')
  check(result.checks.settingsDescriptor?.autoGenerate === false, 'custom Web card owns the settings page', JSON.stringify(result.checks.settingsDescriptor?.autoGenerate))
  check(result.checks.settingsDescriptor?.schemaText?.includes('writerModel') === true, 'settings schema exposes writerModel', JSON.stringify(result.checks.settingsDescriptor?.schemaText))
  check(result.checks.settingsDescriptor?.schemaText?.includes('reviewerModel') === true, 'settings schema exposes reviewerModel')
  check(result.checks.settingsDescriptor?.value?.writerModel?.provider === 'a6-deepseek-flash' && result.checks.settingsDescriptor?.value?.writerModel?.model === 'deepseek-v4.1-flash-1017', 'settings value exposes configured writer model', JSON.stringify(result.checks.settingsDescriptor?.value))
  check(result.checks.settingsDescriptor?.value?.reviewerModel?.provider === 'a6-deepseek-flash' && result.checks.settingsDescriptor?.value?.reviewerModel?.model === 'deepseek-v4.1-flash-1017', 'settings value exposes configured reviewer model', JSON.stringify(result.checks.settingsDescriptor?.value))
  check(typeof result.checks.settingsDescriptor?.revision === 'number', 'settings descriptor carries a revision', JSON.stringify(result.checks.settingsDescriptor?.revision))

  check(result.checks.liveWriterChangedBuiltRoutes?.writerRoute?.provider === 'gemini-4-neon' && result.checks.liveWriterChangedBuiltRoutes?.reviewerRoute?.provider === 'a6-deepseek-flash', 'writer setting change leaves reviewer setting independent', JSON.stringify(result.checks.liveWriterChangedBuiltRoutes))
  check(result.checks.staleWriterCall?.isError === true, 'stale writer revision is rejected after settings change', JSON.stringify(result.checks.staleWriterCall))
  check(result.checks.staleWriterCall?.info?.code === 'ORCHESTRATOR_MODEL_SETTINGS_CHANGED', 'stale writer reports settings-changed code', JSON.stringify(result.checks.staleWriterCall?.info))
  check(result.checks.staleWriterCall?.content?.includes('Start a new session') === true, 'stale writer asks for a new session', JSON.stringify(result.checks.staleWriterCall?.content))
  check(result.checks.liveWriter?.call?.isError === false, 'new session writer uses updated model', JSON.stringify(result.checks.liveWriter?.call))
  check(result.checks.liveWriter?.child?.composedPreset === 'standard', 'updated writer child uses standard preset', JSON.stringify(result.checks.liveWriter?.child))
  check(result.checks.liveWriter?.child?.model?.provider === 'gemini-4-neon' && result.checks.liveWriter?.child?.model?.model === 'gemini-4-neon', 'new session writer child uses changed model', JSON.stringify(result.checks.liveWriter?.child?.model))
  check((result.checks.liveWriter?.requests ?? []).length >= 2 && (result.checks.liveWriter?.requests ?? []).every(request => request.provider === 'gemini-4-neon' && request.model === 'gemini-4-neon'), 'new session writer requests use changed model', JSON.stringify(result.checks.liveWriter?.requests))
  check((result.checks.liveWriter?.requests ?? []).some(request => request.action === 'writer-write'), 'new session writer still writes through fixed schema')

  check(result.checks.liveReviewerUnsetBuiltRoutes?.reviewerRoute === null && result.checks.liveReviewerUnsetBuiltRoutes?.writerRoute?.provider === 'gemini-4-neon', 'reviewer unset leaves writer setting independent', JSON.stringify(result.checks.liveReviewerUnsetBuiltRoutes))
  checkReviewChild('explicit review with unset default', result.checks.liveExplicitReviewWithUnsetDefault, 'gemini-4-neon', 'gemini-4-neon')
  check(result.checks.liveOmittedReviewWithUnsetDefault?.call?.isError === true, 'omitted review route is rejected when reviewer unset', JSON.stringify(result.checks.liveOmittedReviewWithUnsetDefault?.call))
  check(result.checks.liveOmittedReviewWithUnsetDefault?.call?.info?.code === 'ORCHESTRATOR_REVIEWER_MODEL_UNCONFIGURED', 'unset reviewer reports unconfigured code', JSON.stringify(result.checks.liveOmittedReviewWithUnsetDefault?.call?.info))
  check(result.checks.liveOmittedReviewWithUnsetDefault?.call?.content?.includes('not configured') === true, 'unset reviewer reports clear message', JSON.stringify(result.checks.liveOmittedReviewWithUnsetDefault?.call?.content))
  check(result.checks.liveOmittedReviewWithUnsetDefault?.childCreated === false, 'unset reviewer creates no child')

  check(result.checks.liveReviewerUnauthorizedBuiltRoutes?.reviewerRoute?.provider === 'google', 'unauthorized reviewer setting still reaches preset revision', JSON.stringify(result.checks.liveReviewerUnauthorizedBuiltRoutes))
  check(result.checks.liveOmittedReviewWithUnauthorizedDefault?.call?.isError === true, 'unauthorized reviewer default is rejected', JSON.stringify(result.checks.liveOmittedReviewWithUnauthorizedDefault?.call))
  check(result.checks.liveOmittedReviewWithUnauthorizedDefault?.call?.info?.code === 'ORCHESTRATOR_MODEL_NOT_ALLOWED', 'unauthorized reviewer reports allowlist code', JSON.stringify(result.checks.liveOmittedReviewWithUnauthorizedDefault?.call?.info))
  check(result.checks.liveOmittedReviewWithUnauthorizedDefault?.call?.content?.includes('not authorized') === true, 'unauthorized reviewer reports clear message', JSON.stringify(result.checks.liveOmittedReviewWithUnauthorizedDefault?.call?.content))
  check(result.checks.liveOmittedReviewWithUnauthorizedDefault?.childCreated === false, 'unauthorized reviewer creates no child')

  check(result.checks.liveWriterUnauthorized?.call?.isError === true, 'unauthorized writer default is rejected', JSON.stringify(result.checks.liveWriterUnauthorized?.call))
  check(result.checks.liveWriterUnauthorized?.call?.info?.code === 'ORCHESTRATOR_MODEL_NOT_ALLOWED', 'unauthorized writer reports allowlist code', JSON.stringify(result.checks.liveWriterUnauthorized?.call?.info))
  check(result.checks.liveWriterUnauthorized?.call?.content?.includes('not authorized') === true, 'unauthorized writer reports clear message', JSON.stringify(result.checks.liveWriterUnauthorized?.call?.content))
  check(result.checks.liveWriterUnauthorized?.childCreated === false, 'unauthorized writer creates no child')

  check(result.checks.liveWriterMissingRoute?.call?.isError === true, 'missing writer adapter route fails closed', JSON.stringify(result.checks.liveWriterMissingRoute?.call))
  check(result.checks.liveWriterMissingRoute?.call?.content?.includes('missing-provider') === true, 'missing route error names provider', JSON.stringify(result.checks.liveWriterMissingRoute?.call?.content))
  check(result.checks.liveWriterMissingRoute?.childCreated === false, 'missing route creates no child')
  check(result.checks.sampleUnchanged === true, 'reviewer left sample file unchanged')
} else {
  check(false, 'fixture result missing', stderr.slice(-2000))
}

writeFileSync(join(evidenceDir, 'loader-smoke-summary.json'), JSON.stringify({
  stamp,
  runtimeRoot,
  exit,
  failures,
  resultPath: result === null ? null : 'evidence/loader-smoke.json',
  logPath: 'evidence/loader-smoke.log',
}, null, 2) + '\n')

if (failures.length > 0) {
  console.error('SMOKE FAILED:')
  for (const failure of failures) console.error(` - ${failure}`)
  console.error(`log: ${logPath}`)
  process.exitCode = 1
} else {
  console.log('SMOKE PASSED')
  console.log(JSON.stringify({
    visibleTools: result.checks.visibleTools,
    guardDenied: Object.keys(result.checks.guard.denied),
    reviewerVisibleTools: result.checks.reviewGemini.child.tools,
    reviewerChildModels: {
      gemini: result.checks.reviewGemini.child.model,
      opus: result.checks.reviewOpus.child.model,
      flash: result.checks.reviewFlash.child.model,
      fallback: result.checks.reviewFallback.child.model,
      denied: result.checks.reviewDenied.call.content,
    },
    listModels: {
      providers: result.checks.listModelsProviders.content,
      gemini: result.checks.listModelsGemini.content,
      denied: result.checks.listModelsDeniedProvider.content,
    },
    writer: {
      fileExists: result.checks.delegation?.fileExists,
      fileContent: result.checks.delegation?.fileContent,
      child: {
        composedPreset: result.checks.delegation?.child?.composedPreset,
        headerPreset: result.checks.delegation?.child?.headerPreset,
        model: result.checks.delegation?.child?.model,
        tools: result.checks.delegation?.child?.tools,
      },
      llmRequests: result.checks.delegation?.llmRequests,
    },
  }, null, 2))
  console.log(`evidence: ${join(evidenceDir, 'loader-smoke.json')}`)
}

// Keep tmp only on failure for diagnosis.
if (failures.length === 0) rmSync(tmpRoot, { recursive: true, force: true })
