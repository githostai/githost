// Imports through api (src/rest/imports-ops.ts): the routing, both name forms, S(api, imports) on
// the caller's seal on the one RepoService call, what only api checks (401 before any call, a
// part's length), and RepoService's answer passed on as it came (409 here).
import { afterEach, describe, expect, it, vi } from "vitest";
import { sealExpiry } from "@githost/lib/claims";
import { apiMaxSubrequests } from "../src/routes.ts";
import { claimAt, fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

const ID = "00000000-0000-4000-8000-000000000001";

describe("imports", () => {
  it("starts, refuses a direct part, carries a part and completes, on S(api, imports)", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const base = "/api/repos/acceptance/pin/imports";
    const started = await call(w, "POST", base, {
      auth,
      body: { size: 4 },
    });
    expect(started.status).toBe(201);
    expect(started.body).toEqual({
      id: ID,
      size: 4,
      partSize: 64 << 20,
      parts: 1,
      direct: false,
    });
    expect(
      (await call(w, "GET", `${base}/${ID}/parts/1`, { auth })).status,
    ).toBe(404);
    const part = await call(w, "PUT", `${base}/${ID}/parts/1`, {
      auth,
      raw: "PACK",
      headers: { "content-length": "4" },
    });
    expect(part.status).toBe(200);
    expect(part.body).toEqual({ partNumber: 1, etag: "e1" });
    const done = await call(w, "POST", `${base}/${ID}/complete`, {
      auth,
      body: { parts: [{ partNumber: 1, etag: "e1" }] },
    });
    expect(done.status).toBe(409);
    const sent = w.sent.filter((s) => s.to === "repo-service");
    expect(sent.map((s) => s.method + " " + s.path)).toEqual([
      "POST /imports/acceptance/pin",
      `GET /imports/acceptance/pin/${ID}/parts/1`,
      `PUT /imports/acceptance/pin/${ID}/parts/1`,
      `POST /imports/acceptance/pin/${ID}/complete`,
    ]);
    for (const s of sent)
      expect(await claimAt(s, "repo")).toEqual({
        iss: "api",
        purpose: "imports",
        acting: "on",
      });
  });

  it("imports into a repository named imports", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const started = await call(w, "POST", "/api/repos/acme/imports/imports", {
      auth,
      body: { size: 4 },
    });
    expect(started.status).toBe(201);
    expect(
      w.sent
        .filter((s) => s.to === "repo-service")
        .map((s) => s.method + " " + s.path),
    ).toEqual(["POST /imports/acme/imports"]);
  });

  it("answers 413 for a part over 64 MiB and 405 for a method a route doesn't take, before any call", async () => {
    const w = fakeWorld();
    const auth = "Bearer " + w.accounts.person.token;
    const big = await call(
      w,
      "PUT",
      `/api/repos/acceptance/pin/imports/${ID}/parts/1`,
      {
        auth,
        raw: "x",
        headers: { "content-length": String((64 << 20) + 1) },
      },
    );
    expect(big.status).toBe(413);
    // A start declares its size, a positive integer.
    for (const body of [{}, { size: 0 }, { size: 1.5 }, { size: "4" }])
      expect(
        (
          await call(w, "POST", "/api/repos/acceptance/pin/imports", {
            auth,
            body,
          })
        ).status,
      ).toBe(422);
    // complete's body past 2 MiB, counted as it's read: refused without buffering the rest.
    const long = await call(
      w,
      "POST",
      `/api/repos/acceptance/pin/imports/${ID}/complete`,
      {
        auth,
        raw: "x".repeat((2 << 20) + 1),
      },
    );
    expect(long.status).toBe(413);
    expect(
      (await call(w, "GET", "/api/repos/acceptance/pin/imports", { auth }))
        .status,
    ).toBe(405);
    expect(
      (
        await call(
          w,
          "DELETE",
          `/api/repos/acceptance/pin/imports/${ID}/complete`,
          {
            auth,
          },
        )
      ).status,
    ).toBe(405);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
  });

  it("refuses a stranger 401 before any call, and a part without its length 411", async () => {
    const w = fakeWorld();
    expect(
      (await call(w, "POST", "/api/repos/acceptance/pin/imports")).status,
    ).toBe(401);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
    const auth = "Bearer " + w.accounts.person.token;
    const part = await call(
      w,
      "PUT",
      `/api/repos/acceptance/pin/imports/${ID}/parts/1`,
      {
        auth,
      },
    );
    expect(part.status).toBe(411);
    expect(w.sent.filter((s) => s.to === "repo-service")).toEqual([]);
  });

  it("refuses a start as RepoService does, never as one that began", async () => {
    for (const status of [409, 422]) {
      const said = { type: "x", message: "why" };
      const w = fakeWorld({ service: () => ({ status, body: said }) });
      const r = await call(w, "POST", "/api/repos/acceptance/pin/imports", {
        auth: "Bearer " + w.accounts.person.token,
        body: { size: 100e9 },
      });
      expect(r).toMatchObject({ status, body: said });
    }
  });

  // A large import's last step can take longer than the caller's seal lives (a minute), and api asks
  // who sees the repository before a refusal goes out (unseen.ts).
  it("says why an import was refused, however long that took", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const error = "import rejected: missing objects";
    const w = fakeWorld({
      service: (s) => {
        if (!s.path.endsWith("/complete")) return undefined;
        vi.setSystemTime(Date.now() + 10 * 60_000);
        return { status: 422, body: { error } };
      },
    });
    const r = await call(
      w,
      "POST",
      `/api/repos/acceptance/pin/imports/${ID}/complete`,
      { auth: "Bearer " + w.accounts.person.token, body: { parts: [] } },
    );
    expect(r).toMatchObject({ status: 422, body: { error } });
    expect(w.subrequests()).toBeLessThanOrEqual(apiMaxSubrequests());
    // What asks is still good then: with the seal the request began with, the answer was
    // "The seal has expired", in place of why.
    const asked = w.sent.find((x) => x.to === "repo" && x.path === "/");
    const seal = asked?.authorization?.replace(/^Bearer /, "") ?? "";
    expect(sealExpiry(seal)).toBeGreaterThan(Date.now());
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
