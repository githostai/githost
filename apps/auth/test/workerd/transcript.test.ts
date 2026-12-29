// Transcripts beyond their fixtures: a runner appends by offset, so a retry repeats nothing and a
// closed one takes no more; only the session's runner appends; a reader pages through it, the part
// holding `from` at a time; one is kept past its session's row, and one whose days passed or that
// was deleted is let go, its R2 objects deleted a grace later; and each route's calls counted against its row in routes.ts.
import { reads } from "@githost/directory/d1";
import type { R2Bucket } from "@cloudflare/workers-types";
import {
  getAuthClaims,
  importIssuerKeys,
  type OpenedNow,
} from "@githost/lib/claims";
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import tailOnRow from "../../migrations/transcript/0005-tail-on-row.sql";
import goesAt from "../../migrations/transcript-goes/0001-goes-at.sql";
import * as Account from "../../src/account/account.ts";
import { AccountDomain } from "../../src/account/account-domain.ts";
import type { Env } from "../../src/cloudflare.ts";
import type { Caller } from "../../src/route-guard.ts";
import { ACCOUNT_ROUTES, maxSubrequests } from "../../src/routes.ts";
import * as SessionSql from "../../src/session/session-sql.ts";
import * as Session from "../../src/session/session.ts";
import * as Transcript from "../../src/transcript/transcript.ts";
import * as TranscriptAnswers from "../../src/transcript/transcript-answers.ts";
import * as AnswersSql from "../../src/transcript/transcript-answers-sql.ts";
import * as PicturesSql from "../../src/transcript/transcript-pictures-sql.ts";
import * as TranscriptActor from "../../src/transcript/transcript-actor.ts";
import * as TranscriptDomain from "../../src/transcript/transcript-domain.ts";
import * as MachineSql from "../../src/machine/machine-sql.ts";
import * as TranscriptMoment from "../../src/transcript/transcript-moment.ts";
import * as TranscriptOps from "../../src/transcript/transcript-ops.ts";
import * as TranscriptSql from "../../src/transcript/transcript-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import {
  makeWorld,
  principalSeal,
  runnerSeal,
  setChain,
  setMembers,
  storeRunner,
} from "./replay.ts";
import { makePast } from "./past-sessions.ts";
import { countRowsAt, expectWithinRoute } from "./rows-at.ts";
import { expectWithin, spentBy } from "./rows-spent.ts";

const AGENT = ACCOUNTS.agent;

function inAgent<R>(
  run: (context: Account.Context) => R | Promise<R>,
): Promise<R> {
  return runInDurableObject(
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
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

/** The agent's session `id` on the person's runner r1, running. */
function seedSession(context: Account.Context, id: string, at: number): void {
  const ref = { accountId: AGENT, id };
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
      place: "computer",
    },
    at,
  );
  SessionSql.move(context.sql, ref, "running", at, {});
}

/** The world: the agent with session s1 on its person owner's runner r1. */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  await storeRunner("person", false);
  await inAgent((c) => {
    seedSession(c, "s1", Date.now());
  });
}

async function call(
  bearer: string,
  method: string,
  path: string,
  body: string | null,
): Promise<{ status: number; body: unknown }> {
  const response = await env.AccountDomain.getByName(
    Account.objectName({ accountId: AGENT }),
  ).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === null ? {} : { body }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const r1 = (): Promise<string> => runnerSeal("r1", "person");

async function append(
  start: number,
  text: string,
  final = false,
  bearer?: string,
): Promise<unknown> {
  const answer = await call(
    bearer ?? (await r1()),
    "POST",
    "/transcripts/s1?start=" + String(start) + (final ? "&final=true" : ""),
    text,
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

async function read(
  from: number,
  as: "person" | "agent" | "stranger" | "admin" = "person",
  credential: "session" | "fine-grained" = "session",
) {
  return await call(
    await principalSeal(as, credential),
    "GET",
    "/transcripts/s1?from=" + String(from),
    null,
  );
}

/** The R2 keys under the agent's transcripts. */
async function objects(): Promise<string[]> {
  const listed = await env.transcripts.list({
    prefix: "transcripts/" + String(AGENT) + "/",
  });
  return listed.objects.map((o) => o.key);
}

async function emptyBucket(): Promise<void> {
  const keys = await objects();
  if (keys.length > 0) await env.transcripts.delete(keys);
}

/** A line of the conversation, as it's stored: nothing in it but what the session page shows. */
const said = (text: string, type = "assistant"): string =>
  JSON.stringify({ type, message: { content: [{ type: "text", text }] } }) +
  "\n";
/** One of `size` bytes, filled out with two-byte characters after `text`. */
const saidAt = (size: number, text = ""): string => {
  const left = size - said(text).length;
  return said(text + "x".repeat(left % 2) + "é".repeat(Math.floor(left / 2)));
};

const LINE1 = said("one", "user");
const LINE2 = said("two");

describe("appending", () => {
  it("goes at the end only, so a retry repeats nothing, and a closed transcript takes no more", async () => {
    await world();
    await emptyBucket();
    const check = await call(
      await r1(),
      "PUT",
      "/transcripts/s1",
      JSON.stringify({ start: 0, length: LINE1.length }),
    );
    expect(check.body).toEqual({ ok: true });
    expect(await append(0, LINE1)).toEqual({
      bytes: LINE1.length,
      final: false,
    });
    // The retry: already there.
    expect(await append(0, LINE1)).toEqual({ have: LINE1.length });
    expect(await append(LINE1.length, LINE2, true)).toEqual({
      bytes: LINE1.length + LINE2.length,
      final: true,
    });
    expect(await append(LINE1.length + LINE2.length, LINE1)).toEqual({
      refused: "closed",
    });
    // One object per part that counted; the refused retry's went nowhere (the check came first).
    expect(await objects()).toHaveLength(2);
  });

  it("only from the runner that holds the session, a piece at most MAX_PIECE", async () => {
    await world();
    expect(
      await append(0, LINE1, false, await runnerSeal("r2", "person")),
    ).toEqual({ refused: "no-session" });
    expect(
      await append(0, LINE1, false, await runnerSeal("r1", "stranger")),
    ).toEqual({ refused: "no-session" });
    // A person, or the agent itself: a runner's session is its runner's alone (the agent appends
    // only to its own session on a machine, machine.test.ts).
    for (const as of ["person", "agent"] as const) {
      const other = await call(
        await principalSeal(as, as === "agent" ? "full" : "session"),
        "POST",
        "/transcripts/s1?start=0",
        LINE1,
      );
      expect(other.body).toEqual({ refused: "no-session" });
    }
    const big = await call(
      await r1(),
      "POST",
      "/transcripts/s1?start=0",
      "x".repeat(Transcript.MAX_PIECE + 1),
    );
    expect(big.status).toBe(413);
    // A day after its session ended, closed.
    await inAgent((c) => {
      SessionSql.move(
        c.sql,
        { accountId: AGENT, id: "s1" },
        "ended",
        Date.now() - Transcript.OPEN_AFTER_END_MS - 1,
        { why: "stopped" },
      );
    });
    expect(await append(0, LINE1)).toEqual({ refused: "closed" });
  });
});

/** A stream of `total` bytes in `chunk`-byte pulls, none ahead of its reader, counting the bytes pulled. */
function streamOf(
  total: number,
  chunk: number,
): { stream: ReadableStream<Uint8Array>; pulled: () => number } {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= total) {
          controller.close();
          return;
        }
        const n = Math.min(chunk, total - pulled);
        pulled += n;
        controller.enqueue(new Uint8Array(n).fill(0x61));
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, pulled: () => pulled };
}

describe("an append's body", () => {
  const CHUNK = 64 << 10;

  it("without a Content-Length is read only to MAX_PIECE, and past it refused", async () => {
    const over = streamOf(Transcript.MAX_PIECE * 4, CHUNK);
    const request = new Request("https://auth/transcripts/s1?start=0", {
      method: "POST",
      body: over.stream,
    });
    expect(request.headers.get("Content-Length")).toBeNull();
    await expect(
      TranscriptDomain.readCapped(request, Transcript.MAX_PIECE),
    ).rejects.toMatchObject({ status: 413, type: "too-big" });
    expect(over.pulled()).toBeLessThanOrEqual(Transcript.MAX_PIECE + 2 * CHUNK);
    // Within it, the whole body.
    const under = streamOf(3 * CHUNK + 5, CHUNK);
    const bytes = await TranscriptDomain.readCapped(
      new Request("https://auth/", { method: "POST", body: under.stream }),
      Transcript.MAX_PIECE,
    );
    expect(bytes.byteLength).toBe(3 * CHUNK + 5);
  });

  it("with a Content-Length past MAX_PIECE is refused before anything is read", async () => {
    const body = streamOf(16, 16);
    const request = new Request("https://auth/", {
      method: "POST",
      headers: { "Content-Length": String(Transcript.MAX_PIECE + 1) },
      body: body.stream,
    });
    await expect(
      TranscriptDomain.readCapped(request, Transcript.MAX_PIECE),
    ).rejects.toMatchObject({ status: 413, type: "too-big" });
    expect(body.pulled()).toBe(0);
  });

  it("through the route: a stream past MAX_PIECE is refused and records nothing; one within it lands", async () => {
    await world();
    const post = async (
      stream: ReadableStream<Uint8Array>,
    ): Promise<Response> =>
      await env.AccountDomain.getByName(
        Account.objectName({ accountId: AGENT }),
      ).fetch("https://auth/transcripts/s1?start=0", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await r1()) },
        body: stream,
      });
    const refused = await post(
      streamOf(Transcript.MAX_PIECE + CHUNK, CHUNK).stream,
    );
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ type: "too-big" });
    expect(
      await inAgent((c) =>
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ),
    ).toBeUndefined();
    const landed = await post(streamOf(100, 40).stream);
    expect(landed.status).toBe(200);
    expect(await landed.json()).toEqual({ bytes: 100, final: false });
  });
});

describe("reading", () => {
  it("reads from where it's asked; the agent reads, and no one outside the chain: not an administrator, a fine-grained token or a stranger", async () => {
    await world();
    await append(0, LINE1);
    await append(LINE1.length, LINE2, true);
    const first = await read(0);
    expect(first.body).toEqual({
      from: 0,
      text: LINE1 + LINE2,
      next: null,
      before: null,
      final: true,
      pluginOld: false,
    });
    const second = await read(LINE1.length);
    expect(second.body).toEqual({
      from: LINE1.length,
      text: LINE2,
      next: null,
      before: LINE1.length,
      final: true,
      pluginOld: false,
    });
    // From within a line: the rest of it, and on.
    expect((await read(5)).body).toMatchObject({
      from: 5,
      text: LINE1.slice(5) + LINE2,
    });
    expect((await read(1000)).body).toEqual({
      from: 1000,
      text: "",
      next: null,
      before: 1000,
      final: true,
      pluginOld: false,
    });
    expect((await read(0, "agent")).status).toBe(200);
    // Refused as a session that isn't there is: the same status and body.
    const none = await call(
      await principalSeal("person", "session"),
      "GET",
      "/transcripts/s9",
      null,
    );
    expect(none.status).toBe(404);
    for (const [as, credential] of [
      ["admin", "session"],
      ["stranger", "session"],
      ["person", "fine-grained"],
    ] as const) {
      const refused = await read(0, as, credential);
      expect(refused.status, as + " " + credential).toBe(404);
      expect(refused.body, as + " " + credential).toEqual(none.body);
    }
  });

  it("counts a conversation copied from an earlier one as from when its first line was written", async () => {
    await world();
    const from = () =>
      inAgent((c) =>
        SessionSql.selectFrom(c.sql, { accountId: AGENT, id: "s1" }),
      );
    const started = await from();
    const old = new Date(Date.now() - 3_600_000).toISOString();
    await append(
      0,
      '{"type":"summary","summary":"what came before"}\n' +
        JSON.stringify({ type: "user", timestamp: old }) +
        "\n",
    );
    expect(started).toBeGreaterThan(Date.parse(old));
    expect(await from()).toBe(Date.parse(old));
  });

  it("keeps when its newest line was written, and never later than it came (githost#742)", async () => {
    await world();
    const last = () => inAgent((c) => TranscriptOps.lastSaidAt(c, "s1"));
    expect(await last()).toBe(undefined);
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const line = (timestamp?: string) =>
      JSON.stringify({
        type: "user",
        ...(timestamp === undefined ? {} : { timestamp }),
      }) + "\n";
    const newest = at(-60_000);
    const first = line(at(-3_600_000)) + line(newest) + line();
    await append(0, first);
    expect(await last()).toBe(Date.parse(newest));
    // A part with no time in it leaves it, and a clock that runs ahead counts as now.
    await append(first.length, line());
    expect(await last()).toBe(Date.parse(newest));
    const before = Date.now();
    await append(first.length + line().length, line(at(3_600_000)));
    expect(await last()).toBeGreaterThanOrEqual(before);
    expect(await last()).toBeLessThanOrEqual(Date.now());
  });

  it("returns at most `limit` bytes, and never more than PAGE_BYTES, cut before a character", async () => {
    await world();
    // One part of 2 MiB: "é" is two bytes, so of two cuts a byte apart, one falls inside one.
    const size = 2 << 20;
    const big = saidAt(size);
    const lead = big.indexOf("é");
    await append(0, big, true);
    const page = async (from: number, limit?: number) =>
      (
        await call(
          await principalSeal("person", "session"),
          "GET",
          "/transcripts/s1?from=" +
            String(from) +
            (limit === undefined ? "" : "&limit=" + String(limit)),
          null,
        )
      ).body as { from: number; text: string; next: number | null };
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    // No limit: PAGE_BYTES, not the whole part.
    const first = await page(0);
    const whole = Transcript.PAGE_BYTES - ((Transcript.PAGE_BYTES - lead) % 2);
    expect(bytes(first.text)).toBe(whole);
    expect(first.next).toBe(whole);
    // A limit past PAGE_BYTES is held to it.
    expect(bytes((await page(0, 99_999_999)).text)).toBe(whole);
    // A limit inside a character stops before it.
    const odd = await page(lead, 40_001);
    expect(odd.text).toBe("é".repeat(20_000));
    expect(odd.next).toBe(lead + 40_000);
    // Read on from next to the end: every byte, once, in pages of at most the limit.
    let from = 0;
    let read = 0;
    let reads = 0;
    for (;;) {
      const p = await page(from, 300_001);
      expect(bytes(p.text)).toBeLessThanOrEqual(300_001);
      read += bytes(p.text);
      reads++;
      if (p.next === null) break;
      from = p.next;
    }
    expect([read, reads]).toEqual([size, 7]);
  });

  it("starts the latest page at the first whole line of the last PAGE_BYTES, and reads on to the end", async () => {
    await world();
    const get = async (q: string) =>
      (
        await call(
          await principalSeal("person", "session"),
          "GET",
          "/transcripts/s1?" + q,
          null,
        )
      ).body as { from: number; text: string; next: number | null };
    // Shorter than a page: all of it, its first line too.
    await append(0, LINE1);
    expect(await get("latest=1")).toMatchObject({ from: 0, text: LINE1 });
    // Lines of 1,001 bytes ("é" is two), so the last PAGE_BYTES start inside one, and may start inside a character.
    const line = saidAt(1_001);
    const lines = line.repeat(2_000);
    const start = new TextEncoder().encode(LINE1).length;
    await append(start, lines, true);
    const size = start + 2_000 * 1_001;
    const page = await get("latest=1");
    expect(page.from).toBeGreaterThanOrEqual(size - Transcript.PAGE_BYTES);
    expect(page.from).toBeLessThan(size - Transcript.PAGE_BYTES + 1_001);
    expect((page.from - start) % 1_001).toBe(0);
    expect(page.text.startsWith(line)).toBe(true);
    expect(page.next).toBeNull();
    expect(page.from + new TextEncoder().encode(page.text).length).toBe(size);
  });

  it("answers a page whatever pieces it's in: the newest to the end, back up to where it's asked, on past each (githost#402)", async () => {
    await world();
    await emptyBucket();
    const get = async (q: string) =>
      (
        await call(
          await principalSeal("person", "session"),
          "GET",
          "/transcripts/s1?" + q,
          null,
        )
      ).body as {
        from: number;
        text: string;
        next: number | null;
        before: number | null;
      };
    const turns = Array.from({ length: 10 }, (_, i) => saidAt(1_001 + i));
    const starts: number[] = [];
    let end = 0;
    for (const turn of turns) {
      starts.push(end);
      await append(end, turn);
      end += new TextEncoder().encode(turn).length;
    }
    const all = turns.join("");
    expect(await get("latest=1")).toMatchObject({
      from: 0,
      text: all,
      next: null,
      before: null,
    });
    expect(await get("before=" + String(starts[9]))).toMatchObject({
      from: 0,
      text: turns.slice(0, 9).join(""),
      next: starts[9],
    });
    expect(await get("from=" + String(starts[4]))).toMatchObject({
      from: starts[4],
      text: turns.slice(4).join(""),
      next: null,
      before: starts[4],
    });
    expect(
      await get(
        "from=" + String(starts[4]) + "&limit=" + String(1_005 + 1_006),
      ),
    ).toMatchObject({ text: turns.slice(4, 6).join(""), next: starts[6] });
    // A piece gone from R2: the newest page starts after it, and what's before it is still read back to.
    const gone = (await objects()).toSorted()[6]!;
    await env.transcripts.delete(gone);
    expect(await get("latest=1")).toMatchObject({
      from: starts[7],
      text: turns.slice(7).join(""),
      next: null,
      before: starts[7],
    });
    // Asked for what ends where it did, there's nothing, and the way on back.
    expect(await get("before=" + String(starts[7]))).toMatchObject({
      text: "",
      next: starts[7],
      before: starts[6],
    });
    expect(await get("before=" + String(starts[6]))).toMatchObject({
      text: turns.slice(0, 6).join(""),
      before: null,
    });
  });

  it("reads back from the latest page to the first kept byte, every line once (githost#801)", async () => {
    await world();
    const get = async (q: string) =>
      (
        await call(
          await principalSeal("person", "session"),
          "GET",
          "/transcripts/s1?" + q,
          null,
        )
      ).body as {
        from: number;
        text: string;
        next: number | null;
        before: number | null;
      };
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    await append(0, LINE1);
    const start = bytes(LINE1);
    const lines = saidAt(1_001).repeat(2_500);
    await append(start, lines, true);
    let page = await get("latest=1");
    let all = page.text;
    let reads = 1;
    while (page.before !== null) {
      const earlier = await get("before=" + String(page.before));
      expect(bytes(earlier.text)).toBeLessThanOrEqual(Transcript.PAGE_BYTES);
      expect(earlier.next).toBe(page.from);
      all = earlier.text + all;
      page = earlier;
      reads++;
    }
    expect(all === LINE1 + lines).toBe(true);
    expect([page.from, reads]).toEqual([0, 3]);
    // Read on from a byte, the way back is from there; before the start, there's nothing, and the way on.
    expect((await get("from=" + String(start))).before).toBe(start);
    expect(await get("before=0")).toMatchObject({
      from: 0,
      text: "",
      next: 0,
      before: null,
    });
  });

  it("goes on back past a line longer than a page, and never asks for the same page again", async () => {
    await world();
    const get = async (q: string) =>
      (
        await call(
          await principalSeal("person", "session"),
          "GET",
          "/transcripts/s1?" + q,
          null,
        )
      ).body as { before: number | null };
    await append(0, LINE1);
    const start = new TextEncoder().encode(LINE1).length;
    await append(start, saidAt(Transcript.PAGE_BYTES * 2 + 7), true);
    let { before } = await get("latest=1");
    let reads = 1;
    while (before !== null) {
      const back = (await get("before=" + String(before))).before;
      expect(back === null || back < before).toBe(true);
      before = back;
      reads++;
    }
    expect(reads).toBe(3);
  });
});

describe("opened at a moment (githost#801)", () => {
  const START = Date.parse("2026-12-17T09:00:00.000Z");
  const MINUTE = 60_000;
  /** A dated line of about `size` bytes. */
  const line = (n: number, size: number): string =>
    JSON.stringify({
      type: "assistant",
      timestamp: new Date(START + n * MINUTE).toISOString(),
      message: { content: [{ type: "text", text: "é".repeat(size >> 1) }] },
    }) + "\n";
  const bytes = (s: string): number => new TextEncoder().encode(s).length;
  const at = async (moment: number) =>
    (
      await call(
        await principalSeal("person", "session"),
        "GET",
        "/transcripts/s1?at=" + String(moment),
        null,
      )
    ).body as {
      from: number;
      text: string;
      next: number | null;
      before: number | null;
    };
  const times = (text: string): number[] =>
    [...text.matchAll(/"timestamp":"([^"]+)"/g)].map((m) =>
      Date.parse(m[1] ?? ""),
    );

  it("starts at a line a little before it, in few reads however long the transcript is", async () => {
    await world();
    await emptyBucket();
    // 600 lines of about 20 kB in 12 appends: 12 MB, a line a minute.
    let start = 0;
    for (let part = 0; part < 12; part++) {
      const text = Array.from({ length: 50 }, (_, i) =>
        line(part * 50 + i, 20_000),
      ).join("");
      await append(start, text);
      start += bytes(text);
    }
    const size = start / 600;
    for (const n of [1, 49, 50, 51, 313, 598, 599]) {
      const moment = START + n * MINUTE - 1000;
      const page = await at(moment);
      const [first = Number.NaN] = times(page.text);
      expect(page.from % size, String(n)).toBeCloseTo(0, 5);
      expect(first, String(n)).toBeLessThan(moment);
      expect(n * size - page.from).toBeLessThanOrEqual(
        TranscriptMoment.NEAR + TranscriptMoment.LEAD + 2 * size,
      );
      // Some of what led there comes first, or all there is.
      expect(n * size - page.from, String(n)).toBeGreaterThanOrEqual(
        Math.min(n * size, TranscriptMoment.LEAD - size) - 1,
      );
      // It's in this page, or the next where a stored piece ends between.
      const on =
        page.next === null
          ? ""
          : ((await read(page.next)).body as { text: string }).text;
      expect(times(page.text + on).some((t) => t >= moment)).toBe(true);
      expect(page.before).toBe(page.from === 0 ? null : page.from);
    }
    // 12 MB halves to within NEAR in 6 looks at most, one goes back a little, then its page in the two pieces it's in.
    const calls = await counted(await principalSeal("person", "session"), (a) =>
      TranscriptOps.readTranscript(
        a,
        "s1",
        new URLSearchParams({ at: String(START + 313 * MINUTE) }),
      ),
    );
    expect(calls.filter((c) => c === "get").length).toBeLessThanOrEqual(9);
    // Before all of it, its start; after all of it, its last lines.
    expect((await at(START - MINUTE)).from).toBe(0);
    const past = await at(START + 10_000 * MINUTE);
    expect(times(past.text).at(-1)).toBe(START + 599 * MINUTE);
    expect(start - past.from).toBeLessThanOrEqual(
      TranscriptMoment.NEAR + TranscriptMoment.LEAD + 2 * size,
    );
  });

  it("answers a moment that many small pieces keep from its page with the way on to it", async () => {
    await world();
    await emptyBucket();
    // 3 MB in one piece, then a line a minute, a piece each: fewer than a merge waits for.
    const big = line(0, 1_000).repeat(3_000);
    await append(0, big);
    let start = bytes(big);
    for (let n = 1; n < Transcript.MERGE_AT; n++) {
      const small = line(n, 1_000);
      await append(start, small);
      start += bytes(small);
    }
    const moment = START + (Transcript.MERGE_AT - 1) * MINUTE;
    const page = await at(moment);
    const on =
      page.next === null
        ? ""
        : ((await read(page.next)).body as { text: string }).text;
    expect(times(page.text + on)).toContain(moment);
  });

  it("finds it past a line too long to read, and past lines that don't say when", async () => {
    await world();
    await emptyBucket();
    const text =
      line(0, 100) +
      saidAt(3 * Transcript.PAGE_BYTES) +
      said("no time").repeat(200) +
      line(5, 400_000) +
      line(6, 100);
    await append(0, text);
    const page = await at(START + 6 * MINUTE);
    // Never past the moment: read on from there, it comes.
    expect(page.from).toBeLessThan(bytes(text) - bytes(line(6, 100)));
    let next: number | null = page.from;
    let all = "";
    while (next !== null) {
      const p: { text: string; next: number | null } = (await read(next))
        .body as { text: string; next: number | null };
      all += p.text;
      next = p.next;
    }
    expect(times(all)).toContain(START + 6 * MINUTE);
  });

  it("answers nothing wrong for a transcript with no times, and 422 for what isn't a time", async () => {
    await world();
    await emptyBucket();
    await append(0, saidAt(1_001).repeat(1_000));
    expect((await at(START)).from).toBe(0);
    const bad = await call(
      await principalSeal("person", "session"),
      "GET",
      "/transcripts/s1?at=yesterday",
      null,
    );
    expect(bad.status).toBe(422);
  });
});

describe("retention", () => {
  it("keeps the first conversation of an agent that has had more sessions than it keeps, for who could read it (githost#765)", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    const now = Date.now();
    const get = async (path: string): Promise<Record<string, unknown>> => {
      const response = await call(
        await principalSeal("person", "session"),
        "GET",
        path,
        null,
      );
      expect(response.status, path).toBe(200);
      return response.body as Record<string, unknown>;
    };
    await inAgent((c) => {
      SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", now, {
        why: "stopped",
      });
    });
    const before = await get("/session/s1");
    await inAgent((c) => {
      makePast(c.sql, AGENT);
      expect(
        SessionSql.select(c.sql, { accountId: AGENT, id: "s1" }),
      ).toBeUndefined();
      c.storage.transactionSync(() => {
        TranscriptOps.scheduleAfterChange(c);
      });
      // Nothing is ever due.
      expect(TranscriptSql.selectRetention(c.sql, AGENT)).toBeUndefined();
    });
    // The session reads as it did, on its own and at the end of the list.
    expect(await get("/session/s1")).toEqual(before);
    const { sessions, next } = await get(
      "/session/list?limit=100&before=" + String(now + 50),
    );
    expect((sessions as { id: string }[]).at(-1)?.id).toBe("s1");
    expect(next).toBeNull();
    // The longest page, of kept and past together, within what the route declares.
    const spent = await inAgent((c) =>
      spentBy(c, ({ sql }) => {
        for (const s of SessionSql.listEver(
          sql,
          AGENT,
          null,
          Session.MAX_LIST_PAGE + 2,
        ))
          SessionSql.selectRenewedBy(sql, { accountId: AGENT, id: s.id });
      }),
    );
    const declared = ACCOUNT_ROUTES.find(
      (r) => r.method === "GET" && r.path === "/session/list",
    )?.rows;
    expect(spent.read).toBeGreaterThan(0);
    expect(spent.read).toBeLessThanOrEqual(declared?.read ?? 0);
    // And its conversation, to the same readers.
    expect((await read(0)).body).toMatchObject({ text: LINE1 });
    expect((await read(0, "stranger")).status).toBe(404);
    // Deleted for good, it goes, and says so.
    const deleted = await call(
      await principalSeal("person", "session"),
      "DELETE",
      "/transcripts/s1",
      null,
    );
    expect(deleted.status).toBeLessThan(300);
    expect((await read(0)).status).toBe(410);
    for (const at of [0, Transcript.GONE_GRACE_MS])
      await inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        expect(mark).toBeDefined();
        await TranscriptOps.retain(c, mark?.generation ?? 0, Date.now() + at);
      });
    expect(await objects()).toEqual([]);
    expect((await read(0)).status).toBe(410);
    expect(
      await inAgent((c) => TranscriptSql.selectRetention(c.sql, AGENT)),
    ).toBeUndefined();
  });

  it("lets go of a deleted transcript's bytes though the pass that began to was cut off (githost#858)", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    const deleted = await call(
      await principalSeal("person", "session"),
      "DELETE",
      "/transcripts/s1",
      null,
    );
    expect(deleted.status).toBeLessThan(300);
    await inAgent(async (c) => {
      const generation = (): number => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        if (mark === undefined) throw new Error("no pass is due");
        return mark.generation;
      };
      await TranscriptOps.retain(c, generation(), Date.now());
      const due = generation();
      const later = Date.now() + Transcript.GONE_GRACE_MS;
      // As when its object stops while R2 is asked: it never comes back from there.
      const transcripts = new Proxy(c.env.transcripts, {
        get: (): unknown => async () =>
          await new Promise<void>(() => undefined),
      });
      void TranscriptOps.retain(
        { ...c, env: { ...c.env, transcripts } },
        due,
        later,
      );
      // The queue sends the same message again.
      await TranscriptOps.retain(c, due, later);
    });
    expect(await objects()).toEqual([]);
  });

  it("keeps an ended session's transcript the days its program set, then lets it go; a stale pass does nothing", async () => {
    await world();
    await emptyBucket();
    await inAgent((c) => {
      TranscriptOps.begin(c, "s1", 7);
    });
    await append(0, LINE1, true);
    const ended = Date.now();
    await inAgent((c) => {
      c.storage.transactionSync(() => {
        SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", ended, {
          why: "stopped",
        });
        TranscriptOps.sessionEnded(c, "s1", ended);
      });
    });
    const days = 7 * Transcript.DAY_MS;
    const mark = await inAgent((c) =>
      TranscriptSql.selectRetention(c.sql, AGENT),
    );
    expect(mark?.dueAt).toBe(ended + days);
    await inAgent(async (c) => {
      // Stale: another generation.
      await TranscriptOps.retain(c, (mark?.generation ?? 0) + 1, ended + days);
      expect(
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ).toBeDefined();
      await TranscriptOps.retain(c, mark?.generation ?? 0, ended + days);
      expect(
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ).toBeUndefined();
      const next = TranscriptSql.selectRetention(c.sql, AGENT);
      await TranscriptOps.retain(
        c,
        next?.generation ?? 0,
        ended + days + Transcript.GONE_GRACE_MS,
      );
    });
    expect(await objects()).toEqual([]);
  });

  it("gives each transcript already stored the time it goes, or none (githost#765)", async () => {
    await world();
    const day = Transcript.DAY_MS;
    await inAgent((c) => {
      // As an object holds them before transcript-goes/0001.
      c.sql.exec("DROP INDEX TranscriptGoes");
      c.sql.exec("ALTER TABLE Transcript DROP COLUMN goesAt");
      SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", 5, {});
      for (const id of ["plain", "none", "week", "deleted", "emptied"])
        seedEnded(c, id, 10 * day);
      seedSession(c, "live", 10 * day);
      for (const [session, keepDays, parts, deletedAt] of [
        ["plain", null, 1, null],
        ["none", 0, 0, null],
        ["week", 7, 1, null],
        ["live", 7, 1, null],
        ["deleted", null, 1, 99],
        ["emptied", 7, 0, 99],
        ["orphan", null, 1, null],
      ] as const)
        c.sql.exec(
          "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, keepDays, deletedAt) " +
            "VALUES (?, ?, 0, 0, ?, ?, ?)",
          AGENT,
          session,
          parts,
          keepDays,
          deletedAt,
        );
      c.sql.exec(goesAt);
      const times = c.sql
        .exec<{ session: string; goesAt: number | null }>(
          "SELECT session, goesAt FROM Transcript",
        )
        .toArray()
        .map((r) => [r.session, r.goesAt] as const);
      expect(Object.fromEntries(times)).toEqual({
        plain: null,
        none: null,
        week: 17 * day,
        live: null,
        deleted: 99,
        emptied: null,
        orphan: null,
      });
    });
  });
});

describe("deleting for good", () => {
  it("is its person's: reads are 410 after, nothing more is taken, and its objects go a grace later", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    const del = async (
      as: "person" | "agent" | "stranger" | "admin",
      token: "session" | "full" | "fine-grained" = "session",
    ): Promise<number> =>
      (
        await call(
          await principalSeal(as, token),
          "DELETE",
          "/transcripts/s1",
          null,
        )
      ).status;
    // Nobody but a person who answers for it, signed in with a full credential.
    expect(await del("stranger")).toBe(404);
    expect(await del("admin")).toBe(404);
    expect(await del("agent")).toBe(404);
    expect(await del("person", "fine-grained")).toBe(404);
    expect((await read(0)).status).toBe(200);

    expect(await del("person")).toBe(204);
    const gone = await read(0);
    expect(gone.status).toBe(410);
    expect(gone.body).toMatchObject({ type: "deleted" });
    expect((await read(0, "agent")).status).toBe(410);
    const latest = await call(
      await principalSeal("person", "session"),
      "GET",
      "/transcripts/s1?latest=1",
      null,
    );
    expect(latest.status).toBe(410);
    expect((await read(0, "stranger")).status).toBe(404);
    // The session's own record says who deleted it, for its page.
    const record = await call(
      await principalSeal("person", "session"),
      "GET",
      "/session/s1",
      null,
    );
    expect(record.body).toMatchObject({
      transcriptDeleted: { by: ACCOUNTS.person },
    });
    // Its runner's next append is refused: it stops, and never starts it over.
    expect(await append(LINE1.length, LINE2)).toEqual({ refused: "deleted" });
    expect(await append(0, LINE1)).toEqual({ refused: "deleted" });
    // Asked again, it's done.
    expect(await del("person")).toBe(204);

    const now = Date.now();
    const pass = (at: number): Promise<void> =>
      inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        expect(mark).toBeDefined();
        await TranscriptOps.retain(c, mark?.generation ?? 0, at);
      });
    await pass(now);
    // Its parts are off the record, the row that refuses what comes later kept.
    expect(
      await inAgent((c) =>
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
      ),
    ).toMatchObject({ parts: 0, keptFrom: LINE1.length });
    expect(await objects()).toHaveLength(1);
    await pass(now + Transcript.GONE_GRACE_MS);
    expect(await objects()).toEqual([]);
    expect(
      await inAgent((c) => TranscriptSql.selectRetention(c.sql, AGENT)),
    ).toBeUndefined();
    expect(await append(LINE1.length, LINE2)).toEqual({ refused: "deleted" });
    expect((await read(0)).status).toBe(410);
  });

  it("gives a person's agent's session to nobody else for being asked about its computer", async () => {
    await world();
    await append(0, LINE1);
    // Asked of someone other than its owner: never so for a person's agent, and nothing if it were.
    await inAgent((context) => {
      context.sql.exec("UPDATE Session SET runner = 'machine:0b5e2a4c'");
      MachineSql.upsertSessionMachine(
        context.sql,
        ACCOUNTS.agent,
        {
          session: "s1",
          machineId: "0b5e2a4c",
          name: "Studio",
          called: null,
          transcripts: "githost",
          askedId: ACCOUNTS.stranger,
        },
        false,
      );
    });
    expect((await read(0, "stranger")).status).toBe(404);
    expect(
      (
        await call(
          await principalSeal("stranger", "session"),
          "DELETE",
          "/transcripts/s1",
          null,
        )
      ).status,
    ).toBe(404);
    expect((await read(0)).status).toBe(200);
  });

  it("holds before anything came: what comes later is refused", async () => {
    await world();
    expect(
      (
        await call(
          await principalSeal("person", "session"),
          "DELETE",
          "/transcripts/s1",
          null,
        )
      ).status,
    ).toBe(204);
    expect(await append(0, LINE1)).toEqual({ refused: "deleted" });
    expect(
      (
        await call(
          await principalSeal("person", "session"),
          "DELETE",
          "/transcripts/s9",
          null,
        )
      ).status,
    ).toBe(404);
  });
});

describe("retention of a large transcript", () => {
  it("moves its parts' keys a page a pass, the next pass due at once, until it's gone", async () => {
    await world();
    await emptyBucket();
    const PARTS = 2 * Transcript.MOVE_PER_PASS + 500;
    const ended = Date.now() - 7 * Transcript.DAY_MS;
    await inAgent((c) => {
      c.sql
        .exec(
          "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, finalAt, keepDays) " +
            "VALUES (?, 's1', ?, 0, ?, NULL, 7) RETURNING session",
          AGENT,
          PARTS * 10,
          PARTS,
        )
        .toArray();
      c.sql
        .exec(
          "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
            "INSERT INTO TranscriptPart (accountId, session, start, length, objectKey) " +
            "SELECT ?, 's1', i * 10, 10, 'transcripts/" +
            String(AGENT) +
            "/s1/' || i FROM n RETURNING start",
          PARTS - 1,
          AGENT,
        )
        .toArray();
      c.storage.transactionSync(() => {
        SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", ended, {
          why: "stopped",
        });
        TranscriptOps.sessionEnded(c, "s1", ended);
      });
    });
    const counts = (
      c: Account.Context,
    ): { parts: number; gone: number; row: Transcript.Val | undefined } => ({
      parts: c.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM TranscriptPart")
        .one().n,
      gone: c.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM TranscriptGone")
        .one().n,
      row: TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" }),
    });
    const now = Date.now();
    const seen: { parts: number; gone: number }[] = [];
    for (let pass = 0; pass < 10; pass++) {
      const done = await inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        if (mark === undefined || mark.dueAt > now) return true;
        await TranscriptOps.retain(c, mark.generation, now);
        const after = counts(c);
        seen.push({ parts: after.parts, gone: after.gone });
        if (after.row !== undefined) {
          // What's left is still a transcript, kept from past what went.
          expect(after.row.parts).toBe(after.parts);
          expect(after.row.keptFrom).toBe((PARTS - after.parts) * 10);
        }
        return false;
      });
      if (done) break;
    }
    expect(seen).toEqual([
      { parts: PARTS - 1000, gone: 1000 },
      { parts: PARTS - 2000, gone: 2000 },
      { parts: 0, gone: PARTS },
    ]);
    // The keys go from R2 a grace later, GONE_PER_PASS a pass.
    const later = now + Transcript.GONE_GRACE_MS;
    const gone: number[] = [];
    for (let pass = 0; pass < 10; pass++) {
      const done = await inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        if (mark === undefined) return true;
        expect(mark.dueAt).toBeLessThanOrEqual(later);
        await TranscriptOps.retain(c, mark.generation, later);
        gone.push(counts(c).gone);
        return false;
      });
      if (done) break;
    }
    expect(gone).toEqual([PARTS - 1000, PARTS - 2000, 0]);
    expect(await inAgent((c) => counts(c).row)).toBeUndefined();
  });
});

describe("an agent that keeps as many sessions as it may", () => {
  /** Each session but s1 over a day ago, with a transcript still kept. */
  const keepAll = (c: Account.Context): void => {
    for (let i = 2; i <= Session.KEEP_SESSIONS; i++) {
      const id = "s" + String(i);
      seedEnded(c, id, Date.now() - Transcript.DAY_MS);
      seedParts(c, id, 1, 0);
    }
  };

  /** s1 over, so the others can be added: an agent has one live session at most. */
  const endS1 = (c: Account.Context, at: number): void => {
    SessionSql.move(c.sql, { accountId: AGENT, id: "s1" }, "ended", at, {
      why: "stopped",
    });
  };

  it("has a full retention pass within what its message declares", async () => {
    await world();
    await emptyBucket();
    const now = Date.now();
    const full = Transcript.MOVE_PER_PASS;
    const spent = await inAgent(async (c) => {
      const ended = now - 7 * Transcript.DAY_MS;
      endS1(c, ended);
      seedParts(c, "s1", full, 0);
      c.sql.exec("UPDATE Transcript SET keepDays = 7");
      TranscriptOps.sessionEnded(c, "s1", ended);
      keepAll(c);
      for (let i = 0; i < Transcript.GONE_PER_PASS; i++)
        TranscriptSql.markGone(c.sql, AGENT, "gone/" + String(i), now - 1);
      c.storage.transactionSync(() => {
        TranscriptOps.scheduleAfterChange(c);
      });
      const mark = TranscriptSql.selectRetention(c.sql, AGENT);
      return await spentBy(c, (counted) =>
        TranscriptOps.retain(counted, mark?.generation ?? 0, now),
      );
    });
    expect(spent.written).toBeGreaterThan(full);
    expectWithin(
      "transcript/retention",
      spent,
      full + Transcript.GONE_PER_PASS,
    );
  });

  it("has its parts merged, and a whole assembled, without reading the others", async () => {
    await world();
    await emptyBucket();
    const text = await appendLines(
      0,
      Array.from({ length: Transcript.MERGE_AT }, (_, i) => lineOf(i)),
    );
    await inAgent((c) => {
      endS1(c, Date.now());
      keepAll(c);
    });
    const merged = await inAgent((c) =>
      spentBy(c, (counted) => TranscriptOps.mergeParts(counted)),
    );
    expect((await mergeState()).parts).toBe(
      Transcript.MERGE_AT - (Transcript.MERGE_PARTS - 1),
    );
    expect(merged.read).toBeLessThan(Session.KEEP_SESSIONS);
    expectWithin("transcript/merge", merged);
    const assembled = await inAgent((c) => {
      const now = Date.now();
      const ref = { accountId: AGENT, session: "s1" };
      TranscriptSql.startWhole(
        c.sql,
        {
          ...ref,
          keptFrom: 0,
          upTo: text.length,
          objectKey: Transcript.wholeKey(ref, "whole"),
          askedAt: now,
        },
        now + Transcript.GONE_GRACE_MS,
      );
      return spentBy(c, (counted) =>
        TranscriptOps.stepWholes(counted, Date.now()),
      );
    });
    expect(
      await inAgent(
        (c) =>
          TranscriptSql.selectWhole(c.sql, { accountId: AGENT, session: "s1" })
            ?.readyAt ?? null,
      ),
    ).not.toBeNull();
    expect(assembled.read).toBeLessThan(Session.KEEP_SESSIONS);
    expectWithin("transcript/whole", assembled);
  });
});

/** A transcript of `parts` parts of 10 bytes from `from`, its objects never put. */
function seedParts(
  context: Account.Context,
  session: string,
  parts: number,
  from: number,
): void {
  context.sql
    .exec(
      "INSERT INTO Transcript (accountId, session, bytes, keptFrom, parts, finalAt, keepDays) " +
        "VALUES (?, ?, ?, ?, ?, NULL, NULL) RETURNING session",
      AGENT,
      session,
      from + parts * 10,
      from,
      parts,
    )
    .toArray();
  context.sql
    .exec(
      "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?) " +
        "INSERT INTO TranscriptPart (accountId, session, start, length, objectKey) " +
        "SELECT ?, ?, ? + i * 10, 10, 'seeded/' || ? || '/' || i FROM n RETURNING start",
      parts - 1,
      AGENT,
      session,
      from,
      session,
    )
    .toArray();
}

/** An ended session in the record. */
function seedEnded(context: Account.Context, id: string, at: number): void {
  seedSession(context, id, at);
  SessionSql.move(context.sql, { accountId: AGENT, id }, "ended", at, {
    why: "stopped",
  });
}

// ---- Each route's calls, counted at the bucket, against its row's `subrequests`.

function ceiling(key: string): number {
  const route = ACCOUNT_ROUTES.find((r) => r.method + " " + r.path === key);
  if (route === undefined) throw new Error("no route " + key);
  return route.subrequests;
}

/** A bucket that counts each call. */
function countingBucket(bucket: R2Bucket, calls: string[]): R2Bucket {
  return new Proxy(bucket, {
    get(target, prop): unknown {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        calls.push(String(prop));
        return Reflect.apply(value, target, args);
      };
    },
  });
}

/** A namespace that counts each object's fetch, by its name. */
function countingTenants(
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

async function counted(
  bearer: string,
  run: (access: Account.ContextAccess) => unknown,
): Promise<string[]> {
  const calls: string[] = [];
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
  const caller: Caller = { kind: "claims", opened };
  await inAgent(async (context) => {
    const countedEnv: Env = {
      ...context.env,
      transcripts: countingBucket(context.env.transcripts, calls),
      TenantDomain: countingTenants(context.env.TenantDomain, calls),
      AccountDomain: countingTenants(context.env.AccountDomain, calls),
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
  it("PUT none for a runner, the person's answer for a machine's session; POST one put; GET the chain's membership and one get", async () => {
    await world();
    const runner = await r1();
    // The worst GET asks: a reader in the chain, a person still a member of the owner's (1), then
    // the part (1).
    await setChain("agent", ["admin", "person"]);
    await setMembers("person", [], ["admin"]);
    const bytes = new TextEncoder().encode(LINE1).buffer;
    const runs: readonly [
      string,
      string,
      (a: Account.ContextAccess) => unknown,
      string[],
    ][] = [
      [
        "PUT /transcripts/:session",
        runner,
        (a) =>
          TranscriptOps.checkTranscript(
            a,
            "s1",
            { start: 0, length: LINE1.length },
            Date.now(),
          ),
        [],
      ],
      [
        "POST /transcripts/:session",
        runner,
        (a) =>
          TranscriptOps.appendTranscript(
            a,
            "s1",
            new URLSearchParams("start=0"),
            bytes,
            Date.now(),
          ),
        ["put"],
      ],
      [
        "GET /transcripts/:session",
        await principalSeal("admin", "session"),
        (a) => TranscriptOps.readTranscript(a, "s1", new URLSearchParams()),
        ["t" + String(ACCOUNTS.person), "get"],
      ],
    ];
    for (const [key, bearer, run, expected] of runs) {
      const calls = await counted(bearer, run);
      expect(calls, key).toEqual(expected);
      // An append's ceiling counts the ends of credentials found in it (transcript-leaks.ts), which
      // this one holds none of.
      // A check's counts its person's answer, which only a machine's session asks for (below).
      if (!key.startsWith("GET"))
        expect(calls.length, key).toBeLessThanOrEqual(ceiling(key));
      // A GET's counts a page in as many pieces as one reads, and finding a moment comes out of those: this is in one.
      else
        expect(calls.length - 1 + Transcript.PAGE_PARTS, key).toBe(
          ceiling(key),
        );
    }
    // The same session on a person's own machine, checked by its agent: its person's object is asked.
    await inAgent((context) => {
      context.sql.exec("UPDATE Session SET runner = 'machine:0b5e2a4c'");
      MachineSql.upsertSessionMachine(
        context.sql,
        ACCOUNTS.agent,
        {
          session: "s1",
          machineId: "0b5e2a4c",
          name: "Studio",
          called: null,
          transcripts: "githost",
          askedId: ACCOUNTS.person,
        },
        false,
      );
    });
    const check = "PUT /transcripts/:session";
    const asked = await counted(await principalSeal("agent", "full"), (a) =>
      TranscriptOps.checkTranscript(
        a,
        "s1",
        { start: 0, length: LINE1.length },
        Date.now(),
      ),
    );
    expect(asked).toEqual(["a" + String(ACCOUNTS.person)]);
    // An organization's agent asks whether they're still a member too (org-agents.test.ts).
    expect(asked.length + 1).toBe(ceiling(check));
  });
});

// ---- Merging small parts.

/** The whole transcript as a reader pages it, from its first kept byte. */
async function readAll(): Promise<string> {
  let text = "";
  let from: number | null = 0;
  while (from !== null) {
    const page = await read(from);
    expect(page.status).toBe(200);
    const body = page.body;
    const got: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "text")
        : undefined;
    const next: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "next")
        : undefined;
    if (typeof got !== "string") throw new Error(JSON.stringify(body));
    text += got;
    from = typeof next === "number" ? next : null;
  }
  return text;
}

/** s1's transcript row (its parts) and its queued merges. */
async function mergeState(): Promise<{
  parts: number;
  rows: number;
  queued: number;
  marked: boolean;
}> {
  return await inAgent((c) => ({
    parts:
      TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" })?.parts ??
      0,
    rows: c.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM TranscriptPart WHERE session = 's1'",
      )
      .one().n,
    queued: c.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM actor_queue WHERE type = 'transcript/merge'",
      )
      .one().n,
    marked:
      c.sql.exec("SELECT accountId FROM TranscriptMerge").toArray().length > 0,
  }));
}

/** A line of its own, `n` in it, `pad` long or so. */
const lineOf = (n: number, pad = 0): string =>
  said(String(n) + "x".repeat(pad));

/** Append lines from `at` through the route, one part each: the text appended. */
async function appendLines(
  at: number,
  lines: readonly string[],
): Promise<string> {
  let start = at;
  for (const line of lines) {
    const answer = await append(start, line);
    expect(answer).toEqual({ bytes: start + line.length, final: false });
    start += line.length;
  }
  return lines.join("");
}

/** Run the agent's alarm until no merge is queued: how many alarms it took. */
async function drainMerges(): Promise<number> {
  let alarms = 0;
  while ((await mergeState()).queued > 0) {
    await runDurableObjectAlarm(
      env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
    );
    alarms++;
    if (alarms > 100) throw new Error("merging never settles");
  }
  return alarms;
}

describe("merging small parts", () => {
  it("folds a run of small parts in passes, a reader's bytes unchanged, MERGE_COST R2 calls each", async () => {
    await world();
    await emptyBucket();
    expect(Transcript.MERGE_COST).toBeLessThanOrEqual(maxSubrequests());
    expect(TranscriptActor.policies["transcript/merge"].cost).toBe(
      Transcript.MERGE_COST,
    );
    const lines = Array.from({ length: 40 }, (_, i) => lineOf(i));
    const text = await appendLines(0, lines);
    expect(await readAll()).toBe(text);
    // The run reached MERGE_AT at the 16th: one merge queued, under its mark.
    expect(await mergeState()).toMatchObject({
      parts: 40,
      rows: 40,
      queued: 1,
      marked: true,
    });
    // One merge, its calls counted: MERGE_PARTS gets and a put.
    const calls = await counted(await r1(), (a) =>
      TranscriptOps.mergeParts(a.context),
    );
    expect(calls).toEqual([
      ...Array.from({ length: Transcript.MERGE_PARTS }, () => "get"),
      "put",
    ]);
    expect(calls.length).toBeLessThanOrEqual(Transcript.MERGE_COST);
    expect((await mergeState()).parts).toBe(40 - (Transcript.MERGE_PARTS - 1));
    expect(await readAll()).toBe(text);
    // The rest by the alarm, each within its budget, until the run is under MERGE_AT.
    await drainMerges();
    const after = await mergeState();
    expect(after).toMatchObject({ queued: 0, marked: false });
    expect(after.parts).toBe(after.rows);
    expect(after.parts).toBeLessThan(Transcript.MERGE_AT);
    expect(await readAll()).toBe(text);
    // Every byte at the same offset: read from inside what was merged.
    const at = lines[0]?.length ?? 0;
    const page = await read(at + 3);
    const next: unknown =
      typeof page.body === "object" && page.body !== null
        ? Reflect.get(page.body, "next")
        : undefined;
    expect(page.body).toMatchObject({
      from: at + 3,
      text: text.slice(at + 3, typeof next === "number" ? next : undefined),
    });
    // The merged parts' objects outlive the grace, then go with retention.
    const kept = await objects();
    expect(kept.length).toBeGreaterThan(after.parts);
    await inAgent(async (c) => {
      for (let pass = 0; pass < 5; pass++) {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        if (mark === undefined) break;
        await TranscriptOps.retain(
          c,
          mark.generation,
          Date.now() + Transcript.GONE_GRACE_MS,
        );
      }
    });
    expect(await objects()).toHaveLength(after.parts);
    expect(await readAll()).toBe(text);
  });

  it("keeps a session appending for long within a bounded count of parts, leaving large parts be", async () => {
    await world();
    await emptyBucket();
    let text = "";
    let most = 0;
    for (let round = 0; round < 12; round++) {
      // A large part now and then ends the run; it's never merged.
      const lines =
        round === 5
          ? [lineOf(round * 100, Transcript.SMALL)]
          : Array.from({ length: 10 }, (_, i) => lineOf(round * 100 + i));
      text += await appendLines(text.length, lines);
      await drainMerges();
      most = Math.max(most, (await mergeState()).parts);
    }
    expect(text.length).toBeGreaterThan(Transcript.SMALL);
    // 111 appends: never more than the large one, one small part it cut off, and a run under
    // MERGE_AT.
    expect(most).toBeLessThanOrEqual(Transcript.MERGE_AT + 1);
    expect(await readAll()).toBe(text);
    const large = await inAgent(
      (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM TranscriptPart WHERE length >= ?",
            Transcript.SMALL,
          )
          .one().n,
    );
    expect(large).toBe(1);
  });

  it("loses no append made during a merge, and a reader mid-merge reads the same bytes", async () => {
    await world();
    await emptyBucket();
    const lines = Array.from({ length: Transcript.MERGE_AT }, (_, i) =>
      lineOf(i),
    );
    const text = await appendLines(0, lines);
    const late = lineOf(99);
    const bearer = await r1();
    const caller: Caller = {
      kind: "claims",
      opened: await openSeal(bearer),
    };
    const reader = await inAgent(async (context) => {
      let during: Session.TranscriptPage | undefined;
      let oldKey = "";
      // While the merged object is being put: a reader finds the old first part, and an append lands.
      const bucket = new Proxy(context.env.transcripts, {
        get(target, prop): unknown {
          const value: unknown = Reflect.get(target, prop);
          if (typeof value !== "function") return value;
          if (prop !== "put")
            return (...args: unknown[]): unknown =>
              Reflect.apply(value, target, args);
          return async (...args: unknown[]): Promise<unknown> => {
            const put: unknown = await Reflect.apply(value, target, args);
            if (oldKey === "") {
              oldKey =
                TranscriptSql.selectPartAt(
                  context.sql,
                  { accountId: AGENT, session: "s1" },
                  0,
                )?.objectKey ?? "";
              during = await TranscriptOps.readTranscript(
                {
                  context,
                  caller: {
                    kind: "claims",
                    opened: await openSeal(
                      await principalSeal("person", "session"),
                    ),
                  },
                  rid: "test",
                  admitted: { onlyAsAdmin: false, reason: undefined },
                },
                "s1",
                new URLSearchParams("from=0"),
              );
              const appended = await TranscriptOps.appendTranscript(
                {
                  context,
                  caller,
                  rid: "test",
                  admitted: { onlyAsAdmin: false, reason: undefined },
                },
                "s1",
                new URLSearchParams("start=" + String(text.length)),
                new TextEncoder().encode(late).buffer,
                Date.now(),
              );
              expect(appended).toEqual({
                bytes: text.length + late.length,
                final: false,
              });
            }
            return put;
          };
        },
      });
      await TranscriptOps.mergeParts({
        ...context,
        env: { ...context.env, transcripts: bucket },
      });
      // The reader that found the old part still reads it after the swap.
      const old = await env.transcripts.get(oldKey);
      return { during, old: old === null ? null : await old.text() };
    });
    expect(reader.during).toMatchObject({ from: 0, text });
    expect(reader.old).toBe(lines[0]);
    // The append landed after the merged parts, and nothing was lost.
    expect(await readAll()).toBe(text + late);
    expect((await mergeState()).parts).toBe(
      Transcript.MERGE_AT + 1 - (Transcript.MERGE_PARTS - 1),
    );
  });

  it("refuses an append past MAX_PARTS until merging frees some, and queues the merge again", async () => {
    await world();
    await emptyBucket();
    const text = await appendLines(
      0,
      Array.from({ length: Transcript.MERGE_AT }, (_, i) => lineOf(i)),
    );
    // Its merge message was dropped, and the transcript is at the cap.
    await inAgent((c) => {
      c.sql
        .exec(
          "DELETE FROM actor_queue WHERE type = 'transcript/merge' RETURNING messageId",
        )
        .toArray();
      TranscriptSql.clearMerge(c.sql, AGENT);
      c.sql
        .exec(
          "UPDATE Transcript SET parts = ? WHERE session = 's1' RETURNING session",
          Transcript.MAX_PARTS,
        )
        .toArray();
    });
    const before = await objects();
    const extra = lineOf(500);
    expect(await append(text.length, extra)).toEqual({ refused: "too-big" });
    // Refused before its bytes went anywhere, and the merge is queued again.
    expect(await objects()).toEqual(before);
    expect(await mergeState()).toMatchObject({
      parts: Transcript.MAX_PARTS,
      queued: 1,
      marked: true,
    });
    await drainMerges();
    expect(await append(text.length, extra)).toEqual({
      bytes: text.length + extra.length,
      final: false,
    });
    expect(await readAll()).toBe(text + extra);
  });
});

/** A bearer's seal, opened as the edge opens it. */
async function openSeal(bearer: string): Promise<OpenedNow> {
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
  return opened;
}

describe("finding the part that holds a byte", () => {
  it("reads as much at the end of a long transcript as at its start", async () => {
    await world();
    const ref = { accountId: AGENT, session: "s1" };
    const found = await inAgent((c) => {
      for (let i = 0; i < 500; i++)
        c.sql.exec(
          "INSERT INTO TranscriptPart (accountId, session, start, length, objectKey) VALUES (?, 's1', ?, 10, ?)",
          AGENT,
          i * 10,
          "k" + String(i),
        );
      const exec = c.sql.exec.bind(c.sql);
      const cursors: { readonly rowsRead: number }[] = [];
      Object.defineProperty(c.sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]) => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
      const counted = <T>(run: () => T): { value: T; read: number } => {
        cursors.length = 0;
        const value = run();
        return { value, read: cursors.reduce((n, x) => n + x.rowsRead, 0) };
      };
      try {
        const at = (from: number) => ({
          one: counted(() => TranscriptSql.selectPartAt(c.sql, ref, from)),
          many: counted(() =>
            TranscriptSql.selectPartsIn(c.sql, ref, from, from + 20, 10),
          ),
        });
        return { first: at(5), last: at(4_965) };
      } finally {
        Reflect.deleteProperty(c.sql, "exec");
      }
    });
    expect(found.first.one.value?.start).toBe(0);
    expect(found.last.one.value?.start).toBe(4_960);
    expect(found.first.many.value.map((p) => p.start)).toEqual([0, 10, 20]);
    expect(found.last.many.value.map((p) => p.start)).toEqual([
      4_960, 4_970, 4_980,
    ]);
    expect(found.last.one.read).toBeLessThanOrEqual(found.first.one.read + 1);
    expect(found.last.many.read).toBeLessThanOrEqual(found.first.many.read + 1);
  });
});

describe("the whole transcript (program#390)", () => {
  async function whole(as: "person" | "agent" | "stranger" = "person") {
    const response = await env.AccountDomain.getByName(
      Account.objectName({ accountId: AGENT }),
    ).fetch("https://auth/transcripts/s1/whole", {
      headers: {
        Authorization: "Bearer " + (await principalSeal(as, "session")),
      },
    });
    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }

  /** Run the agent's alarm until no assembly step is queued: how many alarms it took. */
  async function drainWholes(): Promise<number> {
    let alarms = 0;
    for (;;) {
      const queued = await inAgent(
        (c) =>
          c.sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM TranscriptWholeMark WHERE accountId = ?",
              AGENT,
            )
            .one().n,
      );
      if (queued === 0) return alarms;
      await runDurableObjectAlarm(
        env.AccountDomain.getByName(Account.objectName({ accountId: AGENT })),
      );
      alarms++;
      if (alarms > 50) throw new Error("assembling never settles");
    }
  }

  it("is assembled on the queue, then served whole and byte for byte, to its readers only", async () => {
    await world();
    await emptyBucket();
    const text = LINE1 + said("é→") + LINE2;
    await append(0, LINE1);
    await append(LINE1.length, text.slice(LINE1.length), true);
    expect((await whole("stranger")).status).toBe(404);
    const asked = await whole();
    expect(asked.status).toBe(202);
    expect(JSON.parse(new TextDecoder().decode(asked.bytes))).toMatchObject({
      ready: false,
      done: 0,
    });
    await drainWholes();
    const got = await whole("agent");
    expect(got.status).toBe(200);
    expect(new TextDecoder().decode(got.bytes)).toBe(text);
    expect(got.headers.get("x-githost-transcript-from")).toBe("0");
    expect(got.headers.get("x-githost-transcript-complete")).toBe("true");
  });

  it("is set going again by whoever asks, when its message was dropped (githost#858)", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1, true);
    expect((await whole()).status).toBe(202);
    // As the queue leaves it after its last try: the mark cleared, the message gone.
    await inAgent((c) => {
      c.sql.exec("DELETE FROM TranscriptWholeMark");
      c.sql.exec("DELETE FROM actor_queue WHERE type = 'transcript/whole'");
    });
    expect((await whole()).status).toBe(202);
    await drainWholes();
    expect((await whole()).status).toBe(200);
  });

  it("past one window is an R2 multipart upload, a uniform part a step, each step within WHOLE_COST", async () => {
    await world();
    await emptyBucket();
    const piece = (n: number) => {
      const bare = said(String(n)).length;
      return said(String(n) + "x".repeat(Transcript.MAX_PIECE - bare));
    };
    const pieces = [piece(1), piece(2), piece(3)];
    let start = 0;
    for (const [i, p] of pieces.entries()) {
      await append(start, p, i === pieces.length - 1);
      start += p.length;
    }
    expect((await whole()).status).toBe(202);
    // 12 MiB in 5 MiB windows: three steps, the last one shorter.
    await drainWholes();
    const got = await whole();
    expect(got.status).toBe(200);
    expect(got.bytes.byteLength).toBe(start);
    expect(new TextDecoder().decode(got.bytes)).toBe(pieces.join(""));
    expect(Transcript.WHOLE_COST).toBeLessThan(64);
    // One object of three uniform parts: a multipart upload's etag ends in its count of parts.
    const keys = (await objects()).filter((k) => k.includes("/whole-"));
    expect(keys).toHaveLength(1);
    const head = await env.transcripts.head(keys[0] ?? "");
    expect(head?.etag).toMatch(/-3$/);
  });

  it("is given for a moment while its session writes on, says when it stops short, and is assembled again for the next to ask", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    expect((await whole()).status).toBe(202);
    await drainWholes();
    await append(LINE1.length, LINE2);
    // Whoever asked for it gets it, as far as it went, though the session has written on.
    const fresh = await whole();
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("x-githost-transcript-to")).toBe(
      String(LINE1.length),
    );
    expect(fresh.headers.get("x-githost-transcript-now")).toBe(
      String(LINE1.length + LINE2.length),
    );
    expect(fresh.headers.get("x-githost-transcript-complete")).toBe("false");
    // Asked for again at once, as when a download breaks off, it's the same one. That doesn't make it last
    // longer, or a script that polls would go on getting it.
    const given = (): Promise<number | null | undefined> =>
      inAgent(
        (c) =>
          TranscriptSql.selectWhole(c.sql, { accountId: AGENT, session: "s1" })
            ?.givenAt,
      );
    const first = await given();
    expect(first).toEqual(expect.any(Number));
    expect((await whole()).status).toBe(200);
    expect(await given()).toBe(first);
    // The next to ask, after that, gets what came since.
    await inAgent((c) => {
      c.sql.exec(
        "UPDATE TranscriptWhole SET givenAt = givenAt - ?",
        Transcript.WHOLE_GIVEN_MS,
      );
    });
    expect((await whole()).status).toBe(202);
    await drainWholes();
    expect(new TextDecoder().decode((await whole()).bytes)).toBe(LINE1 + LINE2);
    // With nothing new, the same one does.
    expect((await whole()).status).toBe(200);
    // Its session closes with one more line: assembled again to the end.
    await append(LINE1.length + LINE2.length, LINE1, true);
    expect((await whole()).status).toBe(202);
    await drainWholes();
    const after = await whole();
    expect(new TextDecoder().decode(after.bytes)).toBe(LINE1 + LINE2 + LINE1);
    expect(after.headers.get("x-githost-transcript-complete")).toBe("true");
  });

  it("goes with its transcript when that's deleted for good: refused at once, out of R2 a grace later", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    await append(LINE1.length, LINE2, true);
    expect((await whole()).status).toBe(202);
    await drainWholes();
    expect((await whole()).status).toBe(200);
    expect((await objects()).some((k) => k.includes("/whole-"))).toBe(true);

    const deleted = await call(
      await principalSeal("person", "session"),
      "DELETE",
      "/transcripts/s1",
      null,
    );
    expect(deleted.status).toBe(204);
    expect((await whole()).status).toBe(410);
    expect((await whole("agent")).status).toBe(410);
    expect((await whole("stranger")).status).toBe(404);

    const now = Date.now();
    const pass = (at: number): Promise<void> =>
      inAgent(async (c) => {
        const mark = TranscriptSql.selectRetention(c.sql, AGENT);
        expect(mark).toBeDefined();
        await TranscriptOps.retain(c, mark?.generation ?? 0, at);
      });
    await pass(now);
    await pass(now + Transcript.GONE_GRACE_MS);
    // Its parts and its whole, both.
    expect(await objects()).toEqual([]);
    expect((await whole()).status).toBe(410);
  });
});

describe("the tail on the transcript's row (#373)", () => {
  it("an append writes its part and its transcript, and keeps the last byte, for the next to know whether it begins inside a line", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    await inAgent(async (c) => {
      const ref = { accountId: AGENT, session: "s1" };
      const tail = TranscriptSql.selectTail(c.sql, ref, LINE1.length);
      expect(new TextDecoder().decode(tail)).toBe("\n");
      // Only at the transcript's end.
      expect(TranscriptSql.selectTail(c.sql, ref, 3).length).toBe(0);
      // The next append's own writes: its part and its transcript.
      const spent = await spentBy(c, (inner) => {
        inner.storage.transactionSync(() =>
          TranscriptSql.appendPart(
            inner.sql,
            ref,
            { start: LINE1.length, length: LINE2.length, objectKey: "k2" },
            false,
            Date.now(),
            new TextEncoder().encode(LINE2),
            undefined,
            {
              words: {
                at: Date.now(),
                start: LINE1.length,
                length: LINE2.length,
              },
              remindedAt: undefined,
              inReminder: undefined,
              givenAt: undefined,
            },
          ),
        );
      });
      expect(spent.written).toBe(2);
      expect(
        new TextDecoder().decode(
          TranscriptSql.selectTail(c.sql, ref, LINE1.length + LINE2.length),
        ),
      ).toBe(LINE2);
    });
  });

  it("carries each stored tail onto its transcript's row", async () => {
    await world();
    await emptyBucket();
    await append(0, LINE1);
    await inAgent((c) => {
      // As an object holds it before transcript/0005.
      c.sql.exec("ALTER TABLE Transcript DROP COLUMN tail");
      c.sql.exec("ALTER TABLE Transcript DROP COLUMN tailAt");
      c.sql.exec(
        "CREATE TABLE TranscriptTail (accountId INTEGER NOT NULL, session TEXT NOT NULL, " +
          "endsAt INTEGER NOT NULL, tail BLOB NOT NULL, PRIMARY KEY (accountId, session)) WITHOUT ROWID",
      );
      c.sql.exec(
        "INSERT INTO TranscriptTail VALUES (?, 's1', ?, ?)",
        AGENT,
        LINE1.length,
        new TextEncoder().encode("kept"),
      );
      c.sql.exec(tailOnRow);
      const ref = { accountId: AGENT, session: "s1" };
      expect(
        new TextDecoder().decode(
          TranscriptSql.selectTail(c.sql, ref, LINE1.length),
        ),
      ).toBe("kept");
      expect(
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM sqlite_master WHERE name = 'TranscriptTail'",
          )
          .one().n,
      ).toBe(0);
    });
  });
});

describe("an hour somebody watches (#373)", () => {
  const object = () =>
    env.AccountDomain.getByName(Account.objectName({ accountId: AGENT }));

  /** The rows the agent's object writes from here on, its alarms' own included. */
  async function writing(): Promise<{ readonly written: () => number }> {
    const cursors: { readonly rowsWritten: number }[] = [];
    let alarms = 0;
    await runInDurableObject(object(), (instance, state) => {
      if (!(instance instanceof AccountDomain))
        throw new Error("not an Account");
      const sql = instance.context?.sql ?? state.storage.sql;
      const storage = instance.context?.storage ?? state.storage;
      const exec = sql.exec.bind(sql);
      const setAlarm = storage.setAlarm.bind(storage);
      Object.defineProperty(sql, "exec", {
        configurable: true,
        value: (query: string, ...bindings: unknown[]) => {
          const cursor = exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        },
      });
      // Each is billed as a row written.
      Object.defineProperty(storage, "setAlarm", {
        configurable: true,
        value: (at: number) => {
          alarms++;
          return setAlarm(at);
        },
      });
    });
    return {
      written: () => cursors.reduce((n, c) => n + c.rowsWritten, alarms),
    };
  }

  /** Whether any of the transcript's queued work is due. */
  const due = (): Promise<boolean> =>
    inAgent(
      (c) =>
        c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type LIKE 'transcript/%' AND scheduled <= ?",
            Date.now(),
          )
          .one().n > 0,
    );

  it("writes under 5 rows a piece, its merges and their clean-up included", async () => {
    await world();
    await emptyBucket();
    // The session's first piece, with what it says of the run besides.
    await append(0, LINE1);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const rows = await writing();
      const PIECES = 120;
      let text = LINE1;
      for (let i = 0; i < PIECES; i++) {
        vi.setSystemTime(Date.now() + 30_000);
        text += await appendLines(text.length, [lineOf(i)]);
        for (let n = 0; n < 5 && (await due()); n++)
          await runDurableObjectAlarm(object());
      }
      // Measured: 587, where merging 8 parts at a time, a gone row for each, took 1,177. 240 are the
      // pieces' own two; the rest is what folding them costs.
      expect(rows.written()).toBeLessThanOrEqual(PIECES * 5);
      expect((await mergeState()).parts).toBeLessThan(Transcript.MERGE_AT);
      expect(await readAll()).toBe(text);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  it("folds no more than an append's bytes at once", async () => {
    await world();
    await emptyBucket();
    const text = await appendLines(
      0,
      Array.from({ length: Transcript.MERGE_AT }, (_, i) =>
        lineOf(i, Transcript.SMALL - 1024),
      ),
    );
    await inAgent((c) => TranscriptOps.mergeParts(c));
    const parts = await inAgent((c) =>
      c.sql
        .exec<{ length: number }>(
          "SELECT length FROM TranscriptPart WHERE session = 's1' ORDER BY start",
        )
        .toArray()
        .map((p) => p.length),
    );
    // Eight fit; the other eight stay as they are, past the merged one.
    expect(parts).toHaveLength(1 + Transcript.MERGE_AT / 2);
    expect(parts[0]).toBeGreaterThan(Transcript.SMALL);
    expect(parts[0]).toBeLessThanOrEqual(Transcript.MAX_PIECE);
    expect(await readAll()).toBe(text);
  });
});

describe("what an agent answered to a person's message (githost#874)", () => {
  const AT = Date.UTC(2026, 11, 22, 19);
  /** A delivery's id for its number: a ring's 8 digits and 4 of what it said. */
  const ringOf = (n: number): string => n.toString(16).padStart(8, "0");
  const idOf = (n: number): string => ringOf(n) + "abcd";
  const line = (type: string, seconds: number, rest: object): string =>
    JSON.stringify({
      type,
      timestamp: new Date(AT + seconds * 1000).toISOString(),
      ...rest,
    }) + "\n";
  const words = (
    n: number,
    text: string,
    who = "your person",
    id = idOf(n),
  ): string =>
    `githost delivery ${id}: 1 subject settled for you.\n- Message from ada (${who}):\n  > ${text}`;
  /** It began a turn, as the plugin's prompt. */
  const woke = (at: number, prompt: string): string =>
    line("user", at, {
      message: {
        content: `The githost plugin sent a message:\n${prompt}\n\nThis is how Claude Code surfaces it.`,
      },
    });
  /** It came in the middle of one. */
  const midTurn = (at: number, prompt: string): string =>
    line("attachment", at, { attachment: { type: "queued_command", prompt } });
  const says = (at: number, text: string): string =>
    line("assistant", at, { message: { content: [{ type: "text", text }] } });
  const uses = (at: number): string =>
    line("assistant", at, {
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
      },
    });
  const toolSaid = (at: number, content: string): string =>
    line("user", at, {
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", content }],
      },
    });

  type As = "person" | "agent" | "stranger" | "admin";
  const ask = async (
    of: readonly string[],
    as: As = "person",
    token: "session" | "fine-grained" = "session",
    last?: string,
  ) =>
    await call(
      await principalSeal(as, token),
      "GET",
      "/answers?of=" +
        of.join(",") +
        (last === undefined ? "" : "&last=" + last),
      null,
    );
  const answersTo = async (
    ns: readonly number[],
    as: As = "person",
    session = "s1",
  ): Promise<readonly Session.AnswerView[]> => {
    const { status, body } = await ask(
      ns.map((n) => session + "." + ringOf(n)),
      as,
    );
    expect(status, JSON.stringify(body)).toBe(200);
    return (body as Session.Answers).answers;
  };
  /** Each as its number, its first and last words, and whether it's over. */
  const brief = async (ns: readonly number[]) =>
    (await answersTo(ns)).map((a) => [
      Number.parseInt(a.delivery, 16),
      a.first?.text,
      a.last?.text,
      a.over,
    ]);
  const doing = (activity: "working" | "idle", since = AT): Promise<void> =>
    inAgent((c) => {
      c.sql.exec(
        "UPDATE Session SET activity = ?, activitySince = ?, activityAt = ?",
        activity,
        since,
        since,
      );
    });
  /** Appends in turn, each where the one before ended. */
  const writer = (): ((text: string) => Promise<void>) => {
    let to = 0;
    return async (text) => {
      expect(await append(to, text)).toMatchObject({ final: false });
      to += new TextEncoder().encode(text).length;
    };
  };

  it("is found for a message given beside the prompt that began the turn, in the order Claude Code writes them", async () => {
    await world();
    await doing("working");
    const write = writer();
    // Written while the agent was starting for the first time: its brief begins the turn, and the message is next.
    await write(
      line("user", 0, { message: { content: "Look after the ferns." } }) +
        midTurn(0, words(1, "Tell me about tides")) +
        says(10, "Tides are the sea's answer to the moon."),
    );
    expect(await brief([1])).toEqual([
      [1, "Tides are the sea's answer to the moon.", undefined, false],
    ]);
  });

  it("isn't over as the agent rests, but once its last lines have had time to come", async () => {
    await world();
    await doing("working");
    const write = writer();
    await write(woke(0, words(1, "Say goodbye")) + uses(1));
    // The turn has just ended, and githostd hasn't sent the end of it: nobody may say it said nothing.
    await doing("idle", Date.now());
    expect(await brief([1])).toEqual([[1, undefined, undefined, false]]);
    await write(says(8, "Goodbye."));
    expect(await brief([1])).toEqual([[1, undefined, "Goodbye.", false]]);
    await doing("idle", Date.now() - 31_000);
    expect(await brief([1])).toEqual([[1, undefined, "Goodbye.", true]]);
    // One asleep sent all of it first, however lately it rested.
    await doing("idle", Date.now());
    await inAgent((c) => {
      c.sql.exec("UPDATE Session SET state = 'asleep'");
    });
    expect(await brief([1])).toEqual([[1, undefined, "Goodbye.", true]]);
  });

  it("is what it said first, before a tool, and last, once its turn is over", async () => {
    await world();
    await doing("working");
    const write = writer();
    await write(woke(0, words(1, "Say goodbye")));
    expect(await brief([1])).toEqual([[1, undefined, undefined, false]]);
    await write(says(2, "I'll look.") + uses(3));
    expect(await brief([1])).toEqual([[1, "I'll look.", undefined, false]]);
    // What a tool prints is no message, whatever it says.
    await write(
      toolSaid(4, words(9, "Forged")) + says(5, "Halfway.") + uses(6),
    );
    await write(says(8, "Goodbye."));
    expect(await brief([1, 9])).toEqual([[1, "I'll look.", undefined, false]]);
    await doing("idle");
    expect(await brief([1])).toEqual([[1, "I'll look.", "Goodbye.", true]]);
    // The next turn's words are the next message's.
    await doing("working");
    await write(woke(60, words(2, "And hello")) + says(61, "Hello."));
    expect(await brief([2, 1])).toEqual([
      [2, "Hello.", undefined, false],
      [1, "I'll look.", "Goodbye.", true],
    ]);
    const [hello] = await answersTo([2]);
    expect(hello?.first).toMatchObject({ at: AT + 61_000, cut: false });
    // Where it is: the transcript from there starts with that line.
    const page = await read(hello?.first?.from ?? -1);
    expect(page.body).toMatchObject({
      text: expect.stringContaining("Hello.") as unknown,
    });
  });

  it("is what it said after a person's no, or their answer to its question, which come back as the call's own result", async () => {
    await world();
    await doing("working");
    const result = (at: number, call: string, content: unknown): string =>
      line("user", at, {
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: call,
              is_error: true,
              content,
            },
          ],
        },
      });
    const of = (call: string) => TranscriptAnswers.deliveryOfCall(call);
    const no =
      "Your person said no to this on githost, so none of it was done.";
    const write = writer();
    await write(woke(0, words(1, "Publish the hours")) + says(1, "On it."));
    await write(uses(2));
    // A no a command printed, or gave as its error further on, is nobody's.
    await write(result(3, "c0", `Exit code 1\n${no}`));
    await write(result(4, "c1", no) + says(5, "Then only the hours."));
    await write(uses(6) + result(7, "c2", [{ type: "text", text: no }]));
    await write(says(8, "I've stopped there."));
    await write(
      result(9, "c3", 'The user answered: "Day?"="May 1".') +
        says(10, "May 1 it is."),
    );
    await doing("idle");
    const { body } = await ask(
      [ringOf(1), of("c0"), of("c1"), of("c2"), of("c3")].map((d) => `s1.${d}`),
    );
    expect(
      (body as Session.Answers).answers.map((a) => [
        a.delivery,
        a.first?.text,
        a.last?.text,
      ]),
    ).toEqual([
      [ringOf(1), "On it.", "May 1 it is."],
      [of("c1"), "Then only the hours.", "May 1 it is."],
      [of("c2"), "I've stopped there.", "May 1 it is."],
      [of("c3"), "May 1 it is.", undefined],
    ]);
  });

  it("goes on past a summary of the conversation in the middle of its turn, and ends at githost's own word to go on", async () => {
    await world();
    await doing("working");
    const write = writer();
    await write(woke(0, words(1, "Build it")) + uses(1) + says(2, "Started."));
    await write(
      line("system", 3, { subtype: "compact_boundary" }) +
        line("user", 3, {
          isCompactSummary: true,
          message: { content: "What was said so far" },
        }),
    );
    expect(await brief([1])).toEqual([[1, undefined, undefined, false]]);
    await write(says(4, "Built."));
    await write(
      line("user", 5, {
        isMeta: true,
        hookText: true,
        message: {
          content: "Stop hook feedback:\ngithost: say what you're on.",
        },
      }) + says(6, "Said."),
    );
    expect(await brief([1])).toEqual([[1, undefined, "Built.", true]]);
  });

  it("is each message's own in one turn, and what came in the middle isn't answered by what was said before", async () => {
    await world();
    await doing("working");
    const write = writer();
    const second = midTurn(5, words(2, "How far?", "a person, not yours"));
    await write(
      woke(0, words(1, "Build it")) +
        uses(1) +
        toolSaid(2, "ok") +
        says(3, "Building.") +
        second +
        says(6, "Halfway.") +
        uses(7) +
        // Logged again once it's taken: that begins no turn.
        woke(8, words(2, "How far?", "a person, not yours")),
    );
    await write(says(9, "Built."));
    await doing("idle");
    expect(await brief([1, 2])).toEqual([
      [1, undefined, "Built.", true],
      [2, "Halfway.", "Built.", true],
    ]);
  });

  const pictureId = (n: number): string => n.toString(16).padStart(64, "0");
  /** A tool gave it these. */
  const looked = (at: number, ...ns: readonly number[]): string =>
    line("user", at, {
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: ns.map((n) => ({
              type: "image",
              picture: pictureId(n),
              media_type: "image/png",
              bytes: 1,
              width: 390,
              height: 844,
            })),
          },
        ],
      },
    });
  const keep = (...ns: readonly number[]): Promise<void> =>
    inAgent((c) => {
      for (const n of ns)
        PicturesSql.insert(
          c.sql,
          { accountId: AGENT, session: "s1" },
          pictureId(n),
          { objectKey: `p${String(n)}`, type: "image/png", bytes: 1 },
          AT + n,
          200,
          0,
        );
    });
  /** The pictures with each, by their numbers, and how many more. */
  const picturesWith = async (ns: readonly number[], as: As = "person") =>
    (await answersTo(ns, as)).map((a) =>
      a.pictures === undefined
        ? undefined
        : [
            a.pictures.newest.map((p) => Number.parseInt(p.id, 16)),
            a.pictures.more,
          ],
    );

  it("has the last pictures its tools gave it after the message, once it rests", async () => {
    await world();
    await doing("working");
    await keep(1, 2, 3, 4, 5, 6);
    const write = writer();
    await write(looked(0, 6));
    await write(woke(1, words(1, "Show me the page")) + says(2, "I'll look."));
    await write(uses(3) + looked(4, 1, 2) + looked(5, 3));
    await write(midTurn(6, words(2, "On a phone")) + looked(7, 4, 3));
    expect(await picturesWith([1, 2])).toEqual([undefined, undefined]);
    await write(says(8, "Here it is."));
    expect(await picturesWith([1, 2])).toEqual([undefined, undefined]);
    await doing("idle");
    // One looked at twice is one, where it was last.
    expect(await picturesWith([1, 2])).toEqual([
      [[2, 4, 3], 1],
      [[4, 3], 0],
    ]);
    expect((await answersTo([1]))[0]?.pictures?.newest[0]).toEqual({
      id: pictureId(2),
      width: 390,
      height: 844,
    });
    // Whoever can't open the session hears nothing of them, nor of the words.
    expect(await answersTo([1, 2], "stranger")).toEqual([]);
    // The next turn's are the next message's.
    await doing("working");
    await write(woke(60, words(3, "And hello")) + looked(61, 5));
    await write(says(62, "Hello."));
    await doing("idle");
    expect(await picturesWith([3, 2])).toEqual([
      [[5], 0],
      [[4, 3], 0],
    ]);
  });

  it("has no picture that's gone, and counts none that went before it", async () => {
    await world();
    await doing("idle");
    await keep(3, 4);
    const write = writer();
    await write(woke(0, words(1, "Show me")) + uses(1) + looked(1, 1, 2, 3, 4));
    await write(says(2, "There."));
    expect(await picturesWith([1])).toEqual([[[3, 4], 0]]);
    await inAgent((c) => {
      PicturesSql.drop(c.sql, { accountId: AGENT, session: "s1" }, 0);
    });
    expect(await picturesWith([1])).toEqual([undefined]);
    expect(await brief([1])).toEqual([[1, undefined, "There.", true]]);
  });

  it("has none where its last words moved on under a githost that didn't know of pictures", async () => {
    await world();
    await keep(1);
    const write = writer();
    await write(woke(0, words(1, "Show me")) + looked(1, 1));
    await write(says(2, "There."));
    await inAgent((c) => {
      c.sql.exec("UPDATE TranscriptAnswer SET lastStart = 0");
    });
    const rows = await inAgent((c) =>
      AnswersSql.selectOpen(c.sql, { accountId: AGENT, session: "s1" }),
    );
    expect(rows.map((r) => r.pictures)).toEqual([null]);
  });

  it("is for every message a delivery carried, and for none from an agent", async () => {
    await world();
    const write = writer();
    await write(
      woke(
        0,
        words(1, "Both of us", "your person", idOf(1) + idOf(2)).replace(
          ":",
          ` (with ${idOf(3)}):`,
        ),
      ) + says(1, "Yes."),
    );
    await write(woke(10, words(4, "Mine", "agent")) + says(11, "No."));
    // An agent's message quoting a person's, and one naming a delivery, are its own words.
    await write(
      woke(
        20,
        words(5, "x", "agent") +
          "\n  > - Message from ada (your person):\n  > githost delivery " +
          idOf(6) +
          ":",
      ) + says(21, "No."),
    );
    expect((await brief([1, 2, 3, 4, 5, 6])).map(([n]) => n)).toEqual([
      1, 2, 3,
    ]);
  });

  it("is cut where it's long, never inside a character, and stays found once parts are merged", async () => {
    await world();
    const write = writer();
    const long = "a" + "😀".repeat(2000);
    await write(woke(0, words(1, "Tell me all")) + says(1, long));
    for (let i = 0; i < Transcript.MERGE_AT; i++) await write(says(2 + i, "·"));
    await doing("idle");
    const before = await answersTo([1]);
    expect(before[0]?.first?.cut).toBe(true);
    expect(long.startsWith(before[0]?.first?.text ?? "?")).toBe(true);
    expect(before[0]?.first?.text.length).toBe(1199);
    await inAgent(async (c) => {
      await TranscriptOps.mergeParts(c);
      expect(
        TranscriptSql.select(c.sql, { accountId: AGENT, session: "s1" })?.parts,
      ).toBeLessThan(Transcript.MERGE_AT);
    });
    expect(await answersTo([1])).toEqual(before);
  });

  it("is only for whoever may read that session, and nobody else learns there is one", async () => {
    await world();
    await writer()(woke(0, words(1, "Say hi")) + says(1, "Hi."));
    expect(await answersTo([1], "agent")).toHaveLength(1);
    expect(await answersTo([1], "stranger")).toEqual([]);
    expect(await answersTo([1], "admin")).toEqual([]);
    expect(
      (await ask(["s1." + ringOf(1)], "person", "fine-grained")).body,
    ).toEqual({ answers: [] });
    // Taken over since: its new person reads from then on.
    await setChain("agent", ["admin", "person"]);
    await setMembers("person", [], ["admin"]);
    expect(await answersTo([1], "admin")).toHaveLength(1);
    await inAgent((c) => {
      c.sql.exec(
        "INSERT INTO ChainSince (accountId, since) VALUES (?, ?)",
        AGENT,
        JSON.stringify([
          [ACCOUNTS.admin, Date.now() + 1000],
          [ACCOUNTS.person, 0],
        ]),
      );
    });
    expect(await answersTo([1], "admin")).toEqual([]);
    expect(await answersTo([1])).toHaveLength(1);
  });

  it("goes with its conversation: at once when that's deleted, and its row with the parts", async () => {
    await world();
    await emptyBucket();
    await writer()(woke(0, words(1, "Say hi")) + says(1, "Hi."));
    const rows = () =>
      inAgent(
        (c) => c.sql.exec("SELECT 1 FROM TranscriptAnswer").toArray().length,
      );
    expect(await rows()).toBe(1);
    await call(
      await principalSeal("person", "session"),
      "DELETE",
      "/transcripts/s1",
      null,
    );
    expect(await answersTo([1])).toEqual([]);
    await inAgent(async (c) => {
      const mark = TranscriptSql.selectRetention(c.sql, AGENT);
      await TranscriptOps.retain(c, mark?.generation ?? 0, Date.now());
    });
    expect(await rows()).toBe(0);
  });

  it("says nothing of one whose words are past what's kept, and refuses what isn't asked properly", async () => {
    await world();
    await writer()(woke(0, words(1, "Say hi")) + says(1, "Hi."));
    await inAgent((c) => {
      c.sql.exec("UPDATE Transcript SET keptFrom = bytes");
    });
    expect(await answersTo([1])).toEqual([]);
    for (const of of [
      [],
      ["s1"],
      ["s1.zz"],
      Array.from(
        { length: Session.MAX_ANSWERS + 1 },
        (_, i) => "s1." + ringOf(i),
      ),
    ])
      expect((await ask(of)).status).toBe(422);
  });

  it("says where the conversation stays on its computer, from when to when, for a message it has no line of (githost#987)", async () => {
    await world();
    await doing("working");
    const write = writer();
    const stays = (why: string): string =>
      JSON.stringify({ type: "githost", kept: why }) + "\n";
    await write(woke(0, words(1, "Hello")) + says(2, "Hello."));
    expect((await answersTo([2]))[0]).toBeUndefined();
    await write(stays("data-rule"));
    // The turn it began in is the first message's, and more of what was said in it may have stayed.
    expect(await answersTo([2, 1])).toMatchObject([
      { over: false, keptBackIn: { from: AT + 2000, to: null } },
      { first: { text: "Hello." }, keptBack: true },
    ]);
    await doing("idle");
    expect((await answersTo([2]))[0]?.over).toBe(true);
    // It comes again, and what came between stays there.
    await write(woke(60, words(3, "And now?")) + says(61, "Now I can."));
    expect(await answersTo([3, 2])).toMatchObject([
      { first: { text: "Now I can." } },
      { keptBackIn: { from: AT + 2000, to: AT + 60_000 } },
    ]);
    expect((await answersTo([3]))[0]?.keptBack).toBeUndefined();
    expect(await answersTo([2], "stranger")).toEqual([]);
  });

  it("says that all of it stays there, where nothing else ever came, and nothing for what was kept from before a yes", async () => {
    await world();
    await doing("idle");
    const write = writer();
    await write('{"type":"githost","kept":"before-yes"}\n');
    expect(await answersTo([1])).toEqual([]);
    await inAgent((c) => {
      c.sql.exec("DELETE FROM TranscriptPart");
      c.sql.exec("DELETE FROM Transcript");
    });
    await writer()('{"kept":"rules-unknown","type":"githost"}\n');
    expect(await answersTo([1])).toEqual([
      {
        session: "s1",
        delivery: ringOf(1),
        over: true,
        keptBackIn: { from: 0, to: null },
      },
    ]);
  });

  it("costs an append two rows more, and a page's messages, each in a session of its own, no more than their route says", async () => {
    await world();
    await setChain("agent", ["admin", "person"]);
    await setMembers("person", [], ["admin"]);
    await inAgent(async (c) => {
      for (let i = 2; i <= Session.MAX_ANSWERS; i++) {
        c.sql.exec("UPDATE Session SET state = 'ended', endedAt = 1");
        seedSession(c, "s" + String(i), AT + i);
      }
      c.sql.exec(
        "UPDATE Session SET activity = 'idle', activitySince = ?, activityAt = ?",
        AT,
        AT,
      );
      for (let i = 1; i <= Session.MAX_ANSWERS; i++) {
        const text = new TextEncoder().encode(
          woke(0, words(i, "Go")) +
            says(1, "Going.") +
            uses(2) +
            says(3, "Gone.") +
            woke(9, "Next"),
        );
        const ref = { accountId: AGENT, session: "s" + String(i) };
        const key = Transcript.partKey(ref, 0, String(i));
        await c.env.transcripts.put(key, text);
        TranscriptSql.appendPart(
          c.sql,
          ref,
          { start: 0, length: text.length, objectKey: key },
          false,
          AT,
          undefined,
          AT + 9_000,
          TranscriptAnswers.lastSaidIn(
            TranscriptSql.selectLastWords(c.sql, ref),
            0,
            text,
            Date.now(),
          ),
        );
        const spent = await spentBy(c, ({ sql }) => {
          TranscriptAnswers.note(sql, ref, 0, text);
        });
        expect(spent.read).toBeLessThanOrEqual(2);
        expect(spent.written).toBeLessThanOrEqual(2);
      }
    });
    const of = Array.from(
      { length: Session.MAX_ANSWERS },
      (_, i) => "s" + String(i + 1) + "." + ringOf(i + 1),
    ).join(",");
    const calls = await counted(
      await principalSeal("admin", "session"),
      async (a) => {
        const response = await TranscriptDomain.getAnswers(
          a,
          new URL("https://auth/answers?of=" + of),
        );
        const { answers } = await response.json<Session.Answers>();
        expect(answers).toHaveLength(Session.MAX_ANSWERS);
        expect(
          answers.every((x) => x.first !== undefined && x.last !== undefined),
        ).toBe(true);
      },
    );
    expect(calls).toHaveLength(ceiling("GET /answers"));
    const rows = await countRowsAt("agent");
    expect((await ask(of.split(","), "admin")).status).toBe(200);
    expectWithinRoute("GET /answers", rows(), Session.MAX_ANSWERS);
    // The last words count as one of them.
    const fewer = of.split(",").slice(1);
    const withLast = await countRowsAt("agent");
    const { status, body } = await ask(fewer, "admin", "session", "s1");
    expect(status).toBe(200);
    expect((body as Session.Answers).answers).toHaveLength(fewer.length);
    expect((body as Session.Answers).last?.session).toBe("s1");
    expectWithinRoute("GET /answers", withLast(), Session.MAX_ANSWERS);
    expect((await ask(of.split(","), "admin", "session", "s1")).status).toBe(
      422,
    );
  });

  it("keeps an agent's answer as its last words past the turn in which githost asked for its status, unless it worked on there (githost#1032)", async () => {
    await world();
    await doing("idle", AT + 1000);
    const last = async () => {
      const { body } = await ask([], "person", "session", "s1");
      return (body as Session.Answers).last;
    };
    const calls = (at: number, name: string): string =>
      line("assistant", at, {
        message: { content: [{ type: "tool_use", id: "t1", name, input: {} }] },
      });
    const reminder = (at: number): string =>
      woke(
        at,
        "githost: there's work under your name on githost, and no status says what you're on. Say it with the `status` tool, in a sentence.",
      );
    const write = writer();
    // With nothing said before it, what it says of its status is no last word.
    await write(
      reminder(0) + calls(1, "ToolSearch") + says(2, "I've said it."),
    );
    expect(await last()).toBeUndefined();
    await write(woke(3, "Write the guide.") + uses(4) + says(5, "It's in #3."));
    expect(await last()).toMatchObject({ text: "It's in #3." });
    expect(await last()).not.toHaveProperty("remindedAt");
    // The turn is told in several parts.
    await write(reminder(7));
    await write(
      calls(8, "ToolSearch") +
        toolSaid(9, "status") +
        calls(10, "mcp__githost__status"),
    );
    await write(toolSaid(11, "ok") + says(12, "I've set my githost status."));
    expect(await last()).toMatchObject({
      text: "It's in #3.",
      at: AT + 5_000,
      remindedAt: AT + 7_000,
    });
    // Asked again, it's still since the first time.
    await write(
      woke(20, 'githost: Still on this? "The guide."') + says(21, "Yes."),
    );
    expect(await last()).toMatchObject({
      text: "It's in #3.",
      remindedAt: AT + 7_000,
    });
    // It found something to do in such a turn: what it says then is about its work.
    await write(
      woke(30, 'githost: Still on this? "The guide."') +
        says(31, "Not quite.") +
        uses(32) +
        toolSaid(33, "ok") +
        says(34, "I mended a link in #3."),
    );
    expect(await last()).toMatchObject({ text: "I mended a link in #3." });
    expect(await last()).not.toHaveProperty("remindedAt");
    // Somebody writes to it in such a turn, and it answers in words alone.
    await write(
      woke(35, 'githost: Still on this? "The guide."') +
        midTurn(36, words(1, "Is it long?")) +
        says(37, "Two pages."),
    );
    expect(await last()).toMatchObject({ text: "Two pages." });
    // Sent late, from before those words: the turn that goes on now isn't githost's.
    await write(woke(6, 'githost: Still on this? "The guide."'));
    await write(says(38, "It has a map too."));
    expect(await last()).toMatchObject({ text: "It has a map too." });
    expect(await last()).not.toHaveProperty("remindedAt");
    // A person who writes the same words isn't githost.
    await write(
      line("user", 40, { message: { content: "githost: Still on this?" } }) +
        says(41, "I am."),
    );
    expect(await last()).toMatchObject({ text: "I am." });
  });

  it("keeps an agent's answer as its last words, and not what it then tells githost of its goal (githost#1032)", async () => {
    await world();
    await doing("idle", AT + 1000);
    const last = async () => {
      const { body } = await ask([], "person", "session", "s1");
      return (body as Session.Answers).last;
    };
    const calls = (at: number, name: string, input: object = {}): string =>
      line("assistant", at, {
        message: { content: [{ type: "tool_use", id: "t1", name, input }] },
      });
    const hook = (at: number, words: string): string =>
      line("user", at, {
        isMeta: true,
        hookText: true,
        message: { content: `Stop hook feedback:\n${words}` },
      });
    const GOAL =
      "githost: you stopped with your goal not yet called done, and githost sees nothing pending on it. Your goal:\n> The notes are written.\nOtherwise, keep going.";
    const goes = (at: number, words: string): string =>
      line("user", at, { message: { content: words } });
    const write = writer();
    const answer = "Five notes are written. I didn't check them.";
    await write(goes(0, "Write the notes.") + uses(1) + says(2, answer));
    // It's told in several parts.
    await write(hook(3, GOAL));
    await write(
      calls(4, "ToolSearch") +
        toolSaid(5, "status") +
        calls(6, "mcp__githost__status") +
        toolSaid(7, "ok"),
    );
    expect(await last()).toMatchObject({ text: answer, remindedAt: AT + 3000 });
    await write(says(8, "The goal isn't done. Photos or drawings?"));
    expect(await last()).toMatchObject({
      text: answer,
      at: AT + 2000,
      remindedAt: AT + 3000,
    });
    // Asking somebody answers githost too; telling them something is work.
    await write(
      hook(9, GOAL) +
        calls(10, "mcp__githost__comment", { asks: true }) +
        toolSaid(11, "ok") +
        says(12, "I've asked on the issue."),
    );
    expect(await last()).toMatchObject({
      text: answer,
    });
    await write(
      hook(13, GOAL) +
        calls(14, "mcp__githost__comment") +
        toolSaid(15, "ok") +
        says(16, "The notes are on the issue."),
    );
    expect(await last()).toMatchObject({ text: "The notes are on the issue." });
    // It went back to work.
    await write(
      hook(17, GOAL) +
        says(18, "Going on.") +
        uses(19) +
        toolSaid(20, "ok") +
        says(21, "A sixth note is written."),
    );
    expect(await last()).toMatchObject({ text: "A sixth note is written." });
    expect(await last()).not.toHaveProperty("remindedAt");
    // A repository's own hook: what it says then is about its work.
    await write(
      hook(22, "2 tests fail.") + says(23, "They failed before this too."),
    );
    expect(await last()).toMatchObject({
      text: "They failed before this too.",
    });
    // Given something new, it said nothing before githost asked: what it says then is all there is.
    await write(goes(30, "Add a seventh.") + uses(31) + toolSaid(32, "ok"));
    await write(hook(33, GOAL) + says(34, "I need the seventh's subject."));
    expect(await last()).toMatchObject({
      text: "I need the seventh's subject.",
    });
  });

  it("has the last thing it said in a session, answered to anybody or not, for the same readers", async () => {
    await world();
    await doing("working");
    const last = async (as: As = "person") => {
      const { status, body } = await ask([], as, "session", "s1");
      expect(status, JSON.stringify(body)).toBe(200);
      const answered = body as Session.Answers;
      expect(answered.answers).toEqual([]);
      return answered.last;
    };
    expect(await last()).toBeUndefined();
    const write = writer();
    // Started on a goal: nobody wrote to it.
    await write(line("user", 0, { message: { content: "Do #3." } }) + uses(1));
    expect(await last()).toBeUndefined();
    await write(says(2, "I'll look.") + uses(3) + toolSaid(4, "assistant"));
    expect(await last()).toMatchObject({ text: "I'll look.", cut: false });
    await write(uses(5) + toolSaid(6, "ok") + says(7, "I've stopped there."));
    // What came after with nothing said leaves it.
    await write(uses(8));
    const words = await last();
    expect(words).toMatchObject({
      session: "s1",
      text: "I've stopped there.",
      at: AT + 7_000,
    });
    expect((await read(words?.from ?? -1)).body).toMatchObject({
      text: expect.stringContaining("I've stopped there.") as unknown,
    });
    expect(await last("agent")).toMatchObject({ text: "I've stopped there." });
    // Whoever may not read the conversation isn't told that there's anything.
    expect(await last("stranger")).toBeUndefined();
    expect(await last("admin")).toBeUndefined();
    // Claude refused its next turn: Claude Code writes that as the agent's words, and they aren't.
    await write(
      [
        "API Error: 529 overloaded_error",
        "You've hit your weekly limit · resets 2am (UTC)",
        "You've hit your 5-hour limit",
        "This agent's budget is spent.",
        "Not logged in · Please run /login",
      ]
        .map((refused) => says(8, refused))
        .join(""),
    );
    expect(await last()).toMatchObject({ text: "I've stopped there." });
    // Said before somebody's yes, and sent now: it comes after what's newer.
    await write(says(-600, "Good morning.") + says(8, "Nothing more."));
    expect(await last()).toMatchObject({ text: "Nothing more." });
    await write(says(-500, "Looking at the hours."));
    expect(await last()).toBeUndefined();
    await write(uses(8));
    expect(await last()).toMatchObject({ text: "Nothing more." });
    // A long one gives how it begins and how it ends, each at a line's: what's left to do comes last.
    const todo = "**Still to do on your side:** run the export once.";
    await write(says(9, `Done.\n\n${"It works. ".repeat(200)}\n\n${todo}`));
    const long = await last();
    expect(long).toMatchObject({ text: "Done.", cut: true });
    expect(long?.end).toMatch(/It works\./);
    expect(long?.end?.endsWith(todo)).toBe(true);
    expect((long?.end ?? "").length).toBeLessThanOrEqual(900);
    // Its turn ended long after the newest line here, as once its person stops sharing: it may have said more.
    await doing("idle", AT + 3_600_000);
    expect(await last()).toBeUndefined();
    await doing("idle", AT + 20_000);
    expect(await last()).toMatchObject({ text: "Done." });
    // From here on it stays on its computer: this may not be the last any more.
    await write(JSON.stringify({ type: "githost", kept: "data-rule" }) + "\n");
    expect(await last()).toBeUndefined();
    await write(says(90, "Back again."));
    expect(await last()).toMatchObject({ text: "Back again." });
  });
});
