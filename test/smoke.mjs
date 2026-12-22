/**
 * Offline smoke test for both halves of @local/dsh-go-mode.
 *
 * It does not touch the running Host: it builds small Cordis-shaped stubs,
 * runs the plugin entry points, and asserts what the plugin asked the services
 * to do. Run with the bundled Node:
 *   node _scratch/test-go-mode.mjs
 */
import assert from 'node:assert/strict'

/* ------------------------------------------------------------------ host half */

const calls = { team: [], plan: [], guards: [], routes: [], commands: [], model: [] }
const handlers = new Map()

const sessions = new Map() // sessionId -> preset
const agentsById = new Map()

function makeAgent(id) {
  const selection = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }
  const agent = {
    id,
    session: { id },
    options: {},
    selection,
    model: { current: () => selection },
  }
  return agent
}

const services = {
  agents: { get: (id) => agentsById.get(String(id)) },
  agentPresets: {
    presetForSession: (session) => sessions.get(String(session && session.id)),
    serviceFor: (agent, name) => {
      if (name !== 'planMode') return undefined
      return {
        get: () => ({ active: false, pending: false }),
        set: (_agent, value) => {
          calls.plan.push(value)
          return 'committed'
        },
      }
    },
  },
  agentTeams: {
    isEnabled: (agent) => teamEnabled.has(agent.id),
    setEnabled: async (agent, value) => {
      if (value) teamEnabled.add(agent.id)
      else teamEnabled.delete(agent.id)
      calls.team.push([agent.id, value])
    },
    listTasks: () => [
      {
        id: 'task-1',
        revision: 2,
        subject: 'Схема БД',
        description: 'Добавить таблицу пользователей',
        status: 'in_progress',
        ownerName: 'importer-1',
        blockedBy: [],
        writeScopes: ['src/db/'],
        ready: true,
        writeScopeWarnings: ['src/api/ пересекается с задачей 2'],
      },
      { id: 'task-2', revision: 1, subject: 'API', description: '', status: 'pending', blockedBy: ['task-1'], writeScopes: ['src/api/'], ready: false, writeScopeWarnings: [] },
    ],
  },
  subagents: {
    listDescendants: async () => [
      { kind: 'child', id: 'child-1', name: 'importer-1', label: 'importer-1', activity: 'running', depth: 1 },
    ],
    capacityOf: () => ({ running: 1, limit: 3 }),
  },
  sessionController: {
    selectModel: async (request) => {
      calls.model.push(request)
      const target = agentsById.get(String(request.sessionId))
      if (target) {
        target.selection.provider = request.provider
        target.selection.model = request.model
        target.selection.reasoningEffort = request.reasoningEffort
      }
      return { selected: { provider: request.provider, model: request.model } }
    },
  },
}

const teamEnabled = new Set()

const ctx = {
  tools: {
    guard: (guard) => {
      calls.guards.push(guard)
      return () => {}
    },
  },
  webServer: {
    register: (route) => {
      calls.routes.push(route)
      return () => {}
    },
  },
  on: (event, handler) => {
    handlers.set(event, handler)
  },
  effect: (fn) => {
    const disposer = fn()
    return () => {
      if (typeof disposer === 'function') disposer()
    }
  },
  inject: (_deps, fn) => fn({ commands: { register: (definition) => calls.commands.push(definition) } }),
  get: (name) => services[name],
}

const host = await import('../index.js')
assert.ok(Array.isArray(host.inject) && host.inject.includes('tools'), 'host injects tools')
host.apply(ctx, { leadPreset: 'goorch', startInPlanMode: true, enableTeam: true })

assert.equal(calls.guards.length, 1, 'one tool guard registered')
assert.equal(calls.routes.length, 1, 'one state route registered')
assert.equal(calls.routes[0].path, '/go-orch/state')
assert.equal(calls.commands.length, 1, 'one command registered')
assert.equal(calls.commands[0].name, 'goorch')

/* the guard refuses writes for the reviewer and allows them for the lead */
const deny = calls.guards[0]({ name: 'write', agent: { id: 'r1', session: { id: 'r1' } } })
assert.equal(deny, undefined, 'unknown preset is not the reviewer')
sessions.set('r1', 'goorch-reviewer')
const blocked = calls.guards[0]({ name: 'write', agent: { id: 'r1', session: { id: 'r1' } } })
assert.equal(blocked && blocked.info && blocked.info.code, 'GOORCH_READ_ONLY', 'reviewer cannot write')
assert.equal(calls.guards[0]({ name: 'read', agent: { id: 'r1', session: { id: 'r1' } } }), undefined, 'reviewer may read')

/* a GO lead Session: team on, plan mode entered */
const lead = makeAgent('lead-1')
agentsById.set('lead-1', lead)
sessions.set('lead-1', 'goorch')
await handlers.get('agent/created')({ agent: lead, source: 'startup' })
await new Promise((resolve) => setTimeout(resolve, 50))
assert.deepEqual(calls.team, [['lead-1', true]], 'team mode enabled once')
assert.deepEqual(calls.plan, [true], 'plan mode entered once')

/* a resume does not re-enter plan mode */
const resumed = makeAgent('lead-2')
resumed.options = { provider: 'opencode-go', model: 'glm-5.3' }
agentsById.set('lead-2', resumed)
sessions.set('lead-2', 'goorch')
await handlers.get('agent/created')({ agent: resumed, source: 'resume' })
await new Promise((resolve) => setTimeout(resolve, 50))
assert.deepEqual(calls.team, [['lead-1', true], ['lead-2', true]], 'team mode enabled for the resumed session too')
assert.deepEqual(calls.plan, [true], 'resume keeps the recorded plan state')
assert.equal(calls.model.length, 1, 'the lead model is pinned once')
assert.deepEqual(calls.model[0], {
  sessionId: 'lead-1',
  provider: 'opencode-go',
  model: 'glm-5.3',
  reasoningEffort: 'high',
})

/* the first step is a waterfall: it must pass control on, and repair a lead
   whose creation-time pinning did not land */
const late = makeAgent('lead-3')
agentsById.set('lead-3', late)
sessions.set('lead-3', 'goorch')
let nextCalled = false
await handlers.get('agent/pre-step')(
  { agent: late, modelSelection: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' } },
  async () => {
    nextCalled = true
    return 'decision'
  },
)
assert.equal(nextCalled, true, 'pre-step hands control to the next listener')
assert.equal(calls.model.length, 2, 'the first step pins the lead route')
assert.equal(calls.model[1].sessionId, 'lead-3')

/* the unattended lead: team on, model pinned, NO plan gate */
const auto = makeAgent('auto-1')
agentsById.set('auto-1', auto)
sessions.set('auto-1', 'goorch-auto')
await handlers.get('agent/created')({ agent: auto, source: 'startup' })
await new Promise((resolve) => setTimeout(resolve, 50))
assert.deepEqual(calls.team, [['lead-1', true], ['lead-2', true], ['auto-1', true]], 'auto lead enables the board')
assert.deepEqual(calls.plan, [true], 'auto lead never enters plan mode')
assert.equal(calls.model.length, 3, 'auto lead is pinned to GLM-5.3')
assert.equal(calls.model[2].sessionId, 'auto-1')
const autoState = await (await calls.routes[0].resource(new Request('http://local/go-orch/state?session=auto-1'))).json()
assert.equal(autoState.go, true)
assert.equal(autoState.preset, 'goorch-auto')

/* the state route answers with the board, the model and the executors */
const response = await calls.routes[0].resource(new Request('http://local/go-orch/state?session=lead-1'))
const state = await response.json()
assert.equal(state.ok, true)
assert.equal(state.live, true)
assert.equal(state.go, true)
assert.equal(state.preset, 'goorch')
assert.equal(state.model.model, 'glm-5.3')
assert.equal(state.team.tasks.length, 2)
assert.equal(state.team.tasks[0].owner, 'importer-1')
assert.equal(state.workers.length, 1)
assert.equal(state.capacity.limit, 3)
assert.ok(state.warnings.some((warning) => warning.text.includes('Пересечение')), 'overlap warning present')

/* `go` hides itself in a Session of another preset */
sessions.set('plain-1', 'standard')
agentsById.set('plain-1', makeAgent('plain-1'))
const plain = await (await calls.routes[0].resource(new Request('http://local/go-orch/state?session=plain-1'))).json()
assert.equal(plain.go, false)

/* the `/go` command renders a short receipt */
const receipt = await calls.commands[0].handler({ agent: lead })
assert.equal(receipt.kind, 'success')
assert.match(receipt.text, /GoOrch · пресет goorch/)
assert.match(receipt.text, /Задачи: 0\/2/)

/* ---------------------------------------------------------------- client half */

let moduleDefinition
let clientComponent
let registeredSlot

globalThis.window = {
  __ModuleLoader__: {
    load: (definition) => {
      moduleDefinition = definition
    },
  },
  addEventListener() {},
  removeEventListener() {},
}

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'Fragment',
  useState: (value) => [value, () => {}],
  useEffect: () => {},
}

const clientModule = await import('../client.js')
void clientModule
assert.ok(moduleDefinition, 'client module registered itself')
assert.equal(moduleDefinition.id, '@local/go-orch')
const client = moduleDefinition.factory((name) => {
  if (name === 'react') return React
  throw new Error(`unexpected require: ${name}`)
})
assert.deepEqual(client.inject, ['slots'])

/** Flatten a stub element tree into its text, so the row can be asserted as text. */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.children)
}

const sampleState = {
  ok: true,
  live: true,
  go: true,
  preset: 'goorch',
  model: { provider: 'opencode-go', model: 'glm-5.3', effort: 'high' },
  plan: { active: false, pending: false },
  team: {
    enabled: true,
    tasks: [
      { id: 'task-30', revision: 1, subject: 'ядро', status: 'in_progress', owner: 'z0-core', ready: true, blockedBy: [], writeScopes: [], writeScopeWarnings: [] },
      { id: 'task-31', revision: 1, subject: 'API', status: 'pending', ready: false, blockedBy: ['task-30'], writeScopes: [], writeScopeWarnings: [] },
    ],
  },
  workers: [{ id: 'child-1', name: 'z0-core', activity: 'running' }],
  capacity: { running: 1, limit: 5 },
  warnings: [{ level: 'warn', text: 'Пересечение файлов: общие файлы с task-30' }],
  roles: {
    lead: { preset: 'goorch', model: 'glm-5.3' },
    worker: { preset: 'goorch-worker', model: 'deepseek-v4.1-flash' },
    reviewer: { preset: 'goorch-reviewer', model: 'deepseek-v4.1-flash' },
  },
}

const rowText = textOf(client.__test.Summary({ state: sampleState, open: false, onToggle: () => {} }))
assert.match(rowText, /GoOrch/)
assert.match(rowText, /GLM-5\.3\s+→\s+V4\.1 Flash/)
assert.match(rowText, /0\/2/)
assert.doesNotMatch(rowText, /%/, 'the row does not repeat the allowance percentages')
assert.doesNotMatch(rowText, /ЛИД/, 'the row does not repeat the role word')

const panelText = textOf(client.__test.Panel({ state: sampleState }))
assert.match(panelText, /ЛИД/)
assert.match(panelText, /Задачи/)
assert.doesNotMatch(panelText, /%/, 'the panel leaves allowance percentages to the usage plugin')
assert.doesNotMatch(panelText, /Лимит OpenCode/, 'no duplicated allowance block')
client.apply({
  slots: {
    inject: (slot, fn) => {
      assert.equal(slot, 'conversation.composer.dock')
      fn()
    },
    register: (registration, component) => {
      registeredSlot = registration
      clientComponent = component
      return () => {}
    },
  },
})
assert.equal(registeredSlot.id, 'go-orch')
assert.equal(registeredSlot.name, 'conversation.composer.dock')
assert.equal(typeof clientComponent, 'function')
assert.deepEqual(registeredSlot.inject('session-1'), { sessionId: 'session-1' })

/* -------------------------------------------------------------- policy section */

const policy = await import('../policy.js')
assert.ok(policy.inject.includes('systemPrompt'), 'policy injects the prompt registry')
/** @type {any[]} */
const sections = []
policy.apply({
  effect: (fn) => fn(),
  systemPrompt: {
    section: (definition) => {
      sections.push(definition)
      return () => {}
    },
  },
}, { role: 'lead', commits: true, maxWorkers: 5, maxReturns: 2 })

assert.equal(sections.length, 1, 'one policy section registered')
assert.equal(sections[0].order, 650)
assert.match(sections[0].text, /не больше 5 исполнителей/)
assert.match(sections[0].text, /2 раза/)
assert.match(sections[0].text, /закоммить/)
assert.match(sections[0].text, /GoOrch\.md/)

const workerNoCommit = policy.policyText({ role: 'worker', commits: false })
assert.match(workerNoCommit, /Не коммить/)
assert.match(policy.policyText({ role: 'worker' }), /index\.lock/)
assert.doesNotMatch(workerNoCommit, /закоммить/)
assert.match(policy.policyText({ role: 'reviewer' }), /APPROVE/)
assert.match(policy.policyText({ role: 'review' }), /git diff/)
assert.equal(policy.policyText({ role: 'nobody' }), '')

/* the unattended protocol never sends the lead to ask a human */
const autoLead = policy.policyText({ role: 'lead', autonomous: true })
assert.match(autoLead, /Режим автономный/)
assert.doesNotMatch(autoLead, /ask_user_question/)
assert.match(policy.policyText({ role: 'lead' }), /ask_user_question/)

/* the Sky path states what the installed check engine can really run */
const leadHost = policy.policyText({ role: 'lead', sky: true, skyChecks: 'host' })
assert.match(leadHost, /sky_delegate/)
assert.match(leadHost, /НЕ запускает проектные тесты/, 'host wording is honest')
assert.match(leadHost, /sky_result/)
const leadFull = policy.policyText({ role: 'lead', sky: true, skyChecks: 'full' })
assert.match(leadFull, /кандидата уже проверенным/)
assert.doesNotMatch(leadFull, /НЕ запускает проектные тесты/, 'full wording drops the host caveat')
assert.doesNotMatch(policy.policyText({ role: 'lead', sky: false }), /sky_delegate/)
assert.doesNotMatch(policy.policyText({ role: 'worker' }), /sky_delegate/, 'workers keep the subagent path only')

/* ------------------------------------------------------- declaration lint */

/* Every plan-mode row in the patch must carry a non-empty config.section:
 * @deepseek-ai/dsh-plan-mode fails to load without one, which breaks the whole
 * preset composition and hides the preset from the session roster. */
const { readFile } = await import('node:fs/promises')
const patchYaml = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const yamlLines = patchYaml.split(/\r?\n/)
let planModeRows = 0
for (let i = 0; i < yamlLines.length; i++) {
  if (!yamlLines[i].includes("'@deepseek-ai/dsh-plan-mode'")) continue
  planModeRows++
  const rowIndent = yamlLines[i].length - yamlLines[i].trimStart().length
  let sectionIndex = -1
  for (let j = i + 1; j < yamlLines.length; j++) {
    const line = yamlLines[j]
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (indent < rowIndent) break
    if (/^\s*section:/.test(line)) { sectionIndex = j; break }
  }
  assert.ok(sectionIndex !== -1,
    'plan-mode row must pass config.section: @deepseek-ai/dsh-plan-mode fails to load without it')
  assert.match(yamlLines[sectionIndex], /\bsection:\s*(\||\S)/, 'plan-mode config.section must be non-empty')
  if (/\bsection:\s*\|/.test(yamlLines[sectionIndex])) {
    assert.ok(yamlLines.slice(sectionIndex + 1, sectionIndex + 40).some(line => line.trim() !== ''),
      'plan-mode config.section block scalar must have content')
  }
}
assert.ok(planModeRows > 0, 'the patch still declares a plan-mode row')
console.log('declaration lint OK (' + planModeRows + ' plan-mode row(s) carry a section)')

console.log('policy section OK')
console.log('client wiring OK')
console.log('all GoOrch plugin checks passed')
