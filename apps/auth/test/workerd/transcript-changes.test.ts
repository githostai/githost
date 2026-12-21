// What a session's agent has changed and not pushed: taken from its own runner alone and replaced whole,
// read by the conversation's readers alone, never kept where the conversation isn't, and gone with it.
import { reads } from "@githost/directory/d1";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as TranscriptChanges from "../../src/transcript/transcript-changes.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { makeWorld, principalSeal, runnerSeal, storeRunner } from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const REF = { accountId: AGENT, id: "s1" };
const PATH = "/transcripts/s1/changes";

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

const file = (path: string) => ({
  path,
  was: null,
  added: 3,
  deleted: 1,
  gone: false,
  new: false,
});
const clone = (...paths: string[]) => ({
  path: "shop",
  branch: "agents/prices",
  commits: 2,
  total: paths.length,
  unsure: false,
  files: paths.map(file),
});
const put = async (
  clones: unknown,
  bearer?: string,
): Promise<{ status: number; body: unknown }> =>
  await call(bearer ?? (await runnerSeal("r1", "person")), "PUT", { clones });
const readAs = async (
  as: "person" | "agent" | "stranger" | "admin",
): Promise<{ status: number; body: unknown }> =>
  await call(await principalSeal(as, "session"), "GET");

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

describe("what an agent changed and hasn't pushed", () => {
  it("is null before a look, then the newest look whole, an empty one included", async () => {
    expect((await readAs("person")).body).toEqual({ at: null, clones: [] });
    const before = Date.now();
    expect((await put([clone("a.ts", "b.ts")])).status).toBe(200);
    const first = (await readAs("person")).body;
    expect(first).toEqual({
      at: expect.any(Number) as number,
      clones: [clone("a.ts", "b.ts")],
    });
    expect(Reflect.get(Object(first), "at")).toBeGreaterThanOrEqual(before);
    await put([clone("c.ts")]);
    expect((await readAs("person")).body).toMatchObject({
      clones: [clone("c.ts")],
    });
    await put([]);
    expect((await readAs("person")).body).toEqual({
      at: expect.any(Number) as number,
      clones: [],
    });
  });

  it("is taken from the session's own runner alone", async () => {
    for (const bearer of [
      await runnerSeal("r2", "person"),
      await runnerSeal("r1", "stranger"),
      await principalSeal("person", "session"),
      await principalSeal("agent", "full"),
    ])
      expect((await put([clone("a.ts")], bearer)).body).toEqual({
        refused: "no-session",
      });
    expect((await readAs("person")).body).toEqual({ at: null, clones: [] });
  });

  it("is read by whoever reads the conversation, and is no such session to anyone else", async () => {
    await put([clone("a.ts")]);
    for (const as of ["stranger", "admin"] as const)
      expect((await readAs(as)).status, as).toBe(404);
    const narrow = await call(
      await principalSeal("person", "fine-grained"),
      "GET",
    );
    expect(narrow.status).toBe(404);
  });

  it("isn't kept where the conversation isn't, nor a day after its session ended", async () => {
    await inAgent((c) => {
      TranscriptSql.insertKept(c.sql, { accountId: AGENT, session: "s1" }, 0);
    });
    expect((await put([clone("a.ts")])).body).toEqual({ refused: "closed" });
    await inAgent((c) => {
      c.sql.exec("DELETE FROM Transcript");
      SessionSql.move(c.sql, REF, "ended", Date.now(), { why: "stopped" });
    });
    // What a stop left behind is looked at once it has ended.
    expect((await put([clone("a.ts")])).status).toBe(200);
    expect((await readAs("person")).body).toMatchObject({
      clones: [clone("a.ts")],
    });
    await inAgent((c) => {
      c.sql.exec(
        "UPDATE Session SET endedAt = ? WHERE id = 's1'",
        Date.now() - Transcript.OPEN_AFTER_END_MS - 1,
      );
    });
    expect((await put([])).body).toEqual({ refused: "closed" });
  });

  it("goes when the conversation is deleted, and none is taken after", async () => {
    await put([clone("a.ts")]);
    const gone = await call(
      await principalSeal("person", "session"),
      "DELETE",
      null,
      "/transcripts/s1",
    );
    expect(gone.status).toBe(204);
    expect((await readAs("person")).status).toBe(410);
    expect((await put([clone("a.ts")])).body).toEqual({ refused: "deleted" });
    const held = await inAgent((c) =>
      c.sql.exec("SELECT changes, changesAt FROM Transcript").toArray(),
    );
    expect(held).toEqual([{ changes: null, changesAt: null }]);
  });

  it("keeps names and counts alone, and refuses a path outside the agent's folder", async () => {
    await put([
      {
        ...clone(),
        total: 1,
        subject: "a commit's words",
        files: [{ ...file("a.ts"), text: "a file's words" }],
      },
    ]);
    expect(JSON.stringify((await readAs("person")).body)).not.toContain(
      "words",
    );
    for (const path of [
      "/Users/mara/shop/a.ts",
      "../a.ts",
      "src/../../a.ts",
      "C:\\shop\\a.ts",
    ]) {
      expect((await put([clone(path)])).status, path).toBe(422);
      expect((await put([{ ...clone(), path }])).status, path).toBe(422);
    }
    // Dots in a name are only a name.
    expect((await put([clone("a..b/...ts")])).status).toBe(200);
  });

  it("is at most MAX_CHANGES_BYTES, and total counts every file it lists", async () => {
    const long = "x".repeat(TranscriptChanges.MAX_CHANGES_BYTES);
    expect((await put([clone(long)])).status).toBe(413);
    expect((await put([{ ...clone("a", "b"), total: 1 }])).status).toBe(422);
    const cut = { ...clone("a", "b"), total: 812, unsure: true };
    expect((await put([cut])).status).toBe(200);
    expect((await readAs("person")).body).toMatchObject({ clones: [cut] });
  });
});
