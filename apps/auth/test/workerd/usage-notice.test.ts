// A payer's CI minutes crossing its plan's 80% (the githost-usage-notice consumer): its Account
// records the notice once per metric, level and period, in main's words, and refuses another
// Tenant's crossing.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type * as Inbound from "@githost/lib/inbound";
import * as NoticeClient from "../../src/notice/notice-client.ts";
import * as NoticeOps from "../../src/notice/notice-ops.ts";
import { usageNoticeOne } from "../../src/notice/notice-queue.ts";
import { ACCOUNT_ROUTES } from "../../src/routes.ts";
import { signService } from "../../src/sign.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import * as Money from "./money.ts";
import { spentBy } from "./rows-spent.ts";
import { makeWorld, principalSeal, sentTo, stubOf } from "./replay.ts";

async function titles(): Promise<string[]> {
  const res = await stubOf("person").fetch("https://auth/notices", {
    headers: {
      Authorization: "Bearer " + (await principalSeal("person", "session")),
    },
  });
  const body: unknown = await res.json();
  const list: unknown =
    typeof body === "object" && body !== null
      ? Reflect.get(body, "notices")
      : undefined;
  return Array.isArray(list)
    ? list.map((n: unknown) =>
        String(
          typeof n === "object" && n !== null ? Reflect.get(n, "title") : "",
        ),
      )
    : [];
}

const DAY = 24 * 3600_000;
const MID = Date.UTC(2026, 11, 15);

/** Deliver what's queued: each notice's page, as the account's alarm does. */
async function delivered(): Promise<void> {
  await Money.inAccount(ACCOUNTS.person, async (context) => {
    const held = context.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM actor_queue WHERE type = 'notice/page' ORDER BY messageId",
      )
      .toArray();
    context.sql.exec("DELETE FROM actor_queue WHERE type = 'notice/page'");
    for (const { payload } of held) {
      const { key, after } = JSON.parse(payload) as {
        readonly key: string;
        readonly after: number;
      };
      await NoticeOps.deliverPage(context, key, after);
    }
  });
}

/** What the person's Inbox was told of its limits, in order: the line's id, its words, and whether it settles. */
async function lines(): Promise<(readonly [string, string, boolean])[]> {
  await delivered();
  return (await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person)))
    .filter((s) => s.path === "/deliver")
    .map(
      (s) =>
        s.body as {
          readonly subject: { readonly id?: string; readonly title: string };
          readonly settled?: boolean;
        },
    )
    .flatMap((b) =>
      b.subject.id?.startsWith("limit:") === true
        ? [[b.subject.id, b.subject.title, b.settled === true] as const]
        : [],
    );
}

const line = (metric: string): string =>
  "limit:" + String(ACCOUNTS.person) + ":" + metric;

const machine = (
  more: Partial<Inbound.UsageNoticeMessage>,
): Inbound.UsageNoticeMessage => ({
  kind: "usage-notice",
  tenantId: ACCOUNTS.person,
  metric: "machine",
  period: "2026-12",
  level: 100,
  used: 50_000_000,
  included: 50_000_000,
  plan: "",
  at: MID,
  ...more,
});

/** The messages that wait for a month's end, and when each is due. */
const overs = () =>
  Money.inAccount(ACCOUNTS.person, (context) =>
    context.sql
      .exec<{ payload: string; scheduled: number }>(
        "SELECT payload, scheduled FROM actor_queue WHERE type = 'notice/over'",
      )
      .toArray(),
  );

const monthOver = (metric: "machine" | "ci", period: string) =>
  Money.inAccount(ACCOUNTS.person, (context) => {
    NoticeOps.monthOver(context, metric, period, Date.now());
  });

describe("a limit's line in the Inbox (githost#868)", () => {
  beforeEach(async () => {
    await makeWorld(AGENTS_FIXTURES.create);
  });

  it("settles, on the same line, once the limit is raised, and is unread again at the new one", async () => {
    await usageNoticeOne(env, machine({}));
    expect(await lines()).toEqual([
      [line("machine"), expect.stringContaining("is used up ($50.00)"), false],
    ]);
    await usageNoticeOne(
      env,
      machine({ level: 0, included: 100_000_000, at: MID + 1 }),
    );
    expect((await lines()).slice(1)).toEqual([
      [
        line("machine"),
        "mona: machine time is at $50.00 of the $100.00 limit for December now (50%).",
        true,
      ],
    ]);
    await usageNoticeOne(
      env,
      machine({
        level: 80,
        used: 80_000_000,
        included: 100_000_000,
        at: MID + 2,
      }),
    );
    expect((await lines()).slice(2)).toEqual([
      [line("machine"), expect.stringContaining("(80%)"), false],
    ]);
  });

  it("says it where there's no limit now, and for storage and CI minutes", async () => {
    await usageNoticeOne(
      env,
      machine({ level: 0, included: null, at: MID + 1 }),
    );
    const storage = machine({
      metric: "storage",
      level: 0,
      used: 700_000_000,
      included: 1_000_000_000,
      plan: "Free",
    });
    await usageNoticeOne(env, storage);
    const ci = machine({
      metric: "ci",
      level: 0,
      used: 1700,
      included: 5000,
      plan: "Pro",
    });
    await usageNoticeOne(env, ci);
    expect(await lines()).toEqual([
      [line("machine"), "mona: machine time has no monthly limit now.", true],
      [
        line("storage"),
        "mona: storage is 700 MB of 1 GB now (70%) on the Free plan.",
        true,
      ],
      [
        line("ci"),
        "mona: CI minutes are 1,700 of 5,000 now (34%) for December on the Pro plan.",
        true,
      ],
    ]);
  });

  it("keeps what's newest, whatever order they come in", async () => {
    await usageNoticeOne(
      env,
      machine({ level: 0, included: 90_000_000, at: MID + 5 }),
    );
    // Older, come late; and again what's settled already.
    await usageNoticeOne(env, machine({ at: MID }));
    await usageNoticeOne(
      env,
      machine({ level: 0, included: 95_000_000, at: MID + 6 }),
    );
    expect(await lines()).toHaveLength(1);
  });

  it("warns where a warning and what settles it are of the same moment, in either order", async () => {
    const settles = machine({ level: 0, included: 90_000_000 });
    await usageNoticeOne(env, settles);
    await usageNoticeOne(env, machine({}));
    await usageNoticeOne(env, settles);
    const said = await lines();
    expect(said.at(-1)).toMatchObject([line("machine"), {}, false]);
  });

  it("doesn't deliver a warning that was settled before its delivery went", async () => {
    await usageNoticeOne(env, machine({}));
    await usageNoticeOne(
      env,
      machine({ level: 0, included: 100_000_000, at: MID + 1 }),
    );
    expect((await lines()).map(([, , settled]) => settled)).toEqual([true]);
  });

  it("settles a month's machine time and CI minutes when the month ends, and storage never by that", async () => {
    await usageNoticeOne(env, machine({}));
    await usageNoticeOne(
      env,
      machine({ metric: "ci", used: 2000, included: 2000, plan: "Free" }),
    );
    await usageNoticeOne(env, machine({ metric: "storage", plan: "Free" }));
    const waiting = await overs();
    expect(
      waiting
        .map((w) => JSON.parse(w.payload) as { readonly metric: string })
        .map((w) => w.metric)
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["ci", "machine"]);
    expect(waiting.map((w) => w.scheduled)).toEqual([
      Date.UTC(2027, 0, 1),
      Date.UTC(2027, 0, 1),
    ]);
    await monthOver("machine", "2026-12");
    await monthOver("ci", "2026-12");
    await monthOver("ci", "2026-12");
    expect((await lines()).filter(([, , settled]) => settled)).toEqual([
      [
        line("machine"),
        "mona: December's machine time is over, and January's counts from zero.",
        true,
      ],
      [
        line("ci"),
        "mona: December's CI minutes are over, and January's count from zero.",
        true,
      ],
    ]);
  });

  it("leaves January's line alone when December's end comes late, and takes one of January's after it", async () => {
    const january = machine({
      period: "2027-01",
      level: 80,
      used: 41_000_000,
      at: Date.UTC(2027, 0, 1),
    });
    await usageNoticeOne(env, machine({}));
    await usageNoticeOne(env, january);
    await monthOver("machine", "2026-12");
    expect((await lines()).filter(([, , settled]) => settled)).toEqual([]);
    await usageNoticeOne(
      env,
      machine({ ...january, level: 100, at: january.at + DAY }),
    );
    expect((await lines()).at(-1)).toEqual([
      line("machine"),
      expect.stringContaining("January's machine time is used up"),
      false,
    ]);
  });
});

describe("usage notices", () => {
  it("records a payer's CI crossing once, in main's words", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const message: Inbound.UsageNoticeMessage = {
      kind: "usage-notice",
      tenantId: ACCOUNTS.person,
      metric: "ci",
      period: "2026-12",
      level: 80,
      used: 1700,
      included: 2000,
      plan: "free",
      at: Date.UTC(2026, 11, 15),
    };
    const before = await titles();
    await usageNoticeOne(env, message);
    await usageNoticeOne(env, message);
    const after = await titles();
    expect(after.length).toBe(before.length + 1);
    expect(after[0]).toMatch(
      /: CI minutes 1,700 of 2,000 \(85%\) for December on the free plan\. Agents and codespaces on githost's machines use them too\.$/,
    );
  });

  it("records each crossing of the plan's storage, in bytes for people", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const message: Inbound.UsageNoticeMessage = {
      kind: "usage-notice",
      tenantId: ACCOUNTS.person,
      metric: "storage",
      period: "2026-12",
      level: 80,
      used: 820_000_000,
      included: 1_000_000_000,
      plan: "Free",
      at: Date.UTC(2026, 11, 15),
    };
    const before = await titles();
    await usageNoticeOne(env, message);
    await usageNoticeOne(env, message);
    // Under, and over again the same month.
    await usageNoticeOne(env, { ...message, at: message.at + 60_000 });
    const after = await titles();
    expect(after.length).toBe(before.length + 2);
    expect(after[0]).toMatch(
      /: storage 820 MB of 1 GB \(82%\) on the Free plan\.$/,
    );
  });

  it("names a workflow that used the most by its file and repository, and by its file once that's gone (#919)", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const workflow = ".github/workflows/push.yml";
    await usageNoticeOne(
      env,
      machine({
        level: 80,
        used: 41_000_000,
        agents: [
          { workflow, repo: "harbor", micros: 11_000_000 },
          { workflow, repo: null, micros: 2_000_000 },
        ],
      }),
    );
    expect((await titles())[0]).toMatch(
      /Using the most: push\.yml in mona\/harbor \(\$11\.00\) and push\.yml \(\$2\.00\)\.$/,
    );
  });

  it("says at a $0 limit that a run was refused, and what shares the limit (#919)", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await usageNoticeOne(env, machine({ level: 100, used: 0, included: 0 }));
    expect((await titles())[0]).toMatch(
      /: a workflow run wasn't started, because the monthly limit on machine time is \$0\.00\. Agents, codespaces and workflows share it,/,
    );
  });

  it("says a month's machine time once a level for each limit, naming who used the most", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const message: Inbound.UsageNoticeMessage = {
      kind: "usage-notice",
      tenantId: ACCOUNTS.person,
      metric: "machine",
      period: "2026-12",
      level: 80,
      used: 41_204_999,
      included: 50_000_000,
      // One this account doesn't know is left out, never shown as a number, and so is one that used less than a cent.
      agents: [
        { id: ACCOUNTS.agent, micros: 20_104_000 },
        { id: 999_999, micros: 2_000_000 },
        { codespace: "almanac", micros: 9_999 },
      ],
      plan: "",
      at: Date.UTC(2026, 11, 15),
    };
    const before = await titles();
    await usageNoticeOne(env, message);
    await usageNoticeOne(env, message);
    const at80 = await titles();
    expect(at80.length).toBe(before.length + 1);
    expect(at80[0]).toMatch(
      /: \$41\.20 of the \$50\.00 limit on machine time for December \(82%\), which agents, codespaces and workflows share\. Using the most: mona\/scout \(\$20\.10\)\.$/,
    );
    await usageNoticeOne(env, {
      ...message,
      level: 100,
      used: 50_000_000,
      at: message.at + 60_000,
    });
    const at100 = await titles();
    expect(at100.length).toBe(before.length + 2);
    expect(at100[0]).toMatch(
      /: December's machine time is used up \(\$50\.00\)\. .*No workflow job starts there until then either; one that's running finishes. Agents and jobs can go on now on a computer of your own\.$/,
    );
    // Raised: they hear as they come near the new one.
    await usageNoticeOne(env, {
      ...message,
      used: 50_000_000,
      included: 60_000_000,
      at: message.at + 120_000,
    });
    const raised = await titles();
    expect(raised.length).toBe(before.length + 3);
    expect(raised[0]).toMatch(/\$50\.00 of the \$60\.00 limit/);
  });

  it("reads no more rows once the account has all the notices it keeps, and keeps the newest (#737)", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    await Money.inAccount(ACCOUNTS.person, async (context) => {
      const { sql } = context;
      const tell = (n: number) =>
        spentBy(context, (counted) => {
          NoticeOps.usage(
            counted,
            machine({ at: MID + n, level: n % 2 === 0 ? 100 : 80 }),
            MID + n,
          );
        });
      const kept = () =>
        sql
          .exec<{ at: number }>("SELECT at FROM Notice ORDER BY at")
          .toArray()
          .map((r) => r.at - MID);
      sql.exec("DELETE FROM Notice");
      for (let n = 1; n <= 100; n++) await tell(n);
      expect(kept()).toHaveLength(100);
      const { read, written } =
        ACCOUNT_ROUTES.find((r) => r.path === "/notices/usage")?.rows ?? {};
      for (const n of [101, 102, 103]) {
        const spent = await tell(n);
        expect(spent.read).toBeLessThanOrEqual(Number(read));
        expect(spent.written).toBeLessThanOrEqual(Number(written));
      }
      expect(kept()).toEqual(Array.from({ length: 100 }, (_, i) => i + 4));
    });
  });

  it("refuses another Tenant's crossing at this account", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const token = await signService({
      keys: env.SERVICE_KEYS,
      purpose: "usage-notice",
      aud: ["auth"],
      acting: { for: ACCOUNTS.person },
      rid: crypto.randomUUID(),
    });
    const refused = NoticeClient.usageNotice(
      { AccountDomain: env.AccountDomain, token },
      { accountId: ACCOUNTS.admin },
      {
        kind: "usage-notice",
        tenantId: ACCOUNTS.person,
        metric: "ci",
        period: "2026-12",
        level: 100,
        used: 2000,
        included: 2000,
        plan: "free",
        at: Date.UTC(2026, 11, 15),
      },
    );
    await expect(refused).rejects.toMatchObject({ status: 422 });
  });
});
