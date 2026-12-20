import { z } from 'zod'
import { daily, weekly } from './coach'
import { ApiError } from './error'
import type { Whoop } from './whoop'

const timestamp = z.iso.datetime({ offset: true }).describe('ISO 8601 date and time with Z or a UTC offset')
const listFilters = {
  start: timestamp.optional(),
  end: timestamp.optional(),
  limit: z.int().min(1).max(25).describe('Records per page').optional(),
  next_token: z.string().min(1).max(4096).describe('Opaque cursor from the previous response').optional(),
  fetch_all: z.boolean().describe('Follow cursors within the request budget').optional(),
}
const cycle_id = z
  .union([z.int().min(1), z.string().regex(/^[1-9]\d{0,18}$/)])
  .refine(
    (id) => typeof id === 'number' || id.length < 19 || id <= '9223372036854775807',
    'Cycle ID exceeds signed 64-bit range',
  )
  .describe('WHOOP cycle ID, as an integer or decimal string')
function checkRange(q: { start?: string; end?: string }) {
  return !q.start || !q.end || Date.parse(q.start) < Date.parse(q.end)
}
const rangeError = 'start must precede end'
const list = z.strictObject(listFilters).refine(checkRange, rangeError)
const recovery = z
  .strictObject({ ...listFilters, cycle_id: cycle_id.optional() })
  .refine(checkRange, rangeError)
  .refine(
    (q) => q.cycle_id === undefined || Object.keys(q).length === 1,
    'Use cycle_id alone or supply list filters.',
  )
const empty = z.strictObject({})

function tool<T>(
  name: string,
  description: string,
  schema: z.ZodType<T>,
  handler: (api: Whoop, args: T) => Promise<unknown>,
) {
  const inputSchema = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    // The standard date-time format keeps discovery compact. Zod still validates offsets.
    override: ({ jsonSchema }) => {
      if (jsonSchema.format === 'date-time') delete jsonSchema.pattern
    },
  })
  return {
    definition: {
      name,
      description,
      inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    run(api: Whoop, args: unknown) {
      const parsed = schema.safeParse(args)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new ApiError(
          'invalid_arguments',
          [issue?.path.join('.'), issue?.message].filter(Boolean).join(' — '),
          400,
        )
      }
      return handler(api, parsed.data)
    },
  }
}

export const tools = [
  tool('get_user_profile', 'Read basic profile including name and email.', empty, (api) =>
    api.get('user/profile/basic'),
  ),
  tool('get_body_measurement', 'Read height, weight and maximum heart rate.', empty, (api) =>
    api.get('user/measurement/body'),
  ),
  tool('get_cycles', 'List physiological cycles with strain and heart rate.', list, (api, q) =>
    api.list('cycle', q),
  ),
  tool('get_cycle_by_id', 'Read one cycle.', z.strictObject({ cycle_id }), (api, q) =>
    api.get(`cycle/${q.cycle_id}`),
  ),
  tool(
    'get_recovery',
    'List recovery scores or read one recovery using cycle_id alone.',
    recovery,
    (api, q) =>
      q.cycle_id === undefined ? api.list('recovery', q) : api.get(`cycle/${q.cycle_id}/recovery`),
  ),
  tool('get_sleep', 'List sleep activities including naps.', list, (api, q) => api.list('activity/sleep', q)),
  tool('get_sleep_by_id', 'Read one sleep by v2 UUID.', z.strictObject({ sleep_id: z.guid() }), (api, q) =>
    api.get(`activity/sleep/${q.sleep_id}`),
  ),
  tool('get_workouts', 'List workouts with sport and scores.', list, (api, q) =>
    api.list('activity/workout', q),
  ),
  tool(
    'get_workout_by_id',
    'Read one workout by v2 UUID.',
    z.strictObject({ workout_id: z.guid() }),
    (api, q) => api.get(`activity/workout/${q.workout_id}`),
  ),
  tool(
    'get_daily_readiness',
    'Summarize latest cycle, recovery, main sleep and recent training.',
    empty,
    daily,
  ),
  tool(
    'get_weekly_trends',
    'Daily rows and summary statistics for the last 1–90 local days (default 7).',
    z.strictObject({ days: z.int().min(1).max(90).default(7) }),
    (api, q) => weekly(api, q.days),
  ),
]
