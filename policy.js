/**
 * GoOrch policy section — one small preset plugin, mounted by every GoOrch
 * preset.
 *
 * The operational protocol (board, executor cap, return limit, commits, the
 * GoOrch.md artifact) lives here instead of the persona so that a single
 * configuration value changes it for the whole mode, and so that the section
 * exists only inside a GoOrch Session.
 *
 * Config fields:
 * - `role`: `lead` | `worker` | `reviewer` | `review`.
 * - `commits`: `true` (default) commits each accepted task; `false` leaves the
 *   working tree to the human.
 * - `maxWorkers`: concurrent executors the lead may start (default 5).
 * - `maxReturns`: failed returns before the lead stops and asks (default 2).
 * - `artifact`: plan artifact file name (default `GoOrch.md`).
 * - `sky`: mount the Sky delegation path for the lead (default true).
 * - `skyChecks`: `host` (file-integrity only, no project tests) or `full`
 *   (Sky runs the task's checks in a container). Default `host`.
 * - `autonomous`: the lead runs without a human nearby (scheduled runs):
 *   no questions, blocked work goes to the report instead.
 */

export const name = 'goorch-policy'

export const inject = ['systemPrompt']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const text = policyText(config)
  if (text === '') return
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'goorch:policy',
      // Right after the shared Team policy (600), before any tool guidance.
      order: 650,
      text,
    }),
  )
}

/**
 * Build the protocol section for one role.
 * @param {Record<string, unknown>} [config]
 * @returns {string}
 */
export function policyText(config = {}) {
  const role = String(config.role || 'lead')
  const sky = config.sky !== false
  const skyChecks = config.skyChecks === 'full' ? 'full' : 'host'
  const autonomous = config.autonomous === true
  const commits = config.commits !== false
  const rawWorkers = Number(config.maxWorkers)
  const maxWorkers = Number.isFinite(rawWorkers) && rawWorkers > 0 ? Math.trunc(rawWorkers) : 5
  const rawReturns = Number(config.maxReturns)
  const maxReturns = Number.isFinite(rawReturns) && rawReturns >= 0 ? Math.trunc(rawReturns) : 2
  const artifact = typeof config.artifact === 'string' && config.artifact.trim() !== ''
    ? config.artifact.trim()
    : 'GoOrch.md'

  const commitLine = !commits
    ? 'Не коммить: оставь изменения в рабочем дереве, человек закоммитит сам.'
    : role === 'lead'
      ? 'Исполнитель коммитит принятую задачу сам. Проверь, что коммит появился (`git log --oneline -1`); если коммита нет — закоммить сам при приёмке. Не пушь и не переписывай чужие коммиты.'
      : 'После успешной проверки закоммить изменения задачи: `git add -- <только свои файлы>` и `git commit -m "GoOrch: <кратко>"`. Если git пишет про `index.lock` — подожди пару секунд и повтори один раз. Не пушь, не используй `git add -A`, не коммить чужие файлы.'

  if (role === 'lead') {
    const returnsLine = autonomous
      ? `- Исполнитель вернул задачу без успеха ${maxReturns} раза — дальше не отправляй. Остановись и зафиксируй в отчёте: что уже сделано, где упёрлись, какие варианты. Человека рядом нет — вопросов не задавай.`
      : `- Исполнитель вернул задачу без успеха ${maxReturns} раза — дальше не отправляй. Остановись и спроси человека (ask_user_question): что уже сделано, где упёрлись, какие варианты.`
    return [
      '## Протокол GoOrch (лид)',
      '',
      ...(autonomous
        ? ['- Режим автономный (запуск по расписанию): человека рядом нет — не задавай вопросов, спорное и непроверяемое фиксируй в отчёте.']
        : []),
      `- Доска обязательна. Каждая задача — team_task_create с критерием готовности, списком файлов (writeScopes) и зависимостями. Одна задача — один проверяемый результат.`,
      '- Планируй параллельные ветки: задачи без общей зависимости должны идти одновременно. Цепочка «каждая следующая после предыдущей» оправдана только реальной зависимостью — иначе исполнители простаивают.',
      `- Одновременно работают не больше ${maxWorkers} исполнителей. Запускай их инструментом subagent с agent_preset "goorch-worker".`,
      ...skyLines(sky, skyChecks),
      returnsLine,
      '- Проверку придумывай сам: команда должна действительно проверять критерий задачи, а не просто завершаться успехом.',
      `- Веди артефакт ${artifact} в корне рабочей папки: цель, план, задачи, принятые решения, статус. Обновляй его после каждой принятой задачи — он переживает компакцию контекста.`,
      `- ${commitLine}`,
      '- Спорный или рискованный дифф (миграции, API, удаления, безопасность) отдай ревьюеру: agent_preset "goorch-reviewer".',
      '- Итог для человека: что сделано, чем проверено, что осталось, ссылки на файлы и на артефакт.',
    ].join('\n')
  }

  if (role === 'worker') {
    return [
      '## Протокол GoOrch (исполнитель)',
      '',
      '- Возьми свою задачу с доски: team_task_list, team_task_get, затем claim (team_task_update, status in_progress) с текущей ревизией.',
      '- Правь только файлы из writeScopes своей задачи. Параллельно работают другие — чужие файлы не трогай.',
      '- Проверь результат командой из критерия готовности и сохрани её вывод: он нужен в отчёте.',
      '- Закрой задачу (status completed, текущая ревизия) и ответь отчётом: файлы и суть изменений, команда проверки и её результат, риски и что осталось.',
      `- ${commitLine}`,
      `- ${artifact} не редактируй: его ведёт лид. Субагентов не создавай.`,
    ].join('\n')
  }

  if (role === 'reviewer') {
    return [
      '## Протокол GoOrch (ревьюер)',
      '',
      '- Ты только читаешь: инструменты записи заблокированы на уровне харнесса.',
      '- Проверь: решает ли дифф задачу, нет ли регрессий и краевых случаев, действительно ли проверка проверяет результат, не затронуто ли лишнее.',
      '- Ответ: вердикт APPROVE или REQUEST_CHANGES, затем конкретные замечания с путями и строками, затем команда, подтверждающая проверку.',
    ].join('\n')
  }

  if (role === 'review') {
    return [
      '## Протокол GoOrch (разбор изменений)',
      '',
      '- Ты разбираешь готовые изменения, а не пишешь их: инструменты записи заблокированы.',
      '- Сначала найди, что менять: `git status`, `git diff`, при необходимости `git log`/`git diff <base>...HEAD`. Затем читай затронутый код и его окружение.',
      '- Ответ: краткое резюме изменений, вердикт APPROVE или REQUEST_CHANGES, замечания с путями и строками, какие проверки стоит прогнать.',
      '- Не переписывай чужие решения по вкусу: только дефекты, риски и несоответствие задаче.',
    ].join('\n')
  }

  return ''
}

/**
 * The Sky delegation block for the lead. `skyChecks` states what the installed
 * check engine can actually run, so the protocol never promises checks Sky
 * cannot perform today.
 *
 * @param {boolean} sky - the Sky path is enabled.
 * @param {'host' | 'full'} skyChecks - check engine capability.
 * @returns {string[]}
 */
function skyLines(sky, skyChecks) {
  if (!sky) return []
  /** @type {string[]} */
  const lines = [
    '- Путь Sky (инструмент sky_delegate): воркер правит отдельную копию проекта — исходный проект не тронут, выйти за границы write он не может. Одна задача за раз; границы — до 64 файлов.',
    '- request_id (1–64 символа: буквы, цифры, дефис, подчёркивание) записывай в описание задачи на доске. Потерял ответ — sky_result с тем же project и request_id; отменить — sky_cancel.',
  ]
  if (skyChecks === 'full') {
    lines.push(
      '- Передавай проверки задачи в sky_delegate (checks): Sky прогонит их и вернёт кандидата уже проверенным. После SUCCEEDED прочитай дифф кандидата, при риске отдай ревьюеру (agent_preset "goorch-reviewer"), примени изменения в проект сам и закрой задачу.',
    )
  } else {
    lines.push(
      '- Сейчас движок проверок host: Sky НЕ запускает проектные тесты, только встроенную проверку целостности файла. После SUCCEEDED: прочитай дифф кандидата в каталоге candidate, при риске отдай ревьюеру (agent_preset "goorch-reviewer"), перенеси изменения в проект сам, прогони проверку из критерия сам, затем коммить и закрой задачу.',
      '- Задачи, где проверку надо гонять в живом проекте, отдавай субагенту goorch-worker, а не Sky. Не запускай Sky и субагента на одну задачу одновременно.',
    )
  }
  return lines
}
