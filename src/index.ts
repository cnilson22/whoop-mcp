import { tokenProvider } from './auth'
import { mcp } from './mcp'
import { createWhoop } from './whoop'

export interface Env {
  WHOOP_KV: KVNamespace
  AUTH: DurableObjectNamespace
  WHOOP_CLIENT_ID: string
  WHOOP_CLIENT_SECRET: string
  WHOOP_REDIRECT_URI: string
  MCP_AUTH_TOKEN: string
}

async function authorized(request: Request, secret: string) {
  const supplied = /^Bearer +([^\s,]+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1]
  if (!secret || !supplied) return false
  const digest = (value: string) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  const [actual, expected] = await Promise.all([digest(supplied), digest(secret)])
  return crypto.subtle.timingSafeEqual(actual, expected)
}

export { WhoopAuth } from './auth'

async function route(request: Request, env: Env) {
  const url = new URL(request.url)
  if (!['/mcp', '/oauth/start', '/oauth/callback'].includes(url.pathname))
    return new Response(null, { status: 404 })
  if (url.pathname !== '/oauth/callback' && !(await authorized(request, env.MCP_AUTH_TOKEN))) {
    return new Response('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer realm="whoop-mcp"' },
    })
  }
  const origin = request.headers.get('Origin')
  if (origin !== null && origin !== url.origin) return new Response(null, { status: 403 })
  if (url.pathname.startsWith('/oauth/')) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })
    if (
      !env.WHOOP_CLIENT_ID ||
      !env.WHOOP_CLIENT_SECRET ||
      env.WHOOP_REDIRECT_URI !== `${url.origin}/oauth/callback`
    ) {
      return new Response('Check WHOOP configuration.', { status: 503 })
    }
    return env.AUTH.getByName('owner').fetch(url.href, { redirect: 'manual' })
  }
  return mcp(request, createWhoop(tokenProvider(env)))
}

export default {
  async fetch(request: Request, env: Env) {
    let response: Response
    try {
      response = await route(request, env)
    } catch {
      response = new Response('Service unavailable', { status: 503 })
    }
    const result = new Response(response.body, response)
    result.headers.set('Cache-Control', 'no-store')
    result.headers.set('Referrer-Policy', 'no-referrer')
    result.headers.set('X-Content-Type-Options', 'nosniff')
    return result
  },
}
