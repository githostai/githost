// Joining a computer with a code, at api (src/runner/runner-join.ts): a computer with no credential yet.
// Every try is charged to its address before auth is asked; the code and the secret go only in the
// body; and the last two calls go to the account the join's id names.
import { describe, expect, it } from "vitest";
import { fakeWorld, JOIN_CODE, JOIN_ID, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const SECRET = "5e".repeat(32);
const BODY = {
  code: "7qk2-m4xd-9twh",
  secret: SECRET,
  name: "laptop",
  system: "macOS 26.1 (arm64)",
  capacity: null,
};

/** An Account that answers a join's said and collect, for the secret SECRET. */
function account(s: Sent) {
  if (s.path === "/joins/" + JOIN_ID + "/said")
    return Reflect.get(Object(s.body), "secret") === SECRET
      ? { status: 204, body: null }
      : { status: 404, body: { type: "not-found", message: "Not Found" } };
  if (s.path === "/joins/" + JOIN_ID + "/collect")
    return {
      status: 200,
      body: { state: "joined", id: "0123456789abcdef", token: "ghn_x.1.101" },
    };
  return undefined;
}

const past = (sent: readonly Sent[]) =>
  sent
    .filter((s) => s.to === "auth" || s.to === "account")
    .map((s) => [s.to, s.name, s.method, s.path]);

describe("joining a computer with a code", () => {
  it("answers whose code it is, the words and how long it lasts, in the computer's spelling", async () => {
    const w = fakeWorld({ account });
    const r = await call(w, "POST", "/api/runner/join", {
      body: { ...BODY, code: JOIN_CODE },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({
      join: JOIN_ID,
      account: "mona",
      account_type: "User",
      words: ["apple", "river", "stone"],
      expires_in: 899,
    });
    expect(w.verify.keys).toHaveLength(1);
    const sent = w.sent.find((s) => s.path === "/service/join");
    expect(sent?.body).toMatchObject({ code: JOIN_CODE, secret: SECRET });
    expect(sent?.path).not.toContain(SECRET);
  });

  it("answers any code that doesn't work the one 404", async () => {
    const w = fakeWorld({ account });
    const r = await call(w, "POST", "/api/runner/join", {
      body: { ...BODY, code: "AAAA-BBBB-CCCC" },
    });
    expect(r.status).toBe(404);
  });

  it("tells the account the join's id names what the person said, and collects there", async () => {
    const w = fakeWorld({ account });
    const yes = await call(w, "POST", "/api/runner/join/answer", {
      body: { join: JOIN_ID, secret: SECRET, yes: true },
    });
    expect(yes.status).toBe(204);
    const got = await call(w, "POST", "/api/runner/join/collect", {
      body: { join: JOIN_ID, secret: SECRET },
    });
    expect(got.body).toEqual({
      state: "joined",
      id: "0123456789abcdef",
      token: "ghn_x.1.101",
    });
    expect(got.headers.get("cache-control")).toBe("no-store");
    expect(past(w.sent)).toEqual([
      ["account", "a101", "POST", "/joins/" + JOIN_ID + "/said"],
      ["account", "a101", "POST", "/joins/" + JOIN_ID + "/collect"],
    ]);
  });

  it("asks nobody about an id that names no account, or another's secret: the one 404", async () => {
    const w = fakeWorld({ account });
    for (const join of ["", "nope", "0-" + "0".repeat(32), "101"])
      expect(
        (
          await call(w, "POST", "/api/runner/join/collect", {
            body: { join, secret: SECRET },
          })
        ).status,
      ).toBe(404);
    expect(past(w.sent)).toEqual([]);
    const other = await call(w, "POST", "/api/runner/join/answer", {
      body: { join: JOIN_ID, secret: "a7".repeat(32), yes: true },
    });
    expect(other.status).toBe(404);
  });

  it("charges every try to the address first, and past the limit asks nothing", async () => {
    const w = fakeWorld({ account, verifyAllow: 2 });
    await call(w, "POST", "/api/runner/join", { body: BODY });
    await call(w, "POST", "/api/runner/join/answer", {
      body: { join: JOIN_ID, secret: SECRET, yes: true },
    });
    const before = w.sent.length;
    const r = await call(w, "POST", "/api/runner/join/collect", {
      body: { join: JOIN_ID, secret: SECRET },
    });
    expect(r.status).toBe(429);
    expect(w.sent.length).toBe(before);
  });

  it("takes only a POST of a small JSON object", async () => {
    const w = fakeWorld({ account });
    expect((await call(w, "GET", "/api/runner/join")).status).toBe(404);
    expect(
      (
        await call(w, "POST", "/api/runner/join", {
          body: { ...BODY, name: "x".repeat(5000) },
        })
      ).status,
    ).toBe(413);
  });
});
