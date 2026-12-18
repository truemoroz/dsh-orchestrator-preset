/**
 * dsh-orchestrator-preset Web settings card.
 *
 * Exposes two independent model settings (`writerModel`, `reviewerModel`) on
 * the Plugins page. Choices come from the Host model catalog and are filtered
 * to the Host subagent model-selection allowlist when that setting is enabled.
 * Each select saves its own field through the shared configuration form; the
 * host plugin rebuilds preset revisions for new Sessions after the change.
 */
window.__ModuleLoader__.load({
  id: 'dsh-orchestrator-preset',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')

    const ORCHESTRATOR_NS = 'orchestrator-preset'
    const HOST_SELECTION_NS = 'subagent-model-selection-settings'

    function isRoute(value) {
      return typeof value === 'object' && value !== null
        && typeof value.provider === 'string' && value.provider.length > 0
        && typeof value.model === 'string' && value.model.length > 0
    }

    function routeKey(route) {
      return JSON.stringify([route.provider, route.model])
    }

    function parseRouteKey(key) {
      if (typeof key !== 'string' || key.length === 0) return undefined
      try {
        const parsed = JSON.parse(key)
        return Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string'
          && parsed[0].length > 0 && parsed[1].length > 0
          ? { provider: parsed[0], model: parsed[1] }
          : undefined
      } catch (_error) {
        return undefined
      }
    }

    function createStore(initial) {
      let snapshot = initial
      const listeners = new Set()
      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set: (next) => {
          snapshot = next
          for (const listener of [...listeners]) listener()
        },
      }
    }

    function collectRoutes(groups) {
      const routes = []
      for (const group of groups ?? []) {
        if (typeof group?.id !== 'string' || !Array.isArray(group.models)) continue
        for (const model of group.models) {
          if (typeof model?.id !== 'string' || model.id.length === 0) continue
          routes.push({
            provider: group.id,
            model: model.id,
            providerName: typeof group.name === 'string' && group.name.length > 0 ? group.name : group.id,
            modelName: typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id,
          })
        }
      }
      return routes
    }

    function allowedRouteKeys(hostSnapshot) {
      if (hostSnapshot?.status !== 'ready') return undefined
      const value = hostSnapshot.value
      if (value === null || typeof value !== 'object' || value.enabled !== true || !Array.isArray(value.allowedModels)) return undefined
      return new Set(value.allowedModels.filter(isRoute).map(routeKey))
    }

    function OrchestratorCard(props) {
      const state = props.useOrchestratorCard(snapshot => snapshot)
      if (props.view === 'summary') {
        return 'Configure the writer and read-only reviewer models for the Orchestrator preset.'
      }
      const disabled = state.status !== 'ready' || !state.writable || state.saving
      const renderSelect = (role, label, current, help, emptyLabel) => {
        const currentKey = isRoute(current) ? routeKey(current) : ''
        const seen = new Set()
        const choices = []
        for (const route of state.routes ?? []) {
          const key = routeKey(route)
          if (seen.has(key)) continue
          seen.add(key)
          choices.push({
            key,
            label: `${route.modelName} · ${route.providerName} (${route.provider}/${route.model})`,
          })
        }
        if (isRoute(current) && !seen.has(currentKey)) {
          choices.unshift({
            key: currentKey,
            label: `${current.model} · ${current.provider} (current; not currently available or not authorized)`,
          })
        }
        return React.createElement('label', { key: role, style: { display: 'grid', gap: '6px' } },
          React.createElement('span', null, label),
          React.createElement('select', {
            value: currentKey,
            disabled,
            'aria-label': label,
            onChange: (event) => { props.setModel(role, event.target.value) },
          },
            React.createElement('option', { value: '' }, emptyLabel),
            ...choices.map(choice => React.createElement('option', { key: choice.key, value: choice.key }, choice.label)),
          ),
          React.createElement('span', { style: { fontSize: '12px', opacity: 0.75 } }, help),
        )
      }
      return React.createElement('div', { style: { display: 'grid', gap: '12px' } },
        React.createElement('p', { style: { margin: 0 } },
          'Choose the models used by the Orchestrator writer and read-only reviewer. Each setting saves independently.'
        ),
        renderSelect(
          'writer',
          'Writer model',
          state.writer,
          'Used by subagent for code changes.',
          'Not configured (delegation blocked)',
        ),
        renderSelect(
          'reviewer',
          'Reviewer model',
          state.reviewer,
          'Used by subagent_review when no explicit authorized provider/model override is supplied.',
          'Not configured (omitted calls blocked)',
        ),
        state.catalogStatus === 'loading'
          ? React.createElement('p', { role: 'status', style: { margin: 0 } }, 'Loading models…')
          : null,
        state.catalogStatus === 'error'
          ? React.createElement('p', { role: 'alert', style: { margin: 0 } }, 'Models could not be loaded; the current selection is still shown.')
          : null,
        state.error
          ? React.createElement('p', { role: 'alert', style: { margin: 0 } }, state.error)
          : null,
        state.saving
          ? React.createElement('p', { role: 'status', style: { margin: 0 } }, 'Saving…')
          : null,
        React.createElement('p', { style: { margin: 0, fontSize: '12px', opacity: 0.75 } },
          'Changes apply to new Sessions. Existing Sessions keep the preset revision they started with and are rejected with a clear message if their route changed.'
        ),
      )
    }

    const NAME = 'orchestrator-preset-client'

    const inject = ['slots', 'configForms', 'remote', 'remote.models']

    function apply(ctx) {
      let disposed = false
      let catalogStatus = 'loading'
      let catalogGroups = []
      let saving = false
      let error = null
      const form = ctx.configForms.get(ORCHESTRATOR_NS)
      const hostSelection = ctx.configForms.get(HOST_SELECTION_NS)

      const projection = () => {
        const formSnapshot = form.getSnapshot()
        const hostSnapshot = hostSelection.getSnapshot()
        const allowed = allowedRouteKeys(hostSnapshot)
        const routes = collectRoutes(catalogGroups).filter(route => allowed === undefined || allowed.has(routeKey(route)))
        const value = formSnapshot.value ?? {}
        return {
          status: formSnapshot.status,
          writable: formSnapshot.writable,
          writer: isRoute(value.writerModel) ? { provider: value.writerModel.provider, model: value.writerModel.model } : undefined,
          reviewer: isRoute(value.reviewerModel) ? { provider: value.reviewerModel.provider, model: value.reviewerModel.model } : undefined,
          routes,
          catalogStatus,
          saving,
          error,
        }
      }

      const store = createStore(projection())
      const publish = () => { if (!disposed) store.set(projection()) }
      const offForm = form.subscribe(publish)
      const offHostSelection = hostSelection.subscribe(publish)

      const loadCatalog = () => {
        if (disposed) return
        catalogStatus = 'loading'
        publish()
        Promise.resolve()
          .then(() => ctx.remote.models.catalog())
          .then((response) => {
            if (disposed) return
            if (response?.ok === true && Array.isArray(response.value?.groups)) {
              catalogGroups = response.value.groups
              catalogStatus = 'ready'
            } else {
              catalogGroups = []
              catalogStatus = 'error'
            }
            publish()
          }, () => {
            if (disposed) return
            catalogGroups = []
            catalogStatus = 'error'
            publish()
          })
      }

      const setModel = async (role, encoded) => {
        if (disposed || saving) return
        const field = role === 'writer' ? 'writerModel' : role === 'reviewer' ? 'reviewerModel' : undefined
        if (field === undefined) return
        const route = parseRouteKey(encoded)
        if (typeof encoded === 'string' && encoded.length > 0 && route === undefined) return
        saving = true
        error = null
        publish()
        try {
          const accepted = route === undefined ? await form.unset(field) : await form.set(field, route)
          if (!accepted) error = 'The deployment did not accept this model setting.'
        } catch (failure) {
          error = failure instanceof Error ? failure.message : String(failure)
        } finally {
          saving = false
          publish()
        }
      }

      const offAdapters = typeof ctx.remote.$on === 'function'
        ? ctx.remote.$on('llm/adapters-updated', () => { loadCatalog() })
        : () => {}

      ctx.effect(() => () => {
        disposed = true
        offForm()
        offHostSelection()
        offAdapters()
      }, `${NAME}: subscriptions`)

      ctx.effect(() => ctx.configForms.whileServed([ORCHESTRATOR_NS], () => ctx.slots.inject('plugins.item', () => ctx.slots.register({
        name: 'plugins.item',
        id: 'orchestrator',
        order: 60,
        label: 'Orchestrator',
        inject: () => ({
          hooks: { orchestratorCard: store },
          setModel,
        }),
      }, OrchestratorCard))), `${NAME}: settings card`)

      loadCatalog()
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
