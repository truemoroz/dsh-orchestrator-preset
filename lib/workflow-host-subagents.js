/** Bind the stock workflow adapter to the preset's host subagent service. */
export const name = 'orchestrator-workflow-host-subagents'

export const inject = ['subagents']

export function apply(ctx) {
  ctx.provide('orchestratorWorkflowHostSubagents', {
    getProvider: name => ctx.subagents.getProvider(name),
    startActivation: spec => ctx.subagents.startActivation(spec),
  })
}
