// A deleted organization's repositories hear of it, a page at a time (githost/githost#862), so other people's
// private forks of them go with it. What each does then is in forks-with-parent.test.ts.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Forks from "../src/forks/forks.ts";
import * as ForksClient from "../src/forks/forks-client.ts";
import * as OrgStandsActor from "../src/tenant/org-stands/org-stands-actor.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { applyDirectory } from "./directory.ts";
import { ACCOUNTS as A } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

vi.mock("../src/forks/forks-client.ts", { spy: true });

const FIRST = 7_862_000;
const tenant = () =>
  env.TenantDomain.getByName(
    "t" + String(A.org),
  ) as DurableObjectStub<TenantDomain>;
const service = (iss: "auth" | "repo", purpose: string): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

async function ok(
  method: string,
  path: string,
  token: string,
  body: unknown = null,
): Promise<void> {
  const res = await tenant().fetch("https://repo.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${String(res.status)} ${text}`);
}

/** What each repository was told, in order: its number past FIRST, and whether that it was deleted. */
let told: [number, "deleted" | "restored"][];
let unreached: Set<number>;

/** Every message here run, whenever it's due. */
const drain = async (rounds = 20): Promise<void> => {
  for (let n = 0; n < rounds; n++) {
    await runInDurableObject(tenant(), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0 WHERE type = 'org/stands'",
      );
    });
    if (!(await runDurableObjectAlarm(tenant()))) break;
  }
};

let seq = 1;
const mark = async (
  deletion: { at: number; by: number; until: number } | null,
  at = 0,
): Promise<void> => {
  seq++;
  await ok(
    "POST",
    "/replication/deliver",
    await service("auth", "replication"),
    {
      stream: { kind: "account", id: A.org },
      events: [
        { type: "account/deletion", seq, at, accountId: A.org, deletion },
      ],
    },
  );
};

const repository = async (
  n: number,
  visibility: "private" | "internal" | "public",
): Promise<void> => {
  await ok(
    "POST",
    "/replication/deliver",
    await service("repo", "replication"),
    {
      stream: { kind: "repo", id: FIRST + n },
      events: [
        {
          type: "repo/created",
          seq: 1,
          at: 1,
          repoId: FIRST + n,
          name: "r" + String(n),
          ownerId: A.org,
          visibility,
          createdAt: 1,
        },
      ],
    },
  );
};

beforeEach(async () => {
  await applyDirectory(env.directory);
  await ok("DELETE", "/", await service("auth", "delete"));
  await ok("POST", "/", await service("auth", "construct"), {
    tenantId: A.org,
    kind: "Organization",
    firstOwner: A.person,
  });
  await ok(
    "POST",
    "/replication/deliver",
    await service("auth", "replication"),
    {
      stream: { kind: "account", id: A.org },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: A.org,
          login: "octo-org",
          kind: "Organization",
          ownerId: null,
          name: "Octo",
        },
      ],
    },
  );
  seq = 1;
  told = [];
  unreached = new Set();
  vi.spyOn(ForksClient, "ownerStands").mockImplementation(
    (_access, id: number, stands: Forks.OwnerStands) => {
      if (unreached.has(id - FIRST))
        return Promise.reject(new Error("can't be reached"));
      told.push([
        id - FIRST,
        stands.deletion === null ? "restored" : "deleted",
      ]);
      return Promise.resolve();
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

const gone = { at: 1_000, by: A.person, until: 9_000 };

describe("an organization deleted, and restored", () => {
  it("tells every repository that isn't public, past one page, once each time", async () => {
    const all = Array.from(
      { length: 2 * OrgStandsActor.PAGE + 1 },
      (_, i) => i,
    );
    for (const n of all)
      await repository(
        n,
        n === 3 ? "public" : n === 4 ? "internal" : "private",
      );
    await mark(gone);
    await drain();
    const hear = all.filter((n) => n !== 3);
    expect(told).toEqual(hear.map((n) => [n, "deleted"]));
    expect(vi.mocked(ForksClient.ownerStands).mock.calls[0]?.[2]).toEqual({
      org: A.org,
      at: 1_000,
      deletion: { by: A.person, until: 9_000 },
    });
    told = [];
    await mark(null, 2_000);
    await drain();
    expect(told).toEqual(hear.map((n) => [n, "restored"]));
  });

  it("leaves out one deleted by itself before, so its forks stay deleted with it", async () => {
    await repository(1, "private");
    await repository(2, "private");
    await ok(
      "POST",
      "/replication/deliver",
      await service("repo", "replication"),
      {
        stream: { kind: "repo", id: FIRST + 1 },
        events: [{ type: "repo/deleted", seq: 2, at: 2, repoId: FIRST + 1 }],
      },
    );
    await mark(gone);
    await mark(null, 2_000);
    await drain();
    expect(told).toEqual([[2, "restored"]]);
  });

  it("doesn't wait for one that can't be reached, and says nothing old to it once the organization is back", async () => {
    for (const n of [1, 2]) await repository(n, "private");
    unreached.add(1);
    await mark(gone);
    await drain(3);
    expect(told).toEqual([[2, "deleted"]]);
    // Restored while that one is still being tried again: only the restore reaches it.
    await mark(null, 2_000);
    unreached.clear();
    await drain();
    expect(told).toEqual([
      [2, "deleted"],
      [1, "restored"],
      [2, "restored"],
    ]);
    // Deleted again and reached at last, it hears.
    unreached.add(1);
    await mark({ ...gone, at: 3_000 });
    await drain(3);
    unreached.clear();
    await drain();
    expect(told.slice(3)).toEqual([
      [2, "deleted"],
      [1, "deleted"],
    ]);
  });

  it("passes over one that's gone, within the rows its policy declares", async () => {
    for (let n = 0; n < OrgStandsActor.PAGE + 1; n++)
      await repository(n, "private");
    vi.mocked(ForksClient.ownerStands).mockRejectedValue(
      new HttpError({ status: 404, type: "not-found", message: "Not Found" }),
    );
    await mark(gone);
    await drain();
    expect(
      await runInDurableObject(tenant(), (_i, state) =>
        state.storage.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'org/stands'")
          .toArray(),
      ),
    ).toEqual([]);

    // Its worst: a whole page, none of which can be reached.
    vi.mocked(ForksClient.ownerStands).mockRejectedValue(new Error("down"));
    await mark(null, 2_000);
    const used = await rowsOf(tenant(), () =>
      runInDurableObject(tenant(), async (instance: TenantDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no tenant");
        await OrgStandsActor.receive(
          { context },
          {
            type: "org/stands",
            stands: { org: A.org, at: 2_000, deletion: null },
            after: 0,
          },
        );
      }),
    );
    console.log(`org/stands: ${JSON.stringify(used)}`);
    const { rows } = OrgStandsActor.policies["org/stands"];
    expect(used.read).toBeLessThanOrEqual(rows?.read ?? 0);
    expect(used.written).toBeLessThanOrEqual(rows?.written ?? 0);
  });
});
