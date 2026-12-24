// One actor's events, as one reader is given them (feed-ops.ts actedBy): the answer rests only on what
// the reader reads, it's every one of those events in the feed's order, and it costs no more than its
// route declares at the most repositories it reads.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Principal } from "@githost/lib/claims";
import { segment } from "@githost/lib/creator-path";
import { beforeEach, expect, it } from "vitest";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 7301;
const OUTSIDER = 7302;
const ACTOR = 7303;
const ORG = 7304;
/** The last of a line of seven agents, given each repository: a reader's rank at its costliest. */
const LINE = Array.from({ length: 7 }, (_, i) => 2 ** 40 + 7300 + i);
const DEEPEST = LINE.at(-1) ?? 0;
const CHAIN = [...LINE.slice(0, -1).toReversed(), OWNER];
/** Two public repositories, and the first of the private ones. */
const OPEN = [7401, 7402] as const;
const HIDDEN = 8000;

const stub = () => env.TenantDomain.getByName("t" + String(ORG));
const sealed = (sub: Principal): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
const person = (id: number, login: string): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});
const outsider = (): Promise<string> => sealed(person(OUTSIDER, "hubot"));
const owner = (): Promise<string> => sealed(person(OWNER, "mona"));

async function ok(
  seal: string,
  method: string,
  path: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await stub().fetch("https://tenant.local" + path, {
    method,
    headers: { Authorization: "Bearer " + seal },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${String(res.status)} ${text}`);
  return text === "" ? null : JSON.parse(text);
}

const put = (...queries: readonly string[]): Promise<void> =>
  runInDurableObject(stub(), (_: TenantDomain, state: DurableObjectState) => {
    AuditSql.act(
      state.storage,
      { actor: Audit.NOBODY, admin: false, now: 1 },
      () => {
        for (const query of queries) state.storage.sql.exec(query);
      },
    );
  });

const repos = (
  ids: readonly number[],
  visibility: "public" | "private",
): string =>
  "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) VALUES " +
  ids
    .map(
      (id) =>
        `(${String(id)}, 'r${String(id)}', ${String(ORG)}, '${visibility}', 0, 0)`,
    )
    .join(", ");

/** Events, each [seq, repository], the actor's unless they're somebody else's. */
const events = (
  rows: readonly (readonly [number, number])[],
  actor = ACTOR,
): string[] => {
  const queries: string[] = [];
  for (let i = 0; i < rows.length; i += 500)
    queries.push(
      "INSERT INTO feed_events (seq, at, repo_id, actor_id, kind, payload, involved, subject_kind, subject_id) VALUES " +
        rows
          .slice(i, i + 500)
          .map(
            ([seq, repo]) =>
              `(${String(seq)}, ${String(seq)}, ${String(repo)}, ${String(actor)}, 'issues.opened', '{"number":1}', '[]', 'issue', '1')`,
          )
          .join(", "),
    );
  return queries;
};
const span = (from: number, n: number): number[] =>
  Array.from({ length: n }, (_, i) => from + i);

beforeEach(async () => {
  await applyDirectory(env.directory);
  for (const [id, login] of [
    [OWNER, "mona"],
    [OUTSIDER, "hubot"],
    [ACTOR, "lisa"],
  ] as const)
    await addAccount(env.directory, { id, login });
  const service = (purpose: string) =>
    testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: { kind: "service", purpose, anonymous: true },
    });
  await ok(await service("delete"), "DELETE", "/");
  await ok(await service("construct"), "POST", "/", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: OWNER,
  });
  await put(
    `INSERT OR IGNORE INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(ORG)}, 'octo-org', 'Organization', '', NULL, NULL)`,
    repos(OPEN, "public"),
  );
});

interface Answer {
  readonly events: readonly { readonly seq: number; readonly repoId: number }[];
  readonly cursor: string | null;
  readonly head?: number;
  readonly incomplete?: true;
}
const read = async (
  seal: string,
  way: "older" | "newer",
  from: number | null,
  limit: number,
  more = "",
): Promise<Answer> =>
  (await ok(
    seal,
    "GET",
    (way === "older"
      ? "/feed/events?" + (from === null ? "" : `cursor=${String(from)}&`)
      : `/feed/pull?kind=events&after=${String(from ?? 0)}&`) +
      `actorId=${String(ACTOR)}&limit=${String(limit)}${more}`,
  )) as Answer;

it("answers the same whatever the actor did where the reader can't see", async () => {
  // Nine they can, 4,000 apart; what they can't goes right before and after where each read starts.
  await put(
    ...events(
      span(1, 9).map((k) => [k * 4000, OPEN[k % 2 === 0 ? 0 : 1]] as const),
    ),
  );
  const MIDDLE = 18_000;
  const starts = [1, 14_500, MIDDLE + 1, 36_001];
  const hidden: Record<string, readonly (readonly [number, number])[]> = {
    "nothing at all": [],
    "1,001 events in one repository": starts.flatMap((at) =>
      span(at, 1001).map((seq) => [seq, HIDDEN] as const),
    ),
    "an event in each of 51 repositories": starts.flatMap((at) =>
      span(0, 51).map((i) => [at + i, HIDDEN + i] as const),
    ),
  };
  await put(repos(span(HIDDEN, 51), "private"));
  const seal = await outsider();
  const answers: Record<string, unknown[]> = {};
  for (const [name, rows] of Object.entries(hidden)) {
    await put(
      `DELETE FROM feed_events WHERE repo_id >= ${String(HIDDEN)}`,
      ...events(rows),
    );
    const newest = Math.max(36_000, ...rows.map(([seq]) => seq));
    const got: unknown[] = [];
    for (const from of [null, MIDDLE])
      for (const limit of [1, 3, 100]) {
        got.push(await read(seal, "older", from, limit));
        const tail = await read(seal, "newer", from, limit);
        // Once nothing is left the tail resumes at the feed's newest, and only that may differ.
        expect(tail.head, name).toBe(
          tail.cursor === null ? newest : tail.events.at(-1)?.seq,
        );
        got.push({
          ...tail,
          head: tail.cursor === null ? "newest" : tail.head,
        });
      }
    // From past the last they can see, there's nothing older, and no cursor that says otherwise.
    got.push(await read(seal, "older", 4_000, 1));
    answers[name] = got;
  }
  const alone = answers["nothing at all"];
  expect(alone?.[4]).toMatchObject({ cursor: null });
  for (const [name, got] of Object.entries(answers))
    expect.soft(got, name).toEqual(alone);
});

it("pages through every event the reader reads, in the feed's order, both ways", async () => {
  // Runs in one repository, turns between several, and some the reader can't see.
  const at = (seq: number): number =>
    seq % 100 < 40
      ? HIDDEN + (seq % 7)
      : seq % 100 < 70
        ? OPEN[0]
        : 7410 + ((seq * 31) % 11);
  await put(
    repos(span(HIDDEN, 7), "private"),
    repos(span(7410, 11), "public"),
    ...events(span(1, 900).map((seq) => [seq, at(seq)] as const)),
  );
  const seal = await outsider();
  const seen = span(1, 900).filter((seq) => at(seq) < HIDDEN);
  for (const limit of [7, 100]) {
    const older: number[] = [];
    for (let from: number | null = null; ;) {
      const page = await read(seal, "older", from, limit);
      older.push(...page.events.map((e) => e.seq));
      if (page.cursor === null) break;
      expect(page.events).toHaveLength(limit);
      from = Number(page.cursor);
    }
    expect(older).toEqual(seen.toReversed());
    const newer: number[] = [];
    for (let from = 0; ;) {
      const page = await read(seal, "newer", from, limit);
      newer.push(...page.events.map((e) => e.seq));
      if (page.cursor === null) break;
      from = Number(page.cursor);
    }
    expect(newer).toEqual(seen);
  }
  const one = await read(seal, "older", null, 5, "&repoId=" + String(OPEN[0]));
  expect(one.events.every((e) => e.repoId === OPEN[0])).toBe(true);
  expect(one.events).toHaveLength(5);
});

it("reads one actor's events for the same with thousands of somebody else's between them", async () => {
  // Ten by turns in two repositories, 500 apart, and then everybody else's in every place between.
  const theirs = span(1, 10).map(
    (k) => [k * 500, OPEN[k % 2 === 0 ? 0 : 1]] as const,
  );
  await put(...events(theirs));
  const seal = await outsider();
  const uses = async () => {
    const out: Record<string, number> = {};
    for (const way of ["older", "newer"] as const)
      for (const limit of [3, 100])
        out[`${way}, ${String(limit)}`] = (
          await rowsOf(stub(), async () => {
            const page = await read(seal, way, null, limit);
            expect(page.events).toHaveLength(Math.min(limit, 10));
          })
        ).read;
    return out;
  };
  const alone = await uses();
  await put(
    ...events(
      span(1, 5_499)
        .filter((seq) => seq % 500 !== 0)
        .map((seq) => [seq, OPEN[seq % 2 === 0 ? 0 : 1]] as const),
      OWNER,
    ),
  );
  const among = await uses();
  console.info(JSON.stringify({ alone, among }));
  for (const [name, rows] of Object.entries(among))
    expect.soft(rows, name).toBeLessThanOrEqual((alone[name] ?? 0) + 5);
});

it("reads at most 500 of the actor's repositories, says so, and keeps to its declared rows", async () => {
  const path = (depth: number): string =>
    [ORG, ...LINE.slice(0, depth)].map(segment).join("");
  const more = (from: number, n: number): Promise<void> => {
    const ids = span(from, n);
    return put(
      repos(ids, "private"),
      // Two in each, turn by turn, so no run is longer than one.
      ...events(
        span(0, 2 * n).map(
          (i) => [2 * (from - HIDDEN) + i + 1, from + (i % n)] as const,
        ),
      ),
      ...ids.map(
        (id) =>
          `INSERT INTO access (repo_id, account_id, role, creator_path, given_at) VALUES (${String(id)}, ${String(DEEPEST)}, 'write', '${path(7)}', 1)`,
      ),
    );
  };
  await put(
    `INSERT INTO agent_standing (account_id, version, state) VALUES (${String(DEEPEST)}, 0, 'live')`,
    ...LINE.map(
      (id, i) =>
        `INSERT INTO accounts (account_id, login, kind, name, owner_id, chain) VALUES (${String(id)}, 'octo-org/a${String(id)}', 'Bot', '', ${String(ORG)}, '${JSON.stringify([...LINE.slice(0, i).toReversed(), OWNER])}')`,
    ),
  );
  const deepest = await sealed({
    ...person(DEEPEST, "octo-org/a" + String(DEEPEST)),
    kind: "agent",
    owner: ORG,
    chain: CHAIN,
    grantVersion: 0,
  });
  const seals = {
    outsider: await outsider(),
    owner: await owner(),
    deepest,
  };
  const uses = async () => {
    const out: Record<string, number> = {};
    for (const [name, seal] of Object.entries(seals))
      for (const way of ["older", "newer"] as const) {
        const { read: rows } = await rowsOf(stub(), () =>
          read(seal, way, null, 100),
        );
        out[`${name}, ${way}`] = rows;
      }
    return out;
  };
  await more(HIDDEN, 500);
  expect((await read(seals.owner, "older", null, 1)).incomplete).toBe(
    undefined,
  );
  const full = await uses();
  await more(HIDDEN + 500, 200);
  const past = await uses();
  const page = await read(seals.deepest, "older", null, 100);
  // The most one page scans: every event it comes to is about an issue that has been deleted.
  await put(
    "INSERT INTO deleted_issues (repo_id, number, purged) SELECT repo_id, 1, 1 FROM repos",
  );
  const deleted = await uses();
  console.info(JSON.stringify({ full, past, deleted }));
  const most = declared(TENANT_ROUTES, "GET", "/feed/events").read;
  for (const [name, rows] of Object.entries(deleted))
    expect.soft(rows, name + ", all deleted").toBeLessThanOrEqual(most);
  for (const [name, rows] of Object.entries(past)) {
    expect.soft(rows, name).toBeLessThanOrEqual(most);
    // The one row that says there's a 501st, whatever comes after it.
    expect.soft(rows, name).toBeLessThanOrEqual((full[name] ?? 0) + 10);
  }
  // Those made last are the ones it has.
  expect(page.incomplete).toBe(true);
  expect(page.events).toHaveLength(100);
  expect(Math.min(...page.events.map((e) => e.repoId))).toBeGreaterThanOrEqual(
    HIDDEN + 200,
  );
  expect(await read(seals.deepest, "newer", null, 100)).toMatchObject({
    events: [],
    incomplete: true,
  });
});

it("fills a page from the repositories the reader reads, however much happens in the others (githost#869)", async () => {
  await put(
    repos(span(HIDDEN, 60), "private"),
    ...events(span(1, 40).map((seq) => [seq, OPEN[seq % 2 === 0 ? 0 : 1]])),
  );
  const seal = await outsider();
  const hidden = {
    "1,500 events in one repository": span(100, 1_500).map(
      (seq) => [seq, HIDDEN] as const,
    ),
    "an event in each of 60 repositories": span(0, 60).map(
      (i) => [100 + i, HIDDEN + i] as const,
    ),
  };
  for (const [name, rows] of Object.entries(hidden)) {
    await put("DELETE FROM feed_events WHERE seq >= 100", ...events(rows));
    const page = async (cursor: string | null): Promise<Answer> =>
      (await ok(
        seal,
        "GET",
        "/feed/pull?kind=events&limit=25" +
          (cursor === null ? "" : `&cursor=${cursor}`),
      )) as Answer;
    const first = await page(null);
    expect(
      first.events.map((e) => e.seq),
      name,
    ).toEqual(span(16, 25).toReversed());
    const rest = await page(first.cursor);
    expect(
      rest.events.map((e) => e.seq),
      name,
    ).toEqual(span(1, 15).toReversed());
    expect(rest.cursor, name).toBeNull();
  }
  // At its costliest, it scans, then ranks 500 repositories, then walks the reader's.
  await put(
    "DELETE FROM feed_events",
    repos(span(7410, 440), "public"),
    ...events(span(1, 2_000).map((seq) => [seq, 7410 + (seq % 440)] as const)),
    ...events(span(2_001, 1_000).map((seq) => [seq, HIDDEN] as const)),
    "UPDATE feed_events SET kind = 'issues.labeled' WHERE seq <= 2000",
  );
  const { read: most } = await rowsOf(stub(), () =>
    ok(
      seal,
      "GET",
      "/feed/pull?kind=events&kinds=issues.opened,issues.closed&limit=100",
    ),
  );
  console.info(JSON.stringify({ most }));
  expect(most).toBeLessThanOrEqual(
    declared(TENANT_ROUTES, "GET", "/feed/events").read,
  );
});

it("fills a page with the kinds it's asked for, however many others lie between (githost#869)", async () => {
  // Every twentieth is one of them.
  await put(
    ...events(span(1, 600).map((seq) => [seq, OPEN[0]] as const)),
    "UPDATE feed_events SET kind = 'issues.labeled' WHERE seq % 20 <> 0",
  );
  const seal = await outsider();
  const wanted = span(1, 30).map((n) => n * 20);
  const page = async (cursor: string | null): Promise<Answer> =>
    (await ok(
      seal,
      "GET",
      "/feed/pull?kind=events&kinds=issues.opened,issues.closed&limit=20" +
        (cursor === null ? "" : `&cursor=${cursor}`),
    )) as Answer;
  const first = await page(null);
  expect(first.events.map((e) => e.seq)).toEqual(wanted.slice(10).toReversed());
  expect(first.head).toBe(600);
  const rest = await page(first.cursor);
  expect(rest.events.map((e) => e.seq)).toEqual(
    wanted.slice(0, 10).toReversed(),
  );
  expect(rest.cursor).toBeNull();
  // Where none come, it stops at what one page may scan, and says where to go on.
  await put(
    "DELETE FROM feed_events",
    ...events(span(1, 1_200).map((seq) => [seq, OPEN[0]] as const)),
    "UPDATE feed_events SET kind = 'issues.labeled'",
  );
  expect(await page(null)).toMatchObject({ events: [], cursor: "201" });
  await expect(
    ok(seal, "GET", "/feed/pull?kind=events&kinds=not a kind"),
  ).rejects.toThrow(/400/);
});
