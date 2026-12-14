/**
 * Host half of the OpenCode Go usage meters.
 *
 * Reads the OpenCode Go allowance (5-hour rolling, weekly, monthly) from
 * `https://opencode.ai/zen/go/v1/usage` with the credential the model route
 * already uses, keeps a short cache, and serves it to the Client half over a
 * same-origin HTTP route. No model request is made and nothing is written to
 * the Session log.
 */

const DEFAULTS = {
  baseURL: 'https://opencode.ai',
  apiKeyEnv: 'OPENCODE_GO_API_KEY',
  refreshMs: 60_000,
  timeoutMs: 10_000,
}

/** @type {string[]} */
export const inject = ['webServer', 'credentials']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const baseURL = String(config.baseURL || DEFAULTS.baseURL).replace(/\/+$/, '')
  const apiKeyEnv = String(config.apiKeyEnv || DEFAULTS.apiKeyEnv)
  const refreshMs = clamp(Number(config.refreshMs) || DEFAULTS.refreshMs, 5_000, 3_600_000)
  const timeoutMs = clamp(Number(config.timeoutMs) || DEFAULTS.timeoutMs, 1_000, 60_000)

  /** @type {{ at: number, data: object } | null} */
  let cache = null
  /** @type {Promise<object> | null} */
  let inflight = null

  async function resolveKey() {
    const credentials = ctx.credentials
    if (credentials && typeof credentials.resolve === 'function') {
      try {
        const resolved = await credentials.resolve(apiKeyEnv)
        if (resolved && typeof resolved.value === 'string' && resolved.value.trim() !== '') return resolved.value.trim()
      } catch {
        // Fall through to the launch environment.
      }
    }
    const ambient = process.env[apiKeyEnv]
    return typeof ambient === 'string' && ambient.trim() !== '' ? ambient.trim() : undefined
  }

  async function load(force) {
    const now = Date.now()
    if (!force && cache && now - cache.at < refreshMs) {
      return { ...cache.data, cached: true }
    }
    if (inflight) return inflight
    inflight = (async () => {
      try {
        return await request()
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  async function request() {
    const key = await resolveKey()
    if (!key) {
      return failure('MISSING_CREDENTIAL', `Credential ${apiKeyEnv} is not configured.`)
    }
    let response
    try {
      response = await fetch(`${baseURL}/zen/go/v1/usage`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          'user-agent': 'deepseek-harness-opencode-go-usage/1.0',
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      return failure(error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK', describe(error))
    }

    const text = await response.text().catch(() => '')
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        return failure('UNAUTHORIZED', `OpenCode rejected the credential (HTTP ${response.status}).`)
      }
      return failure(`HTTP_${response.status}`, `OpenCode returned HTTP ${response.status}.`)
    }

    let body
    try {
      body = JSON.parse(text)
    } catch {
      return failure('BAD_RESPONSE', 'OpenCode returned a response that is not JSON.')
    }
    const usage = normalize(body)
    if (!usage) return failure('BAD_RESPONSE', 'OpenCode returned a response without usage meters.')

    const data = {
      ok: true,
      provider: 'opencode-go',
      fetchedAt: new Date().toISOString(),
      usage,
    }
    cache = { at: Date.now(), data }
    return data
  }

  function failure(code, message) {
    // A stale reading beats no reading: keep the bars on screen and say why.
    if (cache) {
      return { ...cache.data, ok: true, stale: true, warning: { code, message } }
    }
    return { ok: false, error: { code, message } }
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/opencode-go/usage',
      resource: async (request) => {
        const force = new URL(request.url).searchParams.get('refresh') === '1'
        let payload
        try {
          payload = await load(force)
        } catch (error) {
          payload = { ok: false, error: { code: 'INTERNAL', message: describe(error) } }
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      },
    }),
  )

  // Last client-half reports, so a problem in the page can be read back without a debugger.
  const diagnostics = []

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/opencode-go/diagnostics',
      resource: async (request) => {
        // The Web carrier answers only GET/HEAD on a resource route, so a report rides the query.
        const raw = new URL(request.url).searchParams.get('report')
        if (typeof raw === 'string' && raw.length > 0 && raw.length <= 4_000) {
          let body
          try {
            body = JSON.parse(raw)
          } catch {
            body = undefined
          }
          if (body && typeof body === 'object') {
            diagnostics.push({ receivedAt: new Date().toISOString(), report: body })
            if (diagnostics.length > 50) diagnostics.splice(0, diagnostics.length - 50)
          }
        }
        const payload = { ok: true, entries: diagnostics }
        try {
          const modules = typeof ctx.get === 'function' ? ctx.get('clientModules') : undefined
          const graph = modules && typeof modules.graph === 'function' ? modules.graph() : undefined
          if (graph && Array.isArray(graph.entries)) {
            payload.clientGraph = {
              rev: graph.rev,
              entries: graph.entries.map((entry) => ({ id: entry.id, url: entry.url, rev: entry.rev })),
            }
          } else {
            payload.clientGraph = null
          }
        } catch (error) {
          payload.clientGraph = { error: describe(error) }
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          },
        })
      },
    }),
  )
}

function normalize(body) {
  const usage = body && typeof body === 'object' ? body.usage : undefined
  if (!usage || typeof usage !== 'object') return null
  const rolling = meter(usage.rolling)
  const weekly = meter(usage.weekly)
  const monthly = meter(usage.monthly)
  if (!rolling && !weekly && !monthly) return null
  return { rolling, weekly, monthly }
}

function meter(value) {
  if (!value || typeof value !== 'object') return null
  const percent = Number(value.percent)
  if (!Number.isFinite(percent)) return null
  const clamped = clamp(percent, 0, 100)
  const resetsAt = typeof value.resetsAt === 'string' && value.resetsAt !== '' ? value.resetsAt : undefined
  return {
    percent: clamped,
    // Older responses carry only the percentage, so a full meter also means the window is spent.
    limited: value.status === 'rate-limited' || clamped >= 100,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function describe(error) {
  if (!error) return 'Unknown error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}
