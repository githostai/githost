// "Allow edits by maintainers" (#800): someone with no write in a fork pushes to a pull request's branch
// there, on a yes from its author and one from the parent (can.ts throughPull), and to nothing else.
// The fork is repository 1001, OWNER's, public; its parent is 2002, faked at the forks port. Then the
// parent's side of the question (ForksOps.maintained), and who may turn the setting on and off.
import type { Principal } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import type * as Forks from "../src/forks/forks.ts";
import * as ForksOps from "../src/forks/forks-ops.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { Action } from "../src/repo/actions.ts";
import { can, type Answer, type Params } from "../src/repo/can.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { actOf } from "./fixtures/acts.ts";
import {
  acting,
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";
import { unusedForks } from "./fixtures/forks-port.ts";

const FORK = 1001;
const PARENT = 2002;
const TIP = "b".repeat(40);
const NEXT = "c".repeat(40);
const BRANCH = "refs/heads/fix-typo";

const person = (
  id: number,
  token: Principal["token"] = null,
  kind: "user" | "agent" = "user",
): Principal => ({
  kind,
  id,
  login: "u" + String(id),
  owner: kind === "agent" ? PERSON : null,
  chain: kind === "agent" ? [PERSON] : [],
  token,
  grantVersion: kind === "agent" ? 1 : null,
  credential: { kind: "signed-in" },
  session: null,
});

const NO_ROLE: Reach.RoleAnswer = {
  role: null,
  inside: false,
  named: false,
  blocked: false,
  epoch: 1,
  refs: [],
  paths: [],
  countsAs: null,
  cappedBy: null,
  version: null,
  ended: false,
  stopped: null,
  teams: [],
  shutOut: false,
  org: false,
};

interface Given {
  readonly claims?: Principal;
  readonly entity?: Partial<Repo.Val>;
  /** What the fork's Tenant answers of the caller, and of the author when that isn't the fork's owner. */
  readonly caller?: Partial<Reach.RoleAnswer>;
  readonly author?: Partial<Reach.RoleAnswer>;
  /** What the parent answers; the owner's yes on pull 12 unless said. */
  readonly parent?: Forks.Maintained | "gone";
}

const YES: Forks.Maintained = { pull: { number: 12, act: actOf(OWNER, null) } };

/** What can() says in the fork, and what the parent was asked. */
const ask = (
  g: Given,
  params: Params = { ref: BRANCH, maintainers: true },
  action: Action = "contents:write",
) =>
  withCollab(async ({ context }) => {
    const { sql } = context;
    const asked: Forks.MaintainedAsk[] = [];
    const claims = g.claims ?? person(PERSON);
    for (const name of [BRANCH, "refs/heads/other", "refs/heads/main"])
      RefsOps.apply(
        { context, claims: undefined, iss: undefined },
        [{ name, old: "0".repeat(40), new: TIP }],
        { act: actOf(OWNER, null), reason: "push", session: null },
        T0,
        true,
      );
    // Pull requests elsewhere come from both, and `main` too.
    for (const ref of ["fix-typo", "main"])
      ForksSql.trackOutgoing(sql, ref, PARENT);
    const access: Repo.ContextAccess = {
      iss: "auth",
      claims,
      context: {
        ...context,
        entity: {
          ...context.entity,
          visibility: "public",
          parentId: PARENT,
          ...g.entity,
        },
        ports: {
          ...context.ports,
          tenant: {
            ...context.ports.tenant,
            role: async (_tenant, q) => ({
              ...NO_ROLE,
              ...(q.accountId === claims.id
                ? {
                    version: claims.kind === "agent" ? 1 : null,
                    ...g.caller,
                  }
                : g.author),
            }),
          },
          forks: {
            ...unusedForks,
            maintained: async (_parent, q) => {
              asked.push(q);
              return g.parent ?? YES;
            },
          },
        },
      },
    };
    const said = await can(access, action, params).catch((e: unknown) => {
      if (e instanceof HttpError) return e;
      throw e;
    });
    return { said, asked };
  });

const allowed = (said: Answer | HttpError): Answer => {
  if (said instanceof HttpError) throw said;
  return said;
};
const refusal = (said: Answer | HttpError): number => {
  if (!(said instanceof HttpError)) throw new Error("let through");
  return said.status;
};

describe("a push to a fork through a pull request", () => {
  it("is let through on both yeses, as someone with no role there, and says which pull request", async () => {
    const { said, asked } = await ask({});
    const answer = allowed(said);
    expect(answer).toMatchObject({
      role: "read",
      inside: false,
      pushes: false,
      through: { repoId: PARENT, number: 12 },
      act: {
        accountId: PERSON,
        role: "read",
        credential: { through: { repoId: PARENT, number: 12 } },
      },
    });
    expect(asked).toMatchObject([
      { fork: FORK, branch: "fix-typo", caller: { id: PERSON } },
    ]);
    expect(
      allowed(
        (await ask({}, { ref: BRANCH, force: true, maintainers: true })).said,
      ).through,
    ).not.toBeNull();
  });

  it("reaches that one branch and nothing else, and the parent isn't asked", async () => {
    const yes = { maintainers: true };
    for (const params of [
      { ...yes, ref: "refs/heads/other" },
      { ...yes, ref: "refs/heads/new", create: true },
      { ...yes, ref: "refs/heads/new" },
      { ...yes, ref: BRANCH, delete: true },
      { ...yes, ref: "refs/heads/main" },
      { ...yes, ref: "refs/for/fix-typo" },
      { ...yes, ref: "refs/tags/v1", create: true },
      // A release, an object, an import: contents:write that names no branch.
      yes,
      {},
      // And a route that never asked for it.
      { ref: BRANCH },
    ]) {
      const { said, asked } = await ask({}, params);
      expect(refusal(said), JSON.stringify(params)).toBe(403);
      expect(asked).toEqual([]);
    }
    for (const action of ["settings:write", "issues:triage"] as const)
      expect(refusal((await ask({}, { maintainers: true }, action)).said)).toBe(
        403,
      );
    // git's first question, before it names a branch, is only told to go on.
    expect(
      allowed((await ask({}, { namesRefs: true, maintainers: true })).said),
    ).toMatchObject({ through: "ask", role: "read" });
  });

  it("ends when either yes does: the pull request's, the maintainer's, or its author's own access", async () => {
    for (const parent of [{ pull: null }, "gone"] as const)
      expect(refusal((await ask({ parent })).said)).toBe(403);
    // Someone else opened it, who may write here, then may not.
    const theirs = { pull: { number: 12, act: actOf(OTHER, null) } };
    expect(
      allowed(
        (await ask({ parent: theirs, author: { role: "write", inside: true } }))
          .said,
      ).through,
    ).toEqual({ repoId: PARENT, number: 12 });
    expect(refusal((await ask({ parent: theirs })).said)).toBe(403);
    // Or may write only some of its folders, which isn't the whole branch to let anyone into.
    expect(
      refusal(
        (
          await ask({
            parent: theirs,
            author: {
              role: "write",
              inside: true,
              paths: [
                { accountId: OTHER, login: "other", patterns: ["docs/**"] },
              ],
            },
          })
        ).said,
      ),
    ).toBe(403);
    // And one who let them with a credential that couldn't push.
    const act = actOf(OWNER, null, {
      credential: {
        kind: "token",
        id: "t",
        scopes: { pull_requests: "write" },
        refs: [],
        paths: [],
      },
    });
    expect(
      refusal((await ask({ parent: { pull: { number: 12, act } } })).said),
    ).toBe(403);
  });

  it("never gets past the fork's own no: a block, an agent kept out, an archive, a token, a private fork, an organization's", async () => {
    const agent = person(AGENT, null, "agent");
    // An agent with no role here is let in as its person is.
    expect(allowed((await ask({ claims: agent })).said).through).toEqual({
      repoId: PARENT,
      number: 12,
    });
    const token = {
      id: "t",
      scopes: { contents: "write" },
      repos: [PARENT],
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    } as const;
    const cases: readonly [Given, number][] = [
      [{ caller: { blocked: true } }, 403],
      [{ claims: agent, caller: { blocked: true } }, 403],
      [{ claims: agent, caller: { shutOut: true } }, 403],
      [{ caller: { org: true } }, 403],
      // From a Tenant that doesn't say yet.
      [{ caller: { org: undefined } }, 403],
      [{ claims: person(PERSON, token) }, 403],
      // An agent's own is held to its repositories as a person's is.
      [{ claims: person(AGENT, token, "agent") }, 403],
      [
        {
          claims: person(PERSON, {
            ...token,
            repos: "all",
            scopes: { contents: "read" },
          }),
        },
        403,
      ],
      [{ entity: { visibility: "private" } }, 404],
      [{ claims: agent, entity: { visibility: "internal" } }, 404],
      [{ claims: agent, entity: { parentId: null } }, 403],
      [{ entity: { parentId: null } }, 403],
    ];
    for (const [given, status] of cases) {
      const { said, asked } = await ask(given);
      expect(refusal(said), JSON.stringify(given)).toBe(status);
      expect(asked).toEqual([]);
    }
  });

  it("keeps the mark on what's added to it, and drops it at a push that vouches for it all", () => {
    const through = { repoId: PARENT, number: 12 };
    const owner = actOf(OWNER, null);
    const maintainer: Acts.Def = {
      ...actOf(PERSON, null),
      credential: { ...actOf(PERSON, null).credential, through },
    };
    expect(Acts.heldTo(owner, maintainer).credential.through).toEqual(through);
    expect(owner.credential.through).toBeUndefined();
    // And between a push's start and its commit.
    expect(
      Acts.parseWhole(JSON.parse(JSON.stringify(maintainer)))?.credential
        .through,
    ).toEqual(through);
  });
});

describe("a pull request that lets maintainers push to its branch", () => {
  /** The parent, 1001 here: pull 1 from fork 3003's `fix-typo`, opened by OTHER, whose the fork is. */
  const inParent = <T>(
    on: boolean,
    fn: (access: Repo.ContextAccess, number: number) => T,
  ): Promise<T> =>
    withCollab((access) => {
      const { sql } = access.context;
      RefsOps.apply(
        access,
        [{ name: "refs/heads/main", old: "0".repeat(40), new: TIP }],
        { act: actOf(OWNER, null), reason: "push", session: null },
        T0,
        true,
      );
      const fork: Forks.Val = {
        repoId: 3003,
        ownerId: OTHER,
        name: "atlas",
        visibility: "public",
        createdAt: T0,
      };
      ForksSql.insertFork(sql, fork, OTHER);
      const { number } = PullsOps.openPull(
        access,
        acting(OTHER, "read"),
        {
          create: {
            title: "Fix a typo",
            head: { ref: "fix-typo", oid: NEXT, repoId: 3003 },
            base: { ref: "main", repoId: access.context.entity.repoId },
            maintainerCanModify: on,
          },
          mentions: [],
        },
        T0,
      );
      return fn(access, number);
    });

  const edit = (
    access: Repo.ContextAccess,
    who: ReturnType<typeof acting>,
    number: number,
    patch: Parameters<typeof PullsOps.editPull>[2]["patch"],
  ) => PullsOps.editPull(access, who, { number, patch, mentions: [] }, T0 + 1);

  it("is turned on by its author alone, and off by them, the fork's owner or a writer here", async () => {
    await inParent(false, (access, number) => {
      const yes = { maintainerCanModify: true };
      const no = { maintainerCanModify: false };
      for (const [id, role] of [
        [OWNER, "admin"],
        [PERSON, "write"],
      ] as const)
        expect(
          thrown(() => edit(access, acting(id, role), number, yes)).status,
        ).toBe(403);
      const author = acting(OTHER, "read");
      expect(edit(access, author, number, yes).maintainerCanModify).toBe(true);
      // Asked for again by someone else, it's on already.
      expect(
        edit(access, acting(PERSON, "write"), number, yes).maintainerCanModify,
      ).toBe(true);
      expect(
        thrown(() => edit(access, acting(77, "read"), number, no)).status,
      ).toBe(403);
      expect(
        edit(access, acting(PERSON, "write"), number, no).maintainerCanModify,
      ).toBe(false);
    });
  });

  it("is answered to the fork only while it's open and on, and only for someone who may write the whole parent", async () => {
    const answers = async (
      reach: Partial<Reach.RoleAnswer>,
      change: (access: Repo.ContextAccess, number: number) => void = () =>
        undefined,
      asked: Partial<Forks.MaintainedAsk> = {},
      on = true,
    ) =>
      inParent(on, async (access, number) => {
        change(access, number);
        const { context } = access;
        const { pull } = await ForksOps.maintained(
          {
            ...access,
            context: {
              ...context,
              ports: {
                ...context.ports,
                tenant: {
                  ...context.ports.tenant,
                  role: async () => ({ ...NO_ROLE, inside: true, ...reach }),
                },
              },
            },
          },
          { fork: 3003, branch: "fix-typo", caller: person(PERSON), ...asked },
        );
        return pull === null ? null : [pull.number, pull.act.accountId];
      });
    const write = { role: "write" } as const;
    expect(await answers(write)).toEqual([1, OTHER]);
    expect(await answers(write, undefined, {}, false)).toBeNull();
    expect(await answers({ role: "triage" })).toBeNull();
    expect(await answers({ ...write, blocked: true })).toBeNull();
    const some = [{ accountId: PERSON, login: "u", patterns: ["docs/**"] }];
    expect(await answers({ ...write, paths: some })).toBeNull();
    expect(await answers({ ...write, refs: some })).toBeNull();
    expect(await answers(write, undefined, { branch: "other" })).toBeNull();
    expect(await answers(write, undefined, { fork: 4004 })).toBeNull();
    expect(
      await answers(write, (access, number) => {
        edit(access, acting(OTHER, "read"), number, { state: "closed" });
      }),
    ).toBeNull();
    expect(
      await answers(write, (access, number) => {
        edit(access, acting(OWNER, "admin"), number, {
          maintainerCanModify: false,
        });
      }),
    ).toBeNull();
  });

  it("is found by its index, whatever a recovery turned off", async () => {
    await inParent(true, (access) => {
      const plan = access.context.sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT number FROM pulls p WHERE head_repo_id = 3003 AND p.maintainers_act IS NOT NULL " +
            "AND p.maintainers_base = (SELECT epoch_base FROM repo) ORDER BY number DESC LIMIT 101",
        )
        .toArray()
        .map((r) => r.detail);
      expect(plan).toContainEqual(
        expect.stringContaining(
          "pulls_maintainers (head_repo_id=? AND maintainers_base=?)",
        ),
      );
      expect(plan.join()).not.toContain("TEMP B-TREE");
    });
  });

  it("is listed for the fork while it's open and on", async () => {
    await inParent(true, (access, number) => {
      const list = () => ForksOps.allowed(access.context, 3003);
      expect(list()).toEqual({
        pulls: [{ number, branch: "fix-typo" }],
        more: false,
      });
      expect(ForksOps.allowed(access.context, 4004).pulls).toEqual([]);
      edit(access, acting(OTHER, "read"), number, { state: "closed" });
      expect(list().pulls).toEqual([]);
    });
  });

  it("is off after the parent goes back to an earlier moment, which would undo one taken back since", async () => {
    await inParent(true, (access, number) => {
      const { sql } = access.context;
      const act = () => PullsSql.selectRow(sql, number)?.maintainersAct;
      const before = act();
      expect(before).not.toBeNull();
      RepoSql.recover(
        sql,
        { name: "again", epoch: T0 + 1, version: T0 + 1 },
        T0 + 1,
      );
      expect(act()).toBeNull();
      expect(PullsSql.selectMaintained(sql, 3003, "fix-typo")).toBeUndefined();
      expect(ForksOps.allowed(access.context, 3003).pulls).toEqual([]);
      // Said again, by the very act that said it before.
      edit(access, acting(OTHER, "read"), number, {
        maintainerCanModify: true,
      });
      expect(act()).toBe(before);
      expect(ForksOps.allowed(access.context, 3003).pulls).toHaveLength(1);
    });
  });

  it("keeps the act that turned it on", async () => {
    await inParent(true, (access, number) => {
      const { sql } = access.context;
      const row = PullsSql.selectRow(sql, number);
      expect(row?.maintainersAct).toBe(row?.act);
      expect(RefsSql.select(sql, "refs/heads/main")?.oid).toBe(TIP);
    });
  });
});
