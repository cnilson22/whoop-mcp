// Shapes and field names follow the response samples at https://developer.whoop.com/api
import type { Cycle, Recovery, Sleep, Workout } from "../src/whoop";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** Fixed test clock: noon in the wearer's timezone (UTC-8). */
export const NOW = Date.parse("2026-12-19T20:00:00.000Z");

export const SLEEP_ID = "ecfc6a15-4661-442f-a9a4-f160dd7afae8";
export const WORKOUT_ID = "7d2f6c0e-3b1a-4c55-9d7e-0a4f6b1c2d3e";
const iso = (ms: number) => new Date(ms).toISOString();
const meta = {
	user_id: 10129,
	created_at: "2026-12-19T14:25:44.774Z",
	updated_at: "2026-12-19T14:25:44.774Z",
};

export const profile = {
	user_id: 10129,
	email: "jsmith123@whoop.com",
	first_name: "John",
	last_name: "Smith",
};
export const body = { height_meter: 1.8288, weight_kilogram: 90.7185, max_heart_rate: 200 };

/** Cycle `daysAgo` runs from 22:00 local to 22:00 the next day; cycle 0 is still in progress. */
export function cycle(daysAgo = 0, overrides: Partial<Cycle> = {}): Cycle {
	const start = Date.parse("2026-12-19T06:00:00.000Z") - daysAgo * DAY;
	return {
		id: 93845 - daysAgo,
		...meta,
		start: iso(start),
		end: daysAgo === 0 ? null : iso(start + DAY),
		timezone_offset: "-08:00",
		score_state: "SCORED",
		score: {
			strain: 5.2951527 + daysAgo,
			kilojoule: 8288.297,
			average_heart_rate: 68,
			max_heart_rate: 141,
		},
		...overrides,
	};
}

export function recovery(daysAgo = 0, overrides: Partial<Recovery> = {}): Recovery {
	return {
		cycle_id: 93845 - daysAgo,
		sleep_id: SLEEP_ID,
		...meta,
		score_state: "SCORED",
		score: {
			user_calibrating: false,
			recovery_score: 44 + daysAgo * 10,
			resting_heart_rate: 64 - daysAgo,
			hrv_rmssd_milli: 31.813562 + daysAgo,
			spo2_percentage: 95.6875,
			skin_temp_celsius: 33.7,
		},
		...overrides,
	};
}

/** Asleep 27,415,794 ms (7.6 h): light + slow wave + REM. */
export function sleep(daysAgo = 0, overrides: Partial<Sleep> = {}): Sleep {
	const start = Date.parse("2026-12-19T06:00:00.000Z") - daysAgo * DAY;
	return {
		id: SLEEP_ID,
		cycle_id: 93845 - daysAgo,
		...meta,
		start: iso(start),
		end: iso(start + 30272735),
		timezone_offset: "-08:00",
		nap: false,
		score_state: "SCORED",
		score: {
			stage_summary: {
				total_in_bed_time_milli: 30272735,
				total_awake_time_milli: 1403507,
				total_light_sleep_time_milli: 14905851,
				total_slow_wave_sleep_time_milli: 6630370,
				total_rem_sleep_time_milli: 5879573,
				disturbance_count: 12,
			},
			sleep_needed: {
				baseline_milli: 27395716,
				need_from_sleep_debt_milli: 352230,
				need_from_recent_strain_milli: 208595,
				need_from_recent_nap_milli: -12312,
			},
			respiratory_rate: 16.11328125,
			sleep_performance_percentage: 98,
			sleep_consistency_percentage: 90,
			sleep_efficiency_percentage: 91.69533848,
		},
		...overrides,
	};
}

export const nap = (daysAgo = 0): Sleep => {
	const start = Date.parse("2026-12-19T18:00:00.000Z") - daysAgo * DAY;
	return sleep(daysAgo, {
		id: "0f0e7c1a-57b0-4a3f-8f0c-2f6a4d9b1e11",
		nap: true,
		start: iso(start),
		end: iso(start + HOUR / 2),
	});
};

export function workout(daysAgo = 0, overrides: Partial<Workout> = {}): Workout {
	const start = Date.parse("2026-12-19T17:00:00.000Z") - daysAgo * DAY;
	return {
		id: WORKOUT_ID,
		...meta,
		start: iso(start),
		end: iso(start + HOUR),
		timezone_offset: "-08:00",
		sport_name: "weightlifting",
		score_state: "SCORED",
		score: {
			strain: 8.2463,
			average_heart_rate: 123,
			max_heart_rate: 146,
			kilojoule: 1569.34033203125,
		},
		...overrides,
	};
}
