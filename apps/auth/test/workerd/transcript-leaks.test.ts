// githost credentials in a transcript append (src/transcript/transcript-leaks.ts): redacted before
// they're stored; those of anyone outside the agent's chain ended at once; the agent's own and its
// person's left working, unless one was split across appends, whose first half is stored already.
// And the same for bytes stored before, found by a rescan (src/transcript/transcript-rescan-ops.ts).
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { credentialHash } from "@githost/lib/claims-cache";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type * as Session from "../../src/session/session.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import { whereFor } from "../../src/transcript/transcript-leaks.ts";
import * as TranscriptRescanSql from "../../src/transcript/transcript-rescan-sql.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  makeWorld,
  rawToken,
  runnerSeal,
  serviceSeal,
  storeRunner,
  stubOf,
} from "./replay.ts";

const AGENT = ACCOUNTS.agent;

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      const ref = { accountId: AGENT, id: "s1" };
      const at = Date.now();
      SessionSql.insert(
        context.sql,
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
        },
        at,
      );
      SessionSql.move(context.sql, ref, "running", at, {});
    },
  );
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  if (listed.objects.length > 0)
    await env.transcripts.delete(listed.objects.map((o) => o.key));
}

async function append(start: number, text: string): Promise<void> {
  const r = await stubOf("agent").fetch(
    "https://auth/transcripts/s1?start=" + String(start),
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (await runnerSeal("r1", "person")),
      },
      body: text,
    },
  );
  expect(r.status, await r.clone().text()).toBe(200);
  await r.body?.cancel();
}

/** Every byte stored for s1, in order. */
async function stored(): Promise<string> {
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  const parts = await Promise.all(
    listed.objects.map(async (o) => ({
      key: o.key,
      text: (await (await env.transcripts.get(o.key))?.text()) ?? "",
    })),
  );
  // Keys hold each part's start, zero-padded: in key order is in offset order.
  return parts
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((p) => p.text)
    .join("");
}

async function verifies(as: FixtureAccount, token: string): Promise<number> {
  const r = await stubOf(as).fetch("https://auth/verify", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ aud: ["repo"], rid: "test", meter: null }),
  });
  await r.body?.cancel();
  return r.status;
}

const secretOf = (token: string): string => token.slice(4, 47);

describe("a transcript append holding githost credentials", () => {
  it("stores them redacted, ends a stranger's, and leaves the agent's person's working", async () => {
    await world();
    const stranger = await rawToken("admin", "personal", "admin");
    const person = await rawToken("person", "personal", "person");
    const line = `{"out":"ADMIN=${stranger} OWNER=${person}"}\n`;
    await append(0, line);
    const text = await stored();
    expect(text.length).toBe(line.length);
    expect(text).not.toContain(secretOf(stranger));
    expect(text).not.toContain(secretOf(person));
    expect(text).toContain("*".repeat(43));
    expect(await verifies("admin", stranger)).toBe(401);
    expect(await verifies("person", person)).toBe(200);
  });

  it("ends the agent's own token when it's split across two appends", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    const first = `{"out":"T=${own.slice(0, 30)}`;
    const second = `${own.slice(30)}"}\n`;
    await append(0, first);
    await append(first.length, second);
    expect(await verifies("agent", own)).toBe(401);
    // What could still be redacted was: none of the second half's secret is stored.
    expect(await stored()).not.toContain(own.slice(30, 47));
  });

  it("leaves the agent's own token working when it's whole in one append", async () => {
    await world();
    const own = await rawToken("agent", "personal", "agent");
    await append(0, `{"out":"T=${own}"}\n`);
    expect(await stored()).not.toContain(secretOf(own));
    expect(await verifies("agent", own)).toBe(200);
  });

  it("ends a stranger's credential from the queue, past an append's own calls", async () => {
    await world();
    const stranger = await rawToken("admin", "personal", "admin");
    const hash = await credentialHash(stranger);
    // What an append queues once it has made MAX_REVOKE_NOW calls, or when the account didn't answer.
    await inAgent(async (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "transcript/leaked",
          accountId: ACCOUNTS.admin,
          hashes: [hash],
          where: "in an agent's session transcript on githost",
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      // A request arms the alarm on its way out; this write isn't one.
      await c.storage.setAlarm(Date.now());
    });
    expect(await verifies("admin", stranger)).toBe(200);
    await runDurableObjectAlarm(stubOf("agent"));
    expect(await verifies("admin", stranger)).toBe(401);
  });

  it("settles a queued credential naming an account this instance never made, without retrying", async () => {
    await world();
    await inAgent(async (c) => {
      QueueSql.enqueue(
        c.sql,
        {
          type: "transcript/leaked",
          // The right shape, from somewhere else: no Account here is this one.
          accountId: 987_654_321,
          hashes: ["0".repeat(64)],
          where: "in an agent's session transcript on githost",
        },
        { priority: Queue.PRIORITY_BACKGROUND },
      );
      await c.storage.setAlarm(Date.now());
    });
    await runDurableObjectAlarm(stubOf("agent"));
    const left = await inAgent(
      (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'transcript/leaked'",
          )
          .one().n,
    );
    expect(left).toBe(0);
  });

  it("names the session only to the agent's own people", () => {
    const chain = new Set<number>([AGENT, ACCOUNTS.person]);
    expect(whereFor(chain, ACCOUNTS.person, "s-1")).toContain("s-1");
    const told = whereFor(chain, ACCOUNTS.admin, "s-1");
    expect(told).not.toContain("s-1");
    expect(told).not.toContain("your agent");
  });
});

/** Run `f` in the agent's object, with its Context. */
async function inAgent<T>(
  f: (context: NonNullable<ReturnType<AccountDomain["initContext"]>>) => T,
): Promise<T> {
  return await runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    (instance) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const context = instance.initContext();
      if (context === undefined) throw new Error("not constructed");
      return f(context);
    },
  );
}

/** POST /transcripts/rescan at `as`'s object, as api for the site administrator. */
async function startRescan(
  as: FixtureAccount,
  body: Session.TranscriptRescanBody,
): Promise<{ status: number; state: Session.TranscriptRescanState }> {
  const r = await stubOf(as).fetch("https://auth/transcripts/rescan", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await serviceSeal("api", "transcript-rescan", {
          for: ACCOUNTS.admin,
        })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return {
    status: r.status,
    state: await r.json<Session.TranscriptRescanState>(),
  };
}

/** GET /transcripts/rescan at `as`'s object, as api for the site administrator. */
async function readRescan(
  as: FixtureAccount,
): Promise<{ status: number; state: Session.TranscriptRescanRead | null }> {
  const r = await stubOf(as).fetch("https://auth/transcripts/rescan", {
    headers: {
      Authorization:
        "Bearer " +
        (await serviceSeal("api", "transcript-rescan", {
          for: ACCOUNTS.admin,
        })),
    },
  });
  return {
    status: r.status,
    state: await r.json<Session.TranscriptRescanRead | null>(),
  };
}

/** Run the agent's alarm until its rescan is done. */
async function drainRescan(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const r = await inAgent((c) => TranscriptRescanSql.select(c.sql, AGENT));
    if (r?.doneAt !== null && r?.doneAt !== undefined) return;
    await runDurableObjectAlarm(stubOf("agent"));
  }
  throw new Error("the rescan never finished");
}

/** Each part of s1 as stored now, through its row's key, in order. */
async function partsNow(): Promise<{ key: string; text: string }[]> {
  const rows = await inAgent((c) =>
    c.sql
      .exec<{ objectKey: string }>(
        "SELECT objectKey FROM TranscriptPart WHERE accountId = ? AND session = 's1' ORDER BY start",
        AGENT,
      )
      .toArray(),
  );
  return await Promise.all(
    rows.map(async ({ objectKey }) => ({
      key: objectKey,
      text: (await (await env.transcripts.get(objectKey))?.text()) ?? "",
    })),
  );
}

const goneKeys = (): Promise<string[]> =>
  inAgent((c) =>
    c.sql
      .exec<{ objectKey: string }>(
        "SELECT objectKey FROM TranscriptGone WHERE accountId = ?",
        AGENT,
      )
      .toArray()
      .map((r) => r.objectKey),
  );

describe("a rescan of transcripts stored before they were scanned", () => {
  it("redacts the chain's in place, ends a stranger's and a split one, and lets go of the old bytes", async () => {
    await world();
    const stranger = await rawToken("admin", "personal", "admin");
    const person = await rawToken("person", "personal", "person");
    const own = await rawToken("agent", "personal", "agent");
    const marker = crypto.randomUUID();
    // Three parts as they'd have been stored with no scan: the person's and the stranger's whole in
    // the first, the agent's own split across the second and third.
    const texts = [
      `{"m":"${marker}","out":"OWNER=${person} ADMIN=${stranger}"}\n`,
      `{"m":"${marker}","out":"T=${own.slice(0, 30)}`,
      `${own.slice(30)}"}\n`,
    ];
    const ref = { accountId: AGENT, session: "s1" };
    const keys: string[] = [];
    let start = 0;
    for (const [i, text] of texts.entries()) {
      const key = Transcript.partKey(ref, start, "planted-" + String(i));
      await env.transcripts.put(key, text);
      keys.push(key);
      start += text.length;
    }
    const total = start;
    const wholeKey = Transcript.wholeKey(ref, "planted");
    await env.transcripts.put(wholeKey, texts.join(""));
    await inAgent((c) => {
      const now = Date.now();
      let at = 0;
      for (const [i, text] of texts.entries()) {
        TranscriptSql.appendPart(
          c.sql,
          ref,
          { start: at, length: text.length, objectKey: keys[i] ?? "" },
          false,
          now,
        );
        at += text.length;
      }
      // The live scanner's tail, as it was kept: the last bytes stored.
      const all = new TextEncoder().encode(texts.join(""));
      TranscriptSql.upsertTail(c.sql, ref, total, all.slice(all.length - 70));
      // A whole assembled from those bytes.
      TranscriptSql.startWhole(
        c.sql,
        { ...ref, keptFrom: 0, upTo: total, objectKey: wholeKey, askedAt: now },
        now,
      );
      TranscriptSql.stepWhole(
        c.sql,
        { ...ref, objectKey: wholeKey },
        { done: total, uploadId: null, etags: "[]", readyAt: now },
      );
    });

    const started = await startRescan("agent", {});
    expect(started.status).toBe(200);
    expect(started.state).toMatchObject({
      doneAt: null,
      session: "",
      at: 0,
      redacted: 0,
      ended: 0,
    });
    await drainRescan();

    // Every secret written over with `*` where it was, the length unchanged; the split one's second
    // half as far as it's in the third part.
    const joined = texts.join("");
    const expected = joined.split("");
    for (const token of [person, stranger, own]) {
      const at = joined.indexOf(token);
      const from =
        token === own ? (texts[0]?.length ?? 0) + (texts[1]?.length ?? 0) : 0;
      for (let i = Math.max(at + 4, from); i < at + 47; i++) expected[i] = "*";
    }
    const now = await partsNow();
    expect(now.map((p) => p.text).join("")).toBe(expected.join(""));
    expect(now.map((p) => p.text.length)).toEqual(texts.map((t) => t.length));
    // The first and third parts were rewritten at new keys; the second held nothing whole.
    expect(now[0]?.key).not.toBe(keys[0]);
    expect(now[1]?.key).toBe(keys[1]);
    expect(now[2]?.key).not.toBe(keys[2]);
    const gone = await goneKeys();
    expect(gone).toContain(keys[0]);
    expect(gone).toContain(keys[2]);
    expect(gone).not.toContain(now[0]?.key);
    // The whole assembled from the old bytes is let go too.
    expect(gone).toContain(wholeKey);
    expect(
      await inAgent((c) => TranscriptSql.selectWhole(c.sql, ref)),
    ).toBeUndefined();
    // The live scanner's tail is as stored now.
    const tail = await inAgent((c) =>
      TranscriptSql.selectTail(c.sql, ref, total),
    );
    expect(new TextDecoder().decode(tail)).toBe(expected.join("").slice(-70));

    expect(await verifies("admin", stranger)).toBe(401);
    expect(await verifies("agent", own)).toBe(401);
    expect(await verifies("person", person)).toBe(200);

    const done = await inAgent((c) => TranscriptRescanSql.select(c.sql, AGENT));
    expect(done?.doneAt).not.toBeNull();
    expect(done).toMatchObject({
      session: "s1",
      at: total,
      redacted: 1,
      ended: 2,
    });

    // Asked again without `again`: where it stands, not started over.
    const again = await startRescan("agent", {});
    expect(again.status).toBe(200);
    expect(again.state).toEqual({
      startedAt: done?.startedAt,
      doneAt: done?.doneAt,
      session: "s1",
      at: total,
      redacted: 1,
      ended: 2,
    });

    // With `again`, it starts over, and finds nothing left to answer.
    const over = await startRescan("agent", { again: true });
    expect(over.state).toMatchObject({ doneAt: null, session: "", at: 0 });
    await drainRescan();
    expect(
      await inAgent((c) => TranscriptRescanSql.select(c.sql, AGENT)),
    ).toMatchObject({ redacted: 0, ended: 0 });
    expect((await partsNow()).map((p) => p.key)).toEqual(now.map((p) => p.key));
  });

  it("records whose credentials it found outside the chain, ended or already redacted, and their kinds", async () => {
    await world();
    const live = await rawToken("admin", "personal", "admin");
    const stars = "*".repeat(43);
    // Written over before: a stranger's personal token and refresh token, the person's web session
    // and the agent's own session token (the chain's, so not recorded).
    const text =
      `{"out":"A=ghp_${stars}.1.${String(ACCOUNTS.stranger)} B=${live} ` +
      `C=ghr_${stars}.1.${String(ACCOUNTS.stranger)} D=gho_${stars}.1.${String(ACCOUNTS.person)} ` +
      `E=gha_${stars}.1.${String(AGENT)}"}\n`;
    const ref = { accountId: AGENT, session: "s1" };
    const key = Transcript.partKey(ref, 0, "planted-holders");
    await env.transcripts.put(key, text);
    await inAgent((c) => {
      TranscriptSql.appendPart(
        c.sql,
        ref,
        { start: 0, length: text.length, objectKey: key },
        false,
        Date.now(),
      );
    });

    await startRescan("agent", {});
    await drainRescan();
    const expected = [
      { id: ACCOUNTS.stranger, kind: "p" },
      { id: ACCOUNTS.stranger, kind: "r" },
      { id: ACCOUNTS.admin, kind: "p" },
    ];
    const read = await readRescan("agent");
    expect(read.status).toBe(200);
    expect(read.state).toMatchObject({
      redacted: 0,
      ended: 1,
      holders: expected,
      holders_more: false,
    });
    expect(await verifies("admin", live)).toBe(401);

    // Started again, the last one's pairs go before it records its own: the live one, redacted now,
    // is found again as a shape.
    await inAgent((c) => {
      TranscriptRescanSql.insertHolders(c.sql, AGENT, [{ id: 999, kind: "n" }]);
    });
    expect((await readRescan("agent")).state?.holders).toContainEqual({
      id: 999,
      kind: "n",
    });
    const over = await startRescan("agent", { again: true });
    expect(over.status).toBe(200);
    expect((await readRescan("agent")).state?.holders).toEqual([]);
    await drainRescan();
    expect(await readRescan("agent")).toMatchObject({
      status: 200,
      state: { redacted: 0, ended: 0, holders: expected, holders_more: false },
    });
  });

  it("is an agent's only: 404 at a person's object; a read starts nothing", async () => {
    await world();
    expect((await startRescan("person", {})).status).toBe(404);
    expect((await readRescan("person")).status).toBe(404);
    expect(await readRescan("agent")).toEqual({ status: 200, state: null });
    expect(
      await inAgent((c) => TranscriptRescanSql.select(c.sql, AGENT)),
    ).toBeUndefined();
  });
});
