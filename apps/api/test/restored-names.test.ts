// What a restored repository's statuses name (src/admin/admin-restored-names.ts): only the instance's own
// restore says, since what a status names decides who reads it.
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld, instanceExportSeal } from "./fakes.ts";
import { call } from "./http.ts";

const PATH = "/api/admin/repos/acceptance%2Fpin/statuses/names";
const BODY = {
  seqs: [4, 9],
  repositories: [
    { was: 12, name: "acceptance/pin" },
    { was: 13, name: "acceptance/never-restored" },
  ],
};

const world = () =>
  fakeWorld({ engine: () => ({ status: 200, body: { running: true } }) });
const restore = async () =>
  "Bearer " +
  (await instanceExportSeal({
    purpose: "instance-restore/0f8e7a8e-9a51-4f7b-8a0b-6b1f8f3c2d10",
    forId: 101,
  }));

describe("POST /api/admin/repos/:repo/statuses/names", () => {
  it("gives the repository the ids of those that are here, on S(api, instance-restore)", async () => {
    const w = world();
    const r = await call(w, "POST", PATH, {
      auth: await restore(),
      body: BODY,
    });
    expect([r.status, r.body]).toEqual([200, { named: 1 }]);
    const said = w.sent.filter((s) => s.path === "/statuses/names");
    expect(said).toHaveLength(1);
    const [to] = said;
    if (to === undefined) throw new Error("no call");
    // The one that isn't here is left out, so whatever names it stays hidden.
    expect(to.body).toEqual({
      seqs: [4, 9],
      repositories: [{ was: 12, is: Number(to.name.slice(1)) }],
    });
    expect(await claimAt(to, "repo")).toEqual({
      iss: "api",
      purpose: "instance-restore",
      acting: "for",
    });
  });

  it("refuses a site administrator, and anyone else, before the repository is asked", async () => {
    const w = world();
    for (const [who, status] of [
      ["admin", 403],
      ["person", 403],
      ["agent", 403],
    ] as const) {
      const r = await call(w, "POST", PATH, {
        auth: "Bearer " + w.accounts[who].token,
        body: BODY,
      });
      expect([who, r.status]).toEqual([who, status]);
    }
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });

  it("refuses a body that isn't one, and more than one request gives", async () => {
    const w = world();
    const auth = await restore();
    for (const body of [
      { seqs: [4] },
      { seqs: ["4"], repositories: [] },
      { seqs: [4], repositories: [{ was: 12 }] },
      { seqs: [4], repositories: [{ was: 12, name: "pin" }] },
      { seqs: Array.from({ length: 101 }, (_, n) => n + 1), repositories: [] },
    ])
      expect((await call(w, "POST", PATH, { auth, body })).status).toBe(400);
    expect(w.sent.filter((s) => s.to === "repo")).toEqual([]);
  });
});
