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
  RUNNER_LIST_KEY,
  RUNNER_LIST_TELLS,
  RUNNER_LIST_URL,
  TOLD_PAGE,
  followReleases,
  keptRunnerList,
  newestRunner,
  readStanding,
  setReading,
} from "../../src/release/release-ops.ts";
import type { Release } from "../../src/release/release.ts";
import {
  NUMBER_FLOOR,
  offered,
  PURPOSE,
  TARGETS,
} from "../../src/release/runner-list.ts";
import {
  claimQuery,
  keepRunnerListQuery,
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
/** The number of a list githost takes, wherever the lowest one is. */
const NEXT = NUMBER_FLOOR + 1;
/** The first of a test's own administrators: Inboxes keep what they were sent across tests. */
let first = 19_000;
/** What GitHub answers, and every request it was sent. */
let answer: () => Response;
let asked: Request[] = [];
/** What it answers for githost-runner's formula, and how often that was asked for: apart, as it's read hourly. */
let formula: () => Response;
let formulaAsked = 0;
/** What it answers for the signed list of githost-runner's versions, and how often that was asked for. */
let list: () => Response;
let listAsked = 0;
/** The key it's checked with. */
let listKey: string;
/** Whether administrators hear of a fault in it. */
let listTells = true;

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
    listKey,
    listTells,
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

const base64 = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** A key of the test's own, and lists signed with it, each of one version. */
async function signer(): Promise<{
  readonly key: string;
  readonly signed: (number: number, version: string) => Promise<string>;
}> {
  const pair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  if (!("privateKey" in pair)) throw new Error("no pair");
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  if (!(raw instanceof ArrayBuffer)) throw new Error("no bytes");
  const signed = async (number: number, version: string): Promise<string> => {
    const files = Object.fromEntries(
      TARGETS.map((t) => [`githost-runner-${version}-${t}`, "0".repeat(64)]),
    );
    const body = `${PURPOSE}\n${JSON.stringify({
      number,
      versions: [
        {
          version,
          commit: "c".repeat(40),
          formula: "f".repeat(64),
          files,
          taken_back: false,
        },
      ],
    })}`;
    const by = await crypto.subtle.sign(
      "Ed25519",
      pair.privateKey,
      new TextEncoder().encode(body),
    );
    return base64(by) + "\n" + body;
  };
  return { key: base64(raw), signed };
}

/** The lines an administrator was sent. */
const titles = async (i: number): Promise<readonly string[]> =>
  (await heard(i)).map((body) => {
    const subject: unknown = Reflect.get(Object(body), "subject");
    return String(Reflect.get(Object(subject), "title"));
  });

describe("hearing of a newer githost", () => {
  beforeEach(async () => {
    first += 100;
    asked = [];
    formulaAsked = 0;
    list = () => new Response("404: Not Found", { status: 404 });
    listAsked = 0;
    listKey = RUNNER_LIST_KEY;
    listTells = true;
    formula = () => new Response('  version "0.9.12"\n');
    publish(at("1.0.0"));
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url === FORMULA_URL) {
        formulaAsked++;
        return Promise.resolve(formula());
      }
      if (url === RUNNER_LIST_URL) {
        listAsked++;
        return Promise.resolve(list());
      }
      asked.push(new Request(url, init));
      return Promise.resolve(answer());
    });
    await applyD1Migrations(env.signin, inject("signinMigrations"));
    await applyD1Migrations(env.directory, inject("directoryMigrations"));
    await env.signin.prepare("DELETE FROM settings").run();
    await env.signin.prepare("DELETE FROM runner_list").run();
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
    vi.restoreAllMocks();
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

  // The key githost has, by its fingerprint. Whoever changes the key changes this too, and means to.
  it("checks the list with the key whoever makes releases signs it with, and tells administrators nothing of it yet", async () => {
    const bytes = Uint8Array.from(atob(RUNNER_LIST_KEY), (c) =>
      c.charCodeAt(0),
    );
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    expect(
      [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(""),
    ).toBe("c10caf80841f89cea42137278060a275f7ee433ecc61e15bb26f1f81031ad54b");
    expect(RUNNER_LIST_TELLS).toBe(false);
  });

  it("while administrators aren't told, keeps and logs a list it can't use, and tells them once they are", async () => {
    const { key, signed } = await signer();
    const wrong = (await signed(NEXT, "0.9.14")).replace("0.9.14", "0.9.15");
    const right = await signed(NEXT, "0.9.14");
    const warned = vi.spyOn(console, "warn").mockReturnValue();
    const said = vi.spyOn(console, "log").mockReturnValue();
    const lines = (spy: typeof warned | typeof said): readonly string[] =>
      spy.mock.calls
        .map((args) => String(args[0]))
        .filter((line) => line.includes("signed list"));
    let t = T0 + DAY + 120_000;
    const hour = async (): Promise<number> => {
      t += RUNNER_EVERY_MS;
      await run(t);
      let told = 0;
      for (let n = await run(t); n > 0; n = await run(t)) told += n;
      return told;
    };
    listKey = key;
    listTells = false;
    await run(T0);
    await run(T0 + DAY);
    // Every read has its line in the log, so a log without one says nobody is reading: here, there's no list yet.
    expect(await hour()).toBe(0);
    expect(lines(said)).toEqual([
      "releases: githost-runner's signed list: none yet",
    ]);
    list = () => new Response(wrong);
    // Longer than a fault that may pass by itself is given.
    for (let i = 0; i < 4; i++) expect(await hour()).toBe(0);
    expect(await titles(0)).toEqual([]);
    expect(lines(warned)).toEqual(
      Array(4).fill(
        "releases: githost-runner's signed list: its signature is wrong",
      ),
    );
    const kept = await keptRunnerList(reads(env.signin));
    expect(kept).toMatchObject({ held: undefined, versions: [] });
    expect(kept.fault?.refused).toBe("its signature is wrong");
    list = () => new Response(right);
    expect(await hour()).toBe(0);
    expect(lines(said)[1]).toBe(
      `releases: githost-runner's signed list: number ${String(NEXT)}`,
    );
    // Told from now on: not of the fault that's over, and once of one that was there already.
    list = () => new Response(wrong);
    expect(await hour()).toBe(0);
    listTells = true;
    expect(await hour()).toBe(ADMINS);
    expect(await hour()).toBe(0);
    const now = await titles(0);
    expect(now).toHaveLength(1);
    expect(now[0]).toContain("its signature is wrong");
  });

  // What a mended list rests on: the very same bytes again, after a fault.
  it("takes the same list back after a wrong one, and no version starts its day's wait again", async () => {
    const { key, signed } = await signer();
    const right = await signed(NEXT, "0.9.14");
    listKey = key;
    listTells = false;
    list = () => new Response(right);
    let t = T0 + DAY + 120_000;
    await run(T0);
    await run(T0 + DAY);
    await run(t);
    const before = await keptRunnerList(reads(env.signin));
    expect(before.seen).toMatchObject([{ version: "0.9.14", at: t }]);
    list = () => new Response(right.replace("0.9.14", "0.9.15"));
    for (let i = 0; i < 2; i++) await run((t += RUNNER_EVERY_MS));
    list = () => new Response(right);
    await run((t += RUNNER_EVERY_MS));
    const after = await keptRunnerList(reads(env.signin));
    expect(after).toEqual({ ...before, readAt: t });
  });

  it("has nothing to offer any computer from a list older than the one it was built with", async () => {
    const { key, signed } = await signer();
    const older = await signed(NUMBER_FLOOR - 1, "0.9.14");
    listKey = key;
    list = () => new Response(older);
    await run(T0);
    await run(T0 + DAY);
    await run(T0 + DAY + 120_000);
    expect(listAsked).toBe(1);
    const kept = await keptRunnerList(reads(env.signin));
    expect(kept).toMatchObject({ held: undefined, versions: [] });
    expect(offered("0.0.1", kept, T0 + DAY + 120_000)).toBeUndefined();
  });

  it("reads the signed list of githost-runner's versions with its formula, and an older one never takes its place", async () => {
    const { key, signed } = await signer();
    const kept = async () => await keptRunnerList(reads(env.signin));
    let t = T0 + DAY + 120_000;
    const hour = async () => {
      t += RUNNER_EVERY_MS;
      await run(t);
      // The cron's next runs: what there is to tell of that read, a page of administrators each.
      while ((await run(t)) > 0);
    };
    await run(T0);
    await run(T0 + DAY);
    listKey = key;
    await run(t);
    expect(listAsked).toBe(1);
    expect(await kept()).toMatchObject({ held: undefined, fault: undefined });
    const [older, newer] = [
      await signed(NEXT, "0.9.13"),
      await signed(NEXT + 1, "0.9.14"),
    ];
    list = () => new Response(older);
    await hour();
    expect(await kept()).toMatchObject({
      held: { number: NEXT },
      readAt: t,
      versions: [{ version: "0.9.13" }],
    });
    list = () => new Response(newer);
    await hour();
    const newest = await kept();
    expect(newest).toMatchObject({ held: { number: NEXT + 1 }, readAt: t });
    for (const answered of [
      () => new Response(older),
      () => new Response(newer.replace("0.9.14", "0.9.15")),
      () => new Response("no", { status: 503 }),
      () => new Response("gone", { status: 404 }),
    ]) {
      list = answered;
      await hour();
      const now = await kept();
      expect(now).toMatchObject({
        held: newest.held,
        readAt: newest.readAt,
        versions: [],
      });
      expect(now.fault?.refused).toBeTypeOf("string");
      // The formula beside it is read all the same.
      expect(await runner()).toBe("0.9.12");
    }
    // Every administrator hears of each once, the last of them as the first.
    const all = await titles(0);
    expect(all).toHaveLength(4);
    for (const [i, why] of [
      `its number, ${String(NEXT)}, is lower than ${String(NEXT + 1)}`,
      "its signature is wrong",
      "GitHub didn't give it",
      "it isn't there",
    ].entries())
      expect(all[i]).toContain(why);
    expect(await titles(ADMINS - 1)).toEqual(all);
    // Right again: once.
    list = () => new Response(newer);
    await hour();
    await hour();
    const since = (await titles(0)).slice(4);
    expect(since).toHaveLength(1);
    expect(since[0]).toContain("can use the list");
    // Two reads at once: the one that decided from an older list writes last, and changes nothing.
    await write(writer(reads(env.signin)), [
      keepRunnerListQuery({ number: NEXT, digest: "0".repeat(64) }, {}),
    ]);
    await write(writer(reads(env.signin)), [
      keepRunnerListQuery({ number: NEXT + 1, digest: "0".repeat(64) }, {}),
    ]);
    expect((await kept()).held).toEqual(newest.held);
    // The list can't be kept at all: the newest version is, and neither is read again before its hour.
    formula = () => new Response('  version "0.9.14"\n');
    await env.signin.exec("ALTER TABLE runner_list RENAME TO runner_list_away");
    const warned = vi.spyOn(console, "warn").mockReturnValue();
    const said = vi.spyOn(console, "log").mockReturnValue();
    await hour();
    // The log says so, and never that the list was read well.
    expect(said).not.toHaveBeenCalled();
    expect(warned).toHaveBeenCalledOnce();
    expect(String(warned.mock.calls[0]?.[0])).toContain(
      "signed list: it wasn't kept",
    );
    expect(await runner()).toBe("0.9.14");
    const [formulas, lists] = [formulaAsked, listAsked];
    await run(t + 60_000);
    expect([formulaAsked, listAsked]).toEqual([formulas, lists]);
    await env.signin.exec("ALTER TABLE runner_list_away RENAME TO runner_list");
    list = () => new Response(newer);
    await hour();
    expect(await kept()).toMatchObject({
      versions: [{ version: "0.9.14" }],
      seen: newest.seen,
      fault: undefined,
    });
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
