import * as z from "zod/v4";

// Objects are loose so fields WHOOP adds later still reach the client.
// Score metrics are nullish because WHOOP omits whatever the strap could not measure.
const metric = z.number().nullish();
// Known: SCORED, PENDING_SCORE, UNSCORABLE. Open, so a new state cannot fail a whole page.
const scoreState = z.string();

export const userProfileSchema = z.looseObject({
  user_id: z.number(),
  email: z.string(),
  first_name: z.string(),
  last_name: z.string()
});

export const bodyMeasurementSchema = z.looseObject({
  height_meter: metric,
  weight_kilogram: metric,
  max_heart_rate: metric
});

export const cycleSchema = z.looseObject({
  id: z.number(),
  user_id: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  start: z.string(),
  /** Absent while the cycle is still in progress. */
  end: z.string().nullish(),
  timezone_offset: z.string(),
  score_state: scoreState,
  score: z
    .looseObject({ strain: metric, kilojoule: metric, average_heart_rate: metric, max_heart_rate: metric })
    .nullish()
});

export const recoverySchema = z.looseObject({
  cycle_id: z.number(),
  sleep_id: z.string().nullable().optional(),
  user_id: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  score_state: scoreState,
  score: z
    .looseObject({
      user_calibrating: z.boolean().nullish(),
      recovery_score: metric,
      resting_heart_rate: metric,
      hrv_rmssd_milli: metric,
      spo2_percentage: metric,
      skin_temp_celsius: metric
    })
    .nullish()
});

export const sleepSchema = z.looseObject({
  id: z.string(),
  cycle_id: z.number().nullish(),
  v1_id: z.number().nullish(),
  user_id: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  start: z.string(),
  end: z.string(),
  timezone_offset: z.string(),
  nap: z.boolean(),
  score_state: scoreState,
  score: z
    .looseObject({
      stage_summary: z
        .looseObject({
          total_in_bed_time_milli: metric,
          total_awake_time_milli: metric,
          total_no_data_time_milli: metric,
          total_light_sleep_time_milli: metric,
          total_slow_wave_sleep_time_milli: metric,
          total_rem_sleep_time_milli: metric,
          sleep_cycle_count: metric,
          disturbance_count: metric
        })
        .nullish(),
      sleep_needed: z
        .looseObject({
          baseline_milli: metric,
          need_from_sleep_debt_milli: metric,
          need_from_recent_strain_milli: metric,
          need_from_recent_nap_milli: metric
        })
        .nullish(),
      respiratory_rate: metric,
      /** Alternate spelling seen in some payloads; v2 documents `respiratory_rate`. */
      resp_rate: metric,
      sleep_performance_percentage: metric,
      sleep_consistency_percentage: metric,
      sleep_efficiency_percentage: metric
    })
    .nullish()
});

export const workoutSchema = z.looseObject({
  id: z.string(),
  v1_id: z.number().nullish(),
  user_id: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  start: z.string(),
  end: z.string(),
  timezone_offset: z.string(),
  sport_name: z.string().nullish(),
  sport_id: z.number().nullish(),
  score_state: scoreState,
  score: z
    .looseObject({
      strain: metric,
      average_heart_rate: metric,
      max_heart_rate: metric,
      kilojoule: metric,
      percent_recorded: metric,
      distance_meter: metric,
      altitude_gain_meter: metric,
      altitude_change_meter: metric,
      zone_durations: z
        .looseObject({
          zone_zero_milli: metric,
          zone_one_milli: metric,
          zone_two_milli: metric,
          zone_three_milli: metric,
          zone_four_milli: metric,
          zone_five_milli: metric
        })
        .nullish()
    })
    .nullish()
});

export const paginatedSchema = <T extends z.ZodType>(record: T) =>
  z.looseObject({ records: z.array(record), next_token: z.string().nullish() });

export type WhoopUserProfile = z.infer<typeof userProfileSchema>;
export type WhoopBodyMeasurement = z.infer<typeof bodyMeasurementSchema>;
export type WhoopCycle = z.infer<typeof cycleSchema>;
export type WhoopRecovery = z.infer<typeof recoverySchema>;
export type WhoopSleep = z.infer<typeof sleepSchema>;
export type WhoopWorkout = z.infer<typeof workoutSchema>;

export interface WhoopPaginatedResponse<T> {
  records: T[];
  next_token?: string | null;
}
