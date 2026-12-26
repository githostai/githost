// Making, starting, stopping, changing and deleting codespaces of one's own, at their person's object:
// what's asked first, what's kept, and what each one's queue hears of it.
import type { SqlStorage } from "@cloudflare/workers-types";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { NOBODY } from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type { ImageAsked } from "@githost/lib/devcontainer";
import { gitIdentity } from "@githost/lib/git-identity";
import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import { describe, expect, it } from "vitest";
import {
  codespaceStopPurpose,
  type CodespaceStop,
} from "@githost/lib/codespace-stop";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import * as Codespace from "../../src/codespace/codespace.ts";
import { ACCOUNT_ROUTES, SERVICE_ROUTES } from "../../src/routes.ts";
import { moveOne } from "../../src/session/session-queue.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import {
  mintTunnelToken,
  type TunnelPurpose,
} from "../../src/session/tunnel-token.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  construct,
  makeWorld,
  TOKEN,
  principalSeal,
  rawToken,
  runnerSeal,
  sentTo,
  serviceSeal,
  storeToken,
  stubOf,
  tokenSeal,
} from "./replay.ts";
import { revoke, sealFor } from "./as-person.ts";
import { countRowsAt } from "./rows-at.ts";

const REPO = 31;
const OID = "a".repeat(40);
const DAY = 24 * 60 * 60_000;

const PLAIN: Codespace.Make = {
  displayName: "harbor",
  count: 1,
  repoId: null,
  ref: null,
  devcontainerPath: null,
  setup: false,
  size: "standard-1",
  idleMinutes: 30,
  retentionMinutes: 60,
  standingBy: false,
  key: null,
};
const ON_REPO: Codespace.Make = { ...PLAIN, repoId: REPO, setup: true };

/** What a Tenant past its plan's minutes answers a start with. */
const OVER = {
  message: "person has used 1100 minutes of machine time and CI in December",
  limit: {
    code: "ci_minutes_limit",
    account: "person",
    plan: "free",
    setBy: "plan",
    used: 1100,
    included: 1000,
    refusedAt: 1100,
    until: Date.UTC(2027, 0, 1),
    page: "https://githost.test/settings/billing",
  },
};

/** Set what a stand-in for one of repo's objects answers from here. */
async function set(
  stub: DurableObjectStub,
  values: Readonly<Record<string, unknown>>,
): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    for (const [key, value] of Object.entries(values))
      if (value === undefined) await state.storage.delete(key);
      else await state.storage.put(key, value);
  });
}
const repo = () => env.RepoDomain.getByName("r" + String(REPO));
const tenant = (id: number) => env.TenantDomain.getByName("t" + String(id));
const queueOf = (id: string) => env.RunnerQueueDomain.getByName("r" + id);

/** Each test's own, in its time and not a hook's: a busy machine takes longer than a hook is given. */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["stranger", "admin", "org"] as const) {
    const made = await construct(other);
    if (made.status !== 201 && made.status !== 409)
      throw new Error(await made.text());
  }
  await set(repo(), {
    repoView: {
      repo: {
        visibility: "private",
        tenantId: ACCOUNTS.org,
        defaultBranch: "main",
        parentId: null,
      },
    },
    repoDown: false,
    branches: { main: OID },
  });
}

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function send(
  method: string,
  path: string,
  body: unknown,
  bearer?: string,
): Promise<Answer> {
  const response = await stubOf("person").fetch("https://auth" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization:
        "Bearer " + (bearer ?? (await principalSeal("person", "session"))),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

async function make(body: Codespace.Make): Promise<readonly Codespace.Val[]> {
  const made = await send("POST", "/codespaces", body);
  if (made.status !== 201) throw new Error(JSON.stringify(made));
  return made.body as readonly Codespace.Val[];
}

async function makeOne(body: Codespace.Make = PLAIN): Promise<Codespace.Val> {
  const [one] = await make(body);
  if (one === undefined) throw new Error("none made");
  return one;
}

const sql = <R>(run: (sql: SqlStorage) => R): Promise<R> =>
  runInDurableObject(stubOf("person"), (_i, state) => run(state.storage.sql));

const read = (id: string): Promise<Codespace.Val | undefined> =>
  sql((s) => CodespaceSql.selectById(s, id));

/** The person's queue, run until nothing's due or `max` alarms. */
async function settle(max = 12): Promise<void> {
  for (let i = 0; i < max; i++) {
    const due = await sql(
      (s) =>
        s
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE scheduled <= ?",
            Date.now(),
          )
          .one().n,
    );
    if (due === 0) return;
    await runDurableObjectAlarm(stubOf("person"));
  }
}

/** What one's queue heard, in order. */
const heard = async (id: string): Promise<readonly string[]> =>
  (await sentTo(env.RunnerQueueDomain, "r" + id)).map(
    (s) => s.method + " " + s.path,
  );

const lastPut = async (id: string): Promise<unknown> =>
  (await sentTo(env.RunnerQueueDomain, "r" + id)).findLast(
    (s) => s.method === "PUT",
  )?.body;

/** What one's queue was told of why it was deleted. */
const whyDeleted = async (id: string): Promise<unknown> =>
  (await sentTo(env.RunnerQueueDomain, "r" + id)).findLast(
    (s) => s.path === "/revoke",
  )?.body;

const type = (answer: Answer): unknown =>
  Reflect.get(Object(answer.body), "type");

/** What the audit log has of one, oldest first. */
const logged = (id: string) =>
  sql((s) =>
    s
      .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
      .toArray()
      .filter((row) => row.entry.includes(id))
      .map((row): unknown => JSON.parse(row.entry)),
  );

/** One's machine said this of itself, as repo's queue brings it. */
const machineSays = (
  id: string,
  said: Partial<Codespace.Told>,
): Promise<void> =>
  moveOne(env, {
    kind: "runner/codespace",
    ownerId: ACCOUNTS.person,
    runner: id,
    state: "Available",
    why: null,
    limited: false,
    signedIn: null,
    setup: null,
    standing: { on: false, choice: 0 },
    at: Date.now(),
    ...said,
  });

/** As if their person's last press to start any was a day ago. */
const longAgo = (): Promise<unknown> =>
  sql((s) => s.exec("UPDATE Codespace SET wantedAt = wantedAt - ?", DAY));

describe("making codespaces", () => {
  it("keeps each, asks its queue for its machine, and logs it", async () => {
    await world();
    const made = await make({
      ...ON_REPO,
      count: 2,
      standingBy: true,
      size: "standard-2",
    });
    expect(made.map((c) => c.displayName)).toEqual(["harbor-1", "harbor-2"]);
    await settle();
    for (const c of made) {
      expect(c).toMatchObject({
        state: "Queued",
        standingBy: true,
        on: {
          repoId: REPO,
          ownerId: ACCOUNTS.org,
          ref: "main",
          setupCommit: OID,
        },
      });
      expect(await heard(c.id)).toEqual(["PUT /codespace"]);
      expect(await lastPut(c.id)).toEqual({
        runnerId: c.id,
        ownerId: ACCOUNTS.person,
        name: c.name,
        displayName: c.displayName,
        capacity: 6,
        size: "standard-2",
        idleMinutes: 30,
        start: true,
        locked: false,
        standing: { on: true, choice: 0 },
      });
      expect(await logged(c.id)).toMatchObject([
        { what: "computer", before: null, after: { kind: "codespace" } },
      ]);
    }
  });

  it("calls one exactly what its person typed, twice if they type it twice", async () => {
    await world();
    for (let i = 0; i < 2; i++) {
      const c = await makeOne({
        ...ON_REPO,
        displayName: "low tide",
        numbered: false,
      });
      expect(c.displayName).toBe("low tide");
      expect(c.name).toMatch(/^low-tide-/);
    }
    const two = { ...ON_REPO, numbered: false, count: 2 };
    expect((await send("POST", "/codespaces", two)).status).toBe(422);
  });

  it("runs the image its devcontainer.json names at the chosen ref, as GitHub's do", async () => {
    await world();
    const path = ".devcontainer/devcontainer.json";
    await set(repo(), {
      setup: {
        devcontainer: { path, commit: OID },
        image: "devcontainers/typescript-node",
      },
    });
    const c = await makeOne(ON_REPO);
    expect(c.on).toMatchObject({
      setupCommit: OID,
      devcontainerPath: path,
      image: "devcontainers/typescript-node",
    });
    expect(
      await runInDurableObject(repo(), (_i, state) =>
        state.storage.get("setupAsked"),
      ),
    ).toBe("?commit=" + OID);
    expect(await read(c.id)).toMatchObject({ on: c.on });
    await settle();
    expect(await lastPut(c.id)).toMatchObject({
      image: "devcontainers/typescript-node",
    });
    // Setup left out, as on a stranger's repository: none of it runs, and the image githost built is still its.
    const bare = await makeOne({ ...ON_REPO, setup: false });
    expect(bare.on).toMatchObject({
      setupCommit: null,
      image: "devcontainers/typescript-node",
    });
    // One that names none starts githost's standard image.
    await set(repo(), { setup: null });
    const plain = await makeOne(ON_REPO);
    expect(plain.on).toMatchObject({ devcontainerPath: null, image: null });
    await settle();
    expect(await lastPut(plain.id)).not.toHaveProperty("image");
  });

  it("runs a setup nobody was asked about only where its owner says its files are theirs", async () => {
    await world();
    const path = ".devcontainer/devcontainer.json";
    await set(repo(), { setup: { devcontainer: { path, commit: OID } } });
    const unasked = async () => {
      const { body } = await send(
        "GET",
        "/codespaces/use?repo=" + String(REPO),
        undefined,
      );
      const { on } = await makeOne({ ...ON_REPO, setup: "if-yours" });
      return { body, on };
    };
    const runs = (may: boolean) => ({
      body: { may: true, setupUnasked: may },
      on: { setupCommit: may ? OID : null, devcontainerPath: path },
    });
    expect(await unasked()).toMatchObject(runs(true));
    await set(tenant(ACCOUNTS.org), { yours: false });
    expect(await unasked()).toMatchObject(runs(false));
    // Asked for, it runs there too.
    expect((await makeOne(ON_REPO)).on).toMatchObject({ setupCommit: OID });
  });

  it("says which image its repository asked for, where it runs on the standard one", async () => {
    await world();
    const path = ".devcontainer/devcontainer.json";
    const asks = (imageAsked: ImageAsked, image?: string) =>
      set(repo(), {
        setup: {
          devcontainer: { path, commit: OID },
          imageAsked,
          ...(image === undefined ? {} : { image }),
        },
      });
    // One githost hasn't built.
    await asks({ by: "build" });
    const built = await makeOne(ON_REPO);
    expect(built.imageMissing).toEqual({ by: "build" });
    expect(await read(built.id)).toMatchObject({
      imageMissing: { by: "build" },
    });
    // One it has runs, unless its machine says its deploy lacked it.
    const asked: ImageAsked = {
      by: "image",
      image: "mcr.microsoft.com/devcontainers/go:1",
    };
    await asks(asked, "devcontainers/go");
    const c = await makeOne(ON_REPO);
    expect(c.imageMissing).toBeNull();
    await runInDurableObject(stubOf("person"), (_i, state) => {
      CodespaceSql.setSetup(state.storage.sql, c.id, {
        state: "done",
        imageMissing: true,
      });
    });
    expect(await read(c.id)).toMatchObject({ imageMissing: asked });
    // A repository that asks for none misses none.
    await set(repo(), { setup: null });
    expect((await makeOne(ON_REPO)).imageMissing).toBeNull();
  });

  it("makes no more when the same press is sent again, at once or later", async () => {
    await world();
    const body = { ...ON_REPO, count: 2, key: "press-1" };
    const [one, two] = await Promise.all([make(body), make(body)]);
    const later = await make(body);
    const names = (list: readonly Codespace.Val[]) => list.map((c) => c.name);
    expect(names(two)).toEqual(names(one));
    expect(names(later)).toEqual(names(one));
    expect(await sql((s) => CodespaceSql.countTo(s, 100))).toBe(2);
  });

  it("opens on a repository its person may use codespaces on, and on a branch that's there", async () => {
    await world();
    const refusal = async (body: Codespace.Make): Promise<unknown> =>
      type(await send("POST", "/codespaces", body));
    expect(await refusal({ ...ON_REPO, ref: "mian" })).toBe("no-branch");
    await set(tenant(ACCOUNTS.org), { mayUse: false });
    expect(await refusal(ON_REPO)).toBe("codespaces-off");
    await set(tenant(ACCOUNTS.org), { mayUse: true, useDown: true });
    expect(await refusal(ON_REPO)).toBe("unavailable");
    await set(tenant(ACCOUNTS.org), { useDown: false });
    await set(repo(), { repoDown: true });
    expect(await refusal(ON_REPO)).toBe("unavailable");
    await set(repo(), { repoDown: false, repoView: undefined });
    expect(await refusal(ON_REPO)).toBe("no-repository");
    expect(await sql((s) => CodespaceSql.countTo(s, 100))).toBe(0);
    // An empty repository has a default branch and no commit yet.
    await set(repo(), {
      repoView: { repo: { tenantId: ACCOUNTS.org, defaultBranch: "main" } },
      branches: {},
    });
    expect((await makeOne(ON_REPO)).on).toMatchObject({
      ref: "main",
      setupCommit: null,
    });
  });

  it("says whether its person may before they press, and never takes no answer for one", async () => {
    await world();
    const use = (bearer?: string): Promise<Answer> =>
      send("GET", "/codespaces/use?repo=" + String(REPO), undefined, bearer);
    expect((await use()).body).toEqual({ may: true, setupUnasked: true });
    await set(tenant(ACCOUNTS.org), { mayUse: false });
    expect((await use()).body).toMatchObject({ may: false, why: "off" });
    await set(tenant(ACCOUNTS.org), { mayUse: true, useDown: true });
    expect((await use()).status).toBe(503);
    await set(tenant(ACCOUNTS.org), { useDown: false });
    await set(repo(), { repoView: undefined });
    expect((await use()).body).toEqual({ may: false, why: "no-access" });
    for (const seal of [
      await principalSeal("stranger", "full"),
      await principalSeal("agent", "session"),
      await principalSeal("person", "fine-grained"),
    ])
      expect([401, 403, 404]).toContain((await use(seal)).status);
    expect((await send("GET", "/codespaces/use", undefined)).status).toBe(422);
  });

  it("keeps the token it was made with, and makes none on one that has ended", async () => {
    await world();
    const seal = await sealFor(await rawToken("person", "personal", "person"));
    const maker = () =>
      sql((s) =>
        s
          .exec<{ madeWith: string; madeWithId: string | null }>(
            "SELECT madeWith, madeWithId FROM Codespace",
          )
          .toArray(),
      );
    expect((await send("POST", "/codespaces", PLAIN, seal)).status).toBe(201);
    const token = { madeWith: "token", madeWithId: "t-personal" };
    expect(await maker()).toEqual([token]);
    await revoke("t-personal");
    expect((await send("POST", "/codespaces", PLAIN, seal)).status).toBe(401);
    expect(await maker()).toEqual([token]);
  });

  it("makes none past the month's machine time, or past how many a person keeps", async () => {
    await world();
    await set(tenant(ACCOUNTS.person), { refused: OVER });
    expect(await send("POST", "/codespaces", PLAIN)).toMatchObject({
      status: 403,
      body: { type: "over-limit", message: OVER.message },
    });
    await set(tenant(ACCOUNTS.person), { refused: undefined });
    await make({ ...PLAIN, count: 20 });
    expect(
      await send("POST", "/codespaces", { ...PLAIN, count: 11 }),
    ).toMatchObject({ status: 422, body: { type: "too_many_codespaces" } });
    await make({ ...PLAIN, count: 10 });
    expect(await sql((s) => CodespaceSql.countTo(s, 100))).toBe(30);
  });

  it("takes only what it can read", async () => {
    await world();
    for (const wrong of [
      { ...PLAIN, count: 21 },
      { ...PLAIN, count: 0 },
      { ...PLAIN, displayName: " " },
      { ...PLAIN, displayName: "a\nb" },
      { ...PLAIN, displayName: "x".repeat(49) },
      { ...PLAIN, idleMinutes: 4 },
      { ...PLAIN, retentionMinutes: 43_201 },
      { ...PLAIN, size: "basic" },
      { ...PLAIN, setup: true },
      { ...PLAIN, ref: "main" },
    ])
      expect(
        (await send("POST", "/codespaces", wrong)).status,
        JSON.stringify(wrong),
      ).toBe(422);
  });
});

describe("whose they are to act on", () => {
  it("is their person's alone, by any route", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const before = await read(c.id);
    const names = { names: [c.name] };
    const seals: Readonly<Record<string, string>> = {
      "someone else": await principalSeal("stranger", "full"),
      "a site administrator": await principalSeal("admin", "session"),
      "their own agent": await principalSeal("agent", "session"),
      "a limited token of theirs": await principalSeal(
        "person",
        "fine-grained",
      ),
      "auth's own claim for them": await serviceSeal("auth", "codespace", {
        for: ACCOUNTS.person,
      }),
    };
    for (const [who, seal] of Object.entries(seals))
      for (const [method, path, body] of [
        ["POST", "/codespaces", PLAIN],
        ["PATCH", "/codespaces/" + c.name, { displayName: "mine" }],
        ["POST", "/codespaces/start", names],
        ["POST", "/codespaces/stop", names],
        ["POST", "/codespaces/standing", { ...names, on: true }],
        ["POST", "/codespaces/delete", names],
        ["POST", "/codespaces/told", {}],
      ] as const)
        expect([401, 403, 404], who + ": " + method + " " + path).toContain(
          (await send(method, path, body, seal)).status,
        );
    expect(await read(c.id)).toEqual(before);
    expect(await sql((s) => CodespaceSql.countTo(s, 100))).toBe(1);
    // An app they connected is them (githost#583).
    const chat = await principalSeal("person", "session", true);
    expect(
      (
        await send(
          "PATCH",
          "/codespaces/" + c.name,
          { displayName: "mine" },
          chat,
        )
      ).status,
    ).toBeLessThan(300);
  });

  it("answers for one that isn't theirs as for one that isn't there, beside those that are", async () => {
    await world();
    const c = await makeOne();
    const none = "harbor-" + "0".repeat(16);
    expect(
      (await send("POST", "/codespaces/stop", { names: [none, c.name, "x"] }))
        .body,
    ).toEqual([
      { name: none, done: false, why: "not-found" },
      { name: c.name, done: true },
      { name: "x", done: false, why: "not-found" },
    ]);
  });
});

describe("locked, once the token that made it is revoked", () => {
  /** One made with the person's token and one made signed in, both up with agents let in, and the token revoked. */
  async function locked(): Promise<{
    readonly c: Codespace.Val;
    readonly other: Codespace.Val;
  }> {
    await world();
    const made = await send(
      "POST",
      "/codespaces",
      { ...PLAIN, standingBy: true },
      await tokenSeal("person"),
    );
    const [c] = made.body as readonly Codespace.Val[];
    if (c === undefined) throw new Error(JSON.stringify(made));
    const other = await makeOne({ ...PLAIN, standingBy: true });
    await settle();
    const standing = { on: true, choice: 1 };
    for (const { id } of [c, other]) await machineSays(id, { standing });
    await sql((s) => {
      for (const { id } of [c, other])
        CodespaceSql.insertToken(s, {
          hash: "h-" + id,
          codespaceId: id,
          expiresAt: Date.now() + DAY,
        });
    });
    await revoke(TOKEN);
    return { c, other };
  }
  const opens = async (c: Codespace.Val): Promise<number> =>
    (
      await stubOf("person").fetch(
        `https://auth/codespaces/${c.name}/machine/ls`,
        {
          headers: {
            Authorization:
              "Bearer " + (await principalSeal("person", "session")),
          },
        },
      )
    ).status;

  it("stops, and nothing of it answers but its page, while what they made signed in goes on", async () => {
    const { c, other } = await locked();
    const now = await read(c.id);
    expect(now).toMatchObject({ state: "ShuttingDown", stoppedBy: null });
    expect(now?.locked?.at).toBeGreaterThan(Date.now() - 60_000);
    expect(now?.locked).toMatchObject({ why: "token", stood: true });
    expect(now?.locked).not.toMatchObject({ token: "" });
    expect(await read(other.id)).toMatchObject({
      state: "Available",
      locked: null,
    });
    const has = (id: string) =>
      sql((s) => CodespaceSql.selectToken(s, "h-" + id));
    expect(await has(c.id)).toBeUndefined();
    expect(await has(other.id)).toBeDefined();
    await settle();
    expect((await heard(c.id)).slice(-2)).toEqual([
      "PUT /codespace",
      "POST /machine/down",
    ]);
    // Its agents may not work there; and it isn't brought up.
    expect(await lastPut(c.id)).toMatchObject({
      locked: true,
      press: false,
      start: false,
    });
    expect(await opens(c)).toBe(409);
    // Nor by what `gh codespace ssh` asks first, which says where to start it.
    const asked = await send(
      "GET",
      "/codespaces/" + c.name + "?internal=1",
      undefined,
    );
    expect(asked.status).toBe(409);
    expect(asked.body).toMatchObject({ type: "locked" });
    expect(String(Reflect.get(Object(asked.body), "message"))).toContain(
      "/codespaces/" + c.name,
    );
    expect(await opens(other)).toBe(204);
    // Its person still reads it, and why.
    expect(
      (await send("GET", "/codespaces/" + c.name, undefined)).body,
    ).toMatchObject({ locked: { at: now?.locked?.at } });
  });

  it("isn't started by the token that was revoked", async () => {
    const { c } = await locked();
    await settle();
    const body = { names: [c.name], evenIfLocked: true };
    const seal = await principalSeal(
      "person",
      "full",
      false,
      null,
      null,
      false,
      TOKEN,
    );
    expect((await send("POST", "/codespaces/start", body, seal)).status).toBe(
      401,
    );
    expect((await read(c.id))?.locked).not.toBeNull();
  });

  it("comes up only as its person says to start it, locked as it is", async () => {
    const { c } = await locked();
    await settle();
    await machineSays(c.id, { state: "Shutdown" });
    const before = await heard(c.id);
    const refused = [{ name: c.name, done: false, why: "locked" }];
    const names = [c.name];
    expect((await send("POST", "/codespaces/start", { names })).body).toEqual(
      refused,
    );
    expect(
      (await send("POST", "/codespaces/standing", { names, on: true })).body,
    ).toEqual(refused);
    await settle();
    expect(await heard(c.id)).toEqual(before);
    expect(
      (await send("POST", "/codespaces/start", { names, evenIfLocked: true }))
        .body,
    ).toEqual([{ name: c.name, done: true }]);
    expect(await read(c.id)).toMatchObject({ state: "Queued", locked: null });
    await settle();
    expect(await lastPut(c.id)).toMatchObject({
      start: true,
      locked: false,
    });
    await machineSays(c.id, { state: "Available" });
    expect(await opens(c)).toBe(204);
    // And after that as any other.
    await send("POST", "/codespaces/stop", { names });
    expect((await send("POST", "/codespaces/start", { names })).body).toEqual([
      { name: c.name, done: true },
    ]);
  });

  it("isn't started before its queue has heard of the stop", async () => {
    const { c } = await locked();
    const body = { names: [c.name], evenIfLocked: true };
    expect((await send("POST", "/codespaces/start", body)).body).toEqual([
      { name: c.name, done: false, why: "locked" },
    ]);
    await settle();
    expect((await send("POST", "/codespaces/start", body)).body).toEqual([
      { name: c.name, done: true },
    ]);
  });

  it("is stopped again if its machine comes up after all", async () => {
    const { c } = await locked();
    await settle();
    const downs = async () =>
      (await heard(c.id)).filter((h) => h === "POST /machine/down").length;
    expect(await downs()).toBe(1);
    await machineSays(c.id, { state: "Available" });
    await settle();
    expect(await downs()).toBe(2);
  });

  it("lets no agents in on a word from inside it as it goes down", async () => {
    const { c } = await locked();
    await settle();
    const puts = async () =>
      (await heard(c.id)).filter((h) => h === "PUT /codespace").length;
    const before = await puts();
    await machineSays(c.id, {
      state: "ShuttingDown",
      standing: { on: true, choice: 9 },
    });
    await settle();
    expect(await puts()).toBe(before + 1);
    expect(await lastPut(c.id)).toMatchObject({ press: false, start: false });
  });

  it("goes with a token above the one that made it, though that one has run out", async () => {
    await world();
    const made = await send(
      "POST",
      "/codespaces",
      PLAIN,
      await tokenSeal("person"),
    );
    const [c] = made.body as readonly Codespace.Val[];
    if (c === undefined) throw new Error(JSON.stringify(made));
    await storeToken("person", "p", {
      full: true,
      revoked: false,
      tokenId: "t-above",
    });
    await runInDurableObject(stubOf("person"), (_i, { storage }) => {
      const now = Date.now();
      AuditSql.act(storage, { actor: NOBODY, now }, () => {
        storage.sql.exec(
          "UPDATE Token SET madeWithId = 't-above', expiresAt = ? WHERE tokenId = ?",
          now - 1_000,
          TOKEN,
        );
      });
    });
    await revoke("t-above");
    expect((await read(c.id))?.locked).not.toBeNull();
  });

  it("is left up to have its work kept once access ended, and stops if that comes back", async () => {
    await world();
    const made = await send(
      "POST",
      "/codespaces",
      { ...ON_REPO, standingBy: true },
      await tokenSeal("person"),
    );
    const [c] = made.body as readonly Codespace.Val[];
    if (c === undefined) throw new Error(JSON.stringify(made));
    await settle();
    await machineSays(c.id, { standing: { on: true, choice: 1 } });
    await sql((s) => {
      s.exec(
        "UPDATE Codespace SET accessEndedAt = ? WHERE id = ?",
        Date.now(),
        c.id,
      );
    });
    await revoke(TOKEN);
    await settle();
    expect(await read(c.id)).toMatchObject({ state: "Available" });
    expect(await heard(c.id)).not.toContain("POST /machine/down");
    expect(await lastPut(c.id)).toMatchObject({ locked: true, start: false });
    expect(await lastPut(c.id)).toMatchObject({ shut: "access-ended" });
    const looked = await send(
      "POST",
      `/codespaces/${c.id}/look`,
      undefined,
      await serviceSeal("auth", "codespace-look", { for: ACCOUNTS.person }),
    );
    expect(looked.status, JSON.stringify(looked.body)).toBe(204);
    await settle();
    const now = await read(c.id);
    expect(now).toMatchObject({ accessEndedAt: null, state: "ShuttingDown" });
    expect(now?.locked).not.toBeNull();
    expect(await heard(c.id)).toContain("POST /machine/down");
    expect(await lastPut(c.id)).toMatchObject({ press: false });
  });

  it("is kept a week at least from then, however short it's kept", async () => {
    const { c } = await locked();
    await settle();
    await longAgo();
    await machineSays(c.id, { state: "Shutdown" });
    const now = await read(c.id);
    expect(now?.expiresAt).toBe(
      (now?.locked?.at ?? 0) + Codespace.KEPT_LEAST_MS,
    );
  });

  it("costs the revoke a bounded few rows for each, at as many as a person keeps", async () => {
    await world();
    const seal = await tokenSeal("person");
    await send("POST", "/codespaces", { ...PLAIN, count: 20 }, seal);
    await send("POST", "/codespaces", { ...PLAIN, count: 10 }, seal);
    await settle(80);
    await sql((s) => {
      s.exec("UPDATE Codespace SET state = 'Available', standingBy = 1");
    });
    const count = await countRowsAt("person");
    expect(
      (await send("DELETE", "/tokens/" + TOKEN, undefined)).status,
    ).toBeLessThan(300);
    const rows = count();
    console.info("revoke beside 30 codespaces", rows.read, rows.written);
    const route = ACCOUNT_ROUTES.find(
      (r) => r.method === "DELETE" && r.path === "/tokens/:tokenId",
    );
    expect(rows.read).toBeLessThanOrEqual(route?.rows?.read ?? 0);
    expect(rows.written).toBeLessThanOrEqual(route?.rows?.written ?? 0);
  });
});

describe("locked, once its person signs out everywhere", () => {
  const signOut = async (): Promise<void> => {
    const res = await send("DELETE", "/credentials", undefined);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  };

  it("stops each of theirs, however it was made, in the act itself, and says why", async () => {
    await world();
    const made = await send(
      "POST",
      "/codespaces",
      PLAIN,
      await tokenSeal("person"),
    );
    const [byToken] = made.body as readonly Codespace.Val[];
    if (byToken === undefined) throw new Error(JSON.stringify(made));
    const signedIn = await makeOne();
    await settle();
    for (const { id } of [byToken, signedIn])
      await machineSays(id, { state: "Available" });
    await sql((s) => {
      for (const { id } of [byToken, signedIn])
        CodespaceSql.insertToken(s, {
          hash: "h-" + id,
          codespaceId: id,
          expiresAt: Date.now() + DAY,
        });
    });
    await signOut();
    for (const { id } of [byToken, signedIn]) {
      expect(await read(id)).toMatchObject({
        state: "ShuttingDown",
        locked: { why: "signed-out" },
      });
      expect(
        await sql((s) => CodespaceSql.selectToken(s, "h-" + id)),
      ).toBeUndefined();
    }
    await settle();
    for (const { id } of [byToken, signedIn]) {
      expect(await lastPut(id)).toMatchObject({ locked: true, start: false });
      expect(await heard(id)).toContain("POST /machine/down");
    }
  });

  it("leaves one a revoked token locked with its own reason", async () => {
    await world();
    const made = await send(
      "POST",
      "/codespaces",
      PLAIN,
      await tokenSeal("person"),
    );
    const [c] = made.body as readonly Codespace.Val[];
    if (c === undefined) throw new Error(JSON.stringify(made));
    await revoke(TOKEN);
    const before = (await read(c.id))?.locked;
    expect(before).toMatchObject({ why: "token" });
    await signOut();
    expect((await read(c.id))?.locked).toEqual(before);
  });

  it("is as it was before, as its person starts them all: up or asleep, its agents let in or not", async () => {
    await world();
    const stood = await makeOne({ ...PLAIN, standingBy: true });
    const not = await makeOne();
    const asleep = await makeOne({ ...PLAIN, standingBy: true });
    await settle();
    await longAgo();
    await machineSays(stood.id, { standing: { on: true, choice: 1 } });
    await machineSays(not.id, { state: "Available" });
    await machineSays(asleep.id, {
      state: "Shutdown",
      standing: { on: true, choice: 1 },
    });
    await signOut();
    await settle();
    for (const { id } of [stood, not])
      await machineSays(id, { state: "Shutdown" });
    const names = [stood.name, not.name, asleep.name];
    expect(
      (
        await send("POST", "/codespaces/start", {
          names,
          evenIfLocked: true,
          asBefore: true,
        })
      ).body,
    ).toEqual(names.map((name) => ({ name, done: true })));
    // At once, before its queue has heard: nothing there says its person stopped the agents.
    expect((await read(stood.id))?.standingBy).toBe(true);
    expect((await read(not.id))?.standingBy).toBe(false);
    await settle();
    expect(await lastPut(stood.id)).toMatchObject({
      start: true,
      locked: false,
      press: true,
      letGo: true,
    });
    const other = await lastPut(not.id);
    expect(other).toMatchObject({ start: true, locked: false });
    expect(other).not.toHaveProperty("press");
    expect(other).not.toHaveProperty("letGo");
    const slept = await lastPut(asleep.id);
    expect(slept).toMatchObject({ start: false, locked: false, press: true });
    expect(slept).not.toHaveProperty("letGo");
    expect(await read(asleep.id)).toMatchObject({
      state: "Shutdown",
      locked: null,
    });
  });

  it("comes back at a limit for the month too, what was up asleep until it can start (githost#163)", async () => {
    await world();
    const stood = await makeOne({ ...PLAIN, standingBy: true });
    const asleep = await makeOne();
    await settle();
    await longAgo();
    await machineSays(stood.id, { standing: { on: true, choice: 1 } });
    await machineSays(asleep.id, { state: "Shutdown" });
    await signOut();
    await settle();
    await machineSays(stood.id, { state: "Shutdown" });
    await set(tenant(ACCOUNTS.person), { refused: OVER });
    await set(queueOf(stood.id), { overLimit: true });
    const names = [stood.name, asleep.name];
    expect(
      await send("POST", "/codespaces/start", {
        names,
        evenIfLocked: true,
        asBefore: true,
      }),
    ).toMatchObject({
      status: 200,
      body: [
        { name: stood.name, done: true, asleep: true },
        { name: asleep.name, done: true },
      ],
    });
    await settle();
    expect(await read(stood.id)).toMatchObject({
      state: "Shutdown",
      stateWhy: null,
      standingBy: true,
      locked: null,
    });
    expect(await read(asleep.id)).toMatchObject({
      state: "Shutdown",
      standingBy: false,
      locked: null,
    });
  });

  it("is left running where a press meets the limit once it's up", async () => {
    await world();
    const c = await makeOne();
    await settle();
    await machineSays(c.id, { state: "Available" });
    await set(tenant(ACCOUNTS.person), { refused: OVER });
    await set(queueOf(c.id), { overLimit: true });
    expect(
      await send("POST", "/codespaces/start", {
        names: [c.name],
        evenIfLocked: true,
        asBefore: true,
      }),
    ).toMatchObject({ status: 200, body: [{ name: c.name, done: true }] });
    await settle();
    expect(await lastPut(c.id)).toMatchObject({ start: false });
    expect(await read(c.id)).toMatchObject({
      state: "Available",
      expiresAt: null,
    });
  });

  it("isn't started, nor another made, by a seal from before", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const before = await principalSeal("person", "session");
    await new Promise((done) => setTimeout(done, 5));
    await signOut();
    await settle();
    const body = { names: [c.name], evenIfLocked: true };
    expect((await send("POST", "/codespaces/start", body, before)).status).toBe(
      401,
    );
    expect((await send("POST", "/codespaces", PLAIN, before)).status).toBe(401);
    expect((await read(c.id))?.locked).not.toBeNull();
    await new Promise((done) => setTimeout(done, 5));
    const after = await principalSeal("person", "session");
    expect((await send("POST", "/codespaces/start", body, after)).body).toEqual(
      [{ name: c.name, done: true }],
    );
  });

  it("costs the sign-out a bounded few rows for each", async () => {
    await world();
    await send("POST", "/codespaces", { ...PLAIN, count: 20 });
    await send("POST", "/codespaces", { ...PLAIN, count: 10 });
    await settle(80);
    await sql((s) => {
      s.exec("UPDATE Codespace SET state = 'Available', standingBy = 1");
    });
    const count = await countRowsAt("person");
    await signOut();
    const rows = count();
    console.info("sign-out beside 30 codespaces", rows.read, rows.written);
    expect(rows.read).toBeLessThanOrEqual(600);
    expect(rows.written).toBeLessThanOrEqual(600);
  });
});

describe("starting and stopping", () => {
  it("asks its queue, and the page says so at once", async () => {
    await world();
    const c = await makeOne();
    await settle();
    await machineSays(c.id, { state: "Available" });
    await send("POST", "/codespaces/stop", { names: [c.name] });
    expect((await read(c.id))?.state).toBe("ShuttingDown");
    await settle();
    expect(await heard(c.id)).toEqual([
      "PUT /codespace",
      "PUT /codespace",
      "POST /machine/down",
    ]);
    expect(await lastPut(c.id)).toMatchObject({ start: false, locked: false });
    await machineSays(c.id, { state: "Shutdown" });
    expect(await read(c.id)).toMatchObject({
      state: "Shutdown",
      stoppedBy: null,
    });
    await send("POST", "/codespaces/start", { names: [c.name] });
    expect(await read(c.id)).toMatchObject({
      state: "Queued",
      expiresAt: null,
    });
    await settle();
    expect((await heard(c.id)).at(-1)).toBe("PUT /codespace");
    expect(await lastPut(c.id)).toMatchObject({ start: true });
  });

  it("only comes up when started, unless that lets what its Stop held go on, and says whom that holds (program#474)", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const names = [c.name];
    await send("POST", "/codespaces/start", { names });
    await settle();
    expect(await lastPut(c.id)).toMatchObject({ start: true });
    expect(await lastPut(c.id)).not.toHaveProperty("letGo");
    for (const [first, then] of [
      [true, false],
      [false, true],
    ]) {
      await send("POST", "/codespaces/start", { names, letGo: first });
      await send("POST", "/codespaces/start", { names, letGo: then });
      await settle();
      expect(await lastPut(c.id)).toMatchObject({ start: true, letGo: true });
    }
    const says = (count: number, names: string[], at: number): Promise<void> =>
      moveOne(env, {
        kind: "runner/codespace-held",
        ownerId: ACCOUNTS.person,
        runner: c.id,
        held: { count, names },
        at,
      });
    await says(1, ["ann/scout"], 20);
    // An older word that comes later changes nothing.
    await says(0, [], 10);
    expect((await read(c.id))?.held).toEqual({
      count: 1,
      names: ["ann/scout"],
    });
    await says(0, [], 30);
    expect((await read(c.id))?.held).toBeNull();
  });

  it("says while its disk can't be saved, and tells its person once when that has kept it up", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const now = Date.now();
    await machineSays(c.id, { state: "Available", at: now });
    const says = (unsaved: MachineUnsaved | null, at: number): Promise<void> =>
      moveOne(env, {
        kind: "runner/codespace-unsaved",
        ownerId: ACCOUNTS.person,
        runner: c.id,
        unsaved,
        at,
      });
    const told = async (): Promise<unknown[]> =>
      (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
        .filter((s) => s.path === "/deliver")
        .map((s) => s.body);
    const before = (await told()).length;
    const unsaved = { since: 7, savedAt: 3, stopping: false, keptUp: false };
    await says(unsaved, now + 20);
    // An older word that comes later changes nothing.
    await says(null, now + 10);
    expect((await read(c.id))?.unsaved).toEqual(unsaved);
    expect(await told()).toHaveLength(before);
    await says({ ...unsaved, keptUp: true }, now + 30);
    await says({ ...unsaved, keptUp: true }, now + 35);
    await says(null, now + 40);
    expect((await read(c.id))?.unsaved).toBeNull();
    const id = "codespace-unsaved:" + c.id + ":7";
    const url = "/codespaces/" + c.name;
    expect((await told()).slice(before)).toMatchObject([
      { event: id, subject: { id, url }, settled: false },
      { event: id + ":saved", subject: { id, url }, settled: true },
    ]);
    // Down, it has nothing left to save.
    await says(unsaved, now + 50);
    await machineSays(c.id, { state: "Shutdown", at: now + 60 });
    expect((await read(c.id))?.unsaved).toBeNull();
  });

  it("doesn't come up once its person's access to its repository has ended, as it doesn't open", async () => {
    await world();
    const c = await makeOne();
    await settle();
    await machineSays(c.id, { state: "Available" });
    await send("POST", "/codespaces/stop", { names: [c.name] });
    await settle();
    await machineSays(c.id, { state: "Shutdown" });
    const heardBefore = await heard(c.id);
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = 5 WHERE id = ?", c.id);
    });
    expect(
      await send("POST", "/codespaces/start", { names: [c.name] }),
    ).toMatchObject({
      status: 200,
      body: [{ name: c.name, done: false, why: "access-ended" }],
    });
    await settle();
    expect((await read(c.id))?.state).toBe("Shutdown");
    expect(await heard(c.id)).toEqual(heardBefore);
    expect(await sql((s) => CodespaceSql.selectAsk(s, c.id))).toBeUndefined();
  });

  it("is shut at once when it has no machine to stop", async () => {
    await world();
    const c = await makeOne();
    await set(queueOf(c.id), { stopping: false });
    await settle();
    await send("POST", "/codespaces/stop", { names: [c.name] });
    await settle();
    expect((await read(c.id))?.state).toBe("Shutdown");
    // One stopped before its queue was ever made has nothing to stop either.
    const other = await makeOne();
    await set(queueOf(other.id), { noQueue: true });
    await send("POST", "/codespaces/stop", { names: [other.name] });
    await settle();
    expect((await read(other.id))?.state).toBe("Shutdown");
    expect(await heard(other.id)).toEqual([
      "PUT /codespace",
      "POST /machine/down",
    ]);
  });

  it("lets agents work there, or not, as the page says at once", async () => {
    await world();
    await send("POST", "/codespaces", { ...PLAIN, count: 20 });
    await settle(80);
    const all = (await send("GET", "/codespaces?limit=100", undefined)).body;
    const { codespaces } = all as Codespace.Page;
    const [c] = codespaces;
    if (c === undefined) throw new Error("none made");
    const names = codespaces.map((o) => o.name);
    const count = await countRowsAt("person");
    await send("POST", "/codespaces/standing", { names, on: true });
    const rows = count();
    expect((await read(c.id))?.standingBy).toBe(true);
    await settle(80);
    expect(await lastPut(c.id)).toMatchObject({ press: true, start: false });
    expect((await read(c.id))?.standingBy).toBe(true);
    await send("POST", "/codespaces/standing", { names: [c.name], on: false });
    expect((await read(c.id))?.standingBy).toBe(false);
    // Pressed again before its queue heard: what it ends on is the last.
    await send("POST", "/codespaces/standing", { names: [c.name], on: true });
    await send("POST", "/codespaces/standing", { names: [c.name], on: false });
    await settle(80);
    expect(await lastPut(c.id)).toMatchObject({ press: false });
    expect((await read(c.id))?.standingBy).toBe(false);
    console.info("standing by, 20 codespaces", rows.read, rows.written);
    const route = ACCOUNT_ROUTES.find(
      (r) => r.method === "POST" && r.path === "/codespaces/standing",
    );
    expect(rows.read).toBeLessThanOrEqual(route?.rows?.read ?? 0);
    expect(rows.written).toBeLessThanOrEqual(route?.rows?.written ?? 0);
  });

  it("starts none past a limit for the month, and leaves one asleep that meets it on the way", async () => {
    await world();
    const c = await makeOne({ ...PLAIN, standingBy: true });
    await set(queueOf(c.id), { overLimit: true });
    await settle();
    expect(await read(c.id)).toMatchObject({
      state: "Shutdown",
      stateWhy: null,
      standingBy: true,
    });
    await set(tenant(ACCOUNTS.person), { refused: OVER });
    expect(
      await send("POST", "/codespaces/start", { names: [c.name] }),
    ).toMatchObject({
      status: 403,
      body: { type: "over-limit", code: "ci_minutes_limit" },
    });
    expect((await read(c.id))?.state).toBe("Shutdown");
  });

  it("asks its machine to stop though its queue didn't take what else it was told, and tells it again", async () => {
    await world();
    const c = await makeOne();
    await settle();
    await machineSays(c.id, { state: "Available" });
    const before = (await heard(c.id)).length;
    await set(queueOf(c.id), { queueDown: 1 });
    await send("POST", "/codespaces/stop", { names: [c.name] });
    await settle();
    const both = ["PUT /codespace", "POST /machine/down"];
    expect((await heard(c.id)).slice(before)).toEqual(both);
    expect(await sql((s) => CodespaceSql.selectAsk(s, c.id))).toMatchObject({
      up: false,
    });
    await sql((s) => {
      s.exec("UPDATE actor_queue SET scheduled = 1");
    });
    await settle();
    expect((await heard(c.id)).slice(before)).toEqual([...both, ...both]);
    expect(await sql((s) => CodespaceSql.selectAsk(s, c.id))).toBeUndefined();
  });

  it("is asked again until its queue answers, and holds up no other", async () => {
    await world();
    const [one, two] = await make({ ...PLAIN, count: 2 });
    if (one === undefined || two === undefined) throw new Error("two made");
    await set(queueOf(one.id), { queueDown: 1 });
    await settle();
    expect(await heard(two.id)).toEqual(["PUT /codespace"]);
    expect(await sql((s) => CodespaceSql.selectAsk(s, one.id))).toMatchObject({
      up: true,
    });
    await sql((s) => {
      s.exec("UPDATE actor_queue SET scheduled = 1");
    });
    await settle();
    expect(await heard(one.id)).toEqual(["PUT /codespace", "PUT /codespace"]);
    expect(await sql((s) => CodespaceSql.selectAsk(s, one.id))).toBeUndefined();
  });
});

describe("opening its machine", () => {
  /** A page's call into codespace `name`'s machine, as `bearer`, with what else the request says. */
  const enter = async (
    name: string,
    op: string,
    bearer: string,
    headers: Record<string, string> = {},
  ): Promise<number> => {
    const response = await stubOf("person").fetch(
      "https://auth/codespaces/" + name + "/machine/" + op,
      { headers: { Authorization: "Bearer " + bearer, ...headers } },
    );
    await response.body?.cancel();
    return response.status;
  };
  const by = async (id: string): Promise<readonly unknown[]> =>
    (await sentTo(env.RunnerQueueDomain, "r" + id))
      .filter((s) => s.path.startsWith("/machine/"))
      .map((s) => [s.method + " " + s.path, s.by]);

  it("lets its person in, as them whatever the request says, and nobody else", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const mine = await principalSeal("person", "session");
    expect(
      await enter(c.name, "ls", mine, {
        "x-githost-by": String(ACCOUNTS.stranger),
      }),
    ).toBe(204);
    expect(await by(c.id)).toEqual([
      ["GET /machine/ls", String(ACCOUNTS.person)],
    ]);
    const seals: Readonly<Record<string, string>> = {
      "someone else": await principalSeal("stranger", "full"),
      "a site administrator": await principalSeal("admin", "session"),
      "their own agent": await principalSeal("agent", "session"),
      "a limited token of theirs": await principalSeal(
        "person",
        "fine-grained",
      ),
      "web's claim for someone else": await serviceSeal("web", "machine", {
        on: await principalSeal("stranger", "session"),
      }),
      "auth's own claim for them": await serviceSeal("auth", "machine", {
        for: ACCOUNTS.person,
      }),
    };
    const none = Codespace.nameOf("harbor");
    for (const [who, seal] of Object.entries(seals)) {
      expect([401, 403, 404], who).toContain(
        await enter(c.name, "ls", seal, {
          "x-githost-by": String(ACCOUNTS.person),
        }),
      );
      expect(await enter(c.name, "ls", seal), who).toBe(
        await enter(none, "ls", seal),
      );
    }
    // Nor what isn't a page's: a stop goes by POST /codespaces/stop, and a tunnel by its own token.
    for (const op of ["down", "tunnel"])
      expect(await enter(c.name, op, mine), op).toBe(404);
    expect(await by(c.id)).toHaveLength(1);
    // Once its person's access to its repository has ended, it doesn't open, until it's given back.
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = 5 WHERE id = ?", c.id);
    });
    expect(await enter(c.name, "ls", mine)).toBe(404);
    expect(await by(c.id)).toHaveLength(1);
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = NULL WHERE id = ?", c.id);
    });
    // In an app they connected, which is them (githost#583).
    const chat = await principalSeal("person", "session", true);
    expect(await enter(c.name, "ls", chat)).toBe(204);
    expect(await by(c.id)).toHaveLength(2);
    // Deleted, it's nobody's.
    await send("POST", "/codespaces/delete", { names: [c.name] });
    expect(await enter(c.name, "ls", mine)).toBe(404);
    expect(await by(c.id)).toHaveLength(2);
  });

  it("takes what its person writes there, with what a page sends beside it", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const response = await stubOf("person").fetch(
      "https://auth/codespaces/" + c.name + "/machine/draft?path=a.md",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
          "if-match": '"v1"',
          "x-githost-find": "names",
        },
        body: JSON.stringify({ text: "words" }),
      },
    );
    await response.body?.cancel();
    expect(response.status).toBe(204);
    expect(await by(c.id)).toEqual([
      ["PUT /machine/draft?path=a.md", String(ACCOUNTS.person)],
    ]);
  });

  it("commits as its person, whatever a page says of the author", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const login = await sql(
      (s) => s.exec<{ login: string }>("SELECT login FROM Account").one().login,
    );
    const response = await stubOf("person").fetch(
      "https://auth/codespaces/" +
        c.name +
        "/machine/commit?message=m&author_name=someone&author_email=someone%40example.com",
      {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + (await principalSeal("person", "session")),
        },
      },
    );
    await response.body?.cancel();
    expect(response.status).toBe(204);
    const identity = gitIdentity(login, ACCOUNTS.person, env.PUBLIC_ORIGIN);
    const query = new URLSearchParams({
      message: "m",
      author_name: identity.name,
      author_email: identity.email,
    });
    expect(await by(c.id)).toEqual([
      ["PUT /machine/commit?" + query.toString(), String(ACCOUNTS.person)],
    ]);
  });

  it("says why it couldn't start, while nothing answers there", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const told = async (
      state: "Failed" | "Shutdown",
      why: string | null,
    ): Promise<void> => {
      await sql((s) => {
        CodespaceSql.setState(s, c.id, {
          state,
          at: Date.now(),
          why,
          stoppedBy: null,
          limited: false,
        });
      });
    };
    const ask = async (): Promise<unknown> => {
      const response = await stubOf("person").fetch(
        "https://auth/codespaces/" + c.name + "/machine/ports",
        {
          headers: {
            Authorization:
              "Bearer " + (await principalSeal("person", "session")),
          },
        },
      );
      const { type, message } = await response.json<{
        type?: string;
        message?: string;
      }>();
      return { status: response.status, type, message };
    };
    await told("Failed", "no containers run here");
    // It came up after all: what answers there is what's said.
    expect(await ask()).toMatchObject({ status: 200 });
    // A refusal of what runs there is its own, such as a file that isn't there.
    for (const status of [404, 409]) {
      await set(queueOf(c.id), { portsRefuse: status });
      expect(await ask()).toMatchObject({ type: "status-" + String(status) });
    }
    for (const type of ["not-running", "door-unanswered", "service-refused"]) {
      await set(queueOf(c.id), { portsRefuse: type });
      expect(await ask()).toEqual({
        status: 409,
        type: "didnt-start",
        message: "no containers run here",
      });
    }
    await told("Shutdown", null);
    expect(await ask()).toMatchObject({ status: 403, type: "service-refused" });
  });

  it("is let in on web's claim for its person", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const web = await serviceSeal("web", "machine", {
      on: await principalSeal("person", "session"),
    });
    expect(await enter(c.name, "ls", web)).toBe(204);
    expect(await by(c.id)).toEqual([
      ["GET /machine/ls", String(ACCOUNTS.person)],
    ]);
  });
});

describe("gh's tunnel into it", () => {
  const AGENT = 1_099_511_630_193;
  /** A tunnel token for `purpose`, as minted for `t`, or for this codespace and its person. */
  const tokenFor = async (
    purpose: TunnelPurpose,
    t: {
      readonly accountId: number;
      readonly codespace: string | undefined;
      readonly by: number;
      readonly openedWith?: string;
    },
  ): Promise<string> =>
    (
      await mintTunnelToken(
        env.SERVICE_KEYS,
        { purpose, openedWith: TOKEN, ...t },
        Date.now(),
      )
    ).token;
  const tunnel = async (
    name: string,
    token: string,
    ports: boolean,
    claim?: string,
  ): Promise<{ status: number; body: unknown }> => {
    const res = await stubOf("person").fetch("https://auth/codespaces/tunnel", {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (claim ?? (await serviceSeal("api", "tunnel", { anonymous: true }))),
      },
      body: JSON.stringify({ name, token, ports }),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  };
  const relay = async (
    name: string,
    token: string,
    claim?: string,
  ): Promise<number> => {
    const res = await stubOf("person").fetch(
      "https://auth/codespaces/relay?name=" + name,
      {
        headers: {
          Authorization:
            "Bearer " +
            (claim ??
              (await serviceSeal("web", "tunnel", { anonymous: true }))),
          "x-githost-tunnel": token,
        },
      },
    );
    await res.body?.cancel();
    return res.status;
  };
  const machineCalls = async (id: string): Promise<readonly unknown[]> =>
    (await sentTo(env.RunnerQueueDomain, "r" + id))
      .filter((s) => s.path.startsWith("/machine/"))
      .map((s) => [s.path, s.by]);

  it("gives its person tokens for it alone, and gh's calls on them reach its machine as them", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const read = await stubOf("person").fetch(
      "https://auth/codespaces/" + c.name + "?internal=1",
      {
        headers: { Authorization: "Bearer " + (await tokenSeal("person")) },
      },
    );
    expect(read.status).toBe(200);
    const tokens: unknown = Reflect.get(Object(await read.json()), "tunnel");
    const connect = String(Reflect.get(Object(tokens), "connect"));
    const ports = String(Reflect.get(Object(tokens), "ports"));
    expect(await tunnel(c.name, ports, false)).toEqual({
      status: 200,
      body: { by: ACCOUNTS.person, ports: null },
    });
    expect((await tunnel(c.name, ports, true)).body).toMatchObject({
      by: ACCOUNTS.person,
      ports: [{ port: 5173 }, { port: 5432 }],
    });
    expect(await relay(c.name, connect)).toBe(204);
    expect(await machineCalls(c.id)).toEqual([
      ["/machine/ports", String(ACCOUNTS.person)],
      ["/machine/tunnel", String(ACCOUNTS.person)],
    ]);
    // Each token for its own use alone.
    expect((await tunnel(c.name, connect, false)).status).toBe(404);
    expect(await relay(c.name, ports)).toBe(404);
  });

  it("opens for nothing but its own codespace and person, on api's and web's claims alone", async () => {
    await world();
    const [one, two] = await make({ ...PLAIN, count: 2 });
    if (one === undefined || two === undefined) throw new Error("two made");
    await settle();
    await rawToken("person", "personal", "person");
    const own = { accountId: ACCOUNTS.person, by: ACCOUNTS.person };
    const wrong: Readonly<Record<string, string>> = {
      "another of theirs": await tokenFor("ports", {
        ...own,
        codespace: two.id,
      }),
      "an agent's machine's": await tokenFor("ports", {
        ...own,
        codespace: undefined,
      }),
      "for someone else": await tokenFor("ports", {
        ...own,
        codespace: one.id,
        by: ACCOUNTS.stranger,
      }),
      "minted at another Account": await tokenFor("ports", {
        accountId: AGENT,
        codespace: one.id,
        by: ACCOUNTS.person,
      }),
      "on a token that isn't there": await tokenFor("ports", {
        ...own,
        codespace: one.id,
        openedWith: "t-gone",
      }),
      "not a token": "ght1.x.y",
    };
    for (const [what, token] of Object.entries(wrong))
      expect((await tunnel(one.name, token, true)).status, what).toBe(404);
    const right = await tokenFor("ports", { ...own, codespace: one.id });
    expect((await tunnel(one.name, right, true)).status).toBe(200);
    // A token is no seal: only api's claim brings it, and only web's brings a relay.
    const mine = await principalSeal("person", "session");
    expect((await tunnel(one.name, right, true, mine)).status).toBe(403);
    const connect = await tokenFor("connect", { ...own, codespace: one.id });
    expect(await relay(one.name, connect, mine)).toBe(403);
    expect(
      await relay(
        one.name,
        await tokenFor("connect", { ...own, codespace: two.id }),
      ),
    ).toBe(404);
    // gh's relay alike: no connect token but this codespace's, for its person, minted here, brings it.
    const wrongConnect: Readonly<Record<string, string>> = {
      "for someone else": await tokenFor("connect", {
        ...own,
        codespace: one.id,
        by: ACCOUNTS.stranger,
      }),
      "an agent's machine's": await tokenFor("connect", {
        accountId: AGENT,
        codespace: undefined,
        by: ACCOUNTS.person,
      }),
      "its person's for an agent's machine": await tokenFor("connect", {
        ...own,
        codespace: undefined,
      }),
      "minted at another Account": await tokenFor("connect", {
        accountId: ACCOUNTS.stranger,
        codespace: one.id,
        by: ACCOUNTS.stranger,
      }),
      "on a token that isn't there": await tokenFor("connect", {
        ...own,
        codespace: one.id,
        openedWith: "t-gone",
      }),
      "its ports token": right,
      none: "",
    };
    for (const [what, token] of Object.entries(wrongConnect))
      expect(await relay(one.name, token), what).toBe(404);
    // Once its person's access to its repository has ended, nothing opens.
    await sql((s) => {
      s.exec("UPDATE Codespace SET accessEndedAt = 5 WHERE id = ?", one.id);
    });
    expect((await tunnel(one.name, right, true)).status).toBe(404);
    expect(await relay(one.name, connect)).toBe(404);
    const internal = await stubOf("person").fetch(
      "https://auth/codespaces/" + one.name + "?internal=1",
      { headers: { Authorization: "Bearer " + mine } },
    );
    await internal.body?.cancel();
    expect(internal.status).toBe(404);
    expect(await machineCalls(one.id)).toEqual([
      ["/machine/ports", String(ACCOUNTS.person)],
    ]);
  });
});

describe("an organization's owner stopping one", () => {
  const claimFor = (stop: CodespaceStop, iss: "repo" | "auth" = "repo") =>
    serviceSeal(iss, codespaceStopPurpose(stop), { for: ACCOUNTS.stranger });
  const ownerStop = async (bearer: string): Promise<Answer> =>
    await send("POST", "/codespaces/owner-stop", {}, bearer);
  /** One on the organization's repository, up. */
  async function up(): Promise<Codespace.Val> {
    const c = await makeOne(ON_REPO);
    await settle();
    await machineSays(c.id, { state: "Available" });
    return c;
  }

  it("saves and shuts the one its claim names, and says who in its person's log", async () => {
    await world();
    const c = await up();
    const seal = await claimFor({ orgId: ACCOUNTS.org, codespaceId: c.id });
    const { status, body } = await ownerStop(seal);
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: "ShuttingDown" });
    expect(await read(c.id)).toMatchObject({
      ...(body as object),
      stoppedBy: ACCOUNTS.stranger,
    });
    expect((await logged(c.id)).at(-1)).toMatchObject({
      what: "codespace",
      by: { id: ACCOUNTS.stranger },
      who: { kind: "account", id: ACCOUNTS.person },
      on: { kind: "computer", id: c.id },
      after: { op: "stop", org: ACCOUNTS.org },
    });
    await settle();
    expect((await heard(c.id)).at(-1)).toBe("POST /machine/down");
    await machineSays(c.id, { state: "Shutdown" });
    const entries = (await logged(c.id)).length;
    expect((await ownerStop(seal)).body).toMatchObject({ state: "Shutdown" });
    expect((await logged(c.id)).length).toBe(entries);
  });

  it("leaves one its person is stopping as theirs, and stops one they've asked for again since", async () => {
    await world();
    const c = await up();
    const seal = await claimFor({ orgId: ACCOUNTS.org, codespaceId: c.id });
    await send("POST", "/codespaces/stop", { names: [c.name] });
    const stopping = await read(c.id);
    const entries = (await logged(c.id)).length;
    expect((await ownerStop(seal)).body).toMatchObject({
      state: "ShuttingDown",
    });
    expect(await read(c.id)).toEqual(stopping);
    expect((await logged(c.id)).length).toBe(entries);
    await send("POST", "/codespaces/start", { names: [c.name] });
    await ownerStop(seal);
    expect((await read(c.id))?.stoppedBy).toBe(ACCOUNTS.stranger);
    expect(await sql((s) => CodespaceSql.selectAsk(s, c.id)?.up)).toBe(false);
  });

  it("is the one route that takes a purpose by how it starts", () => {
    expect(
      [...ACCOUNT_ROUTES, ...SERVICE_ROUTES]
        .filter((r) =>
          r.accepts.some(
            (a) => a.kind === "service" && a.purpose.endsWith("/"),
          ),
        )
        .map((r) => r.path),
    ).toEqual(["/codespaces/owner-stop"]);
  });

  it("is one answer for another organization's, another codespace and one on no repository of theirs", async () => {
    await world();
    const c = await up();
    const plain = await makeOne();
    const before = [await read(c.id), await read(plain.id)];
    const answers = [];
    for (const stop of [
      { orgId: ACCOUNTS.stranger, codespaceId: c.id },
      { orgId: ACCOUNTS.org, codespaceId: "r-none" },
      { orgId: ACCOUNTS.org, codespaceId: plain.id },
    ])
      answers.push(await ownerStop(await claimFor(stop)));
    expect(answers.map((a) => a.status)).toEqual([404, 404, 404]);
    expect(new Set(answers.map((a) => JSON.stringify(a.body))).size).toBe(1);
    // Signed by anyone but repo, or for nothing by name, it's no claim to stop one.
    for (const seal of [
      await claimFor({ orgId: ACCOUNTS.org, codespaceId: c.id }, "auth"),
      await serviceSeal("repo", "codespace-stop", { for: ACCOUNTS.stranger }),
      await serviceSeal("repo", "codespace-stop/", { for: ACCOUNTS.stranger }),
      await principalSeal("person", "session"),
    ])
      expect((await ownerStop(seal)).status).toBe(403);
    expect([await read(c.id), await read(plain.id)]).toEqual(before);
  });

  it("opens no other route of the person's Account", async () => {
    await world();
    const c = await up();
    const before = await read(c.id);
    const seal = await claimFor({ orgId: ACCOUNTS.org, codespaceId: c.id });
    for (const route of ACCOUNT_ROUTES.filter(
      (r) => r.path !== "/codespaces/owner-stop",
    )) {
      const open = route.accepts.some((a) => a.kind === "anonymous");
      const path = route.path
        .replace(":name", c.name)
        .replace(/:[a-zA-Z_]+/g, c.id);
      const response = await stubOf("person").fetch("https://auth" + path, {
        method: route.method,
        headers: { Authorization: "Bearer " + seal },
        ...(route.method === "GET" ? {} : { body: "{}" }),
      });
      await response.body?.cancel();
      if (!open)
        expect([401, 403], route.method + " " + route.path).toContain(
          response.status,
        );
    }
    expect(await read(c.id)).toEqual(before);
  });
});

describe("letting agents work there", () => {
  it("is what its person last pressed, numbered by its queue", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const press = async (on: boolean): Promise<void> => {
      await send("POST", "/codespaces/standing", { names: [c.name], on });
      await settle();
    };
    await press(true);
    expect(await lastPut(c.id)).toMatchObject({ press: true, start: false });
    expect(await read(c.id)).toMatchObject({ standingBy: true, choice: 1 });
    await press(false);
    expect(await read(c.id)).toMatchObject({ standingBy: false, choice: 2 });
    // Its machine's older word changes nothing, and a newer one does.
    await machineSays(c.id, { standing: { on: true, choice: 1 } });
    expect(await read(c.id)).toMatchObject({ standingBy: false, choice: 2 });
    await machineSays(c.id, { standing: { on: true, choice: 3 } });
    expect(await read(c.id)).toMatchObject({ standingBy: true, choice: 3 });
  });
});

describe("what its machine says of it", () => {
  it("is taken for the codespace's own person, on repo's word through auth alone", async () => {
    await world();
    const c = await makeOne();
    await settle();
    await machineSays(c.id, { state: "Available", signedIn: true });
    expect(await read(c.id)).toMatchObject({
      state: "Available",
      signedIn: true,
      everSignedIn: true,
    });
    await machineSays(c.id, { state: "Shutdown", at: 5 });
    expect((await read(c.id))?.state).toBe("Available");
    // What's unpushed there, from its rest until it's up again. Not said, it stands.
    const at = Date.now();
    const unpushed = { at: 7, clones: [], more: 0, unread: 1, cut: false };
    expect((await read(c.id))?.unpushed).toBeNull();
    await machineSays(c.id, { unpushed, at: at + 2 });
    await machineSays(c.id, { state: "Shutdown", at: at + 3 });
    expect((await read(c.id))?.unpushed).toEqual(unpushed);
    await machineSays(c.id, { unpushed: null, at: at + 4 });
    expect((await read(c.id))?.unpushed).toBeNull();
    // What its agents' folders hold is on its own answer, and never in the list. Not said, it stands.
    const own = async (): Promise<unknown> =>
      Reflect.get(
        Object((await send("GET", "/codespaces/" + c.name, undefined)).body),
        "folders",
      );
    expect(await own()).toBeUndefined();
    const first = {
      agent: "mona/scout",
      path: "/work/mona/scout",
      bytes: 4096,
      last_used_at: 5,
      looked_at: 7,
      session: false,
      retired: true,
      loose: { files: 1, named: ["notes.txt"], whole: true },
      unpushed: null,
    };
    const folders = { folders: [first], more: 1 };
    await machineSays(c.id, { folders, at: at + 5 });
    await machineSays(c.id, { state: "Shutdown", at: at + 6 });
    expect(await own()).toEqual(folders);
    // One retired while it sleeps: its machine hasn't heard, and the answer says so.
    const login = await sql(
      (s) => s.exec<{ login: string }>("SELECT login FROM Account").one().login,
    );
    const asleep = [`${login}/kite`, `${login}/wren`].map((agent) => ({
      ...first,
      agent,
      session: true,
      retired: false,
    }));
    await sql((s) => {
      s.exec(
        "INSERT INTO OwnedAgent (accountId, name, nameLc, displayName, creatorId, createdAt, made, retiredAt) " +
          "VALUES (990001, 'kite', 'kite', 'kite', 1, 1, 1, 9), (990002, 'wren', 'wren', 'wren', 1, 1, 1, NULL)",
      );
    });
    await machineSays(c.id, {
      folders: { folders: asleep, more: 0 },
      at: at + 7,
    });
    expect(await own()).toEqual({
      folders: asleep.map((f, i) => ({ ...f, retired: i === 0 })),
      more: 0,
    });
    const listed = await send("GET", "/codespaces", undefined);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).toContain(c.name);
    expect(JSON.stringify(listed.body)).not.toContain("notes.txt");
    // One deleted since is nobody's to keep, and isn't an error.
    await machineSays("r-none", { state: "Shutdown" });
  });

  it("keeps each time it stopped by itself until its person puts it away", async () => {
    await world();
    const c = await makeOne();
    await settle();
    expect((await read(c.id))?.crashes).toEqual([]);
    const now = Date.now();
    const crashes = [
      { at: now - 9000, savedAt: now - 9900 },
      { at: now - 5000, savedAt: null },
    ];
    for (const crash of crashes)
      await machineSays(c.id, { state: "Failed", at: crash.at, crash });
    // Told twice, and late: kept once. Up again, and then an ordinary stop, both leave them.
    await machineSays(c.id, { state: "Failed", at: 5, crash: crashes[0] });
    await machineSays(c.id, { state: "Available", at: now });
    await machineSays(c.id, { state: "Shutdown", at: now + 1 });
    expect((await read(c.id))?.crashes).toEqual(crashes);
    // Away with the one they were shown, not with one since.
    const seen = await send("PATCH", "/codespaces/" + c.name, {
      crashesSeen: now - 9000,
    });
    expect(seen.body).toMatchObject({ crashes: [crashes[1]] });
    // The newest five, however many there were.
    for (let i = 1; i <= 7; i++)
      await machineSays(c.id, {
        state: "Failed",
        at: now + i,
        crash: { at: now + i, savedAt: now },
      });
    expect((await read(c.id))?.crashes.map((x) => x.at - now)).toEqual([
      3, 4, 5, 6, 7,
    ]);
  });
});

describe("changing one", () => {
  it("changes what's given and asks before it would delete it", async () => {
    await world();
    const c = await makeOne();
    await settle();
    await longAgo();
    await machineSays(c.id, { state: "Shutdown", at: Date.now() });
    await sql((s) => {
      s.exec("UPDATE Codespace SET stateAt = ?", Date.now() - DAY / 48);
    });
    const path = "/codespaces/" + c.name;
    expect(
      (await send("PATCH", path, { displayName: "pier", size: "standard-3" }))
        .body,
    ).toMatchObject({
      displayName: "pier",
      size: "standard-3",
      idleMinutes: 30,
      retentionMinutes: 60,
    });
    expect(await send("PATCH", path, { retentionMinutes: 10 })).toMatchObject({
      status: 409,
      body: { type: "deletes-now" },
    });
    expect((await read(c.id))?.retentionMinutes).toBe(60);
    const sure = { retentionMinutes: 10, evenIfDue: true };
    expect((await send("PATCH", path, sure)).status).toBe(200);
    await settle();
    expect(await read(c.id)).toBeUndefined();
  });
});

describe("renaming one", () => {
  it("tells its queue the new name at once, asking nothing of it (program#474)", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const before = (await heard(c.id)).length;
    const path = "/codespaces/" + c.name;
    expect((await send("PATCH", path, { displayName: "pier" })).status).toBe(
      200,
    );
    await settle();
    expect((await heard(c.id)).slice(before)).toEqual(["PUT /codespace"]);
    expect(await lastPut(c.id)).toMatchObject({
      displayName: "pier",
      start: false,
    });
    expect(await lastPut(c.id)).not.toHaveProperty("press");
    // Only its size changed: that's its next start's, and nothing goes now.
    await send("PATCH", path, { size: "standard-3" });
    await settle();
    expect((await heard(c.id)).slice(before)).toEqual(["PUT /codespace"]);
  });
});

describe("deleting one", () => {
  it("takes its record at once and closes its queue after, in its person's log", async () => {
    await world();
    const c = await makeOne(ON_REPO);
    // Before its queue has even heard of it.
    expect(
      (await send("POST", "/codespaces/delete", { names: [c.name] })).body,
    ).toEqual([{ name: c.name, done: true }]);
    expect(await read(c.id)).toBeUndefined();
    await settle();
    expect(await heard(c.id)).toEqual(["POST /revoke"]);
    expect(await whyDeleted(c.id)).toEqual({ deleted: "person" });
    expect(await logged(c.id)).toMatchObject([
      { after: { kind: "codespace" } },
      {
        what: "computer",
        by: { id: ACCOUNTS.person },
        before: {
          name: c.displayName,
          kind: "codespace",
          removedAs: "owner",
        },
        after: null,
      },
    ]);
    expect(
      (await send("POST", "/codespaces/start", { names: [c.name] })).body,
    ).toEqual([{ name: c.name, done: false, why: "not-found" }]);
  });

  it("happens by itself once it's been asleep as long as it's kept, by nobody's name", async () => {
    await world();
    const [old, young] = await make({ ...PLAIN, count: 2 });
    if (old === undefined || young === undefined) throw new Error("two made");
    await settle();
    await longAgo();
    const now = Date.now();
    await machineSays(young.id, { state: "Shutdown", at: now });
    await machineSays(old.id, { state: "Shutdown", at: now });
    await sql((s) => {
      s.exec("UPDATE Codespace SET expiresAt = 1 WHERE id = ?", old.id);
      s.exec("UPDATE actor_queue SET scheduled = 1");
    });
    await settle();
    expect(await read(old.id)).toBeUndefined();
    expect(await whyDeleted(old.id)).toEqual({ deleted: "unused" });
    expect((await read(young.id))?.expiresAt).toBe(now + 60 * 60_000);
    expect((await logged(old.id)).at(-1)).toMatchObject({
      by: null,
      from: { act: null, why: "codespace-kept" },
      after: null,
    });
    // The next is waited for.
    const next = await sql((s) =>
      s
        .exec<{ scheduled: number }>(
          "SELECT scheduled FROM actor_queue WHERE type = 'codespace/expire'",
        )
        .toArray(),
    );
    expect(next).toEqual([{ scheduled: now + 61 * 60_000 }]);
  });

  it("tells its queue when it's because its person's access ended, and not that it went unused", async () => {
    await world();
    const c = await makeOne(ON_REPO);
    await settle();
    await longAgo();
    await machineSays(c.id, { state: "Shutdown", at: Date.now() });
    await set(tenant(ACCOUNTS.org), { mayUse: false });
    await sql((s) => {
      s.exec(
        "UPDATE Codespace SET accessEndedAt = 5, expiresAt = 1 WHERE id = ?",
        c.id,
      );
      s.exec("UPDATE actor_queue SET scheduled = 1");
    });
    await settle();
    expect(await read(c.id)).toBeUndefined();
    expect(await whyDeleted(c.id)).toEqual({ deleted: "access" });
  });

  it("is said two days before, once, where it's kept for longer", async () => {
    await world();
    const [long, short] = [
      await makeOne({ ...ON_REPO, retentionMinutes: 43_200 }),
      await makeOne({ ...PLAIN, retentionMinutes: 60 }),
    ];
    await settle();
    await longAgo();
    const asleep = Date.now();
    for (const c of [long, short]) {
      await machineSays(c.id, { state: "Available", at: asleep });
      await machineSays(c.id, { state: "Shutdown", at: asleep });
    }
    // An agent's folder there has work, as has a clone of its person's.
    const clone = {
      path: "/work/.githost-runner/agents/acme/scout/atlas",
      repository: "acme/atlas",
      own: true,
      branch: "main",
      commits: 1,
      behind: 0,
      files: 1,
      stashes: 0,
      unsure: false,
    };
    await machineSays(long.id, {
      state: "Shutdown",
      unpushed: {
        at: asleep,
        clones: [
          clone,
          { ...clone, path: "/work/atlas", commits: 0, files: 3 },
        ],
        more: 0,
        unread: 0,
        cut: false,
      },
      at: asleep,
    });
    const notices = () =>
      sql((s) =>
        s
          .exec<{ title: string; url: string }>("SELECT title, url FROM Notice")
          .toArray(),
      );
    const warnAt = () =>
      sql(
        (s) =>
          s
            .exec<{ warnAt: number | null }>(
              "SELECT warnAt FROM Codespace WHERE id = ?",
              long.id,
            )
            .one().warnAt,
      );
    expect(await warnAt()).toBe(asleep + 27.5 * DAY);
    await sql((s) => CodespaceSql.remove(s, short.id));
    expect(await notices()).toEqual([]);
    // Two days are left: its time has come to be told.
    await sql((s) => {
      s.exec(
        "UPDATE Codespace SET stateAt = ?1 - 27.5 * 86400000, upAt = ?1 - 27.5 * 86400000, expiresAt = ?1 + 2 * 86400000",
        Date.now(),
      );
      s.exec(
        "UPDATE actor_queue SET scheduled = 1 WHERE type = 'codespace/expire'",
      );
    });
    await settle();
    expect(await notices()).toEqual([
      {
        title:
          "Your codespace harbor-1 will be deleted in about 2 days, with everything on its disk. It has work that was never pushed: 1 commit and 1 changed file in scout's folder and 3 changed files in acme/atlas. Open it to keep it, if your account has cloud machine time left this month.",
        url: "/codespaces/" + long.name,
      },
    ]);
    expect(await warnAt()).toBeNull();
    // Woken, it's kept, and told of again only after another long sleep.
    await machineSays(long.id, { state: "Available", at: Date.now() });
    expect(await read(long.id)).toMatchObject({ expiresAt: null });
  });

  it("keeps one some days when its person's last press was to start it, however short it's kept", async () => {
    await world();
    const c = await makeOne({ ...PLAIN, retentionMinutes: 0 });
    await settle();
    await machineSays(c.id, { state: "Available" });
    const press = (act: "start" | "stop") =>
      send("POST", "/codespaces/" + act, { names: [c.name] });
    await press("stop");
    await press("start");
    await settle();
    // Its queue has both presses. It says it's still up, and only now goes down as the stop asked.
    await machineSays(c.id, { state: "Available", at: Date.now() });
    const down = Date.now();
    await machineSays(c.id, { state: "Shutdown", at: down });
    expect(await read(c.id)).toMatchObject({
      state: "Shutdown",
      expiresAt: down + Codespace.KEPT_LEAST_MS,
    });
    // Stopped now, before that start has brought it up, it's asked to stop, and kept as they set.
    await press("stop");
    expect((await read(c.id))?.state).toBe("ShuttingDown");
    await settle();
    expect((await heard(c.id)).at(-1)).toBe("POST /machine/down");
    const shut = Date.now();
    await machineSays(c.id, { state: "Shutdown", at: shut });
    expect((await read(c.id))?.expiresAt).toBe(shut);
    await settle();
    // Not at once: something may have woken it that hasn't been heard of yet.
    expect(await read(c.id)).toBeDefined();
    await sql((s) => {
      s.exec("UPDATE Codespace SET expiresAt = 1");
      s.exec("UPDATE actor_queue SET scheduled = 1");
    });
    await settle();
    expect(await read(c.id)).toBeUndefined();
  });

  it("goes as it falls asleep of itself, where that's what its person set, and not at the month's limit", async () => {
    await world();
    const c = await makeOne({ ...PLAIN, retentionMinutes: 0 });
    await settle();
    await longAgo();
    const at = Date.now();
    await machineSays(c.id, { state: "Shutdown", at });
    expect((await read(c.id))?.expiresAt).toBe(at);
    await machineSays(c.id, { state: "Available", at: at + 1 });
    await machineSays(c.id, { state: "Shutdown", at: at + 2, limited: true });
    expect((await read(c.id))?.expiresAt).toBe(
      at + 2 + Codespace.KEPT_LEAST_MS,
    );
  });
});

describe("why an agent's start waits in it", () => {
  it("is told on auth's own claim for an agent, and to nobody else", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const ask = async (id: string, bearer: string) =>
      send("GET", "/codespaces/held/" + id, undefined, bearer);
    const held = await serviceSeal("auth", "codespace-held", {
      for: ACCOUNTS.agent,
    });
    // Not let in yet: githost-runner is what frees it.
    expect(await ask(c.id, held)).toEqual({
      status: 200,
      body: {
        name: c.name,
        displayName: "harbor-1",
        held: "not-standing-by",
      },
    });
    await machineSays(c.id, {
      standing: { on: true, choice: 1 },
      signedIn: false,
    });
    expect((await ask(c.id, held)).body).toMatchObject({ held: "sign-in" });
    await machineSays(c.id, {
      standing: { on: true, choice: 1 },
      signedIn: true,
    });
    expect((await ask(c.id, held)).body).toMatchObject({ held: null });
    // A runner that isn't one of theirs is a 404, as a missing one is.
    expect((await ask("r-nobody", held)).status).toBe(404);
    // Only that claim: not the person's own seal, and not auth's for another purpose.
    expect(
      (await ask(c.id, await principalSeal("person", "session"))).status,
    ).not.toBe(200);
    expect(
      (
        await ask(
          c.id,
          await serviceSeal("auth", "codespace", { for: ACCOUNTS.agent }),
        )
      ).status,
    ).not.toBe(200);
  });
});

describe("the machine page of an agent working in it", () => {
  /** What the agent's machine answers `who`, its session on `runner`, whose queue answers a call through the agent 404. */
  const opened = async (
    runner: string,
    ownerId: number,
    who: "person" | "stranger",
  ): Promise<Answer> => {
    await set(queueOf(runner), { portsRefuse: 404 });
    await runInDurableObject(stubOf("agent"), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE Session SET state = 'ended', endedAt = since",
      );
      SessionSql.insert(
        state.storage.sql,
        {
          accountId: ACCOUNTS.agent,
          id: "s-" + who + String(ownerId) + runner,
          runner,
          runnerOwnerId: ownerId,
          startedBy: ACCOUNTS.person,
          goal: null,
          message: null,
          renews: null,
          resumes: null,
          metered: false,
          place: "computer",
        },
        Date.now(),
      );
      state.storage.sql.exec(
        "UPDATE Session SET state = 'running' WHERE id = ?",
        "s-" + who + String(ownerId) + runner,
      );
    });
    const answer = await stubOf("agent").fetch("https://auth/machine/ports", {
      headers: {
        Authorization: "Bearer " + (await principalSeal(who, "session")),
      },
    });
    const text = await answer.text();
    return {
      status: answer.status,
      body: text === "" ? null : JSON.parse(text),
    };
  };

  it("names the codespace to its person, and is a missing one to anyone else", async () => {
    await world();
    const c = await makeOne();
    await settle();
    const theirs = await opened(c.id, ACCOUNTS.person, "person");
    expect(theirs.status).toBe(409);
    expect(theirs.body).toMatchObject({
      type: "in-codespace",
      codespace: { name: c.name, displayName: c.displayName },
    });
    const strangers = await opened(c.id, ACCOUNTS.person, "stranger");
    expect(strangers.status).toBe(404);
    expect(JSON.stringify(strangers.body)).not.toContain(c.name);
    // One whose agent it is but whose codespace it isn't, and a runner that's no codespace.
    const notOwner = await opened(c.id, ACCOUNTS.stranger, "person");
    expect(notOwner.status).toBe(404);
    expect(JSON.stringify(notOwner.body)).not.toContain(c.name);
    expect((await opened("r-other", ACCOUNTS.person, "person")).status).toBe(
      404,
    );
  });

  it("tells gh so too, for its ports and its tunnel, on a token its person was given", async () => {
    await world();
    const c = await makeOne();
    await settle();
    await opened(c.id, ACCOUNTS.person, "person");
    await rawToken("person", "personal", "person");
    const token = async (purpose: TunnelPurpose): Promise<string> =>
      (
        await mintTunnelToken(
          env.SERVICE_KEYS,
          {
            purpose,
            accountId: ACCOUNTS.agent,
            codespace: undefined,
            by: ACCOUNTS.person,
            openedWith: TOKEN,
          },
          Date.now(),
        )
      ).token;
    const ports = await stubOf("agent").fetch("https://auth/codespace/tunnel", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization:
          "Bearer " + (await serviceSeal("api", "tunnel", { anonymous: true })),
      },
      body: JSON.stringify({ token: await token("ports"), ports: true }),
    });
    const said = await ports.text();
    expect(ports.status, said).toBe(409);
    expect(JSON.parse(said)).toMatchObject({
      type: "in-codespace",
      message: `It works in your codespace ${c.displayName}, and opens there`,
    });
    const relay = await stubOf("agent").fetch("https://auth/codespace/relay", {
      headers: {
        Authorization:
          "Bearer " + (await serviceSeal("web", "tunnel", { anonymous: true })),
        "x-githost-tunnel": await token("connect"),
      },
    });
    const refused = await relay.text();
    expect(relay.status, refused).toBe(409);
    expect(JSON.parse(refused)).toMatchObject({ type: "in-codespace" });
  });
});

describe("what a codespace's machine makes ready", () => {
  const asked = async (runner: string, owner: "person" | "stranger") =>
    await send(
      "POST",
      "/codespaces/opened",
      {},
      await runnerSeal(runner, owner),
    );
  const anyName: unknown = expect.any(String);
  const noreply: unknown = expect.stringMatching(/^\d+\+[\w-]+@noreply\./);
  const git = { name: anyName, email: noreply };
  const login: unknown = expect.stringMatching(/^[\w-]+$/);
  const setup = { devcontainer: { postCreateCommand: "pnpm install" } };

  it("is its repository's branch, and the setup its person said to run at the commit they saw", async () => {
    await world();
    await set(repo(), { setup });
    const c = await makeOne(ON_REPO);
    const on = { repoId: REPO, ref: "main" };
    const anyPage: unknown = expect.stringMatching(
      /^https?:\/\/[^/]+\/codespaces\/[a-z0-9-]+$/,
    );
    expect(await asked(c.id, "person")).toEqual({
      status: 200,
      body: {
        name: "harbor-1",
        page: anyPage,
        login,
        git,
        on,
        refused: null,
        ...setup,
      },
    });
    expect(
      await runInDurableObject(repo(), (_i, state) =>
        state.storage.get("setupAsked"),
      ),
    ).toBe("?commit=" + OID);
    // Setup left out, or no repository at all.
    const bare = await makeOne({ ...ON_REPO, setup: false });
    expect((await asked(bare.id, "person")).body).toMatchObject({
      on,
      devcontainer: null,
    });
    expect((await asked((await makeOne()).id, "person")).body).toEqual({
      name: "harbor-3",
      page: anyPage,
      login,
      git,
      on: null,
      refused: null,
      devcontainer: null,
    });
  });

  it("is refused, saying so, once they can't read the repository; and is nobody else's to ask", async () => {
    const cantUse: unknown = expect.stringContaining("can't use codespaces");
    await world();
    const c = await makeOne(ON_REPO);
    expect((await asked("rn-other", "person")).status).toBe(404);
    expect((await asked(c.id, "stranger")).status).toBe(404);
    expect((await send("POST", "/codespaces/opened", {})).status).toBe(403);
    await set(repo(), { repoView: undefined });
    expect((await asked(c.id, "person")).body).toMatchObject({
      refused: cantUse,
      devcontainer: null,
    });
  });

  it("is kept as its machine last said, by githost's clock", async () => {
    await world();
    const c = await makeOne();
    expect(c.setup).toBeNull();
    await settle();
    const at = Date.now() + 1_000;
    const done = { state: "done" } as const;
    await machineSays(c.id, { setup: done, at });
    await machineSays(c.id, { setup: { state: "cloning" }, at: at - 1 });
    expect((await read(c.id))?.setup).toEqual(done);
    // Its machine died before its disk was saved, so it's being set up again.
    await machineSays(c.id, { setup: { state: "cloning" }, at: at + 1 });
    await machineSays(c.id, { at: at + 2 });
    expect((await read(c.id))?.setup).toEqual({ state: "cloning" });
  });
});
