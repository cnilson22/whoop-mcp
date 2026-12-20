import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { daily, weekly } from '../src/coach'
import { ApiError } from '../src/error'
import type { Whoop } from '../src/whoop'
import cycles from './fixtures/cycle.json'
import recoveries from './fixtures/recovery.json'
import sleeps from './fixtures/sleep.json'
import workouts from './fixtures/workout.json'

type Rec = Record<string, unknown>
type Data = { cycle: Rec[]; recovery: Rec[]; 'activity/sleep': Rec[]; 'activity/workout': Rec[] }

const data = (over: Partial<Data> = {}): Data => ({
  cycle: cycles.records,
  recovery: recoveries.records,
  'activity/sleep': sleeps.records,
  'activity/workout': workouts.records,
  ...over,
})

const apiError = (status: number) => new ApiError('test', 'simulated', status)

/** Simulates WHOOP's filters and page size so a wrong query yields wrong records. */
function fake(d: Data, fail?: { path: string; status: number }): Whoop {
  const check = (path: string) => {
    if (fail?.path === path) throw apiError(fail.status)
  }
  const api: Pick<Whoop, 'list' | 'get'> = {
    async list(path, q = {}) {
      check(path)
      if ((q.limit ?? 10) > 25) throw apiError(400)
      const from = q.start ? Date.parse(q.start) : -Infinity
      const to = q.end ? Date.parse(q.end) : Date.now()
      const hits = d[path as keyof Data].filter((r) => {
        const start = Date.parse(String(r.start ?? r.created_at))
        const end = r.start && !r.end ? Infinity : Date.parse(String(r.end ?? r.created_at))
        return end >= from && start < to
      })
      const page = q.fetch_all ? hits : hits.slice(0, q.limit ?? 10)
      return { records: page, next_token: page.length < hits.length ? 'more' : null }
    },
    async get(path) {
      check(path)
      const id = Number(/^cycle\/(\d+)\/recovery$/.exec(path)?.[1])
      const hit = d.recovery.find((r) => r.cycle_id === id)
      if (!hit) throw apiError(404)
      return hit
    },
  }
  return api as Whoop
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime('2026-12-16T20:00:00Z') // noon, Dec 16, at -08:00
})
afterEach(() => vi.useRealTimers())

describe('daily', () => {
  it('returns a compact snapshot of the latest cycle', async () => {
    expect(await daily(fake(data()))).toEqual({
      date: '2026-12-16',
      timezone_offset: '-08:00',
      cycle: { id: 1003, in_progress: true, score_state: 'SCORED', strain: 6.1 },
      recovery: {
        score_state: 'SCORED',
        score_pct: 72,
        hrv_ms: 61.8,
        rhr_bpm: 52,
        spo2_pct: 95.7,
        skin_temp_c: 33.7,
        calibrating: false,
      },
      sleep: {
        score_state: 'SCORED',
        start: '2026-12-15T22:30',
        end: '2026-12-16T06:30',
        asleep_h: 7.5,
        in_bed_h: 8,
        needed_h: 8,
        performance_pct: 94,
        efficiency_pct: 93.8,
        consistency_pct: 81,
        respiratory_rate: 14.1,
        disturbances: 9,
        stages_h: { light: 4, deep: 1.5, rem: 2, awake: 0.5 },
      },
      nap_h: 0,
      // Current cycle plus the 24 h before it; Dec 14's workouts are too old.
      recent_workouts: [
        {
          start: '2026-12-16T08:00',
          sport: 'running',
          minutes: 45,
          score_state: 'SCORED',
          strain: 8.2,
          avg_hr: 143,
          max_hr: 158,
          kilojoules: 1569,
        },
      ],
    })
  })

  it('reports a nap as nap time, never as primary sleep, and tolerates a missing recovery', async () => {
    const d = data({ cycle: cycles.records.slice(3) })
    expect(await daily(fake(d))).toMatchObject({ date: '2026-12-13', recovery: null, sleep: null, nap_h: 1 })
  })

  it('keeps the score state but nulls metrics that are still pending', async () => {
    const r = await daily(fake(data({ cycle: cycles.records.slice(2) })))
    expect(r).toMatchObject({
      recovery: { score_state: 'PENDING_SCORE', score_pct: null },
      sleep: { score_state: 'PENDING_SCORE', asleep_h: null, needed_h: null },
    })
  })

  it('does not substitute the previous night when the current cycle has no sleep', async () => {
    const d = data({ 'activity/sleep': sleeps.records.slice(1), recovery: recoveries.records.slice(1) })
    expect(await daily(fake(d))).toMatchObject({ date: '2026-12-16', recovery: null, sleep: null, nap_h: 0 })
  })

  it('handles an account with no cycles', async () => {
    expect(await daily(fake(data({ cycle: [] })))).toMatchObject({
      date: null,
      cycle: null,
      recovery: null,
      sleep: null,
    })
  })

  it.each(['cycle', 'cycle/1003/recovery', 'activity/sleep'])('propagates 429 from %s', async (path) => {
    await expect(daily(fake(data(), { path, status: 429 }))).rejects.toMatchObject({ status: 429 })
  })
})

describe('weekly', () => {
  it('aligns by cycle id, puts workouts on their local day, and aggregates', async () => {
    const r = await weekly(fake(data()), 7)
    expect(r).toMatchObject({
      period: { start: '2026-12-10', end: '2026-12-16', days: 7, days_with_data: 4 },
      stats: {
        recovery_pct: { avg: 58, min: 44, max: 72, n: 2 },
        hrv_ms: { avg: 51, min: 40.2, max: 61.8, n: 2 },
        rhr_bpm: { avg: 55, min: 52, max: 58, n: 2 },
        sleep_h: { avg: 6.75, min: 6, max: 7.5, n: 2 },
        sleep_efficiency_pct: { avg: 89.7, min: 85.7, max: 93.8, n: 2 },
        sleep_performance_pct: { avg: 84.5, min: 75, max: 94, n: 2 },
        strain: { avg: 9.3, min: 4, max: 14.2, n: 3 }, // today's partial strain is excluded
        workout_minutes_per_day: { avg: 30, min: 0, max: 90, n: 3 },
      },
      workout_totals: { count: 3, minutes: 135, kilojoules: 2769 },
    })
    expect(r.daily).toEqual([
      {
        date: '2026-12-13',
        cycle_id: 1000,
        in_progress: false,
        recovery_pct: null,
        hrv_ms: null,
        rhr_bpm: null,
        sleep_h: null,
        sleep_efficiency_pct: null,
        sleep_performance_pct: null,
        nap_h: 1,
        strain: 4,
        workouts: 0,
        workout_minutes: 0,
      },
      {
        date: '2026-12-14',
        cycle_id: 1001,
        in_progress: false,
        recovery_pct: null,
        hrv_ms: null,
        rhr_bpm: null,
        sleep_h: null,
        sleep_efficiency_pct: null,
        sleep_performance_pct: null,
        nap_h: 0,
        strain: 9.8,
        workouts: 2,
        workout_minutes: 90,
      },
      {
        date: '2026-12-15',
        cycle_id: 1002,
        in_progress: false,
        recovery_pct: 44,
        hrv_ms: 40.2,
        rhr_bpm: 58,
        sleep_h: 6,
        sleep_efficiency_pct: 85.7,
        sleep_performance_pct: 75,
        nap_h: 0.5,
        strain: 14.2,
        workouts: 0,
        workout_minutes: 0,
      },
      {
        date: '2026-12-16',
        cycle_id: 1003,
        in_progress: true,
        recovery_pct: 72,
        hrv_ms: 61.8,
        rhr_bpm: 52,
        sleep_h: 7.5,
        sleep_efficiency_pct: 93.8,
        sleep_performance_pct: 94,
        nap_h: 0,
        strain: 6.1,
        workouts: 1,
        workout_minutes: 45,
      },
    ])
  })

  it('limits rows and totals to the requested local days', async () => {
    const r = await weekly(fake(data()), 2)
    expect(r).toMatchObject({
      period: { start: '2026-12-15', end: '2026-12-16' },
      daily: [{ date: '2026-12-15' }, { date: '2026-12-16' }],
      workout_totals: { count: 1 },
    })
  })

  it('keeps a workout on a day that has no cycle', async () => {
    const r = await weekly(fake(data({ cycle: cycles.records.slice(0, 2) })), 7)
    expect(r.daily[0]).toMatchObject({ date: '2026-12-14', strain: null, workouts: 2, workout_minutes: 90 })
    expect(r.workout_totals.count).toBe(3)
  })

  it('dates a cycle that starts in the evening to the next day, still returning exactly `days` days', async () => {
    vi.setSystemTime('2026-12-17T06:45:00Z') // 22:45 on Dec 16, just asleep, no sleep record yet
    const closed = { ...cycles.records[0], end: '2026-12-17T06:30:00.000Z' }
    const open = {
      ...cycles.records[0],
      id: 1004,
      start: '2026-12-17T06:30:00.000Z',
      score_state: 'PENDING_SCORE',
      score: null,
    }
    const r = await weekly(fake(data({ cycle: [open, closed, ...cycles.records.slice(1)] })), 2)
    expect(r.daily).toMatchObject([
      { date: '2026-12-16', in_progress: false, workouts: 1 },
      { date: '2026-12-17', in_progress: true, strain: null, workouts: 0 },
    ])
  })

  it('covers all 90 days, beyond one page', async () => {
    const day = 86_400_000
    const cycle = Array.from({ length: 100 }, (_, i) => ({
      ...cycles.records[1],
      id: 5000 - i,
      start: new Date(Date.parse('2026-12-16T06:30:00Z') - i * day).toISOString(),
      end: new Date(Date.parse('2026-12-17T06:30:00Z') - i * day).toISOString(),
    }))
    const r = await weekly(
      fake(data({ cycle, recovery: [], 'activity/sleep': [], 'activity/workout': [] })),
      90,
    )
    expect(r.daily).toHaveLength(90)
    expect(r.daily[0]?.date).toBe(r.period.start)
  })

  it('returns null stats when there is no data', async () => {
    const r = await weekly(fake({ cycle: [], recovery: [], 'activity/sleep': [], 'activity/workout': [] }), 7)
    expect(r).toMatchObject({
      daily: [],
      stats: { recovery_pct: { avg: null, min: null, max: null, n: 0 } },
      workout_totals: { count: 0, minutes: 0, kilojoules: 0 },
    })
  })

  it('propagates 429', async () => {
    await expect(weekly(fake(data(), { path: 'recovery', status: 429 }), 7)).rejects.toMatchObject({
      status: 429,
    })
  })
})

it('finds primary sleep even after a page of naps in an extended cycle', async () => {
  const naps = Array.from({ length: 25 }, (_, i) => ({ ...sleeps.records[0], id: String(i), nap: true }))
  const result = await daily(fake(data({ 'activity/sleep': [...naps, ...sleeps.records] })))
  expect(result.sleep?.performance_pct).toBe(94)
})

it('counts workout minutes once per local date when two cycles share a wake date', async () => {
  const duplicateDate = { ...cycles.records[2], id: 1006 }
  const result = await weekly(fake(data({ cycle: [...cycles.records, duplicateDate] })), 7)
  expect(result.daily.filter((row) => row.date === '2026-12-14')).toMatchObject([
    { cycle_id: 1001, workout_minutes: 90 },
    { cycle_id: 1006, workout_minutes: 0 },
  ])
  expect(result.stats.workout_minutes_per_day).toMatchObject({ avg: 30, min: 0, max: 90, n: 3 })
})

it('excludes activity after the latest closed cycle', async () => {
  const result = await daily(fake(data({ cycle: cycles.records.slice(1) })))
  expect(result.recent_workouts.map((w) => w.sport)).not.toContain('running')
})
