import { afterEach, expect, it, vi } from 'vitest'
import { WhoopAuth } from '../src/auth'
import type { Env } from '../src/index'

afterEach(() => vi.unstubAllGlobals())

it('keeps one-use state and the new active pair when KV cleanup fails', async () => {
  const kv = new Map<string, string>()
  const storage = new Map<string, string>()
  const auth = new WhoopAuth(
    {
      storage: {
        get: storage.get.bind(storage),
        put: storage.set.bind(storage),
        delete: storage.delete.bind(storage),
      },
      blockConcurrencyWhile: (fn: () => Promise<Response>) => fn(),
    } as unknown as DurableObjectState,
    {
      WHOOP_CLIENT_ID: 'fixture-client',
      WHOOP_CLIENT_SECRET: 'fixture-secret',
      WHOOP_REDIRECT_URI: 'https://worker.example/oauth/callback',
      WHOOP_KV: {
        put: (key: string, value: string) => kv.set(key, value),
        get: (key: string, mode?: string) =>
          mode === 'json' ? JSON.parse(kv.get(key) ?? 'null') : kv.get(key),
        delete: async () => {
          throw new Error('KV delete unavailable')
        },
      },
    } as unknown as Env,
  )
  let grant = 0
  vi.stubGlobal('fetch', async () =>
    Response.json({ access_token: `access-${++grant}`, refresh_token: `refresh-${grant}`, expires_in: 3600 }),
  )
  const start = await auth.fetch(new Request('https://worker.example/oauth/start'))
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state')
  const callback = new Request(`https://worker.example/oauth/callback?state=${state}&code=sample`)
  expect((await auth.fetch(callback)).status).toBe(200)
  expect((await auth.fetch(callback)).status).toBe(400)
  const token = (body?: string) =>
    auth.fetch(new Request('https://auth.internal/token', { method: 'POST', body }))
  expect(await (await token('access-1')).text()).toBe('access-2')
  expect(await (await token()).text()).toBe('access-2')
  expect(grant).toBe(2)
})
