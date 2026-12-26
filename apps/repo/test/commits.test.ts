// POST /commits (commits-ops.ts): file edits made into one commit by commit.wasm, its pack stored
// through the engine, and the branch moved through RefsOps.apply in one transaction. Each refusal
// ends what it held (the reservation released, a stored pack garbage). The world is collab-world's.
import { COMMITS_ROUTES } from "../src/commits/commits-routes.ts";
import { declared, rowsIn } from "./rows-of.ts";
import * as Acts from "../src/acts/acts.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actOf } from "./fixtures/acts.ts";
import * as Rules from "./fixtures/rules.ts";
import type {
  CodeAction,
  CodeActions,
  CodeGranted,
} from "@githost/engine/contract";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { credentialHash } from "@githost/lib/claims-cache";
import { ownsCommitsPath, parseCommit } from "../src/commits/commits-http.ts";
import * as CiOps from "../src/ci/ci-ops.ts";
import * as CommitsOps from "../src/commits/commits-ops.ts";
import * as CommitsSave from "../src/commits/commits-save.ts";
import * as CommitsStage from "../src/commits/commits-stage.ts";
import { blobPackBytes } from "../src/commits/blob-pack.ts";
import * as Commits from "../src/commits/commits.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { planClone } from "../src/packs/plan.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import { MIGRATED } from "../src/protection/protection.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as SecretScanningSql from "../src/secret-scanning/secret-scanning-sql.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import { pathGate, heldScope, type PathScope } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import type { HooksService } from "@githost/hooks/client";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Claims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  OTHER,
  OWNER,
  acting,
  eventTypes,
  withCollab,
} from "./fixtures/collab-world.ts";
import * as WatchesOps from "../src/watches/watches-ops.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

type Rows = [name: string, mode: number, oid: string][];

interface World {
  readonly access: Repo.ContextAccess;
  /** The engine's calls: `dirs <commit>` and `put <key>`. */
  readonly calls: string[];
  readonly tenant: string[];
  /** The root directory's rows by commit, as the engine would read them. */
  readonly roots: Map<string, Rows>;
  /** Commits stored that no tip of this repository reaches. */
  readonly strangers: Set<string>;
  /** Files by `<commit>:<path>`, as the engine's contents reads them. */
  readonly files: Map<string, { oid: string; mode: string; text: Uint8Array }>;
  /** The engine's merge3 answers, in turn, and what each was asked with. */
  readonly merges: CodeActions["merge3"]["answer"][];
  readonly merged: { params: Engine.Params; keys: readonly string[] }[];
}

function world(
  base: Repo.ContextAccess,
  onPut: (key: string) => void = () => undefined,
): World {
  const calls: string[] = [];
  const tenant: string[] = [];
  const roots = new Map<string, Rows>();
  const strangers = new Set<string>();
  const files: World["files"] = new Map();
  const merges: CodeActions["merge3"]["answer"][] = [];
  const merged: { params: Engine.Params; keys: readonly string[] }[] = [];
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(granted: CodeGranted, action: CodeAction, params: Engine.Params) {
      if (action === "contents") {
        const path = String(params["path"]);
        const f = files.get(String(params["commit"]) + ":" + path);
        return Promise.resolve(
          f === undefined
            ? { ok: false, status: 404, message: "no such path" }
            : {
                ok: true,
                value: {
                  type: "file",
                  oid: f.oid,
                  mode: f.mode,
                  content: btoa(String.fromCharCode(...f.text)),
                } as T,
              },
        );
      }
      if (action === "merge3") {
        merged.push({ params, keys: granted.scope.keys });
        const next = merges.shift();
        if (next === undefined)
          return Promise.reject(new Error("an unexpected merge"));
        return Promise.resolve({ ok: true, value: next as T });
      }
      if (action === "reach") {
        const oid = String(params["oid"]);
        const found: CodeActions["reach"]["answer"] = {
          kind: roots.has(oid) ? "commit" : null,
          known: !strangers.has(oid),
          forward: null,
        };
        return Promise.resolve({ ok: true, value: found as T });
      }
      if (action !== "dirs")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const commit = String(params["commit"]);
      const asked = params["dirs"];
      const dirs = Array.isArray(asked) ? asked.map(String) : [];
      calls.push("dirs " + commit);
      const root = roots.get(commit);
      const answer: Engine.Answer<CodeActions["dirs"]["answer"]> =
        root === undefined
          ? { ok: false, status: 404, message: "commit not found" }
          : {
              ok: true,
              value: {
                dirs: Object.fromEntries(
                  // A folder below the root is `roots`' `<commit>:<folder>`, where a test sets one.
                  dirs.map((d) => [
                    d,
                    d === "" ? root : (roots.get(commit + ":" + d) ?? null),
                  ]),
                ),
              },
            };
      // The fake's answer is the engine's JSON for dirs, which the caller types.
      return Promise.resolve(answer as Engine.Answer<T>);
    },
    putPack(_granted, key, pack, index) {
      // Every commit's pack comes with its index: a version 2 index of as many objects, naming the
      // pack's own checksum (crates/commit checks it byte for byte against git index-pack's).
      const view = new DataView(
        index.buffer,
        index.byteOffset,
        index.byteLength,
      );
      const objects = new DataView(pack.buffer, pack.byteOffset).getUint32(8);
      const same = (a: Uint8Array, b: Uint8Array): boolean =>
        a.length === b.length && a.every((x, i) => x === b[i]);
      if (
        view.getUint32(0) !== 0xff744f63 ||
        view.getUint32(4) !== 2 ||
        view.getUint32(8 + 255 * 4) !== objects ||
        !same(
          index.subarray(index.length - 40, index.length - 20),
          pack.subarray(pack.length - 20),
        )
      )
        return Promise.reject(new Error("a pack put without its index"));
      calls.push("put " + key);
      try {
        onPut(key);
      } catch (error) {
        return Promise.reject(error);
      }
      return Promise.resolve();
    },
  };
  const { context } = base;
  return {
    calls,
    tenant,
    roots,
    strangers,
    files,
    merges,
    merged,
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
              tenant.push("reserve " + String(r.bytes));
              return { ok: true, reservationId: "res-1", warnings: [] };
            },
          },
        },
      },
    },
  };
}

function owner(scopes: PathScope[] = []): CanAnswer {
  return {
    role: scopes.length > 0 ? "write" : "admin",
    inside: true,
    subject: {
      accountId: OWNER,
      ownerId: null,
      login: "octo",
      kind: "user",
      chain: [],
      app: null,
      via: null,
      viaApp: null,
    },
    pushes: true,
    withheld: [],
    lacks: [],
    through: null,
    byOrg: false,
    bypass: null,
    past: [],
    skipped: [],
    act: actOf(OWNER, null, {
      login: "octo",
      role: scopes.length > 0 ? "write" : "admin",
    }),
    teams: [],
    on: () => null,
    refs: [],
    paths: pathGate(scopes),
  };
}

const enc = new TextEncoder();

const edit = (
  path: string,
  content: string | null,
  base?: string | null,
): Commits.Edit => ({
  path,
  content: content === null ? null : enc.encode(content),
  ...(base !== undefined ? { base } : {}),
});

/** Git's id for an object of `kind`: sha1 over `<kind> <length>\0` and the bytes. */
async function objectOid(kind: string, body: Uint8Array): Promise<string> {
  const head = enc.encode(kind + " " + String(body.length) + "\0");
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const digest = await crypto.subtle.digest("SHA-1", all);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

async function refused(p: Promise<unknown>): Promise<{
  status: number;
  type: string | undefined;
  message: string;
}> {
  try {
    await p;
  } catch (error) {
    if (error instanceof HttpError)
      return { status: error.status, type: error.type, message: error.message };
    throw error;
  }
  throw new Error("expected a refusal");
}

/** How many reservations wait to be settled, and what the repository stores. */
const settles = (
  access: Repo.ContextAccess,
): { readonly settling: number; readonly stored: number } => ({
  settling: access.context.sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'packs/settle'",
    )
    .one().n,
  stored: RepoSql.selectStored(access.context.sql).bytes,
});

const tipOf = (
  access: Repo.ContextAccess,
  branch = "main",
): string | undefined =>
  RefsSql.select(access.context.sql, "refs/heads/" + branch)?.oid;

/** The first commit, of README.md, in an empty repository; its root's rows noted for the engine. */
async function first(w: World): Promise<Commits.Committed> {
  const c = await CommitsOps.commitFiles(w.access, owner(), {
    branch: "main",
    expect: null,
    message: "Start\n",
    edits: [edit("README.md", "# web\n")],
  });
  const blob = c.blobs["README.md"];
  if (blob === undefined) throw new Error("no blob for README.md");
  w.roots.set(c.commit, [["README.md", 0o100644, blob]]);
  return c;
}

describe("POST /commits", () => {
  it("secret scanning: a commit from files holding a githost credential, in a file or its message, is refused whole before anything is stored, and the holder's Account is sent its hash", async () => {
    // Made up: the shape of a token, no real one.
    const token = `ghp_${"A".repeat(43)}.1.${String(OTHER)}`;
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    onTestFinished(() => spy.mockRestore());
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const inFile = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: one.commit,
          message: "Config\n",
          edits: [edit("config/env.txt", `KEY=${token}\n`)],
        }),
      );
      const inMessage = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: one.commit,
          message: `Config\n\nwith ${token}\n`,
          edits: [edit("config/env.txt", "KEY=\n")],
        }),
      );
      return { one, inFile, inMessage, tip: tipOf(w.access), calls: w.calls };
    });
    expect(out.inFile).toMatchObject({ status: 422, type: "credential-found" });
    expect(out.inFile.message).toContain("in config/env.txt");
    expect(out.inMessage.message).toContain("in its message");
    for (const r of [out.inFile, out.inMessage])
      expect(r.message).not.toContain(token);
    // Nothing stored after the first commit, and the branch where it was.
    expect(out.calls.filter((c) => c.startsWith("put "))).toHaveLength(1);
    expect(out.tip).toBe(out.one.commit);
    const hash = await credentialHash(token);
    expect(sent).toEqual([
      expect.objectContaining({
        kind: "credential-leaked",
        accountId: OTHER,
        hashes: [hash],
      }),
      expect.objectContaining({
        kind: "credential-leaked",
        accountId: OTHER,
        hashes: [hash],
      }),
    ]);
    expect(JSON.stringify(sent)).not.toContain(token);
  });

  it("push protection: a commit from files holding another service's key is refused with a placeholder, and goes in once its writer takes the bypass", async () => {
    // Made up as the test runs, so no scanner takes this file for a leak.
    const key = "sk_live_" + "aB3dE5fG7hJ9kLmNpQrStUvW";
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const ask = {
        branch: "main",
        expect: one.commit,
        message: "Config\n",
        edits: [edit("config/env.txt", `# billing\nSTRIPE=${key}\n`)],
      };
      const first_ = await refused(
        CommitsOps.commitFiles(w.access, owner(), ask),
      );
      const kept = w.calls.filter((c) => c.startsWith("put ")).length;
      const placeholder =
        /(?:unblock-secret\/|placeholder_id )([0-9A-Za-z]{27})/.exec(
          first_.message,
        )?.[1];
      if (placeholder !== undefined)
        SecretScanningSql.takeBypass(
          w.access.context.sql,
          placeholder,
          "used_in_tests",
          Date.now(),
          Date.now() + 60_000,
        );
      const second = await CommitsOps.commitFiles(w.access, owner(), ask);
      return { first: first_, kept, placeholder, second };
    });
    expect(out.first).toMatchObject({ status: 422, type: "credential-found" });
    expect(out.first.message).toContain(
      "Stripe API Key in config/env.txt line 2",
    );
    expect(out.first.message).toContain("https://dashboard.stripe.com/apikeys");
    expect(out.first.message).not.toContain(key.slice(8));
    expect(out.kept).toBe(1);
    expect(out.placeholder).toBeDefined();
    expect(out.second.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("makes an empty repository's first branch its default for an administrator, and for nobody else", async () => {
    const after = (by: ReturnType<typeof owner>) =>
      withCollab(async (base) => {
        const w = world(base);
        await CommitsOps.commitFiles(w.access, by, {
          branch: "trunk",
          expect: null,
          message: "Start\n",
          edits: [edit("README.md", "# web\n")],
        });
        return w.access.context.entity.defaultBranch;
      });
    expect(await after(owner())).toBe("trunk");
    expect(await after({ ...owner(), role: "write" })).toBe("main");
    expect(await after({ ...owner(), refs: [["refs/heads/trunk"]] })).toBe(
      "main",
    );
  });

  it("records the run an agent's commit was made in, from its connection or its credential, and none for a person (githost#315)", async () => {
    const agent = (): CanAnswer => ({
      ...owner(),
      subject: { ...owner().subject, kind: "agent", login: "octo/builder" },
    });
    const sessionOf = (
      by: CanAnswer,
      session: string | undefined,
      own: string | null = null,
    ) =>
      withCollab(async (base) => {
        const w = world(base);
        const common = {
          id: OWNER,
          login: by.subject.login ?? "octo",
          owner: null,
          chain: [],
          token: null,
          grantVersion: null,
          credential: { kind: "signed-in" },
          session: own,
        } as const;
        const claims: Claims =
          by.subject.kind === "agent"
            ? { kind: "agent", ...common }
            : { kind: "user", ...common };
        const access = { ...w.access, claims };
        const done = await CommitsOps.commitFiles(access, by, {
          branch: "main",
          expect: null,
          message: "Start\n",
          edits: [edit("README.md", "# web\n")],
          ...(session === undefined ? {} : { session }),
        });
        return ProvenanceSql.selectCommitPushes(access.context.sql, [
          done.commit,
        ]).get(done.commit)?.session;
      });
    const origin = env.PUBLIC_ORIGIN;
    expect(await sessionOf(agent(), "0123456789abcdef0123")).toBe(
      origin + "/agents/octo/builder/sessions/0123456789abcdef0123",
    );
    expect(await sessionOf(agent(), undefined, "fedcba9876543210fedc")).toBe(
      origin + "/agents/octo/builder/sessions/fedcba9876543210fedc",
    );
    expect(await sessionOf(agent(), undefined)).toBeNull();
    expect(await sessionOf(owner(), "0123456789abcdef0123")).toBeNull();
  });

  it("writes a commit can() let past its branch's rule to the audit log with it, and nothing for one it didn't", async () => {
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
    const skips = (by: CanAnswer) =>
      withCollab(async (base) => {
        const w = world(base);
        const access = { ...w.access, claims: caller };
        await CommitsOps.commitFiles(access, by, {
          branch: "main",
          expect: null,
          message: "Start\n",
          edits: [edit("README.md", "# web\n")],
        });
        return AuditSql.selectAfter(access.context.sql, 0, 50)
          .map((e) => e.entry)
          .filter((e) => e.what === "bypass")
          .map((e) => [e.by?.id, e.after]);
      });
    const past = await skips({
      ...owner(),
      bypass: "refs/heads/main",
      skipped: ["pull_request"],
    });
    expect(past).toHaveLength(1);
    expect(past[0]?.[0]).toBe(OWNER);
    expect(past[0]?.[1]).toMatchObject({
      ref: "refs/heads/main",
      skipped: ["pull_request"],
      pull: null,
    });
    expect(await skips(owner())).toEqual([]);
  });

  it("holds a commit on a branch by the checks its rule requires, unless its author may go past them", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const c = await first(w);
      // Nothing can have passed on a commit that isn't made: not even a report on the id that names none.
      CiOps.createStatus(
        w.access,
        acting(OWNER, "admin"),
        ZERO_OID,
        { state: "success", context: "test" },
        1,
      );
      Rules.put(
        w.access.context.sql,
        "main",
        {
          ...MIGRATED,
          reviews: null,
          checks: { strict: false, contexts: ["test"], runner: [] },
        },
        OWNER,
        1,
      );
      const commit = (by: CanAnswer, branch = "main") =>
        CommitsOps.commitFiles(w.access, by, {
          branch,
          ...(branch === "main"
            ? { expect: c.commit }
            : { expect: null, from: c.commit }),
          message: "Change\n",
          edits: [edit("a.txt", "a\n")],
        });
      const held = await refused(commit(owner()));
      const tip = tipOf(w.access) === c.commit;
      const elsewhere = await commit(owner(), "topic");
      // A new branch is held where its rule's checks hold one: a commit nobody has made has passed none.
      Rules.put(
        w.access.context.sql,
        "hotfix",
        {
          ...MIGRATED,
          reviews: null,
          blockCreations: false,
          checks: { strict: false, contexts: ["test"], runner: [] },
          checksOnCreate: true,
        },
        OWNER,
        1,
      );
      const heldNew = await refused(commit(owner(), "hotfix"));
      const past = await commit({ ...owner(), past: ["refs/heads/main"] });
      return {
        held,
        heldNew,
        tip,
        elsewhere: tipOf(w.access, "topic") === elsewhere.commit,
        moved: tipOf(w.access) === past.commit,
        skipped: AuditSql.selectAfter(w.access.context.sql, 0, 50)
          .filter((e) => e.entry.what === "bypass")
          .map((e) => e.entry.after),
        // The ref log's reasons, newest first, which Activity shows.
        reasons: w.access.context.sql
          .exec<{ reason: string }>(
            "SELECT reason FROM ref_log WHERE ref = 'refs/heads/main' ORDER BY seq DESC",
          )
          .toArray()
          .map((r) => r.reason),
      };
    });
    expect(out).toMatchObject({
      held: {
        status: 403,
        message: expect.stringContaining(
          'required status check "test" is expected',
        ) as string,
      },
      heldNew: {
        status: 403,
        message: expect.stringContaining(
          "start it from a commit that has passed",
        ) as string,
      },
      tip: true,
      elsewhere: true,
      moved: true,
      skipped: [
        { ref: "refs/heads/main", skipped: ["required_status_checks"] },
      ],
      reasons: ["bypass", "push"],
    });
  });

  it("makes the first commit of an empty repository, then one on it against the file's base", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const readme = one.blobs["README.md"];
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Edit README.md\n",
        edits: [edit("README.md", "# web\n\nMore.\n", readme)],
      });
      return {
        one,
        two,
        tip: tipOf(w.access),
        calls: w.calls,
        tenant: w.tenant,
        packs: w.access.context.sql
          .exec<{ key: string }>("SELECT key FROM packs ORDER BY at, key")
          .toArray().length,
        settles: settles(w.access),
        events: eventTypes(w.access).filter((t) => t === "refs.pushed"),
        // As a push: the payer's Tenant gets each commit on its feed, and pushed_at moves.
        feed: ReplicationOps.pending(w.access.context)
          .filter((r) => r.dest.startsWith("tenant:"))
          .map((r) => JSON.parse(r.event) as { type: string; kind?: string })
          .filter((e) => e.type === "feed/event" && e.kind === "refs.pushed")
          .length,
        pushedAt: w.access.context.sql
          .exec<{ pushedAt: number | null }>(
            "SELECT pushed_at AS pushedAt FROM repo",
          )
          .one().pushedAt,
        reasons: w.access.context.sql
          .exec<{ reason: string }>("SELECT reason FROM ref_log ORDER BY seq")
          .toArray()
          .map((r) => r.reason),
      };
    });
    expect(out.one.old).toBeNull();
    expect(out.one.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(out.two.old).toBe(out.one.commit);
    expect(out.tip).toBe(out.two.commit);
    expect(out.feed).toBe(2);
    expect(out.pushedAt).toBeGreaterThan(0);
    // The first has no parent to read; the second reads its root at the first.
    expect(out.calls.map((c) => c.split(" ")[0])).toEqual([
      "put",
      "dirs",
      "put",
    ]);
    expect(out.calls[1]).toBe("dirs " + out.one.commit);
    expect(out.tenant).toEqual(["reserve 6", "reserve 13"]);
    expect(out.packs).toBe(2);
    expect(out.settles.settling).toBeGreaterThan(0);
    expect(out.settles.stored).toBeGreaterThan(0);
    expect(out.events).toHaveLength(2);
    expect(out.reasons).toEqual(["push", "push"]);
  });

  it("commits a file uploaded before it, by its staged id: the tree names its blob, its pack is recorded as the commit's and its bytes settled, once (#286)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const ctx = w.access.context;
      const big = enc.encode("a large upload\n".repeat(7_000));
      const blob = await objectOid("blob", big);
      const staged = await CommitsStage.stage(ctx, owner(), big.length);
      // Not yet named: no commit may take it.
      const early = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "Add\n",
          edits: [
            {
              path: "assets/big.txt",
              content: null,
              staged: staged.id,
              base: null,
            },
          ],
        }),
      );
      CommitsStage.stored(ctx, owner(), staged.id, blob);
      const again = await refused(
        Promise.resolve().then(() =>
          CommitsStage.stored(ctx, owner(), staged.id, blob),
        ),
      );
      const c = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Add assets/big.txt\n",
        edits: [
          {
            path: "assets/big.txt",
            content: null,
            staged: staged.id,
            base: null,
          },
        ],
      });
      const twice = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "Add it again\n",
          edits: [
            {
              path: "assets/copy.txt",
              content: null,
              staged: staged.id,
              base: null,
            },
          ],
        }),
      );
      const tooBig = await refused(
        CommitsStage.stage(ctx, owner(), CommitsStage.MAX_STAGED_BYTES + 1),
      );
      return {
        blob,
        staged,
        early,
        again,
        twice,
        tooBig,
        named: c.blobs["assets/big.txt"],
        packs: ctx.sql
          .exec<{ key: string; objects: number; bytes: number }>(
            "SELECT key, objects, bytes FROM packs WHERE key = ?",
            staged.key,
          )
          .toArray(),
        receives: ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM receives WHERE id = ?",
            staged.id,
          )
          .one().n,
        tenant: w.tenant,
        settles: settles(w.access),
        // Summed again from everything it counts, after the running total was read.
        all: StoredSql.recount(ctx.sql).bytes,
        size: big.length,
      };
    });
    expect(out.early).toMatchObject({ status: 409, type: "gone" });
    expect(out.again.status).toBe(409);
    expect(out.named).toBe(out.blob);
    expect(out.staged.bytes).toBe(blobPackBytes(out.size));
    expect(out.tenant).toContain("reserve " + String(out.staged.bytes));
    expect(out.packs).toEqual([
      { key: out.staged.key, objects: 1, bytes: out.staged.bytes },
    ]);
    expect(out.receives).toBe(0);
    // The total is everything it keeps: the first commit's pack and the uploaded file's among it.
    expect(out.all).toBeGreaterThan(out.staged.bytes);
    expect(out.settles).toEqual({ settling: 1, stored: out.all });
    expect(out.twice).toMatchObject({ status: 409, type: "gone" });
    expect(out.tooBig.status).toBe(422);
  });

  it("commits as many uploaded files as a commit may edit (#286)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const ctx = w.access.context;
      const edits: Commits.Edit[] = [];
      for (let i = 0; i < Commits.MAX_EDITS; i++) {
        const bytes = enc.encode(`day ${String(i)}\n`);
        const staged = await CommitsStage.stage(ctx, owner(), bytes.length);
        const blob = await objectOid("blob", bytes);
        CommitsStage.stored(ctx, owner(), staged.id, blob);
        edits.push({
          path: `logs/${String(i)}.txt`,
          content: null,
          staged: staged.id,
          base: null,
        });
      }
      const c = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Add logs\n",
        edits,
      });
      return {
        named: Object.keys(c.blobs).length,
        receives: ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM receives WHERE staged_by IS NOT NULL",
          )
          .one().n,
      };
    });
    expect(out).toEqual({ named: 100, receives: 0 });
  });

  it("refuses an upload in which secret scanning found a githost token: its receive ended and its pack garbage (#286)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const ctx = w.access.context;
      const staged = await CommitsStage.stage(ctx, owner(), 1_000);
      const error = await refused(
        CommitsStage.refuseLeaked(
          w.access,
          owner(),
          staged.id,
          [{ account: OTHER, hash: "a".repeat(64) }],
          false,
        ).then((e) => {
          throw e;
        }),
      );
      return {
        error,
        receives: ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM receives WHERE id = ?",
            staged.id,
          )
          .one().n,
        garbage: ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM pack_garbage WHERE key = ?",
            staged.key,
          )
          .one().n,
      };
    });
    expect(out.error.status).toBe(422);
    expect(out.error.message).toContain(
      "Secret scanning refused an upload: it holds a githost credential, and none of it was kept (in the uploaded file).",
    );
    expect(out.receives).toBe(0);
    expect(out.garbage).toBe(1);
  });

  it("refuses an upload holding another service's key unless its writer took the bypass, its receive ended only when refused", async () => {
    const hash = "b".repeat(64);
    const key = { type: "npm_access_token", hash, line: 3 };
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const ctx = w.access.context;
      const receives = (id: string) =>
        ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM receives WHERE id = ?",
            id,
          )
          .one().n;
      const one = await CommitsStage.stage(ctx, owner(), 1_000);
      const error = await CommitsStage.refuseOutside(
        w.access,
        owner(),
        one.id,
        [key],
        false,
      );
      const placeholder =
        /(?:unblock-secret\/|placeholder_id )([0-9A-Za-z]{27})/.exec(
          error?.message ?? "",
        )?.[1];
      if (placeholder !== undefined)
        SecretScanningSql.takeBypass(
          ctx.sql,
          placeholder,
          "used_in_tests",
          Date.now(),
          Date.now() + 60_000,
        );
      const two = await CommitsStage.stage(ctx, owner(), 1_000);
      const allowed = await CommitsStage.refuseOutside(
        w.access,
        owner(),
        two.id,
        [key],
        false,
      );
      return {
        error,
        placeholder,
        refusedKept: receives(one.id),
        allowed,
        allowedKept: receives(two.id),
      };
    });
    expect(out.error?.status).toBe(422);
    expect(out.error?.message).toContain(
      "Push protection refused this upload, and none of it was kept: it holds another service's key: npm Access Token in the uploaded file line 3",
    );
    expect(out.placeholder).toBeDefined();
    expect(out.refusedKept).toBe(0);
    expect(out.allowed).toBeNull();
    expect(out.allowedKept).toBe(1);
  });

  it("marks a commit's pack as overlapping the listed ones, with the repack that clears it queued", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      const one = await first(w);
      const repacks = (): number =>
        sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'packs/repack'")
          .toArray().length;
      const alone = { packs: PacksSql.select(sql), repacks: repacks() };
      // The same bytes at another path: the second pack holds README.md's blob again.
      await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: one.commit,
        message: "Copy README.md\n",
        edits: [edit("COPY.md", "# web\n")],
      });
      const packs = PacksSql.select(sql);
      return { alone, packs, repacks: repacks(), stream: planClone(packs) };
    });
    // The first pack has nothing to overlap, so a clone streams it.
    expect(out.alone.packs.map((p) => p.duplicates)).toEqual([0]);
    expect(out.alone.repacks).toBe(0);
    expect(out.packs.map((p) => p.duplicates)).toEqual([0, 1]);
    expect(out.repacks).toBe(1);
    expect(out.stream).toBeUndefined();
  });

  it("refuses a file changed since its base, naming it, and releases the reservation without storing", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const before = w.calls.length;
      const r = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [edit("README.md", "stale\n", "f".repeat(40))],
        }),
      );
      return {
        r,
        puts: w.calls.slice(before).filter((c) => c.startsWith("put")),
        settles: settles(w.access),
      };
    });
    expect(out.r.status).toBe(409);
    expect(out.r.type).toBe("changed");
    expect(out.r.message).toMatch(/README\.md/);
    expect(out.puts).toEqual([]);
    expect(out.settles.settling).toBeGreaterThan(0);
  });

  it("judges the commit by the push hooks as a push of it: a refusal is 422 hooks, nothing moves, the run kept", async () => {
    const judge = async (verdict: { refuse: string; by: string } | null) =>
      withCollab(async (base) => {
        const w = world(base);
        await first(w);
        PushHooksSql.writeMods(
          w.access.context.sql,
          {
            ref: "refs/heads/main",
            mods: [
              {
                file: "triage.ts",
                bundle: "e".repeat(40),
                permissions: null,
                hooks: [
                  {
                    name: "triage/no-notes",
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
          Date.now(),
        );
        const engine = w.access.context.ports.engine;
        const asked: string[] = [];
        const leaf: HooksService = {
          fetch: async (url) => {
            asked.push(new URL(url).pathname);
            return {
              ok: true,
              status: 200,
              json: async () => [
                {
                  ran: true,
                  ms: 3,
                  result: [
                    {
                      ref: "refs/heads/main",
                      verdict,
                      runs: [
                        {
                          hook: "no-notes",
                          outcome: verdict === null ? "pass" : "refuse",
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
            ports: {
              ...w.access.context.ports,
              hooks: leaf,
              engine: {
                ...engine,
                code<T>(
                  g: CodeGranted,
                  action: CodeAction,
                  params: Engine.Params,
                ) {
                  if (action !== "push-hooks")
                    return engine.code<T>(g, action, params);
                  asked.push(
                    "push-hooks " + JSON.stringify(params["commands"]),
                  );
                  return Promise.resolve({
                    ok: true,
                    value: {
                      refs: [
                        {
                          ref: "refs/heads/main",
                          changes: [{ path: "NOTES.md", status: "A", m: [0] }],
                        },
                      ],
                    },
                  } as Engine.Answer<T>);
                },
              },
            },
          },
        };
        const before = tipOf(access);
        const made = await CommitsOps.commitFiles(access, owner(), {
          branch: "main",
          message: "Notes\n",
          edits: [edit("NOTES.md", "n\n", null)],
        }).then(
          (c) => ({ ok: true as const, commit: c.commit }),
          (e: unknown) => {
            if (!(e instanceof HttpError)) throw e;
            return {
              ok: false as const,
              status: e.status,
              type: e.type,
              message: e.message,
            };
          },
        );
        return {
          made,
          asked,
          moved: tipOf(access) !== before,
          garbage: access.context.sql
            .exec<{ reason: string }>("SELECT reason FROM pack_garbage")
            .toArray()
            .map((r) => r.reason),
          runs: PushHooksSql.selectRuns(access.context.sql, 10, null, true).map(
            (r) => [r.hook, r.outcome],
          ),
        };
      });
    const no = await judge({ refuse: "no notes on Fridays", by: "no-notes" });
    expect(no.asked[0]).toMatch(/^push-hooks \[\["refs\/heads\/main",/);
    expect(no.asked[1]).toBe("/pre-receive");
    expect(no.made).toMatchObject({ ok: false, status: 422, type: "hooks" });
    expect(no.made.ok === false && no.made.message).toContain(
      "no notes on Fridays",
    );
    expect(no.moved).toBe(false);
    expect(no.garbage).toHaveLength(1);
    expect(no.runs).toEqual([["triage/no-notes", "refuse"]]);
    const yes = await judge(null);
    expect(yes.made.ok).toBe(true);
    expect(yes.moved).toBe(true);
    expect(yes.runs).toEqual([["triage/no-notes", "pass"]]);
  });

  it("tells watches each edited file's blob before and after, so an edit set back can settle as none", async () => {
    const rows = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      WatchesOps.put(
        w.access,
        acting(OTHER, "read"),
        "w",
        { ref: null, paths: ["**"] },
        Date.now(),
      );
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: one.commit,
        message: "Edit\n",
        edits: [edit("README.md", "# web, edited\n"), edit("a.md", "a\n")],
      });
      return {
        one,
        two,
        pending: w.access.context.sql
          .exec<{ paths: string; oids: string | null }>(
            "SELECT paths, oids FROM watch_pending",
          )
          .toArray(),
      };
    });
    const zero = "0".repeat(40);
    expect(rows.pending).toEqual([
      {
        paths: JSON.stringify(["README.md", "a.md"]),
        oids: JSON.stringify([
          [rows.one.blobs["README.md"], rows.two.blobs["README.md"]],
          [zero, rows.two.blobs["a.md"]],
        ]),
      },
    ]);
  });

  it("names its author in the ref log, and as the pusher of the hooks it sets off", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const { sql } = w.access.context;
      PushHooksSql.writeMods(
        sql,
        {
          ref: "refs/heads/main",
          mods: [
            {
              file: "triage.ts",
              bundle: "e".repeat(40),
              permissions: null,
              hooks: [
                {
                  name: "triage/tell",
                  event: "push",
                  ref: null,
                  paths: null,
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
        Date.now(),
      );
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: one.commit,
        message: "Notes\n",
        edits: [edit("notes.md", "# notes\n")],
      });
      const push = ProvenanceSql.selectCommitPushes(sql, [two.commit]).get(
        two.commit,
      );
      w.roots.set(two.commit, [
        ["README.md", 0o100644, one.blobs["README.md"] ?? ""],
        ["notes.md", 0o100644, two.blobs["notes.md"] ?? ""],
      ]);
      return {
        push: { agentId: push?.agentId, login: push?.act.login },
        runs: sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM ci_dispatches")
          .one().n,
        log: sql
          .exec<{ login: string | null }>(
            "SELECT a.login FROM ref_log l JOIN acts a ON a.id = l.act ORDER BY l.seq",
          )
          .toArray()
          .map((r) => r.login),
        pushers: sql
          .exec<{ id: number; act: number }>(
            "SELECT e.actor_id AS id, q.payload ->> '$.act' AS act FROM actor_queue q JOIN repo_events e ON e.seq = q.payload ->> '$.seq' WHERE q.type = 'pushhooks/event'",
          )
          .toArray()
          .map((r) => [
            r.id,
            Acts.standingOf(ActsSql.select(sql, r.act), false),
          ]),
      };
    });
    expect(out.log).toEqual(["octo", "octo"]);
    // The notes set off the `push` hook and a run, as the first commit did its run.
    expect(out.pushers).toEqual([[OWNER, "writer"]]);
    expect(out.runs).toBe(2);
    // Who pushed the commit, as its page reads it.
    expect(out.push).toEqual({ agentId: OWNER, login: "octo" });
  });

  it("asked again for a commit it made (its answer lost), answers its tip as already there and writes nothing", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const ask = {
        branch: "main",
        message: "Edit README.md\n",
        edits: [edit("README.md", "# web\n\nMore.\n", one.blobs["README.md"])],
      };
      const two = await CommitsOps.commitFiles(w.access, owner(), ask);
      // The engine's root at the new tip: README.md at its new blob.
      w.roots.set(two.commit, [
        ["README.md", 0o100644, two.blobs["README.md"] ?? ""],
      ]);
      const before = w.calls.length;
      const again = await CommitsOps.commitFiles(w.access, owner(), ask);
      // Another content on the same stale base is still refused.
      const other = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          ...ask,
          edits: [
            edit("README.md", "# web\n\nOther.\n", one.blobs["README.md"]),
          ],
        }),
      );
      return {
        two,
        again,
        other,
        tip: tipOf(w.access),
        puts: w.calls.slice(before).filter((c) => c.startsWith("put")),
        settles: settles(w.access),
      };
    });
    expect(out.again).toEqual({
      commit: out.two.commit,
      tree: out.two.tree,
      old: out.two.commit,
      blobs: out.two.blobs,
      already: true,
    });
    expect(out.tip).toBe(out.two.commit);
    expect(out.puts).toEqual([]);
    expect(out.other.status).toBe(409);
    expect(out.settles.settling).toBeGreaterThan(0);
  });

  it("asked again for a commit that edited one file and deleted another, answers its tip (githost#33)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const both = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: one.commit,
        message: "Notes\n",
        edits: [edit("notes.md", "# notes\n")],
      });
      w.roots.set(both.commit, [
        ["README.md", 0o100644, one.blobs["README.md"] ?? ""],
        ["notes.md", 0o100644, both.blobs["notes.md"] ?? ""],
      ]);
      const ask = {
        branch: "main",
        message: "Edit one, delete the other\n",
        edits: [
          edit("README.md", "# web\n\nMore.\n", one.blobs["README.md"]),
          { path: "notes.md", content: null, base: both.blobs["notes.md"] },
        ],
      };
      const two = await CommitsOps.commitFiles(w.access, owner(), ask);
      w.roots.set(two.commit, [
        ["README.md", 0o100644, two.blobs["README.md"] ?? ""],
      ]);
      const again = await CommitsOps.commitFiles(w.access, owner(), ask);
      return { two, again };
    });
    expect(out.again).toMatchObject({
      commit: out.two.commit,
      tree: out.two.tree,
      already: true,
    });
  });

  it("refuses a delete of a file that isn't there as gone, naming it", async () => {
    const r = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      return refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [{ path: "MISSING.md", content: null, base: "f".repeat(40) }],
        }),
      );
    });
    expect(r.status).toBe(409);
    expect(r.type).toBe("gone");
    expect(r.message).toMatch(/MISSING\.md/);
  });

  it("without bases, the tip must be the one the caller read", async () => {
    const r = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      return refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: "e".repeat(40),
          message: "x\n",
          edits: [edit("NOTES.md", "n\n")],
        }),
      );
    });
    expect(r.status).toBe(409);
    expect(r.message).toMatch(/has moved/);
  });

  it("refuses a commit whose rewritten directories hold more than MAX_DIR_ROWS entries, storing nothing", async () => {
    const r = await withCollab(async (base) => {
      const w = world(base);
      const c = await first(w);
      // The engine answers a root as wide as the cap allows, plus one.
      const wide: Rows = Array.from(
        { length: CommitsOps.MAX_DIR_ROWS + 1 },
        (_, i) => ["f" + String(i), 0o100644, "e".repeat(40)],
      );
      w.roots.set(c.commit, wide);
      const out = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: c.commit,
          message: "x\n",
          edits: [edit("NOTES.md", "n\n")],
        }),
      );
      return { out, puts: w.calls.filter((x) => x.startsWith("put")).length };
    });
    expect(r.out.status).toBe(422);
    expect(r.out.message).toMatch(/20001 entries/);
    // Only the first commit's pack was stored.
    expect(r.puts).toBe(1);
  });

  it("marks the hidden packs only for a commit on a parent a clone mayn't reach already", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      const one = await first(w);
      PacksSql.insert(
        sql,
        {
          key: "r1/hidden.pack",
          objects: 1,
          bytes: 100,
          agent: "octo",
          cut: null,
          merged: null,
          hidden: true,
        },
        PacksSql.UNCOUNTED,
        0,
      );
      const marked = () =>
        PacksSql.select(sql).find((p) => p.key === "r1/hidden.pack")?.stray ??
        [];
      // On main's tip: its files and the tip's trees alone.
      await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Edit\n",
        edits: [edit("a.md", "a\n", null)],
      });
      const onTip = marked();
      // At the first commit, which no ref is at any more: what it reaches may be set apart.
      await CommitsOps.commitFiles(w.access, owner(), {
        branch: "side",
        from: one.commit,
        message: "Side\n",
        edits: [edit("b.md", "b\n", null)],
      });
      return { onTip, onOld: marked() };
    });
    expect(out.onTip).toEqual([]);
    expect(out.onOld).toEqual([PacksSql.MOVED_TIP]);
  });

  it("starts a new branch only with from, and from only while it doesn't exist", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const missing = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "docs",
          message: "x\n",
          edits: [edit("a.md", "a\n", null)],
        }),
      );
      const made = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "docs",
        from: "main",
        message: "Docs\n",
        edits: [edit("a.md", "a\n", null)],
      });
      const again = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "docs",
          from: "main",
          message: "x\n",
          edits: [edit("b.md", "b\n", null)],
        }),
      );
      return { one, missing, made, again, docs: tipOf(w.access, "docs") };
    });
    expect(out.missing.status).toBe(404);
    expect(out.made.old).toBeNull();
    expect(out.docs).toBe(out.made.commit);
    expect(out.again.status).toBe(422);
  });

  it("starts a path-limited caller's branch at a commit accepted here, never at any other", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      // A commit the repository holds that only a proposal names.
      const proposed = "7".repeat(40);
      w.roots.set(proposed, w.roots.get(one.commit) ?? []);
      const start = (branch: string, from: string, scopes?: PathScope[]) =>
        CommitsOps.commitFiles(w.access, owner(scopes), {
          branch,
          from,
          message: "Docs\n",
          edits: [edit("docs/a.md", "a\n", null)],
        });
      const docs = [{ source: "helper's grant", paths: ["docs/"] }];
      return {
        refused: await refused(start("a", proposed, docs)),
        a: tipOf(w.access, "a"),
        tip: (await start("b", one.commit, docs)).old,
        named: (await start("c", "main", docs)).old,
        unlimited: (await start("d", proposed)).old,
      };
    });
    expect(out.refused.status).toBe(403);
    expect(out.refused.message).toMatch(/start at a branch/);
    expect(out.a).toBeUndefined();
    expect([out.tip, out.named, out.unlimited]).toEqual([null, null, null]);
  });

  it("answers 404 when from names no branch, as docs/api/code.md says", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      return refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "nowhere",
          from: "no-such-branch",
          message: "x\n",
          edits: [edit("a.md", "a\n", null)],
        }),
      );
    });
    expect(out.status).toBe(404);
    expect(out.message).toBe("from: no branch no-such-branch");
  });

  it("starts no branch at a commit only another repository of the network has", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const other = "6".repeat(40);
      w.roots.set(other, w.roots.get(one.commit) ?? []);
      w.strangers.add(other);
      const start = (from: string) =>
        refused(
          CommitsOps.commitFiles(w.access, owner(), {
            branch: "x",
            from,
            message: "x\n",
            edits: [edit("a.md", "a\n", null)],
          }),
        );
      const none = "5".repeat(40);
      return [
        (await start(other)).message.replace(other, "ID"),
        (await start(none)).message.replace(none, "ID"),
      ];
    });
    expect(out).toEqual(["from: no commit ID here", "from: no commit ID here"]);
  });

  it("a push that lands during the put makes the pack garbage and builds again on the new tip", async () => {
    const out = await withCollab(async (base) => {
      let w: World | undefined;
      let raced = false;
      w = world(base, () => {
        if (raced || w === undefined) return;
        raced = true;
        // Someone else's commit lands on main while this one's pack is stored: same tree, new id.
        const tip = tipOf(w.access) ?? "";
        const other = "9".repeat(40);
        w.roots.set(other, w.roots.get(tip) ?? []);
        w.access.context.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
          other,
        );
      });
      const one = await first(w);
      raced = false;
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Edit\n",
        edits: [edit("README.md", "# web 2\n", one.blobs["README.md"])],
      });
      return {
        two,
        puts: w.calls.filter((c) => c.startsWith("put")).length,
        garbage: w.access.context.sql
          .exec<{ reason: string }>("SELECT reason FROM pack_garbage")
          .toArray()
          .map((r) => r.reason),
      };
    });
    expect(out.two.old).toBe("9".repeat(40));
    // The first commit's put, the lost try's, and the one that landed.
    expect(out.puts).toBe(3);
    expect(out.garbage).toContain("branch moved");
  });

  it.each([
    {
      failures: 1,
      says: "once is stored on a second try, under a key of its own",
    },
    {
      failures: 9,
      says: "at all commits nothing, and its writer hears that sending it again is safe",
    },
  ])(
    "a pack that can't be stored $says (githost/githost#951)",
    async ({ failures }) => {
      const out = await withCollab(async (base) => {
        let left = 0;
        const w = world(base, () => {
          if (left === 0) return;
          left -= 1;
          // As engine-client.ts hands on what the engine's Worker answers when R2 refuses the put.
          throw new HttpError({ status: 500, message: "Internal error" });
        });
        const one = await first(w);
        left = failures;
        const before = w.calls.length;
        const ask = CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "Edit\n",
          edits: [edit("README.md", "# web 2\n", one.blobs["README.md"])],
        });
        const two = failures === 1 ? await ask : await refused(ask);
        return {
          one,
          two,
          tip: tipOf(w.access),
          puts: w.calls.slice(before).filter((c) => c.startsWith("put ")),
          garbage: w.access.context.sql
            .exec<{ key: string }>("SELECT key FROM pack_garbage")
            .toArray()
            .map((g) => "put " + g.key),
          settles: settles(w.access),
        };
      });
      expect(out.puts).toHaveLength(2);
      expect(new Set(out.puts).size).toBe(2);
      expect(out.garbage).toContain(out.puts[0]);
      if ("commit" in out.two) {
        expect(failures).toBe(1);
        expect(out.tip).toBe(out.two.commit);
        expect(out.garbage).not.toContain(out.puts[1]);
        return;
      }
      expect(failures).toBeGreaterThan(1);
      expect(out.two).toEqual({
        status: 503,
        type: "unavailable",
        message:
          "githost couldn't store this just now, so nothing was committed. It's safe to send it again",
      });
      expect(out.tip).toBe(out.one.commit);
      expect(out.garbage).toContain(out.puts[1]);
      expect(out.settles.settling).toBeGreaterThan(0);
    },
  );

  it("stops when its receive expired between two tries, whose reservation went with it", async () => {
    const out = await withCollab(async (base) => {
      let w: World | undefined;
      let racing = false;
      w = world(base, () => {
        if (!racing || w === undefined) return;
        racing = false;
        // The branch moves, so this try is lost, and before the next one its receive expires.
        const tip = tipOf(w.access) ?? "";
        const other = "9".repeat(40);
        w.roots.set(other, w.roots.get(tip) ?? []);
        const { sql } = w.access.context;
        sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
          other,
        );
        sql.exec("DELETE FROM receives");
      });
      const one = await first(w);
      const count = () =>
        w.access.context.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM packs")
          .one().n;
      const packs = count();
      racing = true;
      const lost = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "Edit\n",
          edits: [edit("README.md", "# web 2\n", one.blobs["README.md"])],
        }),
      );
      return {
        lost,
        stored: count() === packs,
        puts: w.calls.filter((c) => c.startsWith("put")).length,
      };
    });
    expect(out.lost).toEqual({
      status: 409,
      type: "conflict",
      message: "this took too long; try it again",
    });
    // Nothing of it was stored, so nothing went uncounted: the first commit's put, and the lost try's.
    expect(out.stored).toBe(true);
    expect(out.puts).toBe(2);
  });

  it.each([
    { hooks: false, puts: 3 },
    { hooks: true, puts: 2 },
  ])(
    "gives up on a branch other pushes keep moving, saying so, within its calls (push hooks: $hooks)",
    async ({ hooks, puts }) => {
      const out = await withCollab(async (base) => {
        let w: World | undefined;
        let racing = false;
        let n = 0;
        w = world(base, () => {
          if (!racing || w === undefined) return;
          const other = String(n++).repeat(40);
          w.roots.set(other, w.roots.get(tipOf(w.access) ?? "") ?? []);
          w.access.context.sql.exec(
            "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
            other,
          );
        });
        await first(w);
        if (hooks)
          PushHooksSql.writeMods(
            w.access.context.sql,
            {
              ref: "refs/heads/main",
              mods: [
                {
                  file: "triage.ts",
                  bundle: "e".repeat(40),
                  permissions: null,
                  hooks: [
                    {
                      name: "triage/any",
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
            Date.now(),
          );
        const judged: string[] = [];
        const engine = w.access.context.ports.engine;
        const access: Repo.ContextAccess = {
          ...w.access,
          context: {
            ...w.access.context,
            ports: {
              ...w.access.context.ports,
              hooks: {
                fetch: async (url) => {
                  judged.push(new URL(url).pathname);
                  return {
                    ok: true,
                    status: 200,
                    json: async () => [
                      {
                        ran: true,
                        ms: 1,
                        result: [
                          {
                            ref: "refs/heads/main",
                            verdict: null,
                            runs: [],
                            logs: [],
                          },
                        ],
                      },
                    ],
                  };
                },
              },
              engine: {
                ...engine,
                code<T>(
                  g: CodeGranted,
                  action: CodeAction,
                  params: Engine.Params,
                ) {
                  if (action !== "push-hooks")
                    return engine.code<T>(g, action, params);
                  judged.push(action);
                  return Promise.resolve({
                    ok: true,
                    value: {
                      refs: [
                        {
                          ref: "refs/heads/main",
                          changes: [{ path: "NOTES.md", status: "A", m: [0] }],
                        },
                      ],
                    },
                  } as Engine.Answer<T>);
                },
              },
            },
          },
        };
        racing = true;
        const before = { calls: w.calls.length, tenant: w.tenant.length };
        const lost = await refused(
          CommitsOps.commitFiles(access, owner(), {
            branch: "main",
            message: "Notes\n",
            edits: [edit("NOTES.md", "n\n", null)],
          }),
        );
        const calls = w.calls.slice(before.calls);
        return {
          lost,
          puts: calls.filter((c) => c.startsWith("put")).length,
          judged,
          all: calls.length + judged.length + w.tenant.length - before.tenant,
          settles: settles(access),
        };
      });
      expect(out.lost).toEqual({
        status: 409,
        type: "conflict",
        message:
          "other pushes to main kept arriving first, so nothing was committed; try again",
      });
      expect(out.puts).toBe(puts);
      expect(out.judged).toEqual(
        hooks
          ? ["push-hooks", "/pre-receive", "push-hooks", "/pre-receive"]
          : [],
      );
      expect(out.all).toBeLessThanOrEqual(CommitsOps.COMMIT_CALLS);
      // Nothing is kept of it: the payer's reservation is settled at 0.
      expect(out.settles.settling).toBeGreaterThan(0);
    },
  );

  it("lands every one of many commits to different files that arrive at once, each on the last", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const readme = one.blobs["README.md"];
      if (readme === undefined) throw new Error("no README.md");
      // Each commit's root, noted for the engine once it lands: the README and the files before it.
      const rows: Rows = [["README.md", 0o100644, readme]];
      const landed = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const path = `n${String(i)}.md`;
          const c = await CommitsOps.commitFiles(w.access, owner(), {
            branch: "main",
            message: "Add " + path + "\n",
            edits: [edit(path, String(i) + "\n", null)],
          });
          const blob = c.blobs[path];
          if (blob === undefined) throw new Error("no blob for " + path);
          rows.push([path, 0o100644, blob]);
          w.roots.set(
            c.commit,
            rows.toSorted((a, b) => a[0].localeCompare(b[0])),
          );
          return c;
        }),
      );
      return { one, landed, tip: tipOf(w.access) };
    });
    // A chain: each on the one before it, from the first commit to the tip.
    const byOld = new Map(out.landed.map((c) => [c.old, c]));
    let at: string | null = out.one.commit;
    for (let i = 0; i < 8; i++) at = byOld.get(at)?.commit ?? null;
    expect(at).toBe(out.tip);
  });

  it("refuses a path-limited caller's file outside its grant, and a bad request, before anything is called", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const outside = await refused(
        CommitsOps.commitFiles(
          w.access,
          owner([{ source: "helper's grant", paths: ["docs/"] }]),
          {
            branch: "main",
            expect: null,
            message: "x\n",
            edits: [edit("src/x.ts", "x\n")],
          },
        ),
      );
      const dotdot = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [edit("../x", "x\n")],
        }),
      );
      const twice = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [edit("a", "1"), edit("a", "2")],
        }),
      );
      return { outside, dotdot, twice, calls: w.calls, tenant: w.tenant };
    });
    expect(out.outside.status).toBe(403);
    expect(out.outside.message).toMatch(/src\/x\.ts/);
    expect(out.dotdot.status).toBe(422);
    expect(out.twice.status).toBe(422);
    expect(out.calls).toEqual([]);
    expect(out.tenant).toEqual([]);
  });

  it("refuses a token without workflows: write each path that runs with secrets, before anything is called, naming what it takes", async () => {
    const lacking = heldScope("workflows", "this token");
    const out = await withCollab(async (base) => {
      const w = world(base);
      const told: (readonly [number, unknown, unknown])[] = [];
      for (const path of [
        ".github/workflows/x.yml",
        ".githost/workflows/x.yml",
        ".githost/register.ts",
      ])
        try {
          await CommitsOps.commitFiles(w.access, owner([lacking]), {
            branch: "main",
            expect: null,
            message: "x\n",
            edits: [edit("src/a.ts", "a\n"), edit(path, "x\n")],
          });
          told.push([200, null, null]);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          told.push([error.status, error.code, error.accepted]);
        }
      return { told, calls: w.calls, tenant: w.tenant };
    });
    expect(out.told).toEqual([
      [403, "token_limit", "workflows=write"],
      [403, "token_limit", "workflows=write"],
      [403, "token_limit", "workflows=write"],
    ]);
    expect(out.calls).toEqual([]);
    expect(out.tenant).toEqual([]);
  });

  it("reads the body: one of content, contentBase64 or delete, and a default message", () => {
    const req = parseCommit(
      {
        branch: "main",
        edits: [
          { path: "a.txt", content: "hi" },
          { path: "b.bin", contentBase64: btoa("\u0000\u0001") },
          { path: "c.txt", delete: true, base: "a".repeat(40) },
        ],
      },
      () => "trunk",
    );
    expect(req.message).toBe("Edit 3 files\n");
    expect(req.edits.map((e) => e.content?.length ?? null)).toEqual([
      2,
      2,
      null,
    ]);
    expect(req.edits[2]?.base).toBe("a".repeat(40));
    expect(() =>
      parseCommit(
        {
          branch: "main",
          edits: [{ path: "a", content: "x", delete: true }],
        },
        () => "trunk",
      ),
    ).toThrow(/exactly one/);
    expect(
      parseCommit({ edits: [{ path: "a", content: "x" }] }, () => "trunk")
        .branch,
    ).toBe("trunk");
    expect(() => parseCommit({ branch: "", edits: [] }, () => "trunk")).toThrow(
      /branch must be/,
    );
  });

  it("takes the id a staged file is given, in the upload's path and in a commit's edit", () => {
    const id = PacksSql.receiveId(Date.now() + 86_400_000);
    expect(ownsCommitsPath("POST", "/commits/staged/" + id)).toBe(true);
    expect(
      parseCommit({ edits: [{ path: "a", staged: id }] }, () => "trunk")
        .edits[0]?.staged,
    ).toBe(id);
    for (const other of [crypto.randomUUID(), id + "0", "x" + id.slice(1)]) {
      expect(ownsCommitsPath("POST", "/commits/staged/" + other)).toBe(false);
      expect(() =>
        parseCommit({ edits: [{ path: "a", staged: other }] }, () => "trunk"),
      ).toThrow(/an uploaded file's id/);
    }
  });
});

describe("POST /commits/file: two people with one file open", () => {
  const b64 = (t: string): string => btoa(t);

  /** README.md as `one`, opened by both; then the other person's edit lands. */
  async function opened(base: Repo.ContextAccess, theirs: string | null) {
    const w = world(base);
    const one = await first(w);
    const blob = one.blobs["README.md"];
    if (blob === undefined) throw new Error("no blob for README.md");
    const two = await CommitsOps.commitFiles(w.access, owner(), {
      branch: "main",
      message: "Theirs\n",
      edits: [
        edit("README.md", theirs, blob),
        ...(theirs === null ? [edit("KEPT.md", "kept\n", null)] : []),
      ],
    });
    const now = two.blobs["README.md"];
    if (theirs !== null && now !== undefined) {
      w.roots.set(two.commit, [["README.md", 0o100644, now]]);
      w.files.set(two.commit + ":README.md", {
        oid: now,
        mode: "100644",
        text: enc.encode(theirs),
      });
    } else {
      const kept = two.blobs["KEPT.md"];
      if (kept === undefined) throw new Error("no blob for KEPT.md");
      w.roots.set(two.commit, [["KEPT.md", 0o100644, kept]]);
    }
    return { w, blob, two, now };
  }
  const save = (
    content: string,
    base: string | null,
    more: Partial<Commits.Save> = {},
  ): Commits.Save => ({
    branch: "main",
    path: "README.md",
    base,
    content: enc.encode(content),
    message: "Mine\n",
    ...more,
  });

  it("edits to different lines both land, merged under a grant that lists the other's pack", async () => {
    const out = await withCollab(async (base) => {
      const { w, blob, two, now } = await opened(base, "# web\ntheirs\n");
      w.merges.push({ merged: b64("mine\n# web\ntheirs\n") });
      // Its costliest: read, merged with the edit that landed since, and committed.
      let saved: Commits.Saved | undefined;
      const used = await rowsIn(base.context.sql, async () => {
        saved = await CommitsSave.saveFile(
          w.access,
          owner(),
          save("mine\n# web\n", blob),
        );
      });
      if (saved === undefined) throw new Error("not saved");
      const puts = w.calls
        .filter((c) => c.startsWith("put "))
        .map((c) => c.slice(4));
      return {
        saved,
        used,
        blob,
        now,
        puts,
        asked: w.merged,
        theirs: two.commit,
        tip: tipOf(w.access),
      };
    });
    expect(out.saved).toMatchObject({ saved: true, merged: true });
    const rows = declared(COMMITS_ROUTES, "POST", "/commits/file");
    expect(out.used.read).toBeLessThanOrEqual(rows.read);
    expect(out.used.written).toBeLessThanOrEqual(rows.written);
    if (!out.saved.saved) throw new Error("not saved");
    expect(out.tip).toBe(out.saved.commit);
    expect(out.saved.blob).toBe(
      await objectOid("blob", enc.encode("mine\n# web\ntheirs\n")),
    );
    expect(out.asked).toHaveLength(1);
    expect(out.asked[0]?.params).toMatchObject({
      base: out.blob,
      theirs: out.now,
      ours: b64("mine\n# web\n"),
      // The base came from a browser: never read back unless this repository reaches it, or it's
      // the file's own text in its branch's history.
      readable: expect.anything() as unknown,
      at: { commit: out.theirs, path: "README.md" },
    });
    expect(out.asked[0]?.keys).toContain(out.puts[1]);
  });

  it("a commit the caller names vouches for no history: it may be one they can't read", async () => {
    const asked = await withCollab(async (base) => {
      const { w, blob, two } = await opened(base, "# theirs\n");
      w.merges.push({ merged: b64("# merged\n") });
      await CommitsSave.saveFile(
        w.access,
        owner(),
        save("# mine\n", blob, { branch: "new", from: two.commit }),
      );
      return w.merged;
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.params).not.toHaveProperty("at");
  });

  it("edits to the same lines write nothing, and answer both edits", async () => {
    const out = await withCollab(async (base) => {
      const { w, blob, two, now } = await opened(base, "# theirs\n");
      const passage = {
        line: 1,
        draftLine: 1,
        draftLines: 1,
        base: "# web\n",
        theirs: "# theirs\n",
        ours: "# mine\n",
      };
      w.merges.push({ draft: b64("# mine\n"), passages: [passage] });
      const saved = await CommitsSave.saveFile(
        w.access,
        owner(),
        save("# mine\n", blob),
      );
      return { saved, passage, now, theirs: two.commit, tip: tipOf(w.access) };
    });
    expect(out.tip).toBe(out.theirs);
    expect(out.saved).toEqual({
      saved: false,
      path: "README.md",
      reason: "changed",
      current: { blob: out.now, content: "# theirs\n" },
      draft: "# mine\n",
      passages: [out.passage],
    });
  });

  it("a file deleted while it was open, or no longer text, hands the text back and says which", async () => {
    const gone = await withCollab(async (base) => {
      const { w, blob, two } = await opened(base, null);
      const saved = await CommitsSave.saveFile(
        w.access,
        owner(),
        save("# mine\n", blob),
      );
      return { saved, same: tipOf(w.access) === two.commit };
    });
    expect(gone.same).toBe(true);
    expect(gone.saved).toMatchObject({
      saved: false,
      reason: "gone",
      current: null,
      draft: "# mine\n",
    });
    const binary = await withCollab(async (base) => {
      const { w, blob, two, now } = await opened(base, "# theirs\n");
      if (now === undefined) throw new Error("no blob");
      w.files.set(two.commit + ":README.md", {
        oid: now,
        mode: "100644",
        text: Uint8Array.of(0xff, 0xfe),
      });
      return CommitsSave.saveFile(w.access, owner(), save("# mine\n", blob));
    });
    expect(binary).toMatchObject({ saved: false, reason: "binary" });
  });

  it("a rename moves the file, and never lands on another one", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const blob = one.blobs["README.md"];
      if (blob === undefined) throw new Error("no blob for README.md");
      const other = "c".repeat(40);
      w.roots.set(one.commit, [
        ["README.md", 0o100755, blob],
        ["TAKEN.md", 0o100644, other],
      ]);
      w.files.set(one.commit + ":README.md", {
        oid: blob,
        mode: "100755",
        text: enc.encode("# web\n"),
      });
      const onto = await refused(
        CommitsSave.saveFile(
          w.access,
          owner(),
          save("# web\n", blob, { path: "TAKEN.md", was: "README.md" }),
        ),
      );
      const still = tipOf(w.access) === one.commit;
      w.roots.set(one.commit, [["README.md", 0o100755, blob]]);
      const saved = await CommitsSave.saveFile(
        w.access,
        owner(),
        save("# web\n", blob, { path: "run.sh", was: "README.md" }),
      );
      return { onto, still, saved };
    });
    expect(out.onto).toMatchObject({ status: 409, type: "exists" });
    expect(out.still).toBe(true);
    expect(out.saved).toMatchObject({ saved: true, path: "run.sh" });
  });
});
