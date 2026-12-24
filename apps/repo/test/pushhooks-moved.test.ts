// The mods a repository had in one file, .githost/register.ts, once each has a file of its own (githost#573):
// what migration 21 carries over, and which pushes leave it running, refuse and end it. Goes with OLD_FILE.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { DurableObjectState, SqlStorage } from "@cloudflare/workers-types";
import type { HooksService } from "@githost/hooks/client";
import type { EngineGithost, Mod, RegisteredHook } from "@githost/hooks/types";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";
import * as PushHooksJudge from "../src/pushhooks/pushhooks-judge.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";

const BLOB = "b".repeat(40);
const REST: RegisteredHook = {
  name: "greet",
  event: "issues.opened",
  ref: null,
  paths: null,
  content: false,
  partial: false,
  work: false,
  from: null,
  catches: false,
};
/** As it was stored then: each hook said which module it was in. */
const OLD_HOOK = { module: "register.ts", ...REST };
const CARRIED: Mod = {
  file: "register.ts",
  bundle: BLOB,
  hooks: [{ ...REST, name: "register/greet" }],
  permissions: { issues: "write" },
};
const EVENT = { seq: 7, event: "issues", action: "opened", act: 3 };

/** `seed` a repository as it was before migration 21, then bring it to now. */
async function moved(
  name: string,
  seed: (sql: SqlStorage) => void,
  then: (sql: SqlStorage) => void | Promise<void>,
): Promise<void> {
  await runInDurableObject(
    env.RepoDomain.getByName(name),
    async (_instance, state: DurableObjectState) => {
      applyAspectMigrations(
        state.storage,
        MIGRATIONS.filter((m) => m.aspect !== "pushhooks" || m.version < 21),
      );
      seed(state.storage.sql);
      applyAspectMigrations(state.storage, MIGRATIONS);
      await then(state.storage.sql);
      state.storage.sql.exec("DELETE FROM actor_queue");
      await state.storage.deleteAlarm();
    },
  );
}

const registered = (
  sql: SqlStorage,
  bundle: string | null,
  landing: string | null = bundle === null ? null : "{}",
): void => {
  sql.exec(
    "INSERT INTO push_hook_registration (id, tree, bundle, hooks, permissions, act, landing, at, code) VALUES (1, ?, ?, ?, ?, 3, ?, 5, ?)",
    "a".repeat(40),
    bundle,
    JSON.stringify(bundle === null ? [] : [OLD_HOOK]),
    bundle === null ? null : JSON.stringify(CARRIED.permissions),
    landing,
    bundle === null ? null : "export function register(on) {}",
  );
};

const enqueue = (sql: SqlStorage, type: string, payload: unknown): void => {
  sql.exec(
    "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES (?, ?, 0, 1, 0)",
    type,
    JSON.stringify(payload),
  );
};

describe("a repository's one register.ts, carried over", () => {
  it("goes on as the mod register.ts, with its schedule, its runs' names, its secrets and what was queued", async () => {
    await moved(
      "moved-one",
      (sql) => {
        registered(sql, BLOB);
        sql.exec(
          "INSERT INTO push_hook_schedules (hook, every, at, due) VALUES ('clerk', 'day', '07:00', 99)",
        );
        sql.exec(
          "INSERT INTO push_hook_secrets (name, origins, updated_at) VALUES ('TOKEN', '[\"https://a.example\"]', 1)",
        );
        const event = { type: "pushhooks/event", ...EVENT, attempt: 1 };
        enqueue(sql, "pushhooks/event", event);
        enqueue(sql, "pushhooks/schedule", {
          type: "pushhooks/schedule",
          bundle: BLOB,
          due: [
            { hook: "clerk", at: 1 },
            { hook: "again", at: 2 },
          ],
        });
        enqueue(sql, "pushhooks/landed", {
          type: "pushhooks/landed",
          bundle: BLOB,
          attempt: 1,
        });
        enqueue(sql, "queue/group", {
          steps: [
            { message: { type: "pulls/lines", number: 1 }, priority: 1 },
            { message: event, priority: 2 },
            {
              message: { type: "pushhooks/start", run: 4, hook: "greet" },
              priority: 2,
            },
          ],
        });
      },
      (sql) => {
        expect(PushHooksSql.selectMods(sql)).toEqual([CARRIED]);
        expect(PushHooksSql.selectCode(sql, "register.ts")).toBe(
          "export function register(on) {}",
        );
        expect(PushHooksSql.selectSchedules(sql)).toMatchObject([
          { hook: "register/clerk", due: 99 },
        ]);
        expect(
          sql.exec("SELECT name, mods FROM push_hook_secrets").toArray(),
        ).toEqual([{ name: "TOKEN", mods: '["register.ts"]' }]);
        const waits = Object.fromEntries(
          sql
            .exec<{ type: string; payload: string }>(
              "SELECT type, payload FROM actor_queue",
            )
            .toArray()
            .map((r) => [r.type, JSON.parse(r.payload) as unknown]),
        );
        const event = {
          type: "pushhooks/event",
          ...EVENT,
          attempt: 1,
          file: "register.ts",
        };
        expect(waits).toMatchObject({
          "pushhooks/event": event,
          "pushhooks/schedule": {
            file: "register.ts",
            bundle: BLOB,
            due: [
              { hook: "register/clerk", at: 1 },
              { hook: "register/again", at: 2 },
            ],
          },
          "pushhooks/landed": {
            type: "pushhooks/landed",
            mods: [{ file: "register.ts", bundle: BLOB }],
            attempt: 1,
          },
          "queue/group": {
            steps: [
              { message: { type: "pulls/lines", number: 1 }, priority: 1 },
              { message: event, priority: 2 },
              {
                message: {
                  type: "pushhooks/start",
                  run: 4,
                  hook: "register/greet",
                },
                priority: 2,
              },
            ],
          },
        });
      },
    );
  });

  it("goes on where nothing says how it landed", async () => {
    await moved(
      "moved-unlanded",
      (sql) => {
        registered(sql, BLOB, null);
      },
      (sql) => {
        expect(PushHooksSql.selectMods(sql)).toEqual([CARRIED]);
        expect(PushHooksSql.selectLanding(sql, "register.ts")).toMatchObject({
          ref: "",
          new: "",
          pull: null,
        });
      },
    );
  });

  it("is no mod where .githost/ had no register.ts", async () => {
    await moved(
      "moved-none",
      (sql) => {
        registered(sql, null);
      },
      (sql) => {
        expect(PushHooksSql.selectMods(sql)).toEqual([]);
      },
    );
  });

  it("runs until its file is moved or deleted, and a push that changes it there is refused", async () => {
    const asked: unknown[] = [];
    const hooks: HooksService = {
      fetch: (_url, init) => {
        asked.push(JSON.parse(init.body));
        return Promise.resolve(
          Response.json([{ ran: true, ms: 1, result: { hooks: [REST] } }]),
        );
      },
    };
    const current = [CARRIED];
    const push = (over: Partial<EngineGithost>) =>
      PushHooksJudge.register(
        { hooks, key: "k", now: 0 },
        {
          ref: "refs/heads/main",
          tree: "c".repeat(40),
          outside: true,
          mods: [],
          ...over,
        },
        current,
        { count: 0, limit: 100, resets: 1 },
      );
    // A push of .githost/config alone leaves it as it was, beside a mod that's new.
    const kept = { ...CARRIED, code: null };
    expect(
      await push({ register: { oid: BLOB, changed: false } }),
    ).toMatchObject({
      write: { mods: [kept] },
      loaded: 0,
    });
    expect(
      await push({
        register: { oid: BLOB, changed: false },
        mods: [{ name: "triage.ts", oid: "d".repeat(40), source: "x" }],
      }),
    ).toMatchObject({
      write: {
        mods: [kept, { file: "triage.ts", hooks: [{ name: "triage/greet" }] }],
      },
      loaded: 1,
    });
    expect(asked).toHaveLength(1);
    // As the merge queue and a new default branch ask, of a branch as if it had just been made.
    expect(
      await push({ register: { oid: BLOB, changed: true } }),
    ).toMatchObject({ write: { mods: [kept] }, loaded: 0 });
    expect(
      await push({ register: { oid: "e".repeat(40), changed: true } }),
    ).toContain("git mv .githost/register.ts .githost/mods/register.ts");
    // Copied, not moved: the old one would run on once the new one is deleted.
    for (const name of ["register.ts", "greet.ts"])
      expect(
        await push({
          register: { oid: BLOB, changed: false },
          mods: [{ name, oid: BLOB, source: "x" }],
        }),
      ).toContain(
        `still here beside .githost/mods/${name}: delete the old one`,
      );
    // A folder that lists a name twice: nothing of it is taken, though one of the two is a mod already here.
    const twice = ".githost/mods lists greet.ts twice";
    expect(
      await push({
        error: twice,
        mods: [
          { name: "register.ts", oid: BLOB, source: "x" },
          { name: "register.ts", oid: "d".repeat(40), source: "y" },
        ],
      }),
    ).toBe(twice);
    // Deleted, it ends; moved as it was, it's the same mod.
    expect(await push({})).toMatchObject({ write: { mods: [] } });
    expect(
      await push({ mods: [{ name: "register.ts", oid: BLOB, source: "x" }] }),
    ).toMatchObject({ write: { mods: [kept] }, loaded: 0 });
    expect(asked).toHaveLength(1);
  });
});

describe("how many mods", () => {
  it("lets a repository have 30, of which 8 judge pushes, however many land at once", async () => {
    const JUDGES: RegisteredHook = { ...REST, event: "pre-receive" };
    const land = (
      had: number,
      judging: number,
      fresh: number,
      hook = REST,
    ): Promise<unknown> => {
      const current: Mod[] = Array.from({ length: had }, (_, i) => ({
        file: `m${String(i)}.ts`,
        bundle: BLOB,
        hooks: [
          {
            ...(i < judging ? JUDGES : REST),
            name: `m${String(i)}/greet`,
          },
        ],
        permissions: null,
      }));
      return PushHooksJudge.register(
        {
          key: "k",
          now: 0,
          hooks: {
            fetch: () =>
              Promise.resolve(
                Response.json(
                  Array.from({ length: fresh }, () => ({
                    ran: true,
                    ms: 1,
                    result: { hooks: [hook] },
                  })),
                ),
              ),
          },
        },
        {
          ref: "refs/heads/main",
          tree: "c".repeat(40),
          outside: true,
          mods: [
            ...current.map((m) => ({ name: m.file, oid: BLOB })),
            ...Array.from({ length: fresh }, (_, i) => ({
              name: `new${String(i)}.ts`,
              oid: "d".repeat(40),
              source: "x",
            })),
          ],
        },
        current,
        { count: 0, limit: 100, resets: 1 },
      );
    };
    expect(await land(22, 8, 8)).toMatchObject({ loaded: 8 });
    expect(await land(23, 0, 8)).toContain("make 31 mods, and 30 is the most");
    expect(await land(0, 0, 30)).toMatchObject({ loaded: 30 });
    expect(await land(8, 8, 1, JUDGES)).toContain(
      "make 9 mods with a pre-receive hook",
    );
  });
});
