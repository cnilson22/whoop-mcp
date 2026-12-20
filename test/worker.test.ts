import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Response as EdgeResponse, Miniflare } from 'miniflare'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import cycles from './fixtures/cycle.json'
import recovery from './fixtures/recovery.json'
import sleeps from './fixtures/sleep.json'
import workouts from './fixtures/workout.json'

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Missing fixture or expected response field')
  return value
}

const origin = 'https://worker.example'
const bearer = 'Bearer fixture-owner'
const upstream: { url: URL; auth: string | null; body: string; method: string }[] = []
let respond = (_path: string, _auth: string | null) => new EdgeResponse(null, { status: 500 })
let mf: Miniflare
let script: string

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ['src/index.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
  })
  script = required(bundle.outputFiles[0]).text
})

beforeEach(async () => {
  upstream.length = 0
  respond = () => new EdgeResponse(null, { status: 500 })
  mf = new Miniflare(
    convertV4MiniflareOptions({
      script,
      modules: true,
      compatibilityDate: '2026-06-01',
      kvNamespaces: ['WHOOP_KV'],
      durableObjects: { AUTH: { className: 'WhoopAuth', useSQLite: true } },
      bindings: {
        MCP_AUTH_TOKEN: 'fixture-owner',
        WHOOP_CLIENT_ID: 'fixture-client',
        WHOOP_CLIENT_SECRET: 'fixture-secret',
        WHOOP_REDIRECT_URI: `${origin}/oauth/callback`,
      },
      outboundService: async (req) => {
        const url = new URL(req.url)
        const auth = req.headers.get('authorization')
        upstream.push({ url, auth, method: req.method, body: await req.text() })
        return respond(url.pathname, auth)
      },
    }),
  )
  await mf.ready
})
afterEach(async () => {
  await mf?.dispose()
})

function request(path: string, auth = bearer, method = 'GET') {
  return mf.dispatchFetch(origin + path, {
    method,
    headers: auth ? { authorization: auth } : {},
    redirect: 'manual',
  })
}
it('protects MCP and account setup on every method', async () => {
  for (const path of ['/mcp', '/oauth/start']) {
    for (const auth of ['', 'Bearer fixture-wrong', 'Basic fixture-owner']) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        expect((await request(path, auth, method)).status).toBe(401)
      }
    }
  }
  expect((await request('/mcp')).status).toBe(405)
  expect((await request('/token')).status).toBe(404)
})

const tokenPath = '/oauth/oauth2/token'
const pair = (version: number, expires_in = 3600) =>
  EdgeResponse.json({
    token_type: 'bearer',
    access_token: `access-${version}`,
    refresh_token: `refresh-${version}`,
    expires_in,
  })

async function start() {
  const res = await request('/oauth/start')
  expect(res.status).toBe(302)
  const url = new URL(required(res.headers.get('location')))
  expect(url.origin + url.pathname).toBe('https://api.prod.whoop.com/oauth/oauth2/auth')
  expect(url.searchParams.get('redirect_uri')).toBe(`${origin}/oauth/callback`)
  expect(url.searchParams.get('scope')?.split(' ').sort()).toEqual([
    'offline',
    'read:body_measurement',
    'read:cycles',
    'read:profile',
    'read:recovery',
    'read:sleep',
    'read:workout',
  ])
  const state = required(url.searchParams.get('state'))
  expect(state).toMatch(/^[a-f0-9]{64}$/)
  return `/oauth/callback?code=fixture-code&state=${state}`
}
async function connect(version = 1, ttl = 3600) {
  respond = (path) => (path === tokenPath ? pair(version, ttl) : new EdgeResponse(null, { status: 404 }))
  const callback = await start()
  const res = await request(callback, '')
  expect(res.status).toBe(200)
  expect(await res.text()).not.toContain('access-')
  return callback
}
it('binds a short-lived one-use OAuth state to the owner and persists the complete pair in KV', async () => {
  upstream.length = 0
  const stale = await start()
  const current = await start()
  expect(current).not.toBe(stale)
  const kv = await mf.getKVNamespace('WHOOP_KV')
  const states = await kv.list({ prefix: 'state:' })
  expect(
    states.keys.some(
      (k) => k.expiration && k.expiration > Date.now() / 1000 && k.expiration <= Date.now() / 1000 + 301,
    ),
  ).toBe(true)
  for (const path of [stale, `${current}0`, '/oauth/callback?code=foo']) {
    expect((await request(path, '')).status).toBe(400)
  }
  const callback = await connect()
  expect((await request(callback, '')).status).toBe(400)
  expect(upstream).toHaveLength(1)
  expect(required(upstream[0]).url.href).toBe(`https://api.prod.whoop.com${tokenPath}`)
  expect(Object.fromEntries(new URLSearchParams(required(upstream[0]).body))).toEqual({
    grant_type: 'authorization_code',
    client_id: 'fixture-client',
    client_secret: 'fixture-secret',
    redirect_uri: `${origin}/oauth/callback`,
    code: 'fixture-code',
  })
  expect(await storedPair()).toMatchObject({ access_token: 'access-1', refresh_token: 'refresh-1' })
})
async function storedPair() {
  const kv = await mf.getKVNamespace('WHOOP_KV')
  const { keys } = await kv.list({ prefix: 'tokens:' })
  expect(keys).toHaveLength(1)
  return kv.get(required(keys[0]).name, 'json')
}

const profile = { user_id: 10129, first_name: 'Sam', last_name: 'Example', email: 'sam@example.org' }
const headers = {
  authorization: bearer,
  accept: 'application/json, text/event-stream',
  'content-type': 'application/json',
}
function post(message: unknown, extra: Record<string, string> = {}) {
  return mf.dispatchFetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { ...headers, ...extra },
    body: JSON.stringify(message),
  })
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const response = await post({
    jsonrpc: '2.0',
    id: 'check',
    method: 'tools/call',
    params: { name, arguments: args },
  })
  expect(response.status).toBe(200)
  const data = (await response.json()) as {
    id: string
    result: { isError?: boolean; structuredContent: unknown; content: { text: string }[] }
  }
  expect(data.id).toBe('check')
  expect(JSON.parse(required(data.result.content[0]).text)).toEqual(data.result.structuredContent)
  return data.result
}

it('connects the official MCP client over Streamable HTTP, lists tools and reads a profile', async () => {
  await connect()
  respond = (path) =>
    path === '/developer/v2/user/profile/basic'
      ? EdgeResponse.json(profile)
      : new EdgeResponse(null, { status: 404 })
  const client = new Client({ name: 'fixture', version: '1' })
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', await mf.ready), {
    requestInit: { headers: { authorization: bearer } },
  })
  try {
    await client.connect(transport)
    expect(client.getServerVersion()?.name).toBe('whoop-mcp')
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_body_measurement',
      'get_cycle_by_id',
      'get_cycles',
      'get_daily_readiness',
      'get_recovery',
      'get_sleep',
      'get_sleep_by_id',
      'get_user_profile',
      'get_weekly_trends',
      'get_workout_by_id',
      'get_workouts',
    ])
    expect((await client.callTool({ name: 'get_user_profile' })).structuredContent).toEqual(profile)
  } finally {
    await client.close()
  }
})

it('refreshes once across simultaneous 401s and uses the rotated pair on the next refresh', async () => {
  await connect()
  upstream.length = 0
  let version = 1
  respond = (path, auth) => {
    if (path === tokenPath) return pair(++version)
    return auth === 'Bearer access-1' ? new EdgeResponse(null, { status: 401 }) : EdgeResponse.json(profile)
  }
  const results = await Promise.all([call('get_user_profile'), call('get_user_profile')])
  expect(results.map((r) => r.structuredContent)).toEqual([profile, profile])
  expect(version).toBe(2)
  expect(await storedPair()).toMatchObject({ access_token: 'access-2', refresh_token: 'refresh-2' })
  respond = (path) => (path === tokenPath ? pair(++version) : new EdgeResponse(null, { status: 401 }))
  const failed = await call('get_user_profile')
  expect(failed).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'whoop_unauthorized', status: 401 } },
  })
  const grants = upstream
    .filter((r) => r.url.pathname === tokenPath)
    .map((r) => Object.fromEntries(new URLSearchParams(r.body)))
  expect(grants).toEqual(
    [1, 2].map((i) => ({
      grant_type: 'refresh_token',
      refresh_token: `refresh-${i}`,
      scope: 'offline',
      client_id: 'fixture-client',
      client_secret: 'fixture-secret',
    })),
  )
})

const bodyMeasurement = { height_meter: 1.8, weight_kilogram: 77.2, max_heart_rate: 185 }
const sleepId = required(sleeps.records[0]).id
const workoutId = required(workouts.records[0]).id
const detailCases = [
  ['get_user_profile', {}, 'user/profile/basic', profile],
  ['get_body_measurement', {}, 'user/measurement/body', bodyMeasurement],
  ['get_cycle_by_id', { cycle_id: 1003 }, 'cycle/1003', cycles.records[0]],
  ['get_recovery', { cycle_id: '1003' }, 'cycle/1003/recovery', recovery.records[0]],
  ['get_sleep_by_id', { sleep_id: sleepId }, `activity/sleep/${sleepId}`, sleeps.records[0]],
  ['get_workout_by_id', { workout_id: workoutId }, `activity/workout/${workoutId}`, workouts.records[0]],
] as const
const collections = [
  ['get_cycles', 'cycle', cycles],
  ['get_recovery', 'recovery', recovery],
  ['get_sleep', 'activity/sleep', sleeps],
  ['get_workouts', 'activity/workout', workouts],
] as const
const base = 'https://api.prod.whoop.com/developer/v2/'
it.each(detailCases)(
  'calls %s with exact v2 path and returns the whole record',
  async (name, args, path, record) => {
    await connect()
    upstream.length = 0
    respond = () => EdgeResponse.json(record)
    expect((await call(name, args)).structuredContent).toEqual(record)
    expect(upstream).toHaveLength(1)
    expect(upstream[0]).toMatchObject({ method: 'GET', auth: 'Bearer access-1' })
    expect(required(upstream[0]).url.href).toBe(base + path)
  },
)

it.each(collections)('paginates %s with the v2 cursor and date filters', async (name, path, page) => {
  await connect()
  upstream.length = 0
  let pageIndex = 0
  respond = () => {
    const records = page.records.slice(pageIndex, pageIndex + 2)
    pageIndex += 2
    return EdgeResponse.json({
      records,
      next_token: pageIndex < page.records.length ? `more+${pageIndex}` : null,
    })
  }
  const query = { start: '2026-12-01T00:00:00-08:00', end: '2026-12-18T00:00:00Z' }
  expect(
    (await call(name, { ...query, limit: 2, next_token: 'from+here', fetch_all: true })).structuredContent,
  ).toEqual(page)
  expect(upstream.length).toBe(Math.ceil(page.records.length / 2))
  for (const [index, { url, method }] of upstream.entries()) {
    expect(method).toBe('GET')
    expect(url.origin + url.pathname).toBe(base + path)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...query,
      limit: '2',
      nextToken: index === 0 ? 'from+here' : `more+${index * 2}`,
    })
  }
})

it('runs both summaries through MCP and refreshes an expiring grant before the first GET', async () => {
  await connect(1, 10)
  upstream.length = 0
  const data = new Map<string, unknown>(collections.map(([, path, page]) => [`/developer/v2/${path}`, page]))
  data.set('/developer/v2/cycle/1003/recovery', recovery.records[0])
  respond = (path) => (path === tokenPath ? pair(2) : EdgeResponse.json(data.get(path)))
  expect((await call('get_daily_readiness')).structuredContent).toMatchObject({
    cycle: { id: 1003 },
    recovery: { score_pct: 72 },
    sleep: { asleep_h: 7.5 },
    recent_workouts: [{ minutes: 45 }, { minutes: 60 }, { minutes: 30 }],
  })
  for (const args of [{}, { days: 90 }]) {
    expect((await call('get_weekly_trends', args)).structuredContent).toMatchObject({
      period: { days: args.days ?? 7 },
      daily: expect.any(Array),
    })
  }
  expect(required(upstream[0]).url.pathname).toBe(tokenPath)
  expect(upstream.slice(1).every((r) => r.auth === 'Bearer access-2')).toBe(true)
})
it('stops invalid ranges, page sizes, windows and IDs before contacting WHOOP', async () => {
  upstream.length = 0
  for (const [name, args] of [
    ['get_sleep', { start: '2026-02-30T00:00:00Z' }],
    ['get_workouts', { start: '2026-01-02T10:00:00Z', end: '2026-01-02T11:00:00+03:00' }],
    ['get_cycles', { limit: 26 }],
    ['get_recovery', { cycle_id: 1003, fetch_all: true }],
    ['get_weekly_trends', { days: 0 }],
    ['get_weekly_trends', { days: 91 }],
    ['get_workout_by_id', { workout_id: '../profile' }],
    ['get_sleep_by_id', { sleep_id: 12 }],
    ['get_cycle_by_id', { cycle_id: -1 }],
    ['get_user_profile', { another: true }],
  ] as const) {
    expect(await call(name, args)).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'invalid_arguments' } },
    })
  }
  expect(upstream).toHaveLength(0)
})
it('exposes retry timing without leaking upstream error bodies', async () => {
  await connect()
  respond = () => new EdgeResponse('private details', { status: 429, headers: { 'X-RateLimit-Reset': '31' } })
  const result = await call('get_daily_readiness')
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'rate_limited', status: 429, details: { retry_after_seconds: 31 } } },
  })
  expect(JSON.stringify(result)).not.toContain('private details')
})
it('validates HTTP and JSON-RPC envelopes and acknowledges notifications', async () => {
  const ping = { jsonrpc: '2.0', method: 'ping', id: 0 }
  expect((await post(ping, { origin: 'https://elsewhere.example' })).status).toBe(403)
  expect((await post(ping, { 'mcp-protocol-version': 'invalid' })).status).toBe(400)
  expect((await post(ping, { 'content-type': 'text/plain' })).status).toBe(415)
  expect((await post([ping])).status).toBe(400)
  expect(await (await post(ping)).json()).toEqual({ jsonrpc: '2.0', id: 0, result: {} })
  expect(await (await post({ ...ping, method: 'nonsense' })).json()).toMatchObject({
    id: 0,
    error: { code: -32601 },
  })
  expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
})
it('consumes denied state and never replaces the grant with incomplete credentials', async () => {
  await connect()
  const denied = await start()
  expect((await request(`${denied}&error=access_denied`, '')).status).toBe(400)
  expect((await request(denied, '')).status).toBe(400)
  respond = () => EdgeResponse.json({ access_token: 'broken', expires_in: 3600 })
  expect((await request(await start(), '')).status).toBe(502)
  expect(await storedPair()).toMatchObject({ refresh_token: 'refresh-1' })
})

it('rejects a callback after KV expiration and serializes concurrent callback attempts', async () => {
  const expired = await start()
  const kv = await mf.getKVNamespace('WHOOP_KV')
  const state = new URL(expired, origin).searchParams.get('state')
  await kv.delete(`state:${state}`)
  upstream.length = 0
  expect((await request(expired, '')).status).toBe(400)
  const callback = await start()
  respond = () => pair(1)
  const responses = await Promise.all([request(callback, ''), request(callback, '')])
  expect(responses.map((r) => r.status).sort()).toEqual([200, 400])
  expect(upstream).toHaveLength(1)
})

it('returns the same structured rate limit for refresh and leaves the pair in place', async () => {
  await connect(1, 10)
  respond = () => new EdgeResponse(null, { status: 429, headers: { 'Retry-After': '15' } })
  expect(await call('get_cycles')).toMatchObject({
    isError: true,
    structuredContent: { error: { status: 429, code: 'rate_limited', details: { retry_after_seconds: 15 } } },
  })
  expect(await storedPair()).toMatchObject({ refresh_token: 'refresh-1' })
})

it('rejects non-object WHOOP responses before emitting invalid MCP structuredContent', async () => {
  await connect()
  respond = () => EdgeResponse.json(['wrong schema'])
  expect(await call('get_body_measurement')).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'invalid_response' } },
  })
})

it('does not accept a cycle ID beyond WHOOP signed int64', async () => {
  upstream.length = 0
  const result = await call('get_cycle_by_id', { cycle_id: '9223372036854775808' })
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: 'invalid_arguments' } } })
  expect(upstream).toHaveLength(0)
})

it('reports missing consent without contacting WHOOP', async () => {
  expect(await call('get_cycles')).toMatchObject({
    isError: true,
    structuredContent: { error: { status: 409, code: 'not_connected' } },
  })
  expect(upstream).toHaveLength(0)
})

it('reports malformed upstream cycle timestamps as a WHOOP response error', async () => {
  await connect()
  respond = () => EdgeResponse.json({ records: [{ ...cycles.records[0], start: 'invalid' }] })
  expect(await call('get_daily_readiness')).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'invalid_response', status: 502 } },
  })
})

it('shares refresh among parallel trend requests when WHOOP rejects the same access token', async () => {
  await connect()
  upstream.length = 0
  respond = (path, auth) => {
    if (path === tokenPath) return pair(2)
    if (auth === 'Bearer access-1') return new EdgeResponse(null, { status: 401 })
    return EdgeResponse.json({ records: [], next_token: null })
  }
  expect(await call('get_weekly_trends')).toMatchObject({ isError: false, structuredContent: { daily: [] } })
  expect(upstream.filter((r) => r.url.pathname === tokenPath)).toHaveLength(1)
  expect(upstream.filter((r) => r.auth === 'Bearer access-2')).toHaveLength(4)
})

it('accepts null for empty parameters without bypassing required arguments', async () => {
  await connect()
  respond = () => EdgeResponse.json(profile)
  const base = { jsonrpc: '2.0', id: 10 }
  const list = await post({ ...base, method: 'tools/list', params: null })
  expect(await list.json()).toMatchObject({ result: { tools: expect.any(Array) } })
  const invoke = async (name: string) =>
    (await post({ ...base, method: 'tools/call', params: { name, arguments: null } })).json()
  expect(await invoke('get_user_profile')).toMatchObject({ result: { structuredContent: profile } })
  expect(await invoke('get_cycle_by_id')).toMatchObject({ result: { isError: true } })
})

it('negotiates future requested versions in initialize and rejects unsupported HTTP headers', async () => {
  const init = {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2099-01-01',
      clientInfo: { name: 'fixture', version: '1' },
      capabilities: {},
    },
  }
  expect(await (await post(init)).json()).toMatchObject({ result: { protocolVersion: '2025-11-25' } })
  expect((await post(init, { 'mcp-protocol-version': '2099-01-01' })).status).toBe(400)
})

it('recovers the referenced sleep by ID if it is missing from the cycle time window', async () => {
  await connect()
  const data = new Map<string, unknown>([
    ['cycle', cycles],
    ['cycle/1003/recovery', recovery.records[0]],
    ['activity/sleep', { records: [] }],
    ['activity/workout', { records: [] }],
    [`activity/sleep/${sleepId}`, sleeps.records[0]],
  ])
  respond = (path) => EdgeResponse.json(data.get(path.slice('/developer/v2/'.length)))
  expect((await call('get_daily_readiness')).structuredContent).toMatchObject({ sleep: { asleep_h: 7.5 } })
})
