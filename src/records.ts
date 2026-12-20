import { z } from 'zod'
import { ApiError } from './error'

// Validate the fields used in summaries. Raw tools still return complete WHOOP records.
const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)))
const timing = {
  start: timestamp,
  end: timestamp,
  timezone_offset: z.string().regex(/^(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/),
}
const metric = z.number().nullish()
const score_state = z.string()
const cycle_id = z.int().positive()

export const cycleRecord = z.object({
  ...timing,
  id: cycle_id,
  end: timestamp.nullish(),
  score_state,
  score: z.object({ strain: metric }).nullish(),
})
export const recoveryRecord = z.object({
  cycle_id,
  sleep_id: z.string().nullish(),
  score_state,
  score: z
    .object({
      user_calibrating: z.boolean().nullish(),
      recovery_score: metric,
      resting_heart_rate: metric,
      hrv_rmssd_milli: metric,
      spo2_percentage: metric,
      skin_temp_celsius: metric,
    })
    .nullish(),
})
export const sleepRecord = z.object({
  ...timing,
  id: z.string(),
  cycle_id,
  nap: z.boolean(),
  score_state,
  score: z
    .object({
      stage_summary: z
        .object({
          total_in_bed_time_milli: metric,
          total_awake_time_milli: metric,
          total_light_sleep_time_milli: z.number(),
          total_slow_wave_sleep_time_milli: z.number(),
          total_rem_sleep_time_milli: z.number(),
          disturbance_count: metric,
        })
        .nullish(),
      sleep_needed: z
        .object({
          baseline_milli: z.number(),
          need_from_sleep_debt_milli: z.number(),
          need_from_recent_strain_milli: z.number(),
          need_from_recent_nap_milli: z.number(),
        })
        .nullish(),
      respiratory_rate: metric,
      sleep_performance_percentage: metric,
      sleep_consistency_percentage: metric,
      sleep_efficiency_percentage: metric,
    })
    .nullish(),
})
export const workoutRecord = z
  .object({
    ...timing,
    sport_name: z.string(),
    score_state,
    score: z
      .object({ strain: metric, average_heart_rate: metric, max_heart_rate: metric, kilojoule: metric })
      .nullish(),
  })
  .refine((w) => Date.parse(w.start) <= Date.parse(w.end))

export type Cycle = z.infer<typeof cycleRecord>
export type Recovery = z.infer<typeof recoveryRecord>
export type Sleep = z.infer<typeof sleepRecord>
export type Workout = z.infer<typeof workoutRecord>

export function parseRecord<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success)
    throw new ApiError('invalid_response', 'WHOOP returned an invalid record for the summary.', 502)
  return parsed.data
}
