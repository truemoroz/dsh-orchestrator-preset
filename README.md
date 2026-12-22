# Orchestrator for DeepSeek Harness

Orchestrator separates coordination, coding, and review. The main agent reads and searches the workspace, then delegates edits to a coding subagent. Choose the coding and review models independently. The reviewer cannot edit files, run commands, or delegate. This is an unofficial community plugin.

## Install and configure

This release targets DSH Web **0.3.0-rc.1**. Install the package archive as a bundle in your existing Web profile:

```sh
dsh plugin --profile web add ./dsh-orchestrator-preset-0.7.1.tgz
```

Use your actual profile name if it is not `web`. If the plugin manager requests a restart, restart DSH Web. Open **Plugins → Installed plugins → dsh-orchestrator-preset** and choose the **Writer model** and **Reviewer model**. Choose routes that your DSH host has configured and authorized for subagents. This package does not configure API keys or add model providers.

- **Writer model** is required for coding delegation. Both `subagent` and `workflow` use this route; neither can select a different child route.
- **Reviewer model** is the default for `subagent_review`. An explicit pair of provider and model still selects an authorized route for that call. The plugin does not trigger code review automatically.

The bundle does not ship deployment-specific model routes. On upgrade from 0.3.0, configure both choices before relying on delegation. An unconfigured or unauthorized route is reported as an error, not silently replaced with the main model. Start a new session after changing a route; an already running session with a stale route rejects that delegation rather than changing models mid-session.

## Use Orchestrator

Choose **Orchestrator** when starting a session. Give it a coding task as usual; you do not need to tell it to invoke a subagent. The coding subagent runs in **Standard mode** and can edit only within DSH's applicable access policy. The coordinator itself cannot run a shell or write source files through its tools. **Orchestrator: review** can also be selected directly for read-only work.

To choose Orchestrator for new tasks, go to **Settings → Agent presets → Orchestrator → Set as new task default**. Installing the plugin does not change that setting. The preset IDs remain `orchestrator` and `orchestrator-reviewer` across the English rename, and the bundle does not replace Standard mode.

For a multi-agent task, say “Use workflow to assign each module to a separate agent, then combine the results.” The coordinator calls the native `workflow` tool; there is no `/workflow` command. Workflow children use the configured Writer model and Standard mode. For one or two independent assignments, use ordinary delegation.

Use `/plan` to ask for a plan before approving implementation, or `/goal` to manage a long-running objective. The coordinator can also manage goals through the native goal tools. It can inspect and stop background jobs, interrupt an active subagent, load skills, present files, ask structured questions, manage scheduled tasks, and use Web search or fetch when the host provides them. The reviewer does not receive these tools.

If meow-memory is installed, Orchestrator can search, read, add, and update memories through its four dedicated tools. It does not gain direct database access, and the reviewer does not receive memory tools.

Orchestrator can generate image attachments with `image_gen` when the host registers it. The bundle does not install an image provider or add the tool to the reviewer.

If the optional Agent Teams plugin is installed, Orchestrator also coordinates shared board tasks through `team_task_create`, `team_task_list`, `team_task_get`, and `team_task_update`. These four tools follow the same optional rule as memory: they enter the coordinator's visible tool set only while the provider is installed, and the execution allowlist permits them even when they are absent or when the team tools are disabled for one Agent. Turning the team tools off for an Agent hides them from that session without lifting the Orchestrator tool restriction. Without the provider, the coordinator keeps its base tools and the four names are simply absent from its model-visible set.

## Verification and limits

The host enforces the tool allowlists when tools run, including globally registered tools. These allowlists are not an operating-system sandbox; they complement DSH's own file and approval policies. Review is based on filesystem reads and search, not shell or Git commands.

The repository includes keyless tests for preset registration, model settings, route enforcement, delegation, and optional memory tools. The model routes in those tests use local mock adapters; the tests do not validate your provider credentials or external API availability.

To run the loader smoke test, set `DSH_RUNTIME_ROOT` to your DSH installation directory (the directory containing `node_modules`) and run `node tests/run-smoke.mjs`. To exercise the real meow-memory plugin with a throwaway database, also set `MEOW_MEMORY_TARBALL` to a compatible package archive and run `node tests/run-memory-smoke.mjs`.
