// An organization's Actions variables in its keys object: GitHub's rules for keeping them, who may call,
// and which of them a run in one of its repositories reads.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type * as OrgVariables from "../src/org-variables/org-variables.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

let next = 9700;

const manager = (id: number) =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose: "codespaces", for: id },
  });
const job = () =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "actions-job", anonymous: true },
  });

async function ask(
  object: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const res = await env.KeysDomain.getByName(object).fetch(
    "https://keys.local/org-variables" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

/** An organization: its owner's calls, and what a run in one of its repositories reads. */
async function org() {
  const id = (next += 1);
  const token = await manager(id);
  return {
    id,
    owner: (method: string, path: string, body?: unknown) =>
      ask("o" + String(id), token, method, "/variables" + path, body),
    run: async (query: Partial<OrgVariables.RunQuery> = {}) =>
      (
        (
          await ask("o" + String(id), await job(), "POST", "/run", {
            repoId: 1,
            private: true,
            except: [],
            room: 256 * 1024,
            ...query,
          })
        ).body as OrgVariables.RunAnswer
      ).vars,
  };
}

describe("an organization's Actions variables", () => {
  it("are made, read, changed, renamed and deleted, as GitHub's", async () => {
    const { owner } = await org();
    const region = { name: "region", value: "west", visibility: "all" };
    expect((await owner("POST", "", region)).status).toBe(201);
    expect((await owner("POST", "", region)).status).toBe(409);
    for (const bad of [
      { ...region, name: "GITHUB_X" },
      { name: "X", value: "v" },
      { name: "X", visibility: "all" },
      { name: "X", value: "v".repeat(48 * 1024 + 1), visibility: "all" },
      { name: "X", value: "v", visibility: "all", selected: [1] },
    ])
      expect((await owner("POST", "", bad)).status).toBe(422);
    expect((await owner("PATCH", "/REGION", { value: "east" })).status).toBe(
      204,
    );
    expect((await owner("GET", "/region")).body).toMatchObject({
      name: "REGION",
      value: "east",
      visibility: "all",
    });
    await owner("POST", "", { name: "B", value: "", visibility: "private" });
    expect((await owner("PATCH", "/REGION", { name: "b" })).status).toBe(409);
    expect((await owner("PATCH", "/REGION", { name: "zone" })).status).toBe(
      204,
    );
    expect((await owner("GET", "?limit=1&offset=1")).body).toMatchObject({
      totalCount: 2,
      variables: [{ name: "ZONE", value: "east" }],
    });
    expect((await owner("DELETE", "/zone")).status).toBe(204);
    expect((await owner("DELETE", "/zone")).status).toBe(404);
  });

  it("select repositories only while their visibility is selected, and keep them through a rename", async () => {
    const { owner } = await org();
    await owner("POST", "", {
      name: "A",
      value: "v",
      visibility: "selected",
      selected: [5, 6],
    });
    expect((await owner("PUT", "/A/repositories/7")).status).toBe(204);
    expect((await owner("DELETE", "/A/repositories/5")).status).toBe(204);
    await owner("PATCH", "/A", { name: "C" });
    expect((await owner("GET", "/C/repositories")).body).toEqual({
      totalCount: 2,
      repoIds: [6, 7],
    });
    await owner("PUT", "/C/repositories", { repoIds: [9] });
    expect((await owner("GET", "/C/repositories")).body).toEqual({
      totalCount: 1,
      repoIds: [9],
    });
    await owner("PATCH", "/C", { visibility: "all" });
    expect((await owner("GET", "/C/repositories")).status).toBe(409);
    expect((await owner("PUT", "/C/repositories/9")).status).toBe(409);
    // Selected again, it starts with none.
    await owner("PATCH", "/C", { visibility: "selected" });
    expect((await owner("GET", "/C/repositories")).body).toEqual({
      totalCount: 0,
      repoIds: [],
    });
  });

  it("reach a run by their visibility, but for names its repository has itself", async () => {
    const { owner, run } = await org();
    for (const v of [
      { name: "EVERY", value: "1", visibility: "all" },
      { name: "HERE", value: "2", visibility: "selected", selected: [1] },
      { name: "PRIVATE", value: "3", visibility: "private" },
      { name: "THERE", value: "4", visibility: "selected", selected: [2] },
    ])
      expect((await owner("POST", "", v)).status).toBe(201);
    expect(await run()).toEqual({ EVERY: "1", HERE: "2", PRIVATE: "3" });
    expect(await run({ private: false })).toEqual({ EVERY: "1", HERE: "2" });
    expect(await run({ except: ["EVERY"] })).toEqual({
      HERE: "2",
      PRIVATE: "3",
    });
  });

  it("stop, by name, at the first there's no room for", async () => {
    const { owner, run } = await org();
    for (const [name, value] of [
      ["A", "aaaa"],
      ["B", "é".repeat(3)],
      ["C", "c"],
    ])
      await owner("POST", "", { name, value, visibility: "all" });
    expect(await run({ room: 10 })).toEqual({ A: "aaaa", B: "ééé" });
    // B is 6 bytes: it doesn't fit, and C after it isn't read though it would.
    expect(await run({ room: 9 })).toEqual({ A: "aaaa" });
    expect(await run({ room: 9, except: ["B"] })).toEqual({
      A: "aaaa",
      C: "c",
    });
  });

  it("answer auth for this organization, and a repository's CI only with what a run reads", async () => {
    const { id } = await org();
    const object = "o" + String(id);
    const run = { repoId: 1, private: true, except: [], room: 1 };
    const statuses = async (token: string, at = object) => [
      (await ask(at, token, "GET", "/variables")).status,
      (await ask(at, token, "POST", "/run", run)).status,
    ];
    expect(await statuses(await manager(id))).toEqual([200, 401]);
    expect(await statuses(await job())).toEqual([401, 200]);
    expect(await statuses(await manager(id + 5000))).toEqual([403, 401]);
    // Its Codespaces secrets' object, and a repository's, have none.
    for (const at of ["a" + String(id), "r" + String(id)]) {
      expect(await statuses(await manager(id), at)).toEqual([404, 404]);
      expect(await statuses(await job(), at)).toEqual([404, 404]);
    }
  });
});
