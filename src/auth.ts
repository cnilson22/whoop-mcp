import { z } from 'zod'
import { ApiError, rateLimited } from './error'
import type { Env } from './index'

const oauth = 'https://api.prod.whoop.com/oauth/oauth2/'
const scopes = 'offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout'
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
})
type Pair = { access_token: string; refresh_token: string; expires_at: number }

function nonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join(
    '',
  )
}

// A single SQLite-backed object owns the active KV key names. KV alone cannot
// atomically consume state or serialize single-use refresh tokens across edges.
export class WhoopAuth {
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {}
  private get store() {
    return this.ctx.storage
  }

  fetch(request: Request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const url = new URL(request.url)
        if (url.pathname === '/oauth/start') return await this.start()
        if (url.pathname === '/oauth/callback') return await this.callback(url.searchParams)
        if (url.pathname === '/token') return await this.token(await request.text())
        return new Response(null, { status: 404 })
      } catch (e) {
        const error =
          e instanceof ApiError
            ? e
            : new ApiError('auth_unavailable', 'WHOOP authorization unavailable. Retry or reconnect.', 503)
        return Response.json(
          { code: error.code, message: error.message, details: error.details },
          { status: error.status },
        )
      }
    })
  }

  private async start() {
    const state = nonce()
    const url = new URL('auth', oauth)
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.env.WHOOP_CLIENT_ID,
      redirect_uri: this.env.WHOOP_REDIRECT_URI,
      scope: scopes,
      state,
    }).toString()
    await this.env.WHOOP_KV.put(`state:${state}`, 'pending', { expirationTtl: 300 })
    await this.store.put('pending', state)
    return Response.redirect(url.href, 302)
  }

  private async callback(query: URLSearchParams) {
    const state = query.get('state')
    const invalid = () => new Response('Invalid or expired authorization. Start again.', { status: 400 })
    if (!state || query.getAll('state').length !== 1 || state !== (await this.store.get('pending')))
      return invalid()
    const key = `state:${state}`
    if (!(await this.env.WHOOP_KV.get(key))) return invalid()
    await this.store.delete('pending')
    await this.cleanup(key)
    const code = query.get('code')
    if (!code || query.has('error') || query.getAll('code').length !== 1) return invalid()
    await this.exchange({ grant_type: 'authorization_code', code, redirect_uri: this.env.WHOOP_REDIRECT_URI })
    return new Response('WHOOP connected. You can close this tab.')
  }

  // Only called after the authoritative pointer has changed. A stale key cannot
  // reactivate consumed state or make the previous token pair current again.
  private async cleanup(key: string) {
    try {
      await this.env.WHOOP_KV.delete(key)
    } catch {
      // Retry transient failures without exposing KV keys or failing a committed grant.
      await this.env.WHOOP_KV.delete(key).catch(() => console.warn('WHOOP KV cleanup failed'))
    }
  }

  private async exchange(params: Record<string, string>) {
    const response = await fetch(`${oauth}token`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
      body: new URLSearchParams({
        ...params,
        client_id: this.env.WHOOP_CLIENT_ID,
        client_secret: this.env.WHOOP_CLIENT_SECRET,
      }),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 429) throw rateLimited(response.headers)
      throw new ApiError('oauth_failed', 'WHOOP authorization failed. Reconnect via /oauth/start.', 502)
    }
    const data = tokenResponse.parse(await response.json())
    const refresh_token = data.refresh_token ?? params.refresh_token
    if (!refresh_token) throw new ApiError('offline_required', 'Reconnect WHOOP with the offline scope.', 502)
    const pair: Pair = {
      access_token: data.access_token,
      refresh_token,
      expires_at: Date.now() + 1000 * data.expires_in,
    }
    // Immutable keys avoid stale cached values and KV's per-key write limit.
    const previous = await this.store.get<string>('active')
    const key = `tokens:${nonce()}`
    await this.env.WHOOP_KV.put(key, JSON.stringify(pair))
    await this.store.put('active', key)
    if (previous) await this.cleanup(previous)
    return pair
  }

  private async token(rejectedAccessToken: string) {
    const key = await this.store.get<string>('active')
    if (!key) throw new ApiError('not_connected', 'Connect WHOOP via /oauth/start.', 409)
    let pair = await this.env.WHOOP_KV.get<Pair>(key, 'json')
    if (!pair) throw new ApiError('tokens_unavailable', 'Retry shortly or reconnect WHOOP.', 503)
    if (pair.expires_at <= Date.now() + 60_000 || rejectedAccessToken === pair.access_token) {
      pair = await this.exchange({
        grant_type: 'refresh_token',
        refresh_token: pair.refresh_token,
        scope: 'offline',
      })
    }
    return new Response(pair.access_token)
  }
}

// Share the current token across one MCP call, including its parallel list requests.
export function tokenProvider(env: Env) {
  let current: Promise<string> | undefined
  async function read(rejectedAccessToken?: string) {
    const res = await env.AUTH.getByName('owner').fetch('https://auth.internal/token', {
      method: 'POST',
      body: rejectedAccessToken,
    })
    if (!res.ok) {
      const error = await res.json<{ code: string; message: string; details?: Record<string, unknown> }>()
      throw new ApiError(error.code, error.message, res.status, error.details)
    }
    return res.text()
  }
  return async (rejectedAccessToken?: string) => {
    current ??= read()
    // A late 401 for an older token can reuse a refresh already in progress.
    const observed = current
    if (rejectedAccessToken && (await observed) === rejectedAccessToken && current === observed) {
      current = read(rejectedAccessToken)
    }
    return current
  }
}
