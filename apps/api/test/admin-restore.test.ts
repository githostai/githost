// Who may restore the instance (src/admin/admin-restore.ts): a site administrator, on their own full
// credential, and nobody else. GET and POST /api/admin/restore ask the engine's EngineService /restore
// on S(api, restore) acting for them, after auth confirms they're one; anyone else is refused before
// the engine is asked. The backup's two credentials are refused in export-token.test.ts and
// instance-export.test.ts, and a running restore's own claim in tests/backup/restore-calls.test.ts.
import { describe, expect, it } from "vitest";
import { claimAt, fakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const RESTORE = "/api/admin/restore";
const START = {
  host: "git.example.com",
  dir: "backups/20261219T041200Z-85d5f77732ab",
};

describe("restoring the instance (/api/admin/restore)", () => {
  it("starts for a site administrator, as them, once auth has confirmed they're one", async () => {
    const asked: Sent[] = [];
    const w = fakeWorld({
      engine: (s) => {
        asked.push(s);
        return { status: 200, body: { started: true, id: "r1" } };
      },
    });
    const r = await call(w, "POST", RESTORE, {
      auth: "Bearer " + w.accounts.admin.token,
      body: START,
    });
    expect([r.status, r.body]).toEqual([200, { started: true, id: "r1" }]);
    const to = asked[0];
    if (to === undefined) throw new Error("no call");
    expect([to.method, to.path, to.body]).toEqual([
      "POST",
      "/restore/start?login=mona",
      START,
    ]);
    expect(await claimAt(to, "engine")).toEqual({
      iss: "api",
      purpose: "restore",
      acting: "for",
    });
    expect(w.sent.map((s) => s.to)).toEqual(["auth", "auth", "engine"]);
    expect(w.sent[1]?.path).toBe("/service/site-admin");
  });

  it("refuses anyone else before asking the engine", async () => {
    const w = fakeWorld({
      engine: () => ({ status: 200, body: { started: true, id: "r1" } }),
    });
    for (const method of ["GET", "POST"] as const) {
      const sent = method === "POST" ? { body: START } : {};
      for (const who of ["person", "agent", "connector"] as const) {
        const r = await call(w, method, RESTORE, {
          auth: "Bearer " + w.accounts[who].token,
          ...sent,
        });
        expect([method, who, r.status]).toEqual([method, who, 403]);
      }
      expect((await call(w, method, RESTORE, sent)).status).toBe(401);
    }
    expect(w.sent.some((s) => s.to === "engine")).toBe(false);
  });
});
