// What whoever runs the instance is told of what's stuck (src/stuck/stuck-ops.ts): every administrator once
// when something is, again only for something worse, and once when it's over; never where, and nothing at all
// for tidying up.
import { applyD1Migrations, env } from "cloudflare:test";
import { reads } from "@githost/directory/d1";
import { tellStuck as say } from "@githost/directory/stuck";
import type { IfStuck } from "@githost/lib/queue";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { STUCK_TOLD_PAGE } from "../../src/routes.ts";
import { stuckNow, tellStuck, worst } from "../../src/stuck/stuck-ops.ts";
import { sentTo } from "./replay.ts";

const T0 = Date.UTC(2027, 0, 1);
const HOUR = 3_600_000;
/** More than one run tells. */
const ADMINS = STUCK_TOLD_PAGE + 2;
/** The first of a test's own administrators: Inboxes keep what they were sent across tests. */
let first = 29_000;

const run = (now: number): Promise<number> =>
  tellStuck(
    {
      signin: reads(env.signin),
      directory: reads(env.directory),
      InboxDomain: env.InboxDomain,
      SERVICE_KEYS: env.SERVICE_KEYS,
    },
    now,
  );

/** Account 7 has these stuck, and nothing else. */
const stands = (now: number, ...means: readonly IfStuck[]): Promise<void> =>
  say(
    env.directory,
    { object: "seven", kind: "account", number: 7 },
    means.map((one, i) => ({
      type: "aspect/step-" + String(i),
      means: one,
      since: now - HOUR,
      until: now + 2 * HOUR,
    })),
    now,
  );

/** The titles administrator `i` was sent, in order. */
async function heard(i: number): Promise<string[]> {
  return (await sentTo(env.InboxDomain, "i" + String(first + i))).map((s) => {
    const { subject } = s.body as { subject: { title: string } };
    return subject.title;
  });
}

const LEAK =
  "Access that somebody ended, such as a leaked token's, may still work. githost keeps trying.";
const UNTOLD =
  "Somebody may not have been told something meant for them. githost keeps trying.";
const OVER = "What was stuck in githost isn't any more.";

describe("what's stuck, told to administrators", () => {
  beforeEach(async () => {
    first += 100;
    await applyD1Migrations(env.signin, inject("signinMigrations"));
    await applyD1Migrations(env.directory, inject("directoryMigrations"));
    await env.signin.prepare("DELETE FROM settings").run();
    await env.directory.prepare("DELETE FROM accounts").run();
    await env.directory.prepare("DELETE FROM stuck_steps").run();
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
  });

  it("says nothing while nothing is, or only tidying up is", async () => {
    expect(await run(T0)).toBe(0);
    await stands(T0, "tidying");
    expect(await run(T0)).toBe(0);
    expect(await worst(reads(env.directory), T0)).toBeNull();
    expect(await heard(0)).toEqual([]);
  });

  it("tells each of them once, a page a run, then of something worse, then that it's over", async () => {
    await stands(T0, "untold");
    expect(await run(T0)).toBe(STUCK_TOLD_PAGE);
    expect(await run(T0 + 1)).toBe(ADMINS - STUCK_TOLD_PAGE);
    expect(await run(T0 + 2)).toBe(0);
    expect(await heard(0)).toEqual([UNTOLD]);
    expect(await heard(ADMINS - 1)).toEqual([UNTOLD]);

    await stands(T0 + 3, "untold", "access");
    await run(T0 + 3);
    await run(T0 + 4);
    expect(await worst(reads(env.directory), T0 + 4)).toBe("access");
    // What's left is less, and nothing new.
    await stands(T0 + 5, "untold");
    expect(await run(T0 + 5)).toBe(0);
    expect(await run(T0 + 6)).toBe(0);
    expect(await heard(0)).toEqual([UNTOLD, LEAK]);
    // The worse comes back while the lesser is still stuck.
    await stands(T0 + 7, "untold", "access");
    await run(T0 + 7);
    await run(T0 + 8);
    expect(await heard(0)).toEqual([UNTOLD, LEAK, LEAK]);

    // Its object is gone, and what it said stops counting by itself.
    const over = T0 + 8 + 3 * HOUR;
    await run(over);
    await run(over + 1);
    expect(await run(over + 2)).toBe(0);
    expect(await heard(0)).toEqual([UNTOLD, LEAK, LEAK, OVER]);
    expect(await heard(ADMINS - 1)).toEqual([UNTOLD, LEAK, LEAK, OVER]);
  });

  it("says whose each step is, but never that somebody has a codespace", async () => {
    const step = (type: string) => ({
      type,
      means: "access",
      since: T0,
      until: T0 + HOUR,
    });
    await say(
      env.directory,
      { object: "seven", kind: "account", number: 7 },
      [step("codespace/look"), step("relay/ask"), step("stop/step")],
      T0,
    );
    await say(
      env.directory,
      { object: "eight", kind: "account", number: 8 },
      [step("queue/codespace-look")],
      T0,
    );
    await say(
      env.directory,
      { object: "nine", kind: "computers", number: 9 },
      [step("boot/ask")],
      T0,
    );
    const { steps } = await stuckNow(reads(env.directory), T0);
    expect(Object.fromEntries(steps.map((s) => [s.step, s.number]))).toEqual({
      "boot/ask": null,
      "codespace/look": null,
      "queue/codespace-look": null,
      "relay/ask": null,
      "stop/step": 7,
    });
  });
});
