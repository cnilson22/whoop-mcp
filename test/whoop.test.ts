import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../src/error'
import { createWhoop } from '../src/whoop'

const BASE = 'https://api.prod.whoop.com/developer/v2/'
const cycle = (id: number) => ({
  id,
  user_id: 10129,
  created_at: '2026-12-01T11:25:44.774Z',
  updated_at: '2026-12-01T14:25:44.774Z',
  start: '2026-12-01T02:25:44.774Z',
  end: '2026-12-02T02:25:44.774Z',
  timezone_offset: '-08:00',
  score_state: 'SCORED',
  score: { strain: 5.2951527, kilojoule: 8288.297, average_heart_rate: 68, max_heart_rate: 141 },
})

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
const token = vi.fn<(rejected?: string) => Promise<string>>()
const urlOf = (call: number) => new URL(String(fetchMock.mock.calls[call]?.[0]))
const authOf = (call: number) => new Headers(fetchMock.mock.calls[call]?.[1]?.headers).get('authorization')

beforeEach(() => {
  fetchMock.mockReset()
  token.mockReset().mockImplementation(async (rejected) => (rejected ? 'fresh' : 'stale'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

describe('requests', () => {
  it('GETs a v2 path with the bearer token', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(cycle(93845)))
    await expect(createWhoop(token).get('cycle/93845')).resolves.toEqual(cycle(93845))
    expect(urlOf(0).href).toBe(`${BASE}cycle/93845`)
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('GET')
    expect(authOf(0)).toBe('Bearer stale')
  })

  it.each(['https://evil.example/x', '//evil.example/x', '../v1/cycle', '/cycle'])(
    'never sends the token outside the v2 base: %s',
    async (path) => {
      await expect(createWhoop(token).get(path)).rejects.toMatchObject({ code: 'invalid_path' })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )
})

describe('list', () => {
  it('returns one page and sends nextToken in camelCase', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ records: [cycle(1)], next_token: 'p3' }))
    const query = {
      start: '2026-12-01T00:00:00.000Z',
      end: '2026-12-08T00:00:00.000Z',
      limit: 5,
      next_token: 'a+b/c=',
    }
    await expect(createWhoop(token).list('cycle', query)).resolves.toEqual({
      records: [cycle(1)],
      next_token: 'p3',
    })
    expect(Object.fromEntries(urlOf(0).searchParams)).toEqual({
      start: query.start,
      end: query.end,
      limit: '5',
      nextToken: 'a+b/c=',
    })
  })

  it.each([{}, { next_token: '' }, { next_token: null }])(
    'normalizes an absent next token: %j',
    async (tail) => {
      fetchMock.mockResolvedValueOnce(Response.json({ records: [], ...tail }))
      await expect(createWhoop(token).list('recovery')).resolves.toEqual({ records: [], next_token: null })
      expect(urlOf(0).search).toBe('')
    },
  )

  it('fetch_all follows every page in order, keeping the filters', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ records: [cycle(3), cycle(2)], next_token: 'p2' }))
      .mockResolvedValueOnce(Response.json({ records: [], next_token: 'p3' }))
      .mockResolvedValueOnce(Response.json({ records: [cycle(1)] }))
    const start = '2026-12-01T00:00:00.000Z'
    await expect(createWhoop(token).list('cycle', { start, fetch_all: true })).resolves.toEqual({
      records: [cycle(3), cycle(2), cycle(1)],
      next_token: null,
    })
    expect([0, 1, 2].map((i) => Object.fromEntries(urlOf(i).searchParams))).toEqual([
      { start, limit: '25' },
      { start, limit: '25', nextToken: 'p2' },
      { start, limit: '25', nextToken: 'p3' },
    ])
  })

  it('shares one budget across parallel lists and errors instead of truncating', async () => {
    let index = 0
    fetchMock.mockImplementation(async () =>
      Response.json({ records: [cycle(1)], next_token: String(++index) }),
    )
    const whoop = createWhoop(token)
    const results = await Promise.allSettled(
      ['cycle', 'recovery', 'activity/sleep', 'activity/workout'].map((p) =>
        whoop.list(p, { fetch_all: true }),
      ),
    )
    for (const r of results) {
      expect(r).toMatchObject({
        status: 'rejected',
        reason: { code: 'subrequest_limit', details: { max_requests: 40 } },
      })
    }
    expect(fetchMock).toHaveBeenCalledTimes(40)
    await expect(whoop.get('cycle/1')).rejects.toMatchObject({ code: 'subrequest_limit' })

    fetchMock.mockImplementation(async () => Response.json(cycle(1)))
    await expect(createWhoop(token).get('cycle/1')).resolves.toEqual(cycle(1))
  })
})

describe('401', () => {
  it('refreshes with the rejected token and retries once', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(cycle(1)))
    await expect(createWhoop(token).get('cycle/1')).resolves.toEqual(cycle(1))
    expect(token.mock.calls).toEqual([[], ['stale']])
    expect([authOf(0), authOf(1)]).toEqual(['Bearer stale', 'Bearer fresh'])
  })

  it('gives up after the second 401', async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 401 }))
    await expect(createWhoop(token).get('cycle/1')).rejects.toMatchObject({
      code: 'whoop_unauthorized',
      status: 401,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('passes a token provider failure through unchanged', async () => {
    const error = new ApiError('reauthorize', 'Reconnect WHOOP', 401)
    token.mockRejectedValueOnce(error)
    await expect(createWhoop(token).get('cycle/1')).rejects.toBe(error)
  })
})

describe('errors', () => {
  it('returns structured rate limit details without retrying', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('slow down', {
        status: 429,
        headers: {
          'X-RateLimit-Limit': '100, 100;window=60, 10000;window=86400',
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': '3',
        },
      }),
    )
    const error = await createWhoop(token)
      .list('cycle', { fetch_all: true })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      code: 'rate_limited',
      status: 429,
      details: { retry_after_seconds: 3, limit: '100, 100;window=60, 10000;window=86400', remaining: 0 },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('prefers Retry-After and reports unknown values as null', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { 'Retry-After': '30', 'X-RateLimit-Reset': '3' } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
    const whoop = createWhoop(token)
    await expect(whoop.get('cycle/1')).rejects.toMatchObject({ details: { retry_after_seconds: 30 } })
    await expect(whoop.get('cycle/1')).rejects.toMatchObject({
      details: { retry_after_seconds: null, limit: null, remaining: null },
    })
  })

  it.each([
    [404, 'not_found'],
    [400, 'whoop_error'],
    [500, 'whoop_error'],
    [302, 'whoop_error'],
  ])('maps HTTP %i to %s', async (status, code) => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status }))
    await expect(createWhoop(token).get('cycle/1')).rejects.toMatchObject({ code, status })
  })

  it('maps network failures and malformed bodies to ApiError', async () => {
    const whoop = createWhoop(token)
    fetchMock.mockRejectedValueOnce(new TypeError('network down'))
    await expect(whoop.get('cycle/1')).rejects.toMatchObject({ code: 'whoop_unavailable', status: 502 })
    fetchMock.mockResolvedValueOnce(new Response('<html>'))
    await expect(whoop.get('cycle/1')).rejects.toMatchObject({ code: 'invalid_response', status: 502 })
    for (const body of [null, {}, { records: {} }, { records: [], next_token: 7 }]) {
      fetchMock.mockResolvedValueOnce(Response.json(body))
      await expect(whoop.list('cycle')).rejects.toMatchObject({ code: 'invalid_response', status: 502 })
    }
  })
})

it('stops a cursor loop without consuming the remaining WHOOP quota', async () => {
  fetchMock.mockImplementation(async () => Response.json({ records: [], next_token: 'same' }))
  await expect(
    createWhoop(token).list('cycle', { fetch_all: true, next_token: 'same' }),
  ).rejects.toMatchObject({ code: 'invalid_response' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
})
