// MergePath (merge-path.ts): the gate before the engine and again in the transaction that moves the
// base, the engine's merge with its pack held as a receive, and every refusal ending that receive
// (its pack garbage, its reservation released). The world is collab-world's: repository 1001,
// owned by OWNER, whose pull 1 merges head B into main at A.
import * as ActsSql from "../src/acts/acts-sql.ts";
import type * as Acts from "../src/acts/acts.ts";
import { actBy, actOf } from "./fixtures/acts.ts";
import type { HooksService } from "@githost/hooks/client";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type {
  CodeAction,
  CodeActions,
  Granted,
  HookChanges,
} from "@githost/engine/contract";
import { env } from "cloudflare:workers";
import { AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import { BRANCH_LOCKED } from "../src/repo/can.ts";
import * as DeploymentsSql from "../src/deployments/deployments-sql.ts";
import * as MergeActor from "../src/merge/merge-actor.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeQueueSql from "../src/merge-queue/merge-queue-sql.ts";
import { computeNow } from "../src/merge/merge-compute.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import { MAX_CONFLICT_PATHS } from "../src/merge/merge.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergePath from "../src/merge/merge-path.ts";
import type * as Merge from "../src/merge/merge.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Claims } from "@githost/lib/claims";
import * as Rules from "./fixtures/rules.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import { pathGate, type PathScope } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  acting,
  queued,
  toldOf,
  withCollab,
} from "./fixtures/collab-world.ts";
import { writePacksByHand } from "./fixtures/packs.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const E = "e".repeat(40);
const T0 = 1_765_000_000_000;

type Mergeability = CodeActions["mergeability"]["answer"];
type EngineMerge = CodeActions["merge"]["answer"];

const CLEAN: Mergeability = {
  merge: { state: "clean", conflicts: [], conflictsTotal: 0 },
  squash: { state: "clean", conflicts: [], conflictsTotal: 0 },
  rebase: { state: "clean", conflicts: [], conflictsTotal: 0 },
};

/** The pushes the repository recorded: what each moved, and who by. */
const pushedEvents = (access: Repo.ContextAccess) =>
  EventsSql.selectAfter(access.context.sql, 0, 1000)
    .filter((e) => e.type === "refs.pushed")
    .map((e) => ({ actor: e.actor, ...e.payload }));

interface World {
  readonly access: Repo.ContextAccess;
  readonly calls: {
    action: string;
    params: Record<string, unknown>;
    /** The grant's purpose: code for a dry run, push for a merge (it writes the merge's pack). */
    purpose: unknown;
    /** The grant's live keys: a fork head's borrowed ones after the base's own. */
    keys: readonly string[];
  }[];
  readonly tenant: string[];
}

/** A pack grant's purpose, read from its payload (`v2.<payload>.<signature>`), unverified. */
/** As the engine answers a merge that asked for its push hooks' inputs (api.rs merge_hooks): none matched here. */
function withHooks(answer: unknown, params: Engine.Params): unknown {
  if (
    params.hooks === undefined ||
    typeof answer !== "object" ||
    answer === null ||
    !("ok" in answer) ||
    answer.ok !== true ||
    !("value" in answer) ||
    typeof answer.value !== "object" ||
    answer.value === null ||
    "hooks" in answer.value
  )
    return answer;
  return { ...answer, value: { ...answer.value, hooks: {} } };
}

function purposeOf(g: Granted): unknown {
  const payload = g.grant.split(".")[1] ?? "";
  const json: unknown = JSON.parse(
    atob(payload.replace(/-/g, "+").replace(/_/g, "/")),
  );
  const sub =
    typeof json === "object" && json !== null && "sub" in json
      ? json.sub
      : undefined;
  return typeof sub === "object" && sub !== null && "purpose" in sub
    ? sub.purpose
    : undefined;
}

/**
 * `access` with an engine that answers mergeability with `dry` and a merge with `merge` (run
 * first, to move things meanwhile), a Tenant that reserves `res-1`, and the directory's logins.
 */
function world(
  base: Repo.ContextAccess,
  merge: (
    params: Record<string, unknown>,
  ) => Engine.Answer<EngineMerge> | Promise<Engine.Answer<EngineMerge>>,
  dry: Mergeability | Engine.Answer<Mergeability> = CLEAN,
  /** What the default branch's `.githost/` would be, as push-hooks answers it. */
  githost?: HookChanges["githost"],
): World {
  const calls: World["calls"] = [];
  const tenant: string[] = [];
  const engine: Engine.Port = {
    ...noEngine,
    async code<T>(granted: Granted, action: CodeAction, params: Engine.Params) {
      const p = { ...params };
      calls.push({
        action,
        params: p,
        purpose: purposeOf(granted),
        keys: granted.scope.keys,
      });
      const answer =
        action === "merge"
          ? withHooks(await merge(p), p)
          : action === "mergeability"
            ? "ok" in dry
              ? dry
              : { ok: true as const, value: dry }
            : action === "push-hooks"
              ? { ok: true as const, value: { refs: [], githost } }
              : undefined;
      if (answer === undefined)
        throw new Error("unexpected engine call: " + action);
      // The fake's answers are the engine's JSON for each action, which the caller types.
      return answer as Engine.Answer<T>;
    },
  };
  const { context } = base;
  return {
    calls,
    tenant,
    access: {
      ...base,
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine,
          tenant: {
            ...context.ports.tenant,
            reserve: async (_t, r) => {
              tenant.push("reserve " + r.use + " " + String(r.bytes));
              return { ok: true, reservationId: "res-1", warnings: [] };
            },
          },
          directory: {
            ...context.ports.directory,
            logins: async (ids) =>
              new Map(
                ids.map((id) => [
                  id,
                  id === OWNER ? "octo" : id === AGENT ? "octo/helper" : "x",
                ]),
              ),
          },
        },
        entity: {
          ...context.entity,
          settings: { ...context.entity.settings, allowAutoMerge: true },
        },
      },
    },
  };
}

/** main at A, and pull 1 (the agent's) from head B into it: in repository `head` (a fork's, or here). */
function openPull(
  access: Repo.ContextAccess,
  tip: Repo.Oid | null = A,
  head = 1001,
  author = acting(AGENT, "write", OWNER),
): number {
  if (tip !== null)
    access.context.sql.exec(
      "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
      tip,
    );
  return PullsOps.openPull(
    access,
    author,
    {
      create: {
        title: "Wrap the header",
        head: { ref: "feature", oid: B, repoId: head },
        base: { ref: "main", oid: A, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;
}

const asOwner: MergePath.As = {
  acting: acting(OWNER, "admin"),
  past: [],
  paths: pathGate([]),
};

const merged = (pack = true): Engine.Answer<EngineMerge> => ({
  ok: true,
  value: {
    method: "merge",
    oid: C,
    conflicts: [],
    conflictsTotal: 0,
    rewritten: [],
    ...(pack ? { pack: { key: "k", objects: 3, bytes: 120 } } : {}),
  },
});

/** Whether the commit's provenance row says a squash made it (its trailers `via: "squash"`). */
const squashedOf = (access: Repo.ContextAccess, oid: string): boolean =>
  ProvenanceSql.selectCommitPushes(access.context.sql, [oid]).get(oid)
    ?.squashed === true;

const tipOf = (access: Repo.ContextAccess): string | undefined =>
  RefsSql.select(access.context.sql, "refs/heads/main")?.oid;

const packKeys = (access: Repo.ContextAccess): string[] =>
  access.context.sql
    .exec<{ key: string }>("SELECT key FROM packs")
    .toArray()
    .map((r) => r.key);

const garbage = (access: Repo.ContextAccess): string[] =>
  access.context.sql
    .exec<{ reason: string }>("SELECT reason FROM pack_garbage")
    .toArray()
    .map((r) => r.reason);

const settles = (access: Repo.ContextAccess): unknown[] =>
  access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'packs/settle' ORDER BY messageId",
    )
    .toArray()
    .map(() => RepoSql.selectStored(access.context.sql).bytes);

describe("MergePath", () => {
  it("secret scanning: a githost credential in what the merge made is refused by where it is, never whose, and its holder's Account sent its hash to end it", async () => {
    const HASH = "6".repeat(64);
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    const leaked = await withCollab(async (base) => {
      const w = world(base, () => ({
        ok: false,
        status: 422,
        message: "this write holds githost credentials (1 found)",
        detail: {
          tokens: [{ account: OTHER, hash: HASH, object: C, commit: C }],
        },
      }));
      const n = openPull(w.access);
      const done = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return { done, tip: tipOf(w.access) };
    }).finally(() => spy.mockRestore());
    expect(leaked.done).toMatchObject({
      ok: false,
      status: 422,
      type: "credentials",
    });
    expect(leaked.done.ok ? "" : leaked.done.message).toContain(
      "commit " + C.slice(0, 12) + ": in its message",
    );
    expect(leaked.tip).toBe(A);
    expect(sent).toEqual([
      expect.objectContaining({
        kind: "credential-leaked",
        accountId: OTHER,
        hashes: [HASH],
      }),
    ]);
  });

  it("judges the merged tip by the push hooks as a push by the merger: a refusal is 422 hooks, nothing moves", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => ({
        ok: true,
        value: {
          ...(merged() as { ok: true; value: EngineMerge }).value,
          hooks: {
            refs: [
              {
                ref: "refs/heads/main",
                changes: [{ path: "a.txt", status: "M" as const, m: [0] }],
              },
            ],
          },
        },
      }));
      PushHooksSql.writeMods(
        w.access.context.sql,
        {
          ref: "refs/heads/main",
          mods: [
            {
              file: "triage.ts",
              bundle: E,
              permissions: null,
              hooks: [
                {
                  name: "triage/no-merges",
                  event: "pre-receive",
                  ref: null,
                  paths: ["**"],
                  content: false,
                  partial: false,
                  work: false,
                  catches: false,
                  from: null,
                },
              ],
              code: "export default 1;",
            },
          ],
        },
        {
          act: actOf(OWNER, null, { login: "octo" }),
          ref: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
          pull: null,
        },
        T0,
      );
      const asked: string[] = [];
      const leaf: HooksService = {
        fetch: async (url, init) => {
          asked.push(new URL(url).pathname);
          const body = JSON.parse(init.body) as {
            mods: { input: { pusher: unknown } }[];
          };
          asked.push(JSON.stringify(body.mods[0]?.input.pusher));
          return {
            ok: true,
            status: 200,
            json: async () => [
              {
                ran: true,
                ms: 4,
                result: [
                  {
                    ref: "refs/heads/main",
                    verdict: {
                      refuse: "no merges on Fridays",
                      by: "no-merges",
                    },
                    runs: [
                      {
                        hook: "no-merges",
                        outcome: "refuse",
                        message: null,
                        ms: 1,
                      },
                    ],
                    logs: [],
                  },
                ],
              },
            ],
          };
        },
      };
      const access: Repo.ContextAccess = {
        ...w.access,
        context: {
          ...w.access.context,
          ports: { ...w.access.context.ports, hooks: leaf },
        },
      };
      const n = openPull(access);
      const done = await MergePath.merge(access, asOwner, n, {
        method: "merge",
      });
      return {
        done,
        asked,
        tip: tipOf(access),
        garbage: garbage(access),
        runs: PushHooksSql.selectRuns(access.context.sql, 10, null, true).map(
          (r) => [r.hook, r.outcome, r.new],
        ),
        hooksParam: w.calls.find((c) => c.action === "merge")?.params["hooks"],
      };
    });
    expect(out.hooksParam).toMatchObject({
      ref: "refs/heads/main",
      head: ["refs/heads/main", A],
    });
    expect(out.asked[0]).toBe("/pre-receive");
    expect(out.done).toMatchObject({ ok: false, status: 422, type: "hooks" });
    expect(out.done.ok === false && out.done.message).toContain(
      "mod triage/no-merges refused refs/heads/main:\n  no merges on Fridays",
    );
    expect(out.tip).toBe(A);
    expect(out.garbage).toEqual(["merge refused"]);
    expect(out.runs).toEqual([["triage/no-merges", "refuse", C]]);
  });

  it("has a queue's squash authored by whoever opened the pull request, as a merge made directly does", async () => {
    const params = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const enqueuer = { accountId: OWNER, ownerId: null };
      await MergePath.queueGroup(w.access, {
        number: n,
        base: "main",
        onto: A,
        head: B,
        method: "squash",
        message: "group",
        enqueuer,
        by: actBy(enqueuer),
      });
      return w.calls.find((c) => c.action === "merge")?.params;
    });
    expect(params).toMatchObject({
      name: "octo",
      author: { name: "octo/helper" },
    });
  });

  it("has a squash of one copied from GitHub authored by whoever opened it there", async () => {
    const author = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      w.access.context.sql.exec(
        "UPDATE issues SET author_id = 0, author_owner_id = NULL, author_outside = 'github:583231:octocat' WHERE number = ?",
        n,
      );
      await MergePath.merge(w.access, asOwner, n, { method: "squash" });
      return w.calls.find((c) => c.action === "merge")?.params["author"];
    });
    expect(author).toEqual({
      name: "octocat",
      email: "583231+octocat@users.noreply.github.com",
    });
  });

  it("computes a stale gate, merges through the engine, and moves the base with its pack in one transaction", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const done = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return {
        done,
        calls: w.calls,
        tenant: w.tenant,
        tip: tipOf(w.access),
        pull: PullsSql.selectRow(w.access.context.sql, n),
        packs: packKeys(w.access),
        settles: settles(w.access),
        // Summed again from everything it counts, after the running total was read.
        all: StoredSql.recount(w.access.context.sql).bytes,
        pushed: pushedEvents(w.access),
        log: w.access.context.sql
          .exec<{ reason: string; login: string | null }>(
            "SELECT l.reason, a.login FROM ref_log l JOIN acts a ON a.id = l.act ORDER BY l.seq DESC LIMIT 1",
          )
          .one(),
      };
    });
    expect(out.done).toEqual({
      ok: true,
      oid: C,
      method: "merge",
      merged: true,
      bypass: null,
    });
    // The gate had no mergeability for (B, A): computed first, then the merge.
    expect(out.calls.map((c) => [c.action, c.purpose])).toEqual([
      ["mergeability", "code"],
      ["merge", "push"],
    ]);
    const params = out.calls[1]?.params;
    expect(params).toMatchObject({
      ours: A,
      theirs: B,
      method: "merge",
      fastForward: false,
      dryRun: false,
      message:
        "Merge pull request #1: Wrap the header\n\nInto main, merged by octo.\n",
      name: "octo",
      author: { name: "octo/helper" },
    });
    expect(String(params?.["email"])).toMatch(/^11\+octo@noreply\./);
    expect(JSON.stringify(params?.["author"])).toMatch(
      /"44\+octo\.helper@noreply\./,
    );
    expect(String(params?.["key"])).toMatch(/\.pack$/);
    expect(out.tenant).toEqual(["reserve push 0"]);
    expect(out.tip).toBe(C);
    expect(out.pull?.mergedAt).not.toBeNull();
    expect(out.packs).toEqual([params?.["key"]]);
    // The merge's reservation is settled by the whole total: its pack (120) and the merge's record.
    expect(out.all).toBeGreaterThan(120);
    expect(out.settles).toEqual([out.all]);
    // The base's ref log names the merger, so the acceptance log does too.
    expect(out.log).toEqual({ reason: "merge", login: "octo" });
    // The base's move is a push to it: the `push` webhook and `on: push` workflows read this.
    expect(out.pushed).toEqual([
      {
        actor: { accountId: OWNER, ownerId: null },
        ref: "refs/heads/main",
        old: A,
        new: C,
        forced: false,
        reason: "merge",
        session: null,
      },
    ]);
  });

  it("merges a fork's pull: the head lends its packs once, and the merge carries its objects", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const loans: string[] = [];
      const access: Repo.ContextAccess = {
        ...w.access,
        context: {
          ...w.access.context,
          ports: {
            ...w.access.context.ports,
            forks: {
              ...unusedForks,
              lend: async (head, base, network) => {
                loans.push(
                  `${String(head)} to ${String(base.repoId)} (${base.visibility}) in ${String(network)}`,
                );
                return { keys: ["r2002/h.pack"] };
              },
            },
          },
        },
      };
      ForksSql.setNetwork(access.context.sql, 1001);
      writePacksByHand(
        access.context.sql,
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at) VALUES ('r1001/b.pack', 1, 1, 0, 'x', 0)",
      );
      const n = openPull(access, A, 2002);
      const done = await MergePath.merge(access, asOwner, n, {
        method: "merge",
      });
      return { done, loans, calls: w.calls };
    });
    expect(out.done).toMatchObject({ ok: true, oid: C, merged: true });
    expect(out.loans).toEqual(["2002 to 1001 (public) in 1001"]);
    expect(out.calls.map((c) => [c.action, c.purpose, c.keys])).toEqual([
      ["mergeability", "code", ["r1001/b.pack", "r2002/h.pack"]],
      ["merge", "push", ["r1001/b.pack", "r2002/h.pack"]],
    ]);
    // Both carry: the dry run counts what the merge would bring over, so a refusal shows first.
    expect(out.calls[0]?.params).toMatchObject({ carry: true });
    expect(out.calls[1]?.params).toMatchObject({ carry: true });
  });

  it("marks the hidden packs for a merge only when a clone mayn't reach both its sides already", async () => {
    const hiddenMark = async (fork: boolean): Promise<readonly string[]> =>
      withCollab(async (base) => {
        const w = world(base, () => merged());
        const access: Repo.ContextAccess = {
          ...w.access,
          context: {
            ...w.access.context,
            ports: {
              ...w.access.context.ports,
              forks: {
                ...unusedForks,
                lend: () => Promise.resolve({ keys: ["r2002/h.pack"] }),
              },
            },
          },
        };
        const { sql } = access.context;
        if (fork) ForksSql.setNetwork(sql, 1001);
        writePacksByHand(
          sql,
          "INSERT INTO packs (key, objects, bytes, duplicates, agent, at, hidden) VALUES ('r1001/hidden.pack', 1, 1, 0, 'x', 0, 1)",
        );
        const n = fork ? openPull(access, A, 2002) : openPull(access);
        const done = await MergePath.merge(access, asOwner, n, {
          method: "merge",
        });
        if (!done.ok) throw new Error("not merged");
        return (
          PacksSql.select(sql).find((p) => p.key === "r1001/hidden.pack")
            ?.stray ?? []
        );
      });
    // Its base's tip and a head here: made from their trees alone.
    expect(await hiddenMark(false)).toEqual([]);
    // A fork's head is no root here, and what's carried was looked for in every listed pack.
    expect(await hiddenMark(true)).toEqual([PacksSql.MOVED_TIP]);
  });

  it("refuses a fork's pull past the object limit before any merge: mergeability's carry answers 422", async () => {
    const message = "the pull request's head brings too many objects to carry";
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged(), {
        ok: false,
        status: 422,
        message,
        detail: { error: message, cap: "objects", objects: 9, limit: 8 },
      });
      const access: Repo.ContextAccess = {
        ...w.access,
        context: {
          ...w.access.context,
          ports: {
            ...w.access.context.ports,
            forks: {
              ...unusedForks,
              lend: async () => ({ keys: ["r2002/h.pack"] }),
            },
          },
        },
      };
      ForksSql.setNetwork(access.context.sql, 1001);
      const n = openPull(access, A, 2002);
      const done = await MergePath.merge(access, asOwner, n, {
        method: "merge",
      });
      const check = MergeSql.selectCheck(access.context.sql, n);
      return { done, calls: w.calls, check };
    });
    expect(out.calls.map((c) => c.action)).toEqual(["mergeability"]);
    expect(out.calls[0]?.params).toMatchObject({ carry: true });
    expect(out.done).toMatchObject({ ok: false });
    expect(out.check?.methods.merge).toMatchObject({
      state: "unavailable",
      reason: message,
    });
  });

  it("asks a pull from this repository without carry", async () => {
    const calls = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access, A);
      await computeNow(w.access, n);
      return w.calls;
    });
    expect(calls.map((c) => c.action)).toEqual(["mergeability"]);
    expect(calls[0]?.params).not.toHaveProperty("carry");
  });

  it("writes a squash's message as GitHub does", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, (p) => ({
        ok: true,
        value: {
          method: "squash",
          oid: C,
          conflicts: [],
          conflictsTotal: 0,
          rewritten: [],
          pack: { key: String(p["key"]), objects: 1, bytes: 10 },
        },
      }));
      const n = openPull(w.access);
      // The pull's stored session (a push option's): the engine writes it as a trailer.
      ProvenanceSql.addPullSessions(
        w.access.context.sql,
        [n],
        ["https://claude.ai/code/session_01Stored"],
        AGENT,
        T0,
      );
      await MergePath.merge(w.access, asOwner, n, {
        method: "squash",
        commitMessage: "Fixes the overlap.",
      });
      return { calls: w.calls, squashed: squashedOf(w.access, C) };
    });
    expect(out.calls[1]?.params["message"]).toBe(
      "Wrap the header (#1)\n\nFixes the overlap.\n",
    );
    expect(out.calls[1]?.params["sessions"]).toEqual([
      "https://claude.ai/code/session_01Stored",
    ]);
    // Its trailers read as carried by the squash (provenance's `via: "squash"`).
    expect(out.squashed).toBe(true);
  });

  it("gives a merge commit no sessions: its originals keep theirs", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      ProvenanceSql.addPullSessions(
        w.access.context.sql,
        [n],
        ["https://claude.ai/code/session_01Stored"],
        AGENT,
        T0,
      );
      await MergePath.merge(w.access, asOwner, n, { method: "merge" });
      return { calls: w.calls, squashed: squashedOf(w.access, C) };
    });
    expect(out.calls[1]?.action).toBe("merge");
    expect(out.calls[1]?.params).not.toHaveProperty("sessions");
    expect(out.squashed).toBe(false);
  });

  it("keeps a pull's newest sessions, each URL once, and counts every one it was given", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const { sql } = w.access.context;
      const at = ProvenanceSql.selectOpenPullsAt(
        sql,
        w.access.context.entity.repoId,
        [A, B],
        0,
      );
      const url = (i: number) =>
        "https://claude.ai/code/session_" + String(i).padStart(2, "0");
      // The first, twice in one push: once. Then 22 more and the first again, newer.
      ProvenanceSql.addPullSessions(sql, at, [url(0), url(0)], AGENT, T0);
      ProvenanceSql.addPullSessions(
        sql,
        at,
        Array.from({ length: 23 }, (_, i) => url(i)),
        OWNER,
        T0 + 1,
      );
      return {
        n,
        at,
        after: ProvenanceSql.selectOpenPullsAt(
          sql,
          w.access.context.entity.repoId,
          [B],
          n,
        ),
        pull: PullsSql.selectRow(sql, n),
        listed: sql
          .exec<{ session_id: string }>(
            "SELECT session_id FROM pull_sessions WHERE number = ? ORDER BY session_id",
            n,
          )
          .toArray()
          .map((r) => r.session_id),
        total: ProvenanceSql.pullSessionsTotal(sql, n),
      };
    });
    expect(out.at).toEqual([out.n]);
    expect(out.after).toEqual([]);
    // 23 given in all; the newest 20 listed, the oldest (the agent's first, then the lowest) dropped.
    expect(out.total).toBe(23);
    expect(out.listed).toEqual(
      Array.from(
        { length: 20 },
        (_, i) =>
          "https://claude.ai/code/session_" + String(i + 3).padStart(2, "0"),
      ),
    );
  });

  it("records a rebase's commits as the merger's, each with its original's session and origin", async () => {
    const S = "https://claude.ai/code/session_01Rebased";
    const out = await withCollab(async (base) => {
      const w = world(base, () => ({
        ok: true,
        value: {
          method: "rebase",
          oid: C,
          conflicts: [],
          conflictsTotal: 0,
          rewritten: [[B, C]],
          pack: { key: "k", objects: 3, bytes: 120 },
        },
      }));
      const sql = w.access.context.sql;
      sql.exec(
        "INSERT INTO commit_pushes (oid, agent_id, seq, act, at, session, session_via) VALUES (?, ?, 1, 0, ?, ?, 'push')",
        B,
        AGENT,
        T0,
        S,
      );
      const n = openPull(w.access);
      const done = await MergePath.merge(w.access, asOwner, n, {
        method: "rebase",
      });
      return {
        done,
        rows: sql
          .exec<{
            oid: string;
            agent_id: number | null;
            session: string | null;
            session_via: string | null;
            origin: string | null;
          }>(
            "SELECT oid, agent_id, session, session_via, origin FROM commit_pushes ORDER BY oid",
          )
          .toArray()
          .map((r) => ({ ...r })),
      };
    });
    expect(out.done).toMatchObject({ ok: true, oid: C, method: "rebase" });
    expect(out.rows).toEqual([
      {
        oid: B,
        agent_id: AGENT,
        session: S,
        session_via: "push",
        origin: null,
      },
      {
        oid: C,
        agent_id: OWNER,
        session: S,
        session_via: "rebase",
        origin: B,
      },
    ]);
  });

  it("deletes this repository's merged head on delete_branch_on_merge, unless it moved, is protected or the setting is off", async () => {
    const run = (
      on: boolean,
      setup: (access: Repo.ContextAccess) => void = () => undefined,
    ) =>
      withCollab(async (base) => {
        const w = world(base, () => merged());
        const access: Repo.ContextAccess = {
          ...w.access,
          context: {
            ...w.access.context,
            entity: {
              ...w.access.context.entity,
              settings: {
                ...w.access.context.entity.settings,
                deleteBranchOnMerge: on,
              },
            },
          },
        };
        const n = openPull(access);
        access.context.sql.exec(
          "INSERT INTO refs (name, oid) VALUES ('refs/heads/feature', ?)",
          B,
        );
        setup(access);
        const done = await MergePath.merge(access, asOwner, n, {
          method: "merge",
        });
        const sql = access.context.sql;
        return {
          done,
          feature: RefsSql.select(sql, "refs/heads/feature")?.oid ?? null,
          left: sql
            .exec<{ name: string }>(
              "SELECT name FROM refs WHERE name LIKE 'refs/heads/%' ORDER BY name",
            )
            .toArray()
            .map((r) => r.name),
          log: sql
            .exec<{ old: string; new: string; reason: string; login: string }>(
              "SELECT l.old, l.new, l.reason, a.login FROM ref_log l JOIN acts a ON a.id = l.act WHERE l.ref = 'refs/heads/feature'",
            )
            .toArray(),
          kept: sql
            .exec<{ oid: string }>(
              "SELECT oid FROM kept_tips WHERE ref = 'refs/heads/feature'",
            )
            .toArray(),
        };
      });
    const deleted = await run(true);
    expect(deleted.done).toMatchObject({ ok: true, merged: true });
    expect(deleted.feature).toBeNull();
    // The merge's own update, by the merger; the tip kept, so it can be restored.
    expect(deleted.log).toEqual([
      { old: B, new: "0".repeat(40), reason: "merge", login: "octo" },
    ]);
    expect(deleted.kept).toEqual([{ oid: B }]);
    expect((await run(false)).feature).toBe(B);
    // A push after the head the merge took: the branch has work the merge didn't, so it stays.
    const moved = await run(true, (access) => {
      access.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/feature'",
        "d".repeat(40),
      );
    });
    expect(moved.feature).toBe("d".repeat(40));
    // Another open pull request comes from it: deleting the branch would close that one, so it stays.
    const shared = await run(true, (access) => {
      PullsOps.openPull(
        access,
        acting(AGENT, "write", OWNER),
        {
          create: {
            title: "Into the last release too",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "release", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      );
    });
    expect(shared.feature).toBe(B);
    // Another pull request is into it: it goes all the same, and that one moves (merge-base-gone.ts).
    const based = await run(true, (access) => {
      PullsOps.openPull(
        access,
        acting(AGENT, "write", OWNER),
        {
          create: {
            title: "On top of it",
            head: { ref: "next", oid: "e".repeat(40), repoId: 1001 },
            base: { ref: "feature", oid: B, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      );
    });
    expect(based.feature).toBeNull();
    // The branch githost made for a program's start goes without the setting (program#493).
    const starts = "githost/start-" + "0123456789abcdef".repeat(2);
    const started = await run(false, (access) => {
      access.context.sql.exec(
        "UPDATE refs SET name = ? WHERE name = 'refs/heads/feature'",
        "refs/heads/" + starts,
      );
      access.context.sql.exec("UPDATE pulls SET head_ref = ?", starts);
    });
    expect(started.done).toMatchObject({ ok: true, merged: true });
    expect(started.left).toEqual(["refs/heads/main"]);
    const protectedHead = await run(true, (access) => {
      Rules.put(
        access.context.sql,
        "feature",
        { ...Protection.MIGRATED, reviews: null },
        OWNER,
        T0,
      );
    });
    expect(protectedHead.done).toMatchObject({ ok: true, merged: true });
    expect(protectedHead.feature).toBe(B);
  });

  it("offers a writer the merged branch to delete, while nothing is lost with it", async () => {
    const everyone: Merge.Who = { ...asOwner, reviewers: null };
    const run = (
      setup: (access: Repo.ContextAccess) => void = () => undefined,
      who: Merge.Who = everyone,
    ) =>
      withCollab(async (base) => {
        const { access } = world(base, () => merged());
        const n = openPull(access);
        access.context.sql.exec(
          "INSERT INTO refs (name, oid) VALUES ('refs/heads/feature', ?)",
          B,
        );
        const before = MergeOps.mergeBox(access, everyone, n).doneWith;
        await MergePath.merge(access, asOwner, n, { method: "merge" });
        setup(access);
        return [before, MergeOps.mergeBox(access, who, n).doneWith];
      });
    // Not while it's open.
    expect(await run()).toEqual([null, "feature"]);
    const reader: Merge.Who = {
      ...everyone,
      acting: acting(AGENT, "read", OWNER),
    };
    expect((await run(undefined, reader))[1]).toBeNull();
    const push = (oid: string) => (access: Repo.ContextAccess) => {
      access.context.sql.exec(
        "UPDATE refs SET oid = ? WHERE name = 'refs/heads/feature'",
        oid,
      );
    };
    expect((await run(push("d".repeat(40))))[1]).toBeNull();
    const gone = await run((access) => {
      access.context.sql.exec(
        "DELETE FROM refs WHERE name = 'refs/heads/feature'",
      );
    });
    expect(gone[1]).toBeNull();
    // Another open pull request is from it, into somewhere else.
    const wanted = await run((access) => {
      PullsOps.openPull(
        access,
        acting(AGENT, "write", OWNER),
        {
          create: {
            title: "The same, for the release",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "release", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0,
      );
    });
    expect(wanted[1]).toBeNull();
    const guarded = await run((access) => {
      Rules.put(
        access.context.sql,
        "feature",
        { ...Protection.MIGRATED, reviews: null },
        OWNER,
        T0,
      );
    });
    expect(guarded[1]).toBeNull();
  });

  it("refuses a stale sha, a method the repository doesn't allow, and a merged pull, before the engine", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const stale = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
        sha: A,
      });
      const noRebase: Repo.ContextAccess = {
        ...w.access,
        context: {
          ...w.access.context,
          entity: {
            ...w.access.context.entity,
            settings: {
              ...w.access.context.entity.settings,
              allowRebaseMerge: false,
            },
          },
        },
      };
      const method = await MergePath.merge(noRebase, asOwner, n, {
        method: "rebase",
      });
      await MergePath.merge(w.access, asOwner, n, { method: "merge" });
      const again = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return { stale, method, again, calls: w.calls.length };
    });
    expect(out.stale).toMatchObject({ ok: false, status: 409 });
    expect(out.method).toMatchObject({ ok: false, status: 405 });
    expect(out.again).toMatchObject({ ok: false, status: 405 });
    expect(out.calls).toBe(2);
  });

  it("refuses on a required check, with the blockers, and never reserves or calls the merge", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      Rules.put(
        w.access.context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: { strict: false, contexts: ["ci/test"], runner: [] },
        },
        OWNER,
        T0,
      );
      const r = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return { r, calls: w.calls.map((c) => c.action), tenant: w.tenant };
    });
    expect(out.r).toMatchObject({ ok: false, status: 405 });
    if (out.r.ok) return;
    // The message says why too, for a client that shows only it: each blocker's reason once.
    expect(out.r.message).toMatch(/^protected branch: .*checks/);
    expect(out.r.blockers?.map((b) => b.rule)).toContain(
      "required_status_checks",
    );
    expect(out.calls).toEqual(["mergeability"]);
    expect(out.tenant).toEqual([]);
  });

  it("says a merge past the rule in its answer, on the timeline's merge and in the audit log, and nothing for one the rule lets through", async () => {
    const skips = (access: Repo.ContextAccess) =>
      AuditSql.selectAfter(access.context.sql, 0, 50)
        .map((e) => e.entry)
        .filter((e) => e.what === "bypass");
    const mergedEvents = (access: Repo.ContextAccess, n: number) =>
      IssuesSql.selectEvents(access.context.sql, 1001, n, 0, 50)
        .items.map((e) => e.data)
        .filter((d) => d.event === "merged");
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      // Admins not held to it: the owner's merge skips the required check.
      Rules.put(
        w.access.context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          enforceAdmins: false,
          reviews: null,
          checks: { strict: false, contexts: ["ci/test"], runner: [] },
        },
        OWNER,
        T0,
      );
      // can() lets an admin bypass a rule that doesn't enforce admins; the caller is who skipped it.
      const caller: Claims = {
        kind: "user",
        id: OWNER,
        login: "octo",
        owner: null,
        chain: [],
        token: null,
        grantVersion: null,
        credential: { kind: "signed-in" },
        session: null,
      };
      // Asked not to skip it, the same person is refused, and nothing lands.
      const kept = await MergePath.merge(
        { ...w.access, claims: caller },
        { ...asOwner, past: ["refs/heads/main"] },
        n,
        { method: "merge", bypass: false },
      );
      expect(kept).toMatchObject({ ok: false, status: 405 });
      expect(mergedEvents(w.access, n)).toEqual([]);
      const done = await MergePath.merge(
        { ...w.access, claims: caller },
        { ...asOwner, past: ["refs/heads/main"] },
        n,
        { method: "merge" },
      );
      return {
        done,
        skips: skips(w.access),
        events: mergedEvents(w.access, n),
        fed: w.access.context.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM repo_events WHERE type = 'pulls.merged'",
          )
          .toArray()
          .map((r) => (JSON.parse(r.payload) as { bypass?: unknown }).bypass),
      };
    });
    const bypass = {
      pattern: "refs/heads/main",
      skipped: [
        {
          rule: "required_status_checks",
          reason: "checks pending",
          patterns: ["refs/heads/main"],
        },
      ],
      checks: [{ context: "ci/test", state: "pending" }],
    };
    expect(out.done).toMatchObject({ ok: true, oid: C, bypass });
    expect(out.events).toEqual([{ event: "merged", commitOid: C, bypass }]);
    expect(out.fed).toEqual([bypass]);
    expect(
      out.skips.map((e) => [e.by?.id, e.who, e.on, e.before, e.after]),
    ).toEqual([
      [
        OWNER,
        null,
        { kind: "repository", id: 1001 },
        { ref: "refs/heads/main", oid: A },
        {
          ref: "refs/heads/main",
          oid: C,
          skipped: ["required_status_checks"],
          pull: 1,
          pattern: "refs/heads/main",
          blockers: bypass.skipped,
          checks: bypass.checks,
        },
      ],
    ]);
    const plain = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const done = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return {
        done,
        skips: skips(w.access),
        events: mergedEvents(w.access, n),
      };
    });
    expect(plain.done).toMatchObject({ ok: true, bypass: null });
    expect(plain.skips).toEqual([]);
    expect(plain.events).toEqual([{ event: "merged", commitOid: C }]);
  });

  it("says where production is, once something has gone out there (#1138)", async () => {
    const answers = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const { sql, entity } = w.access.context;
      DeploymentsSql.ensureEnvironment(sql, entity.repoId, "shop", T0);
      DeploymentsSql.insertDeployment(sql, {
        repoId: entity.repoId,
        sha: A,
        ref: "main",
        task: "deploy",
        payload: {},
        environment: "shop",
        description: "",
        creatorId: OWNER,
        creatorOwnerId: null,
        transient: false,
        production: true,
        createdAt: T0,
      });
      return MergePath.merge(w.access, asOwner, openPull(w.access), {
        method: "merge",
      });
    });
    expect(answers).toMatchObject({ ok: true, production: "shop" });
  });

  it("names the rule a merge skipped, not one over the same branch that it met", async () => {
    const rule = {
      ...Protection.MIGRATED,
      conversationResolution: false,
      checks: null,
      reviews: null,
    };
    const two = {
      ...rule,
      enforceAdmins: false,
      reviews: {
        count: 2,
        dismissStale: false,
        lastPush: false,
        codeOwners: false,
      },
    };
    const linear = { ...rule, enforceAdmins: false, linearHistory: true };
    const landed = (rules: Record<string, Protection.Rule>) =>
      withCollab(async (base) => {
        const w = world(base, () => merged());
        const n = openPull(w.access);
        const { sql } = w.access.context;
        for (const [pattern, r] of Object.entries(rules))
          Rules.put(sql, pattern, r, OWNER, T0);
        const done = await MergePath.merge(
          w.access,
          {
            ...asOwner,
            past: Object.keys(rules).map((p) => "refs/heads/" + p),
          },
          n,
          { method: "merge" },
        );
        return done.ok ? done.bypass : done;
      });
    // main's own rule holds administrators and asks for nothing else, so the merge met it.
    const met = { ...rule, enforceAdmins: true };
    expect(await landed({ main: met, "**": two })).toMatchObject({
      pattern: "refs/heads/**",
      skipped: [{ reason: "approval required", patterns: ["refs/heads/**"] }],
    });
    // Each part names its own.
    expect(await landed({ main: linear, "**": two })).toMatchObject({
      pattern: "refs/heads/main",
      skipped: [
        { reason: "approval required", patterns: ["refs/heads/**"] },
        { reason: "no merge commits", patterns: ["refs/heads/main"] },
      ],
    });
  });

  it("a base moved during the engine's merge is a 409: nothing moves, the pack is garbage, the reservation released", async () => {
    const out = await withCollab(async (base) => {
      let w: World | undefined;
      w = world(base, () => {
        // Someone pushes main while the engine works.
        w?.access.context.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
          "e".repeat(40),
        );
        return merged();
      });
      const n = openPull(w.access);
      const r = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return {
        r,
        tip: tipOf(w.access),
        merged: PullsSql.selectRow(w.access.context.sql, n)?.mergedAt,
        packs: packKeys(w.access),
        garbage: garbage(w.access),
        settles: settles(w.access),
      };
    });
    expect(out.r).toMatchObject({ ok: false, status: 409 });
    expect(out.tip).toBe("e".repeat(40));
    expect(out.merged).toBeNull();
    expect(out.packs).toEqual([]);
    expect(out.garbage).toEqual(["base moved"]);
    expect(out.settles).toEqual([0]);
  });

  it("a pull given another base during the engine's merge is a 409, and neither branch moves", async () => {
    const out = await withCollab(async (base) => {
      let w: World | undefined;
      w = world(base, () => {
        // dev is at main's tip, so only the pull's base tells them apart.
        w?.access.context.sql.exec(
          "INSERT INTO refs (name, oid) VALUES ('refs/heads/dev', ?)",
          A,
        );
        w?.access.context.sql.exec("UPDATE pulls SET base_ref = 'dev'");
        return merged();
      });
      const n = openPull(w.access);
      const r = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return { r, tip: tipOf(w.access), garbage: garbage(w.access) };
    });
    expect(out.r).toMatchObject({ ok: false, status: 409 });
    expect(out.tip).toBe(A);
    expect(out.garbage).toEqual(["base changed"]);
  });

  it("keeps the first MAX_CONFLICT_PATHS conflicting paths of a check, and counts them all", async () => {
    const many = Array.from(
      { length: MAX_CONFLICT_PATHS + 50 },
      (_, i) => "src/f" + String(i).padStart(4, "0") + ".ts",
    );
    const out = await withCollab(async (base) => {
      const w = world(
        base,
        () => ({ ok: false, status: 503, message: "no merge here" }),
        {
          merge: {
            state: "conflict",
            conflicts: many,
            conflictsTotal: many.length,
          },
          squash: {
            state: "conflict",
            conflicts: many.slice(0, 3),
            conflictsTotal: 3,
          },
          rebase: { state: "clean", conflicts: [], conflictsTotal: 0 },
        },
      );
      const n = openPull(w.access);
      await computeNow(w.access, n);
      return MergeSql.selectCheck(w.access.context.sql, n);
    });
    expect(out?.methods.merge.conflicts).toEqual(
      many.slice(0, MAX_CONFLICT_PATHS),
    );
    expect(out?.methods.merge.conflictCount).toBe(MAX_CONFLICT_PATHS + 50);
    expect(out?.methods.squash).toMatchObject({ conflictCount: 3 });
    expect(out?.methods.rebase).toMatchObject({ conflictCount: 0 });
  });

  it("a conflict is a 405 with its paths, and ends the receive", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => ({
        ok: true,
        value: {
          method: "merge",
          oid: "",
          conflicts: ["README.md"],
          conflictsTotal: 1,
          rewritten: [],
        },
      }));
      const n = openPull(w.access);
      const r = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return { r, garbage: garbage(w.access), tip: tipOf(w.access) };
    });
    expect(out.r).toMatchObject({
      ok: false,
      status: 405,
      conflicts: ["README.md"],
    });
    expect(out.garbage).toEqual(["merge refused"]);
    expect(out.tip).toBe(A);
  });

  it("a path-limited merger is refused a change outside its grant, from the dry run's paths", async () => {
    const scopes: PathScope[] = [
      { source: "helper's grant", paths: ["docs/"] },
    ];
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged(), {
        ...CLEAN,
        paths: { paths: ["docs/a.md", "src/x.ts"], truncated: false },
      });
      const n = openPull(w.access);
      return MergePath.merge(
        w.access,
        {
          acting: acting(AGENT, "write", OWNER),
          past: [],
          paths: pathGate(scopes),
        },
        n,
        { method: "merge" },
      );
    });
    expect(out).toMatchObject({ ok: false, status: 403, type: "paths" });
    if (!out.ok) expect(out.message).toMatch(/src\/x\.ts/);
  });

  it("refuses a path-limited caller the queue for a change outside its grant, and asks nothing of a full writer", async () => {
    const gate = (scopes: PathScope[]) => pathGate(scopes);
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged(), {
        ...CLEAN,
        paths: { paths: ["docs/a.md", "src/x.ts"], truncated: false },
      });
      const n = openPull(w.access);
      return {
        docs: await MergePath.queuePathsRefusal(
          w.access,
          gate([{ source: "helper's grant", paths: ["docs/"] }]),
          n,
        ),
        both: await MergePath.queuePathsRefusal(
          w.access,
          gate([{ source: "helper's grant", paths: ["docs/", "src/"] }]),
          n,
        ),
        full: await MergePath.queuePathsRefusal(w.access, gate([]), n),
      };
    });
    expect(out.docs).toMatchObject({ ok: false, status: 403, type: "paths" });
    expect(out.docs?.message).toMatch(/src\/x\.ts/);
    expect(out.both).toBeNull();
    expect(out.full).toBeNull();
  });

  it("refuses a base with no branch, before the engine (the gate's blocker)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access, null);
      const r = await MergePath.merge(w.access, asOwner, n, {
        method: "merge",
      });
      return { r, calls: w.calls.length, tenant: w.tenant };
    });
    expect(out.r).toMatchObject({ ok: false, status: 405 });
    expect(out.calls).toBe(0);
    expect(out.tenant).toEqual([]);
  });

  it("merge/auto doesn't queue a path-limited enabler's change outside its grant: auto-merge turns off with why", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged(), {
        ...CLEAN,
        paths: { paths: ["docs/a.md", "src/x.ts"], truncated: false },
      });
      const limited: Reach.RoleAnswer = {
        role: "write",
        inside: true,
        epoch: 1,
        refs: [],
        paths: [{ accountId: OTHER, login: "helper", patterns: ["docs/"] }],
        countsAs: null,
        named: false,
        blocked: false,
        cappedBy: null,
        version: null,
        ended: false,
        stopped: null,
        teams: [],
        shutOut: false,
        org: false,
      };
      const { context } = w.access;
      const access: Repo.ContextAccess = {
        ...w.access,
        context: {
          ...context,
          ports: {
            ...context.ports,
            tenant: { ...context.ports.tenant, role: async () => limited },
          },
        },
      };
      Rules.put(
        context.sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          mergeQueue: {
            timeout: 60,
            grouping: "ALLGREEN",
            maxBuild: 5,
            maxMerge: 5,
            minMerge: 1,
            minWait: 0,
            method: "SQUASH",
          },
        },
        OWNER,
        T0,
      );
      const n = openPull(access);
      MergeSql.putAutoMerge(
        context.sql,
        n,
        {
          method: "squash",
          commitTitle: null,
          commitMessage: null,
          enabledBy: { accountId: OTHER, ownerId: null },
        },
        actOf(OTHER),
        T0,
      );
      await MergeActor.receive(
        { context: access.context },
        { type: "merge/auto", number: n },
      );
      return {
        entry: MergeQueueSql.selectEntry(context.sql, n),
        auto: MergeSql.selectAutoMerge(context.sql, n),
        dry: w.calls.map((c) => c.action),
      };
    });
    expect(out.entry).toBeUndefined();
    expect(out.auto).toBeNull();
    expect(out.dry).toEqual(["mergeability"]);
  });

  it("marks the hidden packs for a queue's group only when it carried objects in or a side stopped being a root", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const { sql } = w.access.context;
      openPull(w.access);
      writePacksByHand(
        sql,
        "INSERT INTO packs (key, objects, bytes, duplicates, agent, at, hidden) VALUES ('r1001/hidden.pack', 1, 1, 0, 'x', 0, 1)",
      );
      const marked = () => {
        const stray =
          PacksSql.select(sql).find((p) => p.key === "r1001/hidden.pack")
            ?.stray ?? [];
        writePacksByHand(
          sql,
          "UPDATE packs SET stray = NULL WHERE key = 'r1001/hidden.pack'",
        );
        return stray;
      };
      const group = (n: number, from?: readonly string[]) => {
        MergePath.queueWriteRefs(
          w.access,
          [
            {
              ref: `refs/heads/gh-readonly-queue/main/pr-${String(n)}`,
              old: null,
              new: String(n).repeat(40),
            },
          ],
          actOf(OWNER),
          from,
        );
        return marked();
      };
      return {
        // Made from main's tip and the pull's head here: both roots a clone reaches.
        visible: group(5, [A, B]),
        // A side no ref is at any more (the group before it dropped meanwhile).
        gone: group(6, [A, "9".repeat(40)]),
        // A fork's head carried in: no `from`.
        carried: group(7),
      };
    });
    expect(out.visible).toEqual([]);
    expect(out.gone).toEqual([PacksSql.MOVED_TIP]);
    expect(out.carried).toEqual([PacksSql.MOVED_TIP]);
  });

  it("a queue's group ref names its enqueuer in the ref log, as its landing does (githost#18)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const { ports } = w.access.context;
      const access = {
        ...w.access,
        context: {
          ...w.access.context,
          ports: {
            ...ports,
            directory: {
              ...ports.directory,
              logins: (ids: readonly number[]) =>
                Promise.resolve(new Map(ids.map((id) => [id, "queuer"]))),
            },
          },
        },
      };
      const enqueuer = { accountId: OWNER, ownerId: null };
      const group = await MergePath.queueGroup(access, {
        number: n,
        base: "main",
        onto: A,
        head: B,
        method: "merge",
        message: "group",
        enqueuer,
        by: actBy(enqueuer),
      });
      if (!group.ok) throw new Error("no group");
      const ref = "refs/heads/gh-readonly-queue/main/pr-" + String(n) + "-x";
      w.access.context.storage.transactionSync(() => {
        MergePath.queueWriteRefs(
          access,
          [{ ref, old: null, new: group.oid }],
          actBy(enqueuer, { login: group.login }),
        );
      });
      return {
        login: group.login,
        logged: w.access.context.sql
          .exec(
            "SELECT a.login, l.reason FROM ref_log l JOIN acts a ON a.id = l.act WHERE l.ref = ?",
            ref,
          )
          .toArray(),
      };
    });
    expect(out.login).toBe("queuer");
    expect(out.logged).toEqual([{ login: "queuer", reason: "queue" }]);
  });

  it("a queue's landing records the base's push, as a merge does", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const ask = {
        number: n,
        base: "main",
        head: B,
        groupBase: A,
        groupHead: C,
        method: "merge" as const,
        enqueuer: { accountId: OWNER, ownerId: null },
        enqueuedAt: T0,
        by: actOf(OWNER),
      };
      // The enqueuer by name, as an ordinary merge names its merger.
      const { ports } = w.access.context;
      const access = {
        ...w.access,
        context: {
          ...w.access.context,
          ports: {
            ...ports,
            directory: {
              ...ports.directory,
              logins: (ids: readonly number[]) =>
                Promise.resolve(new Map(ids.map((id) => [id, "queuer"]))),
            },
          },
        },
      };
      const verdict = await MergePath.queuePrepareLand(access, ask);
      return {
        verdict: verdict.ok,
        landed: MergePath.queueApplyLand(access, ask),
        tip: tipOf(w.access),
        pushed: pushedEvents(w.access),
        logged: w.access.context.sql
          .exec(
            "SELECT l.agent_id, a.login, l.reason FROM ref_log l JOIN acts a ON a.id = l.act",
          )
          .toArray(),
      };
    });
    expect(out).toMatchObject({ verdict: true, landed: "ok", tip: C });
    expect(out.pushed).toMatchObject([
      { ref: "refs/heads/main", old: A, new: C, reason: "queue" },
    ]);
    expect(out.logged).toContainEqual({
      agent_id: OWNER,
      login: "queuer",
      reason: "queue",
    });
  });

  it("a queue's landing arms its closing range as the act that enqueued it, its credential too (githost#58)", async () => {
    const land = (paths: Acts.Credential["paths"]) =>
      withCollab(async (base) => {
        const w = world(base, () => merged(), {
          ...CLEAN,
          paths: { paths: ["team/a.md"], truncated: false },
        });
        const n = openPull(w.access);
        const by = actOf(OWNER);
        const ask = {
          number: n,
          base: "main",
          head: B,
          groupBase: A,
          groupHead: C,
          method: "merge" as const,
          enqueuer: { accountId: OWNER, ownerId: null },
          enqueuedAt: T0,
          by: { ...by, credential: { ...by.credential, paths } },
        };
        const verdict = await MergePath.queuePrepareLand(w.access, ask);
        const landed = MergePath.queueApplyLand(w.access, ask);
        const { sql } = w.access.context;
        return {
          verdict: verdict.ok,
          landed,
          ranges: sql
            .exec<{ act: number }>(
              "SELECT payload ->> '$.act' AS act FROM actor_queue WHERE type = 'issues/closes'",
            )
            .toArray()
            .map((r) => {
              const by = ActsSql.select(sql, r.act);
              return [by.accountId, by.credential.paths];
            }),
        };
      });
    const team = [{ source: "this token", paths: ["team/"] }];
    expect(await land(team)).toEqual({
      verdict: true,
      landed: "ok",
      ranges: [[OWNER, team]],
    });
    // One that narrows nothing.
    expect((await land([])).ranges).toEqual([[OWNER, []]]);
  });

  it("a queue's landing registers the hooks its pull brought, as its enqueuer landed them, and building the group doesn't", async () => {
    const credential = {
      kind: "token",
      id: "t-1",
      limited: true,
      // All it needs, so no path is held from it and the engine isn't asked what changed.
      scopes: {
        administration: "write",
        contents: "write",
        pull_requests: "write",
        workflows: "write",
      },
      refs: [],
      paths: [],
    } as const;
    const mods = [
      {
        name: "triage.ts",
        oid: D,
        source: "export function register() {}",
      },
    ];
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged(), CLEAN, {
        ref: "refs/heads/main",
        tree: "e".repeat(40),
        outside: true,
        mods,
      });
      const { context } = w.access;
      const access: Repo.ContextAccess = {
        ...w.access,
        context: {
          ...context,
          ports: {
            ...context.ports,
            hooks: {
              fetch: async () => ({
                ok: true,
                status: 200,
                json: async () => [
                  {
                    ran: true,
                    ms: 1,
                    result: {
                      hooks: [
                        {
                          name: "landed",
                          event: "push",
                          ref: null,
                          paths: null,
                          content: false,
                          partial: false,
                          catches: false,
                          work: false,
                          from: null,
                        },
                      ],
                    },
                  },
                ],
              }),
            },
          },
        },
      };
      const n = openPull(access);
      const registered = () =>
        PushHooksSql.selectMod(context.sql, "triage.ts")?.bundle ?? null;
      const ask = {
        number: n,
        base: "main",
        head: B,
        groupBase: A,
        groupHead: C,
        method: "merge" as const,
        enqueuer: { accountId: OWNER, ownerId: null },
        enqueuedAt: T0,
        by: actOf(OWNER, null, { credential }),
      };
      const verdict = await MergePath.queuePrepareLand(access, ask);
      const before = registered();
      const landed = MergePath.queueApplyLand(access, ask);
      return {
        verdict: verdict.ok,
        before,
        landed,
        after: registered(),
        landing: PushHooksSql.selectLanding(context.sql, "triage.ts"),
        queued: queued(access)
          .map((m) => m.type)
          .filter((t) => t.startsWith("pushhooks/")),
      };
    });
    expect(out).toMatchObject({
      verdict: true,
      queued: ["pushhooks/event"],
      before: null,
      landed: "ok",
      after: D,
      landing: {
        act: { accountId: OWNER, credential },
        old: A,
        new: C,
      },
    });
  });

  it("a merge by auto-merge or the queue is told to the agent that opened it as of when somebody asked for it, a later press of Merge as of then (githost#1038)", async () => {
    const BOT = AGENT_IDS + 7;
    const told = (
      how: (w: ReturnType<typeof world>, n: number) => Promise<unknown>,
    ) =>
      withCollab(async (base) => {
        const w = world(base, () => merged());
        const n = openPull(w.access, A, 1001, acting(BOT, "write", OWNER));
        await how(w, n);
        expect(PullsSql.selectRow(w.access.context.sql, n)?.mergedAt).not.toBe(
          null,
        );
        return toldOf(w.access);
      });
    const enabled = (w: ReturnType<typeof world>, n: number, by = OWNER) =>
      MergeOps.enableAutoMerge(
        w.access,
        acting(by, "admin"),
        n,
        { method: "merge" },
        T0 + 7,
      );
    const auto = await told(async (w, n) => {
      enabled(w, n);
      const { context } = w.access;
      await MergeActor.receive(
        { context },
        { type: "merge/compute", number: n },
      );
      await MergeActor.receive({ context }, { type: "merge/auto", number: n });
    });
    const queue = (by: number | null) =>
      told(async (w, n) => {
        if (by !== null) enabled(w, n, by);
        const ask = {
          number: n,
          base: "main",
          head: B,
          groupBase: A,
          groupHead: C,
          method: "merge" as const,
          enqueuer: { accountId: OWNER, ownerId: null },
          by: actOf(OWNER),
          enqueuedAt: T0 + 9,
        };
        await MergePath.queuePrepareLand(w.access, ask);
        expect(MergePath.queueApplyLand(w.access, ask)).toBe("ok");
      });
    const before = Date.now();
    const pressed = await told(async (w, n) => {
      enabled(w, n);
      await MergePath.merge(w.access, asOwner, n, { method: "merge" });
    });
    const merge = {
      type: "pulls/told",
      what: "merged",
      agentId: BOT,
      by: OWNER,
    };
    expect(auto).toMatchObject([{ ...merge, at: T0 + 7 }]);
    expect(await queue(null)).toMatchObject([{ ...merge, at: T0 + 9 }]);
    // Auto-merge that they turned on themselves entered it; somebody else's says nothing of when they did.
    expect(await queue(OWNER)).toMatchObject([{ ...merge, at: T0 + 7 }]);
    expect(await queue(AGENT)).toMatchObject([{ ...merge, at: T0 + 9 }]);
    expect(pressed).toMatchObject([merge]);
    expect(pressed[0]?.at).toBeGreaterThanOrEqual(before);
  });

  it("merge/auto merges as the enabler once the gate passes", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      MergeOps.enableAutoMerge(
        w.access,
        acting(OWNER, "admin"),
        n,
        { method: "merge" },
        T0,
      );
      // The compute merge/auto waits for, then the attempt it queues.
      await MergeActor.receive(
        { context: w.access.context },
        { type: "merge/compute", number: n },
      );
      expect(queued(w.access).map((m) => m.type)).toContain("merge/auto");
      await MergeActor.receive(
        { context: w.access.context },
        { type: "merge/auto", number: n },
      );
      return {
        tip: tipOf(w.access),
        by: PullsSql.selectRow(w.access.context.sql, n)?.mergedAt,
      };
    });
    expect(out.tip).toBe(C);
    expect(out.by).not.toBeNull();
  });

  it("merge/auto waits for the base's rule, though whoever turned it on may go past it (githost#1143)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const { context } = w.access;
      const n = openPull(w.access);
      // One review it hasn't had, which an administrator pressing Merge may go past.
      Rules.put(
        context.sql,
        "main",
        { ...Protection.MIGRATED, enforceAdmins: false },
        OWNER,
        T0,
      );
      MergeOps.enableAutoMerge(
        w.access,
        acting(OWNER, "admin"),
        n,
        { method: "merge" },
        T0,
      );
      for (const type of ["merge/compute", "merge/auto"] as const)
        await MergeActor.receive({ context }, { type, number: n });
      return {
        tip: tipOf(w.access),
        merged: PullsSql.selectRow(context.sql, n)?.mergedAt,
        on: MergeSql.selectAutoMerge(context.sql, n) !== null,
      };
    });
    expect(out).toEqual({ tip: A, merged: null, on: true });
  });

  it("merge/auto turns itself off, with why, once the base's rule refuses its method", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const { sql } = w.access.context;
      MergeOps.enableAutoMerge(
        w.access,
        acting(OWNER, "admin"),
        n,
        { method: "merge" },
        T0,
      );
      Rules.put(
        sql,
        "main",
        { ...Protection.MIGRATED, reviews: null, linearHistory: true },
        OWNER,
        T0,
      );
      await MergeActor.receive(
        { context: w.access.context },
        { type: "merge/auto", number: n },
      );
      return {
        auto: MergeSql.selectAutoMerge(sql, n),
        marked: sql
          .exec("SELECT 1 FROM merge_attempt WHERE number = ?", n)
          .toArray().length,
        said: sql
          .exec<{ data: string }>(
            "SELECT data FROM issue_events WHERE data LIKE '%auto_merge_refused%'",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.data)),
      };
    });
    expect(out.auto).toBeNull();
    expect(out.marked).toBe(0);
    expect(out.said).toEqual([
      {
        event: "auto_merge_refused",
        reason:
          "protected: merge commits are not allowed on main (required_linear_history): squash or rebase instead",
      },
    ]);
  });

  it("merge/auto merges nothing once auto-merge is turned off, though the engine is already merging", async () => {
    const out = await withCollab(async (base) => {
      let off = (): void => {};
      const w = world(base, () => {
        off();
        return merged();
      });
      const n = openPull(w.access);
      const by = acting(OWNER, "admin");
      MergeOps.enableAutoMerge(w.access, by, n, { method: "merge" }, T0);
      const context = w.access.context;
      await MergeActor.receive(
        { context },
        { type: "merge/compute", number: n },
      );
      off = () => {
        MergeOps.disableAutoMerge(w.access, by, n, null, T0 + 1);
      };
      await MergeActor.receive({ context }, { type: "merge/auto", number: n });
      return {
        merged: PullsSql.selectRow(context.sql, n)?.mergedAt,
        tip: tipOf(w.access),
        engine: w.calls.map((c) => c.action),
      };
    });
    expect(out.engine).toContain("merge");
    expect([out.merged, out.tip]).toEqual([null, A]);
  });

  it("auto-merge goes again after a failure, and a later cause isn't kept from trying (githost#858)", async () => {
    const out = await withCollab(async (base) => {
      let down = true;
      const w = world(base, () => {
        if (down) throw new Error("the engine isn't answering");
        return merged();
      });
      const n = openPull(w.access);
      MergeOps.enableAutoMerge(
        w.access,
        acting(OWNER, "admin"),
        n,
        { method: "merge" },
        T0,
      );
      const { sql } = w.access.context;
      const receive = async (message: MergeActor.Message) =>
        await MergeActor.receive({ context: w.access.context }, message);
      await receive({ type: "merge/compute", number: n });
      const marked = (): number =>
        sql.exec("SELECT 1 FROM merge_attempt WHERE number = ?", n).toArray()
          .length;
      const before = marked();
      await receive({ type: "merge/auto", number: n });
      const after = marked();
      const waiting = sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'merge/auto' AND scheduled > ?",
          Date.now(),
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.payload));
      down = false;
      await receive({ type: "merge/auto", number: n, tries: 1 });
      return { before, after, waiting, tip: tipOf(w.access) };
    });
    expect([out.before, out.after]).toEqual([1, 0]);
    expect(out.waiting).toMatchObject([{ number: 1, tries: 1 }]);
    expect(out.tip).toBe(C);
  });

  it("clears auto-merge's mark though its reviewers' access can't be read (githost#858)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      MergeOps.enableAutoMerge(
        w.access,
        acting(OWNER, "admin"),
        n,
        { method: "merge" },
        T0,
      );
      await MergeActor.receive(
        { context: w.access.context },
        { type: "merge/compute", number: n },
      );
      const { sql } = w.access.context;
      // The reviewers are the first thing it asks another object for.
      const context: Repo.Context = {
        ...w.access.context,
        get ports(): never {
          throw new Error("the Tenant isn't answering");
        },
      };
      await MergeActor.receive({ context }, { type: "merge/auto", number: n });
      return sql.exec("SELECT 1 FROM merge_attempt").toArray().length;
    });
    expect(out).toBe(0);
  });

  it("turns auto-merge off for an enabler whose access went, and waits out a refusal that passes", () => {
    const lost = (init: ConstructorParameters<typeof HttpError>[0]) =>
      MergeActor.enablerLost(new HttpError(init));
    expect([
      lost({ status: 401, type: "grant-expired", message: "expired" }),
      lost({ status: 404, message: "Not Found" }),
      lost({ status: 403, type: "forbidden", message: "needs pulls:merge" }),
      // A locked base (an admin unlocks it), a rate refusal.
      lost({
        status: 403,
        type: "forbidden",
        message: BRANCH_LOCKED + " (a maintainer unlocks it)",
      }),
      lost({ status: 429, message: "slow down" }),
    ]).toEqual([
      "their grant ended: expired",
      "the enabler may no longer merge here",
      "the enabler may no longer merge: needs pulls:merge",
      null,
      null,
    ]);
  });

  it("merge/auto merges as an agent by what it may do now, and turns off once that isn't merging", async () => {
    const attempt = (role: "write" | "read") =>
      withCollab(async (base) => {
        const w = world(base, () => merged());
        const { context } = w.access;
        const access: Repo.ContextAccess = {
          ...w.access,
          context: {
            ...context,
            ports: {
              ...context.ports,
              tenant: {
                ...context.ports.tenant,
                role: async () => ({
                  role,
                  inside: true,
                  epoch: 1,
                  refs: [],
                  paths: [],
                  countsAs: null,
                  named: false,
                  blocked: false,
                  cappedBy: null,
                  // Its grant has changed since, whatever it says now.
                  version: 4,
                  ended: false,
                  stopped: null,
                  teams: [],
                  shutOut: false,
                  org: false,
                }),
              },
            },
          },
        };
        const n = openPull(access);
        // Turned on by the agent's own request: its seal at version 3.
        MergeOps.enableAutoMerge(
          {
            ...access,
            iss: "auth",
            claims: {
              kind: "agent",
              id: AGENT,
              login: "octo/helper",
              owner: OWNER,
              chain: [OWNER],
              token: null,
              credential: { kind: "token", id: "t-agent", expiresAt: null },
              grantVersion: 3,
              session: null,
            },
          },
          acting(AGENT, "write", OWNER),
          n,
          { method: "merge" },
          T0,
        );
        // What it lands later by itself doesn't say its agent was at work here (githost#907).
        context.sql.exec("DELETE FROM agent_acted").toArray();
        for (const type of ["merge/compute", "merge/auto"] as const)
          await MergeActor.receive(
            { context: access.context },
            { type, number: n },
          );
        return {
          tip: tipOf(access),
          atWork: context.sql.exec("SELECT * FROM agent_acted").toArray(),
          auto: MergeSql.selectAutoMerge(context.sql, n),
          off: EventsSql.selectAfter(context.sql, 0, 1000)
            .map((e) => e.type)
            .filter((t) => t.startsWith("merge.auto_merge_")),
        };
      });
    expect(await attempt("write")).toMatchObject({ tip: C, atWork: [] });
    // Narrowed since: nothing lands, and auto-merge is off, disabled as GitHub says it when
    // whoever turned it on loses write, not refused.
    expect(await attempt("read")).toEqual({
      tip: A,
      atWork: [],
      auto: null,
      off: ["merge.auto_merge_enabled", "merge.auto_merge_disabled"],
    });
  });

  it("an agent's queue landing and auto-merge are judged with the chain it armed them with", async () => {
    // As the Tenant answers: an organization's agent holds a role only through the person in its
    // chain, so one judged with no chain holds nothing (reach-ops role(), unrooted).
    const run = (armedChain: readonly number[]) =>
      withCollab(async (base) => {
        const w = world(base, () => merged());
        const { context } = w.access;
        const asked: (readonly number[])[] = [];
        const access: Repo.ContextAccess = {
          ...w.access,
          context: {
            ...context,
            ports: {
              ...context.ports,
              tenant: {
                ...context.ports.tenant,
                role: async (
                  _tenant: number,
                  q: { chain: readonly number[] },
                ) => {
                  asked.push(q.chain);
                  const rooted = q.chain.includes(OWNER);
                  return {
                    role: rooted ? "write" : null,
                    inside: rooted,
                    epoch: 1,
                    refs: [],
                    paths: [],
                    countsAs: null,
                    named: false,
                    blocked: false,
                    cappedBy: null,
                    version: 3,
                    ended: false,
                    stopped: null,
                    teams: [],
                    shutOut: false,
                    org: false,
                  };
                },
              },
            },
          },
        };
        const n = openPull(access);
        const ask = {
          number: n,
          base: "main",
          head: B,
          groupBase: A,
          groupHead: C,
          method: "merge" as const,
          enqueuer: { accountId: AGENT, ownerId: OWNER },
          enqueuedAt: T0,
          by: actOf(AGENT, OWNER, { chain: armedChain }),
        };
        const verdict = await MergePath.queuePrepareLand(access, ask);
        return { verdict, asked };
      });
    const rooted = await run([OWNER]);
    expect(rooted.verdict.ok).toBe(true);
    expect(rooted.asked).toContainEqual([OWNER]);
    // What every landing was judged with before: no chain, and so no role.
    const bare = await run([]);
    expect(bare.verdict).toMatchObject({ ok: false, refused: "merge" });
  });

  it("auto-merge keeps the act that turned it on", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base, () => merged());
      const n = openPull(w.access);
      const by = acting(AGENT, "write", OWNER);
      MergeOps.enableAutoMerge(w.access, by, n, { method: "merge" }, T0);
      const { sql } = w.access.context;
      const act = sql
        .exec<{ act: number }>("SELECT act FROM auto_merge WHERE number = ?", n)
        .one().act;
      return ActsSql.select(sql, act);
    });
    expect(out).toMatchObject({
      accountId: AGENT,
      ownerId: OWNER,
      chain: [OWNER],
      role: "write",
    });
  });
});

export type { Merge };
