// The engine's question about a saved key at api (src/runner/key-ops.ts): passed on whole to the keys
// object its id names, on the engine's own claim, and refused before any call for anyone else. What the
// object answers is repo's (apps/repo/test/keys-domain.test.ts).
import { describe, expect, it } from "vitest";
import {
  fakeWorld,
  jobKeySeal,
  keyUseSeal,
  mirrorKeySeal,
  reportSeal,
} from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/runner/keys/use";
const USE = {
  key: "r501.7",
  host: "api.example.com",
  method: "PUT",
  path: "/sites/maps",
  headers: [{ header: "authorization", how: "bearer" }],
};
const ASKED = { uses: [USE, { ...USE, key: "r501.8" }] };

/** The agent's own account, asked first: it may use its keys unless `stands` says otherwise. */
const standing =
  (stands: unknown = { may: true, homeId: 9 }, status = 200) =>
  (s: { readonly path: string }) =>
    s.path === "/stop/standing" ? { status, body: stands } : undefined;

describe("the engine's question about a key", () => {
  it("goes to the key's repository's object, once, on the engine's claim", async () => {
    const no = {
      may: false,
      message: "SITE_TOKEN goes only to a.example.com",
    };
    const answer = { answers: [no, no] };
    const w = fakeWorld({
      account: standing(),
      keys: () => ({ status: 200, body: answer }),
    });
    const seal = await keyUseSeal(77);
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + seal,
      body: ASKED,
    });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(answer);
    expect(
      w.sent.map((s) => [
        s.to,
        s.name,
        s.method,
        s.path,
        s.authorization,
        s.body,
      ]),
    ).toEqual([
      ["account", "a77", "GET", "/stop/standing", "Bearer " + seal, null],
      ["keys", "r501", "POST", "/use", "Bearer " + seal, ASKED],
    ]);
  });

  it("goes to an account's object with whose the agent is, as its own account says and never the question", async () => {
    const answer = { answers: [{ may: false, message: "no" }] };
    const uses = [{ ...USE, key: "a5.1" }];
    const body = { uses, repoId: 501, homeId: 7 };
    const auth = "Bearer " + (await keyUseSeal(77));
    const w = fakeWorld({
      account: standing(),
      keys: () => ({ status: 200, body: answer }),
    });
    const r = await call(w, "POST", PATH, { auth, body });
    expect(r.body).toEqual(answer);
    expect(
      w.sent.filter((s) => s.to === "keys").map((s) => [s.name, s.body]),
    ).toEqual([["a5", { uses, repoId: 501, homeId: 9 }]]);
  });

  it("is refused in words, each use of it, when the agent's own account says it's stopped or gone, with no keys object asked", async () => {
    const auth = "Bearer " + (await keyUseSeal(77));
    for (const [why, message] of [
      ["stopped", /stopped, and can use it again/],
      ["agent", /cut off, or has been retired/],
    ] as const) {
      const w = fakeWorld({ account: standing({ may: false, why }) });
      const r = await call(w, "POST", PATH, { auth, body: ASKED });
      expect(r.status).toBe(200);
      const { answers } = r.body as {
        answers: { may: boolean; message: string }[];
      };
      expect(answers.map((a) => a.may)).toEqual([false, false]);
      for (const a of answers) expect(a.message).toMatch(message);
      expect(w.sent.map((s) => s.to)).toEqual(["account"]);
    }
  });

  it("is to be tried again when the agent's own account can't be asked, and never goes through", async () => {
    const w = fakeWorld({ account: standing({}, 500) });
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + (await keyUseSeal(77)),
      body: ASKED,
    });
    expect(r.status).toBe(503);
    expect(w.sent.map((s) => s.to)).toEqual(["account"]);
  });

  it("is refused before any call for anyone but the engine, and for what isn't a key's id", async () => {
    const w = fakeWorld({
      keys: () => ({ status: 200, body: { answers: [] } }),
    });
    const status = async (
      auth: string | undefined,
      body: unknown = ASKED,
      method = "POST",
    ) =>
      (
        await call(w, method, PATH, {
          ...(auth === undefined ? {} : { auth }),
          ...(method === "GET" ? {} : { body }),
        })
      ).status;
    const engine = "Bearer " + (await keyUseSeal(77));
    expect(await status(undefined)).toBe(401);
    expect(await status("Bearer " + (await reportSeal(501, 7)))).toBe(403);
    expect(
      await status("Bearer " + (await keyUseSeal(77, { iss: "repo" }))),
    ).toBe(403);
    expect(
      await status("Bearer " + (await keyUseSeal(77, { purpose: "packs" }))),
    ).toBe(403);
    // For an agent, but naming none: its account can't be asked, so it may use nothing.
    expect(await status("Bearer " + (await keyUseSeal(undefined)))).toBe(403);
    for (const key of ["o5.1", "a5:NAME", "r501", "r501.7/../x", 7, undefined])
      expect(await status(engine, { uses: [{ ...USE, key }] })).toBe(400);
    for (const body of [
      USE,
      { uses: [] },
      { uses: USE },
      { uses: [USE, { ...USE, key: "r502.7" }] },
    ])
      expect(await status(engine, body)).toBe(400);
    expect(
      await status(engine, {
        uses: [{ ...USE, path: "/" + "x".repeat(300_000) }],
      }),
    ).toBe(413);
    expect(await status(engine, undefined, "GET")).toBe(405);
    expect(w.sent).toEqual([]);
  });
});

describe("a CI job's question about a key", () => {
  it("goes to the key's repository's object whole, job and all, on the engine's job claim", async () => {
    const answer = { answers: [{ may: false, message: "no" }] };
    const w = fakeWorld({ keys: () => ({ status: 200, body: answer }) });
    const seal = await jobKeySeal();
    const body = { job: 12, uses: [USE] };
    const r = await call(w, "POST", PATH, { auth: "Bearer " + seal, body });
    expect(r.body).toEqual(answer);
    expect(
      w.sent.map((s) => [s.name, s.path, s.authorization, s.body]),
    ).toEqual([["r501", "/use", "Bearer " + seal, body]]);
  });

  it("goes to the key's repository's object whole on the engine's mirror claim", async () => {
    const answer = { answers: [{ may: false, message: "no" }] };
    const w = fakeWorld({ keys: () => ({ status: 200, body: answer }) });
    const seal = await mirrorKeySeal();
    const body = { mirror: 501, uses: [USE] };
    const r = await call(w, "POST", PATH, { auth: "Bearer " + seal, body });
    expect(r.body).toEqual(answer);
    expect(
      w.sent.map((s) => [s.name, s.path, s.authorization, s.body]),
    ).toEqual([["r501", "/use", "Bearer " + seal, body]]);
  });
});
