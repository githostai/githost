// Who is told of an agent by part of its name (lib/account/find-agents.ts, githost#922): whoever may open its owner's list,
// which the owner's Tenant says. Anybody else needs its whole login, and isn't told that there was more.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_IDS, reads } from "@githost/directory/read";
import { SqliteD1 } from "../../../packages/directory/test/sqlite-d1.ts";
import type { Services } from "../src/lib/services/request.ts";
import "./as-built.ts";
import { answered } from "./fake-domain.ts";

const { findAgents, nameTyped } =
  await import("../src/lib/account/find-agents.ts");

const INES = 3;
/** Organizations 10 to 15, `org-10`…, each with an agent called `box-<org>`. */
const ORGS = [10, 11, 12, 13, 14, 15];
const boxOf = (owner: number): number => AGENT_IDS + owner;

interface World {
  /** What ines's home says she's in. */
  readonly sources?: readonly { sourceId: number; role: string | null }[];
  /** A Tenant's answer to anything asked of it; its rows, unless said. */
  readonly refuse?: (tenant: number) => number | undefined;
  readonly viewer?: number;
  /** More agents of org-10's, by name. */
  readonly more?: readonly string[];
}

function world({ sources = [], refuse, viewer = INES, more = [] }: World) {
  const d1 = new SqliteD1();
  d1.migrate(
    join(
      import.meta.dirname,
      "../../../packages/directory/migrations/directory",
    ),
  );
  const agent = (owner: number, name: string, retired = "NULL"): string =>
    `(${String(boxOf(owner))}, ${String(owner)}, '${name}', '${name}', ${retired}, 0, 0)`;
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      `(${String(INES)}, 'ines', 'ines', 'User', 1)` +
      ORGS.map(
        (o) =>
          `, (${String(o)}, 'org-${String(o)}', 'org-${String(o)}', 'Organization', 1)`,
      ).join("") +
      "; INSERT INTO agents (id, owner_id, name, name_lc, retired_at, revoked, placeholder) VALUES " +
      [
        agent(INES, "my-box"),
        ...ORGS.map((o) => agent(o, `box-${String(o)}`)),
        ...more.map(
          (name, i) =>
            `(${String(AGENT_IDS + 100 + i)}, 10, '${name}', '${name}', NULL, 0, 0)`,
        ),
      ].join(", "),
  );
  const asked: string[] = [];
  let calls = 0;
  // Only what this read takes of a request's services.
  const s: Partial<Record<keyof Services, unknown>> = {
    viewerId: viewer,
    budget: {
      spend: () => {
        calls += 1;
      },
    },
    env: () =>
      Promise.resolve({
        TenantDomain: {
          getByName: (name: string) => ({
            fetch: (url: string) => {
              const tenant = Number(/\d+/.exec(name)?.[0]);
              const { pathname } = new URL(url);
              if (pathname.startsWith("/views/"))
                return Promise.resolve(
                  answered(
                    Response.json({
                      sources,
                      deleted: [],
                      total: sources.length,
                    }),
                  ),
                );
              asked.push(`${String(tenant)} ${pathname}`);
              const status = refuse?.(tenant);
              return Promise.resolve(
                answered(
                  status === undefined
                    ? Response.json({ agents: [] })
                    : Response.json(
                        { type: "forbidden", message: "Members only" },
                        { status },
                      ),
                ),
              );
            },
          }),
        },
      }),
    withSeal: <T>(call: (seal: string) => Promise<T>) => call("seal"),
    directory: () => Promise.resolve(reads(d1)),
  };
  return {
    asked,
    calls: () => calls,
    /** How many are listed of how many, with at most two listed. */
    counts: async (text: string) => {
      const found = await findAgents(s as Services, text, "ines", 2);
      return [found.agents.length, found.total];
    },
    find: async (text: string) => {
      const found = await findAgents(s as Services, text, "ines");
      return {
        logins: found.agents.map((a) => a.agent.login),
        also: found.also,
        unread: found.unread,
      };
    },
  };
}
const member = (ids: readonly number[]) =>
  ids.map((sourceId) => ({ sourceId, role: "member" }));

void test("a name is what's typed, however it's said", () => {
  assert.equal(nameTyped(" Box Trial 9 "), "box-trial-9");
  assert.equal(nameTyped("@Harbor/Box"), "harbor/box");
  assert.equal(nameTyped("harbor/"), "harbor/");
  for (const no of ["", "  ", "a/b/c", "is:open", "box(", "“box”"])
    assert.equal(nameTyped(no), undefined, no);
});

void test("part of a name finds the reader's own agents and those of organizations they're a member of", async () => {
  const w = world({ sources: member([10]) });
  assert.deepEqual(await w.find("box"), {
    logins: ["org-10/box-10", "ines/my-box"],
    also: [],
    unread: [],
  });
});

void test("an organization where they only collaborate is as any stranger's: nothing of it, not even its name", async () => {
  const w = world({
    sources: ORGS.map((sourceId) => ({ sourceId, role: null })),
  });
  assert.deepEqual(await w.find("box"), {
    logins: ["ines/my-box"],
    also: [],
    unread: [],
  });
  assert.deepEqual((await w.find("org-10/box")).logins, []);
  assert.deepEqual((await w.find("org-10/box-10")).logins, ["org-10/box-10"]);
});

for (const status of [401, 403, 404])
  void test(`an owner that answers ${String(status)} isn't named, and its agent needs its whole login`, async () => {
    const w = world({
      sources: member([10]),
      refuse: (t) => (t === 10 ? status : undefined),
    });
    assert.deepEqual(await w.find("box"), {
      logins: ["ines/my-box"],
      also: [],
      unread: [],
    });
    assert.deepEqual((await w.find("org-10/box-10")).logins, ["org-10/box-10"]);
  });

void test("four owners are asked at most, the reader's own among them, and the rest that have a match are named", async () => {
  const w = world({ sources: member(ORGS) });
  assert.deepEqual(await w.find("box"), {
    logins: ["org-10/box-10", "org-11/box-11", "org-12/box-12", "ines/my-box"],
    also: ["org-13", "org-14", "org-15"],
    unread: [],
  });
  assert.equal(w.asked.length, 4);
  assert.ok(w.asked.some((a) => a.startsWith(`${String(INES)} `)));
  assert.ok(w.calls() <= 9, String(w.calls()));
  // Asked for by its name, that one alone answers.
  assert.deepEqual((await w.find("org-15/box")).logins, ["org-15/box-15"]);
});

void test("how many matched is counted past what's listed, and only where the reader may open the list", async () => {
  const more = ["box-a", "box-b", "box-c"];
  const sources = member([10]);
  const open = world({ sources, more });
  assert.deepEqual(await open.counts("box"), [2, 5]);
  assert.deepEqual(await open.counts("org-10/box"), [2, 4]);
  const shut = world({
    sources,
    more,
    refuse: (t) => (t === 10 ? 403 : undefined),
  });
  assert.deepEqual(await shut.counts("box"), [1, 1]);
  assert.deepEqual(await shut.counts("org-10/box-a"), [1, 1]);
});

void test("an owner that can't be reached is said, and a whole login still finds its agent", async () => {
  const w = world({
    sources: member([10]),
    refuse: (t) => (t === 10 ? 500 : undefined),
  });
  const { logins, unread } = await w.find("org-10/box-10");
  assert.deepEqual([logins, unread], [["org-10/box-10"], ["org-10"]]);
  assert.deepEqual((await w.find("box")).logins, ["ines/my-box"]);
});
