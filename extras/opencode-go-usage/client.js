/**
 * Client half of the OpenCode Go usage meters.
 *
 * Renders one compact row under the composer with the 5-hour, weekly, and
 * monthly Go allowance left. The Host half serves `/opencode-go/usage`; this
 * bundle only reads that same-origin route, so the credential never reaches
 * the browser.
 */
window.__ModuleLoader__.load({
  id: '@local/opencode-go-usage',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'opencode-go-usage'
    const ROUTE = '/opencode-go/usage'
    const DIAG_ROUTE = '/opencode-go/diagnostics'
    const POLL_MS = 60_000

    /**
     * Models that leave the allowance alone: everything the OpenCode Go plan covers at
     * its normal rate. While the session's selected model is one of these, the guard row
     * stays hidden; any other selection shows the warning. GLM-5.3 shares the same Go
     * allowance, so it is on this list — the "financial catastrophe" filter keeps it
     * selectable, and selecting it draws no warning.
     */
    const ALLOWED_MODELS = ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-free', 'glm-5.3']

    /**
     * GoOrch Sessions pick their models by design: the lead runs on GLM-5.3 and the
     * workers on DeepSeek Flash, both inside the Go plan. With GLM-5.3 allowed this
     * stand-down is mostly redundant, but it keeps the guard silent in a GoOrch
     * session even if its model is moved elsewhere. One cheap read per session
     * (60 s cache); a profile without the GoOrch plugin answers nothing and nothing
     * changes.
     */
    const GOORCH_ROUTE = '/go-orch/state'
    const goorchCache = new Map()

    /** @param {string | undefined} sessionId */
    function readGoOrch(sessionId) {
      if (!sessionId) return Promise.resolve(false)
      const key = String(sessionId)
      const hit = goorchCache.get(key)
      if (hit && Date.now() - hit.at < 60_000) return Promise.resolve(hit.value)
      return fetch(`${GOORCH_ROUTE}?session=${encodeURIComponent(key)}`, {
        cache: 'no-store',
        credentials: 'same-origin',
      })
        .then((response) => (response.ok ? response.json() : null))
        .then((body) => {
          const value = Boolean(body && body.live === true && body.preset === 'goorch')
          goorchCache.set(key, { at: Date.now(), value })
          return value
        })
        .catch(() => false)
    }

    /**
     * OpenCode Go tariff windows for the DeepSeek models, in Moscow time (UTC+3, no DST).
     * Peak minutes count double against the Go allowance; everything else — the weekday
     * morning valley between the two peaks, weekday afternoons through the night, and the
     * whole weekend — is the base tariff.
     */
    const MSK_OFFSET_MS = 3 * 3_600_000
    const PEAK_WINDOWS = [
      { from: 4 * 60, to: 7 * 60 },
      { from: 9 * 60, to: 13 * 60 },
    ]

    /** The Moscow clock right now: minutes since midnight and the weekday (0 = Sunday). */
    function mskClock(now) {
      const shifted = new Date(now.getTime() + MSK_OFFSET_MS)
      return {
        minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
        weekday: shifted.getUTCDay(),
      }
    }

    /** Whether `now` falls inside a peak window; weekends never peak. */
    function isPeak(now) {
      const { minutes, weekday } = mskClock(now)
      if (weekday === 0 || weekday === 6) return false
      return PEAK_WINDOWS.some((window) => minutes >= window.from && minutes < window.to)
    }

    /**
     * The first minute at which the tariff flips (04:00, 07:00, 09:00, 13:00, or midnight into
     * the weekend), rounded to the minute. The schedule repeats daily, so the null return —
     * kept for safety — simply hides the changeover caption.
     */
    function nextTariffChange(now) {
      const current = isPeak(now)
      for (let offset = 1; offset <= 24 * 60 + 1; offset += 1) {
        const at = new Date(now.getTime() + offset * 60_000)
        if (isPeak(at) !== current) return at
      }
      return null
    }

    /** Fan-out shared by the composer row (which observes the session model) and the toast host. */
    const alertHub = (() => {
      const listeners = new Set()
      return {
        emit(event) {
          for (const listener of [...listeners]) {
            try {
              listener(event)
            } catch {
              // One broken listener must not hide the toast for the others.
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /**
     * "Financial catastrophe" switch: off keeps the model list to the OpenCode Go
     * models (DeepSeek Flash, GLM-5.3); on gives every model back. Persisted per
     * page in localStorage.
     */
    const MODE_KEY = 'opencode-go.financial-catastrophe'
    const modeStore = (() => {
      let on = false
      try {
        on = window.localStorage.getItem(MODE_KEY) === 'on'
      } catch {
        on = false
      }
      const listeners = new Set()
      return {
        get: () => on,
        set(next) {
          const value = Boolean(next)
          if (value === on) return
          on = value
          try {
            window.localStorage.setItem(MODE_KEY, value ? 'on' : 'off')
          } catch {
            // A blocked storage keeps the switch for this page only.
          }
          for (const listener of [...listeners]) {
            try {
              listener(on)
            } catch {
              // One broken listener must not block the others.
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    })()

    /** True while only the OpenCode Go models may be offered in the model list. */
    function restricted() {
      return !modeStore.get()
    }

    function useCatastrophe() {
      const [on, set] = React.useState(modeStore.get())
      React.useEffect(() => modeStore.subscribe(set), [])
      return on
    }

    /** Keep only allowed models, dropping the provider groups they leave empty. */
    function restrictGroups(groups) {
      const kept = []
      for (const group of Array.isArray(groups) ? groups : []) {
        const models = (Array.isArray(group.models) ? group.models : []).filter((model) =>
          ALLOWED_MODELS.includes(model.id),
        )
        if (models.length > 0) kept.push({ ...group, models })
      }
      return kept
    }

    function sameGroups(left, right) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
      for (let index = 0; index < left.length; index += 1) {
        const a = left[index]
        const b = right[index]
        if (!a || !b || a.id !== b.id) return false
        const leftModels = Array.isArray(a.models) ? a.models : []
        const rightModels = Array.isArray(b.models) ? b.models : []
        if (leftModels.length !== rightModels.length) return false
        for (let at = 0; at < leftModels.length; at += 1) {
          if (leftModels[at]?.id !== rightModels[at]?.id) return false
        }
      }
      return true
    }

    const filteredStores = new Set()

    /**
     * Filter one Session's shared model-directory groups — the surface both the composer
     * menu and the `/model` popup render — while the switch is off, and restore the
     * untouched catalog when it is on. Fresh catalog loads are filtered again.
     */
    function installDirectoryFilter(ctx, directory) {
      if (!directory || !directory.store || typeof directory.store.subscribe !== 'function') return
      const { store } = directory
      if (filteredStores.has(store)) return
      filteredStores.add(store)
      let full = null
      let filtered = null
      let lastScan = ''
      /** The picker's untouched catalog groups; the directory store keeps its own copy. */
      const catalogGroups = () => {
        try {
          const catalog = directory.catalog
          const snapshot = catalog && catalog.store && typeof catalog.store.getSnapshot === 'function'
            ? catalog.store.getSnapshot()
            : undefined
          const groups = snapshot && snapshot.value ? snapshot.value.groups : undefined
          return Array.isArray(groups) ? groups : null
        } catch {
          return null
        }
      }
      const apply = () => {
        const snapshot = store.getSnapshot()
        const groups = Array.isArray(snapshot.groups) ? snapshot.groups : []
        const untouched = catalogGroups()
        const signature =
          (restricted() ? 'r' : 'f') +
          ':' + String(groups.length) +
          ':' + String(groups.reduce((count, group) => count + (group.models?.length || 0), 0)) +
          ':' + String(untouched === null ? -1 : untouched.length)
        if (signature !== lastScan) {
          lastScan = signature
          reportDiag({ phase: 'filter-scan', signature })
        }
        if (!restricted()) {
          const restore = untouched || full
          filtered = null
          if (restore && snapshot.groups !== restore) {
            reportDiag({ phase: 'filter-restored', groups: restore.length })
            store.update((state) => { state.groups = restore })
          }
          return
        }
        const base = untouched || full || groups
        full = base
        const next = restrictGroups(base)
        filtered = next
        if (!sameGroups(next, snapshot.groups)) {
          reportDiag({
            phase: 'filter-applied',
            groups: next.length,
            models: next.reduce((count, group) => count + group.models.length, 0),
          })
          store.update((state) => { state.groups = next })
        }
      }
      const disposeStore = store.subscribe(apply)
      const disposeMode = modeStore.subscribe(apply)
      try {
        ctx.effect(() => () => {
          disposeStore()
          disposeMode()
          filteredStores.delete(store)
        }, 'opencode-go-usage: model-list filter')
      } catch {
        // Without a live plugin scope the filter stays for this page only.
      }
      apply()
    }

    /** One Session's model directory, or undefined when the picker cannot serve it. */
    function resolveDirectory(ctx, sessionId) {
      try {
        const resolver = typeof ctx.get === 'function' ? ctx.get('modelDirectories') : undefined
        if (resolver && typeof resolver.directoryFor === 'function') return resolver.directoryFor(sessionId)
      } catch {
        // An addressed subagent session or an absent picker leaves the guard hidden.
      }
      return undefined
    }

    /** The allowed provider/model pair to fall back to, read from the untouched catalog. */
    function allowedSelectionIn(directory) {
      const snapshot = directory.store.getSnapshot()
      for (const group of snapshot.groups || []) {
        for (const model of group.models || []) {
          if (ALLOWED_MODELS.includes(model.id)) return { provider: group.id, model: model.id }
        }
      }
      return undefined
    }

    const DICTS = {
      en: {
        title: 'OpenCode Go',
        'win.rolling': '5h',
        'win.weekly': '7d',
        'win.monthly': '30d',
        'win.monthlyDays': '{days} d left',
        'left.days': '{n} d left',
        'left.hours': '{h} h left',
        'left.hoursMinutes': '{h} h {m} m left',
        'left.minutes': '{m} m left',
        'meter.tip': '{win}: {left}% left · {used}% used',
        'tip.reset': 'resets {time}',
        'tip.updated': 'updated {time}',
        'tip.limited': '{win}: limit reached',
        'tip.subscription': 'subscription: {days} days left',
        'guard.warning': "DON'T TOUCH — NO MONEY",
        'guard.detail': 'Model {model} is selected. Switch back to DeepSeek Flash or GLM-5.3 to stay on the plan.',
        'guard.model': 'model: {model}',
        'catastrophe.label': 'Financial catastrophe',
        'catastrophe.off': 'only DeepSeek Flash and GLM-5.3',
        'catastrophe.on': 'all models',
        'catastrophe.hint': 'Off keeps the model list to the OpenCode Go models (DeepSeek Flash, GLM-5.3) and moves a paid selection back to one of them. On gives every model back — they cost money.',
        'tariff.peak': 'peak ×2',
        'tariff.off': 'off-peak',
        'tariff.tip.peak': 'Peak hours — the Go allowance burns ×2. Weekdays 04:00–07:00 and 09:00–13:00 MSK.',
        'tariff.tip.off': 'Cheap hours — base tariff: weekdays 07:00–09:00 and 13:00–04:00 next day, weekends all day (MSK).',
        'tariff.until': '{state} until {time}',
        'error.missing': 'OpenCode Go key not set',
        'error.rejected': 'OpenCode Go key rejected',
        'error.unavailable': 'OpenCode Go usage unavailable',
      },
      zh: {
        title: 'OpenCode Go',
        'win.rolling': '5 小时',
        'win.weekly': '7 天',
        'win.monthly': '30 天',
        'win.monthlyDays': '剩余 {days} 天',
        'left.days': '剩余 {n} 天',
        'left.hours': '剩余 {h} 小时',
        'left.hoursMinutes': '剩余 {h} 小时 {m} 分',
        'left.minutes': '剩余 {m} 分',
        'meter.tip': '{win}：剩余 {left}%，已用 {used}%',
        'tip.reset': '{time} 重置',
        'tip.updated': '{time} 更新',
        'tip.limited': '{win}：已达上限',
        'tip.subscription': '订阅剩余 {days} 天',
        'guard.warning': '别动，没有钱啦',
        'guard.detail': '当前模型 {model}，请切回 DeepSeek Flash 或 GLM-5.3 以留在套餐内。',
        'guard.model': '模型：{model}',
        'catastrophe.label': '财务灾难',
        'catastrophe.off': '仅 Flash 和 GLM-5.3',
        'catastrophe.on': '全部模型',
        'catastrophe.hint': '关闭时模型列表只保留 Go 套餐内的 DeepSeek Flash 和 GLM-5.3，已选的付费模型会切回其中之一；开启时所有模型可用，但会产生费用。',
        'tariff.peak': '高峰 ×2',
        'tariff.off': '平峰',
        'tariff.tip.peak': '高峰时段——Go 额度消耗 ×2。工作日 04:00–07:00 与 09:00–13:00（莫斯科时间）。',
        'tariff.tip.off': '优惠时段——基础资费：工作日 07:00–09:00 与 13:00–次日 04:00，周末全天（莫斯科时间）。',
        'tariff.until': '{state}，{time} 结束',
        'error.missing': '未设置 OpenCode Go 密钥',
        'error.rejected': 'OpenCode Go 密钥被拒绝',
        'error.unavailable': '无法获取 OpenCode Go 用量',
      },
      ru: {
        title: 'OpenCode Go',
        'win.rolling': '5 ч',
        'win.weekly': '7 дн',
        'win.monthly': '30 дн',
        'win.monthlyDays': 'осталось {days} дн',
        'left.days': 'осталось {n} дн',
        'left.hours': 'осталось {h} ч',
        'left.hoursMinutes': 'осталось {h} ч {m} мин',
        'left.minutes': 'осталось {m} мин',
        'meter.tip': '{win}: осталось {left}%, использовано {used}%',
        'tip.reset': 'сброс {time}',
        'tip.updated': 'обновлено {time}',
        'tip.limited': '{win}: лимит исчерпан',
        'tip.subscription': 'подписка: осталось {days} дн',
        'guard.warning': 'НЕ ТРОГАЙ, ДЕНЯК НЕ БУДЕТ',
        'guard.detail': 'Выбрана модель {model}. Верните DeepSeek Flash или GLM-5.3, чтобы не платить.',
        'guard.model': 'модель: {model}',
        'catastrophe.label': 'Финансовая катастрофа',
        'catastrophe.off': 'только Flash и GLM-5.3',
        'catastrophe.on': 'все модели',
        'catastrophe.hint': 'Выкл.: в списке моделей остаются только модели подписки Go — DeepSeek Flash и GLM-5.3, выбранная платная модель возвращается на одну из них. Вкл.: доступны все модели — они стоят денег.',
        'tariff.peak': 'peak ×2',
        'tariff.off': 'off-peak',
        'tariff.tip.peak': 'Дорогие часы — расход квоты Go ×2. Будни (пн–пт) 04:00–07:00 и 09:00–13:00 МСК.',
        'tariff.tip.off': 'Дешёвые часы — базовый тариф: будни 07:00–09:00 и 13:00–04:00 (следующего дня), выходные — круглосуточно (МСК).',
        'tariff.until': '{state} до {time}',
        'error.missing': 'Ключ OpenCode Go не задан',
        'error.rejected': 'Ключ OpenCode Go отклонён',
        'error.unavailable': 'Данные OpenCode Go недоступны',
      },
    }

    const WINDOWS = [
      { key: 'rolling', label: 'win.rolling' },
      { key: 'weekly', label: 'win.weekly' },
      { key: 'monthly', label: 'win.monthly' },
    ]

    function format(template, params) {
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }

    function translate(ctx) {
      let bound = null
      try {
        if (ctx.locale && typeof ctx.locale.bind === 'function') bound = ctx.locale.bind(NS)
      } catch {
        bound = null
      }
      return (key, params) => {
        let text
        if (bound) {
          try {
            text = bound(key, params)
          } catch {
            text = undefined
          }
        }
        if (typeof text !== 'string' || text === '' || text === key) {
          text = format(DICTS.en[key] ?? key, params)
        }
        return text
      }
    }

    function activeLocale(ctx) {
      try {
        const snapshot = ctx.locale && ctx.locale.getSnapshot ? ctx.locale.getSnapshot() : undefined
        if (snapshot && typeof snapshot.active === 'string') return snapshot.active
      } catch {
        // Fall back to the browser language.
      }
      return undefined
    }

    /** Re-render on a language switch; the bound translate function reads the active dictionary. */
    function useLocaleRevision(ctx) {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        if (!ctx.locale || typeof ctx.locale.subscribe !== 'function') return undefined
        return ctx.locale.subscribe(() => bump((value) => value + 1))
      }, [])
    }

    /** Send one page-side observation to the Host half so a failure stays readable from the Host. */
    function reportDiag(payload) {
      try {
        const query = encodeURIComponent(JSON.stringify({ at: new Date().toISOString(), ...payload }))
        fetch(DIAG_ROUTE + '?report=' + query, { cache: 'no-store' }).catch(() => {})
      } catch {
        // Diagnostics are best-effort only.
      }
    }

    /** Subscribe to the session's model-directory store when the model picker is mounted. */
    function useModelSnapshot(directory) {
      const readable = Boolean(
        directory && typeof directory.subscribe === 'function' && typeof directory.getSnapshot === 'function',
      )
      const [snapshot, setSnapshot] = React.useState(() => (readable ? directory.getSnapshot() : null))
      React.useEffect(() => {
        if (!readable) return undefined
        setSnapshot(directory.getSnapshot())
        return directory.subscribe(() => setSnapshot(directory.getSnapshot()))
      }, [directory, readable])
      return readable ? snapshot : null
    }

    function useUsage() {
      const [state, setState] = React.useState({ status: 'loading' })

      React.useEffect(() => {
        let disposed = false
        let timer

        async function load() {
          try {
            const response = await fetch(ROUTE, {
              cache: 'no-store',
              headers: { accept: 'application/json' },
            })
            const body = await response.json()
            if (disposed) return
            setState(body && body.ok ? { status: 'ready', data: body } : { status: 'error', data: body })
          } catch (error) {
            if (!disposed) setState({ status: 'error', data: null, message: String((error && error.message) || error) })
          }
        }

        load()
        timer = setInterval(load, POLL_MS)
        const onFocus = () => load()
        window.addEventListener('focus', onFocus)

        return () => {
          disposed = true
          clearInterval(timer)
          window.removeEventListener('focus', onFocus)
        }
      }, [])

      return state
    }

    /** The day and time a window resets, in the active UI language. */
    function resetText(value, locale) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      try {
        return date.toLocaleString(locale, {
          day: 'numeric',
          month: 'short',
          hour: 'numeric',
          minute: '2-digit',
        })
      } catch {
        return date.toLocaleString()
      }
    }

    /** Clock time (HH:MM) of a tariff boundary in the active UI language. */
    function boundaryText(value, locale) {
      if (!value) return ''
      try {
        return value.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
      } catch {
        return value.toLocaleTimeString()
      }
    }

    /** Remaining time until a reset timestamp, split into the largest useful unit. */
    function remainingParts(value) {
      if (!value) return null
      const target = Date.parse(value)
      if (Number.isNaN(target)) return null
      const remaining = Math.max(0, target - Date.now())
      const minutes = Math.max(1, Math.ceil(remaining / 60_000))
      if (minutes >= 1_440) return { unit: 'days', days: Math.max(1, Math.floor(remaining / 86_400_000)) }
      if (minutes >= 60) return { unit: 'hours', hours: Math.floor(minutes / 60), minutes: minutes % 60 }
      return { unit: 'minutes', minutes }
    }

    /** Localized "time left" caption for one meter, or null when the reset time is unknown. */
    function remainingLabel(meter, t) {
      const parts = remainingParts(meter && meter.resetsAt)
      if (parts === null) return null
      if (parts.unit === 'days') return t('left.days', { n: parts.days })
      if (parts.unit === 'hours') {
        return parts.minutes === 0
          ? t('left.hours', { h: parts.hours })
          : t('left.hoursMinutes', { h: parts.hours, m: parts.minutes })
      }
      return t('left.minutes', { m: parts.minutes })
    }

    function leftPercent(meter) {
      if (!meter) return 0
      const used = Math.min(100, Math.max(0, Math.round(meter.percent)))
      return meter.limited ? 0 : Math.max(0, 100 - used)
    }

    function meterColor(left, limited) {
      if (limited || left <= 0) return 'var(--dsw-alias-state-error-primary)'
      if (left <= 15) return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-state-success-primary)'
    }

    function Meter(props) {
      const { t, locale, windowLabel, tipName, meter, subscription } = props
      const left = leftPercent(meter)
      const used = meter ? Math.min(100, Math.max(0, Math.round(meter.percent))) : 0
      const limited = Boolean(meter && (meter.limited || used >= 100))
      const tips = []
      if (meter) {
        tips.push(t(limited ? 'tip.limited' : 'meter.tip', { win: tipName || windowLabel, left, used }))
        const reset = resetText(meter.resetsAt, locale)
        if (reset) tips.push(t('tip.reset', { time: reset }))
        if (subscription) tips.push(subscription)
      }
      const label = tips.length > 0 ? `${t('title')} · ${tips.join(' · ')}` : t('title')

      return h(
        'span',
        {
          className: 'dsh-ocgo-meter',
          title: tips.join(' · '),
          'aria-label': label,
          tabIndex: 0,
        },
        h('span', { className: 'dsh-ocgo-meter__label' }, windowLabel),
        h(
          'span',
          { className: 'dsh-ocgo-meter__track' },
          h('span', {
            className: 'dsh-ocgo-meter__fill',
            style: { width: `${left}%`, background: meterColor(left, limited) },
          }),
        ),
        h('span', { className: 'dsh-ocgo-meter__value' }, meter ? `${left}%` : '–'),
      )
    }

    /**
     * The tariff badge for the meters row. The DeepSeek models on the Go plan count double
     * against the allowance inside two weekday peak windows and stay at the base tariff
     * otherwise, so the badge names the current period — computed from the Moscow clock in
     * the page, no request involved — and its tooltip carries the schedule and the next
     * changeover. Re-renders ride the usage poll.
     */
    function TariffBadge(props) {
      const { ctx, t, locale } = props
      useLocaleRevision(ctx)
      const now = new Date()
      const peak = isPeak(now)
      const state = t(peak ? 'tariff.peak' : 'tariff.off')
      const change = nextTariffChange(now)
      const until = change ? boundaryText(change, locale) : ''
      const tip = [
        t(peak ? 'tariff.tip.peak' : 'tariff.tip.off'),
        until ? t('tariff.until', { state, time: until }) : '',
      ]
        .filter(Boolean)
        .join(' · ')
      return h(
        'span',
        { className: 'dsh-ocgo-tariff ' + (peak ? 'dsh-ocgo-tariff--peak' : 'dsh-ocgo-tariff--off'), title: tip },
        state,
      )
    }

    function UsageMeters(props) {
      const { ctx } = props
      useLocaleRevision(ctx)
      const t = translate(ctx)
      const locale = activeLocale(ctx)
      const state = useUsage()
      const data = state.status === 'ready' ? state.data : undefined
      const labelSignature = data && data.usage
        ? WINDOWS.map((item) => remainingLabel(data.usage[item.key], t) ?? t(item.label)).join(' | ')
        : ''
      const lastLabelSignature = React.useRef('')
      React.useEffect(() => {
        if (labelSignature === '' || labelSignature === lastLabelSignature.current) return
        lastLabelSignature.current = labelSignature
        reportDiag({ phase: 'usage-labels', labels: labelSignature.split(' | ') })
      }, [labelSignature])

      const loading = state.status === 'loading'
      const warning = data && data.warning
      const errorCode = !data && state.data && state.data.error ? state.data.error.code : undefined
      const errorText =
        errorCode === 'MISSING_CREDENTIAL'
          ? t('error.missing')
          : errorCode === 'UNAUTHORIZED'
            ? t('error.rejected')
            : t('error.unavailable')

      if (!data && !loading) {
        return h(
          'div',
          { className: 'dsh-ocgo-root dsh-ocgo-root--error', role: 'status' },
          h('span', { className: 'dsh-ocgo-title' }, t('title')),
          h(TariffBadge, { ctx, t, locale }),
          h('span', { className: 'dsh-ocgo-error' }, errorText),
        )
      }

      const updated = data && data.fetchedAt ? resetText(data.fetchedAt, locale) : ''
      const rootTitle = warning && updated ? t('tip.updated', { time: updated }) : undefined
      const monthlyMeter = data && data.usage ? data.usage.monthly : undefined
      const monthlyParts = remainingParts(monthlyMeter && monthlyMeter.resetsAt)
      const monthlyDays = monthlyParts && monthlyParts.unit === 'days' ? monthlyParts.days : null
      const subscriptionTip = monthlyDays === null ? undefined : t('tip.subscription', { days: monthlyDays })

      return h(
        'div',
        { className: 'dsh-ocgo-root', role: 'status', 'aria-label': t('title'), title: rootTitle },
        h('span', { className: 'dsh-ocgo-title' }, t('title')),
        h(TariffBadge, { ctx, t, locale }),
        WINDOWS.map((item) => {
          const isMonthly = item.key === 'monthly'
          const meter = data && data.usage ? data.usage[item.key] : undefined
          return h(Meter, {
            key: item.key,
            t,
            locale,
            windowLabel: remainingLabel(meter, t) ?? t(item.label),
            tipName: t(item.label),
            subscription: isMonthly ? subscriptionTip : undefined,
            meter,
          })
        }),
        warning ? h('span', { className: 'dsh-ocgo-stale', 'aria-hidden': 'true' }, '•') : null,
      )
    }

    /**
     * The switch guard: the session's selected model, read from the same per-session model
     * directory the composer picker writes, outside ALLOWED_MODELS shows the warning; any
     * Go-plan model (DeepSeek Flash, GLM-5.3) hides it again. Renders nothing while the
     * selection is unknown or not yet loaded.
     */
    function GuardRow(props) {
      const { ctx, directory } = props
      useLocaleRevision(ctx)
      const t = translate(ctx)
      const snapshot = useModelSnapshot(directory)
      const current = snapshot && snapshot.current
      const provider = current && current.provider ? String(current.provider) : null
      const model = current && current.model ? String(current.model) : null
      const [goorch, setGoorch] = React.useState(false)
      React.useEffect(() => {
        let alive = true
        readGoOrch(props.sessionId).then((value) => {
          if (alive) setGoorch(value)
        })
        return () => {
          alive = false
        }
      }, [props.sessionId])
      const previousModel = React.useRef(null)
      React.useEffect(() => {
        if (model === null || goorch) return
        const warned = !ALLOWED_MODELS.includes(model)
        const previous = previousModel.current
        previousModel.current = model
        reportDiag({ phase: 'guard-state', provider, model, warned })
        if (warned && previous !== null && previous !== model) alertHub.emit({ provider, model })
      }, [provider, model, goorch])
      if (goorch) return null
      if (model === null || ALLOWED_MODELS.includes(model)) return null
      const name = String(provider || '?') + '/' + model
      return h(
        'div',
        { className: 'dsh-ocgo-guard', role: 'alert', title: t('guard.detail', { model: name }) },
        h('span', { className: 'dsh-ocgo-guard__mark', 'aria-hidden': 'true' }, '⚠'),
        h('span', { className: 'dsh-ocgo-guard__text' }, t('guard.warning')),
      )
    }

    /**
     * Frame-wide popup for a switch away from Flash: one toast per change, auto-dismissed,
     * drained from the same alert hub the composer guard feeds. Lives in `shell.overlay`
     * so it outlives the composer row and floats above every column.
     */
    function ToastHost(props) {
      const { ctx } = props
      useLocaleRevision(ctx)
      const t = translate(ctx)
      const [toasts, setToasts] = React.useState([])
      React.useEffect(() => {
        let seq = 0
        return alertHub.subscribe((event) => {
          const id = ++seq
          setToasts((list) => [...list, { id, provider: event.provider, model: event.model }].slice(-3))
          window.setTimeout(() => {
            setToasts((list) => list.filter((toast) => toast.id !== id))
          }, 8_000)
        })
      }, [])
      if (toasts.length === 0) return null
      return h(
        'div',
        { className: 'dsh-ocgo-toasts', 'aria-live': 'assertive' },
        toasts.map((toast) =>
          h(
            'div',
            {
              key: toast.id,
              className: 'dsh-ocgo-toast',
              role: 'alert',
              title: t('guard.detail', { model: String(toast.provider || '?') + '/' + String(toast.model) }),
            },
            h('span', { className: 'dsh-ocgo-toast__mark', 'aria-hidden': 'true' }, '⚠'),
            h(
              'div',
              { className: 'dsh-ocgo-toast__body' },
              h('div', { className: 'dsh-ocgo-toast__text' }, t('guard.warning')),
              h('div', { className: 'dsh-ocgo-toast__model' }, t('guard.model', { model: toast.model })),
            ),
          ),
        ),
      )
    }

    /**
     * The "financial catastrophe" switch inside the model menu's root pane. Off keeps the
     * shared model list to the OpenCode Go models (the filter above) and moves a paid
     * selection back to one of them; on restores every model.
     */
    function CatastropheSwitch(props) {
      const { ctx, directory } = props
      useLocaleRevision(ctx)
      const t = translate(ctx)
      const on = useCatastrophe()
      const locked = Boolean(props.locked)
      const state = on ? t('catastrophe.on') : t('catastrophe.off')
      const toggle = () => {
        if (locked) return
        const next = !modeStore.get()
        modeStore.set(next)
        if (!next && directory && typeof directory.select === 'function') {
          try {
            const snapshot = directory.store.getSnapshot()
            const current = snapshot.current
            if (!current || !ALLOWED_MODELS.includes(current.model)) {
              const target = allowedSelectionIn(directory)
              if (target) Promise.resolve(directory.select(target)).catch(() => {})
            }
          } catch {
            // A failed fallback keeps the current model; the guard row still warns.
          }
        }
        reportDiag({ phase: 'catastrophe-toggle', catastropheOn: next })
      }
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': on,
          'aria-label': t('catastrophe.label') + ': ' + state,
          title: t('catastrophe.hint'),
          disabled: locked,
          className: 'dsh-ocgo-switch',
          onClick: toggle,
        },
        h(
          'span',
          { className: 'dsh-ocgo-switch__copy' },
          h('span', { className: 'dsh-ocgo-switch__label' }, t('catastrophe.label')),
          h('span', { className: 'dsh-ocgo-switch__hint' }, state),
        ),
        h(
          'span',
          { className: 'dsh-ocgo-switch__track', 'data-on': on ? '' : undefined, 'aria-hidden': 'true' },
          h('span', { className: 'dsh-ocgo-switch__thumb' }),
        ),
      )
    }

    const STYLE = `
.dsh-ocgo-root{display:flex;align-items:center;flex-wrap:wrap;column-gap:10px;row-gap:4px;min-height:18px;padding:2px 2px 0;font-size:var(--dsh-content-font-size-secondary,11px);line-height:1.45;color:var(--dsw-alias-label-secondary);user-select:none}
.dsh-ocgo-root--error{gap:8px}
.dsh-ocgo-title{font-weight:500;color:var(--dsw-alias-label-primary);white-space:nowrap}
.dsh-ocgo-meter{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;border-radius:4px;outline-offset:2px}
.dsh-ocgo-meter:focus-visible{outline:1px solid var(--dsw-alias-state-success-primary)}
.dsh-ocgo-meter__label{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsh-ocgo-meter__track{display:inline-block;width:36px;height:4px;border-radius:999px;background:var(--dsw-alias-border-l2);overflow:hidden}
.dsh-ocgo-meter__fill{display:block;height:100%;border-radius:inherit;transition:width 200ms ease}
.dsh-ocgo-meter__value{min-width:26px;text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.dsh-ocgo-error{color:var(--dsw-alias-state-error-primary)}
.dsh-ocgo-stale{color:var(--dsw-alias-state-warn-primary);font-size:1.2em;line-height:1}
.dsh-ocgo-tariff{white-space:nowrap;border-radius:999px;padding:0 6px;font-size:.92em;line-height:16px;font-weight:500}
.dsh-ocgo-tariff--peak{color:var(--dsw-alias-state-warn-primary)}
.dsh-ocgo-tariff--off{color:var(--dsw-alias-label-secondary)}
.dsh-ocgo-guard{display:flex;align-items:center;gap:6px;min-height:18px;padding:2px 2px 0;font-size:var(--dsh-content-font-size-secondary,11px);font-weight:600;line-height:1.45;color:var(--dsw-alias-state-error-primary);user-select:none}
.dsh-ocgo-guard__mark{font-size:1.1em;line-height:1}
.dsh-ocgo-guard__text{white-space:nowrap}
.dsh-ocgo-switch{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:8px 12px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer}
.dsh-ocgo-switch:hover{background:var(--dsw-alias-bg-layer-2)}
.dsh-ocgo-switch:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.dsh-ocgo-switch:disabled{opacity:.5;cursor:default}
.dsh-ocgo-switch__copy{display:flex;flex-direction:column;gap:1px;min-width:0}
.dsh-ocgo-switch__label{font-weight:500;font-size:var(--dsh-content-font-size-secondary,12px);white-space:nowrap}
.dsh-ocgo-switch__hint{color:var(--dsw-alias-label-secondary);font-size:.92em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-ocgo-switch__track{position:relative;flex:none;width:32px;height:18px;border-radius:999px;background:var(--dsw-alias-border-l2);transition:background 120ms ease}
.dsh-ocgo-switch__track[data-on]{background:var(--dsw-alias-state-error-primary)}
.dsh-ocgo-switch__thumb{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-bg-base);transition:transform 120ms ease}
.dsh-ocgo-switch__track[data-on] .dsh-ocgo-switch__thumb{transform:translateX(14px)}
@keyframes dsh-ocgo-pulse{0%,100%{opacity:1}50%{opacity:.45}}
.dsh-ocgo-guard{animation:dsh-ocgo-pulse 1.6s ease-in-out 3}
@keyframes dsh-ocgo-toast-in{from{opacity:0;transform:scale(.94)}to{opacity:1;transform:none}}
.dsh-ocgo-toasts{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:9999;display:flex;flex-direction:column;align-items:center;gap:8px;max-width:min(420px,calc(100vw - 32px));pointer-events:none}
.dsh-ocgo-toast{pointer-events:auto;display:flex;align-items:flex-start;gap:10px;padding:14px 18px;border-radius:12px;border:1px solid var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-overlay);box-shadow:0 16px 48px rgba(0,0,0,.28);color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:1.45;animation:dsh-ocgo-toast-in 160ms ease-out}
.dsh-ocgo-toast__mark{color:var(--dsw-alias-state-error-primary);font-size:16px;line-height:1.2}
.dsh-ocgo-toast__text{font-weight:700;font-size:1.12em;color:var(--dsw-alias-state-error-primary);letter-spacing:.02em}
.dsh-ocgo-toast__model{margin-top:3px;color:var(--dsw-alias-label-secondary);font-size:.92em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (prefers-reduced-motion:reduce){.dsh-ocgo-guard{animation:none}.dsh-ocgo-toast{animation:none}}
@media (max-width:480px){.dsh-ocgo-title{display:none}}
`

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        reportDiag({
          phase: 'client-start',
          hasModelDirectories: typeof ctx.get === 'function' && Boolean(ctx.get('modelDirectories')),
          hasSlots: Boolean(ctx.slots),
          hasLocale: Boolean(ctx.locale),
        })
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.effect(() => ctx.locale.register(NS, DICTS))
          }
        } catch {
          // The dictionaries are optional: the component falls back to English.
        }

        /**
         * Give the guard entry the session's shared model-directory store, and keep that
         * directory filtered while the catastrophe switch leaves only Flash on the list.
         */
        function guardInject(sessionId) {
          const directory = resolveDirectory(ctx, sessionId)
          if (directory) installDirectoryFilter(ctx, directory)
          reportDiag({
            phase: 'guard-inject',
            hasResolver: typeof ctx.get === 'function' && Boolean(ctx.get('modelDirectories')),
            hasDirectory: Boolean(directory),
            session: sessionId === undefined ? null : String(sessionId),
          })
        return { directory: directory ? directory.store : undefined, sessionId }
        }

        try {
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'opencode-go-usage', order: 20 },
              function OpenCodeGoUsage() {
                return h(React.Fragment, null, h('style', null, STYLE), h(UsageMeters, { ctx }))
              },
            ),
          )
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'opencode-go-guard', order: 21, inject: guardInject },
              function OpenCodeGoGuard(props) {
                return h(React.Fragment, null, h('style', null, STYLE), h(GuardRow, { ...props, ctx }))
              },
            ),
          )
          ctx.slots.inject('conversation.input.model.options', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.model.options',
                id: 'opencode-go-catastrophe',
                order: 5,
                inject: (sessionId) => {
                  const directory = resolveDirectory(ctx, sessionId)
                  if (directory) installDirectoryFilter(ctx, directory)
                  return { directory }
                },
              },
              function OpenCodeGoCatastrophe(props) {
                return h(React.Fragment, null, h('style', null, STYLE), h(CatastropheSwitch, { ...props, ctx }))
              },
            ),
          )
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              { name: 'shell.overlay', id: 'opencode-go-toast', order: 100 },
              function OpenCodeGoToast() {
                return h(React.Fragment, null, h('style', null, STYLE), h(ToastHost, { ctx }))
              },
            ),
          )
        } catch (error) {
          reportDiag({ phase: 'slots-error', message: String((error && error.message) || error) })
        }
      },
    }
  },
})
