// One stranger's address, and what it has spent of each of its limits this minute (address.ts).
// Named by the address as the limits count it (lib's addressKey: IPv4 whole, IPv6 by its /64), so
// it's created near that address's first request and every later one reaches the same object.
//
// It counts in memory, and an object with nothing pending is put to sleep after 10 seconds without
// a request, which discards its memory. So it saves its minute every tenth of a limit charged (60
// of a page limit of 600), and at a limit's first refusal, and reads that back as it wakes: a sleep
// loses less than a tenth of a limit. A reader well under the limits writes nothing, and an address at one
// writes about one row in ten of what it's charged. Once its minutes are past, an alarm deletes
// what it saved, so no address keeps storage it no longer needs.
//
// Each request costs one Durable Object request ($0.15 a million) and a sliver of its duration; a
// save is a row written ($1 a million past the included 50 million). A refusal is a map lookup, and
// the caller remembers an address it refused for the rest of the minute without asking again (web's
// middleware `over`).
//
// Called by RPC, not through an HTTP route and typed client as githost's other objects are: it has
// one concern and one method, on every stranger's request, where a route would add a URL to build
// and a body to parse for a yes or a no. RPC's own types check the call across Workers.
import type { DurableObjectState } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../cloudflare.ts";
import {
  charge,
  LIMITS,
  PERIOD_MS,
  type AddressLimiter,
  type Window,
} from "./address.ts";

/** Requests charged to a limit between saves: a tenth of it, so a sleep loses at most a tenth. */
const saveEvery = (limiter: AddressLimiter): number =>
  Math.max(1, Math.floor(LIMITS[limiter] / 10));

/** The storage key its windows are saved under. */
const SAVED = "windows";

/** How long past its last window's start what it saved is kept: that minute and the next. */
const KEEP_MS = 2 * PERIOD_MS;

type Windows = Partial<Record<AddressLimiter, Window>>;

class AddressDomain extends DurableObject<Env> {
  private readonly windows: Windows;
  /** The window start of each limit's first refusal, so that one is saved once. */
  private readonly refused = new Map<AddressLimiter, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.windows = { ...(ctx.storage.kv.get<Windows>(SAVED) ?? {}) };
  }

  /** Charge one request to `limiter`: whether the address is still under it. */
  charge(limiter: AddressLimiter): boolean {
    const now = Date.now();
    const { ok, window } = charge(this.windows[limiter], LIMITS[limiter], now);
    this.windows[limiter] = window;
    const first = !ok && this.refused.get(limiter) !== window.start;
    if (first) this.refused.set(limiter, window.start);
    if (first || (ok && window.count % saveEvery(limiter) === 0))
      this.save(window.start);
    return ok;
  }

  /** What it saved, gone once its minutes are past; while it's still counting, kept a while longer. */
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

export { AddressDomain };
