// The pictures a session's agent looked at (githost/githost#764): taken from its own runner alone, under the
// hash of their bytes, read by the conversation's readers alone, the agent's last ones kept, and gone with
// the conversation.
import { reads } from "@githost/directory/d1";
import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as PicturesSql from "../../src/transcript/transcript-pictures-sql.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { makePast } from "./past-sessions.ts";
import { makeWorld, principalSeal, runnerSeal, storeRunner } from "./replay.ts";

const AGENT = ACCOUNTS.agent;
const REF = { accountId: AGENT, session: "s1" };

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

/** A PNG as far as its first bytes go, and one of its own for each `n`. */
const png = (n: number): Uint8Array =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0,
    0,
    0,
    0,
    n,
  ]);

const nameOf = async (bytes: Uint8Array): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");

async function put(
  bytes: Uint8Array,
  name?: string,
  bearer?: string,
): Promise<{ status: number; body: unknown }> {
  const response = await stub().fetch(
    "https://auth/transcripts/s1/pictures/" + (name ?? (await nameOf(bytes))),
    {
      method: "PUT",
      headers: {
        Authorization:
          "Bearer " + (bearer ?? (await runnerSeal("r1", "person"))),
      },
      body: bytes,
    },
  );
  return { status: response.status, body: await response.json() };
}

async function get(
  bytes: Uint8Array,
  as: "person" | "agent" | "stranger" | "admin",
): Promise<{ status: number; type: string | null; bytes: Uint8Array }> {
  const response = await stub().fetch(
    "https://auth/transcripts/s1/pictures/" + (await nameOf(bytes)),
    {
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, "session")),
      },
    },
  );
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    bytes: new Uint8Array(await response.arrayBuffer()),
  };
}

/** The rows written while `run` does its work, each an index's entry or a row, and an alarm set. */
async function written(run: () => Promise<unknown>): Promise<number> {
  const cursors: { readonly rowsWritten: number }[] = [];
  let alarms = 0;
  await inAgent((c) => {
    const exec = c.sql.exec.bind(c.sql);
    const setAlarm = c.storage.setAlarm.bind(c.storage);
    Object.defineProperty(c.sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      },
    });
    Object.defineProperty(c.storage, "setAlarm", {
      configurable: true,
      value: (at: number) => {
        alarms++;
        return setAlarm(at);
      },
    });
  });
  await run();
  return cursors.reduce((n, c) => n + c.rowsWritten, alarms);
}

/** Pictures of an earlier session of the agent's, `n` of them, one gone past the most. */
const earlier = (n: number): Promise<void> =>
  inAgent((c) => {
    for (let i = 0; i < n; i++)
      PicturesSql.insert(
        c.sql,
        { ...REF, session: "earlier" },
        "f" + String(i),
        { objectKey: "k" + String(i), type: "image/png", bytes: 1 },
        Date.now(),
        Transcript.MAX_PICTURES,
        0,
      );
  });

const stored = async (): Promise<number> =>
  (await env.transcripts.list({ prefix: "transcripts/" })).objects.length;

/** The retention pass, once what it lets go is past its grace. */
const clearUp = async (): Promise<void> =>
  await inAgent(async (c) => {
    const mark = TranscriptSql.selectRetention(c.sql, AGENT);
    if (mark === undefined) throw new Error("nothing due");
    await TranscriptOps.retain(
      c,
      mark.generation,
      Date.now() + 2 * Transcript.GONE_GRACE_MS,
    );
  });

beforeEach(async () => {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  const { objects } = await env.transcripts.list({ prefix: "transcripts/" });
  if (objects.length > 0)
    await env.transcripts.delete(objects.map((o) => o.key));
  await inAgent((c) => {
    const ref = { accountId: AGENT, id: "s1" };
    SessionSql.insert(
      c.sql,
      {
        ...ref,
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
    SessionSql.move(c.sql, ref, "running", Date.now(), {});
  });
});

describe("the pictures an agent looked at", () => {
  it("are read back as they were sent, by whoever may read the conversation and nobody else", async () => {
    expect(await put(png(1))).toEqual({ status: 200, body: { kept: true } });
    for (const as of ["person", "agent"] as const)
      expect(await get(png(1), as)).toEqual({
        status: 200,
        type: "image/png",
        bytes: png(1),
      });
    for (const as of ["stranger", "admin"] as const)
      expect((await get(png(1), as)).status).toBe(404);
    expect((await get(png(2), "person")).status).toBe(404);
  });

  it("are named in the conversation as their runner named them", async () => {
    const image = {
      type: "image",
      picture: await nameOf(png(1)),
      media_type: "image/png",
      bytes: 13,
      width: 1280,
      height: 720,
    };
    const line = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            is_error: false,
            content: [image, { type: "image", picture: "../s2", bytes: -1 }],
          },
        ],
      },
    };
    const sent = await stub().fetch("https://auth/transcripts/s1?start=0", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await runnerSeal("r1", "person")),
      },
      body: JSON.stringify(line) + "\n",
    });
    expect(sent.status).toBe(200);
    const page = await stub().fetch("https://auth/transcripts/s1?from=0", {
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    const { text } = await page.json<{ text: string }>();
    expect(JSON.parse(text)).toMatchObject({
      message: { content: [{ content: [image, { type: "image" }] }] },
    });
    expect(text).not.toContain("../s2");
  });

  it("are kept once, however often one is sent", async () => {
    await put(png(1));
    expect((await put(png(1))).body).toEqual({ kept: true });
    expect(await stored()).toBe(1);
  });

  it("are refused where they're no picture, or not the one their name says", async () => {
    const page = new TextEncoder().encode("<svg onload='alert(1)'/>");
    expect((await put(page)).body).toEqual({ refused: "not-a-picture" });
    expect((await put(png(1), await nameOf(png(2)))).status).toBe(422);
    expect((await put(png(1), "../s2")).status).toBe(404);
    expect(await stored()).toBe(0);
  });

  it("are taken from the session's own runner alone", async () => {
    const other = await runnerSeal("r2", "person");
    expect((await put(png(1), undefined, other)).body).toEqual({
      refused: "no-session",
    });
    expect(await stored()).toBe(0);
  });

  it("go oldest first past the agent's most, and one looked at again isn't the oldest", async () => {
    await put(png(1));
    await put(png(2));
    // The rest of what it may keep, each looked at after those two.
    await earlier(Transcript.MAX_PICTURES - 2);
    await put(png(1));
    await put(png(3));
    expect((await get(png(1), "person")).status).toBe(200);
    expect((await get(png(2), "person")).status).toBe(404);
    expect((await get(png(3), "person")).status).toBe(200);
    await clearUp();
    expect(await stored()).toBe(2);
  });

  it("go when the conversation is deleted, and none is taken after", async () => {
    await put(png(1));
    const deleted = await stub().fetch("https://auth/transcripts/s1", {
      method: "DELETE",
      headers: {
        Authorization: "Bearer " + (await principalSeal("person", "session")),
      },
    });
    expect(deleted.status).toBe(204);
    expect((await get(png(1), "person")).status).toBe(410);
    expect((await put(png(2))).body).toEqual({ refused: "deleted" });
    await clearUp();
    expect(await stored()).toBe(0);
  });

  it("write at most the rows their routes and the retention pass declare", async () => {
    // The dearest one: the first thing said in its session, past the agent's most, with no pass queued.
    await earlier(Transcript.MAX_PICTURES);
    const put201 = await written(async () => {
      expect((await put(png(1))).body).toEqual({ kept: true });
    });
    // The dearest pass: all of them go at once, as their session's record is gone.
    const pass = await written(clearUp);
    // Measured: 10, of the 12 its route declares.
    expect(put201).toBeLessThanOrEqual(12);
    // Measured: 603 for 199 of them and the pass's own, of the 1,000 declared beside its other items.
    expect(pass).toBeLessThanOrEqual(1000);
  });

  it("go when the days its program set for the conversation are over", async () => {
    await inAgent((c) => {
      TranscriptOps.begin(c, "s1", 7);
    });
    await put(png(1));
    await inAgent((c) => {
      const ref = { accountId: AGENT, id: "s1" };
      const ended = Date.now() - 100 * Transcript.DAY_MS;
      c.storage.transactionSync(() => {
        SessionSql.move(c.sql, ref, "ended", ended, { why: "stopped" });
        TranscriptOps.sessionEnded(c, "s1", ended);
      });
    });
    // One pass lets it go, and the next, a grace later, deletes it.
    await clearUp();
    expect((await get(png(1), "person")).status).toBe(404);
    await inAgent(async (c) => {
      const mark = TranscriptSql.selectRetention(c.sql, AGENT);
      await TranscriptOps.retain(
        c,
        mark?.generation ?? 0,
        Date.now() + 5 * Transcript.GONE_GRACE_MS,
      );
    });
    expect(await stored()).toBe(0);
  });

  it("stays with its conversation past the sessions the agent keeps, for the same readers (githost#765)", async () => {
    expect((await put(png(1))).status).toBeLessThan(300);
    await inAgent((c) => {
      SessionSql.move(
        c.sql,
        { accountId: AGENT, id: "s1" },
        "ended",
        Date.now(),
        {},
      );
      makePast(c.sql, AGENT);
      expect(
        SessionSql.select(c.sql, { accountId: AGENT, id: "s1" }),
      ).toBeUndefined();
    });
    expect((await get(png(1), "person")).status).toBe(200);
    expect((await get(png(1), "agent")).status).toBe(200);
    expect((await get(png(1), "stranger")).status).toBe(404);
    expect((await get(png(1), "admin")).status).toBe(404);
  });
});
