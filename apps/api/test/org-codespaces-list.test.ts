// What an organization's owners see of people's codespaces (src/rest/org-codespaces-list-ops.ts): the
// Tenant's list in GitHub's shape, one person's, its pages, and nothing in it that opens one.
import { describe, expect, it } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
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
