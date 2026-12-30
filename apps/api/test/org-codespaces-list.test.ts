// What an organization's owners see of people's codespaces (src/rest/org-codespaces-list-ops.ts): the
// Tenant's list in GitHub's shape, one person's, its pages, and nothing in it that opens one.
import { codespaceStopPurpose } from "@githost/lib/codespace-stop";
import { beforeEach, describe, expect, it } from "vitest";
import { carriedClaim, fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

const ONE = {
  id: 12,
  accountId: 101,
  repoId: 501,
  size: "standard-1",
  state: "Shutdown",
  stateAt: 9000,
  madeAt: 1000,
  usedAt: 5000,
  git: { ahead: 2, uncommitted: false, at: 4000 },
  secrets: ["DEPLOY_KEY"],
  access: false,
};

const tenant = (s: Sent): Answer | undefined =>
  s.path.startsWith("/codespaces/list")
    ? {
        status: 200,
        body: { codespaces: [ONE], total: 31, next: "5000.12" },
      }
    : undefined;

const get = async (path: string) => {
  const w = fakeWorld({ tenant });
  const answer = await call(w, "GET", path, {
    auth: "Bearer " + w.accounts.admin.token,
  });
  return { answer, asked: w.sent.filter((s) => s.to === "tenant") };
};

describe("the codespaces an organization's owners see", () => {
  it("answers GitHub's object, with whose it is and what it was given", async () => {
    const { answer, asked } = await get("/api/v3/orgs/acceptance/codespaces");
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      total_count: 31,
      codespaces: [
        {
          id: 12,
          name: "codespace-12",
          owner: { login: "mona" },
          repository: { full_name: "acceptance/pin" },
          state: "Shutdown",
          state_at: "1970-01-01T00:00:09Z",
          last_used_at: "1970-01-01T00:00:05Z",
          git_status: { ahead: 2, has_unpushed_changes: true },
          secrets: ["DEPLOY_KEY"],
          access: false,
        },
      ],
    });
    expect(asked.map((s) => s.path)).toEqual(["/codespaces/list?limit=30"]);
    const [one] = (answer.body as { codespaces: Record<string, unknown>[] })
      .codespaces;
    for (const opens of ["url", "web_url", "start_url", "display_name"])
      expect(one?.[opens], opens).toBeNull();
  });

  it("goes on from the page before, and asks for one person's by their id", async () => {
    const { answer, asked } = await get(
      "/api/v3/orgs/acceptance/members/Mona/codespaces?per_page=1&after=5000.12",
    );
    expect(answer.status).toBe(200);
    expect(asked[0]?.path).toBe(
      "/codespaces/list?accountId=101&cursor=5000.12&limit=1",
    );
    expect(answer.headers.get("link")).toContain('rel="next"');
  });

  it("is a 404 for a person's name, and for a username nobody has", async () => {
    for (const path of [
      "/api/v3/orgs/mona/codespaces",
      "/api/v3/orgs/acceptance/members/nobody/codespaces",
      "/api/v3/orgs/acceptance/members/octo-org/codespaces",
    ]) {
      const { answer, asked } = await get(path);
      expect([answer.status, asked], path).toEqual([404, []]);
    }
  });
});

describe("an owner's Stop", () => {
  let CLAIM = "";
  beforeEach(async () => {
    CLAIM = await carriedClaim(
      "repo",
      codespaceStopPurpose({ orgId: 1, codespaceId: "r-abc" }),
      103,
    );
  });
  const stop = async (
    path: string,
    { tenantStatus = 200, accountStatus = 200 } = {},
  ) => {
    const refused = (status: number): Answer => ({
      status,
      body: { message: "No such codespace" },
    });
    const w = fakeWorld({
      tenant: (s) =>
        s.path === "/codespaces/list/12/stop"
          ? tenantStatus === 200
            ? {
                status: 200,
                body: {
                  accountId: 101,
                  codespaceId: "r-abc",
                  claim: CLAIM,
                  codespace: { ...ONE, state: "Available" },
                },
              }
            : refused(tenantStatus)
          : undefined,
      account: (s) =>
        s.path === "/codespaces/owner-stop"
          ? accountStatus === 200
            ? { status: 200, body: { state: "ShuttingDown", stateAt: 11_000 } }
            : refused(accountStatus)
          : undefined,
    });
    const answer = await call(w, "POST", path, {
      auth: "Bearer " + w.accounts.admin.token,
    });
    return {
      answer,
      stops: w.sent
        .filter((s) => s.path.endsWith("stop"))
        .map((s) => [s.to, s.path]),
    };
  };
  const PATH =
    "/api/v3/orgs/acceptance/members/mona/codespaces/codespace-12/stop";

  it("takes its Tenant's claim to the person's Account, and answers what it then is, never the claim", async () => {
    const { answer, stops } = await stop(PATH);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      name: "codespace-12",
      owner: { login: "mona" },
      repository: { full_name: "acceptance/pin" },
      state: "ShuttingDown",
      state_at: "1970-01-01T00:00:11Z",
    });
    expect(JSON.stringify(answer)).not.toContain(CLAIM);
    expect(JSON.stringify(answer)).not.toContain("r-abc");
    expect(stops).toEqual([
      ["tenant", "/codespaces/list/12/stop"],
      ["account", "/codespaces/owner-stop"],
    ]);
  });

  it("is the same 404 from either, and asks nobody about a name that isn't one", async () => {
    const no = await stop(PATH, { tenantStatus: 404 });
    expect([no.answer.status, no.stops.length]).toEqual([404, 1]);
    const gone = await stop(PATH, { accountStatus: 404 });
    expect(gone.answer.status).toBe(404);
    expect(gone.answer.body).toEqual(no.answer.body);
    expect(JSON.stringify(gone.answer)).not.toContain(CLAIM);
    for (const name of ["codespace-0", "codespace-12x", "harbor-1", "12"]) {
      const { answer, stops } = await stop(PATH.replace("codespace-12", name));
      expect([answer.status, stops], name).toEqual([404, []]);
    }
  });
});
