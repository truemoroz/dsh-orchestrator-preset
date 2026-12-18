#!/usr/bin/env node
/**
 * Keyless unit check for the Web plugin settings card.
 *
 * Loads lib/client.js in a fake module loader, verifies it registers the
 * Orchestrator card in the Plugins page, filters model choices by the Host
 * subagent allowlist when enabled, and saves writer and reviewer settings
 * independently through the shared configuration form.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const source = readFileSync(fileURLToPath(new URL('../lib/client.js', import.meta.url)), 'utf8')

let registration
const window = {
  __ModuleLoader__: {
    load(value) { registration = value },
  },
}
new Function('window', source)(window)
assert.equal(registration?.id, 'dsh-orchestrator-preset', 'client module id matches package name')

const React = {
  createElement(type, props, ...children) {
    return { type, props, children }
  },
}
const moduleExports = registration.factory((name) => {
  assert.equal(name, 'react', 'client bundle only requires react from the module system')
  return React
})
assert.equal(typeof moduleExports.apply, 'function')
assert.deepEqual([...moduleExports.inject], ['slots', 'configForms', 'remote', 'remote.models'])

function makeForm(initial) {
  let snapshot = initial
  const listeners = new Set()
  const writes = []
  return {
    writes,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async set(field, value) {
      writes.push({ op: 'set', field, value })
      snapshot = { ...snapshot, value: { ...(snapshot.value ?? {}), [field]: value } }
      for (const listener of [...listeners]) listener()
      return true
    },
    async unset(field) {
      writes.push({ op: 'unset', field })
      const next = { ...(snapshot.value ?? {}) }
      delete next[field]
      snapshot = { ...snapshot, value: next }
      for (const listener of [...listeners]) listener()
      return true
    },
  }
}

const orchestratorForm = makeForm({
  status: 'ready',
  writable: true,
  value: {
    writerModel: { provider: 'p1', model: 'm1' },
  },
  revision: 1,
})
const hostSelectionForm = makeForm({
  status: 'ready',
  writable: true,
  value: {
    enabled: true,
    allowedModels: [
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ],
  },
  revision: 1,
})

const slots = []
let servedCallback
const ctx = {
  configForms: {
    get(ns) {
      if (ns === 'orchestrator-preset') return orchestratorForm
      if (ns === 'subagent-model-selection-settings') return hostSelectionForm
      throw new Error(`unexpected namespace ${ns}`)
    },
    whileServed(namespaces, callback) {
      assert.deepEqual([...namespaces], ['orchestrator-preset'])
      servedCallback = callback
      return () => {}
    },
  },
  slots: {
    inject(name, callback) {
      assert.equal(name, 'plugins.item')
      return callback()
    },
    register(options, component) {
      slots.push({ options, component })
      return () => {}
    },
  },
  remote: {
    models: {
      async catalog() {
        return {
          ok: true,
          value: {
            groups: [
              { id: 'p1', name: 'Provider One', models: [{ id: 'm1', name: 'Model 1' }, { id: 'm1-hidden', name: 'Hidden' }] },
              { id: 'p2', name: 'Provider Two', models: [{ id: 'm2', name: 'Model 2' }] },
              { id: 'p3', name: 'Provider Three', models: [{ id: 'm3', name: 'Model 3' }] },
            ],
            failures: [],
          },
        }
      },
    },
    $on() { return () => {} },
  },
  effect(execute) {
    execute()
  },
}

moduleExports.apply(ctx)
assert.equal(typeof servedCallback, 'function', 'card waits for served settings namespace')
const disposeSlot = servedCallback()
assert.equal(typeof disposeSlot, 'function')
assert.equal(slots.length, 1, 'card registered in plugins.item')
assert.equal(slots[0].options.name, 'plugins.item')
assert.equal(slots[0].options.id, 'orchestrator')
assert.equal(slots[0].options.label, 'Orchestrator')

await new Promise(resolve => setImmediate(resolve))
const face = slots[0].options.inject()
const snapshot = face.hooks.orchestratorCard.getSnapshot()
assert.equal(snapshot.status, 'ready')
assert.deepEqual(snapshot.writer, { provider: 'p1', model: 'm1' })
assert.equal(snapshot.reviewer, undefined)
assert.equal(snapshot.catalogStatus, 'ready', JSON.stringify(snapshot))
assert.deepEqual(
  snapshot.routes.map(route => `${route.provider}/${route.model}`),
  ['p1/m1', 'p2/m2'],
  'widget lists only Host-authorized routes',
)

const summary = slots[0].component({
  view: 'summary',
  useOrchestratorCard: selector => selector(face.hooks.orchestratorCard.getSnapshot()),
})
assert.equal(typeof summary, 'string')
assert.match(summary, /writer and read-only reviewer models/i)

const tree = slots[0].component({
  view: 'page',
  useOrchestratorCard: selector => selector(face.hooks.orchestratorCard.getSnapshot()),
  setModel: face.setModel,
})
assert.equal(tree.type, 'div')
const flat = (node) => typeof node === 'string' ? [node] : node && typeof node === 'object'
  ? (Array.isArray(node) ? node.flatMap(flat) : [node.type, ...(node.children ?? []).flatMap(flat)])
  : []
assert.equal(flat(tree).filter(value => value === 'select').length, 2, 'page renders two independent model selects')

await face.setModel('writer', JSON.stringify(['p2', 'm2']))
assert.deepEqual(orchestratorForm.writes.at(-1), { op: 'set', field: 'writerModel', value: { provider: 'p2', model: 'm2' } })
assert.equal(orchestratorForm.writes.some(entry => entry.field === 'reviewerModel'), false, 'writer save does not touch reviewer setting')
assert.deepEqual(face.hooks.orchestratorCard.getSnapshot().writer, { provider: 'p2', model: 'm2' })
assert.equal(orchestratorForm.getSnapshot().value.reviewerModel, undefined)

await face.setModel('reviewer', JSON.stringify(['p1', 'm1']))
assert.deepEqual(orchestratorForm.writes.at(-1), { op: 'set', field: 'reviewerModel', value: { provider: 'p1', model: 'm1' } })
assert.deepEqual(face.hooks.orchestratorCard.getSnapshot().reviewer, { provider: 'p1', model: 'm1' })
assert.deepEqual(face.hooks.orchestratorCard.getSnapshot().writer, { provider: 'p2', model: 'm2' }, 'reviewer save does not touch writer setting')

await face.setModel('reviewer', '')
assert.deepEqual(orchestratorForm.writes.at(-1), { op: 'unset', field: 'reviewerModel' })
assert.equal(face.hooks.orchestratorCard.getSnapshot().reviewer, undefined)

console.log(JSON.stringify({
  passed: true,
  cardId: slots[0].options.id,
  label: slots[0].options.label,
  authorizedRoutes: snapshot.routes.map(route => `${route.provider}/${route.model}`),
  writes: orchestratorForm.writes,
  independent: true,
}, null, 2))
