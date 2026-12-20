import { isDateOnly, parseIso, type WhoopClient } from "./client";
import { WhoopNotFoundError, WhoopValidationError } from "./errors";
import type { WhoopCycle, WhoopRecovery, WhoopSleep, WhoopWorkout } from "./types";

const DAY_MS = 86_400_000;
// Four collections at 8 pages are 32 fetches, leaving room for KV, a token refresh and 401 retries
// under the 50-subrequest free-tier limit.
const TREND_MAX_PAGES = 8;
const FUTURE_SLACK_MS = 5 * 60_000;

type Maybe = number | null | undefined;

function round(value: Maybe, digits = 1): number | null {
  return value == null ? null : Number(value.toFixed(digits));
}

const minutes = (milli: Maybe) => round(milli == null ? null : milli / 60_000, 0);
const durationMs = (span: { start: string; end: string }) => Date.parse(span.end) - Date.parse(span.start);

function asleepMilli(sleep: WhoopSleep): number | null {
  const stages = sleep.score?.stage_summary;
  if (sleep.score_state !== "SCORED" || !stages) return null;
  const measured = [
    stages.total_light_sleep_time_milli,
    stages.total_slow_wave_sleep_time_milli,
    stages.total_rem_sleep_time_milli
  ].filter((value) => value != null);
  return measured.length === 0 ? null : measured.reduce((sum, value) => sum + value, 0);
}

/** Sleeps carry a cycle_id; fall back to time overlap for records that lack one. */
function sleepInCycle(sleep: WhoopSleep, cycle: WhoopCycle): boolean {
  if (sleep.cycle_id != null) return sleep.cycle_id === cycle.id;
  return Date.parse(sleep.end) > Date.parse(cycle.start) && (!cycle.end || Date.parse(sleep.start) < Date.parse(cycle.end));
}

function workoutInCycle(workout: WhoopWorkout, cycle: WhoopCycle): boolean {
  const start = Date.parse(workout.start);
  return start >= Date.parse(cycle.start) && (!cycle.end || start < Date.parse(cycle.end));
}

/** Leaves naps out, so no lookup can ever return one as the primary sleep. */
function indexSleeps(sleeps: WhoopSleep[]) {
  const byId = new Map<string, WhoopSleep>();
  const byCycle = new Map<number, WhoopSleep[]>();
  const withoutCycle: WhoopSleep[] = [];
  for (const sleep of sleeps) {
    if (sleep.nap) continue;
    byId.set(sleep.id, sleep);
    if (sleep.cycle_id == null) {
      withoutCycle.push(sleep);
      continue;
    }
    const group = byCycle.get(sleep.cycle_id);
    if (group) group.push(sleep);
    else byCycle.set(sleep.cycle_id, [sleep]);
  }
  return { byId, byCycle, withoutCycle };
}

function pickPrimarySleep(
  index: ReturnType<typeof indexSleeps>,
  cycle: WhoopCycle,
  recovery?: WhoopRecovery | null
): WhoopSleep | null {
  const matched = recovery?.sleep_id ? index.byId.get(recovery.sleep_id) : undefined;
  if (matched) return matched;
  const candidates = [
    ...(index.byCycle.get(cycle.id) ?? []),
    ...index.withoutCycle.filter((sleep) => sleepInCycle(sleep, cycle))
  ];
  return candidates.sort((a, b) => Date.parse(b.end) - Date.parse(a.end))[0] ?? null;
}

async function nullIfNotFound<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof WhoopNotFoundError) return null;
    throw error;
  }
}

/** Every metric is null unless the recovery is scored. */
function extractScoredRecovery(recovery?: WhoopRecovery | null) {
  const score = recovery?.score_state === "SCORED" ? recovery.score : null;
  return {
    score: score?.recovery_score ?? null,
    hrv_ms: round(score?.hrv_rmssd_milli),
    rhr_bpm: score?.resting_heart_rate ?? null,
    spo2_pct: round(score?.spo2_percentage),
    skin_temp_c: round(score?.skin_temp_celsius)
  };
}

/** Every metric is null unless the sleep is scored. */
function extractScoredSleep(sleep?: WhoopSleep | null) {
  const score = sleep?.score_state === "SCORED" ? sleep.score : null;
  return {
    score,
    asleep_milli: sleep ? asleepMilli(sleep) : null,
    performance_pct: round(score?.sleep_performance_percentage),
    efficiency_pct: round(score?.sleep_efficiency_percentage)
  };
}

// --- Daily readiness -----------------------------------------------------------------------

/** WHOOP's published bands: green 67-100, yellow 34-66, red 0-33. */
function recoveryZone(score: number): "green" | "yellow" | "red" {
  return score >= 67 ? "green" : score >= 34 ? "yellow" : "red";
}

function summarizeRecovery(recovery: WhoopRecovery) {
  const metrics = extractScoredRecovery(recovery);
  return {
    score_state: recovery.score_state,
    zone: metrics.score === null ? null : recoveryZone(metrics.score),
    ...metrics
  };
}

function summarizeSleep(sleep: WhoopSleep) {
  const { score, asleep_milli, performance_pct, efficiency_pct } = extractScoredSleep(sleep);
  const stages = score?.stage_summary;
  const need = score?.sleep_needed;
  return {
    start: sleep.start,
    end: sleep.end,
    score_state: sleep.score_state,
    performance_pct,
    efficiency_pct,
    consistency_pct: round(score?.sleep_consistency_percentage),
    respiratory_rate: round(score?.respiratory_rate ?? score?.resp_rate),
    asleep_min: minutes(asleep_milli),
    in_bed_min: minutes(stages?.total_in_bed_time_milli),
    stages_min: stages
      ? {
          light: minutes(stages.total_light_sleep_time_milli),
          deep: minutes(stages.total_slow_wave_sleep_time_milli),
          rem: minutes(stages.total_rem_sleep_time_milli),
          awake: minutes(stages.total_awake_time_milli)
        }
      : null,
    disturbances: stages?.disturbance_count ?? null,
    needed_min:
      need?.baseline_milli == null
        ? null
        : minutes(
            need.baseline_milli +
              (need.need_from_sleep_debt_milli ?? 0) +
              (need.need_from_recent_strain_milli ?? 0) +
              // Negative: naps reduce the need.
              (need.need_from_recent_nap_milli ?? 0)
          ),
    debt_min: minutes(need?.need_from_sleep_debt_milli)
  };
}

function summarizeWorkout(workout: WhoopWorkout) {
  const score = workout.score_state === "SCORED" ? workout.score : null;
  return {
    sport: workout.sport_name ?? "unknown",
    start: workout.start,
    duration_min: minutes(durationMs(workout)),
    strain: round(score?.strain),
    avg_hr: score?.average_heart_rate ?? null,
    max_hr: score?.max_heart_rate ?? null,
    ...(score?.distance_meter != null && { distance_m: round(score.distance_meter, 0) })
  };
}

export async function buildDailyReadiness(client: WhoopClient) {
  const cycle = (await client.getCycles({ limit: 1 })).records[0];
  if (!cycle) {
    return {
      cycle: null,
      recovery: null,
      sleep: null,
      nap_only: false,
      naps: [],
      workouts: [],
      notes: ["WHOOP has no cycles for this user yet."]
    };
  }

  // Clock skew can put a just-started cycle slightly ahead of this server's clock.
  const endMs = Math.max(cycle.end ? Date.parse(cycle.end) : Date.now(), Date.parse(cycle.start) + 1_000);
  const range = { start: cycle.start, end: new Date(endMs).toISOString(), limit: 25 };
  const [recovery, sleepPage, workoutPage] = await Promise.all([
    nullIfNotFound(client.getCycleRecovery(cycle.id)),
    client.getSleep(range),
    client.getWorkouts(range)
  ]);

  let primary = pickPrimarySleep(indexSleeps(sleepPage.records), cycle, recovery);
  const linkedId = recovery?.sleep_id;
  // A linked sleep that is on the page but was not picked is a nap, so there is nothing to fetch.
  if (!primary && linkedId && !sleepPage.records.some((sleep) => sleep.id === linkedId)) {
    const linked = await nullIfNotFound(client.getSleepById(linkedId));
    if (linked && !linked.nap) primary = linked;
  }
  const naps = sleepPage.records.filter((sleep) => sleep.nap && sleepInCycle(sleep, cycle));
  const workouts = workoutPage.records.filter((workout) => workoutInCycle(workout, cycle));
  const napOnly = !primary && naps.length > 0;

  const notes: string[] = [];
  if (cycle.end) notes.push(`No cycle is in progress; the latest one ended ${cycle.end}, so this may be out of date.`);
  else notes.push("The cycle is in progress, so strain is still accumulating.");
  if (cycle.score_state !== "SCORED") notes.push(`Cycle strain is not available (${cycle.score_state}).`);
  if (!recovery) notes.push("No recovery exists for this cycle.");
  else if (recovery.score_state !== "SCORED") notes.push(`Recovery is not scored (${recovery.score_state}).`);
  else if (recovery.score?.user_calibrating) notes.push("WHOOP is still calibrating; recovery is less reliable.");
  if (napOnly) notes.push("Only naps were recorded in this cycle; there is no primary sleep.");
  else if (!primary) notes.push("No sleep was recorded in this cycle.");
  else if (primary.score_state !== "SCORED") notes.push(`Primary sleep is not scored (${primary.score_state}).`);
  if (workoutPage.next_token) notes.push("Only the 25 most recent workouts are listed.");

  const strain = cycle.score_state === "SCORED" ? cycle.score : null;
  return {
    cycle: {
      id: cycle.id,
      start: cycle.start,
      end: cycle.end ?? null,
      timezone_offset: cycle.timezone_offset,
      day_strain: round(strain?.strain),
      kilojoule: round(strain?.kilojoule, 0),
      avg_hr: strain?.average_heart_rate ?? null,
      max_hr: strain?.max_heart_rate ?? null
    },
    recovery: recovery && summarizeRecovery(recovery),
    sleep: primary && summarizeSleep(primary),
    nap_only: napOnly,
    naps: naps.map((nap) => ({
      start: nap.start,
      duration_min: minutes(durationMs(nap)),
      asleep_min: minutes(asleepMilli(nap))
    })),
    workouts: workouts.map(summarizeWorkout),
    notes
  };
}

// --- Weekly trends -------------------------------------------------------------------------

export interface WeeklyTrendsOptions {
  days?: number;
  end_date?: string;
}

function stats(values: Maybe[], digits = 1) {
  const present = values.filter((value): value is number => value != null);
  if (present.length === 0) return { avg: null, min: null, max: null, count: 0 };
  return {
    avg: round(present.reduce((sum, value) => sum + value, 0) / present.length, digits),
    min: round(Math.min(...present), digits),
    max: round(Math.max(...present), digits),
    count: present.length
  };
}

function trendWindow({ days = 7, end_date }: WeeklyTrendsOptions) {
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new WhoopValidationError("'days' must be an integer from 1 to 90.");
  }
  const now = Date.now();
  let end = now;
  if (end_date !== undefined) {
    const parsed = parseIso(end_date, "end_date");
    const dateOnly = isDateOnly(end_date);
    // A day of slack lets callers ahead of UTC pass their own current date.
    if (parsed > now + (dateOnly ? DAY_MS : FUTURE_SLACK_MS)) {
      throw new WhoopValidationError("'end_date' must not be in the future.");
    }
    end = Math.min(now, dateOnly ? parsed + DAY_MS : parsed);
  }
  return { days, start: end - days * DAY_MS, end };
}

function offsetMs(offset: string): number {
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(offset);
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) * 60_000 : 0;
}

const localDate = (ms: number, offset: string) => new Date(ms + offsetMs(offset)).toISOString().slice(0, 10);

/** The local day the user woke up for this cycle (primary sleep end, falling back to cycle end or now). */
function reportingDate(cycle: WhoopCycle, primarySleep: WhoopSleep | null, now: number): string {
  const anchor = primarySleep?.end ?? cycle.end;
  const ms = anchor ? Date.parse(anchor) : now;
  return localDate(Number.isNaN(ms) ? Date.parse(cycle.start) : ms, cycle.timezone_offset);
}

/** Groups workouts by the cycle they started in, in one pass. Cycles must be sorted by start. */
function groupWorkouts(workouts: WhoopWorkout[], cycles: WhoopCycle[]): Map<number, WhoopWorkout[]> {
  const groups = new Map<number, WhoopWorkout[]>(cycles.map((cycle) => [cycle.id, []]));
  let i = 0;
  for (const workout of [...workouts].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    while (cycles[i + 1] && Date.parse(cycles[i + 1]!.start) <= Date.parse(workout.start)) i++;
    const cycle = cycles[i];
    if (cycle && workoutInCycle(workout, cycle)) groups.get(cycle.id)!.push(workout);
  }
  return groups;
}

export async function buildWeeklyTrends(client: WhoopClient, options: WeeklyTrendsOptions = {}) {
  const now = Date.now();
  const window = trendWindow(options);
  const range = {
    // A day extra on each side: the first night starts the evening before, and west of UTC the last
    // local day runs past UTC midnight. Cycles are then filtered by reporting date.
    start: new Date(window.start - DAY_MS).toISOString(),
    end: new Date(Math.min(now, window.end + DAY_MS)).toISOString(),
    fetch_all: true,
    max_pages: TREND_MAX_PAGES
  };
  const [cyclePages, recoveryPages, sleepPages, workoutPages] = await Promise.all([
    client.getCycles(range),
    client.getRecovery(range),
    client.getSleep(range),
    client.getWorkouts(range)
  ]);

  const fetched = cyclePages.records.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const recoveryByCycle = new Map(recoveryPages.records.map((recovery) => [recovery.cycle_id, recovery]));
  const sleepIndex = indexSleeps(sleepPages.records);

  const endDate =
    options.end_date !== undefined && isDateOnly(options.end_date)
      ? options.end_date
      : localDate(window.end, fetched.at(-1)?.timezone_offset ?? "");
  const startDate = localDate(Date.parse(endDate) - (window.days - 1) * DAY_MS, "");

  const annotated = fetched.map((cycle) => {
    const recovery = recoveryByCycle.get(cycle.id);
    const primarySleep = pickPrimarySleep(sleepIndex, cycle, recovery);
    return { cycle, recovery, primarySleep, date: reportingDate(cycle, primarySleep, now) };
  });
  const selected = annotated.filter(({ date }) => date >= startDate && date <= endDate);
  const cycles = selected.map(({ cycle }) => cycle);

  const workoutsByCycle = groupWorkouts(workoutPages.records, cycles);
  const workouts = [...workoutsByCycle.values()].flat();

  const daily = selected.map(({ cycle, recovery, primarySleep, date }) => {
    const recoveryMetrics = extractScoredRecovery(recovery);
    const sleepMetrics = extractScoredSleep(primarySleep);
    return {
      date,
      recovery: recoveryMetrics.score,
      hrv_ms: recoveryMetrics.hrv_ms,
      rhr_bpm: recoveryMetrics.rhr_bpm,
      sleep_hours: round(sleepMetrics.asleep_milli === null ? null : sleepMetrics.asleep_milli / 3_600_000, 2),
      sleep_efficiency_pct: sleepMetrics.efficiency_pct,
      sleep_performance_pct: sleepMetrics.performance_pct,
      strain: cycle.score_state === "SCORED" ? round(cycle.score?.strain) : null,
      workout_count: workoutsByCycle.get(cycle.id)!.length,
      ...(!cycle.end && { in_progress: true })
    };
  });
  // A partial day would drag the strain average and minimum down.
  const strains = daily.map((day) => (day.in_progress ? null : day.strain));

  const bySport = new Map<string, { count: number; duration_min: number; strain: number }>();
  for (const workout of workouts) {
    const name = workout.sport_name ?? "unknown";
    const sport = bySport.get(name) ?? { count: 0, duration_min: 0, strain: 0 };
    bySport.set(name, sport);
    sport.count++;
    sport.duration_min += durationMs(workout) / 60_000;
    if (workout.score_state === "SCORED") sport.strain += workout.score?.strain ?? 0;
  }
  const sports = [...bySport.values()];
  const total = (key: "duration_min" | "strain") => sports.reduce((sum, sport) => sum + sport[key], 0);
  const workoutStrain = stats(workouts.map((w) => (w.score_state === "SCORED" ? w.score?.strain : null)));

  const recovery = stats(daily.map((day) => day.recovery));
  const sleepDuration = stats(daily.map((day) => day.sleep_hours), 2);
  const strain = stats(strains);
  const truncated = [cyclePages, recoveryPages, sleepPages, workoutPages].some((page) => page.truncated);

  const notes: string[] = [];
  if (daily.length === 0) notes.push("No WHOOP cycles were found in this window.");
  if (daily.some((day) => day.in_progress)) notes.push("The in-progress day is listed but left out of strain statistics.");
  if (truncated) notes.push("Some records were left out at the page limit; use fewer days for complete figures.");

  return {
    window: {
      start: new Date(window.start).toISOString(),
      end: new Date(window.end).toISOString(),
      days: window.days
    },
    recovery,
    hrv_ms: stats(daily.map((day) => day.hrv_ms)),
    rhr_bpm: stats(daily.map((day) => day.rhr_bpm)),
    sleep_hours: sleepDuration,
    sleep_efficiency_pct: stats(daily.map((day) => day.sleep_efficiency_pct)),
    sleep_performance_pct: stats(daily.map((day) => day.sleep_performance_pct)),
    strain,
    workouts: {
      total_count: workouts.length,
      total_duration_min: round(total("duration_min"), 0),
      total_strain: round(total("strain")),
      avg_strain: workoutStrain.avg,
      by_sport: Object.fromEntries(
        [...bySport].map(([name, sport]) => [
          name,
          { count: sport.count, duration_min: round(sport.duration_min, 0), strain: round(sport.strain) }
        ])
      )
    },
    daily,
    data_completeness: {
      days_requested: window.days,
      cycles: daily.length,
      scored_recoveries: recovery.count,
      scored_sleeps: sleepDuration.count,
      scored_strain_days: strain.count,
      truncated
    },
    notes
  };
}
