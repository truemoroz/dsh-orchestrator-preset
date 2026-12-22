/**
 * Dependency-free preset metadata and declarations for the Orchestrator
 * bundle. Kept separate from the host plugin entry so pure preset/config
 * checks can load it without the runtime schemastery peer dependency.
 */

/** Stable preset id stored in Session headers and selected by the Web GUI. */
export const PRESET_ID = 'orchestrator'

/** Preset id of the read-only review child used by `subagent_review`. */
export const REVIEWER_PRESET_ID = 'orchestrator-reviewer'

/** English display names for the preset picker; ids and ordering are unchanged. */
export const PRESET_NAMES = Object.freeze({
  orchestrator: 'Orchestrator',
  reviewer: 'Orchestrator: review',
})

const GUARD_URL = new URL('./guard.js', import.meta.url).href
const ROUTE_GUARD_URL = new URL('./route-guard.js', import.meta.url).href
const REVIEWER_GUARD_URL = new URL('./reviewer-guard.js', import.meta.url).href
const WORKFLOW_SUBAGENTS_URL = new URL('./workflow-subagents.js', import.meta.url).href

/** English picker description for the Orchestrator preset. */
export const ORCHESTRATOR_DESCRIPTION = 'Reads and searches the repository and delegates changes to a standard coding subagent. Authorized reviews run through a read-only reviewer subagent.'

/** English picker description for the read-only reviewer preset. */
export const REVIEWER_DESCRIPTION = 'Read-only reviewer subagent: reads the repository and returns findings without editing files, running shell commands, or delegating.'

export const PERSONA_PREFIX = [
  'You are an orchestrator agent powered by the {{model}} model.',
  'Read, search, and delegate; never edit files or run commands.',
  'Delegate code changes to subagent with a self-contained task, keep working, and verify the result.',
  'Do not ask routine questions or request confirmation for well-specified tasks; use reasonable defaults.',
  'Do not call subagent_review unless the user or an applicable spec rule authorizes review.',
  'For authorized reviews, use the configured reviewer model unless the user requests a specific authorized model; pass explicit provider and model only for such an override, check list_subagent_models when needed, and never switch models silently.',
  'The workflow tool obeys the configured writer model like every other delegation. It does not authorize reviews and does not grant per-child route or provider overrides.',
].join(' ')

export const REVIEWER_PERSONA_PREFIX = [
  'You are a read-only reviewer agent powered by the {{model}} model.',
  'Use read, read_image, glob, and grep only; never edit files, run commands, or delegate.',
  'Inspect the requested scope and report concrete findings with file path, line, severity, evidence, and a suggested fix; state explicitly when no issues are found.',
  'Do not ask questions; return a concise review to the delegating agent.',
].join(' ')

/**
 * Normalize a configured route object to a detached `{provider, model}` pair.
 * @param value - raw volatile or plain config value.
 * @returns a complete route, or undefined when either field is missing/empty.
 */
export function parseModelRoute(value) {
  if (typeof value !== 'object' || value === null) return undefined
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  return provider.length > 0 && model.length > 0 ? { provider, model } : undefined
}

/**
 * Compare two optional routes by exact provider and model.
 * @param left - first route.
 * @param right - second route.
 * @returns whether both are absent or name the same route.
 */
export function sameModelRoute(left, right) {
  if (left === undefined || left === null) return right === undefined || right === null
  if (right === undefined || right === null) return false
  return left.provider === right.provider && left.model === right.model
}

function compactionRows() {
  return [
    {
      id: 'compaction-basic',
      name: '@deepseek-ai/dsh-compaction-basic',
    },
    {
      id: 'command-compact',
      name: '@deepseek-ai/dsh-command-compact',
    },
    {
      id: 'tool-result-pruner',
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
      config: {
        thresholdChars: 8192,
        headChars: 4096,
        tailChars: 1024,
      },
    },
  ]
}

/**
 * Build the registry declaration for the Orchestrator preset.
 * @param routes - configured writer/reviewer routes baked into this revision.
 * @param routes.writerRoute - writer route, or undefined to leave it unconfigured.
 * @param routes.reviewerRoute - reviewer default route, or undefined to leave it unconfigured.
 * @returns `{ id, name, description, order, plugins }` accepted by `agentPresets.register`.
 */
export function presetDefinition(routes = {}) {
  const writerRoute = parseModelRoute(routes.writerRoute)
  const reviewerRoute = parseModelRoute(routes.reviewerRoute)
  return {
    id: PRESET_ID,
    name: PRESET_NAMES.orchestrator,
    description: ORCHESTRATOR_DESCRIPTION,
    order: 6,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          prefix: PERSONA_PREFIX,
        },
      },
      {
        id: 'agent-instructions',
        name: '@deepseek-ai/dsh-agent-instructions',
        config: {
          maxBytes: 65536,
        },
      },
      {
        id: 'tool-fs',
        name: '@deepseek-ai/dsh-tool-fs',
        config: {
          read: true,
          readImage: true,
          write: false,
          edit: false,
          applyPatch: false,
        },
      },
      {
        id: 'tool-fs-search',
        name: '@deepseek-ai/dsh-tool-fs-search',
        config: {
          sampleOverCapGlobResults: false,
        },
      },
      {
        id: 'tool-subagent-control',
        name: '@deepseek-ai/dsh-tool-subagent-control',
        config: {
          interrupt: true,
        },
      },
      {
        id: 'tool-subagent',
        name: '@deepseek-ai/dsh-tool-subagent',
        config: {
          provider: 'spawn',
          toolName: 'subagent',
          agentPreset: 'standard',
          ...writerRoute === undefined ? {} : { agentOptions: { ...writerRoute } },
        },
      },
      {
        id: 'tool-subagent-review',
        name: '@deepseek-ai/dsh-tool-subagent',
        config: {
          provider: 'spawn',
          toolName: 'subagent_review',
          agentPreset: REVIEWER_PRESET_ID,
          modelSelection: true,
          modelDiscovery: true,
          ...reviewerRoute === undefined ? {} : { agentOptions: { ...reviewerRoute } },
        },
      },
      {
        id: 'delegation-workflow',
        name: 'cordis:group',
        group: true,
        isolate: {
          workflowEngine: true,
          orchestratorWorkflowHostSubagents: true,
        },
        config: [
          {
            id: 'orchestrator-workflow-host-subagents',
            name: new URL('./workflow-host-subagents.js', import.meta.url).href,
          },
          {
            id: 'delegation-workflow-subagents',
            name: 'cordis:group',
            group: true,
            isolate: {
              subagents: true,
            },
            config: [
              {
                id: 'orchestrator-workflow-subagents',
                name: WORKFLOW_SUBAGENTS_URL,
                config: {
                  writerRoute: writerRoute ?? null,
                },
              },
              {
                id: 'workflow-ptc',
                name: '@deepseek-ai/dsh-workflow-ptc',
                config: {
                  provider: 'spawn',
                },
              },
            ],
          },
          {
            id: 'tool-workflow',
            name: '@deepseek-ai/dsh-tool-workflow',
          },
        ],
      },
      {
        id: 'tool-todo',
        name: '@deepseek-ai/dsh-tool-todo',
        config: {
          allowParallelInProgress: true,
        },
      },
      {
        id: 'command-goal',
        name: '@deepseek-ai/dsh-command-goal',
      },
      { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
      { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
      { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
      { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
      { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
      { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
      {
        id: 'tool-web',
        name: '@deepseek-ai/dsh-tool-web',
        config: { fetch: true, searchTimeoutMs: 60000 },
      },
      {
        id: 'planning',
        name: 'cordis:group',
        group: true,
        isolate: { planMode: true },
        config: [
          {
            id: 'plan-mode',
            name: '@deepseek-ai/dsh-plan-mode',
            config: {
              section: [
                'Stay in plan mode until the user approves a plan through exit_plan_mode or switches the session mode. Conversational agreement is feedback, not approval.',
                'Use non-mutating inspection to prepare the plan. Do not carry out changes, delegate implementation, or run workflow while planning. Do not use todo_write to track planning.',
                'Resolve discoverable facts by inspection. Ask questions only for decisions the user owns or material ambiguities you cannot resolve.',
                'Include scope, implementation decisions, edge cases, tests, and acceptance criteria. Submit the full Markdown plan, beginning with a # heading, as the only tool call in that response via exit_plan_mode.',
                'If review is rejected, incorporate the feedback and present the revised plan. If review is unavailable or cancelled, stay in plan mode and ask the user to switch modes manually.',
              ].join('\n\n'),
            },
          },
        ],
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: {
          compaction: true,
          toolResultPruner: true,
        },
        config: compactionRows(),
      },
      {
        id: 'orchestrator-guard',
        name: GUARD_URL,
      },
      {
        id: 'orchestrator-routing-guard',
        name: ROUTE_GUARD_URL,
        config: {
          writerRoute: writerRoute ?? null,
          reviewerRoute: reviewerRoute ?? null,
        },
      },
    ],
  }
}

/**
 * Build the registry declaration for the read-only review child preset.
 * @returns `{ id, name, description, order, plugins }` accepted by `agentPresets.register`.
 */
export function reviewerPresetDefinition() {
  return {
    id: REVIEWER_PRESET_ID,
    name: PRESET_NAMES.reviewer,
    description: REVIEWER_DESCRIPTION,
    order: 7,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          prefix: REVIEWER_PERSONA_PREFIX,
        },
      },
      {
        id: 'agent-instructions',
        name: '@deepseek-ai/dsh-agent-instructions',
        config: {
          maxBytes: 65536,
        },
      },
      {
        id: 'tool-fs',
        name: '@deepseek-ai/dsh-tool-fs',
        config: {
          read: true,
          readImage: true,
          write: false,
          edit: false,
          applyPatch: false,
        },
      },
      {
        id: 'tool-fs-search',
        name: '@deepseek-ai/dsh-tool-fs-search',
        config: {
          sampleOverCapGlobResults: false,
        },
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: {
          compaction: true,
          toolResultPruner: true,
        },
        config: compactionRows(),
      },
      {
        id: 'orchestrator-reviewer-guard',
        name: REVIEWER_GUARD_URL,
      },
    ],
  }
}
