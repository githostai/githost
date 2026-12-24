// One key's limits: an address, a credential or an account's codes, and what it has spent of each
// limit charged to it this period (@githost/lib/limits). Named by the key, so it's created near
// that key's first request and every later one reaches the same object.
//
// It counts in memory, and an object with nothing pending is put to sleep after 10 seconds without
// a request, which discards its memory. So it saves its windows every tenth of a limit charged (60
// of a page limit of 600), and at a limit's first refusal, and reads them back as it wakes: a sleep
// loses less than a tenth of a limit. A key well under its limits writes nothing, and reading
// leaves an object's storage as it was. Once its periods are past, an alarm deletes what it saved.
//
// Each request costs one Durable Object request ($0.15 a million) and a sliver of its duration; a
// save is a row written ($1 a million past the included 50 million). A refusal is a map lookup.
//
// One can be closed until a time too, whatever it has counted: GitHub said to stop (github-page-ops.ts).
// That's saved at once.
//
// Called by RPC, not through an HTTP route and typed client as githost's other objects are: it has
// one concern and its one method, charge, is on many requests, where a route would add a URL to build and a body
// to parse for a yes or a no. RPC's own types check the call across Workers.
import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  charge,
  LIMITS,
  type LimitName,
  type Window,
} from "@githost/lib/limits";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../cloudflare.ts";

/** Requests charged to a limit between saves: a tenth of it, so a sleep loses at most a tenth. */
const saveEvery = (name: LimitName): number =>
  Math.max(1, Math.floor(LIMITS[name].limit / 10));

/** The storage key its windows are saved under. */
const SAVED = "windows";

/** And when each closed one opens again. */
const SAVED_CLOSED = "closed";

type Windows = Partial<Record<LimitName, Window>>;
type Closed = Partial<Record<LimitName, number>>;

/** How long a window is kept past its start: two of its limit's periods. */
const keptUntil = (name: LimitName, window: Window): number =>
  window.start + 2 * LIMITS[name].periodMs;

class LimitDomain extends DurableObject<Env> {
  private readonly windows: Windows;
  private readonly closed: Closed;
  /** The window start of each limit's first refusal, so that one is saved once. */
  private readonly refused = new Map<LimitName, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.windows = { ...(ctx.storage.kv.get<Windows>(SAVED) ?? {}) };
    this.closed = { ...(ctx.storage.kv.get<Closed>(SAVED_CLOSED) ?? {}) };
  }

  /** Charge one request to `name`: whether the key is still under it. */
  charge(name: LimitName): boolean {
    if (this.closedUntil(name) > 0) return false;
    const { ok, window } = charge(this.windows[name], LIMITS[name], Date.now());
    this.windows[name] = window;
    const first = !ok && this.refused.get(name) !== window.start;
    if (first) this.refused.set(name, window.start);
    if (first || (ok && window.count % saveEvery(name) === 0)) this.save();
    return ok;
  }

  /** Refuse every charge to `name` until `until`, or longer where it's closed for longer. */
  close(name: LimitName, until: number): void {
    this.closed[name] = Math.max(until, this.closed[name] ?? 0);
    this.ctx.storage.kv.put(SAVED_CLOSED, this.closed);
    this.forgetLater();
  }

  /** When `name` opens again; 0 when it isn't closed. */
  closedUntil(name: LimitName): number {
    const until = this.closed[name] ?? 0;
    return until > Date.now() ? until : 0;
  }

  /** What it saved, gone once its periods are past; while it's still counting, kept a while longer. */
  override async alarm(): Promise<void> {
    const until = this.keepUntil();
    if (Date.now() < until) {
      await this.ctx.storage.setAlarm(until);
      return;
    }
    await this.ctx.storage.deleteAll();
  }

  private keepUntil(): number {
    let until = Math.max(0, ...Object.values(this.closed));
    for (const name of Object.keys(this.windows) as LimitName[]) {
      const window = this.windows[name];
      if (window !== undefined)
        until = Math.max(until, keptUntil(name, window));
    }
    return until;
  }

  private save(): void {
    this.ctx.storage.kv.put(SAVED, this.windows);
    this.forgetLater();
  }

  private forgetLater(): void {
    void this.ctx.storage.getAlarm().then(async (at) => {
      if (at === null) await this.ctx.storage.setAlarm(this.keepUntil());
    });
  }
}

export { LimitDomain };
