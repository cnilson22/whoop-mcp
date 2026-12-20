import type { Cycle, Recovery, Sleep, WhoopClient, Workout } from "./whoop";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
// Four collections at 10 pages each stay below the 50 requests Workers Free allows.
const TREND_MAX_PAGES = 10;

type Maybe<T> = T | null | undefined;

const round = (value: Maybe<number>, digits = 1) =>
	value == null ? null : Number(value.toFixed(digits));
const minutes = (ms: number) => Math.round(ms / 60_000);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const durationMs = (activity: { start: string; end?: string | null }) =>
	activity.end ? Date.parse(activity.end) - Date.parse(activity.start) : 0;

/**
 * Calendar day a cycle belongs to, in the wearer's own timezone: the day they woke up. Without a
 * sleep, an evening start (18:00 or later) counts as the next day.
 */
function cycleDate(cycle: Cycle, sleep: Sleep | undefined): string {
	const { timezone_offset } = sleep ?? cycle;
	const wake = sleep?.end ? Date.parse(sleep.end) : Date.parse(cycle.start) + 6 * HOUR_MS;
	const match = /^([+-])(\d{2}):?(\d{2})$/.exec(timezone_offset);
	const offset = match
		? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * 60_000
		: 0;
	return new Date(wake + offset).toISOString().slice(0, 10);
}

/** The longest sleep of the cycle that is not a nap. */
const primarySleep = (sleeps: Sleep[], cycle: Cycle) =>
	sleeps
		.filter((sleep) => sleep.cycle_id === cycle.id && !sleep.nap)
		.sort((a, b) => durationMs(b) - durationMs(a))[0];

const asleepMs = ({ stage_summary: stages }: NonNullable<Sleep["score"]>) =>
	stages.total_light_sleep_time_milli +
	stages.total_slow_wave_sleep_time_milli +
	stages.total_rem_sleep_time_milli;

const recoveryZone = (score: number) => (score >= 67 ? "green" : score >= 34 ? "yellow" : "red");

function summarizeRecovery(score: NonNullable<Recovery["score"]>) {
	return {
		score_pct: score.recovery_score,
		zone: recoveryZone(score.recovery_score),
		hrv_ms: round(score.hrv_rmssd_milli),
		rhr_bpm: score.resting_heart_rate,
		spo2_pct: round(score.spo2_percentage),
		skin_temp_c: round(score.skin_temp_celsius),
		...(score.user_calibrating && { calibrating: true }),
	};
}

function summarizeSleep(sleep: Sleep, score: NonNullable<Sleep["score"]>) {
	const { stage_summary: stages, sleep_needed: need } = score;
	return {
		start: sleep.start,
		end: sleep.end,
		performance_pct: round(score.sleep_performance_percentage),
		efficiency_pct: round(score.sleep_efficiency_percentage),
		consistency_pct: round(score.sleep_consistency_percentage),
		respiratory_rate: round(score.respiratory_rate),
		asleep_min: minutes(asleepMs(score)),
		in_bed_min: minutes(stages.total_in_bed_time_milli),
		stages_min: {
			light: minutes(stages.total_light_sleep_time_milli),
			deep: minutes(stages.total_slow_wave_sleep_time_milli),
			rem: minutes(stages.total_rem_sleep_time_milli),
			awake: minutes(stages.total_awake_time_milli),
		},
		disturbances: stages.disturbance_count,
		need_min: {
			total: minutes(
				need.baseline_milli +
					need.need_from_sleep_debt_milli +
					need.need_from_recent_strain_milli +
					need.need_from_recent_nap_milli,
			),
			from_debt: minutes(need.need_from_sleep_debt_milli),
			from_strain: minutes(need.need_from_recent_strain_milli),
			from_naps: minutes(need.need_from_recent_nap_milli),
		},
	};
}

export async function dailyReadiness(whoop: WhoopClient) {
	const [cycles, recoveries, sleeps, workouts] = await Promise.all([
		whoop.page<Cycle>("/v2/cycle", { limit: 1 }),
		whoop.page<Recovery>("/v2/recovery", { limit: 5 }),
		whoop.page<Sleep>("/v2/activity/sleep", { limit: 10 }),
		whoop.page<Workout>("/v2/activity/workout", { start: ago(2 * DAY_MS), limit: 25 }),
	]);
	const cycle = cycles.records[0];
	if (!cycle) return { date: null, notes: ["WHOOP has no cycles for this account yet."] };

	// Match on cycle id: yesterday's recovery must never be presented as today's.
	const recovery = recoveries.records.find((record) => record.cycle_id === cycle.id);
	const sleep = primarySleep(sleeps.records, cycle);
	const naps = sleeps.records.filter((record) => record.cycle_id === cycle.id && record.nap);

	const notes: string[] = [];
	if (!recovery) notes.push("No recovery for the current cycle yet.");
	else if (!recovery.score) notes.push(`Recovery is not scored (${recovery.score_state}).`);
	if (!sleep) {
		notes.push(
			naps.length > 0
				? "Only naps were recorded for the current cycle; there is no primary sleep."
				: "No sleep was recorded for the current cycle.",
		);
	} else if (!sleep.score) notes.push(`Sleep is not scored (${sleep.score_state}).`);
	if (!cycle.score) notes.push(`Day strain is not scored (${cycle.score_state}).`);
	else if (!cycle.end) notes.push("The cycle is in progress, so day strain can still rise.");

	return {
		date: cycleDate(cycle, sleep),
		cycle: { id: cycle.id, start: cycle.start, end: cycle.end ?? null },
		recovery: recovery?.score ? summarizeRecovery(recovery.score) : null,
		sleep: sleep?.score ? summarizeSleep(sleep, sleep.score) : null,
		naps_min: minutes(naps.reduce((sum, nap) => sum + durationMs(nap), 0)),
		strain: cycle.score
			? {
					day: round(cycle.score.strain),
					kilojoules: round(cycle.score.kilojoule, 0),
					avg_hr: cycle.score.average_heart_rate,
					max_hr: cycle.score.max_heart_rate,
				}
			: null,
		workouts_last_48h: workouts.records.map((workout) => ({
			sport: workout.sport_name,
			start: workout.start,
			duration_min: minutes(durationMs(workout)),
			strain: round(workout.score?.strain),
			avg_hr: workout.score?.average_heart_rate ?? null,
			max_hr: workout.score?.max_heart_rate ?? null,
		})),
		notes,
	};
}

function stats(values: Maybe<number>[]) {
	const present = values.filter((value) => value != null);
	if (present.length === 0) return null;
	return {
		avg: round(present.reduce((sum, value) => sum + value, 0) / present.length),
		min: round(Math.min(...present)),
		max: round(Math.max(...present)),
		days: present.length,
	};
}

export async function weeklyTrends(whoop: WhoopClient, days: number) {
	// The extra day catches the sleep and recovery that opened the oldest cycle in the window.
	const query = { start: ago((days + 1) * DAY_MS) };
	const [cycles, recoveries, sleeps, workouts] = await Promise.all([
		whoop.all<Cycle>("/v2/cycle", query, TREND_MAX_PAGES),
		whoop.all<Recovery>("/v2/recovery", query, TREND_MAX_PAGES),
		whoop.all<Sleep>("/v2/activity/sleep", query, TREND_MAX_PAGES),
		whoop.all<Workout>("/v2/activity/workout", query, TREND_MAX_PAGES),
	]);

	const windowStart = Date.now() - days * DAY_MS;
	const daily = cycles.records
		.filter((cycle) => !cycle.end || Date.parse(cycle.end) > windowStart)
		.slice(0, days)
		.reverse()
		.map((cycle) => {
			const recovery = recoveries.records.find((record) => record.cycle_id === cycle.id)?.score;
			const night = primarySleep(sleeps.records, cycle);
			const sleep = night?.score;
			const from = Date.parse(cycle.start);
			const to = cycle.end ? Date.parse(cycle.end) : Number.POSITIVE_INFINITY;
			return {
				cycle,
				date: cycleDate(cycle, night),
				recovery,
				sleep,
				sleepHours: sleep && asleepMs(sleep) / HOUR_MS,
				workouts: workouts.records.filter((workout) => {
					const start = Date.parse(workout.start);
					return start >= from && start < to;
				}),
			};
		});

	const included = daily.flatMap((day) => day.workouts);
	const totalMinutes = (list: Workout[]) =>
		minutes(list.reduce((sum, workout) => sum + durationMs(workout), 0));
	const bySport: Record<string, number> = {};
	for (const { sport_name } of included) bySport[sport_name] = (bySport[sport_name] ?? 0) + 1;

	const notes: string[] = [];
	if (daily.length === 0) notes.push("WHOOP has no cycles in this period.");
	if (daily.some((day) => !day.cycle.end)) {
		notes.push("The last day is in progress; it is left out of the strain statistics.");
	}
	if ([cycles, recoveries, sleeps, workouts].some((result) => result.truncated)) {
		notes.push("There were more records than one request can read; the oldest are missing.");
	}

	return {
		days_requested: days,
		days_with_data: daily.length,
		recovery_pct: stats(daily.map((day) => day.recovery?.recovery_score)),
		hrv_ms: stats(daily.map((day) => day.recovery?.hrv_rmssd_milli)),
		rhr_bpm: stats(daily.map((day) => day.recovery?.resting_heart_rate)),
		sleep_hours: stats(daily.map((day) => day.sleepHours)),
		sleep_efficiency_pct: stats(daily.map((day) => day.sleep?.sleep_efficiency_percentage)),
		sleep_performance_pct: stats(daily.map((day) => day.sleep?.sleep_performance_percentage)),
		day_strain: stats(daily.filter((day) => day.cycle.end).map((day) => day.cycle.score?.strain)),
		workouts: {
			count: included.length,
			total_min: totalMinutes(included),
			kilojoules: round(
				included.reduce((sum, workout) => sum + (workout.score?.kilojoule ?? 0), 0),
				0,
			),
			by_sport: bySport,
		},
		// Columns plus rows: repeating every key for 90 days would more than double the tokens.
		daily: {
			columns: [
				"date",
				"recovery_pct",
				"hrv_ms",
				"rhr_bpm",
				"sleep_hours",
				"sleep_efficiency_pct",
				"sleep_performance_pct",
				"day_strain",
				"workouts",
				"workout_min",
			],
			rows: daily.map((day) => [
				day.date,
				day.recovery?.recovery_score ?? null,
				round(day.recovery?.hrv_rmssd_milli),
				day.recovery?.resting_heart_rate ?? null,
				round(day.sleepHours),
				round(day.sleep?.sleep_efficiency_percentage),
				round(day.sleep?.sleep_performance_percentage),
				round(day.cycle.score?.strain),
				day.workouts.length,
				totalMinutes(day.workouts),
			]),
		},
		notes,
	};
}
