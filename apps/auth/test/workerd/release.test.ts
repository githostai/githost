// Hearing of a newer githost (src/release/release-ops.ts): run after run on a clock of the test's own, beside a list
// of releases the test publishes, and the fake Inboxes, which keep what they're sent.
import { applyD1Migrations, env } from "cloudflare:test";
import { query, reads } from "@githost/directory/d1";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vitest";
import {
  FORMULA_URL,
  LIST_URL,
  READ_EVERY_MS,
  RETRY_MS,
  RUNNER_EVERY_MS,
  TOLD_PAGE,
  followReleases,
  newestRunner,
  readStanding,
  setReading,
} from "../../src/release/release-ops.ts";
import type { Release } from "../../src/release/release.ts";
import {
  claimQuery,
  settingsQuery,
  write,
  writer,
} from "../../src/signin/signin-d1.ts";
import { sentTo } from "./replay.ts";

const T0 = Date.UTC(2027, 0, 1);
const DAY = READ_EVERY_MS;
/** More than one run tells. */
const ADMINS = TOLD_PAGE + 2;
const BUILD = {
  commit: "abc123def456",
  deployedAt: T0,
  release: undefined,
};
const at = (version: string, since?: string): Release => ({
  version,
  date: "2027-01-01",
  changes: `What ${version} changes.`,
  before: undefined,
  security: since === undefined ? undefined : { since },
});
const ONE = [at("1.0.0")];
/** The first of a test's own administrators: Inboxes keep what they were sent across tests. */
let first = 19_000;
/** What GitHub answers, and every request it was sent. */
let answer: () => Response;
let asked: Request[] = [];
/** What it answers for githost-runner's formula, and how often that was asked for: apart, as it's read hourly. */
let formula: () => Response;
let formulaAsked = 0;

const publish = (...releases: readonly Release[]): void => {
  answer = () => Response.json({ releases });
};

async function run(
  now: number,
  own: readonly Release[] = ONE,
): Promise<number> {
  return await followReleases(
    {
      signin: reads(env.signin),
      directory: reads(env.directory),
      InboxDomain: env.InboxDomain,
      SERVICE_KEYS: env.SERVICE_KEYS,
    },
    now,
    own,
  );
}

const runner = async () =>
  newestRunner(await query(reads(env.signin), settingsQuery()))?.version;

const standing = async () => await readStanding(reads(env.signin), BUILD);

async function heard(i: number): Promise<unknown[]> {
  return (await sentTo(env.InboxDomain, "i" + String(first + i))).map(
    (s) => s.body,
  );
}

describe("hearing of a newer githost", () => {
  beforeEach(async () => {
    first += 100;
    asked = [];
    formulaAsked = 0;
    formula = () => new Response('  version "0.9.12"\n');
    publish(at("1.0.0"));
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === FORMULA_URL) {
        formulaAsked++;
        return Promise.resolve(formula());
      }
      asked.push(new Request(url, init));
      return Promise.resolve(answer());
    });
    await applyD1Migrations(env.signin, inject("signinMigrations"));
    await applyD1Migrations(env.directory, inject("directoryMigrations"));
    await env.signin.prepare("DELETE FROM settings").run();
    await env.directory.prepare("DELETE FROM accounts").run();
    await env.directory.batch(
      Array.from({ length: ADMINS }, (_, i) => {
        const login = "admin-" + String(i).padStart(2, "0");
        return env.directory
          .prepare(
            "INSERT INTO accounts (id, login, login_lc, type, site_admin, created_at) VALUES (?, ?, ?, 'User', 1, ?)",
          )
          .bind(first + i, login, login, T0);
      }),
    );
    await write(writer(reads(env.signin)), claimQuery(first, T0));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("first asks a day after somebody could say no, then once a day, and says nothing of itself", async () => {
    await env.signin.prepare("DELETE FROM settings").run();
    await run(T0 - DAY);
    await run(T0);
    await write(writer(reads(env.signin)), claimQuery(first, T0));
    await run(T0);
    await run(T0 + DAY - 1);
    expect(asked).toHaveLength(0);
    await run(T0 + DAY);
    await run(T0 + DAY + 60_000);
    await run(T0 + 2 * DAY - 1);
    expect(asked).toHaveLength(1);
    await run(T0 + 2 * DAY);
    expect(asked).toHaveLength(2);
    expect(asked[0]?.url).toBe(LIST_URL);
    expect(asked[0]?.method).toBe("GET");
    expect([...(asked[0]?.headers ?? [])]).toEqual([
      ["accept", "application/json"],
      ["user-agent", "githost"],
    ]);
  });

  it("reads the newest githost-runner once an hour, from a day after somebody could say no", async () => {
    await run(T0);
    await run(T0 + DAY - 1);
    expect(formulaAsked).toBe(0);
    // The list's turn, then the formula's.
    await run(T0 + DAY);
    expect(formulaAsked).toBe(0);
    const t = T0 + DAY + 120_000;
    await run(t);
    await run(t + RUNNER_EVERY_MS - 1);
    expect(formulaAsked).toBe(1);
    expect(await runner()).toBe("0.9.12");
    formula = () => new Response('  version "0.9.13"\n');
    await run(t + RUNNER_EVERY_MS);
    expect(formulaAsked).toBe(2);
    expect(await runner()).toBe("0.9.13");
  });

  it("keeps the githost-runner it knew where the formula can't be read, and tries again in an hour", async () => {
    await run(T0);
    await run(T0 + DAY);
    let t = T0 + DAY + 120_000;
    await run(t);
    for (const broken of [
      () => new Response("no", { status: 503 }),
      () => new Response("<!DOCTYPE html>"),
    ]) {
      formula = broken;
      t += RUNNER_EVERY_MS;
      await run(t);
      expect(await runner()).toBe("0.9.12");
    }
    expect(formulaAsked).toBe(3);
  });

  it("neither reads nor names the newest githost-runner once it's told not to look", async () => {
    await run(T0);
    await run(T0 + DAY);
    await run(T0 + DAY + 120_000);
    await setReading(reads(env.signin), false, T0 + DAY + 180_000);
    expect(await runner()).toBeUndefined();
    await run(T0 + 2 * DAY);
    expect(formulaAsked).toBe(1);
  });

  it("keeps an ordinary release to the settings page", async () => {
    publish(at("1.1.0"), at("1.0.0"));
    await run(T0);
    await run(T0 + DAY);
    expect(await run(T0 + DAY + 60_000)).toBe(0);
    expect(await heard(0)).toEqual([]);
    expect(await standing()).toMatchObject({
      commit: BUILD.commit,
      deployedAt: T0,
      reading: true,
      heardAt: T0 + DAY,
      newer: [{ version: "1.1.0", securitySince: null, urgent: false }],
    });
  });

  it("tells every administrator once of a security fix they need, a page a run", async () => {
    publish(at("1.1.0", "1.0.0"), at("1.0.0"));
    await run(T0);
    const t = T0 + DAY;
    expect(await run(t)).toBe(0);
    expect(await run(t + 60_000)).toBe(TOLD_PAGE);
    expect(await run(t + 120_000)).toBe(ADMINS - TOLD_PAGE);
    expect(await run(t + 180_000)).toBe(0);
    await run(t + DAY);
    expect(await run(t + DAY + 60_000)).toBe(0);
    for (let i = 0; i < ADMINS; i++) {
      const lines = await heard(i);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        event: "release:1.1.0",
        subject: {
          type: "AccountNotice",
          id: "release",
          title:
            "githost 1.1.0 fixes a security fault in the version you run. Update as soon as you can.",
          url: "/settings/instance/version",
        },
        at: t + 60_000,
      });
    }
    // Updated, there's nothing left to say.
    expect(await run(t + DAY + 120_000, [at("1.1.0"), at("1.0.0")])).toBe(0);
  });

  it("tells nobody of a fix for a fault their version never had", async () => {
    publish(at("1.2.0", "1.1.0"), at("1.1.0"), at("1.0.0"));
    await run(T0);
    await run(T0 + DAY);
    expect(await run(T0 + DAY + 60_000)).toBe(0);
    expect(await heard(0)).toEqual([]);
  });

  it("tries a failed read again in an hour, and keeps what it knew", async () => {
    publish(at("1.1.0"), at("1.0.0"));
    await run(T0);
    await run(T0 + DAY);
    for (const bad of [
      () => new Response("", { status: 429 }),
      () => new Response("<html>"),
      () => Response.json({ message: "no" }),
      () => new Response(" ".repeat(300 * 1024)),
    ]) {
      answer = bad;
      asked = [];
      await env.signin
        .prepare(
          "UPDATE settings SET value = json_set(value, '$.next', ?) WHERE key = 'releasesKnown'",
        )
        .bind(T0 + 2 * DAY)
        .run();
      await run(T0 + 2 * DAY);
      await run(T0 + 2 * DAY + 60_000);
      expect(asked).toHaveLength(1);
      expect(await standing()).toMatchObject({
        heardAt: T0 + DAY,
        newer: [{ version: "1.1.0" }],
      });
      await run(T0 + 2 * DAY + RETRY_MS);
      expect(asked).toHaveLength(2);
    }
  });

  it("asks nothing while it's off, and at once when it's turned back on", async () => {
    await run(T0);
    await setReading(reads(env.signin), false, T0);
    await run(T0 + 5 * DAY);
    expect(asked).toHaveLength(0);
    expect(await standing()).toMatchObject({ reading: false, heardAt: null });
    await setReading(reads(env.signin), true, T0 + 5 * DAY);
    await run(T0 + 5 * DAY);
    expect(asked).toHaveLength(1);
    expect(await standing()).toMatchObject({
      reading: true,
      heardAt: T0 + 5 * DAY,
    });
  });

  it("stays off when it's turned off before the first run", async () => {
    await setReading(reads(env.signin), false, T0);
    await run(T0);
    await run(T0 + 3 * DAY);
    expect(asked).toHaveLength(0);
  });
});
