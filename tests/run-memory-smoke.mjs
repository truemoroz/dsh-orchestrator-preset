#!/usr/bin/env node
/**
 * Isolated keyless smoke with the real optional meow-memory plugin.
 *
 * Extracts the supplied meow-memory tarball into a throwaway profile under
 * this artifact's tmp directory, composes the Web profile plus this preset
 * bundle and meow-memory, disables Web transport rows, and runs the fixture.
 * The real meow-memory plugin writes only inside the throwaway DSH_HOME and
 * workspace; the active profile/SQLite is never used. No external HTTP.
 */

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const artifactRoot = fileURLToPath(new URL('..', import.meta.url))
const copyPackage = (target) => {
  mkdirSync(target, { recursive: true })
  cpSync(join(artifactRoot, 'lib'), join(target, 'lib'), { recursive: true })
  for (const file of ['package.json', 'cordis.patch.yml', 'README.md']) cpSync(join(artifactRoot, file), join(target, file))
}
const runtimeRoot = process.env.DSH_RUNTIME_ROOT
if (!runtimeRoot) throw new Error('Set DSH_RUNTIME_ROOT to the DSH installation directory.')
const meowTarball = process.env.MEOW_MEMORY_TARBALL
if (!meowTarball) throw new Error('Set MEOW_MEMORY_TARBALL to a compatible meow-memory package archive.')
const dshBin = join(runtimeRoot, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
if (!existsSync(dshBin)) throw new Error(`dsh bin not found: ${dshBin}`)
if (!existsSync(meowTarball)) throw new Error(`meow-memory tarball not found: ${meowTarball}`)

const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-')
const tmpRoot = join(artifactRoot, 'tmp', `memory-smoke-${stamp}-${process.pid}`)
const dshHome = join(tmpRoot, 'dsh-home')
const profileDir = join(dshHome, 'profiles', 'web')
const workspace = join(tmpRoot, 'workspace')
const resultPath = join(tmpRoot, 'result.json')
const markerPath = join(tmpRoot, 'bypass-write-marker.txt')
const overlayPath = join(tmpRoot, 'smoke-overlay.yml')
const fixtureDir = join(tmpRoot, 'fixture')
const evidenceDir = join(artifactRoot, 'evidence')
mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
mkdirSync(workspace, { recursive: true })
mkdirSync(evidenceDir, { recursive: true })
mkdirSync(fixtureDir, { recursive: true })
cpSync(join(artifactRoot, 'tests', 'memory-fixture.mjs'), join(fixtureDir, 'memory-fixture.mjs'))
writeFileSync(join(fixtureDir, 'package.json'), JSON.stringify({ name: 'orchestrator-memory-smoke-fixture', private: true, type: 'module' }, null, 2) + '\n')

const meowDir = join(profileDir, 'node_modules', 'meow-memory')
mkdirSync(meowDir, { recursive: true })
execFileSync('tar', ['-xzf', meowTarball, '-C', meowDir, '--strip-components=1'], { stdio: 'pipe' })
mkdirSync(join(profileDir, 'node_modules', '@deepseek-ai'), { recursive: true })
symlinkSync(
  join(runtimeRoot, 'node_modules', '@deepseek-ai', 'schemastery'),
  join(profileDir, 'node_modules', '@deepseek-ai', 'schemastery'),
  'dir',
)

const profileManifest = {
  name: 'dsh-profile-web',
  private: true,
  dependencies: {
    'dsh-orchestrator-preset': `file:${artifactRoot}`,
    'meow-memory': `file:${meowTarball}`,
  },
  dsh: {
    profile: {
      bundles: [
        '@deepseek-ai/dsh-base',
        '@deepseek-ai/dsh-web-app',
        'dsh-orchestrator-preset',
        'meow-memory',
      ],
    },
  },
}
writeFileSync(join(profileDir, 'package.json'), JSON.stringify(profileManifest, null, 2) + '\n')
writeFileSync(join(profileDir, 'cordis.patch.yml'), '# user layer intentionally empty for the isolated memory smoke\n[]\n')
copyPackage(join(profileDir, 'node_modules', 'dsh-orchestrator-preset'))

const overlay = `# Isolated memory smoke overlay: mount the fixture, configure meow-memory
# inside the throwaway workspace/DSH_HOME, set the Host model allowlist, and
# disable Web transport rows.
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
- id: meow-memory
  config:
    enabled: true
    promptLang: en
    projectDir: .dsh-meow
    dream:
      enabled: false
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
    - id: orchestrator-memory-smoke-fixture
      name: ${JSON.stringify(pathToFileURL(join(fixtureDir, 'memory-fixture.mjs')).href)}
      config:
        resultPath: ${JSON.stringify(resultPath)}
        workspace: ${JSON.stringify(workspace)}
        markerPath: ${JSON.stringify(markerPath)}
        runtimeRoot: ${JSON.stringify(runtimeRoot)}
`
writeFileSync(overlayPath, overlay)

const child = spawnDsh(profileDir, overlayPath, workspace, dshHome)
async function spawnDsh() {
  const { spawn } = await import('node:child_process')
  const proc = spawn(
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
  proc.stdout.on('data', chunk => { stdout += String(chunk) })
  proc.stderr.on('data', chunk => { stderr += String(chunk) })
  const timeoutMs = 90000
  const timer = setTimeout(() => {
    proc.kill('SIGKILL')
    stderr += `\n[memory-smoke] killed after ${timeoutMs}ms\n`
  }, timeoutMs)
  const exit = await new Promise(resolve => {
    proc.on('close', (code, signal) => resolve({ code, signal }))
  })
  clearTimeout(timer)
  return { exit, stdout, stderr }
}

const { exit, stdout, stderr } = await child
const logPath = join(evidenceDir, 'memory-smoke.log')
writeFileSync(logPath, `${stdout}\n--- stderr ---\n${stderr}\n`)

let result = null
if (existsSync(resultPath)) {
  result = JSON.parse(readFileSync(resultPath, 'utf8'))
  writeFileSync(join(evidenceDir, 'memory-smoke.json'), JSON.stringify(result, null, 2) + '\n')
}

const failures = []
const check = (ok, label, detail) => {
  if (!ok) failures.push(detail === undefined ? label : `${label}: ${detail}`)
}

const expectedTools = [
  'read', 'read_image', 'grep', 'glob', 'memory_remember', 'memory_update',
  'memory_search', 'memory_read', 'subagent', 'subagent_review', 'send_message',
  'list_agents', 'wait_agent', 'list_subagent_models', 'todo_write',
].sort()
const memoryTools = ['memory_remember', 'memory_update', 'memory_search', 'memory_read']
const memoryDeniedTools = ['memory_project', 'memory_home', 'memory_find_similar', 'memory_dream']
const reviewerTools = ['glob', 'grep', 'read', 'read_image']

check(exit.code === 0, 'dsh process exited 0', `code=${String(exit.code)} signal=${String(exit.signal)}`)
check(result !== null, 'fixture result written', stderr.slice(-2000))
if (result !== null) {
  check(result.errors.length === 0, 'fixture errors empty', JSON.stringify(result.errors))
  check(JSON.stringify(result.checks.visibleTools) === JSON.stringify(expectedTools), 'orchestrator sees base tools plus exactly four memory tools', JSON.stringify(result.checks.visibleTools))
  check(result.checks.memoryExtraVisible?.length === 0, 'non-allowlisted memory tools hidden', JSON.stringify(result.checks.memoryExtraVisible))
  check(result.checks.escapeVisible === false, 'escape_write hidden from orchestrator')
  check(result.checks.askUserVisible === true, 'orchestrator can ask structured questions with memory installed')
  for (const toolName of memoryTools) {
    check(result.checks.memoryGuardAllows?.[toolName] === true, `orchestrator guard allows ${toolName}`)
    check(result.checks.guards?.[toolName] === null, `orchestrator guard check allows ${toolName}`, JSON.stringify(result.checks.guards?.[toolName]))
  }
  for (const toolName of memoryDeniedTools) {
    const reason = result.checks.guards?.[toolName]
    check(typeof reason === 'string' && reason.includes('allowlist'), `orchestrator guard denies ${toolName}`, JSON.stringify(reason))
  }
  for (const toolName of ['write', 'bash', 'escape_write']) {
    check(typeof result.checks.unrelatedWriteDenied?.[toolName] === 'string' && result.checks.unrelatedWriteDenied[toolName].includes('allowlist'), `orchestrator denies unrelated ${toolName}`, JSON.stringify(result.checks.unrelatedWriteDenied?.[toolName]))
  }

  const calls = result.checks.memoryCalls ?? {}
  check(calls.remember?.isError === false, 'real memory_remember call succeeds', JSON.stringify(calls.remember))
  check(calls.search1?.isError === false, 'real memory_search call succeeds', JSON.stringify(calls.search1))
  check(typeof calls.id === 'string' && calls.id.length > 0, 'memory_search returned an id', JSON.stringify(calls.search1))
  check(calls.read?.isError === false, 'real memory_read call succeeds', JSON.stringify(calls.read))
  check(calls.read?.content?.includes('Orchestrator memory smoke fact alpha') === true, 'real memory_read returns stored memory', JSON.stringify(calls.read?.content))
  check(calls.update?.isError === false, 'real memory_update call succeeds', JSON.stringify(calls.update))
  check(calls.search2?.isError === false && calls.search2?.content?.includes(calls.id) === true, 'real memory_search still finds updated memory', JSON.stringify(calls.search2))
  check(calls.read2?.isError === false && calls.read2?.content?.includes('Orchestrator memory smoke fact beta') === true, 'real memory_read returns updated memory', JSON.stringify(calls.read2))
  check(result.checks.dbExists === true, 'real memory database created inside throwaway workspace')
  check(result.checks.dbUnderWorkspace === true, 'real memory database path is under throwaway workspace')

  check(result.checks.reviewerSynthetic?.memoryVisible === true, 'memory tools globally visible in un-restricted synthetic reviewer scope', JSON.stringify(result.checks.reviewerSynthetic?.tools))
  for (const toolName of [...memoryTools, ...memoryDeniedTools, 'write', 'edit', 'apply_patch', 'bash', 'subagent', 'subagent_review', 'escape_write']) {
    const reason = result.checks.reviewerSynthetic?.guards?.[toolName]
    check(typeof reason === 'string' && reason.includes('read-only reviewer tool allowlist'), `reviewer guard denies ${toolName}`, JSON.stringify(reason))
  }
  check(result.checks.reviewerSynthetic?.escapeCall?.isError === true, 'reviewer synthetic escape_write call denied', JSON.stringify(result.checks.reviewerSynthetic?.escapeCall))
  check(result.checks.reviewerSynthetic?.memoryReadCall?.isError === true, 'reviewer synthetic memory_read call denied', JSON.stringify(result.checks.reviewerSynthetic?.memoryReadCall))
  check(result.checks.reviewerSynthetic?.memoryReadCall?.content?.includes('read-only reviewer tool allowlist') === true, 'reviewer synthetic memory_read reports reviewer denial', JSON.stringify(result.checks.reviewerSynthetic?.memoryReadCall?.content))
  check(result.checks.reviewerSynthetic?.markerWritten === false, 'reviewer guard blocked escape_write marker')

  check(result.checks.switchedReviewer?.preset === 'orchestrator-reviewer', 'blank session composed under reviewer')
  check(JSON.stringify(result.checks.switchedReviewer?.visibleTools) === JSON.stringify([...reviewerTools].sort()), 'reviewer sees only existing read-only tools despite global memory', JSON.stringify(result.checks.switchedReviewer?.visibleTools))
  check(result.checks.switchedReviewer?.memoryVisible === false, 'reviewer does not see memory tools')
  check(typeof result.checks.switchedReviewer?.writeGuard === 'string' && result.checks.switchedReviewer.writeGuard.includes('read-only reviewer tool allowlist'), 'reviewer write denied', JSON.stringify(result.checks.switchedReviewer?.writeGuard))
  check(typeof result.checks.switchedReviewer?.memoryGuard === 'string' && result.checks.switchedReviewer.memoryGuard.includes('read-only reviewer tool allowlist'), 'reviewer memory denied', JSON.stringify(result.checks.switchedReviewer?.memoryGuard))
  check(result.checks.sampleUnchanged === true, 'sample file unchanged')
} else {
  check(false, 'fixture result missing', stderr.slice(-2000))
}

writeFileSync(join(evidenceDir, 'memory-smoke-summary.json'), JSON.stringify({
  stamp,
  runtimeRoot,
  meowTarball,
  exit,
  failures,
  resultPath: result === null ? null : 'evidence/memory-smoke.json',
  logPath: 'evidence/memory-smoke.log',
}, null, 2) + '\n')

if (failures.length > 0) {
  console.error('MEMORY SMOKE FAILED:')
  for (const failure of failures) console.error(` - ${failure}`)
  console.error(`log: ${logPath}`)
  process.exitCode = 1
} else {
  console.log('MEMORY SMOKE PASSED')
  console.log(JSON.stringify({
    visibleTools: result.checks.visibleTools,
    memoryCalls: {
      remember: result.checks.memoryCalls.remember?.isError,
      search1: result.checks.memoryCalls.search1?.isError,
      id: result.checks.memoryCalls.id,
      read: result.checks.memoryCalls.read?.isError,
      update: result.checks.memoryCalls.update?.isError,
      search2: result.checks.memoryCalls.search2?.isError,
      read2: result.checks.memoryCalls.read2?.isError,
      dbExists: result.checks.dbExists,
    },
    reviewerSynthetic: {
      memoryVisible: result.checks.reviewerSynthetic?.memoryVisible,
      escapeCall: result.checks.reviewerSynthetic?.escapeCall,
      memoryReadCall: result.checks.reviewerSynthetic?.memoryReadCall,
      markerWritten: result.checks.reviewerSynthetic?.markerWritten,
    },
    switchedReviewer: result.checks.switchedReviewer,
  }, null, 2))
  console.log(`evidence: ${join(evidenceDir, 'memory-smoke.json')}`)
}

if (failures.length === 0) rmSync(tmpRoot, { recursive: true, force: true })
