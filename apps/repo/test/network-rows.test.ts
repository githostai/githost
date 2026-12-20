// The network's ledger (NetworkDomain POST /borrow and /release), measured at a few keys and at the
// most a call takes (MAX_LEDGER_KEYS): each key is its own statements, so both grow with the keys named,
// to that cap.
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import * as NetworkClient from "../src/network/network-client.ts";
import * as Network from "../src/network/network.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const MOST = Network.MAX_LEDGER_KEYS;

async function access(): Promise<{
  NetworkDomain: typeof env.NetworkDomain;
  token: string;
}> {
  return {
    NetworkDomain: env.NetworkDomain,
    token: await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "network", anonymous: true },
    }),
  };
}

const keysOf = (holder: number, n: number): string[] =>
  Array.from(
    { length: n },
    (_, i) => "r" + String(holder) + "/p" + String(i) + ".pack",
  );

for (const n of [10, MOST])
  it(`borrows and releases ${String(n)} keys`, async () => {
    const a = await access();
    const networkId = 7700 + n;
    const stub: DurableObjectStub = env.NetworkDomain.getByName(
      Network.networkName(networkId),
    );
    // Another holder's keys, borrowed here, so the release has borrows to drop and orphans to keep.
    const theirs = keysOf(1, n);
    const first = { holder: 2, keys: theirs };
    await NetworkClient.borrow(a, networkId, {
      holder: 3,
      keys: ["r3/warm.pack"],
    });
    const borrowed = await ownRowsOf(stub, () =>
      NetworkClient.borrow(a, networkId, first),
    );
    // The owner releases them while they're borrowed: each an orphan, kept.
    const orphaned = await ownRowsOf(stub, () =>
      NetworkClient.release(a, networkId, { holder: 1, keys: theirs }),
    );
    // Their last borrower releases them: each borrow dropped and its orphan deletable.
    const dropped = await ownRowsOf(stub, () =>
      NetworkClient.release(a, networkId, first),
    );
    expect(borrowed).toEqual({ read: 0, written: n });
    expect(orphaned).toEqual({ read: n, written: n });
    expect(dropped.read).toBeLessThanOrEqual(3 * n);
    expect(dropped.written).toBeLessThanOrEqual(2 * n);
    console.log("NETWORK", n, JSON.stringify({ borrowed, orphaned, dropped }));
  });
