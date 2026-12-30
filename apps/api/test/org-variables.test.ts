// An organization's Actions variables over REST (src/rest/org-variables-ops.ts), as `gh variable --org`
// asks: auth decides, and the organization's keys object for Actions answers on auth's claim.
import { beforeEach, describe, expect, it } from "vitest";
import { carriedClaim, fakeWorld } from "./fakes.ts";
import { call } from "./http.ts";

/** The claim auth hands back for the keys object: made for each test, as one lasts a minute. */
let CLAIM = "";
beforeEach(async () => {
  CLAIM = await carriedClaim("auth", "codespaces", 1);
});
const BASE = "/api/v3/orgs/octo-org/actions/variables";
const variable = (name: string, visibility: string) => ({
  name,
  value: "v",
  visibility,
  createdAt: 1000,
  updatedAt: 2000,
});

const world = () =>
  fakeWorld({
    account: (s) =>
      s.path === "/codespaces/claim"
        ? { status: 200, body: { token: CLAIM, by: 101 } }
        : undefined,
    keys: (s) =>
      s.method === "GET"
        ? {
            status: 200,
            body: s.path.startsWith("/org-variables/variables/")
              ? variable("A", "all")
              : {
                  totalCount: 2,
                  variables: [variable("A", "all"), variable("B", "selected")],
                },
          }
        : { status: s.method === "POST" ? 201 : 204, body: null },
  });

describe("an organization's Actions variables over REST", () => {
  it("lists them in GitHub's shape, with a link to the repositories of one that selects them", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const r = await call(w, "GET", BASE + "?per_page=100", { auth });
    expect(r.status).toBe(200);
    const dates = {
      created_at: "1970-01-01T00:00:01Z",
      updated_at: "1970-01-01T00:00:02Z",
    };
    expect(r.body).toEqual({
      total_count: 2,
      variables: [
        { name: "A", value: "v", visibility: "all", ...dates },
        {
          name: "B",
          value: "v",
          visibility: "selected",
          selected_repositories_url: expect.stringMatching(
            /\/api\/v3\/orgs\/octo-org\/actions\/variables\/B\/repositories$/,
          ) as string,
          ...dates,
        },
      ],
    });
    const asked = w.sent.filter((s) => s.to === "keys");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.name).toMatch(/^o[1-9]\d*$/);
    expect(asked[0]?.authorization).toBe("Bearer " + CLAIM);
  });

  it("creates, updates and deletes, with GitHub's statuses", async () => {
    const w = world();
    const auth = "Bearer " + w.accounts.person.token;
    const body = { name: "A", value: "v", visibility: "private" };
    const made = await call(w, "POST", BASE, { auth, body });
    expect([made.status, made.body]).toEqual([201, {}]);
    expect(w.sent.find((s) => s.to === "keys")?.body).toEqual(body);
    expect(
      (await call(w, "PATCH", BASE + "/A", { auth, body: { value: "w" } }))
        .status,
    ).toBe(204);
    expect((await call(w, "DELETE", BASE + "/A", { auth })).status).toBe(204);
    for (const bad of [
      { ...body, visibility: "everyone" },
      { ...body, value: 3 },
      { ...body, selected_repository_ids: "1" },
    ])
      expect((await call(w, "POST", BASE, { auth, body: bad })).status).toBe(
        422,
      );
    expect((await call(w, "PUT", BASE + "/A", { auth, body })).status).toBe(
      405,
    );
  });
});
