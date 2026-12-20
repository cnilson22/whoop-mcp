import { ApiError, rateLimited } from './error'

const BASE = 'https://api.prod.whoop.com/developer/v2/'
const MAX_PAGE_SIZE = 25
// Workers Free allows 50 external subrequests per invocation; the rest is left for OAuth refreshes.
const MAX_REQUESTS = 40
const TIMEOUT_MS = 15_000

export interface ListQuery {
  start?: string
  end?: string
  limit?: number
  next_token?: string
  fetch_all?: boolean
}

export interface Whoop {
  list(path: string, query?: ListQuery): Promise<{ records: unknown[]; next_token: string | null }>
  get(path: string): Promise<unknown>
}

/** Create one per incoming request: the request budget covers the instance's lifetime. */
export function createWhoop(token: (rejected?: string) => Promise<string>): Whoop {
  let requests = 0

  async function send(url: URL, accessToken: string): Promise<Response> {
    if (requests >= MAX_REQUESTS) {
      throw new ApiError(
        'subrequest_limit',
        `This call needs more than ${MAX_REQUESTS} WHOOP requests. Use a shorter date range, or page with next_token instead of fetch_all.`,
        503,
        { max_requests: MAX_REQUESTS },
      )
    }
    requests++
    try {
      return await fetch(url.href, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch {
      throw new ApiError('whoop_unavailable', 'Could not reach WHOOP. Try again shortly.', 502)
    }
  }

  async function request(url: URL): Promise<unknown> {
    if (!url.href.startsWith(BASE))
      throw new ApiError('invalid_path', 'Path is outside the WHOOP v2 API.', 400)

    const accessToken = await token()
    let response = await send(url, accessToken)
    if (response.status === 401) {
      await response.body?.cancel()
      response = await send(url, await token(accessToken))
    }
    if (!response.ok) {
      // Unread bodies hold one of the Worker's six connections.
      await response.body?.cancel()
      throw toError(response)
    }
    try {
      const data = await response.json()
      if (!isRecord(data)) throw invalidResponse()
      return data
    } catch {
      throw invalidResponse()
    }
  }

  return {
    get: async (path) => request(new URL(path, BASE)),

    async list(path, { start, end, limit, next_token, fetch_all } = {}) {
      const url = new URL(path, BASE)
      const pageSize = limit ?? (fetch_all ? MAX_PAGE_SIZE : undefined)
      if (start) url.searchParams.set('start', start)
      if (end) url.searchParams.set('end', end)
      if (pageSize !== undefined) url.searchParams.set('limit', String(pageSize))

      const records: unknown[] = []
      const seen = new Set<string>()
      let next = next_token || null
      do {
        // WHOOP takes `nextToken` in the query but returns `next_token` in the body.
        if (next) {
          if (seen.has(next)) throw invalidResponse()
          seen.add(next)
          url.searchParams.set('nextToken', next)
        }
        const page = parsePage(await request(url))
        records.push(...page.records)
        next = page.next_token
      } while (fetch_all && next)
      return { records, next_token: next }
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePage(body: unknown): { records: unknown[]; next_token: string | null } {
  const { records, next_token } = (body ?? {}) as { records?: unknown; next_token?: unknown }
  if (
    !Array.isArray(records) ||
    !records.every(isRecord) ||
    (next_token != null && typeof next_token !== 'string')
  )
    throw invalidResponse()
  return { records, next_token: next_token || null }
}

function invalidResponse(): ApiError {
  return new ApiError('invalid_response', 'WHOOP returned an unexpected response.', 502)
}

function toError({ status, headers }: Response): ApiError {
  if (status === 429) return rateLimited(headers)
  if (status === 401)
    return new ApiError(
      'whoop_unauthorized',
      'WHOOP rejected the refreshed access token. Reconnect WHOOP.',
      401,
    )
  if (status === 404) return new ApiError('not_found', 'WHOOP has no record at this path.', 404)
  return new ApiError('whoop_error', `WHOOP returned HTTP ${status}.`, status)
}
