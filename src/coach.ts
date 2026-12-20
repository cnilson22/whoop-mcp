import { ApiError } from './error'
import type { Whoop } from './whoop'

// Time basis: one row per WHOOP cycle (sleep onset to next sleep onset), dated by the local day the
// user wakes into. Recovery and sleep join on cycle_id; workouts join on the local date they start.

const HOUR = 3_600_000
const DAY = 24 * HOUR

type Scored<T> = { score_state: string; score?: T | null }
type Cycle = Scored<{ strain: number }> & {
  id: number
  start: string
  end?: string | null
  timezone_offset: string
}
type Recovery = Scored<{
  user_calibrating: boolean
  recovery_score: number
  resting_heart_rate: number
  hrv_rmssd_milli: number
  spo2_percentage?: number | null
  skin_temp_celsius?: number | null
}> & { cycle_id: number; sleep_id: string }
type Sleep = Scored<{
  stage_summary: {
    total_in_bed_time_milli: number
    total_awake_time_milli: number
    total_light_sleep_time_milli: number
    total_slow_wave_sleep_time_milli: number
    total_rem_sleep_time_milli: number
    disturbance_count: number
  }
  sleep_needed: {
    baseline_milli: number
    need_from_sleep_debt_milli: number
    need_from_recent_strain_milli: number
    need_from_recent_nap_milli: number
  }
  respiratory_rate?: number | null
  sleep_performance_percentage?: number | null
  sleep_consistency_percentage?: number | null
  sleep_efficiency_percentage?: number | null
}> & { id: string; cycle_id: number; start: string; end: string; timezone_offset: string; nap: boolean }
type Workout = Scored<{
  strain: number
  average_heart_rate: number
  max_heart_rate: number
  kilojoule: number
}> & {
  start: string
  end: string
  timezone_offset: string
  sport_name: string
}

export async function daily(api: Whoop) {
  const cycle = (await api.list('cycle', { limit: 1 })).records[0] as Cycle | undefined
  if (!cycle) {
    return {
      date: null,
      timezone_offset: null,
      cycle: null,
      recovery: null,
      sleep: null,
      nap_h: 0,
      recent_workouts: [],
    }
  }
  const [recovery, sleepPage, workoutPage] = await Promise.all([
    api.get(`cycle/${cycle.id}/recovery`).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    }) as Promise<Recovery | null>,
    api.list('activity/sleep', { start: cycle.start, fetch_all: true }),
    api.list('activity/workout', { start: new Date(Date.parse(cycle.start) - DAY).toISOString(), limit: 25 }),
  ])
  const { sleep, nap_h } = sleepOf(cycle, recovery, sleepPage.records as Sleep[])
  const stages = sleep?.score?.stage_summary
  const need = sleep?.score?.sleep_needed

  return {
    date: cycleDate(cycle, sleep),
    timezone_offset: cycle.timezone_offset,
    cycle: {
      id: cycle.id,
      in_progress: !cycle.end,
      score_state: cycle.score_state,
      strain: round(cycle.score?.strain),
    },
    recovery: recovery && {
      score_state: recovery.score_state,
      score_pct: round(recovery.score?.recovery_score),
      hrv_ms: round(recovery.score?.hrv_rmssd_milli),
      rhr_bpm: round(recovery.score?.resting_heart_rate),
      spo2_pct: round(recovery.score?.spo2_percentage),
      skin_temp_c: round(recovery.score?.skin_temp_celsius),
      calibrating: recovery.score?.user_calibrating ?? null,
    },
    sleep: sleep && {
      score_state: sleep.score_state,
      start: local(sleep.start, sleep.timezone_offset),
      end: local(sleep.end, sleep.timezone_offset),
      asleep_h: hours(asleepMs(sleep)),
      in_bed_h: hours(stages?.total_in_bed_time_milli),
      needed_h: hours(
        need &&
          need.baseline_milli +
            need.need_from_sleep_debt_milli +
            need.need_from_recent_strain_milli +
            need.need_from_recent_nap_milli,
      ),
      performance_pct: round(sleep.score?.sleep_performance_percentage),
      efficiency_pct: round(sleep.score?.sleep_efficiency_percentage),
      consistency_pct: round(sleep.score?.sleep_consistency_percentage),
      respiratory_rate: round(sleep.score?.respiratory_rate),
      disturbances: stages?.disturbance_count ?? null,
      stages_h: stages
        ? {
            light: hours(stages.total_light_sleep_time_milli),
            deep: hours(stages.total_slow_wave_sleep_time_milli),
            rem: hours(stages.total_rem_sleep_time_milli),
            awake: hours(stages.total_awake_time_milli),
          }
        : null,
    },
    nap_h,
    recent_workouts: (workoutPage.records as Workout[]).map((w) => ({
      start: local(w.start, w.timezone_offset),
      sport: w.sport_name,
      minutes: minutes(w),
      score_state: w.score_state,
      strain: round(w.score?.strain),
      avg_hr: w.score?.average_heart_rate ?? null,
      max_hr: w.score?.max_heart_rate ?? null,
      kilojoules: round(w.score?.kilojoule, 0),
    })),
  }
}

export async function weekly(api: Whoop, days: number) {
  // One extra day covers the evening before the first local day; rows are trimmed by date below.
  const query = { start: new Date(Date.now() - (days + 1) * DAY).toISOString(), fetch_all: true }
  const [cycles, recoveries, sleeps, workouts] = (
    await Promise.all(
      ['cycle', 'recovery', 'activity/sleep', 'activity/workout'].map((path) => api.list(path, query)),
    )
  ).map((page) => page.records) as [Cycle[], Recovery[], Sleep[], Workout[]]

  const offset = (cycles[0] ?? workouts[0])?.timezone_offset ?? 'Z'
  const today = local(new Date().toISOString(), offset).slice(0, 10)
  const recoveryByCycle = new Map(recoveries.map((r) => [r.cycle_id, r]))

  // Rows stay unrounded until the averages are taken.
  const rows = cycles.map((cycle) => {
    const recovery = recoveryByCycle.get(cycle.id)
    const { sleep, nap_h } = sleepOf(cycle, recovery, sleeps)
    const asleep = sleep && asleepMs(sleep)
    return {
      date: cycleDate(cycle, sleep),
      in_progress: !cycle.end,
      recovery_pct: recovery?.score?.recovery_score ?? null,
      hrv_ms: recovery?.score?.hrv_rmssd_milli ?? null,
      rhr_bpm: recovery?.score?.resting_heart_rate ?? null,
      sleep_h: asleep === null ? null : asleep / HOUR,
      sleep_efficiency_pct: sleep?.score?.sleep_efficiency_percentage ?? null,
      sleep_performance_pct: sleep?.score?.sleep_performance_percentage ?? null,
      nap_h,
      strain: cycle.score?.strain ?? null,
      workouts: 0,
      workout_minutes: 0,
    }
  })

  // A cycle that began this evening already belongs to tomorrow.
  const end = [today, ...rows.map((r) => r.date)].sort().at(-1) ?? today
  const start = new Date(Date.parse(end) - (days - 1) * DAY).toISOString().slice(0, 10)
  // WHOOP may report two wake cycles on one date. Assign training once per date.
  const byDate = new Map(rows.map((row) => [row.date, row]))
  const openDates = new Set(rows.filter((row) => row.in_progress).map((row) => row.date))
  const totals = { count: 0, minutes: 0, kilojoules: 0 }
  for (const workout of workouts) {
    const date = local(workout.start, workout.timezone_offset).slice(0, 10)
    if (date < start || date > end) continue
    let row = byDate.get(date)
    if (!row) {
      row = {
        date,
        in_progress: date >= today,
        recovery_pct: null,
        hrv_ms: null,
        rhr_bpm: null,
        sleep_h: null,
        sleep_efficiency_pct: null,
        sleep_performance_pct: null,
        nap_h: 0,
        strain: null,
        workouts: 0,
        workout_minutes: 0,
      }
      byDate.set(date, row)
      rows.push(row)
    }
    row.workouts++
    const duration = minutes(workout)
    row.workout_minutes += duration
    totals.count++
    totals.minutes += duration
    totals.kilojoules += workout.score?.kilojoule ?? 0
  }

  const daily = rows.filter((r) => r.date >= start).sort((a, b) => a.date.localeCompare(b.date))
  // Strain and workouts still accumulate during an open day, which would drag the averages down.
  const complete = daily.filter((r) => !r.in_progress)
  const completedDates = [...byDate.values()].filter(
    (row) => row.date >= start && !row.in_progress && !openDates.has(row.date),
  )
  return {
    period: {
      start,
      end,
      days,
      days_with_data: new Set(daily.map((r) => r.date)).size,
      timezone_offset: offset,
    },
    stats: {
      recovery_pct: stats(daily.map((r) => r.recovery_pct)),
      hrv_ms: stats(daily.map((r) => r.hrv_ms)),
      rhr_bpm: stats(daily.map((r) => r.rhr_bpm)),
      sleep_h: stats(
        daily.map((r) => r.sleep_h),
        2,
      ),
      sleep_efficiency_pct: stats(daily.map((r) => r.sleep_efficiency_pct)),
      sleep_performance_pct: stats(daily.map((r) => r.sleep_performance_pct)),
      strain: stats(complete.map((r) => r.strain)),
      workout_minutes_per_day: stats(completedDates.map((r) => r.workout_minutes)),
    },
    workout_totals: { ...totals, kilojoules: Math.round(totals.kilojoules) },
    daily: daily.map((r) => ({
      ...r,
      recovery_pct: round(r.recovery_pct),
      hrv_ms: round(r.hrv_ms),
      rhr_bpm: round(r.rhr_bpm),
      sleep_h: round(r.sleep_h, 2),
      sleep_efficiency_pct: round(r.sleep_efficiency_pct),
      sleep_performance_pct: round(r.sleep_performance_pct),
      strain: round(r.strain),
    })),
  }
}

/** Primary sleep is the one the recovery was scored from, else the latest non-nap. */
function sleepOf(cycle: Cycle, recovery: Recovery | null | undefined, all: Sleep[]) {
  const own = all.filter((s) => s.cycle_id === cycle.id)
  const main = own.filter((s) => !s.nap).sort((a, b) => Date.parse(b.end) - Date.parse(a.end))
  const napMs = own.filter((s) => s.nap).reduce((sum, s) => sum + (asleepMs(s) ?? 0), 0)
  return { sleep: main.find((s) => s.id === recovery?.sleep_id) ?? main[0] ?? null, nap_h: hours(napMs) ?? 0 }
}

/** Without a primary sleep, 12 h after onset lands on the waking day for night and day sleepers alike. */
function cycleDate(cycle: Cycle, sleep: Sleep | null): string {
  const iso = sleep?.end ?? new Date(Date.parse(cycle.start) + 12 * HOUR).toISOString()
  return local(iso, sleep?.timezone_offset ?? cycle.timezone_offset).slice(0, 10)
}

function asleepMs(sleep: Sleep): number | null {
  const s = sleep.score?.stage_summary
  return s
    ? s.total_light_sleep_time_milli + s.total_slow_wave_sleep_time_milli + s.total_rem_sleep_time_milli
    : null
}

/** Local wall-clock time, e.g. 2026-12-16T06:30. WHOOP offsets are 'Z' or '±hh:mm'. */
function local(iso: string, offset: string): string {
  const [, sign, h, m] = /^([+-])(\d\d):(\d\d)$/.exec(offset) ?? []
  const shift = (Number(h ?? 0) * 60 + Number(m ?? 0)) * 60_000 * (sign === '-' ? -1 : 1)
  return new Date(Date.parse(iso) + shift).toISOString().slice(0, 16)
}

function minutes(w: Workout): number {
  return Math.round((Date.parse(w.end) - Date.parse(w.start)) / 60_000)
}

function hours(ms: number | null | undefined): number | null {
  return round(ms == null ? null : ms / HOUR, 2)
}

function round(value: number | null | undefined, digits = 1): number | null {
  return value == null ? null : Math.round(value * 10 ** digits) / 10 ** digits
}

function stats(values: (number | null)[], digits = 1) {
  const known = values.filter((v) => v !== null)
  if (!known.length) return { avg: null, min: null, max: null, n: 0 }
  return {
    avg: round(known.reduce((a, b) => a + b, 0) / known.length, digits),
    min: round(Math.min(...known), digits),
    max: round(Math.max(...known), digits),
    n: known.length,
  }
}
