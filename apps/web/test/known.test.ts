// Asking a repository about itself (lib/repo/known.ts): one that says nothing reads as a missing one, soon,
// to whoever may not know of it, and is waited for by everybody else.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { askRepo } from "../src/lib/repo/known.ts";
import type { Services } from "../src/lib/services/request.ts";

const ROW = {
  id: 7,
  owner_id: 1,
  owner: "harbor",
  owner_type: "Organization",
  name: "tides",
  created_at: 1,
  login_v: 1,
  redirected: 0,
};
const WIKI = { ...ROW, id: 8, name: "tides.wiki" };

/** A D1 that answers each query with `rows`, and notes it. */
const d1 = (
  asked: string[],
  who: string,
  rows: (sql: string, params: readonly unknown[]) => unknown[],
) => ({
  withSession: () => {
    const statement = (sql: string, params: readonly unknown[]) => ({
      bind: (...values: unknown[]) => statement(sql, values),
      all: () => {
        asked.push(who);
        return Promise.resolve({ results: rows(sql, params) });
      },
    });
    return {
      prepare: (sql: string) => statement(sql, []),
      batch: () => Promise.reject(new Error("one query at a time")),
      getBookmark: () => null,
    };
  },
});

interface World {
  readonly viewerId: number | null;
  /** Whether the facts have it, as they do a public one. */
  readonly open?: boolean;
  /** Whether its owner's Tenant says the viewer reads it. */
  readonly reads?: boolean;
  /** When it was made. */
  readonly made?: number;
}

function world({ viewerId, open = false, reads = false, made = 1 }: World) {
  const asked: string[] = [];
  const env = {
    facts: d1(asked, "facts", (_, [id]) =>
      open && id === 7 ? [{ public: 1 }] : [],
    ),
    TenantDomain: {
      getByName: () => ({
        fetch: (_: string, init: { body: string }) => {
          asked.push("tenant");
          const { repos } = JSON.parse(init.body) as { repos: number[] };
          return Promise.resolve(
            Response.json({ readable: reads ? repos : [] }),
          );
        },
      }),
    },
  };
  const directory = d1(asked, "directory", (sql, params) => {
    const name = String(params.at(-1));
    const found =
      name === "tides" ? ROW : name === "tides.wiki" ? WIKI : undefined;
    if (found === undefined) return [];
    return sql.startsWith("SELECT w.id")
      ? [{ id: found.id, shown: 7, owner: 1, created: made }]
      : [{ ...found, created_at: made }];
  });
  const s: Partial<Record<keyof Services, unknown>> = {
    viewerId,
    seal: viewerId === null ? null : "seal",
    env: () => Promise.resolve(env),
    directory: () => Promise.resolve({ db: directory }),
    budget: { spend: () => undefined },
  };
  return { asked, s: s as Services };
}

const never = () => new Promise<string>(() => undefined);
const status = async (p: Promise<unknown>): Promise<unknown> =>
  await Promise.race([
    p.then(
      (v) => v,
      (e: unknown) => (e instanceof HttpError ? e.status + " " + e.message : e),
    ),
    new Promise((r) => setTimeout(() => r("waiting"), 1_500)),
  ]);

void describe("askRepo", () => {
  void it("signed out, takes the same steps for a private repository as for a missing name", async () => {
    for (const [there, gone] of [
      ["tides", "nope"],
      ["tides.wiki", "nope.wiki"],
    ] as const) {
      const hidden = world({ viewerId: null, open: false });
      const missing = world({ viewerId: null, open: false });
      const says = await status(askRepo(hidden.s, "harbor", there, never));
      assert.equal(says, "404 Not Found");
      assert.equal(
        await status(askRepo(missing.s, "harbor", gone, never)),
        says,
      );
      assert.deepEqual(hidden.asked, missing.asked);
      assert.ok(missing.asked.includes("facts"));
    }
  });

  void it("signed out, waits for a public one and its wiki, and for one just made, which the facts don't have yet", async () => {
    for (const name of ["tides", "tides.wiki"]) {
      const { s } = world({ viewerId: null, open: true });
      assert.equal(await status(askRepo(s, "harbor", name, never)), "waiting");
    }
    const { s } = world({ viewerId: null, made: Date.now() });
    assert.equal(await status(askRepo(s, "harbor", "tides", never)), "waiting");
  });

  void it("signed out, gives a page the facts are behind on, and holds every not found as long", async () => {
    const behind = world({ viewerId: null });
    const page = () =>
      new Promise<string>((r) => setTimeout(() => r("here"), 200));
    assert.equal(
      await status(askRepo(behind.s, "harbor", "tides", page)),
      "here",
    );
    const gone = () =>
      Promise.reject(
        new HttpError({
          status: 404,
          type: "not-found",
          message: "No such file",
        }),
      );
    const took = async (w: ReturnType<typeof world>, name: string) => {
      const began = Date.now();
      const said = await status(askRepo(w.s, "harbor", name, gone));
      return { said, held: Date.now() - began >= 480 };
    };
    const hidden = { said: "404 Not Found", held: true };
    assert.deepEqual(await took(world({ viewerId: null }), "tides"), hidden);
    assert.deepEqual(await took(world({ viewerId: null }), "nope"), hidden);
    assert.deepEqual(
      await took(world({ viewerId: null, open: true }), "tides"),
      {
        said: "404 No such file",
        held: false,
      },
    );
  });

  void it("signed in, asks its owner's Tenant only once it's been quiet, and never of the owner's own", async () => {
    const quick = world({ viewerId: 5 });
    assert.equal(
      await status(
        askRepo(quick.s, "harbor", "tides", () => Promise.resolve("here")),
      ),
      "here",
    );
    assert.deepEqual(quick.asked, ["directory"]);
    const other = world({ viewerId: 5 });
    assert.equal(
      await status(askRepo(other.s, "harbor", "tides", never)),
      "404 Not Found",
    );
    const reader = world({ viewerId: 5, reads: true });
    assert.equal(
      await status(askRepo(reader.s, "harbor", "tides", never)),
      "waiting",
    );
    const owner = world({ viewerId: 1 });
    assert.equal(
      await status(askRepo(owner.s, "harbor", "tides", never)),
      "waiting",
    );
    assert.ok(!owner.asked.includes("tenant"));
  });
});
