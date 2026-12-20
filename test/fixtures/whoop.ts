import type {
  WhoopBodyMeasurement,
  WhoopCycle,
  WhoopRecovery,
  WhoopSleep,
  WhoopUserProfile,
  WhoopWorkout
} from "../../src/whoop/types";

// Shapes and sample values follow the examples at https://developer.whoop.com/api.
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const USER_ID = 10129;

export const userProfile: WhoopUserProfile = {
  user_id: USER_ID,
  email: "jsmith123@whoop.com",
  first_name: "John",
  last_name: "Smith"
};

export const bodyMeasurement: WhoopBodyMeasurement = {
  height_meter: 1.8288,
  weight_kilogram: 90.7185,
  max_heart_rate: 200
};

export const uuid = (kind: number, n: number) =>
  `ecfc6a15-4661-442f-a9a4-${kind.toString(16).padStart(4, "0")}${n.toString(16).padStart(8, "0")}`;
const iso = (ms: number) => new Date(ms).toISOString();
const meta = (ms: number) => ({ user_id: USER_ID, created_at: iso(ms), updated_at: iso(ms), timezone_offset: "-08:00" });

export function makeCycle(id: number, start: number, end: number | null, overrides: Partial<WhoopCycle> = {}): WhoopCycle {
  return {
    ...meta(start),
    id,
    start: iso(start),
    ...(end !== null && { end: iso(end) }),
    score_state: "SCORED",
    score: { strain: 10.2951527, kilojoule: 8288.297, average_heart_rate: 68, max_heart_rate: 141 },
    step_count: 8234,
    ...overrides
  };
}

export function makeSleep(n: number, start: number, end: number, overrides: Partial<WhoopSleep> = {}): WhoopSleep {
  return {
    ...meta(end),
    id: uuid(1, n),
    v1_id: n,
    start: iso(start),
    end: iso(end),
    nap: false,
    score_state: "SCORED",
    score: {
      stage_summary: {
        total_in_bed_time_milli: 8 * HOUR,
        total_awake_time_milli: 0.5 * HOUR,
        total_no_data_time_milli: 0,
        total_light_sleep_time_milli: 4 * HOUR,
        total_slow_wave_sleep_time_milli: 1.5 * HOUR,
        total_rem_sleep_time_milli: 2 * HOUR,
        sleep_cycle_count: 4,
        disturbance_count: 12
      },
      sleep_needed: {
        baseline_milli: 7.5 * HOUR,
        need_from_sleep_debt_milli: 0.5 * HOUR,
        need_from_recent_strain_milli: 0.25 * HOUR,
        need_from_recent_nap_milli: -0.25 * HOUR
      },
      respiratory_rate: 16.11328125,
      sleep_performance_percentage: 98,
      sleep_consistency_percentage: 90,
      sleep_efficiency_percentage: 91.69533848
    },
    ...overrides
  };
}

export function makeRecovery(cycleId: number, sleepId: string, at: number, overrides: Partial<WhoopRecovery> = {}): WhoopRecovery {
  return {
    cycle_id: cycleId,
    sleep_id: sleepId,
    user_id: USER_ID,
    created_at: iso(at),
    updated_at: iso(at),
    score_state: "SCORED",
    score: {
      user_calibrating: false,
      recovery_score: 44,
      resting_heart_rate: 64,
      hrv_rmssd_milli: 31.813562,
      spo2_percentage: 95.6875,
      skin_temp_celsius: 33.7
    },
    ...overrides
  };
}

export function makeWorkout(n: number, start: number, end: number, overrides: Partial<WhoopWorkout> = {}): WhoopWorkout {
  return {
    ...meta(end),
    id: uuid(2, n),
    v1_id: n,
    start: iso(start),
    end: iso(end),
    sport_name: "running",
    sport_id: 0,
    score_state: "SCORED",
    score: {
      strain: 8.2463,
      average_heart_rate: 123,
      max_heart_rate: 146,
      kilojoule: 1569.34033203125,
      percent_recorded: 100,
      distance_meter: 1772.77035916,
      altitude_gain_meter: 46.64384460449,
      altitude_change_meter: -0.781372010707855,
      zone_durations: {
        zone_zero_milli: 300000,
        zone_one_milli: 600000,
        zone_two_milli: 900000,
        zone_three_milli: 900000,
        zone_four_milli: 600000,
        zone_five_milli: 300000
      }
    },
    ...overrides
  };
}

/**
 * `days` consecutive WHOOP days, newest first, the newest in progress at `now`.
 * Day i (0 = today) has cycle 1000-i, recovery 50+(i%10), strain 10+(i%5), and one run.
 */
export function makeHistory(days: number, now: number) {
  const cycles: WhoopCycle[] = [];
  const recoveries: WhoopRecovery[] = [];
  const sleeps: WhoopSleep[] = [];
  const workouts: WhoopWorkout[] = [];
  const todayStart = now - 14 * HOUR;
  for (let i = 0; i < days; i++) {
    const start = todayStart - i * DAY;
    const id = 1000 - i;
    const sleep = makeSleep(i, start, start + 8 * HOUR, { cycle_id: id });
    sleeps.push(sleep);
    cycles.push(
      makeCycle(id, start, i === 0 ? null : start + DAY, {
        score: { strain: 10 + (i % 5), kilojoule: 8000, average_heart_rate: 68, max_heart_rate: 141 }
      })
    );
    const recovery = makeRecovery(id, sleep.id, start + 8 * HOUR);
    recoveries.push({ ...recovery, score: { ...recovery.score, recovery_score: 50 + (i % 10) } });
    workouts.push(makeWorkout(i, start + 10 * HOUR, start + 11 * HOUR));
  }
  return { cycles, recoveries, sleeps, workouts };
}
