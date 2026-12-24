// What the mods' client answers when a repository's object is still on the version before each mod had a file of its
// own, as some are for a few minutes after deploy 60. It goes with what it tests, in the deploy after (githost#931).
import { describe, expect, it } from "vitest";
import * as PushHooksClient from "../src/pushhooks/pushhooks-client.ts";

const of = (answer: unknown): Parameters<typeof PushHooksClient.tryMod>[0] => ({
  RepoDomain: {
    getByName: () => ({ fetch: () => Promise.resolve(Response.json(answer)) }),
  },
  token: undefined,
});

const HOOK = { name: "greet", event: "issues.opened" };
const LANDED = { by: "cy", pull: 3, startProblem: null, starts: [] };
const REST = {
  runs: [],
  stopped: [],
  failed: [],
  refused: [],
  schedules: [],
  limit: 30,
};

describe("a repository on the version before", () => {
  it("lists its one file as one mod, and none as none", async () => {
    const registration = { tree: "t", bundle: "b", hooks: [HOOK] };
    const permissions = { issues: "write" };
    const list = (answer: object) =>
      PushHooksClient.listPushHooks(of({ ...REST, ...answer }), 1, {});
    expect(await list({ registration, permissions, landed: LANDED })).toEqual({
      ...REST,
      mods: [
        {
          file: "register.ts",
          path: ".githost/register.ts",
          bundle: "b",
          hooks: [HOOK],
          permissions,
          landed: LANDED,
        },
      ],
    });
    const none = { permissions: null, landed: null };
    for (const r of [null, { tree: "t", bundle: null, hooks: [] }])
      expect(await list({ registration: r, ...none })).toEqual({
        ...REST,
        mods: [],
      });
  });

  it("names that file for its secrets and its trials", async () => {
    const grant = { name: "KEY", origins: [], updatedAt: 1 };
    expect(
      await PushHooksClient.listModSecrets(of({ secrets: [grant] }), 1),
    ).toEqual({ secrets: [{ ...grant, mods: ["register.ts"] }] });
    const file = { from: "code", permissions: {} };
    expect(await PushHooksClient.tryMod(of({ file }), 1, {})).toEqual({
      file: { ...file, name: "register.ts" },
    });
  });

  it("isn't given a secret for one mod, since it would give the secret to its file", async () => {
    const asked: string[] = [];
    const granting = (list: object) =>
      PushHooksClient.grantModSecret(
        {
          RepoDomain: {
            getByName: () => ({
              fetch: (_url: string, init?: { method?: string }) => {
                asked.push(init?.method ?? "GET");
                return Promise.resolve(
                  init?.method !== "PUT"
                    ? Response.json(list)
                    : Response.json({}, { status: 201 }),
                );
              },
            }),
          },
          token: undefined,
        },
        1,
        "KEY",
        { mods: ["triage.ts"], origins: ["https://example.com"] },
      );
    await expect(granting({ secrets: [] })).rejects.toThrow(
      "Nothing was changed",
    );
    expect(asked).toEqual(["GET"]);
    expect(await granting({ secrets: [], eachMod: true })).toBe(true);
    expect(asked).toEqual(["GET", "GET", "PUT"]);
  });

  it("has kept no hook's last refusal, on deploy 61", async () => {
    const { refused: _, ...older } = { ...REST, mods: [] };
    expect(await PushHooksClient.listPushHooks(of(older), 1, {})).toEqual({
      ...older,
      refused: [],
    });
  });

  it("keeps what this version sends", async () => {
    const now = { ...REST, mods: [] };
    expect(await PushHooksClient.listPushHooks(of(now), 1, {})).toEqual(now);
    const secrets = [
      { name: "KEY", mods: ["a.ts"], origins: [], updatedAt: 1 },
    ];
    expect(await PushHooksClient.listModSecrets(of({ secrets }), 1)).toEqual({
      secrets,
    });
    const file = { name: "a.ts", from: "code", permissions: {} };
    expect(await PushHooksClient.tryMod(of({ file }), 1, {})).toEqual({ file });
  });
});
