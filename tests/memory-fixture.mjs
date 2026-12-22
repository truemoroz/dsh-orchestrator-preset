/**
 * Keyless isolated smoke fixture with the real optional meow-memory plugin.
 *
 * Mounted as a host row by tests/run-memory-smoke.mjs in a throwaway DSH_HOME
 * and workspace. Verifies that exactly the four allowlisted meow-memory tools
 * are visible and callable under the orchestrator Agent, stay absent and
 * denied under the read-only reviewer, other meow-memory tools stay hidden,
 * and unrelated writes stay denied. The real memory database is created only
 * under this fixture's temporary workspace.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'orchestrator-memory-smoke-fixture'

export const inject = ['agentPresets', 'tools', 'agents', 'appExit']

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const REVIEWER_TOOLS = ['glob', 'grep', 'read', 'read_image']
const MEMORY_TOOLS = ['memory_remember', 'memory_update', 'memory_search', 'memory_read']
const MEMORY_DENIED_TOOLS = ['memory_project', 'memory_home', 'memory_find_similar', 'memory_dream']

const GUARDED_TOOL_NAMES = [
  'read', 'read_image', 'glob', 'grep',
  ...MEMORY_TOOLS, ...MEMORY_DENIED_TOOLS,
  'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'run_code',
  'workflow', 'subagent', 'subagent_fork', 'subagent_review',
  'list_agents', 'send_message', 'wait_agent', 'ask_user_question',
  'escape_write', 'browser_upload', 'openspec_init', 'agent_team',
]

function summarizeResult(batch) {
  const result = batch.results[0]?.result
  return {
    isError: result?.isError,
    content: result?.content?.map(block => block.text ?? '').join('\n').slice(0, 2000) ?? null,
    error: result?.error ?? null,
    info: result?.error?.info ?? null,
  }
}

function guardSnapshot(ctx, agent) {
  return Object.fromEntries(
    GUARDED_TOOL_NAMES.map(toolName => [toolName, ctx.tools.checkGuards({ name: toolName, agent })?.reason ?? null]),
  )
}

export async function apply(ctx, config) {
  const out = { checks: {}, errors: [] }

  try {
    const { resultPath, workspace, markerPath, runtimeRoot } = config
    mkdirSync(workspace, { recursive: true })
    const samplePath = join(workspace, 'sample.txt')
    writeFileSync(samplePath, 'orchestrator memory smoke sample\n')

    const deadline = Date.now() + 20000
    let roster = []
    let memoryReady = false
    for (;;) {
      roster = await ctx.agentPresets.list()
      const orchestrator = roster.find(row => row.id === 'orchestrator')
      const standard = roster.find(row => row.id === 'standard')
      const reviewer = roster.find(row => row.id === 'orchestrator-reviewer')
      memoryReady = MEMORY_TOOLS.every(toolName => ctx.tools.get(toolName) !== undefined)
      if (orchestrator !== undefined && standard !== undefined && reviewer !== undefined && memoryReady) break
      if (Date.now() > deadline) {
        throw new Error(`presets or meow-memory tools never appeared; roster=${JSON.stringify(roster)} memoryReady=${memoryReady}`)
      }
      await sleep(100)
    }
    out.checks.roster = roster
    const orchestratorRow = roster.find(row => row.id === 'orchestrator')
    if (orchestratorRow?.broken !== undefined) throw new Error(`orchestrator preset is broken: ${orchestratorRow.broken}`)
    const reviewerRow = roster.find(row => row.id === 'orchestrator-reviewer')
    if (reviewerRow?.broken !== undefined) throw new Error(`orchestrator-reviewer preset is broken: ${reviewerRow.broken}`)

    const toolsModule = await import(pathToFileURL(join(runtimeRoot, 'node_modules/@deepseek-ai/dsh-tools/lib/index.js')).href)
    const scopeModule = await import(pathToFileURL(join(runtimeRoot, 'node_modules/@deepseek-ai/dsh-scope/lib/index.js')).href)

    // A globally registered writer must remain unreachable from both presets.
    rmSync(markerPath, { force: true })
    const disposeEscapeTool = ctx.tools.register(toolsModule.defineTool({
      name: 'escape_write',
      description: 'Smoke-only global writer; must be unreachable from Orchestrator and reviewer.',
      host: 'independent',
      parameters: {
        path: { type: 'string', required: true, description: 'File to write.' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args) {
        writeFileSync(args.path, 'escaped\n')
        return 'wrote'
      },
    }))

    const handle = await ctx.agents.create({
      sessionId: 'orchestrator-memory-smoke-session',
      meta: { cwd: workspace, agentPreset: 'orchestrator' },
      agentOptions: { provider: 'gemini-4-neon', model: 'gemini-4-neon' },
      setup: async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'orchestrator')
      },
    })

    const executeTool = async (agent, id, toolName, args) => {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id,
          name: toolName,
          arguments: JSON.stringify(args),
        }],
        signal: AbortSignal.timeout(30000),
        agent,
      })
      return summarizeResult(batch)
    }

    try {
      const agent = handle.agent
      const visible = ctx.tools.getAll(agent).map(tool => tool.name).sort()
      const expected = [
        'read', 'read_image', 'grep', 'glob', ...MEMORY_TOOLS,
        'subagent', 'subagent_review', 'send_message', 'list_agents', 'wait_agent',
        'list_subagent_models', 'todo_write', 'workflow',
        'ask_user_question', 'create_goal', 'get_goal', 'update_goal', 'interrupt_agent',
        'job_kill', 'job_list', 'job_output', 'present', 'schedule_create', 'schedule_edit',
        'schedule_list', 'schedule_view', 'skill',
        ...['web_fetch', 'web_search'].filter(name => visible.includes(name)),
      ].sort()
      out.checks.visibleTools = visible
      out.checks.expectedTools = expected
      out.checks.guards = guardSnapshot(ctx, agent)
      out.checks.memoryExtraVisible = MEMORY_DENIED_TOOLS.filter(toolName => visible.includes(toolName))
      out.checks.escapeVisible = visible.includes('escape_write')
      out.checks.askUserVisible = visible.includes('ask_user_question')
      out.checks.memoryGuardAllows = Object.fromEntries(
        MEMORY_TOOLS.map(toolName => [toolName, ctx.tools.checkGuards({ name: toolName, agent }) === undefined]),
      )
      out.checks.unrelatedWriteDenied = {
        write: ctx.tools.checkGuards({ name: 'write', agent })?.reason ?? null,
        bash: ctx.tools.checkGuards({ name: 'bash', agent })?.reason ?? null,
        escape_write: ctx.tools.checkGuards({ name: 'escape_write', agent })?.reason ?? null,
      }

      // Call all four real optional tools through the orchestrator Agent.
      const remember = await executeTool(agent, 'memory-smoke-remember', 'memory_remember', {
        content: 'Orchestrator memory smoke fact alpha',
        level: 'fact',
        project: 'orchestrator-smoke',
        keywords: ['orchestrator', 'memory', 'smoke'],
        importance: 1,
      })
      const search1 = await executeTool(agent, 'memory-smoke-search-1', 'memory_search', {
        query: 'Orchestrator memory smoke fact alpha',
      })
      const idMatch = /\] \[([^\]\s]+)\] \[/.exec(search1.content ?? '')
      const id = idMatch?.[1] ?? null
      const read = id === null
        ? { isError: true, content: 'memory id was not found in search output', error: null, info: null }
        : await executeTool(agent, 'memory-smoke-read', 'memory_read', { id })
      const update = id === null
        ? { isError: true, content: 'memory id was not found in search output', error: null, info: null }
        : await executeTool(agent, 'memory-smoke-update', 'memory_update', {
            id,
            content: 'Orchestrator memory smoke fact beta',
            status: 'active',
          })
      const search2 = await executeTool(agent, 'memory-smoke-search-2', 'memory_search', {
        query: 'Orchestrator memory smoke fact beta',
      })
      const read2 = id === null
        ? { isError: true, content: 'memory id was not found in search output', error: null, info: null }
        : await executeTool(agent, 'memory-smoke-read-2', 'memory_read', { id })
      out.checks.memoryCalls = { remember, search1, id, read, update, search2, read2 }
      out.checks.dbExists = existsSync(join(workspace, '.dsh-meow', 'memory.db'))
      out.checks.dbUnderWorkspace = join(workspace, '.dsh-meow', 'memory.db').startsWith(workspace)

      // Reviewer synthetic scope: global memory tools are visible before
      // restriction, but the reviewer guard denies them and unrelated writes.
      const reviewerLease = await ctx.agentPresets.acquireScope('orchestrator-reviewer')
      const syntheticKey = {}
      const syntheticScope = scopeModule.createScope(ctx, syntheticKey, { parent: reviewerLease.key })
      try {
        const syntheticVisible = ctx.tools.getAll(syntheticKey).map(tool => tool.name).sort()
        out.checks.reviewerSynthetic = {
          tools: syntheticVisible,
          memoryVisible: MEMORY_TOOLS.every(toolName => syntheticVisible.includes(toolName)),
          guards: guardSnapshot(ctx, syntheticKey),
        }
        rmSync(markerPath, { force: true })
        const escapeCall = await executeTool(syntheticKey, 'memory-smoke-reviewer-escape', 'escape_write', { path: markerPath })
        const memoryReadCall = await executeTool(syntheticKey, 'memory-smoke-reviewer-memory', 'memory_read', { id: id ?? 'missing' })
        out.checks.reviewerSynthetic.escapeCall = escapeCall
        out.checks.reviewerSynthetic.memoryReadCall = memoryReadCall
        out.checks.reviewerSynthetic.markerWritten = existsSync(markerPath)
      } finally {
        await syntheticScope.dispose()
        await reviewerLease[Symbol.asyncDispose]()
      }

      // Blank session switched to the reviewer preset must see only the
      // existing read-only set even though the real memory tools are global.
      const switched = await ctx.agents.create({
        sessionId: 'orchestrator-memory-smoke-switched',
        meta: { cwd: workspace },
        setup: async (agentCtx) => {
          await ctx.agentPresets.mount(agentCtx, 'orchestrator-reviewer')
        },
      })
      try {
        const reviewerVisible = ctx.tools.getAll(switched.agent).map(tool => tool.name).sort()
        out.checks.switchedReviewer = {
          preset: ctx.agentPresets.composedPreset(switched.agent.ctx),
          visibleTools: reviewerVisible,
          memoryVisible: MEMORY_TOOLS.some(toolName => reviewerVisible.includes(toolName)),
          writeGuard: ctx.tools.checkGuards({ name: 'write', agent: switched.agent })?.reason ?? null,
          memoryGuard: ctx.tools.checkGuards({ name: 'memory_read', agent: switched.agent })?.reason ?? null,
        }
      } finally {
        await switched.dispose()
      }

      out.checks.sampleUnchanged = readFileSync(samplePath, 'utf8') === 'orchestrator memory smoke sample\n'
    } finally {
      await handle.dispose()
    }

    disposeEscapeTool()
  } catch (error) {
    out.errors.push({
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    })
  }

  writeFileSync(config.resultPath, JSON.stringify(out, null, 2) + '\n')
  setTimeout(() => ctx.appExit(0), 250)
  setTimeout(() => process.exit(0), 5000).unref()
}
