// What a session has listening on its machine (program#474): taken from its own runner alone and replaced whole,
// read by who may open the machine alone, and gone from view with its session.
import { reads } from "@githost/directory/d1";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as SessionApps from "../../src/session-apps/session-apps.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { makeWorld, principalSeal, runnerSeal, storeRunner } from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const REF = { accountId: AGENT, id: "s1" };
const PATH = "/session/s1/apps";

const stub = () =>
  env.AccountDomain.getByName(Account.objectName({ accountId: AGENT }));

function inAgent<R>(run: (context: Account.Context) => R): Promise<R> {
  return runInDurableObject(stub(), (instance) => {
    if (!(instance instanceof AccountDomain)) throw new Error("not an Account");
    const context = instance.initContext(
      reads(env.directory),
      reads(env.signin),
    );
    if (context === undefined) throw new Error("not constructed");
    return run(context);
  });
}

async function call(
  bearer: string,
  method: string,
  body: unknown = null,
  path = PATH,
): Promise<{ status: number; body: unknown }> {
  const response = await stub().fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : (JSON.parse(text) as unknown),
  };
}

const vite = { port: 4321, program: "node vite" };
const put = async (
  apps: unknown,
  bearer?: string,
  path = PATH,
): Promise<{ status: number; body: unknown }> =>
  await call(
    bearer ?? (await runnerSeal("r1", "person")),
    "PUT",
    { apps },
    path,
  );
const readAs = async (
  as: "person" | "agent" | "stranger" | "admin",
): Promise<{ status: number; body: unknown }> =>
  await call(await principalSeal(as, "session"), "GET", null, "/session/apps");
const moved = async (to: "asleep" | "ended"): Promise<void> => {
  await inAgent((c) => {
    SessionSql.move(c.sql, REF, to, Date.now(), {});
  });
};

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await inAgent((c) => {
    SessionSql.insert(
      c.sql,
      {
        ...REF,
        runner: "r1",
        runnerOwnerId: ACCOUNTS.person,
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
    SessionSql.move(c.sql, REF, "running", Date.now(), {});
  });
});

describe("what a session has listening", () => {
  it("is null before a word of it, then the newest list whole, an empty one included", async () => {
    expect(await readAs("person")).toEqual({ status: 200, body: null });
    expect((await put([{ port: 8000, program: null }, vite])).status).toBe(200);
    expect((await readAs("person")).body).toEqual({
      session: "s1",
      running: true,
      apps: [vite, { port: 8000, program: null }],
      at: expect.any(Number) as number,
    });
    await put([]);
    expect((await readAs("person")).body).toMatchObject({ apps: [] });
  });

  it("writes nothing for the same list again", async () => {
    await put([vite]);
    await inAgent((c) => c.sql.exec("UPDATE SessionApps SET at = 1"));
    await put([vite]);
    expect((await readAs("person")).body).toMatchObject({ at: 1 });
    await put([]);
    expect((await readAs("person")).body).not.toMatchObject({ at: 1 });
  });

  it("is taken from the open session's own runner alone", async () => {
    for (const bearer of [
      await runnerSeal("r2", "person"),
      await runnerSeal("r1", "stranger"),
    ])
      expect((await put([vite], bearer)).body).toEqual({
        refused: "no-session",
      });
    for (const as of ["person", "agent"] as const)
      expect(
        (await put([vite], await principalSeal(as, "session"))).status,
        as,
      ).toBeGreaterThanOrEqual(400);
    expect((await put([vite], undefined, "/session/s2/apps")).body).toEqual({
      refused: "no-session",
    });
    expect((await readAs("person")).body).toBeNull();
  });

  it("is read by who may open the machine, and by nobody else", async () => {
    await put([vite]);
    for (const as of ["stranger", "admin", "agent"] as const) {
      const r = await readAs(as);
      expect(r.status, as).toBe(404);
      expect(JSON.stringify(r.body), as).not.toContain("vite");
    }
    const narrow = await call(
      await principalSeal("person", "fine-grained"),
      "GET",
      null,
      "/session/apps",
    );
    expect(narrow.status).toBeGreaterThanOrEqual(400);
  });

  it("is what stopped with it while the session sleeps, and nothing once it ends", async () => {
    await put([vite]);
    await moved("asleep");
    expect((await readAs("person")).body).toMatchObject({
      running: false,
      apps: [vite],
    });
    await moved("ended");
    expect((await readAs("person")).body).toBeNull();
    expect((await put([vite])).body).toEqual({ refused: "no-session" });
  });

  it("keeps a port and a name alone, and refuses a path, a command line and too many", async () => {
    await put([{ ...vite, args: "a secret" }]);
    expect(JSON.stringify((await readAs("person")).body)).not.toContain(
      "secret",
    );
    for (const program of [
      "/srv/shop/server",
      "node --port 1",
      "a\\b",
      "a\nb",
      "",
      "x".repeat(SessionApps.MAX_PROGRAM + 1),
    ])
      expect((await put([{ port: 1, program }])).status, program).toBe(422);
    for (const port of [0, 65_536, 1.5, "80"])
      expect((await put([{ port, program: null }])).status).toBe(422);
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ port: i + 1, program: null }));
    expect((await put(many(SessionApps.MAX_APPS))).status).toBe(200);
    expect((await put(many(SessionApps.MAX_APPS + 1))).status).toBe(422);
  });
});
