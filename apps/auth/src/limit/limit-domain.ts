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
// Called by RPC, not through an HTTP route and typed client as githost's other objects are: it has
// one concern and one method, on many requests, where a route would add a URL to build and a body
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

/** How long what it saved is kept past its newest window's start: two of the longest periods. */
const KEEP_MS = 2 * Math.max(...Object.values(LIMITS).map((l) => l.periodMs));

type Windows = Partial<Record<LimitName, Window>>;

class LimitDomain extends DurableObject<Env> {
  private readonly windows: Windows;
  /** The window start of each limit's first refusal, so that one is saved once. */
  private readonly refused = new Map<LimitName, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.windows = { ...(ctx.storage.kv.get<Windows>(SAVED) ?? {}) };
  }

  /** Charge one request to `name`: whether the key is still under it. */
  charge(name: LimitName): boolean {
    const { ok, window } = charge(this.windows[name], LIMITS[name], Date.now());
    this.windows[name] = window;
    const first = !ok && this.refused.get(name) !== window.start;
    if (first) this.refused.set(name, window.start);
    if (first || (ok && window.count % saveEvery(name) === 0))
      this.save(window.start);
    return ok;
  }

  /** What it saved, gone once its periods are past; while it's still counting, kept a while longer. */
  override async alarm(): Promise<void> {
    const latest = Math.max(...Object.values(this.windows).map((w) => w.start));
    if (Date.now() < latest + KEEP_MS) {
      await this.ctx.storage.setAlarm(latest + KEEP_MS);
      return;
    }
    await this.ctx.storage.deleteAll();
  }

  private save(start: number): void {
    this.ctx.storage.kv.put(SAVED, this.windows);
    void this.ctx.storage.getAlarm().then(async (at) => {
      if (at === null) await this.ctx.storage.setAlarm(start + KEEP_MS);
    });
  }
}

export { LimitDomain };
