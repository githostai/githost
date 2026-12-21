// One stranger's address, and what it has spent of each of its limits this minute (address.ts).
// Named by the address as the limits count it (lib's addressKey: IPv4 whole, IPv6 by its /64), so
// it's created near that address's first request and every later one reaches the same object.
//
// It keeps its counts in memory and nothing in storage: an object evicted forgets a minute's count,
// which gives that address one fresh minute, and writing the count would make every charged request a
// row written. Each request costs one Durable Object request ($0.15 a million) and a sliver of its
// duration, and nothing written (a row would be $1 a million past the included 50 million); a refusal
// costs the same, a map lookup and no more, and the caller remembers an address it refused for the
// rest of the minute without asking again (web's middleware `over`).
//
// Called by RPC, not through an HTTP route and typed client as githost's other objects are: it holds
// no table, has one method, and sits on every stranger's request, where a route would add a URL to
// build and a body to parse for a yes or a no. RPC's own types check the call across Workers.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../cloudflare.ts";
import { charge, LIMITS, type AddressLimiter, type Window } from "./address.ts";

class AddressDomain extends DurableObject<Env> {
  private readonly windows = new Map<AddressLimiter, Window>();

  /** Charge one request to `limiter`: whether the address is still under it. */
  charge(limiter: AddressLimiter): boolean {
    const { ok, window } = charge(
      this.windows.get(limiter),
      LIMITS[limiter],
      Date.now(),
    );
    this.windows.set(limiter, window);
    return ok;
  }
}

export { AddressDomain };
