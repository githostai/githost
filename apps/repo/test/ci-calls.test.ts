// A job that calls a reusable workflow (githost#578): the called file's jobs run in its place, from
// that file, with the call's inputs and the secrets it passes on.
import { describe, expect, it } from "vitest";
import * as CiCalledOps from "../src/ci/ci-called-ops.ts";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as CiLendOps from "../src/ci/ci-lend-ops.ts";
import * as CiPlansSql from "../src/ci/ci-plans-sql.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import type * as Ci from "../src/ci/ci.ts";
import type * as Acts from "../src/acts/acts.ts";
import type * as Repo from "../src/repo/repo.ts";
import type { Port as TenantPort } from "../src/repo/tenant-port.ts";
import {
  A,
  B,
  OWNER,
  type World,
  ZERO,
  drive,
  ends,
  jobsNow,
  ownerAnswer,
  pushed,
  runNow,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { type FakeWorkflow, workflow } from "./fixtures/planner-fake.ts";

const SHARED = ".github/workflows/shared.yml";
const CALLS: FakeWorkflow = {
  jobs: {
    lint: {},
    deploy: {
      needs: ["lint"],
      uses: SHARED,
      with: { target: "prod" },
      pass: { DEPLOY_KEY: "TOKEN" },
    },
    after: { needs: ["deploy"] },
  },
};
const CALLED: FakeWorkflow = {
  jobs: {
    build: { permissions: { contents: "write" } },
    ship: { needs: ["build"], secrets: ["DEPLOY_KEY", "OTHER"] },
    tell: { needs: ["build"] },
  },
};
const shared = (w: FakeWorkflow = CALLED) =>
  workflow({ on: ["workflow_call"], ...w }, SHARED);

const withSecrets = (w: World) =>
  withAccess(w, async (access) => {
    for (const name of ["TOKEN", "OTHER"])
      await CiSecretsOps.putSecret(
        access,
        name,
        await CiSecretsOps.sealedFor(access.context, "the " + name),
        1,
      );
  });

/** Job `key` of the latest run ends. */
const end = async (w: World, key: string, conclusion = "success") => {
  await ends(w, (await jobsNow(w))[key]?.id ?? 0, conclusion);
  await drive(w);
};

/** Each job's key and how it stands. */
const standing = async (w: World) =>
  Object.fromEntries(
    Object.entries(await jobsNow(w)).map(([key, j]) => [
      key,
      j.conclusion ?? j.phase,
    ]),
  );

const sent = (w: World, key: string) =>
  w.started.findLast((job) => job.key === key);

/** A run whose call is under way: `lint` is over, and its first job started. */
const calling = async (files = [workflow(CALLS), shared()]) => {
  const w = await world();
  await withSecrets(w);
  w.files = files;
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  await end(w, "lint");
  return w;
};

const rerun = async (w: World, ask: CiControlOps.RerunAsk) => {
  const { runId } = await runNow(w);
  return withAccess(w, (a) =>
    CiControlOps.rerun(a, ownerAnswer, runId, ask, Date.now()),
  );
};

describe("a call of a reusable workflow", () => {
  it("runs the called file's jobs in its place, with its inputs and only the secrets it passes", async () => {
    const w = await calling();
    const jobs = await jobsNow(w);
    expect(Object.keys(jobs).sort()).toEqual([
      "after",
      "deploy / build",
      "deploy / ship",
      "deploy / tell",
      "lint",
    ]);
    const needs = (key: string): unknown =>
      JSON.parse(jobs[key]?.needs ?? "null");
    expect(needs("deploy / build")).toEqual(["lint"]);
    expect(needs("deploy / ship")).toEqual(["deploy / build"]);
    expect(needs("after")).toEqual([
      "deploy / build",
      "deploy / ship",
      "deploy / tell",
    ]);
    expect(sent(w, "deploy / build")).toMatchObject({
      workflow: { path: SHARED, source: shared().content },
      job: "build",
      inputs: { target: "prod" },
      secrets: {},
    });
    // The first of them stands where the calling job did, with its own permissions.
    expect(
      await withAccess(w, (a) =>
        CiRunsSql.selectJobPerms(
          a.context.sql,
          jobs["deploy / build"]?.id ?? 0,
        ),
      ),
    ).toMatchObject({ contents: "write" });

    await end(w, "deploy / build");
    // The caller's TOKEN, by the called file's name; OTHER, which it reads and isn't passed, is none.
    expect(sent(w, "deploy / ship")?.secrets).toEqual({
      DEPLOY_KEY: "the TOKEN",
    });
    await end(w, "deploy / ship");
    expect((await standing(w))["after"]).toBe("waiting");
    await end(w, "deploy / tell");
    expect(sent(w, "after")).toMatchObject({
      workflow: { path: ".github/workflows/ci.yml" },
      inputs: {},
    });
    await end(w, "after");
    expect((await runNow(w)).conclusion).toBe("success");
    // Nothing of the called file outlives the run.
    const { runId } = await runNow(w);
    expect(
      await withAccess(w, (a) => CiPlansSql.selectCalls(a.context.sql, runId)),
    ).toEqual([]);
  });

  it("passes every secret on by its own name with inherit", async () => {
    const w = await calling([
      workflow({ jobs: { lint: {}, d: { uses: SHARED, pass: "inherit" } } }),
      shared({ jobs: { ship: { secrets: ["TOKEN"] } } }),
    ]);
    expect(sent(w, "d / ship")?.secrets).toEqual({ TOKEN: "the TOKEN" });
  });

  it("gives no secrets to a run whose called file its pusher couldn't change", async () => {
    const w = await world();
    await withSecrets(w);
    w.files = [workflow(CALLS), shared()];
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
    });
    // The calling file is main's; the one it calls was changed, with a token that may not change workflows.
    const pushes: Acts.Credential = {
      kind: "token",
      id: "t-1",
      scopes: { contents: "write" },
      refs: [],
      paths: [],
    };
    const writer: Repo.Actor = { accountId: 78, ownerId: null };
    w.filesAt.set(B, [
      workflow(CALLS),
      shared({ jobs: { steal: { secrets: ["DEPLOY_KEY"] } } }),
    ]);
    await pushed(w, "refs/heads/topic", ZERO, B, writer, pushes);
    await drive(w);
    expect((await runNow(w)).noSecrets).toContain("may not change workflows");
    await end(w, "lint");
    expect(sent(w, "deploy / steal")?.secrets).toEqual({});

    // Nor when an administrator runs it again: it's judged by who pushed it.
    await end(w, "deploy / steal", "failure");
    const before = w.started.length;
    await rerun(w, { kind: "all" });
    await drive(w);
    await end(w, "lint");
    expect(w.started.slice(before).map((j) => j.key)).toEqual([
      "lint",
      "deploy / steal",
    ]);
    expect((await runNow(w)).noSecrets).toContain("may not change workflows");
    expect(sent(w, "deploy / steal")?.secrets).toEqual({});
  });

  it("runs a call's failed jobs again, with what needs them, and carries the rest over", async () => {
    const w = await calling();
    await end(w, "deploy / build");
    await end(w, "deploy / tell");
    await end(w, "deploy / ship", "failure");
    expect(await standing(w)).toMatchObject({
      "deploy / ship": "failure",
      after: "skipped",
    });
    const before = w.started.length;
    await rerun(w, { kind: "failed" });
    await drive(w);
    expect(w.started.slice(before).map((j) => j.key)).toEqual([
      "deploy / ship",
    ]);
    expect(sent(w, "deploy / ship")).toMatchObject({
      workflow: { path: SHARED },
      inputs: { target: "prod" },
      secrets: { DEPLOY_KEY: "the TOKEN" },
    });
    expect(await standing(w)).toMatchObject({
      lint: "success",
      "deploy / build": "success",
      "deploy / tell": "success",
    });
    await end(w, "deploy / ship");
    await end(w, "after");
    expect(await runNow(w)).toMatchObject({
      attempt: 2,
      conclusion: "success",
    });
  });

  it("works a call's matrix out again when a job it needs runs again", async () => {
    const w = await calling([
      workflow({ jobs: { lint: {}, d: { uses: SHARED } } }),
      shared({
        jobs: { list: {}, each: { needs: ["list"], matrix: "late" } },
      }),
    ]);
    const list = async (values: string) => {
      await ends(w, (await jobsNow(w))["d / list"]?.id ?? 0, "success", {
        values,
      });
      await drive(w);
    };
    await list('["a","b"]');
    await end(w, "d / each (a)");
    await end(w, "d / each (b)");
    await rerun(w, {
      kind: "job",
      jobId: (await jobsNow(w))["d / list"]?.id ?? 0,
    });
    await drive(w);
    expect(Object.keys(await jobsNow(w)).sort()).toEqual([
      "d / each",
      "d / list",
      "lint",
    ]);
    await list('["c"]');
    expect((await standing(w))["d / each (c)"]).not.toBeUndefined();
  });
});

const THEIRS = "docs/shared/.github/workflows/ship.yml@v1";
const at = (commit: string, w: FakeWorkflow) => ({
  commit: commit.repeat(40),
  content: shared(w).content,
});

/** A run calling `uses`, its first step made. */
const callingElsewhere = async (
  uses: string,
  set: (w: World) => void = () => undefined,
  beside: World["files"] = [],
) => {
  const w = await world();
  await withSecrets(w);
  w.elsewhere.set(
    THEIRS,
    at("c", {
      jobs: { build: {}, ship: { needs: ["build"], secrets: ["K"] } },
    }),
  );
  set(w);
  w.files = [
    workflow({ jobs: { d: { uses, pass: { K: "TOKEN" } } } }),
    ...(beside ?? []),
  ];
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  return w;
};

/** Why job `key` ended, as its page says. */
const whyOf = async (w: World, key: string) => {
  const id = (await jobsNow(w))[key]?.id ?? 0;
  return withAccess(w, (a) =>
    JSON.stringify(
      a.context.sql
        .exec("SELECT * FROM ci_checks WHERE check_id = ?", id)
        .toArray(),
    ),
  );
};

describe("a call of a workflow on github.com", () => {
  it("runs the file as it was read, with the secrets passed, and says which commit it was", async () => {
    const w = await callingElsewhere(THEIRS);
    expect(w.elsewhereReads).toEqual([[THEIRS]]);
    expect(await runNow(w)).toMatchObject({
      noSecrets: null,
      called: [{ uses: THEIRS, commit: "c".repeat(40), here: false }],
    });
    expect(sent(w, "d / build")).toMatchObject({
      workflow: { path: THEIRS, source: w.elsewhere.get(THEIRS)?.content },
      secrets: {},
    });
    await end(w, "d / build");
    expect(sent(w, "d / ship")?.secrets).toEqual({ K: "the TOKEN" });
  });

  it("runs failed jobs again from the same commit, and the whole run from what the ref names now", async () => {
    const w = await callingElsewhere(THEIRS);
    await end(w, "d / build");
    await end(w, "d / ship", "failure");
    const pinned = THEIRS.replace("@v1", "@" + "c".repeat(40));
    const first = w.elsewhere.get(THEIRS);
    if (first !== undefined) w.elsewhere.set(pinned, first);
    w.elsewhere.set(THEIRS, at("d", { jobs: { newer: {} } }));

    await rerun(w, { kind: "failed" });
    await drive(w);
    expect(w.elsewhereReads.at(-1)).toEqual([pinned]);
    expect(sent(w, "d / ship")?.workflow).toEqual({
      path: THEIRS,
      source: first?.content,
    });
    expect((await runNow(w)).called).toEqual([
      { uses: THEIRS, commit: "c".repeat(40), here: false },
    ]);
    await end(w, "d / ship");

    await rerun(w, { kind: "all" });
    await drive(w);
    expect(w.elsewhereReads.at(-1)).toEqual([THEIRS]);
    expect(Object.keys(await jobsNow(w))).toEqual(["d / newer"]);
    expect((await runNow(w)).called).toEqual([
      { uses: THEIRS, commit: "d".repeat(40), here: false },
    ]);
  });

  it("fails the calling job, saying why, when the file isn't there", async () => {
    const w = await callingElsewhere("docs/none/.github/workflows/x.yml@v1");
    expect(await standing(w)).toEqual({ d: "failure" });
    expect(await whyOf(w, "d")).toContain("isn't there");
    expect((await runNow(w)).called).toEqual([]);
  });

  it("never reads there for a name of this repository's own family", async () => {
    const owner = 11;
    const family: [string, (w: World) => void, string][] = [
      [
        "its owner, with no such repository here",
        (w) => void (w.kin = kin(owner)),
        "no repository docs/shared here that lets this one call",
      ],
      [
        "whom its redirects say it moved from",
        (w) => void (w.kin = { ...kin(70), movedFrom: [70] }),
        "this repository was docs's",
      ],
      [
        "whose repository it's a fork of",
        (w) => void (w.kin = { ...kin(71), parentOwners: [71] }),
        "a fork of one that is or was docs's",
      ],
    ];
    for (const [who, set, why] of family) {
      const w = await callingElsewhere(THEIRS, set);
      expect(w.kinReads, who).toEqual([["docs"]]);
      expect(w.elsewhereReads, who).toEqual([]);
      expect(await standing(w), who).toEqual({ d: "failure" });
      expect(await whyOf(w, "d"), who).toContain(why);
    }
    // An account here that has nothing to do with it: the name is github.com's.
    const w = await callingElsewhere(THEIRS, (x) => void (x.kin = kin(72)));
    expect(w.elsewhereReads).toEqual([[THEIRS]]);
  });

  it("reads nothing elsewhere once it has moved more often than it looks back", async () => {
    const w = await callingElsewhere(THEIRS, () => undefined);
    await end(w, "d / build");
    await end(w, "d / ship");
    await withAccess(w, (a) => {
      for (let id = 1000; id < 1091; id++)
        a.context.sql.exec(
          "INSERT INTO repo_past_owners (owner_id) VALUES (?)",
          id,
        );
    });
    await rerun(w, { kind: "all" });
    await drive(w);
    expect(w.elsewhereReads).toHaveLength(1);
    expect(await whyOf(w, "d")).toContain("moved between too many owners");
  });

  it("remembers whom it moved from when no redirect does", async () => {
    const w = await callingElsewhere(THEIRS, (x) => void (x.kin = kin(72)));
    await end(w, "d / build");
    await end(w, "d / ship");
    await withAccess(w, (a) => {
      a.context.sql.exec("INSERT INTO repo_past_owners (owner_id) VALUES (72)");
    });
    w.elsewhereReads.length = 0;
    await rerun(w, { kind: "all" });
    await drive(w);
    expect(w.elsewhereReads).toEqual([]);
    expect(await whyOf(w, "d")).toContain("this repository was docs's");
  });

  it("tries again while github.com doesn't answer, then fails only the calling job", async () => {
    const w = await callingElsewhere(
      THEIRS,
      (x) => {
        x.elsewhereDown = true;
      },
      [workflow({ jobs: { own: {} } }, ".github/workflows/own.yml")],
    );
    expect(w.started).toEqual([]);
    const from = Date.now();
    for (let n = 1; n <= CiCalledOps.READ_TRIES; n++)
      await drive(w, from + n * 300_000);
    expect(w.elsewhereReads).toHaveLength(CiCalledOps.READ_TRIES + 1);
    expect(sent(w, "own")).not.toBeUndefined();
    const why = await withAccess(w, (a) =>
      JSON.stringify(a.context.sql.exec("SELECT * FROM ci_checks").toArray()),
    );
    expect(why).toContain("couldn't be read from github.com");
  });

  it("asks nobody anything for a run that calls only its own", async () => {
    const w = await world();
    w.files = [workflow({})];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect([w.kinReads, w.elsewhereReads]).toEqual([[], []]);
  });
});

/** `docs` is this repository's owner here, and docs/shared repository `id`. */
const ours = (id: number) => ({ ...kin(OWNER), repos: [id] });

describe("a call of a workflow in another of the owner's repositories", () => {
  it("runs the file its repository lends, and reads nothing on github.com", async () => {
    const w = await callingElsewhere(THEIRS, (x) => {
      x.kin = ours(77);
      x.lend = (_id, { uses }) => ({
        files: uses.map((u) => ({
          uses: u,
          ...at("e", { jobs: { ship: {} } }),
        })),
      });
    });
    expect(w.elsewhereReads).toEqual([]);
    expect(w.lends).toEqual([
      {
        repoId: 77,
        asked: {
          from: { repoId: w.repoId, ownerId: OWNER, visibility: "private" },
          uses: [THEIRS],
        },
      },
    ]);
    expect(await standing(w)).toEqual({ "d / ship": "starting" });
    expect((await runNow(w)).called).toEqual([
      { uses: THEIRS, commit: "e".repeat(40), here: true },
    ]);
    // Asked again when it runs again, at the commit it has: the lender may have changed its mind.
    await end(w, "d / ship", "failure");
    w.lend = (_id, { uses }) => ({
      files: uses.map((u) => ({ uses: u, why: "it doesn't lend anymore" })),
    });
    await rerun(w, { kind: "failed" });
    await drive(w);
    expect(w.lends.at(-1)?.asked.uses).toEqual([
      THEIRS.replace("@v1", "@" + "e".repeat(40)),
    ]);
    expect((await runNow(w)).conclusion).toBe("failure");
    expect(await whyOf(w, "d / ship")).toContain("doesn't lend anymore");
  });

  it("says the same of a repository that's gone as of one that isn't there", async () => {
    const gone = await callingElsewhere(THEIRS, (x) => void (x.kin = ours(77)));
    const none = await callingElsewhere(
      THEIRS,
      (x) => void (x.kin = kin(OWNER)),
    );
    const said = "no repository docs/shared here that lets this one call";
    expect(await whyOf(gone, "d")).toContain(said);
    expect(await whyOf(none, "d")).toContain(said);
  });

  it("asks at most four of them, and calls its own at another ref without asking", async () => {
    const w = await world();
    const names = ["a", "b", "c", "d", "e"].map(
      (n) => `docs/${n}/.github/workflows/x.yml@main`,
    );
    w.kin = { ...kin(OWNER), repos: [w.repoId, 1, 2, 3, 4, 5] };
    w.lend = (_id, { uses }) => ({
      files: uses.map((u) => ({ uses: u, ...at("e", { jobs: { x: {} } }) })),
    });
    const self = "docs/self/" + SHARED + "@" + B;
    w.filesAt.set(B, [shared({ jobs: { old: {} } })]);
    w.files = [
      workflow({
        jobs: Object.fromEntries(
          [self, ...names].map((uses, i) => ["j" + String(i), { uses }]),
        ),
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(w.lends.map((l) => l.repoId)).toEqual([1, 2, 3, 4]);
    expect(Object.keys(await jobsNow(w)).sort()).toEqual([
      "j0 / old",
      "j1 / x",
      "j2 / x",
      "j3 / x",
      "j4 / x",
      "j5",
    ]);
    expect(await whyOf(w, "j5")).toContain("more than 4 of its owner's");
  });
});

describe("lending workflows to the owner's other repositories", () => {
  const V1 = "acme/shared/" + SHARED + "@v1";
  const from = (more: Partial<Ci.LendFrom> = {}): Ci.LendFrom => ({
    repoId: 999,
    ownerId: OWNER,
    visibility: "private",
    ...more,
  });
  const lend = (
    w: World,
    f: Ci.LendFrom,
    uses = [V1],
    /** What the owner's Tenant says of the agent that made the caller: none did. */
    madeBy: TenantPort["madeBy"] = () => Promise.resolve(null),
  ) =>
    withAccess(w, async ({ context }) => {
      const { ports } = context;
      const { files } = await CiLendOps.lend(
        {
          ...context,
          ports: { ...ports, tenant: { ...ports.tenant, madeBy } },
        },
        { from: f, uses },
      );
      return files.map((x) => x.why ?? x.commit);
    });
  const allow = (w: World) =>
    withAccess(w, (a) => {
      CiSql.setLends(a.context.sql, true);
    });
  const pushes = (scopes: Acts.Credential["scopes"]): Acts.Credential => ({
    kind: "token",
    id: "t-1",
    scopes,
    refs: [],
    paths: [],
  });
  const writer: Repo.Actor = { accountId: 78, ownerId: null };
  const lender = async (by = pushes(null)) => {
    const w = await world();
    w.files = [shared({ jobs: { main: {} } })];
    w.filesAt.set(B, [shared({ jobs: { v1: {} } })]);
    await pushed(w, "refs/heads/main", ZERO, A);
    await pushed(w, "refs/heads/v1", ZERO, B, writer, by);
    await withAccess(w, (a) => {
      for (const [name, oid] of [
        ["main", A],
        ["v1", B],
      ])
        a.context.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/' || ?, ?, NULL) ON CONFLICT DO NOTHING",
          name,
          oid,
        );
    });
    return w;
  };

  it("lends nothing until it's allowed, then only to its owner's that no more people can read", async () => {
    const w = await lender();
    const no: unknown = expect.stringContaining(
      "no repository acme/shared here that lets this one call",
    );
    expect(await lend(w, from())).toEqual([no]);
    expect(await lend(w, from({ repoId: w.repoId }))).toEqual([B]);
    await allow(w);
    expect(await lend(w, from())).toEqual([B]);
    expect(await lend(w, from({ ownerId: 12 }))).toEqual([no]);
    expect(await lend(w, from({ visibility: "public" }))).toEqual([no]);
    expect(await lend(w, from({ visibility: "internal" }))).toEqual([no]);
    // One an agent made that's still its own isn't one of its person's others (githost#883).
    const made = { agentId: 2 ** 40 + 9, mayDelete: false };
    const says = (own: boolean) => () => Promise.resolve({ ...made, own });
    expect(await lend(w, from(), [V1], says(true))).toEqual([no]);
    expect(await lend(w, from(), [V1], says(false))).toEqual([B]);
    // Nobody to ask: not lent.
    await expect(
      lend(w, from(), [V1], () => Promise.reject(new Error("no Tenant"))),
    ).rejects.toThrow("no Tenant");
  });

  it("says what isn't there", async () => {
    const w = await lender();
    await allow(w);
    expect(
      await lend(w, from(), [
        "acme/shared/" + SHARED + "@v9",
        "acme/shared/.github/workflows/none.yml@v1",
      ]),
    ).toEqual([
      "acme/shared has no tag or branch v9",
      "acme/shared has no .github/workflows/none.yml at v1",
    ]);
  });

  it("lends no file somebody who may not change workflows put at a branch, unless it's the default branch's", async () => {
    const w = await lender(pushes({ contents: "write" }));
    await allow(w);
    expect(await lend(w, from())).toEqual([
      expect.stringContaining("may not change workflows there"),
    ]);
    // Its commit is the caller's author's choice; the default branch's own file is anyone's to move.
    expect(await lend(w, from(), [V1.replace("v1", B)])).toEqual([B]);
    w.filesAt.set(B, w.files ?? []);
    expect(await lend(w, from())).toEqual([B]);
  });

  it("reads at most four commits for one event", async () => {
    const w = await lender();
    await allow(w);
    const ids = ["1", "2", "3", "4", "5"].map((c) => c.repeat(40));
    const got = await lend(
      w,
      from(),
      ids.map((id) => V1.replace("v1", id)),
    );
    expect(got.slice(0, 4)).toEqual(ids.slice(0, 4));
    expect(got[4]).toContain("more than 4 commits");
  });

  it("puts who allowed it in the audit log, once", async () => {
    const w = await lender();
    const entries = await withAccess(w, (a) => {
      CiLendOps.setLends(a, { allowed: true }, 5);
      CiLendOps.setLends(a, { allowed: true }, 6);
      expect(CiLendOps.lends(a.context)).toEqual({ allowed: true });
      return a.context.sql
        .exec<{ entry: string }>("SELECT entry FROM audit_log")
        .toArray()
        .filter((r) => r.entry.includes("workflow-calls"));
    });
    expect(entries).toHaveLength(1);
  });
});

const kin = (docs: number) => ({
  ids: new Map([["docs", docs]]),
  repos: [],
  movedFrom: [],
  parentOwners: [],
});
