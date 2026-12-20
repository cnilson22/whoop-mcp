import type { FetchLike } from "../../src/env";
import { bodyMeasurement, userProfile } from "../fixtures/whoop";
import type { WhoopCycle, WhoopRecovery, WhoopSleep, WhoopWorkout } from "../../src/whoop/types";

export interface RecordedCall {
  method: string;
  url: URL;
  authorization: string | null;
  form: URLSearchParams;
  redirect: string | undefined;
}

type Override = (call: RecordedCall) => Response | undefined | Promise<Response | undefined>;

/** In-memory WHOOP v2: token rotation with single-use refresh tokens, date filters and pagination. */
export class FakeWhoop {
  cycles: WhoopCycle[] = [];
  recoveries: WhoopRecovery[] = [];
  sleeps: WhoopSleep[] = [];
  workouts: WhoopWorkout[] = [];

  accessToken = "access-0";
  refreshToken = "refresh-0";
  omitRefreshToken = false;
  /** Returns a response to replace the default behavior, or undefined to keep it. */
  override: Override = () => undefined;
  readonly calls: RecordedCall[] = [];
  private generation = 0;

  get apiCalls(): RecordedCall[] {
    return this.calls.filter((call) => call.url.pathname.startsWith("/developer/v2/"));
  }

  get tokenCalls(): RecordedCall[] {
    return this.calls.filter((call) => call.url.pathname === "/oauth/oauth2/token");
  }

  readonly fetch: FetchLike = async (url, init) => {
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      url: new URL(url),
      authorization: new Headers(init?.headers).get("Authorization"),
      form: new URLSearchParams(typeof init?.body === "string" ? init.body : ""),
      redirect: init?.redirect
    };
    this.calls.push(call);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const overridden = await this.override(call);
    if (overridden) return overridden;
    if (call.url.pathname === "/oauth/oauth2/token") return this.token(call);
    if (call.authorization !== `Bearer ${this.accessToken}`) return new Response("", { status: 401 });
    return this.api(call.url);
  };

  private token(call: RecordedCall): Response {
    const { form } = call;
    const valid =
      form.get("grant_type") === "authorization_code"
        ? form.get("code") === "good-code"
        : form.get("refresh_token") === this.refreshToken;
    if (!valid) return Response.json({ error: "invalid_grant" }, { status: 400 });
    this.generation++;
    this.accessToken = `access-${this.generation}`;
    if (!this.omitRefreshToken) this.refreshToken = `refresh-${this.generation}`;
    return Response.json({
      access_token: this.accessToken,
      ...(!this.omitRefreshToken && { refresh_token: this.refreshToken }),
      expires_in: 3600,
      scope: "offline read:profile",
      token_type: "bearer"
    });
  }

  private api(url: URL): Response {
    const path = url.pathname.replace("/developer/v2", "");
    const one = (record: unknown) => (record ? Response.json(record) : new Response("", { status: 404 }));
    const id = path.split("/").at(-1)!;

    if (path === "/user/profile/basic") return one(userProfile);
    if (path === "/user/measurement/body") return one(bodyMeasurement);
    if (path === "/cycle") return this.page(url, this.cycles, (cycle) => cycle);
    if (path === "/recovery") {
      return this.page(url, this.recoveries, (recovery) => this.cycles.find((c) => c.id === recovery.cycle_id) ?? null);
    }
    if (path === "/activity/sleep") return this.page(url, this.sleeps, (sleep) => sleep);
    if (path === "/activity/workout") return this.page(url, this.workouts, (workout) => workout);

    const recovery = /^\/cycle\/(-?\d+)\/recovery$/.exec(path);
    if (recovery) return one(this.recoveries.find((r) => r.cycle_id === Number(recovery[1])));
    if (path.startsWith("/cycle/")) return one(this.cycles.find((c) => c.id === Number(id)));
    if (path.startsWith("/activity/sleep/")) return one(this.sleeps.find((s) => s.id === id));
    if (path.startsWith("/activity/workout/")) return one(this.workouts.find((w) => w.id === id));
    return new Response("", { status: 404 });
  }

  private page<T>(url: URL, records: T[], span: (record: T) => { start: string; end?: string | null } | null): Response {
    const query = url.searchParams;
    const start = Date.parse(query.get("start") ?? "1970-01-01");
    const end = Date.parse(query.get("end") ?? "2999-01-01");
    const limit = Number(query.get("limit") ?? 10);
    const offset = Number((query.get("nextToken") ?? "page-0").replace("page-", ""));
    const matching = records.filter((record) => {
      const s = span(record);
      return !s || ((!s.end || Date.parse(s.end) >= start) && Date.parse(s.start) < end);
    });
    const next = offset + limit;
    return Response.json({
      records: matching.slice(offset, next),
      ...(next < matching.length && { next_token: `page-${next}` })
    });
  }
}
