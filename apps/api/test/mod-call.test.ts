// A mod's run at api: opened here and never sent to auth, counted at its repository before its call goes
// on, and let to that repository's routes alone.
import type { State as RateState } from "@githost/lib/ratelimit";
import { describe, expect, it } from "vitest";
import { fakeWorld, modSeal, type Answer, type FakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const R = "/api/v3/repos/acceptance/pin";
const RATE = "/push-hooks/calls/rate";

const bucket = (used: number) => ({
  limit: 1000,
  used,
  remaining: 1000 - used,
  reset: 2_000_000_000,
});

const state = (refused: RateState["refused"] = null): RateState => ({
  core: bucket(refused === null ? 3 : 1000),
  graphql: bucket(0),
  web: { limit: 0, used: 0, remaining: 0, reset: 2_000_000_000 },
  resource: "core",
  refused,
  retryAfter: refused === null ? 0 : 60,
});

const modWorld = (rate: Answer = { status: 200, body: state() }): FakeWorld =>
  fakeWorld({
    repo: (s) =>
      s.path === RATE
        ? rate
        : s.path === "/issues/7/comments"
          ? { status: 403, body: { type: "forbidden", message: "reached" } }
          : undefined,
  });

describe("a mod's run", () => {
  it("is counted as a write at its repository, then calls it on its own seal, with nothing asked of auth", async () => {
    const w = modWorld();
    const auth = "Bearer " + (await modSeal());
    const r = await call(w, "POST", R + "/issues/7/comments", {
      auth,
      body: { body: "hello" },
    });
    expect([r.status, r.body]).toEqual([
      403,
      expect.objectContaining({ message: "reached" }),
    ]);
    const repo = w.sent.filter((s) => s.to === "repo");
    expect(repo.map((s) => [s.name, s.path, s.authorization])).toEqual([
      ["r501", RATE, auth],
      ["r501", "/issues/7/comments", auth],
      // A refusal asks whether the caller can see the repository at all, on the same seal, so one it
      // can't answers as one that isn't there.
      ["r501", "/", auth],
    ]);
    expect(repo[0]?.body).toMatchObject({ meter: { write: true } });
    expect(
      w.sent.filter((s) => s.to !== "repo" && s.to !== "directory"),
    ).toEqual([]);
  });

  it("is counted as a read when it only reads, and as a write whenever it doesn't", async () => {
    const auth = "Bearer " + (await modSeal());
    for (const [method, write] of [
      ["GET", false],
      ["PUT", true],
      ["DELETE", true],
    ] as const) {
      const w = modWorld();
      await call(w, method, "/api/v3/rate_limit", { auth });
      const sent = w.sent.find((s) => s.path === RATE);
      if (sent !== undefined)
        expect(sent.body).toMatchObject({ meter: { write } });
      else expect(method).not.toBe("GET");
    }
  });

  it("is 403 for an account's things, GraphQL and search, with nothing past its count", async () => {
    const auth = "Bearer " + (await modSeal());
    for (const [method, path] of [
      ["GET", "/api/v3/user"],
      ["GET", "/api/v3/notifications"],
      ["POST", "/api/v3/user/repos"],
      ["POST", "/api/v3/orgs/acceptance/repos"],
      ["GET", "/api/v3/search/issues?q=x"],
      ["POST", "/api/graphql"],
    ] as const) {
      const w = modWorld();
      const r = await call(w, method, path, {
        auth,
        ...(method === "GET"
          ? {}
          : { body: { query: "{ viewer { login } }" } }),
      });
      expect([path, r.status]).toEqual([path, 403]);
      expect(w.sent.map((s) => s.path)).toEqual([RATE]);
    }
  });

  it("is a bad credential once its run ends, and 403 past its hook's limit", async () => {
    const auth = "Bearer " + (await modSeal());
    const ended = modWorld({
      status: 401,
      body: { type: "unauthenticated", message: "Bad credentials" },
    });
    expect((await call(ended, "GET", R + "/issues", { auth })).status).toBe(
      401,
    );
    expect(ended.sent.map((s) => s.path)).toEqual([RATE]);
    const over = await call(
      modWorld({ status: 200, body: state("primary") }),
      "GET",
      R + "/issues",
      { auth },
    );
    expect(over.status).toBe(403);
    expect((over.body as { message: string }).message).toContain("this hook");
  });
});
