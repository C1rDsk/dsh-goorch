/**
 * Client half of the GO orchestration mode.
 *
 * One row under the composer, drawn only inside a GO Session:
 *
 *   GO · GLM-5.3 → V4.1 Flash · 3/9 · план ✓ · Go осталось 62%
 *
 * Clicking it opens a compact board: roles and models, the plan gate, every
 * shared task with its owner and status, and the advisory warnings the Host
 * computed. The row polls `/go-orch/state` (Host half); the OpenCode Go
 * allowance stays in the usage plugin that already shows it under the composer.
 */

window.__ModuleLoader__.load({
  id: '@local/go-orch',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const STATE_ROUTE = '/go-orch/state'
    const POLL_MS = 5_000


    /** @param {string} url */
    async function getJson(url) {
      const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    /**
     * Poll the Host snapshot, then keep polling on a timer and on window focus.
     * @param {string | undefined} sessionId
     */
    function useGoState(sessionId) {
      const [state, setState] = React.useState(null)
      const [error, setError] = React.useState(null)
      React.useEffect(() => {
        if (!sessionId) return undefined
        let cancelled = false
        /** @type {any} */
        let timer = null
        const load = async () => {
          try {
            const next = await getJson(`${STATE_ROUTE}?session=${encodeURIComponent(sessionId)}`)
            if (!cancelled) {
              setState(next)
              setError(null)
            }
          } catch (failure) {
            if (!cancelled) setError(String((failure && failure.message) || failure))
          }
          if (!cancelled) timer = setTimeout(load, POLL_MS)
        }
        void load()
        const onFocus = () => {
          if (timer) clearTimeout(timer)
          void load()
        }
        window.addEventListener('focus', onFocus)
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
          window.removeEventListener('focus', onFocus)
        }
      }, [sessionId])
      return { state, error }
    }

    /** @param {any} tasks */
    function counts(tasks) {
      const list = Array.isArray(tasks) ? tasks : []
      return {
        total: list.length,
        done: list.filter((task) => task.status === 'completed').length,
        running: list.filter((task) => task.status === 'in_progress').length,
        pending: list.filter((task) => task.status === 'pending').length,
        blocked: list.filter((task) => task.status === 'pending' && task.ready === false).length,
      }
    }

    /** @param {any} task */
    function glyph(task) {
      if (!task) return '·'
      if (task.status === 'completed') return '✓'
      if (task.status === 'in_progress') return '▶'
      if (task.status === 'pending') return task.ready === false ? '⛔' : '○'
      return '—'
    }

    /** @param {any} task */
    function glyphTone(task) {
      if (!task) return 'muted'
      if (task.status === 'completed') return 'ok'
      if (task.status === 'in_progress') return 'run'
      if (task.status === 'pending') return task.ready === false ? 'blocked' : 'muted'
      return 'muted'
    }

    /** @param {string} model */
    function shortModel(model) {
      if (!model) return '—'
      const text = String(model)
      if (text === 'deepseek-v4.1-flash') return 'V4.1 Flash'
      if (text === 'glm-5.3') return 'GLM-5.3'
      if (text === 'glm-5.3-flash') return 'GLM-5.3 Flash'
      return text
    }

    /**
     * @param {{ state: any, open: boolean, onToggle: () => void }} props
     */
    function Summary(props) {
      const { state, open, onToggle } = props
      const lead = state.model
      const taskCounts = counts(state.team && state.team.tasks)
      const workerModel = state.roles && state.roles.worker ? state.roles.worker.model : 'deepseek-v4.1-flash'
      const planText = state.plan && state.plan.active ? 'план ждёт' : 'план ✓'

      const pieces = []
      pieces.push(h('span', { className: 'dsh-go-badge', key: 'badge' }, 'GoOrch'))
      if (state.preset === 'goorch' || state.preset === 'goorch-auto') {
        pieces.push(h('span', { className: 'dsh-go-route', key: 'route' },
          h('span', { className: 'dsh-go-strong' }, shortModel(lead && lead.model)),
          h('span', { className: 'dsh-go-muted' }, ' → '),
          h('span', null, shortModel(workerModel)),
        ))
      } else {
        pieces.push(h('span', { className: 'dsh-go-route', key: 'route' }, shortModel(lead && lead.model)))
      }
      if (taskCounts.total > 0) {
        pieces.push(h('span', { className: 'dsh-go-muted', key: 'tasks' }, `${taskCounts.done}/${taskCounts.total}`))
        if (taskCounts.running > 0) {
          pieces.push(h('span', { className: 'dsh-go-run', key: 'running' }, `▶ ${taskCounts.running}`))
        }
        if (taskCounts.blocked > 0) {
          pieces.push(h('span', { className: 'dsh-go-blocked', key: 'blocked' }, `⛔ ${taskCounts.blocked}`))
        }
      }
      pieces.push(h('span', {
        className: state.plan && state.plan.active ? 'dsh-go-warn' : 'dsh-go-muted',
        key: 'plan',
      }, planText))
      const warningCount = Array.isArray(state.warnings)
        ? state.warnings.filter((warning) => warning && warning.level === 'warn').length
        : 0
      if (warningCount > 0) {
        pieces.push(h('span', { className: 'dsh-go-warn', key: 'warn', title: 'Есть предупреждения' }, `⚠ ${warningCount}`))
      }
      pieces.push(h('button', {
        type: 'button',
        className: 'dsh-go-toggle',
        key: 'toggle',
        onClick: onToggle,
        'aria-expanded': open,
        title: open ? 'Свернуть панель GoOrch' : 'Показать доску GoOrch',
      }, open ? '▴' : '▾'))

      return h('div', { className: 'dsh-go-row' }, pieces)
    }

    /** @param {{ state: any }} props */
    function Panel(props) {
      const { state } = props
      const tasks = state.team && Array.isArray(state.team.tasks) ? state.team.tasks : []
      const taskCounts = counts(tasks)
      const workers = Array.isArray(state.workers) ? state.workers : []
      const runningWorkers = workers.filter((worker) => worker.activity === 'running').length
      const lead = state.model
      const roles = state.roles || {}
      const readOnly = state.preset === 'goorch-review' || state.preset === 'goorch-reviewer'

      const rows = []
      rows.push(h('div', { className: 'dsh-go-section' }, readOnly
        ? [
          h('div', { className: 'dsh-go-section-title', key: 't' }, state.preset === 'goorch-review' ? 'Разбор изменений' : 'Ревью'),
          h('div', { className: 'dsh-go-kv', key: 'model' },
            h('span', { className: 'dsh-go-key' }, 'МОДЕЛЬ'),
            h('span', { className: 'dsh-go-val' }, shortModel(lead && lead.model)),
            h('span', { className: 'dsh-go-note' }, 'чистый контекст · только чтение'),
          ),
        ]
        : [
          h('div', { className: 'dsh-go-section-title', key: 't' }, 'Роли и модели'),
          h('div', { className: 'dsh-go-kv', key: 'lead' },
            h('span', { className: 'dsh-go-key' }, 'ЛИД'),
            h('span', { className: 'dsh-go-val' }, `${lead ? shortModel(lead.model) : '—'}${lead && lead.effort ? ` · ${lead.effort}` : ''}`),
            h('span', { className: 'dsh-go-note' }, state.plan && state.plan.active ? 'планирует' : 'ведёт доску'),
          ),
          h('div', { className: 'dsh-go-kv', key: 'workers' },
            h('span', { className: 'dsh-go-key' }, 'ИСПОЛНИТЕЛИ'),
            h('span', { className: 'dsh-go-val' }, shortModel(roles.worker && roles.worker.model)),
            h('span', { className: 'dsh-go-note' }, `${runningWorkers} из ${workers.length} работают`),
          ),
          h('div', { className: 'dsh-go-kv', key: 'reviewer' },
            h('span', { className: 'dsh-go-key' }, 'РЕВЬЮЕР'),
            h('span', { className: 'dsh-go-val' }, shortModel(roles.reviewer && roles.reviewer.model)),
            h('span', { className: 'dsh-go-note' }, 'чистый контекст · только чтение'),
          ),
        ]))

      rows.push(h('div', { className: 'dsh-go-section' }, [
        h('div', { className: 'dsh-go-section-title', key: 't' },
          `Задачи · ${taskCounts.done}/${taskCounts.total}`,
          taskCounts.pending > 0 ? h('span', { className: 'dsh-go-muted', key: 'p' }, ` · ${taskCounts.pending} в ожидании`) : null,
        ),
        tasks.length === 0
          ? h('div', { className: 'dsh-go-empty', key: 'empty' }, 'Доска пуста — лид ещё не нарезал задачи.')
          : h('ul', { className: 'dsh-go-tasks', key: 'list' }, tasks.slice(0, 12).map((task) =>
            h('li', { className: 'dsh-go-task', key: task.id, title: task.description || task.subject },
              h('span', { className: `dsh-go-glyph dsh-go-glyph--${glyphTone(task)}` }, glyph(task)),
              h('span', { className: 'dsh-go-task-subject' }, task.subject),
              task.owner ? h('span', { className: 'dsh-go-owner' }, task.owner) : null,
              task.status === 'pending' && task.ready === false && task.blockedBy && task.blockedBy.length > 0
                ? h('span', {
                  className: 'dsh-go-blocked',
                  title: `Ждёт ${task.blockedBy.length} зависимостей: ${task.blockedBy.join(', ')}`,
                }, `← ${task.blockedBy.length}`)
                : null,
            ),
          )),
        tasks.length > 12 ? h('div', { className: 'dsh-go-empty', key: 'more' }, `… и ещё ${tasks.length - 12}`) : null,
      ]))

      if (workers.length > 0) {
        rows.push(h('div', { className: 'dsh-go-section' }, [
          h('div', { className: 'dsh-go-section-title', key: 't' }, 'Исполнители'),
          h('div', { className: 'dsh-go-workers', key: 'list' }, workers.map((worker) =>
            h('span', { key: worker.id, className: worker.activity === 'running' ? 'dsh-go-chip dsh-go-chip--run' : 'dsh-go-chip' },
              `${worker.activity === 'running' ? '●' : '○'} ${worker.name}`),
          )),
        ]))
      }

      if (Array.isArray(state.warnings) && state.warnings.length > 0) {
        rows.push(h('div', { className: 'dsh-go-section' }, [
          h('div', { className: 'dsh-go-section-title', key: 't' }, 'Внимание'),
          h('ul', { className: 'dsh-go-warnings', key: 'list' }, state.warnings.map((warning, index) =>
            h('li', { key: index, className: warning.level === 'warn' ? 'dsh-go-warn' : 'dsh-go-muted' },
              `${warning.level === 'warn' ? '⚠' : 'ℹ'} ${warning.text}`),
          )),
        ]))
      }

      return h('div', { className: 'dsh-go-panel' }, rows)
    }

    /** @param {{ sessionId?: string }} props */
    function GoDock(props) {
      const sessionId = props.sessionId
      const { state, error } = useGoState(sessionId)
      const [open, setOpen] = React.useState(false)

      if (!state || state.live !== true || state.go !== true) {
        if (error && open) {
          return h('div', { className: 'dsh-go-row dsh-go-row--error' },
            h('span', { className: 'dsh-go-badge' }, 'GoOrch'),
            h('span', { className: 'dsh-go-warn' }, `Состояние недоступно: ${error}`))
        }
        return null
      }

      return h(React.Fragment, null,
        h(Summary, { state, open, onToggle: () => setOpen((value) => !value) }),
        open ? h(Panel, { state }) : null,
      )
    }

    const STYLE = `
.dsh-go-row{display:flex;align-items:center;flex-wrap:wrap;column-gap:8px;row-gap:4px;min-height:18px;padding:2px 2px 0;font-size:var(--dsh-content-font-size-secondary,11px);line-height:1.45;color:var(--dsw-alias-label-secondary);user-select:none}
.dsh-go-row--error{gap:8px}
.dsh-go-badge{display:inline-flex;align-items:center;height:16px;padding:0 6px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600;letter-spacing:.06em;font-size:10px}
.dsh-go-muted{color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-go-strong{color:var(--dsw-alias-label-primary);font-weight:500;white-space:nowrap}
.dsh-go-route{display:inline-flex;align-items:center;gap:2px;white-space:nowrap}
.dsh-go-run{color:var(--dsw-alias-state-success-primary);white-space:nowrap;font-variant-numeric:tabular-nums}
.dsh-go-warn{color:var(--dsw-alias-state-warn-primary);white-space:nowrap}
.dsh-go-blocked{color:var(--dsw-alias-state-error-primary);white-space:nowrap;font-variant-numeric:tabular-nums}
.dsh-go-toggle{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;line-height:1;padding:2px 4px;border-radius:4px;cursor:pointer}
.dsh-go-toggle:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dsh-go-toggle:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsh-go-panel{margin:4px 2px 0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:10px;font-size:var(--dsh-content-font-size-secondary,11px);color:var(--dsw-alias-label-secondary)}
.dsh-go-section{display:flex;flex-direction:column;gap:4px}
.dsh-go-section-title{font-weight:600;color:var(--dsw-alias-label-primary);font-size:11px;letter-spacing:.02em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-go-kv{display:flex;align-items:baseline;gap:8px}
.dsh-go-key{min-width:88px;color:var(--dsw-alias-label-secondary);letter-spacing:.04em;font-size:10px}
.dsh-go-val{color:var(--dsw-alias-label-primary);font-weight:500;font-variant-numeric:tabular-nums}
.dsh-go-note{margin-left:auto;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-go-tasks{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.dsh-go-task{display:flex;align-items:baseline;gap:6px;min-width:0}
.dsh-go-glyph{flex:none;width:12px;text-align:center;font-variant-numeric:tabular-nums}
.dsh-go-glyph--ok{color:var(--dsw-alias-state-success-primary)}
.dsh-go-glyph--run{color:var(--dsw-alias-state-success-primary)}
.dsh-go-glyph--blocked{color:var(--dsw-alias-state-error-primary)}
.dsh-go-glyph--muted{color:var(--dsw-alias-label-secondary)}
.dsh-go-task-subject{color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:1}
.dsh-go-owner{margin-left:auto;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-size:10px}
.dsh-go-empty{color:var(--dsw-alias-label-secondary);font-style:italic}
.dsh-go-workers{display:flex;flex-wrap:wrap;gap:4px}
.dsh-go-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsh-go-chip--run{color:var(--dsw-alias-state-success-primary)}
.dsh-go-warnings{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
@media (max-width:480px){.dsh-go-route,.dsh-go-note{display:none}}
@media (prefers-reduced-motion:reduce){.dsh-go-meter-fill{transition:none}}
`

    return {
      inject: ['slots'],
      /** Component handles for the offline smoke test; the browser loader ignores them. */
      __test: { Summary, Panel },
      apply(ctx) {
        try {
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.composer.dock',
                id: 'go-orch',
                order: 25,
                inject: (sessionId) => ({ sessionId }),
              },
              function GoModeDock(props) {
                return h(React.Fragment, null, h('style', null, STYLE), h(GoDock, props))
              },
            ),
          )
        } catch {
          // A composition without the composer dock simply shows nothing.
        }
      },
    }
  },
})
