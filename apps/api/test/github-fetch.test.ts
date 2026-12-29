// What the engine's door to GitHub asks before each call (src/runner/github-fetch-ops.ts, githost#1180): passed on to the
// repository it names, on the engine's own claim, and refused before any call for anyone else.
import { describe, expect, it } from "vitest";
import { fakeWorld, githubFetchSeal, mirrorKeySeal } from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/runner/github-fetch";
const BODY = { repoId: 501, jobId: "j-1" };

describe("the engine's question before a call to GitHub", () => {
  it("goes to the repository once, on the engine's claim, and its answer comes back whole", async () => {
    const answer = { may: true, repository: "mona/hello", box: "b1.k.x.y.z" };
    const w = fakeWorld({ repo: () => ({ status: 200, body: answer }) });
    const seal = await githubFetchSeal();
    const r = await call(w, "POST", PATH, {
      auth: "Bearer " + seal,
      body: BODY,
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
      [
        "repo",
        "r501",
        "POST",
        "/github-import/door",
        "Bearer " + seal,
        { jobId: "j-1" },
      ],
    ]);
  });

  it("is refused before any call without that claim, and for what isn't a question", async () => {
    const engine = "Bearer " + (await githubFetchSeal());
    for (const [auth, body, status] of [
      [undefined, BODY, 401],
      ["Bearer " + (await mirrorKeySeal()), BODY, 403],
      [engine, { ...BODY, repoId: "r501/../x" }, 400],
      [engine, { ...BODY, repoId: -1 }, 400],
      [engine, { repoId: 501 }, 400],
      [engine, { ...BODY, more: "x".repeat(2000) }, 413],
    ] as const) {
      const w = fakeWorld({ repo: () => ({ status: 200, body: {} }) });
      const r = await call(w, "POST", PATH, {
        ...(auth === undefined ? {} : { auth }),
        body,
      });
      expect(r.status, JSON.stringify(body).slice(0, 60)).toBe(status);
      expect(w.sent).toEqual([]);
    }
    const w = fakeWorld();
    expect((await call(w, "GET", PATH, { auth: engine })).status).toBe(405);
  });
});
