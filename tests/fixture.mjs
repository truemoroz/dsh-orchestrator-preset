/**
 * Keyless loader smoke fixture for the Orchestrator presets.
 *
 * Mounted as a host row by tests/run-smoke.mjs. Waits for the host
 * agentPresets service to publish the orchestrator, standard, and read-only
 * reviewer presets; verifies visibility and execution guards, model route
 * selection through the host allowlist, the read-only reviewer child, and a
 * writer regression where the fixed-Flash `subagent` writes a file. All model
 * turns are served by an in-process mock adapter; no external model request
 * is made.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createMockAdapter } from './mock-llm.mjs'

export const name = 'orchestrator-smoke-fixture'

export const inject = ['agentPresets', 'tools', 'agents', 'agentTeams', 'commands', 'llm', 'appExit', 'settings']

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

const REVIEWER_TOOLS = ['glob', 'grep', 'read', 'read_image']

const MEMORY_TOOLS = ['memory_remember', 'memory_update', 'memory_search', 'memory_read']
const MEMORY_DENIED_TOOLS = ['memory_project', 'memory_home', 'memory_find_similar', 'memory_dream']

const GUARDED_TOOL_NAMES = [
  'read', 'read_image', 'glob', 'grep',
  'memory_remember', 'memory_update', 'memory_search', 'memory_read',
  'memory_project', 'memory_home', 'memory_find_similar', 'memory_dream',
  'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'run_code',
  'workflow', 'subagent', 'subagent_fork', 'subagent_review',
  'list_agents', 'send_message', 'wait_agent', 'ask_user_question',
  'escape_write', 'browser_upload', 'openspec_init', 'agent_team',
]

function summarizeResult(batch) {
  const result = batch.results[0]?.result
  return {
    isError: result?.isError,
    content: result?.content?.map(block => block.text ?? '').join('\n').slice(0, 1000) ?? null,
    error: result?.error ?? null,
    info: result?.error?.info ?? null,
  }
}

function guardSnapshot(ctx, agent) {
  return Object.fromEntries(
    GUARDED_TOOL_NAMES.map(toolName => [toolName, ctx.tools.checkGuards({ name: toolName, agent })?.reason ?? null]),
  )
}

export function apply(ctx, config) {
  void run(ctx, config)
}

async function run(ctx, config) {
  const out = {
    checks: {},
    errors: [],
  }

  try {
    const { resultPath, workspace, markerPath, targetPath, mockContent, runtimeRoot } = config
    mkdirSync(workspace, { recursive: true })
    const samplePath = join(workspace, 'sample.txt')
    writeFileSync(samplePath, 'orchestrator smoke sample line\n')
    const sampleContent = readFileSync(samplePath, 'utf8')

    const deadline = Date.now() + 15000
    let roster = []
    for (;;) {
      roster = await ctx.agentPresets.list()
      const orchestrator = roster.find(row => row.id === 'orchestrator')
      const standard = roster.find(row => row.id === 'standard')
      const reviewer = roster.find(row => row.id === 'orchestrator-reviewer')
      if (orchestrator !== undefined && standard !== undefined && reviewer !== undefined) break
      if (Date.now() > deadline) throw new Error(`presets never appeared; roster=${JSON.stringify(roster)}`)
      await sleep(100)
    }
    out.checks.roster = roster

    const orchestratorRow = roster.find(row => row.id === 'orchestrator')
    if (orchestratorRow?.broken !== undefined) {
      throw new Error(`orchestrator preset is broken: ${orchestratorRow.broken}`)
    }
    const reviewerRow = roster.find(row => row.id === 'orchestrator-reviewer')
    if (reviewerRow?.broken !== undefined) {
      throw new Error(`orchestrator-reviewer preset is broken: ${reviewerRow.broken}`)
    }
    const standardRow = roster.find(row => row.id === 'standard')
    out.checks.standardPreset = standardRow ?? null
    out.checks.reviewerPresetRow = reviewerRow ?? null
    out.checks.standardResolve = await ctx.agentPresets.resolve('standard')
    out.checks.reviewerResolve = await ctx.agentPresets.resolve('orchestrator-reviewer')

    const routing = ctx.get('orchestratorPresetRouting')
    const waitForBuilt = async (predicate, label) => {
      const builtDeadline = Date.now() + 10000
      while (!predicate(routing?.builtRoutes())) {
        if (Date.now() > builtDeadline) {
          throw new Error(`built routes did not update for ${label}: ${JSON.stringify(routing?.builtRoutes())}`)
        }
        await sleep(25)
      }
    }
    out.checks.routingServiceAvailable = routing !== undefined
    out.checks.initialBuiltRoutes = routing?.builtRoutes() ?? null

    // Configure both model settings through the Host settings service before
    // creating the parent Agent: the plugin started unconfigured and must
    // rebuild its presets for new Sessions after the settings commit.
    await ctx.settings.mutate('orchestrator-preset', [
      { op: 'set', path: ['writerModel'], value: { provider: 'a6-deepseek-flash', model: 'deepseek-v4.1-flash-1017' } },
      { op: 'set', path: ['reviewerModel'], value: { provider: 'a6-deepseek-flash', model: 'deepseek-v4.1-flash-1017' } },
    ])
    await waitForBuilt(routes => routes?.writerRoute?.provider === 'a6-deepseek-flash'
      && routes?.writerRoute?.model === 'deepseek-v4.1-flash-1017'
      && routes?.reviewerRoute?.provider === 'a6-deepseek-flash'
      && routes?.reviewerRoute?.model === 'deepseek-v4.1-flash-1017', 'initial Flash routes')
    out.checks.configuredBuiltRoutes = routing.builtRoutes()
    const settingsDescriptor = ctx.settings.describe().find(descriptor => descriptor.ns === 'orchestrator-preset')
    out.checks.settingsDescriptor = {
      found: settingsDescriptor !== undefined,
      autoGenerate: settingsDescriptor?.autoGenerate ?? null,
      schemaText: settingsDescriptor === undefined ? null : JSON.stringify(settingsDescriptor.schema),
      value: settingsDescriptor?.value ?? null,
      revision: settingsDescriptor?.revision ?? null,
    }

    const toolsModule = await import(pathToFileURL(join(runtimeRoot, 'node_modules/@deepseek-ai/dsh-tools/lib/index.js')).href)
    const scopeModule = await import(pathToFileURL(join(runtimeRoot, 'node_modules/@deepseek-ai/dsh-scope/lib/index.js')).href)
    const llmModule = await import(pathToFileURL(join(runtimeRoot, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')).href)

    const llmRequests = []
    const mockAdapter = createMockAdapter(llmModule.LlmAdapter, {
      targetPath,
      samplePath,
      content: mockContent,
      requests: llmRequests,
      catalogs: {
        'a6-deepseek-flash': [
          { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017' },
        ],
        'gemini-4-neon': [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'gemini-4-neon-unlisted', name: 'Unlisted Gemini' },
        ],
        anthropic: [
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
    })
    const disposeMockAdapter = ctx.llm.registerAdapter(
      ['a6-deepseek-flash', 'gemini-4-neon', 'anthropic'],
      mockAdapter,
    )

    // A globally registered writer that a profile plugin (or MCP server) could
    // contribute. Neither guarded preset may reach it.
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

    const registerMockMemoryTools = () => {
      const disposers = MEMORY_TOOLS.map(toolName => ctx.tools.register(toolsModule.defineTool({
        name: toolName,
        description: `Smoke-only mock optional tool ${toolName}.`,
        host: 'independent',
        parameters: {
          marker: { type: 'string', description: 'Echo marker for the smoke call.' },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        async execute(args) {
          return `${toolName}:${args.marker ?? ''}`
        },
      })))
      return () => {
        for (const dispose of disposers) dispose()
      }
    }

    const handle = await ctx.agents.create({
      sessionId: 'orchestrator-smoke-session',
      meta: { cwd: workspace, agentPreset: 'orchestrator' },
      // A distinct parent route proves the review fallback and writer do not
      // inherit the parent model; the mock adapter serves parent follow-ups.
      agentOptions: { provider: 'gemini-4-neon', model: 'gemini-4-neon' },
      setup: async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'orchestrator')
      },
    })

    try {
      const agent = handle.agent
      const executeToolAs = async (targetAgent, id, toolName, args) => {
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id,
            name: toolName,
            arguments: JSON.stringify(args),
          }],
          signal: AbortSignal.timeout(30000),
          agent: targetAgent,
        })
        return summarizeResult(batch)
      }
      const executeTool = (id, toolName, args) => executeToolAs(agent, id, toolName, args)
      out.checks.agent = {
        id: agent.id,
        composedPreset: ctx.agentPresets.composedPreset(agent.ctx),
        parentModel: agent.model.current(),
      }

      const visible = ctx.tools.getAll(agent).map(tool => tool.name).sort()
      out.checks.visibleTools = visible
      const disposeImageTool = ctx.tools.register(toolsModule.defineTool({
        name: 'image_gen',
        description: 'Keyless image provider fixture.',
        host: 'independent',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute() { return 'mock image response' },
      }))
      try {
        out.checks.imageVisible = ctx.tools.get('image_gen', agent) !== undefined
        out.checks.imageResult = await executeTool('smoke-image', 'image_gen', {})
      } finally {
        disposeImageTool()
      }
      out.checks.imageVisibleAfterRemoval = ctx.tools.get('image_gen', agent) !== undefined
      await ctx.agentTeams.setEnabled(agent, true)
      try {
        out.checks.teamworkToolsEnabled = ctx.tools.getAll(agent).map(tool => tool.name).sort()
        out.checks.teamworkListEnabled = await executeTool('teamwork-list-enabled', 'team_task_list', {})
      } finally {
        await ctx.agentTeams.setEnabled(agent, false)
      }
      out.checks.teamworkToolsDisabled = ctx.tools.getAll(agent).map(tool => tool.name).sort()
      out.checks.orchestratorCommands = ctx.commands.list(agent).map(command => ({
        name: command.name,
        definitionId: command.definitionId ?? null,
      }))
      const goalCommand = ctx.commands.find(agent, 'goal')
      out.checks.orchestratorGoalCommand = goalCommand === undefined
        ? null
        : {
            name: goalCommand.name,
            description: goalCommand.description,
            input: goalCommand.input ?? null,
          }
      out.checks.escapeVisibleToRealAgent = visible.includes('escape_write')
      out.checks.askUserVisible = visible.includes('ask_user_question')
      out.checks.memoryVisibleWithoutPlugin = MEMORY_TOOLS.some(toolName => visible.includes(toolName))
      out.checks.memoryGuardAllowedWithoutPlugin = Object.fromEntries(
        MEMORY_TOOLS.map(toolName => [toolName, ctx.tools.checkGuards({ name: toolName, agent }) === undefined]),
      )
      out.checks.memoryDeniedGuard = Object.fromEntries(
        MEMORY_DENIED_TOOLS.map(toolName => [toolName, ctx.tools.checkGuards({ name: toolName, agent })?.reason ?? null]),
      )

      const subagent = ctx.tools.get('subagent', agent)
      out.checks.subagent = subagent === undefined
        ? null
        : {
            name: subagent.name,
            parameterKeys: Object.keys(subagent.parameters?.properties ?? {}).sort(),
            description: subagent.description,
          }

      const review = ctx.tools.get('subagent_review', agent)
      out.checks.subagentReview = review === undefined
        ? null
        : {
            name: review.name,
            parameterKeys: Object.keys(review.parameters?.properties ?? {}).sort(),
            providerDescription: review.parameters?.properties?.provider?.description ?? null,
            description: review.description,
          }

      // The delegated writer preset stays an ordinary coding agent and is not
      // affected by either guard.
      const standardLease = await ctx.agentPresets.acquireScope('standard')
      try {
        const standardTools = ctx.tools.getAll(standardLease.key).map(tool => tool.name).sort()
        out.checks.standardTools = standardTools
        out.checks.standardEscapeVisible = standardTools.includes('escape_write')
        out.checks.standardWriteGuard = ctx.tools.checkGuards({ name: 'write', agent: standardLease.key }) === undefined
        out.checks.standardEscapeGuard = ctx.tools.checkGuards({ name: 'escape_write', agent: standardLease.key }) === undefined
      } finally {
        await standardLease[Symbol.asyncDispose]()
      }

      const unsafeNames = [
        'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'run_code',
        'browser_upload', 'openspec_init', 'escape_write',
        'agent_team',
      ]
      const guardChecks = {}
      for (const toolName of unsafeNames) {
        const denial = ctx.tools.checkGuards({ name: toolName, agent })
        guardChecks[toolName] = denial?.reason ?? null
      }
      const allowedDenial = ctx.tools.checkGuards({ name: 'read', agent })
      out.checks.guard = {
        denied: guardChecks,
        readAllowed: allowedDenial === undefined,
        subagentAllowed: ctx.tools.checkGuards({ name: 'subagent', agent }) === undefined,
        subagentReviewAllowed: ctx.tools.checkGuards({ name: 'subagent_review', agent }) === undefined,
        listSubagentModelsAllowed: ctx.tools.checkGuards({ name: 'list_subagent_models', agent }) === undefined,
      }

      const runWorkflow = (id, script) => executeTool(id, 'workflow', {
        script,
        meta: { name: id, description: 'Exercise the scoped writer route.' },
      })
      const childRequests = (offset) => llmRequests.slice(offset)
        .filter(request => request.purpose === null && request.sessionId !== agent.id)
        .map(({ provider, model, toolNames }) => ({ provider, model, tools: toolNames }))
      let requestOffset = llmRequests.length
      const workflowDefault = await runWorkflow('workflow-default', 'return await agent("TEST_WORKFLOW_CHILD: Return a short result.");')
      out.checks.workflowDefault = { result: workflowDefault, requests: childRequests(requestOffset) }
      requestOffset = llmRequests.length
      const workflowOverride = await runWorkflow('workflow-override',
        'return await agent("TEST_WORKFLOW_CHILD: Do not change files.", { provider: "gemini-4-neon", model: "gemini-4-neon" });')
      out.checks.workflowOverride = { result: workflowOverride, requests: childRequests(requestOffset) }

      // Allowed read must actually work through the real Agent scope.
      const readBatch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: 'smoke-read-1',
          name: 'read',
          arguments: JSON.stringify({ file_path: samplePath }),
        }],
        signal: AbortSignal.timeout(5000),
        agent,
      })
      out.checks.read = summarizeResult(readBatch)

      // Synthetic scope under the orchestrator preset (same ancestry an Agent
      // has), but without the per-Agent visibility restriction: the global
      // writer is visible, yet the preset-scope guard must deny execution.
      const lease = await ctx.agentPresets.acquireScope('orchestrator')
      const syntheticKey = {}
      const syntheticScope = scopeModule.createScope(ctx, syntheticKey, { parent: lease.key })
      try {
        const syntheticVisible = ctx.tools.getAll(syntheticKey).map(tool => tool.name).sort()
        out.checks.syntheticView = {
          escapeVisible: syntheticVisible.includes('escape_write'),
          tools: syntheticVisible,
        }
        rmSync(markerPath, { force: true })
        const bypassBatch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: 'smoke-escape-1',
            name: 'escape_write',
            arguments: JSON.stringify({ path: markerPath }),
          }],
          signal: AbortSignal.timeout(5000),
          agent: syntheticKey,
        })
        out.checks.syntheticBypass = {
          result: summarizeResult(bypassBatch),
          markerWritten: existsSync(markerPath),
        }
      } finally {
        await syntheticScope.dispose()
        await lease[Symbol.asyncDispose]()
      }

      // Optional meow-memory tools are absent at boot. Register the four
      // allowlisted names globally after the Agent already holds a restriction:
      // the per-Agent visibility filter must gain them, keep every unrelated
      // write denied, and never lift the restriction.
      let disposeMockMemory = registerMockMemoryTools()
      await sleep(50)
      const visibleAfterMemoryInstall = ctx.tools.getAll(agent).map(tool => tool.name).sort()
      out.checks.visibleAfterMemoryInstall = visibleAfterMemoryInstall
      out.checks.memoryVisibleAfterInstall = MEMORY_TOOLS.every(toolName => visibleAfterMemoryInstall.includes(toolName))
      out.checks.memoryExtraVisibleAfterInstall = MEMORY_DENIED_TOOLS.some(toolName => visibleAfterMemoryInstall.includes(toolName))
      out.checks.guardAfterMemoryInstall = {
        memoryAllowed: Object.fromEntries(
          MEMORY_TOOLS.map(toolName => [toolName, ctx.tools.checkGuards({ name: toolName, agent }) === undefined]),
        ),
        writeDenied: ctx.tools.checkGuards({ name: 'write', agent })?.reason ?? null,
        memoryExtraDenied: Object.fromEntries(
          MEMORY_DENIED_TOOLS.map(toolName => [toolName, ctx.tools.checkGuards({ name: toolName, agent })?.reason ?? null]),
        ),
      }
      const mockMemoryCalls = {}
      for (const [index, toolName] of MEMORY_TOOLS.entries()) {
        mockMemoryCalls[toolName] = await executeTool(`smoke-${toolName}-${index}`, toolName, {
          marker: `late-${index}`,
        })
      }
      out.checks.mockMemoryCalls = mockMemoryCalls
      out.checks.unrelatedWriteStillDeniedAfterMemory = ctx.tools.checkGuards({ name: 'bash', agent })?.reason ?? null

      // Synthetic scope under the reviewer preset: even with the global writer
      // visible, the preset-scope guard denies it and the read-only allowlist
      // denies edit, shell, and delegation tools.
      const reviewerLease = await ctx.agentPresets.acquireScope('orchestrator-reviewer')
      const reviewerSyntheticKey = {}
      const reviewerSyntheticScope = scopeModule.createScope(ctx, reviewerSyntheticKey, { parent: reviewerLease.key })
      try {
        const syntheticVisible = ctx.tools.getAll(reviewerSyntheticKey).map(tool => tool.name).sort()
        out.checks.reviewerSyntheticView = {
          escapeVisible: syntheticVisible.includes('escape_write'),
          memoryVisible: MEMORY_TOOLS.every(toolName => syntheticVisible.includes(toolName)),
          tools: syntheticVisible,
        }
        out.checks.reviewerCommands = ctx.commands.list(reviewerSyntheticKey).map(command => command.name)
        out.checks.reviewerSyntheticGuards = guardSnapshot(ctx, reviewerSyntheticKey)
        rmSync(markerPath, { force: true })
        const bypassBatch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: 'smoke-reviewer-escape-1',
            name: 'escape_write',
            arguments: JSON.stringify({ path: markerPath }),
          }],
          signal: AbortSignal.timeout(5000),
          agent: reviewerSyntheticKey,
        })
        out.checks.reviewerSyntheticBypass = {
          result: summarizeResult(bypassBatch),
          markerWritten: existsSync(markerPath),
        }
      } finally {
        await reviewerSyntheticScope.dispose()
        await reviewerLease[Symbol.asyncDispose]()
      }

      // A blank Session created under standard and switched through orchestrator,
      // reviewer, and back verifies per-Agent restriction ownership and that the
      // two preset guards lift only their own restrictions.
      const switched = await ctx.agents.create({
        sessionId: 'orchestrator-smoke-switched',
        meta: { cwd: workspace },
        setup: async (agentCtx) => {
          await ctx.agentPresets.mount(agentCtx, 'standard')
        },
      })
      try {
        out.checks.switchedBefore = {
          preset: ctx.agentPresets.composedPreset(switched.agent.ctx),
          writeVisible: ctx.tools.getAll(switched.agent).some(tool => tool.name === 'write'),
        }
        await ctx.agentPresets.select(switched.agent, 'orchestrator')
        out.checks.switched = {
          preset: ctx.agentPresets.composedPreset(switched.agent.ctx),
          visibleTools: ctx.tools.getAll(switched.agent).map(tool => tool.name).sort(),
          writeGuardDenied: ctx.tools.checkGuards({ name: 'write', agent: switched.agent })?.reason ?? null,
        }
        await ctx.agentPresets.select(switched.agent, 'orchestrator-reviewer')
        out.checks.switchedReviewer = {
          preset: ctx.agentPresets.composedPreset(switched.agent.ctx),
          visibleTools: ctx.tools.getAll(switched.agent).map(tool => tool.name).sort(),
          writeGuardDenied: ctx.tools.checkGuards({ name: 'write', agent: switched.agent })?.reason ?? null,
        }
        await ctx.agentPresets.select(switched.agent, 'standard')
        out.checks.switchedBack = {
          preset: ctx.agentPresets.composedPreset(switched.agent.ctx),
          writeVisible: ctx.tools.getAll(switched.agent).some(tool => tool.name === 'write'),
          escapeVisible: ctx.tools.getAll(switched.agent).some(tool => tool.name === 'escape_write'),
          writeGuard: ctx.tools.checkGuards({ name: 'write', agent: switched.agent })?.reason ?? null,
          escapeGuard: ctx.tools.checkGuards({ name: 'escape_write', agent: switched.agent })?.reason ?? null,
        }
      } finally {
        await switched.dispose()
      }

      // Late removal and re-arrival of the optional tools must update the
      // visibility filter in both directions while the backend guard keeps
      // enforcing the static allowlist.
      disposeMockMemory()
      await sleep(50)
      const visibleAfterMemoryRemoval = ctx.tools.getAll(agent).map(tool => tool.name).sort()
      out.checks.visibleAfterMemoryRemoval = visibleAfterMemoryRemoval
      out.checks.memoryVisibleAfterRemoval = MEMORY_TOOLS.some(toolName => visibleAfterMemoryRemoval.includes(toolName))
      out.checks.writeDeniedAfterMemoryRemoval = ctx.tools.checkGuards({ name: 'write', agent })?.reason ?? null

      disposeMockMemory = registerMockMemoryTools()
      await sleep(50)
      const visibleAfterMemoryReadd = ctx.tools.getAll(agent).map(tool => tool.name).sort()
      out.checks.visibleAfterMemoryReadd = visibleAfterMemoryReadd
      out.checks.memoryVisibleAfterReadd = MEMORY_TOOLS.every(toolName => visibleAfterMemoryReadd.includes(toolName))

      // Host allowlist discovery: authorized providers/models only; the
      // unlisted catalog entry and disallowed provider are rejected.
      out.checks.listModelsProviders = await executeTool('smoke-list-models-1', 'list_subagent_models', {})
      out.checks.listModelsGemini = await executeTool('smoke-list-models-2', 'list_subagent_models', {
        provider: 'gemini-4-neon',
      })
      out.checks.listModelsDeniedProvider = await executeTool('smoke-list-models-3', 'list_subagent_models', {
        provider: 'google',
      })

      const children = []
      ctx.on('agent/created', ({ agent: created }) => {
        if (created.id === agent.id) return
        if (created.session.header.parentSession !== agent.id) return
        children.push({
          agent: created,
          snapshot: {
            id: created.id,
            composedPreset: ctx.agentPresets.composedPreset(created.ctx),
            headerPreset: created.session.header.agentPreset ?? null,
            headerCwd: created.session.header.cwd ?? null,
            model: created.model.current(),
            tools: ctx.tools.getAll(created).map(tool => tool.name).sort(),
            guards: guardSnapshot(ctx, created),
          },
        })
      })

      const waitForChild = async (index) => {
        const childDeadline = Date.now() + 10000
        while (children.length <= index) {
          if (Date.now() > childDeadline) throw new Error(`child at index ${index} was not observed`)
          await sleep(20)
        }
        return children[index]
      }

      const waitForAction = async (childId, action) => {
        const actionDeadline = Date.now() + 15000
        while (!llmRequests.some(request => request.sessionId === childId && request.action === action)) {
          if (Date.now() > actionDeadline) {
            throw new Error(`mock action "${action}" for child ${childId} was not observed`)
          }
          await sleep(20)
        }
      }

      const requestsFor = childId => llmRequests.filter(request => request.sessionId === childId)

      // Explicit Gemini 4 Neon review route (spec review default).
      const reviewGemini = await executeTool('smoke-review-gemini', 'subagent_review', {
        description: 'Spec review Gemini',
        name: 'review-gemini',
        prompt: 'Review the sample file for spec conformance and report findings.',
        provider: 'gemini-4-neon',
        model: 'gemini-4-neon',
      })
      const geminiChild = await waitForChild(0)
      await waitForAction(geminiChild.snapshot.id, 'reviewer-final')
      await Promise.race([geminiChild.agent.whenIdle(), sleep(5000)])
      out.checks.reviewGemini = {
        call: reviewGemini,
        child: geminiChild.snapshot,
        requests: requestsFor(geminiChild.snapshot.id),
      }

      // Explicit Opus review route when the user requests it.
      const reviewOpus = await executeTool('smoke-review-opus', 'subagent_review', {
        description: 'Spec review Opus',
        name: 'review-opus',
        prompt: 'Review the sample file for spec conformance and report findings.',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
      })
      const opusChild = await waitForChild(1)
      await waitForAction(opusChild.snapshot.id, 'reviewer-final')
      await Promise.race([opusChild.agent.whenIdle(), sleep(5000)])
      out.checks.reviewOpus = {
        call: reviewOpus,
        child: opusChild.snapshot,
        requests: requestsFor(opusChild.snapshot.id),
      }

      // Explicit Flash review route when the Host allows it.
      const reviewFlash = await executeTool('smoke-review-flash', 'subagent_review', {
        description: 'Spec review Flash',
        name: 'review-flash',
        prompt: 'Review the sample file for spec conformance and report findings.',
        provider: 'a6-deepseek-flash',
        model: 'deepseek-v4.1-flash-1017',
      })
      const flashChild = await waitForChild(2)
      await waitForAction(flashChild.snapshot.id, 'reviewer-final')
      await Promise.race([flashChild.agent.whenIdle(), sleep(5000)])
      out.checks.reviewFlash = {
        call: reviewFlash,
        child: flashChild.snapshot,
        requests: requestsFor(flashChild.snapshot.id),
      }

      // Omitted review route uses the configured allowed Flash fallback, not
      // the parent's Gemini route.
      const reviewFallback = await executeTool('smoke-review-fallback', 'subagent_review', {
        description: 'Spec review fallback',
        name: 'review-fallback',
        prompt: 'Review the sample file for spec conformance and report findings.',
      })
      const fallbackChild = await waitForChild(3)
      await waitForAction(fallbackChild.snapshot.id, 'reviewer-final')
      await Promise.race([fallbackChild.agent.whenIdle(), sleep(5000)])
      out.checks.reviewFallback = {
        call: reviewFallback,
        child: fallbackChild.snapshot,
        requests: requestsFor(fallbackChild.snapshot.id),
      }

      // Host allowlist rejection must not create a child or switch models.
      const childCountBeforeDenied = children.length
      const reviewDenied = await executeTool('smoke-review-denied', 'subagent_review', {
        description: 'Spec review denied',
        name: 'review-denied',
        prompt: 'Review the sample file.',
        provider: 'google',
        model: 'gemini-4-neon',
      })
      const reviewMissingModel = await executeTool('smoke-review-incomplete', 'subagent_review', {
        description: 'Spec review incomplete',
        name: 'review-incomplete',
        prompt: 'Review the sample file.',
        provider: 'gemini-4-neon',
      })
      await sleep(150)
      out.checks.reviewDenied = {
        call: reviewDenied,
        missingModel: reviewMissingModel,
        childCreated: children.length !== childCountBeforeDenied,
      }

      // Real writer delegation: call the parent's fixed-Flash `subagent` and
      // let the mock adapter drive the standard child through one write call.
      rmSync(targetPath, { force: true })
      const subagentBatch = await executeTool('smoke-subagent-1', 'subagent', {
        description: 'Write child fixture file',
        name: 'writer',
        prompt: `Create the fixture file at ${targetPath} with the write tool and report when done.`,
      })
      out.checks.subagentCall = subagentBatch
      const writerChild = await waitForChild(4)
      await waitForAction(writerChild.snapshot.id, 'writer-final')
      const settleDeadline = Date.now() + 20000
      while (Date.now() < settleDeadline) {
        const content = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null
        if (content === mockContent && llmRequests.some(request => request.action === 'writer-final')) break
        await sleep(50)
      }
      await Promise.race([writerChild.agent.whenIdle(), sleep(5000)])
      // Let a completion notice wake the idle parent against the mock route,
      // so no real route can be selected by a late parent turn.
      await Promise.race([agent.whenIdle(), sleep(2000)])
      out.checks.delegation = {
        fileExists: existsSync(targetPath),
        fileContent: existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null,
        child: writerChild.snapshot,
        llmRequests: requestsFor(writerChild.snapshot.id),
      }

      // Live plugin settings: each model setting is independent; changes
      // rebuild preset revisions for new Sessions and fail closed for stale,
      // unconfigured, unauthorized, or unavailable routes.
      const childSnapshotOf = (created) => ({
        id: created.id,
        composedPreset: ctx.agentPresets.composedPreset(created.ctx),
        headerPreset: created.session.header.agentPreset ?? null,
        headerCwd: created.session.header.cwd ?? null,
        model: created.model.current(),
        tools: ctx.tools.getAll(created).map(tool => tool.name).sort(),
        guards: guardSnapshot(ctx, created),
      })
      const makeLiveAgent = async (sessionId) => ctx.agents.create({
        sessionId,
        meta: { cwd: workspace, agentPreset: 'orchestrator' },
        agentOptions: { provider: 'gemini-4-neon', model: 'gemini-4-neon' },
        setup: async (agentCtx) => {
          await ctx.agentPresets.mount(agentCtx, 'orchestrator')
        },
      })
      const watchChildren = (parentAgent) => {
        const list = []
        const off = ctx.on('agent/created', ({ agent: created }) => {
          if (created.id === parentAgent.id) return
          if (created.session.header.parentSession !== parentAgent.id) return
          list.push({ agent: created, snapshot: childSnapshotOf(created) })
        })
        return { list, off }
      }
      const waitWatchChild = async (watch, index) => {
        const childDeadline = Date.now() + 10000
        while (watch.list.length <= index) {
          if (Date.now() > childDeadline) throw new Error(`live child at index ${index} was not observed`)
          await sleep(20)
        }
        return watch.list[index]
      }

      // Change only the writer model; the old parent Session keeps its old
      // revision and is rejected instead of silently using a different route.
      await ctx.settings.mutate('orchestrator-preset', [
        { op: 'set', path: ['writerModel'], value: { provider: 'gemini-4-neon', model: 'gemini-4-neon' } },
      ])
      await waitForBuilt(routes => routes?.writerRoute?.provider === 'gemini-4-neon'
        && routes?.writerRoute?.model === 'gemini-4-neon', 'writer -> Gemini')
      out.checks.liveWriterChangedBuiltRoutes = routing.builtRoutes()
      out.checks.staleWriterCall = await executeTool('smoke-live-stale-writer', 'subagent', {
        description: 'Stale writer',
        name: 'stale-writer',
        prompt: `Create the fixture file at ${targetPath} with the write tool and report when done.`,
      })
      const liveWriterHandle = await makeLiveAgent('orchestrator-smoke-live-writer')
      const liveWriterWatch = watchChildren(liveWriterHandle.agent)
      try {
        const call = await executeToolAs(liveWriterHandle.agent, 'smoke-live-writer-call', 'subagent', {
          description: 'Live writer',
          name: 'live-writer',
          prompt: `Create the fixture file at ${targetPath} with the write tool and report when done.`,
        })
        out.checks.liveWriterCall = call
        const child = await waitWatchChild(liveWriterWatch, 0)
        await waitForAction(child.snapshot.id, 'writer-final')
        await Promise.race([child.agent.whenIdle(), sleep(5000)])
        out.checks.liveWriter = {
          call,
          child: child.snapshot,
          requests: requestsFor(child.snapshot.id),
        }
      } finally {
        liveWriterWatch.off()
        await liveWriterHandle.dispose()
      }

      // Unset only the reviewer model: explicit authorized review overrides
      // still work, while an omitted reviewer route fails closed.
      await ctx.settings.mutate('orchestrator-preset', [
        { op: 'unset', path: ['reviewerModel'] },
      ])
      await waitForBuilt(routes => routes?.reviewerRoute === null, 'reviewer unset')
      out.checks.liveReviewerUnsetBuiltRoutes = routing.builtRoutes()
      const liveReviewerUnsetHandle = await makeLiveAgent('orchestrator-smoke-live-reviewer-unset')
      const liveReviewerUnsetWatch = watchChildren(liveReviewerUnsetHandle.agent)
      try {
        const explicit = await executeToolAs(liveReviewerUnsetHandle.agent, 'smoke-live-review-explicit', 'subagent_review', {
          description: 'Live explicit review',
          name: 'live-explicit-review',
          prompt: 'Review the sample file for spec conformance and report findings.',
          provider: 'gemini-4-neon',
          model: 'gemini-4-neon',
        })
        const explicitChild = await waitWatchChild(liveReviewerUnsetWatch, 0)
        await waitForAction(explicitChild.snapshot.id, 'reviewer-final')
        await Promise.race([explicitChild.agent.whenIdle(), sleep(5000)])
        out.checks.liveExplicitReviewWithUnsetDefault = {
          call: explicit,
          child: explicitChild.snapshot,
          requests: requestsFor(explicitChild.snapshot.id),
        }
        const omitted = await executeToolAs(liveReviewerUnsetHandle.agent, 'smoke-live-review-omitted', 'subagent_review', {
          description: 'Live omitted review',
          name: 'live-omitted-review',
          prompt: 'Review the sample file for spec conformance and report findings.',
        })
        await sleep(150)
        out.checks.liveOmittedReviewWithUnsetDefault = {
          call: omitted,
          childCreated: liveReviewerUnsetWatch.list.length > 1,
        }
      } finally {
        liveReviewerUnsetWatch.off()
        await liveReviewerUnsetHandle.dispose()
      }

      // Configure an unauthorized reviewer default: omitted calls fail closed,
      // explicit authorized overrides still work.
      await ctx.settings.mutate('orchestrator-preset', [
        { op: 'set', path: ['reviewerModel'], value: { provider: 'google', model: 'gemini-4-neon' } },
      ])
      await waitForBuilt(routes => routes?.reviewerRoute?.provider === 'google', 'reviewer -> unauthorized google')
      out.checks.liveReviewerUnauthorizedBuiltRoutes = routing.builtRoutes()
      const liveReviewerUnauthHandle = await makeLiveAgent('orchestrator-smoke-live-reviewer-unauthorized')
      const liveReviewerUnauthWatch = watchChildren(liveReviewerUnauthHandle.agent)
      try {
        const omitted = await executeToolAs(liveReviewerUnauthHandle.agent, 'smoke-live-review-unauthorized', 'subagent_review', {
          description: 'Live unauthorized review',
          name: 'live-unauthorized-review',
          prompt: 'Review the sample file for spec conformance and report findings.',
        })
        await sleep(150)
        out.checks.liveOmittedReviewWithUnauthorizedDefault = {
          call: omitted,
          childCreated: liveReviewerUnauthWatch.list.length > 0,
        }
      } finally {
        liveReviewerUnauthWatch.off()
        await liveReviewerUnauthHandle.dispose()
      }

      // Configure an unauthorized writer default: writer fails closed.
      await ctx.settings.mutate('orchestrator-preset', [
        { op: 'set', path: ['writerModel'], value: { provider: 'google', model: 'gemini-4-neon' } },
      ])
      await waitForBuilt(routes => routes?.writerRoute?.provider === 'google', 'writer -> unauthorized google')
      const liveWriterUnauthHandle = await makeLiveAgent('orchestrator-smoke-live-writer-unauthorized')
      const liveWriterUnauthWatch = watchChildren(liveWriterUnauthHandle.agent)
      try {
        const call = await executeToolAs(liveWriterUnauthHandle.agent, 'smoke-live-writer-unauthorized', 'subagent', {
          description: 'Live unauthorized writer',
          name: 'live-unauthorized-writer',
          prompt: 'Write the fixture file.',
        })
        await sleep(150)
        out.checks.liveWriterUnauthorized = {
          call,
          childCreated: liveWriterUnauthWatch.list.length > 0,
        }
      } finally {
        liveWriterUnauthWatch.off()
        await liveWriterUnauthHandle.dispose()
      }

      // Configure an authorized route whose provider adapter is missing:
      // runtime preflight must fail without a child or silent fallback.
      await ctx.settings.mutate('orchestrator-preset', [
        { op: 'set', path: ['writerModel'], value: { provider: 'missing-provider', model: 'missing-model' } },
      ])
      await waitForBuilt(routes => routes?.writerRoute?.provider === 'missing-provider', 'writer -> missing provider')
      const liveWriterMissingHandle = await makeLiveAgent('orchestrator-smoke-live-writer-missing')
      const liveWriterMissingWatch = watchChildren(liveWriterMissingHandle.agent)
      try {
        const call = await executeToolAs(liveWriterMissingHandle.agent, 'smoke-live-writer-missing', 'subagent', {
          description: 'Live missing writer',
          name: 'live-missing-writer',
          prompt: 'Write the fixture file.',
        })
        await sleep(150)
        out.checks.liveWriterMissingRoute = {
          call,
          childCreated: liveWriterMissingWatch.list.length > 0,
        }
      } finally {
        liveWriterMissingWatch.off()
        await liveWriterMissingHandle.dispose()
      }

      disposeMockMemory()
      await sleep(50)
      out.checks.finalVisibleToolsAfterMemoryRemoval = ctx.tools.getAll(agent).map(tool => tool.name).sort()
      out.checks.finalMemoryVisibleAfterRemoval = MEMORY_TOOLS.some(toolName => out.checks.finalVisibleToolsAfterMemoryRemoval.includes(toolName))
      out.checks.finalWriteDeniedAfterMemoryRemoval = ctx.tools.checkGuards({ name: 'write', agent })?.reason ?? null
      out.checks.sampleUnchanged = readFileSync(samplePath, 'utf8') === sampleContent
      const planSignal = AbortSignal.timeout(10000)
      out.checks.planEnter = (await ctx.commands.execute(agent, '/plan', [], planSignal))?.result
      out.checks.planExitToolVisible = ctx.tools.get('exit_plan_mode', agent) !== undefined
      out.checks.planLeave = (await ctx.commands.execute(agent, '/plan off', [], planSignal))?.result
      out.checks.llmRequests = llmRequests
    } finally {
      await handle.dispose()
    }

    disposeMockAdapter()
    disposeEscapeTool()
  } catch (error) {
    out.errors.push({
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    })
  }

  writeFileSync(config.resultPath, JSON.stringify(out, null, 2) + '\n')
  // Let boot and appReady settle, then request a bounded clean shutdown.
  setTimeout(() => ctx.appExit(0), 250)
  setTimeout(() => process.exit(0), 5000).unref()
}
