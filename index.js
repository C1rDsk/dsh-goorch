/**
 * Host half of the GoOrch orchestration mode.
 *
 * One plugin does three small jobs:
 *
 * 1. A GoOrch lead Session starts in plan mode and with the shared task board
 *    switched on, so the plan is approved by the human before any executor
 *    spends allowance, and every task is durable from the first step.
 * 2. The reviewer preset is read-only: write/edit are refused by a tool guard,
 *    not by prompt wording alone.
 * 3. `/go-orch/state` serves what the Client half draws — preset, lead model,
 *    plan state, board tasks, executors and their activity — so the panel reads
 *    one small JSON document instead of depending on internal projections.
 *
 * Nothing here writes to the Session log except the records the DSH services
 * already own (team mode, plan mode).
 */

const DEFAULTS = {
  leadPreset: 'goorch',
  /** Unattended lead (scheduled runs): same team and model, no plan gate. */
  autoPreset: 'goorch-auto',
  workerPreset: 'goorch-worker',
  reviewerPreset: 'goorch-reviewer',
  /** Standalone diff review: no lead, no board, read-only. */
  reviewPreset: 'goorch-review',
  workerModel: 'deepseek-v4.1-flash',
  reviewerModel: 'deepseek-v4.1-flash',
  /** Route a GoOrch lead starts on when the Session was created without an explicit choice. */
  pinLeadModel: true,
  leadModel: 'glm-5.3',
  leadReasoningEffort: 'high',
  /** Enter plan mode when a GoOrch lead Session starts (a resume keeps its state). */
  startInPlanMode: true,
  /** Switch the shared task board on for a GoOrch lead Session. */
  enableTeam: true,
}

/** Tools that change files; both read-only GoOrch presets may not call them. */
const WRITE_TOOLS = new Set(['write', 'edit'])

export const inject = ['tools', 'webServer']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const leadPreset = String(cfg.leadPreset)
  const autoPreset = String(cfg.autoPreset)
  const workerPreset = String(cfg.workerPreset)
  const reviewerPreset = String(cfg.reviewerPreset)
  const reviewPreset = String(cfg.reviewPreset)
  /** Both lead presets: the interactive one and the unattended one. */
  const isLeadPreset = (preset) => preset === leadPreset || preset === autoPreset

  /** Agents already initialized by this plugin instance. */
  const initialized = new WeakSet()
  /** Agents whose plan-mode entry already succeeded, or was found active. */
  const planDone = new WeakSet()
  /** Agents whose lead route was already checked at their first step. */
  const routeChecked = new WeakSet()

  /** @param {string} name */
  const service = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined)

  /**
   * Recorded preset of one live Agent, or undefined while the log has none yet.
   * @param {any} agent
   */
  function presetOf(agent) {
    try {
      const registry = service('agentPresets')
      if (!registry || typeof registry.presetForSession !== 'function') return undefined
      const id = registry.presetForSession(agent.session)
      return typeof id === 'string' && id !== '' ? id : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Turn on the shared task board for a GoOrch lead; descendants inherit the root's mode.
   * @param {any} agent
   */
  async function enableTeam(agent) {
    try {
      const teams = service('agentTeams')
      if (!teams || typeof teams.setEnabled !== 'function') return false
      if (typeof teams.isEnabled === 'function' && teams.isEnabled(agent)) return true
      await teams.setEnabled(agent, true)
      return true
    } catch {
      return false
    }
  }

  /**
   * Put a fresh GoOrch lead on GLM-5.3, unless the Session was created with an
   * explicit model choice: that one belongs to the user and is left alone.
   * @param {any} agent
   */
  async function pinLeadModel(agent) {
    try {
      const options = agent.options && typeof agent.options === 'object' ? agent.options : {}
      if (options.model || options.provider) return
      const controller = service('sessionController')
      if (!controller || typeof controller.selectModel !== 'function') return
      const current = agent.model && typeof agent.model.current === 'function' ? agent.model.current() : undefined
      const provider = 'opencode-go'
      const model = String(cfg.leadModel)
      if (current && current.provider === provider && current.model === model) return
      await controller.selectModel({
        sessionId: agent.id,
        provider,
        model,
        reasoningEffort: String(cfg.leadReasoningEffort),
      })
    } catch {
      // A route the catalog refuses keeps the Session's own selection; the panel warns.
    }
  }

  /**
   * Last chance to put a GoOrch lead on its route: without this, a preset recorded
   * just before the first turn could leave that step on the Session default.
   * Checked once per Agent, and only when the Session carries no explicit
   * choice of its own.
   * @param {any} agent
   * @param {{ provider?: string, model?: string } | undefined} selection
   */
  async function ensureLeadRoute(agent, selection) {
    if (!agent || routeChecked.has(agent)) return
    routeChecked.add(agent)
    if (!cfg.pinLeadModel) return
    if (!isLeadPreset(presetOf(agent))) return
    const options = agent.options && typeof agent.options === 'object' ? agent.options : {}
    if (options.model || options.provider) return
    if (selection && selection.model === String(cfg.leadModel)) return
    await pinLeadModel(agent)
  }

  /**
   * Enter plan mode through the preset-scoped plan-mode service; the service is
   * isolated per composition, so it is reached through the preset registry.
   *
   * The preset's scope may still be mounting right after `agent/created`, so a
   * failed lookup is retried a few times while the Session is still blank. A
   * successful entry or an already-active state stops the retries: once the
   * human leaves plan mode, nothing here turns it back on.
   *
   * @param {any} agent
   * @param {number[]} [delays] - remaining retry delays in milliseconds.
   */
  function enterPlanMode(agent, delays = [400, 1_200, 3_000]) {
    if (planDone.has(agent)) return
    try {
      const registry = service('agentPresets')
      const planMode = registry && typeof registry.serviceFor === 'function'
        ? registry.serviceFor(agent, 'planMode')
        : undefined
      const state = planMode && typeof planMode.get === 'function' ? planMode.get(agent) : undefined
      if (planMode && typeof planMode.set === 'function') {
        if (state && state.active) {
          planDone.add(agent)
          return
        }
        const outcome = planMode.set(agent, true)
        planDone.add(agent)
        if (outcome === 'queued' || outcome === 'committed' || outcome === 'noop') return
        planDone.delete(agent)
      }
    } catch {
      // Retried below while the composition settles.
    }
    const next = delays[0]
    if (next === undefined) return
    const timer = setTimeout(() => {
      enterPlanMode(agent, delays.slice(1))
    }, next)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /**
   * Initialize one Agent whose preset is known. Idempotent per Agent.
   * @param {any} agent
   * @param {'startup' | 'resume' | 'clear' | 'compact' | undefined} source
   * @returns {Promise<boolean>} whether the preset was known
   */
  async function initialize(agent, source) {
    if (!agent || initialized.has(agent)) return true
    const preset = presetOf(agent)
    if (preset === undefined) return false
    initialized.add(agent)
    if (!isLeadPreset(preset)) return true
    if (cfg.pinLeadModel) await pinLeadModel(agent)
    if (cfg.enableTeam) await enableTeam(agent)
    if (preset === leadPreset && cfg.startInPlanMode && source !== 'resume') enterPlanMode(agent)
    return true
  }

  /**
   * Retry initialization shortly: a Session may record its preset a moment after
   * the Agent is created, and the record is what tells us this is a GoOrch Session.
   * @param {any} agent
   * @param {string} source
   */
  function initializeSoon(agent, source) {
    const run = async () => {
      const known = await initialize(agent, source)
      if (!known && !initialized.has(agent)) {
        const timer = setTimeout(() => {
          void initialize(agent, source)
        }, 1500)
        if (typeof timer.unref === 'function') timer.unref()
      }
    }
    void run()
  }

  ctx.on('agent/created', ({ agent, source }) => {
    initializeSoon(agent, source)
  })

  // A preset recorded after creation (or switched on a blank Session) still initializes.
  ctx.on('agent-preset/selected', (sessionId, presetId) => {
    if (!isLeadPreset(presetId)) return
    try {
      const agents = service('agents')
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      if (agent) initializeSoon(agent, 'startup')
    } catch {
      // The Agent will be initialized by the next creation event instead.
    }
  })

  // Guarantee the first step of a GoOrch lead already runs on its route.
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      await ensureLeadRoute(payload && payload.agent, payload && payload.modelSelection)
    } catch {
      // A refused route keeps the Session's selection; the panel warns instead.
    }
    return next()
  })

  // Read-only reviewer: refuse file mutation at the harness, not in the prompt.
  ctx.effect(() =>
    ctx.tools.guard((exec) => {
      const agent = exec && exec.agent
      if (!agent || !WRITE_TOOLS.has(exec.name)) return undefined
      const preset = presetOf(agent)
      if (preset !== reviewerPreset && preset !== reviewPreset) return undefined
      return {
        reason: 'This GoOrch preset is read-only: report the needed change instead of editing files.',
        info: { name: exec.name, code: 'GOORCH_READ_ONLY' },
      }
    }),
  )

  /**
   * Current GoOrch state of one Session as plain JSON for the Client half.
   * @param {string} sessionId
   */
  async function snapshot(sessionId) {
    const base = { ok: true, session: sessionId, at: new Date().toISOString() }
    try {
      const agents = service('agents')
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      if (!agent) return { ...base, live: false }

      const preset = presetOf(agent) ?? null
      const isGo = preset === leadPreset
        || preset === autoPreset
        || preset === workerPreset
        || preset === reviewerPreset
        || preset === reviewPreset

      let model = null
      try {
        const selection = agent.model && typeof agent.model.current === 'function' ? agent.model.current() : undefined
        if (selection) {
          model = {
            provider: String(selection.provider || ''),
            model: String(selection.model || ''),
            effort: selection.reasoningEffort === undefined ? null : String(selection.reasoningEffort),
          }
        }
      } catch {
        model = null
      }

      let plan = null
      try {
        const registry = service('agentPresets')
        const planMode = registry && typeof registry.serviceFor === 'function'
          ? registry.serviceFor(agent, 'planMode')
          : undefined
        const state = planMode && typeof planMode.get === 'function' ? planMode.get(agent) : undefined
        if (state) plan = { active: Boolean(state.active), pending: Boolean(state.pending) }
      } catch {
        plan = null
      }

      let team = { enabled: false, tasks: [] }
      try {
        const teams = service('agentTeams')
        if (teams) {
          const enabled = typeof teams.isEnabled === 'function' ? Boolean(teams.isEnabled(agent)) : false
          /** @type {any[]} */
          let tasks = []
          if (enabled && typeof teams.listTasks === 'function') {
            tasks = (teams.listTasks(agent) || []).map((task) => ({
              id: task.id,
              revision: task.revision,
              subject: task.subject,
              description: task.description,
              status: task.status,
              owner: task.ownerName ?? task.ownerId ?? undefined,
              blockedBy: Array.isArray(task.blockedBy) ? task.blockedBy : [],
              writeScopes: Array.isArray(task.writeScopes) ? task.writeScopes : [],
              ready: Boolean(task.ready),
              writeScopeWarnings: Array.isArray(task.writeScopeWarnings) ? task.writeScopeWarnings : [],
            }))
          }
          team = { enabled, tasks }
        }
      } catch (error) {
        team = { enabled: false, tasks: [], error: describe(error) }
      }

      /** @type {any[]} */
      let workers = []
      let capacity = null
      try {
        const subagents = service('subagents')
        if (subagents) {
          if (typeof subagents.listDescendants === 'function') {
            const rows = await subagents.listDescendants(sessionId)
            workers = (rows || [])
              .filter((row) => row && row.kind !== 'diagnostic')
              .map((row) => ({
                id: String(row.id),
                name: row.name ?? row.path ?? row.label ?? String(row.id).slice(0, 8),
                label: row.label ?? null,
                activity: row.activity ?? 'inactive',
                depth: typeof row.depth === 'number' ? row.depth : 1,
              }))
          }
          if (typeof subagents.capacityOf === 'function') {
            const observed = subagents.capacityOf(agent)
            if (observed) capacity = { running: observed.running, limit: observed.limit }
          }
        }
      } catch {
        workers = []
        capacity = null
      }

      const warnings = buildWarnings({ preset, model, plan, team, leadPreset, autoPreset, reviewerPreset, reviewPreset })

      return {
        ...base,
        live: true,
        go: isGo,
        preset,
        model,
        plan,
        team,
        workers,
        capacity,
        warnings,
        roles: {
          lead: { preset: leadPreset, provider: 'opencode-go', model: 'glm-5.3' },
          worker: { preset: workerPreset, provider: 'opencode-go', model: String(cfg.workerModel) },
          reviewer: { preset: reviewerPreset, provider: 'opencode-go', model: String(cfg.reviewerModel) },
          review: { preset: reviewPreset, provider: 'opencode-go', model: String(cfg.reviewerModel) },
        },
      }
    } catch (error) {
      return { ...base, ok: false, error: { code: 'INTERNAL', message: describe(error) } }
    }
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/go-orch/state',
      resource: async (request) => {
        const url = new URL(request.url)
        const sessionId = url.searchParams.get('session') || ''
        const payload = sessionId === ''
          ? { ok: false, error: { code: 'MISSING_SESSION', message: 'Pass ?session=<session id>.' } }
          : await snapshot(sessionId)
        return jsonResponse(payload)
      },
    }),
  )

  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: '@local/go-orch',
      name: 'goorch',
      description: 'GoOrch: status of the lead, the board and the executors',
      input: { hint: '' },
      handler: async ({ agent }) => {
        const state = await snapshot(String(agent.id))
        return { kind: 'success', text: renderStatus(state) }
      },
    })
  })
}

/**
 * Advisory messages the panel shows above the board.
 * @param {any} input
 */
function buildWarnings({ preset, model, plan, team, leadPreset, autoPreset, reviewerPreset, reviewPreset }) {
  /** @type {Array<{ level: 'warn' | 'info', text: string }>} */
  const warnings = []
  if (preset === leadPreset || preset === autoPreset) {
    const leadModel = model && model.model ? model.model : ''
    if (leadModel !== '' && leadModel !== 'glm-5.3') {
      warnings.push({ level: 'warn', text: `Лид работает на ${leadModel}, а не на GLM-5.3` })
    }
    if (plan && plan.active) warnings.push({ level: 'info', text: 'План ждёт утверждения — исполнители не запущены' })
    if (!team.enabled) warnings.push({ level: 'warn', text: 'Командная доска выключена — задачи не сохраняются' })
  }
  const tasks = Array.isArray(team.tasks) ? team.tasks : []
  const runningUnassigned = tasks.filter((task) => task.status === 'in_progress' && !task.owner)
  if (runningUnassigned.length > 0) {
    warnings.push({ level: 'warn', text: `${runningUnassigned.length} задач(и) в работе без исполнителя` })
  }
  const overlaps = new Set()
  for (const task of tasks) {
    for (const message of task.writeScopeWarnings || []) overlaps.add(String(message))
  }
  for (const message of overlaps) {
    warnings.push({ level: 'warn', text: `Пересечение файлов: ${overlapText(message)}` })
  }
  const blocked = tasks.filter((task) => task.status === 'pending' && task.ready === false)
  if (blocked.length > 0) warnings.push({ level: 'info', text: `${blocked.length} задач(и) ждут зависимостей` })
  if (preset === reviewerPreset || preset === reviewPreset) {
    warnings.push({ level: 'info', text: 'Только чтение: правки заблокированы' })
  }
  return warnings
}

/**
 * The Team service reports an overlap in English, naming the tasks involved.
 * Keep the ids and translate the sentence around them.
 * @param {string} message
 */
function overlapText(message) {
  return String(message).replace(/^write scopes overlap with\s+/i, 'общие файлы с ')
}

/**
 * One short receipt for the `/go` command.
 * @param {any} state
 */
function renderStatus(state) {
  if (!state || state.ok !== true) {
    const message = state && state.error ? state.error.message : 'unknown error'
    return `GoOrch: состояние недоступно (${message}).`
  }
  if (state.live !== true) return 'GoOrch: сессия не активна.'
  const lines = []
  const preset = state.preset || '—'
  if (state.go !== true) {
    lines.push('GoOrch выключен в этой сессии.')
    lines.push('Режим GoOrch — это пресет сессии: создайте новую сессию и выберите «GoOrch · лид» в строке новой сессии.')
    return lines.join('\n')
  }
  const model = state.model ? `${state.model.model}${state.model.effort ? ` (${state.model.effort})` : ''}` : '—'
  lines.push(`GoOrch · пресет ${preset} · модель ${model}`)
  if (state.plan) lines.push(`План: ${state.plan.active ? 'ждёт утверждения' : 'не активен'}`)
  const tasks = state.team && Array.isArray(state.team.tasks) ? state.team.tasks : []
  if (tasks.length > 0) {
    const done = tasks.filter((task) => task.status === 'completed').length
    const running = tasks.filter((task) => task.status === 'in_progress').length
    lines.push(`Задачи: ${done}/${tasks.length} готово, ${running} в работе`)
  } else {
    lines.push('Задачи: доска пуста')
  }
  const workers = Array.isArray(state.workers) ? state.workers : []
  if (workers.length > 0) {
    const busy = workers.filter((worker) => worker.activity === 'running').length
    lines.push(`Исполнители: ${busy}/${workers.length} работают`)
  }
  for (const warning of state.warnings || []) lines.push(`· ${warning.text}`)
  return lines.join('\n')
}

/**
 * @param {unknown} error
 */
function describe(error) {
  if (!error) return 'Unknown error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/**
 * @param {unknown} payload
 */
function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}
