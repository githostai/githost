// A request about a repository that isn't answering (rest/silent-http.ts, githost#787).
import { describe, expect, it } from "vitest";
import { fakeWorld, field } from "./fakes.ts";
import { call } from "./http.ts";

const PIN = "/api/v3/repos/acceptance/pin";

/** One answer, where the repository is silent and its owner's Tenant says who reads it; undefined: silent too. */
async function ask(
  readable: boolean | undefined,
  method: "GET" | "POST",
  path: string,
  who: "person" | "nobody" = "person",
  publicRepos: readonly number[] = [],
) {
  const w = fakeWorld({
    publicRepos,
    repo: () => {
      throw new Error("Durable Object reset: https://repo/internal");
    },
    tenant: (s) => {
      if (s.path !== "/projects/standing") return undefined;
      if (readable === undefined) throw new Error("Durable Object reset");
      return {
        status: 200,
        body: {
          standing: "outside",
          cap: null,
          membersOnly: null,
          unasked: [],
          teams: [],
          readable: readable ? field(s.body, "repos") : [],
        },
      };
    },
  });
  const r = await call(w, method, path, {
    ...(who === "person" ? { auth: "Bearer " + w.accounts.person.token } : {}),
    ...(method === "POST" ? { body: { body: "Hello" } } : {}),
  });
  return {
    status: r.status,
    after: r.headers.get("retry-after"),
    text: JSON.stringify(r.body),
  };
}

describe("a repository that isn't answering", () => {
  it("is named to whoever reads it, with when to try again, and nothing of githost's insides", async () => {
    const read = await ask(true, "GET", PIN + "/issues/5");
    expect([read.status, read.after]).toEqual([503, "60"]);
    expect(read.text).toContain("acceptance/pin isn't answering just now");
    expect(read.text).not.toContain("look before you send it again");
    expect(read.text).not.toContain("https://repo");
    const wrote = await ask(true, "POST", PIN + "/issues/5/comments");
    expect(wrote.status).toBe(503);
    expect(wrote.text).toContain("look before you send it again");
  });

  it("is missing to anybody else, word for word", async () => {
    for (const who of ["person", "nobody"] as const) {
      const hidden = await ask(false, "GET", PIN + "/issues/5", who);
      const missing = await ask(
        false,
        "GET",
        "/api/v3/repos/acceptance/nowhere/issues/5",
        who,
      );
      expect(hidden.status).toBe(404);
      expect(hidden).toEqual(missing);
    }
  });

  it("reads the same signed out whether its owner's Tenant answers or not: missing, or by name if it's public", async () => {
    const at = PIN + "/issues/5";
    const missing = await ask(
      undefined,
      "GET",
      "/api/v3/repos/acceptance/nowhere/issues/5",
      "nobody",
    );
    expect(missing.status).toBe(404);
    expect(await ask(undefined, "GET", at, "nobody")).toEqual(missing);
    const open = await ask(undefined, "GET", at, "nobody", [501]);
    expect(open.status).toBe(503);
    expect(open.text).toContain("acceptance/pin isn't answering just now");
  });

  it("isn't named where its owner's Tenant is silent too", async () => {
    const r = await ask(undefined, "GET", PIN + "/issues/5");
    expect(r.status).toBe(503);
    expect(r.text).toContain("Part of githost isn't answering just now");
    expect(r.text).not.toContain("acceptance");
  });
});
