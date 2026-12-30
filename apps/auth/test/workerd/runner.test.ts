// Runners beyond their fixtures: a registered runner's credential to its seal, which carries only
// its row's values; removal stopping it at once; the cap; an organization's owners and members; a
// pick weighing load, and refusing a caller acting for another agent; and each route's calls counted
// against its row in routes.ts.
import type { CannotStart } from "@githost/lib/cannot-start";
import { reads } from "@githost/directory/d1";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { getAuthClaims, importIssuerKeys } from "@githost/lib/claims";
import {
  applyD1Migrations,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, inject, it, vi } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as AccountSql from "../../src/account/account-sql.ts";
import type { Env } from "../../src/cloudflare.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Credential from "../../src/credential/credential.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import * as RunnerList from "../../src/release/runner-list.ts";
import * as Runner from "../../src/runner/runner.ts";
import * as JoinOps from "../../src/join/join-ops.ts";
import * as PlaceSql from "../../src/place/place-sql.ts";
import * as RunnerOps from "../../src/runner/runner-ops.ts";
import * as LetIn from "../../src/runner/let-in.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { RUNNER_FIXTURES } from "../fixtures/runner.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  joinComputer,
  keeps,
  makeWorld,
  principalSeal,
  sentTo,
  serviceSeal,
  stubOf,
} from "./replay.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";

/** The world: the organization, its first owner the person (who owns the agent), and a stranger. */
async function world(): Promise<void> {
  await makeWorld(RUNNER_FIXTURES.joinOrg);
  const made = await construct("stranger");
  if (made.status !== 201) throw new Error(await made.text());
}

const seal = (as: FixtureAccount): Promise<string> =>
  principalSeal(as, "session");

/** A call to one of the world's Accounts with `bearer`, answered as status and JSON. */
async function call(
  account: FixtureAccount,
  bearer: string,
  method: string,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: ACCOUNTS[account] }),
  ).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + bearer,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** The ids of a GET /runners answer's runners, in order. */
function idsOf(list: unknown): unknown[] {
  const runners = field(list, "runners");
  if (!Array.isArray(runners)) throw new Error("no runners");
  return runners.map((r: unknown) => field(r, "id"));
}

function field(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null)
    throw new Error("not an object: " + JSON.stringify(value));
  return Reflect.get(value, name);
}

/** Add a computer to `account` as `as`, with a code: its id and credential. */
const register = (
  account: FixtureAccount,
  as: FixtureAccount,
  name = "laptop",
): Promise<{ id: string; token: string }> => joinComputer(account, as, name);

/** Open a runner's seal as repo, its audience, would. */
async function openAsRepo(text: string): Promise<unknown> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", { headers: { Authorization: "Bearer " + text } }),
    { keys, self: "repo" },
  );
  return opened?.claims;
}

function inAccount<R>(
  account: FixtureAccount,
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(
    env.AccountDomain.getByName(
      Account.objectName({ accountId: ACCOUNTS[account] }),
    ),
    async (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext(
        reads(env.directory),
        reads(env.signin),
      );
      if (context === undefined) throw new Error("not constructed");
      return await run(context);
    },
  );
}

/** The runner/removed messages queued at `account`, their payloads in order. */
function removedQueued(account: FixtureAccount): Promise<unknown[]> {
  return inAccount(account, (context) =>
    context.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'runner/removed' ORDER BY messageId",
      )
      .toArray()
      .map((r): unknown => JSON.parse(r.payload)),
  );
}

/** `namespace`, its objects answering every fetch with `status`. */
function answering(
  namespace: DurableObjectNamespace,
  status: number,
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return () =>
              Promise.resolve(
                Response.json({ type: "not-found", message: "No" }, { status }),
              );
          },
        });
    },
  });
}

describe("a runner's credential", () => {
  it("verifies to a seal for repo naming its runner, its owner and its one queue", async () => {
    await world();
    const { id, token } = await register("person", "person");
    expect(token).toMatch(/^ghn_[A-Za-z0-9_-]{43}\.1\.101$/);
    const answer = await call("person", token, "POST", "/runner/verify", null);
    expect(answer.status).toBe(200);
    expect(field(answer.body, "runner")).toBe(id);
    expect(field(answer.body, "ownerId")).toBe(ACCOUNTS.person);
    const sealText = field(answer.body, "seal");
    if (typeof sealText !== "string") throw new Error("no seal");
    expect(await openAsRepo(sealText)).toEqual({
      kind: "runner",
      runner: id,
      owner: ACCOUNTS.person,
      queues: [id],
    });
  });

  it("carries only its row's values, whatever the request names", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const answer = await call("person", token, "POST", "/runner/verify", {
      queues: [id, "r-other"],
      owner: ACCOUNTS.stranger,
      runner: "r-other",
    });
    expect(answer.status).toBe(200);
    const sealText = field(answer.body, "seal");
    if (typeof sealText !== "string") throw new Error("no seal");
    expect(await openAsRepo(sealText)).toEqual({
      kind: "runner",
      runner: id,
      owner: ACCOUNTS.person,
      queues: [id],
    });
  });

  it("an organization's names the organization as owner, not the owner who registered it", async () => {
    await world();
    const { id, token } = await register("org", "person");
    const answer = await call("org", token, "POST", "/runner/verify", null);
    expect(answer.body).toMatchObject({ runner: id, ownerId: ACCOUNTS.org });
  });

  it("stops at once when its runner is removed", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const removed = await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(removed.status).toBe(204);
    const answer = await call("person", token, "POST", "/runner/verify", null);
    expect(answer).toEqual({
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    });
  });

  it("goes by the name its owner gives it, which its queue is told and the log records", async () => {
    await world();
    const { id } = await register("person", "person", "ip-10-2-41-7");
    const { id: other } = await register("person", "person", "laptop");
    // Its queue is still on the last release at first, which has no such route: it's told again.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("r" + id),
      async (_instance, state) => {
        await state.storage.put("answers:PUT /name", [
          { status: 404, body: { type: "not_found", message: "Not Found" } },
          { status: 404, body: { type: "not_found", message: "Not Found" } },
        ]);
      },
    );
    const rename = async (of: string, name: unknown) =>
      await call("person", await seal("person"), "PATCH", "/runners/" + of, {
        name,
      });
    const named = await rename(id, "  Studio\u202e  Mac ");
    expect(named).toMatchObject({
      status: 200,
      body: { id, name: "Studio Mac", callsItself: "ip-10-2-41-7" },
    });
    // The same again changes nothing.
    expect((await rename(id, "Studio Mac")).status).toBe(200);
    // Renamed again, what it calls itself stays.
    expect((await rename(id, "Studio")).body).toMatchObject({
      name: "Studio",
      callsItself: "ip-10-2-41-7",
    });
    const renames = await inAccount("person", (context) =>
      context.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-name' ORDER BY seq",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.entry)),
    );
    expect(renames).toMatchObject([
      {
        on: { kind: "computer", id },
        before: { name: "ip-10-2-41-7" },
        after: { name: "Studio Mac" },
      },
      { before: { name: "Studio Mac" }, after: { name: "Studio" } },
    ]);
    // A start names a computer by its name, so none is another's, githost's own, or nothing.
    for (const name of [
      "studio",
      "GitHost",
      "codespaces",
      " ",
      7,
      "x".repeat(101),
    ])
      expect((await rename(other, name)).status, String(name)).toBe(422);
    // Nobody else's to name, and not once it's removed.
    expect(
      (
        await call(
          "person",
          await seal("stranger"),
          "PATCH",
          "/runners/" + id,
          { name: "Mine" },
        )
      ).status,
    ).toBe(403);
    // The object's own alarm may have it already.
    await vi.waitFor(async () => {
      await inAccount("person", (context) => {
        context.sql.exec(
          "UPDATE actor_queue SET scheduled = ? WHERE type = 'runner/renamed'",
          Date.now() - 1,
        );
      });
      await runDurableObjectAlarm(stubOf("person"));
      const waiting = await inAccount("person", (context) =>
        context.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'runner/renamed'")
          .toArray(),
      );
      expect(waiting).toEqual([]);
    });
    const told = (await sentTo(env.RunnerQueueDomain, "r" + id)).filter(
      (s) => s.path === "/name",
    );
    expect(told.at(-1)).toMatchObject({
      method: "PUT",
      body: { name: "Studio" },
    });
    expect(
      await openAsRepo((told[0]?.authorization ?? "").replace("Bearer ", "")),
    ).toMatchObject({
      kind: "service",
      purpose: "runner-renamed",
      acting: { kind: "for", id: ACCOUNTS.person },
    });
    await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect((await rename(id, "Gone")).status).toBe(404);
  });

  it("updates its githost-runner when whoever added it says so, and nobody else (githost#1177)", async () => {
    await world();
    const { id } = await register("person", "person", "studio");
    const update = async (token: string): Promise<number> =>
      (await call("person", token, "POST", `/runners/${id}/update`, null))
        .status;
    const asked = async () =>
      (await sentTo(env.RunnerQueueDomain, "r" + id)).filter(
        (s) => s.path === "/update",
      );
    for (const token of [
      await seal("stranger"),
      await seal("agent"),
      await principalSeal("person", "fine-grained"),
    ])
      expect(await update(token)).toBe(403);
    expect(await asked()).toEqual([]);
    // The computer can't now: its queue's word goes back as it is, and the log has nothing.
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("r" + id),
      async (_instance, state) => {
        await state.storage.put("answers:POST /update", [
          { status: 409, body: { type: "offline", message: "Not connected" } },
        ]);
      },
    );
    const logged = async () =>
      await inAccount("person", (context) =>
        context.sql
          .exec<{ entry: string }>(
            "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-update'",
          )
          .toArray()
          .map((r): unknown => JSON.parse(r.entry)),
      );
    expect(await update(await seal("person"))).toBe(409);
    expect(await logged()).toEqual([]);
    expect(await update(await seal("person"))).toBe(204);
    expect(await logged()).toMatchObject([
      { on: { kind: "computer", id }, after: { name: "studio" } },
    ]);
    const told = await asked();
    // It says to update, and not to what.
    expect(told.at(-1)?.body ?? null).toBeNull();
    expect(
      await openAsRepo((told[0]?.authorization ?? "").replace("Bearer ", "")),
    ).toMatchObject({
      kind: "service",
      purpose: "runner-update",
      acting: { kind: "for", id: ACCOUNTS.person },
    });
  });

  it("is removed with its queue's revoke queued once, which auth sends on its runner-removed seal", async () => {
    await world();
    const { id } = await register("person", "person");
    const removed = await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(removed.status).toBe(204);
    expect(await removedQueued("person")).toEqual([
      { type: "runner/removed", runnerId: id },
    ]);
    // Removed again: no such runner, and nothing more queued.
    const again = await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(again.status).toBe(404);
    expect(await removedQueued("person")).toHaveLength(1);
    await runDurableObjectAlarm(stubOf("person"));
    const sent = await sentTo(env.RunnerQueueDomain, "r" + id);
    // The queue made when the computer joined, then its revoke.
    expect(sent.map((s) => s.method + " " + s.path)).toEqual([
      "POST /",
      "POST /revoke",
    ]);
    expect(
      await openAsRepo((sent[1]?.authorization ?? "").replace("Bearer ", "")),
    ).toMatchObject({
      kind: "service",
      purpose: "runner-removed",
      acting: { kind: "for", id: ACCOUNTS.person },
    });
    expect(await removedQueued("person")).toEqual([]);
  });

  it("auth closes a removed computer's queue until it's closed: a revoke that fails is tried again", async () => {
    await world();
    const { id } = await register("org", "person");
    await runInDurableObject(
      env.RunnerQueueDomain.getByName("r" + id),
      async (_instance, state) => {
        await state.storage.put("revokeDown", true);
      },
    );
    const removed = await call(
      "org",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(removed.status).toBe(204);
    await runDurableObjectAlarm(stubOf("org"));
    // The queue answered 503: its successor waits with backoff.
    const waiting = await inAccount("org", (context) =>
      context.sql
        .exec<{ payload: string; scheduled: number }>(
          "SELECT payload, scheduled FROM actor_queue WHERE type = 'runner/removed'",
        )
        .toArray(),
    );
    expect(waiting.map((r): unknown => JSON.parse(r.payload))).toEqual([
      { type: "runner/removed", runnerId: id, attempt: 1 },
    ]);
    expect(waiting[0]?.scheduled ?? 0).toBeGreaterThan(Date.now());
    await inAccount("org", (context) => {
      context.sql.exec(
        "UPDATE actor_queue SET scheduled = ? WHERE type = 'runner/removed'",
        Date.now() - 1,
      );
    });
    await runDurableObjectAlarm(stubOf("org"));
    const sent = await sentTo(env.RunnerQueueDomain, "r" + id);
    // The queue made when the computer joined, then the revoke that failed and the one that closed it.
    expect(sent.map((s) => s.method + " " + s.path)).toEqual([
      "POST /",
      "POST /revoke",
      "POST /revoke",
    ]);
    expect(
      await openAsRepo((sent[2]?.authorization ?? "").replace("Bearer ", "")),
    ).toMatchObject({
      purpose: "runner-removed",
      acting: { kind: "for", id: ACCOUNTS.org },
    });
    expect(await removedQueued("org")).toEqual([]);
  });

  it("closes its queue harmlessly when the message runs twice, and lets go of a queue that isn't there", async () => {
    await world();
    const { id } = await register("person", "person");
    await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    await inAccount("person", async (context) => {
      context.sql.exec("DELETE FROM actor_queue WHERE type = 'runner/removed'");
      const message = { type: "runner/removed" as const, runnerId: id };
      await RunnerOps.closeQueue(context, message);
      await RunnerOps.closeQueue(context, message);
    });
    expect(
      (await sentTo(env.RunnerQueueDomain, "r" + id)).map((s) => s.path),
    ).toEqual(["/", "/revoke", "/revoke"]);
    expect(await removedQueued("person")).toEqual([]);
    // A 404 (no queue there) has nothing to close: nothing is tried again.
    await inAccount("person", async (context) => {
      await RunnerOps.closeQueue(
        {
          ...context,
          env: {
            ...context.env,
            RunnerQueueDomain: answering(context.env.RunnerQueueDomain, 404),
          },
        },
        { type: "runner/removed", runnerId: id },
      );
    });
    expect(await removedQueued("person")).toEqual([]);
  });

  it("is refused at another account, its tail changed to that account's id", async () => {
    await world();
    const { token } = await register("person", "person");
    const swapped = token.replace(/\.\d+$/, "." + String(ACCOUNTS.stranger));
    const answer = await call(
      "stranger",
      swapped,
      "POST",
      "/runner/verify",
      null,
    );
    expect(answer.status).toBe(401);
    const strangers = await inAccount("stranger", (context) =>
      RunnerSql.listLive(context.sql, ACCOUNTS.stranger),
    );
    expect(strangers).toEqual([]);
  });

  it("is added and removed by the person in an app they connected, which is them (githost#583)", async () => {
    await world();
    const chat = await principalSeal("person", "session", true);
    const made = await call("person", chat, "POST", "/joins", null);
    expect(made.status).toBe(201);
    const { id } = await register("person", "person");
    expect(
      (await call("person", chat, "DELETE", "/runners/" + id, null)).status,
    ).toBeLessThan(300);
  });

  it("is added by the person signed in, and removed by a full credential, never a fine-grained token", async () => {
    await world();
    const narrow = await principalSeal("person", "fine-grained");
    const made = await call("person", narrow, "POST", "/joins", null);
    expect(made.status).toBe(403);
    const { id } = await register("person", "person");
    for (const [method, path, body] of [
      ["DELETE", "/runners/" + id, null],
    ] as const)
      expect((await call("person", narrow, method, path, body)).status).toBe(
        403,
      );
  });

  it("changes no runner and picks none once its owner retired", async () => {
    await world();
    const { id } = await register("person", "person");
    await inAccount("person", (context) => {
      AccountSql.update(context.sql, {
        accountId: ACCOUNTS.person,
        retiredAt: Date.now(),
      });
    });
    const removed = await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(removed.status).toBe(403);
  });

  for (const field of ["revokedAt", "retiredAt"] as const)
    it(`is refused once its owner is ${field === "revokedAt" ? "revoked" : "retired"}`, async () => {
      await world();
      const { token } = await register("person", "person");
      await inAccount("person", (context) => {
        AccountSql.update(context.sql, {
          accountId: ACCOUNTS.person,
          [field]: Date.now(),
        });
      });
      const answer = await call(
        "person",
        token,
        "POST",
        "/runner/verify",
        null,
      );
      expect(answer.status).toBe(401);
    });

  it("is touched once a minute at most", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const ref = { accountId: ACCOUNTS.person, id };
    await call("person", token, "POST", "/runner/verify", null);
    const first = await inAccount("person", (c) =>
      RunnerSql.select(c.sql, ref),
    );
    await call("person", token, "POST", "/runner/verify", null);
    const second = await inAccount("person", (c) =>
      RunnerSql.select(c.sql, ref),
    );
    expect(first?.lastUsedAt).toEqual(expect.any(Number));
    expect(second?.lastUsedAt).toBe(first?.lastUsedAt);
    expect(Runner.SEEN_MS).toBe(60_000);
  });

  it("is touched once an hour at most while its socket is open, and once a minute when it's not", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const ref = { accountId: ACCOUNTS.person, id };
    const lastUsed = async (): Promise<number | null | undefined> =>
      (await inAccount("person", (c) => RunnerSql.select(c.sql, ref)))
        ?.lastUsedAt;
    /** Its last use `ago` and its socket open or closed, then a call: whether the call was written. */
    const touches = async (ago: number, open: boolean): Promise<boolean> => {
      const was = Date.now() - ago;
      await inAccount("person", (c) => {
        const runner = RunnerSql.select(c.sql, ref);
        if (runner === undefined) throw new Error("no runner");
        RunnerSql.touch(c.sql, runner, was);
        RunnerSql.link(c.sql, ref, { online: open, at: Date.now() });
      });
      const seal = await call("person", token, "POST", "/runner/verify", null);
      expect(seal.status).toBe(200);
      return (await lastUsed()) !== was;
    };
    expect(await touches(Runner.SEEN_MS + 1000, true)).toBe(false);
    expect(await touches(Credential.TOUCH_MS + 1000, true)).toBe(true);
    expect(await touches(Runner.SEEN_MS + 1000, false)).toBe(true);
  });

  it("is kept only as its hash", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const row = await inAccount("person", (c) =>
      RunnerSql.select(c.sql, { accountId: ACCOUNTS.person, id }),
    );
    expect(row?.hash).toBe(await Credential.hash(token));
    expect(JSON.stringify(row)).not.toContain(token.slice(4, 47));
  });
});

describe("a runner removing itself", () => {
  /** The runner's row, removed or not. */
  const rowOf = (account: FixtureAccount, id: string) =>
    inAccount(account, (c) =>
      RunnerSql.select(c.sql, { accountId: ACCOUNTS[account], id }),
    );

  const verify = async (
    account: FixtureAccount,
    token: string,
  ): Promise<number> =>
    (await call(account, token, "POST", "/runner/verify", null)).status;

  it("answers 204, then the one 401, and is recorded as removed by itself", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const left = await call("person", token, "POST", "/runner/leave", null);
    expect(left).toEqual({ status: 204, body: null });
    expect(await rowOf("person", id)).toMatchObject({
      revokedAt: expect.any(Number) as number,
      revokedBy: "self",
    });
    const again = await call("person", token, "POST", "/runner/leave", null);
    expect(again).toEqual({
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    });
    expect(await verify("person", token)).toBe(401);
    // Its queue is closed as after the owner's removal, once: the refused second call queues nothing.
    expect(await removedQueued("person")).toEqual([
      { type: "runner/removed", runnerId: id },
    ]);
  });

  it("is recorded as removed by its owner when the owner removes it", async () => {
    await world();
    const { id } = await register("person", "person");
    await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + id,
      null,
    );
    expect(await rowOf("person", id)).toMatchObject({
      revokedAt: expect.any(Number) as number,
      revokedBy: "owner",
    });
  });

  it("lists a computer removed in the last 30 days apart, with who removed it, and none older", async () => {
    await world();
    const left = await register("person", "person", "left-box");
    const kept = await register("person", "person", "kept-box");
    const old = await register("person", "person", "old-box");
    const owner = await seal("person");
    await call("person", left.token, "POST", "/runner/leave", null);
    await call("person", owner, "DELETE", "/runners/" + old.id, null);
    // Removed 31 days ago.
    await inAccount("person", (c) =>
      c.sql.exec(
        "UPDATE Runner SET revokedAt = ? WHERE id = ?",
        Date.now() - 31 * 24 * 60 * 60 * 1000,
        old.id,
      ),
    );
    const list = await call("person", owner, "GET", "/runners", null);
    expect(list.status).toBe(200);
    const body = list.body as {
      runners: { id: string }[];
      removed: { id: string; revokedBy: string; revokedAt: number }[];
    };
    expect(body.runners.map((r) => r.id)).toEqual([kept.id]);
    expect(body.removed).toEqual([
      expect.objectContaining({
        id: left.id,
        revokedBy: "self",
        revokedAt: expect.any(Number) as number,
      }),
    ]);
  });

  it("ends only its own runner, whatever the request names", async () => {
    await world();
    const a = await register("person", "person", "a-box");
    const b = await register("person", "person", "b-box");
    const left = await call("person", a.token, "POST", "/runner/leave", {
      id: b.id,
      runner: b.id,
    });
    expect(left.status).toBe(204);
    expect((await rowOf("person", a.id))?.revokedBy).toBe("self");
    expect(await rowOf("person", b.id)).toMatchObject({
      revokedAt: null,
      revokedBy: null,
    });
    expect(await verify("person", b.token)).toBe(200);
  });

  it("does nothing to another account's runner with its tail changed to that account's id", async () => {
    await world();
    const a = await register("person", "person");
    const b = await register("stranger", "stranger");
    const swapped = a.token.replace(/\.\d+$/, "." + String(ACCOUNTS.stranger));
    const left = await call("stranger", swapped, "POST", "/runner/leave", null);
    expect(left.status).toBe(401);
    expect((await rowOf("stranger", b.id))?.revokedAt).toBeNull();
    expect((await rowOf("person", a.id))?.revokedAt).toBeNull();
    expect(await verify("stranger", b.token)).toBe(200);
    expect(await verify("person", a.token)).toBe(200);
  });

  it("refuses a credential one character off, changing nothing", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const at = 10;
    const off =
      token.slice(0, at) +
      (token[at] === "A" ? "B" : "A") +
      token.slice(at + 1);
    expect(off).not.toBe(token);
    const left = await call("person", off, "POST", "/runner/leave", null);
    expect(left).toEqual({
      status: 401,
      body: { type: "bad_credentials", message: "Bad credentials" },
    });
    expect((await rowOf("person", id))?.revokedAt).toBeNull();
    expect(await verify("person", token)).toBe(200);
  });

  it("takes no person's sign-in in place of the credential", async () => {
    await world();
    const { id } = await register("person", "person");
    const left = await call(
      "person",
      await seal("person"),
      "POST",
      "/runner/leave",
      null,
    );
    expect(left.status).toBe(401);
    expect((await rowOf("person", id))?.revokedAt).toBeNull();
  });

  for (const field of ["revokedAt", "retiredAt"] as const)
    it(`is refused once its owner is ${field === "revokedAt" ? "revoked" : "retired"}, changing nothing`, async () => {
      await world();
      const { id, token } = await register("person", "person");
      await inAccount("person", (context) => {
        AccountSql.update(context.sql, {
          accountId: ACCOUNTS.person,
          [field]: Date.now(),
        });
      });
      const left = await call("person", token, "POST", "/runner/leave", null);
      expect(left).toEqual({
        status: 401,
        body: { type: "bad_credentials", message: "Bad credentials" },
      });
      expect(await rowOf("person", id)).toMatchObject({
        revokedAt: null,
        revokedBy: null,
      });
    });
});

describe("an account's runners", () => {
  it("lists those not removed, by name, and reads only those", async () => {
    await world();
    const b = await register("person", "person", "b-box");
    const a = await register("person", "person", "a-box");
    const gone = await register("person", "person", "c-box");
    const person = await seal("person");
    await call("person", person, "DELETE", "/runners/" + gone.id, null);
    const list = await call("person", person, "GET", "/runners", null);
    expect(idsOf(list.body)).toEqual([a.id, b.id]);
    const read = await call(
      "person",
      person,
      "GET",
      "/runners/" + gone.id,
      null,
    );
    expect(read.status).toBe(404);
    const again = await call(
      "person",
      person,
      "DELETE",
      "/runners/" + gone.id,
      null,
    );
    expect(again.status).toBe(404);
  });

  it("holds MAX_RUNNERS at most", async () => {
    await world();
    await inAccount("person", (context) => {
      for (let i = 0; i < Runner.MAX_RUNNERS; i++)
        RunnerSql.insert(context.sql, {
          accountId: ACCOUNTS.person,
          id: "full" + String(i),
          name: "n" + String(i),
          kind: "local",
          capacity: 1,
          hash: "h" + String(i),
          agentId: null,
          createdBy: ACCOUNTS.person,
        });
    });
    const answer = await call(
      "person",
      await seal("person"),
      "POST",
      "/joins",
      null,
    );
    expect(answer.status).toBe(422);
    expect(field(answer.body, "type")).toBe("too_many_runners");
  });

  it("are no agent's: an agent adds none at its owner", async () => {
    await world();
    const agent = await seal("agent");
    const atOwner = await call("person", agent, "POST", "/joins", null);
    expect(atOwner.status).toBe(403);
  });

  it("at an organization: its owners change them, its members read them, others neither", async () => {
    await world();
    const { id } = await register("org", "person");
    const stranger = await seal("stranger");
    expect((await call("org", stranger, "GET", "/runners", null)).status).toBe(
      403,
    );
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        await state.storage.put("members", [ACCOUNTS.stranger]);
      },
    );
    const list = await call("org", stranger, "GET", "/runners", null);
    expect(list.status).toBe(200);
    expect(idsOf(list.body)).toEqual([id]);
    // Where its key was found is for those who can end it: an owner, not any member.
    await runInDurableObject(stubOf("org"), (_instance, state) =>
      RunnerSql.setKeyFound(
        state.storage.sql,
        { accountId: ACCOUNTS.org, id },
        { at: 1, where: "in a push to acme/atlas", kept: true },
      ),
    );
    const one = async (as: string): Promise<unknown> =>
      field(
        (await call("org", as, "GET", "/runners/" + id, null)).body,
        "keyFound",
      );
    expect(await one(stranger)).toBeNull();
    expect(await one(await seal("person"))).toEqual({
      at: 1,
      where: "in a push to acme/atlas",
      kept: true,
    });
    expect((await call("org", stranger, "POST", "/joins", null)).status).toBe(
      403,
    );
    expect(
      (await call("org", stranger, "DELETE", "/runners/" + id, null)).status,
    ).toBe(403);
  });

  it("at an organization: whoever registered a computer adds to its list, whatever their role; an owner only removes", async () => {
    await world();
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        await state.storage.put("members", [ACCOUNTS.stranger]);
      },
    );
    // Registered by someone who's a member now, not an owner.
    await inAccount("org", (context) => {
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.org,
        id: "0123456789abcdef",
        name: "rack",
        kind: "local",
        capacity: 4,
        hash: "h-rack",
        agentId: null,
        createdBy: ACCOUNTS.stranger,
        createdAt: Date.now(),
      });
    });
    const path = "/runners/0123456789abcdef/allowed/" + String(ACCOUNTS.agent);
    expect(
      (await call("org", await seal("person"), "PUT", path, null)).status,
    ).toBe(403);
    const added = await call("org", await seal("stranger"), "PUT", path, null);
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      allowed: [{ allowedId: ACCOUNTS.agent }],
    });
    expect(
      (await call("org", await seal("stranger"), "DELETE", path, null)).body,
    ).toMatchObject({ allowed: [] });
    await call("org", await seal("stranger"), "PUT", path, null);
    const removed = await call(
      "org",
      await seal("person"),
      "DELETE",
      path,
      null,
    );
    expect(removed.body).toMatchObject({ allowed: [] });
  });

  it("at an organization: only whoever added a computer updates it, neither another member nor an owner (githost#1177)", async () => {
    await world();
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        await state.storage.put("members", [ACCOUNTS.stranger]);
      },
    );
    // person owns the organization, and stranger is a member: a computer of each.
    const owners = await register("org", "person");
    const members = "0123456789abcdef";
    await inAccount("org", (context) => {
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.org,
        id: members,
        name: "rack",
        kind: "local",
        capacity: 4,
        hash: "h-rack",
        agentId: null,
        createdBy: ACCOUNTS.stranger,
        createdAt: Date.now(),
      });
    });
    const update = async (as: "person" | "stranger", id: string) =>
      (
        await call(
          "org",
          await seal(as),
          "POST",
          "/runners/" + id + "/update",
          null,
        )
      ).status;
    const asked = async (id: string) =>
      (await sentTo(env.RunnerQueueDomain, "r" + id)).filter(
        (s) => s.path === "/update",
      ).length;
    const logged = async () =>
      await inAccount(
        "org",
        (context) =>
          context.sql
            .exec(
              "SELECT 1 FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-update'",
            )
            .toArray().length,
      );
    expect(await update("stranger", owners.id)).toBe(403);
    expect(await update("person", members)).toBe(403);
    expect([await asked(owners.id), await asked(members)]).toEqual([0, 0]);
    expect(await logged()).toBe(0);
    expect(await update("stranger", members)).toBe(204);
    expect(await update("person", owners.id)).toBe(204);
    expect([await asked(owners.id), await asked(members)]).toEqual([1, 1]);
    expect(await logged()).toBe(2);
  });
});

describe("a computer that keeps githost-runner up to date by itself (githost#1182)", () => {
  type Who = "person" | "org";
  const keep = async (at: Who, token: string, id: string, on: unknown) =>
    (await call(at, token, "PUT", `/runners/${id}/keep-updated`, { on }))
      .status;
  const kept = async (at: Who, id: string): Promise<unknown> =>
    field(
      (await call(at, await seal("person"), "GET", `/runners/${id}`, null))
        .body,
      "keepUpdated",
    );
  const logged = async (at: Who) =>
    await inAccount(at, (context) =>
      context.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-keep-updated' ORDER BY rowid",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.entry)),
    );
  /** The stranger's computer at the organization, where they're a member and the person is an owner. */
  async function members(): Promise<string> {
    const id = "0123456789abcdef";
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        await state.storage.put("members", [ACCOUNTS.stranger]);
      },
    );
    await inAccount("org", (context) => {
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.org,
        id,
        name: "rack",
        kind: "local",
        capacity: 4,
        hash: "h-rack",
        agentId: null,
        createdBy: ACCOUNTS.stranger,
        createdAt: Date.now(),
      });
    });
    return id;
  }

  it("is turned on and off by whoever added it, as the person", async () => {
    await world();
    const { id } = await register("person", "person", "studio");
    expect(await kept("person", id)).toBeNull();
    for (const token of [
      await seal("stranger"),
      await seal("agent"),
      // An administrator of the site didn't add it either.
      await seal("admin"),
      await principalSeal("person", "fine-grained"),
    ])
      expect(await keep("person", token, id, true)).toBe(403);
    const person = await seal("person");
    expect(await keep("person", person, id, "yes")).toBe(422);
    expect(await keep("person", person, "fedcba9876543210", true)).toBe(404);
    expect(await kept("person", id)).toBeNull();
    expect(await logged("person")).toEqual([]);

    expect(await keep("person", person, id, true)).toBe(204);
    expect(await kept("person", id)).toMatchObject({ by: ACCOUNTS.person });
    // Said again, it changes nothing, and the log has it once.
    expect(await keep("person", person, id, true)).toBe(204);
    expect(await logged("person")).toMatchObject([
      { on: { kind: "computer", id }, before: null, after: { name: "studio" } },
    ]);
    // What couldn't turn it on can't turn it off.
    for (const token of [
      await seal("agent"),
      await principalSeal("person", "fine-grained"),
    ])
      expect(await keep("person", token, id, false)).toBe(403);
    expect(await keep("person", person, id, false)).toBe(204);
    expect(await kept("person", id)).toBeNull();
    expect((await logged("person")).at(-1)).toMatchObject({
      before: { name: "studio" },
      after: null,
    });
  });

  it("starts off on a computer that left and was added again, under the same name", async () => {
    await world();
    const first = await register("person", "person", "studio");
    const person = await seal("person");
    expect(await keep("person", person, first.id, true)).toBe(204);
    expect(
      (await call("person", first.token, "POST", "/runner/leave", null)).status,
    ).toBe(204);
    const again = await register("person", "person", "studio");
    expect(again.id).not.toBe(first.id);
    expect(await kept("person", again.id)).toBeNull();
    // Nothing of the one that left stays behind.
    expect(
      await inAccount("person", (context) =>
        context.sql.exec("SELECT * FROM RunnerKeepUpdated").toArray(),
      ),
    ).toEqual([]);
  });

  it("isn't for an owner of the organization to turn on, nor for whoever may start agents there, but an owner may turn it off", async () => {
    await world();
    const id = await members();
    const [adder, owner] = [await seal("stranger"), await seal("person")];
    expect(
      (
        await call(
          "org",
          adder,
          "PUT",
          `/runners/${id}/allowed/${String(ACCOUNTS.person)}`,
          null,
        )
      ).status,
    ).toBe(200);
    expect(await keep("org", owner, id, true)).toBe(403);
    expect(await kept("org", id)).toBeNull();
    expect(await keep("org", adder, id, true)).toBe(204);
    expect(await kept("org", id)).toMatchObject({ by: ACCOUNTS.stranger });
    expect(await keep("org", owner, id, false)).toBe(204);
    expect(await kept("org", id)).toBeNull();
    // The log names the owner who turned it off, not the member who had turned it on.
    expect(await logged("org")).toMatchObject([
      { by: { id: ACCOUNTS.stranger }, after: { name: "rack" } },
      { by: { id: ACCOUNTS.person }, before: { name: "rack" } },
    ]);
    // Whoever added it, a plain member, turns off what they turned on.
    expect(await keep("org", adder, id, true)).toBe(204);
    expect(await keep("org", adder, id, false)).toBe(204);
    expect(await kept("org", id)).toBeNull();
    // A member who didn't add a computer changes nothing about it.
    const owners = await register("org", "person");
    expect(await keep("org", owner, owners.id, true)).toBe(204);
    expect(await keep("org", adder, owners.id, false)).toBe(403);
    expect(await kept("org", owners.id)).toMatchObject({ by: ACCOUNTS.person });
  });

  const TARGET = "aarch64-apple-darwin.tar.gz";
  const ask = async (at: Who, credential: string, body: unknown) =>
    await call(at, credential, "POST", "/runner/next-version", body);

  /** The signed list as githost has kept it: each version, first seen so long ago. */
  async function listed(
    now: number,
    versions: Readonly<Record<string, number>>,
    readAt = now,
  ): Promise<void> {
    await applyD1Migrations(env.signin, inject("signinMigrations"));
    const entries = Object.keys(versions).map((version, i) => ({
      version,
      commit: "c".repeat(40),
      formula: "f".repeat(64),
      files: Object.fromEntries(
        RunnerList.TARGETS.map((t, n) => [
          RunnerList.archiveOf(version, t),
          `${String(i)}${String(n)}`.repeat(32),
        ]),
      ),
      takenBack: false,
    }));
    // Read back once, for each entry's digest.
    const read = await RunnerList.storedList({
      number: 1,
      digest: "d".repeat(64),
      kept: JSON.stringify({ readAt, seen: [], versions: entries }),
    });
    expect(read.versions).toHaveLength(entries.length);
    const seen = read.versions.map(({ version, digest }) => ({
      version,
      digest,
      at: now - (versions[version] ?? 0),
    }));
    await env.signin
      .prepare(
        "INSERT OR REPLACE INTO runner_list (id, number, digest, kept) VALUES (1, 1, ?, ?)",
      )
      .bind("d".repeat(64), JSON.stringify({ readAt, seen, versions: entries }))
      .run();
  }
  const DAY = RunnerList.WAIT_MS;
  const offers = async (at: Who) =>
    await inAccount(at, (context) =>
      context.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-offered-update' ORDER BY rowid",
        )
        .toArray()
        .map((r): unknown => JSON.parse(r.entry)),
    );

  it("is offered the newest version that has waited, and its own archive's sum, only while it's on", async () => {
    await world();
    const { id, token } = await register("person", "person", "studio");
    const other = await register("person", "person", "attic");
    // Newest first, as it's kept.
    await listed(Date.now(), { "0.9.15": 0, "0.9.14": DAY + 60_000 });
    const asks = { version: "0.9.13", target: TARGET };
    expect(await ask("person", token, asks)).toEqual({
      status: 204,
      body: null,
    });
    const person = await seal("person");
    expect(await keep("person", person, id, true)).toBe(204);
    const offer = { version: "0.9.14", sum: "10".repeat(32) };
    // Its most rows: the first time a version is offered, which goes in the log.
    const count = await countRowsAt("person");
    expect(await ask("person", token, asks)).toEqual({
      status: 200,
      body: offer,
    });
    expectWithinRoute("POST /runner/next-version", count());
    // Another computer of the same person's, asking the same, is asked for by its own credential: it's off there.
    expect((await ask("person", other.token, asks)).status).toBe(204);
    // Asked again, the same; the log has it once, with who turned it on.
    expect((await ask("person", token, asks)).body).toEqual(offer);
    expect(await offers("person")).toMatchObject([
      {
        by: null,
        who: { kind: "account", id: ACCOUNTS.person },
        on: { kind: "computer", id },
        after: { name: "studio", version: "0.9.14" },
      },
    ]);
    // Nothing older or the same, and nothing for a build between two releases.
    for (const version of ["0.9.14", "0.10.0", "0.9.13-dev", ""])
      expect((await ask("person", token, { ...asks, version })).status).toBe(
        204,
      );
    expect(await keep("person", person, id, false)).toBe(204);
    expect((await ask("person", token, asks)).status).toBe(204);
  });

  it("is offered nothing once it's turned off or removed, even while the list is being read", async () => {
    await world();
    const { id, token } = await register("person", "person");
    await listed(Date.now(), { "0.9.14": 2 * DAY });
    const ref = { accountId: ACCOUNTS.person, id };
    /** What it's offered, where `meanwhile` happens as the list's read begins. */
    const askWhile = async (meanwhile: (context: Account.Context) => void) =>
      await inAccount("person", async (context) => {
        RunnerSql.setKeepUpdated(context.sql, ref, {
          by: ACCOUNTS.person,
          at: 1,
        });
        let began = 0;
        const signin = reads({
          withSession: (from) => {
            began++;
            meanwhile(context);
            return env.signin.withSession(from);
          },
        });
        const answer = await RunnerOps.nextVersion(
          {
            context: { ...context, signin },
            caller: { kind: "raw", credential: token },
            rid: "test",
            admitted: { onlyAsAdmin: false, reason: undefined },
          },
          token,
          { version: "0.9.13", target: TARGET },
          Date.now(),
        ).catch((error: unknown) => field(error, "status"));
        expect(began).toBe(1);
        return answer;
      });
    expect(
      await askWhile((c) => {
        RunnerSql.dropKeepUpdated(c.sql, ref);
      }),
    ).toBeUndefined();
    expect(
      await askWhile((c) => {
        RunnerSql.revoke(c.sql, ref, Date.now(), "owner");
      }),
    ).toBe(401);
    expect(await offers("person")).toEqual([]);
  });

  it("is offered nothing from a list read too long ago", async () => {
    await world();
    const { id, token } = await register("person", "person");
    expect(await keep("person", await seal("person"), id, true)).toBe(204);
    const now = Date.now();
    await listed(now, { "0.9.14": 2 * DAY }, now - RunnerList.FRESH_MS - 1000);
    expect(
      (await ask("person", token, { version: "0.9.13", target: TARGET }))
        .status,
    ).toBe(204);
  });

  it("asks with its credential alone, and says nothing else", async () => {
    await world();
    const { id, token } = await register("person", "person");
    const person = await seal("person");
    expect(await keep("person", person, id, true)).toBe(204);
    await listed(Date.now(), { "0.9.14": 2 * DAY });
    const asks = { version: "0.9.13", target: TARGET };
    for (const body of [
      { ...asks, runner: id },
      { ...asks, target: "toString" },
      { ...asks, target: undefined },
      { ...asks, version: 9 },
      { ...asks, version: "9".repeat(65) },
      [],
    ])
      expect((await ask("person", token, body)).status).toBe(422);
    // A person's own sign-in is no computer's credential, and neither is another account's computer's.
    expect((await ask("person", person, asks)).status).not.toBe(200);
    const theirs = await register("org", "person");
    expect((await ask("person", theirs.token, asks)).status).toBe(401);
    expect(await offers("person")).toEqual([]);
    // Removed, it's refused as everywhere.
    await call("person", person, "DELETE", "/runners/" + id, null);
    expect((await ask("person", token, asks)).status).toBe(401);
  });

  it("is offered nothing once whoever turned it on has left the organization", async () => {
    await world();
    const { id, token } = await register("org", "person");
    expect(await keep("org", await seal("person"), id, true)).toBe(204);
    await listed(Date.now(), { "0.9.14": 2 * DAY });
    const asks = { version: "0.9.13", target: TARGET };
    expect((await ask("org", token, asks)).status).toBe(200);
    const gone = await call(
      "org",
      await serviceSeal("auth", "runners-adder-gone", { for: ACCOUNTS.person }),
      "POST",
      "/runners/adder-gone",
      { at: Date.now() },
    );
    expect(gone.status).toBe(204);
    // The object's own alarm may have it already.
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(stubOf("org"));
      expect((await ask("org", token, asks)).status).toBe(401);
    });
    expect(
      await inAccount("org", (context) =>
        context.sql.exec("SELECT * FROM RunnerKeepUpdated").toArray(),
      ),
    ).toEqual([]);
  });
});

describe("pick", () => {
  /** The person's pick for its agent, as auth's session start asks it. */
  async function pick(runner: string | null, forId = ACCOUNTS.agent) {
    return await call(
      "person",
      await serviceSeal("auth", "session", { for: forId }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner, asked: true },
    );
  }

  /** Mark a runner seen `ago` ms ago, and put `live` agents' sessions on it. */
  async function standing(
    id: string,
    ago: number,
    live: number,
  ): Promise<void> {
    await inAccount("person", (context) => {
      const now = Date.now();
      RunnerSql.touch(
        context.sql,
        { accountId: ACCOUNTS.person, id },
        now - ago,
      );
      for (let i = 0; i < live; i++)
        RunnerSql.place(context.sql, {
          accountId: ACCOUNTS.person,
          agentId: 9_000_000 + i + id.length * 1000 + id.charCodeAt(0),
          runnerId: id,
          since: now,
          startedBy: null,
          letIn: null,
        });
    });
  }

  it("goes to another computer when its conversation's is offline, and waits for it when none is on (githost#237)", async () => {
    await world();
    const studio = await register("person", "person", "studio");
    const desk = await register("person", "person", "desk");
    const resume = async () =>
      call(
        "person",
        await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
        "POST",
        "/runners/pick",
        {
          agentId: ACCOUNTS.agent,
          by: ACCOUNTS.person,
          runner: null,
          resumes: studio.id,
        },
      );
    // Its conversation's computer on: it goes on there, whatever else is on.
    await standing(studio.id, 1000, 0);
    await standing(desk.id, 1000, 0);
    expect((await resume()).body).toMatchObject({ id: studio.id });
    expect((await resume()).body).not.toHaveProperty("moved");
    // Off: another that's on and has room, saying why.
    await standing(studio.id, 24 * 60 * 60_000, 0);
    expect((await resume()).body).toMatchObject({
      picked: true,
      id: desk.id,
      online: true,
      moved: "offline",
    });
    // None other on: it waits for the one its conversation is on.
    await standing(desk.id, 24 * 60 * 60_000, 0);
    expect((await resume()).body).toMatchObject({
      id: studio.id,
      online: false,
    });
    expect((await resume()).body).not.toHaveProperty("moved");
  });

  it("takes the online runner with the most room, counting its placed sessions", async () => {
    await world();
    const a = await register("person", "person", "a");
    const b = await register("person", "person", "b");
    await standing(a.id, 1000, 3);
    await standing(b.id, 2000, 1);
    expect((await pick(null)).body).toMatchObject({
      picked: true,
      id: b.id,
      live: 1,
      online: true,
    });
    await inAccount("person", (context) => {
      for (let i = 0; i < 3; i++)
        RunnerSql.unplace(
          context.sql,
          ACCOUNTS.person,
          9_000_000 + i + a.id.length * 1000 + a.id.charCodeAt(0),
        );
    });
    expect((await pick(null)).body).toMatchObject({ id: a.id, live: 0 });
  });

  it("counts the agents its queue says take its places, and those placed there since, but none asleep", async () => {
    await world();
    const { id } = await register("person", "person", "a");
    // Three agents there, before its queue has said: all of them count.
    await standing(id, 1000, 3);
    expect((await pick(null)).body).toMatchObject({ id, live: 3 });
    const at = Date.now() + 1000;
    const say = async (taken: number, when: number): Promise<number> =>
      (
        await call(
          "person",
          await serviceSeal("auth", "runner-queue/moved", {
            for: ACCOUNTS.person,
          }),
          "POST",
          "/runner/said",
          {
            kind: "runner/said",
            ownerId: ACCOUNTS.person,
            runner: id,
            claudeSignedIn: true,
            conditions: [],
            cannotStart: null,
            capacity: 2,
            taken,
            at: when,
          },
        )
      ).status;
    expect(await say(0, at)).toBe(204);
    expect((await pick(null)).body).toMatchObject({ id, live: 0, capacity: 2 });
    // Two started since: they take its room before its queue says so, and aren't counted twice once it has.
    await inAccount("person", (context) => {
      for (const agentId of [9_100_001, 9_100_002])
        RunnerSql.place(context.sql, {
          accountId: ACCOUNTS.person,
          agentId,
          runnerId: id,
          since: at + 1,
          startedBy: null,
          letIn: null,
        });
    });
    expect((await pick(null)).body).toMatchObject({ id, live: 2 });
    expect(await say(2, at + 2)).toBe(204);
    expect((await pick(null)).body).toMatchObject({ id, live: 2 });
    expect(await say(1, at + 3)).toBe(204);
    expect((await pick(null)).body).toMatchObject({ id, live: 1 });
  });

  it("takes the computer whose socket is open over one that only called lately, whatever order it's told in", async () => {
    await world();
    const connected = await register("person", "person", "connected");
    const called = await register("person", "person", "called");
    await standing(connected.id, 24 * 60 * 60_000, 0);
    await standing(called.id, 1000, 1);
    const tell = async (online: boolean, at: number): Promise<number> =>
      (
        await call(
          "person",
          await serviceSeal("auth", "runner-queue/moved", {
            for: ACCOUNTS.person,
          }),
          "POST",
          "/runner/link",
          {
            kind: "runner/link",
            ownerId: ACCOUNTS.person,
            runner: connected.id,
            online,
            at,
          },
        )
      ).status;
    expect((await pick(null)).body).toMatchObject({ id: called.id });
    expect(await tell(true, 20)).toBe(204);
    expect((await pick(null)).body).toMatchObject({
      id: connected.id,
      online: true,
    });
    // An older word, late: it changes nothing.
    expect(await tell(false, 10)).toBe(204);
    expect((await pick(null)).body).toMatchObject({ id: connected.id });
    expect(await tell(false, 30)).toBe(204);
    expect((await pick(null)).body).toMatchObject({ id: called.id });
  });

  it("lists a computer with what it last said of itself, its capacity included, an older word changing nothing", async () => {
    await world();
    const { id } = await register("person", "person", "laptop");
    const tell = async (
      claudeSignedIn: boolean | null,
      conditions: readonly string[],
      at: number,
      capacity = 4,
      cannotStart: CannotStart | null = null,
      version?: string,
    ): Promise<void> => {
      const told = await call(
        "person",
        await serviceSeal("auth", "runner-queue/moved", {
          for: ACCOUNTS.person,
        }),
        "POST",
        "/runner/said",
        {
          kind: "runner/said",
          ownerId: ACCOUNTS.person,
          runner: id,
          claudeSignedIn,
          conditions,
          cannotStart,
          capacity,
          taken: 0,
          version,
          at,
        },
      );
      expect(told.status).toBe(204);
    };
    const listed = async (): Promise<unknown> =>
      (await call("person", await seal("person"), "GET", "/runners", null))
        .body;
    expect(await listed()).toMatchObject({
      runners: [
        { id, claudeSignedIn: null, conditions: [], cannotStart: null },
      ],
    });
    await tell(false, ["Nobody is signed in"], 20);
    const out = {
      runners: [
        { id, claudeSignedIn: false, conditions: ["Nobody is signed in"] },
      ],
    };
    expect(await listed()).toMatchObject(out);
    await tell(true, [], 10);
    expect(await listed()).toMatchObject(out);
    await tell(true, [], 30, 9, "signing-in", "0.9.12");
    expect(await listed()).toMatchObject({
      runners: [
        {
          id,
          claudeSignedIn: true,
          conditions: [],
          capacity: 9,
          cannotStart: "signing-in",
          version: "0.9.12",
        },
      ],
    });
    // A queue on the release before says no version: none is known, rather than one that may be old.
    await tell(true, [], 40, 9);
    expect(await listed()).toMatchObject({ runners: [{ id, version: null }] });
  });

  it("answers a named runner as it stands, and none for one removed, listing those it may start on", async () => {
    await world();
    const a = await register("person", "person", "a");
    const b = await register("person", "person", "b");
    await standing(a.id, 1000, 0);
    expect((await pick(b.id)).body).toMatchObject({
      picked: true,
      id: b.id,
      online: false,
    });
    await call(
      "person",
      await seal("person"),
      "DELETE",
      "/runners/" + b.id,
      null,
    );
    expect((await pick(b.id)).body).toEqual({
      picked: false,
      why: "unknown",
      runners: [{ id: a.id, name: "a" }],
    });
    expect((await pick(null)).body).toMatchObject({ id: a.id });
  });

  it("starts in its person's own codespace by name, and with none named only once they've offered it (program#474)", async () => {
    await world();
    const laptop = await register("person", "person", "laptop");
    const id = "rharbor0123456789";
    const name = Codespace.nameOf("harbor");
    await inAccount("person", (context) => {
      const now = Date.now();
      RunnerSql.insert(context.sql, {
        accountId: ACCOUNTS.person,
        id,
        name,
        kind: "codespace",
        capacity: 2,
        hash: null,
        agentId: null,
        createdBy: ACCOUNTS.person,
        createdAt: now,
      });
      CodespaceSql.insert(
        context.sql,
        {
          id,
          number: Codespace.newNumber(),
          name,
          displayName: "harbor",
          on: null,
          size: "standard-1",
          idleMinutes: 30,
          retentionMinutes: 60,
          standingBy: false,
          key: null,
          madeWith: "signed-in",
          madeWithId: null,
        },
        now,
      );
    });
    const offered = (standingBy: boolean, choice: number) =>
      inAccount("person", (context) => {
        CodespaceSql.setStandingBy(context.sql, id, { standingBy, choice });
      });
    // Listed for its person beside their computers, with what a start form says of it; to nobody else,
    // their own fine-grained token included, and never among the computers.
    const listed = await call(
      "person",
      await seal("person"),
      "GET",
      "/runners",
      null,
    );
    expect(listed.body).toMatchObject({
      codespaces: [
        {
          id,
          name,
          displayName: "harbor",
          capacity: 2,
          live: 0,
          standingBy: false,
          signedIn: null,
        },
      ],
    });
    expect(
      JSON.stringify(Reflect.get(Object(listed.body), "runners")),
    ).not.toContain(id);
    const narrow = await principalSeal("person", "fine-grained");
    const unlisted = await call("person", narrow, "GET", "/runners", null);
    if (unlisted.status === 200)
      expect(unlisted.body).toMatchObject({ codespaces: [] });
    // Named by its person, it's picked though nobody has said agents may work there yet, and asked to come
    // up and stand by, as their "Let agents work here" would: the start waits there for that.
    expect((await pick(name)).body).toMatchObject({ picked: true, id });
    expect(
      await inAccount("person", (context) =>
        CodespaceSql.selectAsk(context.sql, id),
      ),
    ).toMatchObject({ up: true, standing: true });
    await inAccount("person", (context) => {
      context.sql.exec("DELETE FROM CodespaceAsk");
    });
    // Not named, it's passed over while its person hasn't offered it, however much room it has.
    await standing(laptop.id, 24 * 60 * 60_000, 2);
    await standing(id, 1000, 0);
    expect((await pick(null)).body).toMatchObject({ id: laptop.id });
    await offered(true, 1);
    expect((await pick(null)).body).toMatchObject({ id, online: true });
    await offered(false, 2);
    expect((await pick(null)).body).toMatchObject({ id: laptop.id });
    // An agent of theirs that isn't at work in it can't put another there, and isn't told it exists.
    const byAgent = await call(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by: ACCOUNTS.agent, runner: name },
    );
    expect(byAgent.body).toMatchObject({ picked: false, why: "unknown" });
    expect(JSON.stringify(byAgent.body)).not.toContain(id);
    // One at work in it starts helpers beside itself.
    await inAccount("person", (context) => {
      RunnerSql.place(context.sql, {
        accountId: ACCOUNTS.person,
        agentId: ACCOUNTS.agent,
        runnerId: id,
        since: Date.now(),
        startedBy: null,
        letIn: null,
      });
    });
    const beside = await call(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by: ACCOUNTS.agent, runner: name },
    );
    expect(beside.body).toMatchObject({ picked: true, id });
    // Started for somebody else (another's agent mentioning it, say), it goes nowhere of theirs on its own...
    const waker = 987_654;
    expect((await pickBy(waker, null)).body).toMatchObject({
      picked: false,
      why: "not-allowed",
    });
    // ...but once its person chose the codespace for it, it goes back there, whoever wakes it.
    await inAccount("person", (context) => {
      PlaceSql.set(
        context.sql,
        ACCOUNTS.agent,
        { place: "computer", runner: id },
        { id: ACCOUNTS.person, at: Date.now() },
      );
    });
    expect((await pickBy(waker, null)).body).toMatchObject({
      picked: true,
      id,
    });
    // Named by them, it's still nobody else's to know of.
    expect((await pickBy(waker, name)).body).toMatchObject({
      picked: false,
      why: "unknown",
    });
    // Nobody but its person asks it to stand by, an agent at work in it included.
    expect(
      await inAccount("person", (context) =>
        CodespaceSql.selectAsk(context.sql, id),
      ),
    ).toBeUndefined();
    // githost starting it again in its person's name (a wake, going on after a stop, a move) isn't their
    // act just now, so it asks nothing: it waits for them.
    const again = await call(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: null },
    );
    expect(again.body).toMatchObject({ picked: true, id });
    expect(
      await inAccount("person", (context) =>
        CodespaceSql.selectAsk(context.sql, id),
      ),
    ).toBeUndefined();
    // Its person's own start on the place they chose brings it up as much as naming it: no name sent.
    expect((await pick(null)).body).toMatchObject({ picked: true, id });
    expect(
      await inAccount("person", (context) =>
        CodespaceSql.selectAsk(context.sql, id),
      ),
    ).toMatchObject({ up: true, standing: true });
    // Once their access to its repository has ended it doesn't open, so it's no place for a start: not
    // listed, not picked by name or as the place they chose, and nothing asks it up.
    await inAccount("person", (context) => {
      context.sql.exec("DELETE FROM CodespaceAsk");
      context.sql.exec(
        "UPDATE Codespace SET accessEndedAt = 5 WHERE id = ?",
        id,
      );
    });
    const ended = await call(
      "person",
      await seal("person"),
      "GET",
      "/runners",
      null,
    );
    expect(ended.body).toMatchObject({ codespaces: [] });
    // Named, it's refused with why, to the person whose it is (githost#851).
    expect((await pick(name)).body).toMatchObject({
      picked: false,
      why: "shut",
      shut: "access-ended",
    });
    expect(JSON.stringify((await pick(null)).body)).not.toContain(id);
    expect(
      await inAccount("person", (context) =>
        CodespaceSql.selectAsk(context.sql, id),
      ),
    ).toBeUndefined();
  });

  it("takes a computer by its name, in any case, and refuses a name two share, with both ids", async () => {
    await world();
    const studio = await register("person", "person", "Studio laptop");
    expect((await pick("studio LAPTOP")).body).toMatchObject({
      picked: true,
      id: studio.id,
      name: "Studio laptop",
    });
    // An id first: a computer named as another's id is asked for by that id.
    const named = await register("person", "person", studio.id);
    expect((await pick(studio.id)).body).toMatchObject({ id: studio.id });
    expect(named.id).not.toBe(studio.id);
    const twin = await register("person", "person", "studio laptop");
    expect((await pick("Studio laptop")).body).toEqual({
      picked: false,
      why: "ambiguous",
      name: "Studio laptop",
      ids: [studio.id, twin.id].toSorted(),
    });
  });

  it("still takes a renamed computer by what it calls itself, unless another has that name (githost#928)", async () => {
    await world();
    const first = await register("person", "person", "ip-10-2-41-7");
    const rename = async (id: string, name: string) =>
      expect(
        (
          await call(
            "person",
            await seal("person"),
            "PATCH",
            "/runners/" + id,
            { name },
          )
        ).status,
      ).toBe(200);
    await rename(first.id, "Studio");
    for (const name of ["Studio", "IP-10-2-41-7"])
      expect((await pick(name)).body, name).toMatchObject({
        picked: true,
        id: first.id,
        name: "Studio",
      });
    // One whose name it is now comes first.
    const second = await register("person", "person", "ip-10-2-41-7");
    expect((await pick("ip-10-2-41-7")).body).toMatchObject({ id: second.id });
    // Two that only call themselves that: which one has to be said.
    await rename(second.id, "Den");
    expect((await pick("ip-10-2-41-7")).body).toEqual({
      picked: false,
      why: "ambiguous",
      name: "ip-10-2-41-7",
      ids: [first.id, second.id].toSorted(),
    });
  });

  /** The pick for the agent, started by `by`. */
  async function pickBy(by: number, runner: string | null) {
    return await call(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      "POST",
      "/runners/pick",
      { agentId: ACCOUNTS.agent, by, runner },
    );
  }

  const allowed = async (
    as: FixtureAccount,
    method: "GET" | "PUT" | "DELETE",
    id: string,
    who?: number,
  ) =>
    await call(
      "person",
      await seal(as),
      method,
      "/runners/" +
        id +
        "/allowed" +
        (who === undefined ? "" : "/" + String(who)),
      null,
    );

  it("takes on a computer only whoever registered it and those on its list, named or not", async () => {
    await world();
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    const other = ACCOUNTS.agent;
    // The agent starting another, say: not on the list.
    const refused = (await pickBy(other, a.id)).body;
    expect(refused).toMatchObject({ picked: false, why: "not-allowed" });
    expect(refused).toMatchObject({ name: "a", owner: "mona" });
    expect((await pickBy(other, null)).body).toMatchObject({
      why: "not-allowed",
    });
    expect((await pickBy(ACCOUNTS.person, a.id)).body).toMatchObject({
      picked: true,
      id: a.id,
    });

    const added = await allowed("person", "PUT", a.id, other);
    expect(added.status).toBe(200);
    expect(added.body).toMatchObject({
      createdBy: ACCOUNTS.person,
      allowed: [{ allowedId: other, addedBy: ACCOUNTS.person }],
    });
    // Adding twice changes nothing.
    await allowed("person", "PUT", a.id, other);
    expect(
      field((await allowed("person", "GET", a.id)).body, "allowed"),
    ).toHaveLength(1);
    expect((await pickBy(other, a.id)).body).toMatchObject({ picked: true });
    expect((await pickBy(other, null)).body).toMatchObject({ id: a.id });

    // Off the list, it's refused again; each change is in the person's log, and the one that changed nothing isn't.
    expect((await allowed("person", "DELETE", a.id, other)).status).toBe(200);
    expect((await pickBy(other, a.id)).body).toMatchObject({
      why: "not-allowed",
    });
    const changes = await inAccount("person", (context) =>
      context.sql
        .exec<{ entry: string }>(
          "SELECT entry FROM audit_log WHERE json_extract(entry, '$.what') = 'computer-use' ORDER BY seq",
        )
        .toArray()
        .map((row): unknown => JSON.parse(row.entry)),
    );
    const said = {
      by: { kind: "user", id: ACCOUNTS.person },
      through: { kind: "signed-in" },
      who: { kind: "account", id: other },
      on: { kind: "computer", id: a.id },
    };
    expect(changes).toHaveLength(2);
    expect(changes).toMatchObject([
      { ...said, before: null, after: { name: "a" } },
      { ...said, before: { name: "a" }, after: null },
    ]);
  });
  it("says on whose right each agent on it came there, a helper on its starter's, and keeps it (githost#1037)", async () => {
    await world();
    const a = await register("person", "person", "a");
    const [maya, lead, helper] = [654_321, 2 ** 40 + 901, 2 ** 40 + 902];
    await allowed("person", "PUT", a.id, maya);
    const placed = async (agentId: number, startedBy: number | null) =>
      await inAccount("person", (context) => {
        LetIn.place(context.sql, {
          accountId: ACCOUNTS.person,
          agentId,
          runnerId: a.id,
          since: 1,
          startedBy,
        });
      });
    const on = async () =>
      field((await allowed("person", "GET", a.id)).body, "on");
    await placed(lead, maya);
    await placed(helper, lead);
    const both = [
      { agentId: lead, letIn: maya },
      { agentId: helper, letIn: maya },
    ];
    expect(await on()).toEqual(both);
    // Off the list, they're still hers, and the answer that takes her off says so.
    expect(
      field((await allowed("person", "DELETE", a.id, maya)).body, "on"),
    ).toEqual(both);
    // Its starter gone, the helper's next change of state keeps what was known.
    await inAccount("person", (context) => {
      RunnerSql.unplace(context.sql, ACCOUNTS.person, lead);
    });
    await placed(helper, lead);
    expect(await on()).toEqual([{ agentId: helper, letIn: maya }]);
    // Started for somebody else since, it's theirs; by an agent that isn't there, or never told, nobody knows.
    await placed(helper, ACCOUNTS.person);
    expect(await on()).toEqual([{ agentId: helper, letIn: ACCOUNTS.person }]);
    await placed(helper, lead);
    expect(await on()).toEqual([{ agentId: helper, letIn: null }]);
    await placed(helper, null);
    expect(await on()).toEqual([{ agentId: helper, letIn: null }]);
    // Told before the agent that started it was: known once that one is. Two that started each other end somewhere.
    await placed(helper, lead);
    await placed(lead, maya);
    expect(await on()).toEqual(both);
    await inAccount("person", (context) => {
      for (const agent of [lead, helper])
        RunnerSql.unplace(context.sql, ACCOUNTS.person, agent);
    });
    await placed(helper, lead);
    await placed(lead, helper);
    expect(await on()).toEqual([
      { agentId: lead, letIn: null },
      { agentId: helper, letIn: null },
    ]);
  });
  it("counts only the computers the asker may start on when two share a name", async () => {
    await world();
    const a = await register("person", "person", "studio");
    const b = await register("person", "person", "studio");
    const other = ACCOUNTS.agent;
    // Neither is theirs to use: refused as one computer would be, with no ids.
    expect((await pickBy(other, "studio")).body).toEqual({
      picked: false,
      why: "not-allowed",
      name: "studio",
      owner: "mona",
    });
    // One is: nothing left to choose between.
    await allowed("person", "PUT", b.id, other);
    expect((await pickBy(other, "studio")).body).toMatchObject({
      picked: true,
      id: b.id,
    });
    // Both are: which one is theirs to say.
    await allowed("person", "PUT", a.id, other);
    expect((await pickBy(other, "studio")).body).toMatchObject({
      why: "ambiguous",
      ids: [a.id, b.id].toSorted(),
    });
  });
  it("takes githost's own container when it's asked for by name, or says why there's none", async () => {
    await world();
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    // A computer with room is there, and the start still asks for the container.
    expect((await pickBy(ACCOUNTS.person, "githost")).body).toEqual({
      picked: false,
      why: "no-container",
      because: "no-key",
      owner: "mona",
      ownerType: "User",
    });
  });

  it("starts in githost's container on the owner's Codespaces secret alone, and only for an agent it's for", async () => {
    await world();
    const keys = env.KeysDomain.getByName("a" + String(ACCOUNTS.person));
    const answers = (value: object, down = false) =>
      runInDurableObject(keys, async (_instance, state) => {
        await state.storage.put("kept", value);
        await state.storage.put("down", down);
      });
    // Kept for this agent: the container, named or not.
    await answers({ kept: true });
    for (const runner of ["githost", null])
      expect((await pickBy(ACCOUNTS.person, runner)).body).toMatchObject({
        picked: true,
        container: { ownerType: "User" },
      });
    // A resume or a renewal names that container by its id, and is decided the same.
    const own = field(
      (await pickBy(ACCOUNTS.person, "githost")).body,
      "id",
    ) as string;
    expect((await pickBy(ACCOUNTS.person, own)).body).toMatchObject({
      picked: true,
      id: own,
    });
    // Kept, but not for this agent: its first model call would be refused, so the start is, saying which secret.
    await answers({ kept: false, notChosen: "CLAUDE_CODE_OAUTH_TOKEN" });
    for (const runner of ["githost", null, own])
      expect((await pickBy(ACCOUNTS.person, runner)).body).toMatchObject({
        picked: false,
        because: "not-chosen",
        secret: "CLAUDE_CODE_OAUTH_TOKEN",
      });
    // Limited to other hosts: no credential either, and named.
    await answers({ kept: false, elsewhere: "ANTHROPIC_API_KEY" });
    for (const runner of ["githost", null, own])
      expect((await pickBy(ACCOUNTS.person, runner)).body).toMatchObject({
        picked: false,
        because: "elsewhere",
        secret: "ANTHROPIC_API_KEY",
      });
    // With a computer, one not named goes there.
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    expect((await pickBy(ACCOUNTS.person, null)).body).toMatchObject({
      picked: true,
      id: a.id,
      container: null,
    });
    // Not answering isn't "there's no key"; a computer named doesn't ask.
    await answers({ kept: true }, true);
    const away = await pickBy(ACCOUNTS.person, "githost");
    expect(away.status).toBe(503);
    expect(JSON.stringify(away.body)).toContain("couldn't check");
    expect((await pickBy(ACCOUNTS.person, a.id)).body).toMatchObject({
      picked: true,
      id: a.id,
    });
  });

  it("takes a start from an agent whose own session runs on the computer, for helpers beside it", async () => {
    await world();
    const a = await register("person", "person", "a");
    const b = await register("person", "person", "b");
    await standing(a.id, 1000, 0);
    await standing(b.id, 1000, 0);
    // The owner's lead, say, running on a and not on either list, starts a helper.
    const lead = 9_100_001;
    const place = (runnerId: string) =>
      inAccount("person", (context) => {
        RunnerSql.place(context.sql, {
          accountId: ACCOUNTS.person,
          agentId: lead,
          runnerId,
          since: Date.now(),
          startedBy: null,
          letIn: null,
        });
      });
    await place(a.id);
    expect((await pickBy(lead, a.id)).body).toMatchObject({
      picked: true,
      id: a.id,
    });
    // None named goes beside it, though b has as much room; b itself isn't its to start on.
    expect((await pickBy(lead, null)).body).toMatchObject({ id: a.id });
    expect((await pickBy(lead, b.id)).body).toMatchObject({
      why: "not-allowed",
      name: "b",
    });
    // The same owner's agent anywhere else, its own container say, is refused as anyone is.
    await place("container-of-the-lead");
    expect((await pickBy(lead, a.id)).body).toMatchObject({
      picked: false,
      why: "not-allowed",
      name: "a",
      owner: "mona",
    });
    expect((await pickBy(lead, null)).body).toMatchObject({
      why: "not-allowed",
    });
  });

  it("starts an agent's helper beside it though githost could run it, and refuses an agent that names githost", async () => {
    await world();
    const a = await register("person", "person", "a");
    await standing(a.id, 1000, 0);
    const lead = ACCOUNTS.agent + 9;
    await inAccount("person", (context) => {
      RunnerSql.place(context.sql, {
        accountId: ACCOUNTS.person,
        agentId: lead,
        runnerId: a.id,
        since: Date.now(),
        startedBy: null,
        letIn: null,
      });
    });
    await keeps(ACCOUNTS.person);
    for (const runner of [null, a.id])
      expect((await pickBy(lead, runner)).body).toMatchObject({
        picked: true,
        id: a.id,
        container: null,
      });
    // Nobody chose githost, and it spends the owner's money: a person says so, not an agent.
    expect((await pickBy(lead, "githost")).body).toMatchObject({
      picked: false,
      why: "not-there",
      chosen: false,
    });
    expect(
      field((await pickBy(ACCOUNTS.person, "githost")).body, "container"),
    ).not.toBeNull();
  });

  it("lets only the person change their computer's list, and not for whoever registered it", async () => {
    await world();
    const a = await register("person", "person", "a");
    for (const method of ["GET", "PUT", "DELETE"] as const)
      expect(
        (
          await allowed(
            "stranger",
            method,
            a.id,
            method === "GET" ? undefined : ACCOUNTS.stranger,
          )
        ).status,
        method,
      ).toBe(403);
    expect((await allowed("person", "PUT", a.id, ACCOUNTS.person)).status).toBe(
      422,
    );
    expect(
      (await allowed("person", "PUT", "nope", ACCOUNTS.agent)).status,
    ).toBe(404);
  });

  it("refuses a caller acting for another agent than the body's", async () => {
    await world();
    await register("person", "person");
    const answer = await pick(null, ACCOUNTS.stranger);
    expect(answer.status).toBe(403);
  });

  it("refuses a principal: only auth's session start picks", async () => {
    await world();
    const answer = await call(
      "person",
      await seal("person"),
      "POST",
      "/runners/pick",
      {
        agentId: ACCOUNTS.agent,
        runner: null,
      },
    );
    expect(answer.status).toBe(403);
  });
});

// ---- Each route's calls, counted at the bindings, against its row's `subrequests`.

/** The route's ceiling, from the table. */
function ceiling(key: string): number {
  const route = ACCOUNT_ROUTES.find((r) => r.method + " " + r.path === key);
  if (route === undefined) throw new Error("no route " + key);
  return route.subrequests;
}

/** A namespace that counts each object's fetch. */
function counting(
  namespace: DurableObjectNamespace,
  calls: string[],
): DurableObjectNamespace {
  return new Proxy(namespace, {
    get(target, prop): unknown {
      if (prop !== "getByName") {
        const value: unknown = Reflect.get(target, prop);
        return value;
      }
      return (name: string) =>
        new Proxy(target.getByName(name), {
          get(stub, key): unknown {
            if (key !== "fetch") {
              const value: unknown = Reflect.get(stub, key);
              return value;
            }
            return (...args: Parameters<typeof stub.fetch>) => {
              calls.push(name);
              return stub.fetch(...args);
            };
          },
        });
    },
  });
}

/** The caller a bearer makes, as the edge reads it. */
async function callerOf(bearer: string): Promise<Caller> {
  if (bearer.startsWith("gh")) return { kind: "raw", credential: bearer };
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(
    new Request("https://x/", {
      headers: { Authorization: "Bearer " + bearer },
    }),
    { keys, self: "auth" },
  );
  if (opened === undefined) throw new Error("the seal didn't open");
  return { kind: "claims", opened };
}

/** Run an op at an Account as `bearer`, every call it makes to a Domain counted. */
async function counted(
  account: FixtureAccount,
  bearer: string,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
  const caller = await callerOf(bearer);
  await inAccount(account, async (context) => {
    const countedEnv: Env = {
      ...context.env,
      AccountDomain: counting(context.env.AccountDomain, calls),
      TenantDomain: counting(context.env.TenantDomain, calls),
      InboxDomain: counting(context.env.InboxDomain, calls),
      RepoDomain: counting(context.env.RepoDomain, calls),
      RunnerQueueDomain: counting(context.env.RunnerQueueDomain, calls),
      KeysDomain: counting(context.env.KeysDomain, calls),
    };
    await run({
      context: { ...context, env: countedEnv },
      caller,
      rid: "test",
      admitted: { onlyAsAdmin: false, reason: undefined },
    });
  });
  return calls;
}

describe("each route's calls, within its row", () => {
  it("at an organization: the Tenant's whichMembers, once per route", async () => {
    await world();
    const { id } = await register("org", "person");
    const person = await seal("person");
    const tenant = ["t" + String(ACCOUNTS.org)];
    const runs: readonly [string, (a: Account.ContextAccess) => unknown][] = [
      ["POST /joins", (a) => JoinOps.make(a, Date.now())],
      ["GET /runners", (a) => RunnerOps.listRunners(a, Date.now())],
      ["GET /runners/:id", (a) => RunnerOps.getRunner(a, id)],
      [
        "PATCH /runners/:id",
        (a) => RunnerOps.renameRunner(a, id, "Studio", Date.now()),
      ],
      ["DELETE /runners/:id", (a) => RunnerOps.removeRunner(a, id, Date.now())],
    ];
    for (const [key, run] of runs) {
      const calls = await counted("org", person, run);
      expect(calls, key).toEqual(tenant);
      expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
    }
  });

  it("at a person: none", async () => {
    await world();
    const { id } = await register("person", "person");
    const person = await seal("person");
    const runs: readonly [string, (a: Account.ContextAccess) => unknown][] = [
      ["POST /joins", (a) => JoinOps.make(a, Date.now())],
      ["GET /runners", (a) => RunnerOps.listRunners(a, Date.now())],
      ["GET /runners/:id", (a) => RunnerOps.getRunner(a, id)],
      [
        "PATCH /runners/:id",
        (a) => RunnerOps.renameRunner(a, id, "Studio", Date.now()),
      ],
      ["DELETE /runners/:id", (a) => RunnerOps.removeRunner(a, id, Date.now())],
    ];
    for (const [key, run] of runs) {
      const calls = await counted("person", person, run);
      expect(calls, key).toEqual([]);
      expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
    }
  });

  it("POST /runner/verify and /runner/leave: none; POST /runners/pick: the owner's keys object, once", async () => {
    await world();
    const { token } = await register("person", "person");
    const verified = await counted("person", token, (a) =>
      RunnerOps.verifyRunner(a, token, Date.now()),
    );
    expect(verified).toEqual([]);
    expect(verified.length).toBe(ceiling("POST /runner/verify"));
    const { token: leaving } = await register("person", "person", "leaving");
    const left = await counted("person", leaving, (a) =>
      RunnerOps.leaveRunner(a, leaving, Date.now()),
    );
    expect(left).toEqual([]);
    expect(left.length).toBe(ceiling("POST /runner/leave"));
    const picked = await counted(
      "person",
      await serviceSeal("auth", "session", { for: ACCOUNTS.agent }),
      (a) =>
        RunnerOps.pickRunner(
          a,
          { agentId: ACCOUNTS.agent, by: ACCOUNTS.person, runner: "githost" },
          Date.now(),
        ),
    );
    expect(picked).toEqual(["a" + String(ACCOUNTS.person)]);
    // An organization's credential for some repositories takes the rest.
    expect(picked.length).toBeLessThanOrEqual(ceiling("POST /runners/pick"));
  });
});
