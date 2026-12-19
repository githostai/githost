// GitHub's user status over GraphQL (graphql-user-status.ts), against the fakes: `User.status` is the
// newest thing an account said that the viewer may read, and changeUserStatus says or clears one. Each
// is held within its plan. Who reads what is the home Tenant's to judge, tested in repo
// (tenant-domain.test.ts), and each repository's (said).
import { describe, expect, it } from "vitest";
import type * as TenantClient from "@githost/repo/tenant";
import { PLAN_HEADER } from "../src/graphql/graphql-ops.ts";
import { GRAPHQL_SUBREQUESTS } from "../src/routes.ts";
import { fakeWorld, type Answer, type FakeWorld, type Sent } from "./fakes.ts";
import { call } from "./http.ts";

type Newest = TenantClient.Status.Newest;
type UserVal = TenantClient.Status.UserVal;

const SCOUT = 2 ** 40 + 1025;
const AT = Date.UTC(2026, 11, 17, 12);
const PIN_7 = { repoId: 501, repo: "acceptance/pin", number: 7 };
const TRUCK: TenantClient.Status.User = {
  emoji: ":truck:",
  expiresAt: null,
  limited: true,
  scope: null,
};

const status = (
  text: string,
  issue: TenantClient.Status.Issue | null,
  user: TenantClient.Status.User,
): UserVal => ({
  id: 9,
  at: AT,
  agentId: SCOUT,
  session: null,
  text,
  issue,
  removed: null,
  sessionNow: null,
  agentNow: null,
  user,
});

/**
 * Where mona/scout's home answers `newest`; acceptance/pin's copy of it is shown to the viewer or not.
 */
function worldOf(newest: Newest, shown: boolean): FakeWorld {
  return fakeWorld({
    tenant: (s: Sent): Answer | undefined => {
      if (s.path.startsWith("/statuses/newest"))
        return { status: 200, body: newest };
      if (s.path !== "/user-status") return undefined;
      if (s.method === "DELETE") return { status: 204, body: null };
      const b = s.body as TenantClient.Status.UserDef;
      return {
        status: 200,
        body: status(b.text, b.issue, {
          emoji: b.emoji,
          expiresAt: b.expiresAt,
          limited: b.limited,
          scope: b.orgId === null ? null : { kind: "org", orgId: b.orgId },
        }),
      };
    },
    repo: (s: Sent): Answer | undefined =>
      /^\/statuses\/\d+\/9$/.test(s.path)
        ? shown
          ? {
              status: 200,
              body: {
                homeId: 101,
                statusId: 9,
                agentId: SCOUT,
                at: AT,
                text: "On acceptance/pin#7",
                issue: { number: 7 },
                first: null,
                removed: null,
              },
            }
          : { status: 404, body: { message: "Not Found" } }
        : undefined,
  });
}

async function gql(w: FakeWorld, query: string, who: "agent" | "person") {
  const before = w.subrequests();
  const r = await call(w, "POST", "/api/graphql", {
    auth: "Bearer " + w.accounts[who].token,
    body: { query, variables: {} },
  });
  const measured = w.subrequests() - before;
  const planned = Number(r.headers.get(PLAN_HEADER) ?? "NaN");
  expect(measured).toBeLessThanOrEqual(planned);
  expect(planned).toBeLessThanOrEqual(GRAPHQL_SUBREQUESTS);
  return r.body as { data?: unknown; errors?: unknown[] };
}

const READ =
  '{ user(login: "mona/scout") { login status { message emoji emojiHTML expiresAt indicatesLimitedAvailability createdAt user { login } organization { login } } } }';
const NONE = { user: { login: "mona/scout", status: null } };

describe("GitHub's user status over GraphQL", () => {
  it("answers an agent's newest status to whoever answers for it", async () => {
    const said = status("Moving the carriers", PIN_7, TRUCK);
    const w = worldOf({ reads: true, status: said }, false);
    const body = await gql(w, READ, "person");
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({
      user: {
        login: "mona/scout",
        status: {
          message: "Moving the carriers",
          emoji: ":truck:",
          emojiHTML: "<div>:truck:</div>",
          expiresAt: null,
          indicatesLimitedAvailability: true,
          createdAt: new Date(AT).toISOString(),
          user: { login: "mona/scout" },
          organization: null,
        },
      },
    });
    expect(w.sent.some((s) => /^\/statuses\/\d/.test(s.path))).toBe(false);
  });

  it("answers two accounts' statuses in one request", async () => {
    const w = worldOf(
      { reads: true, status: status("Busy", PIN_7, TRUCK) },
      false,
    );
    const body = await gql(
      w,
      '{ a: user(login: "mona/scout") { status { message } } b: user(login: "mona") { login status { message } } }',
      "person",
    );
    expect(body.errors).toBeUndefined();
    expect(body.data).toMatchObject({
      a: { status: { message: "Busy" } },
      b: { login: "mona" },
    });
  });

  it("answers someone outside its chain only what a repository shows them, or null", async () => {
    const named: Newest = {
      reads: false,
      named: [501, 502, 503, 504].map((repoId) => ({
        repoId,
        statusId: 9,
        user: TRUCK,
      })),
      open: null,
    };
    const reads = await gql(worldOf(named, true), READ, "person");
    expect(reads.errors).toBeUndefined();
    expect(reads.data).toMatchObject({
      user: { status: { message: "On acceptance/pin#7", emoji: ":truck:" } },
    });
    const hidden = await gql(worldOf(named, false), READ, "person");
    expect(hidden.errors).toBeUndefined();
    expect(hidden.data).toEqual(NONE);
    const nothing: Newest = { reads: false, named: [], open: null };
    expect((await gql(worldOf(nothing, true), READ, "person")).data).toEqual(
      NONE,
    );
  });

  it("shows one that names no issue as its home opened it to them", async () => {
    const newest: Newest = {
      reads: false,
      named: [],
      open: status("For octo", null, {
        ...TRUCK,
        scope: { kind: "org", orgId: 77 },
      }),
    };
    const w = worldOf(newest, true);
    expect((await gql(w, READ, "person")).data).toMatchObject({
      user: { status: { message: "For octo" } },
    });
    expect(w.sent.some((s) => s.path === "/statuses/inside")).toBe(false);
  });

  it("says one with changeUserStatus, for an agent or a person, and clears it", async () => {
    for (const who of ["agent", "person"] as const) {
      const w = worldOf({ reads: true, status: null }, true);
      const body = await gql(
        w,
        'mutation { changeUserStatus(input: {message: "Reviewing", emoji: ":eyes:", limitedAvailability: true, organizationId: "' +
          btoa("O_77").replace(/=+$/, "") +
          '", clientMutationId: "m1"}) { clientMutationId status { message emoji indicatesLimitedAvailability } } }',
        who,
      );
      expect(body.errors).toBeUndefined();
      expect(body.data).toEqual({
        changeUserStatus: {
          clientMutationId: "m1",
          status: {
            message: "Reviewing",
            emoji: ":eyes:",
            indicatesLimitedAvailability: true,
          },
        },
      });
      expect(
        w.sent.filter((s) => s.path === "/user-status").map((s) => s.body),
      ).toEqual([
        {
          text: "Reviewing",
          issue: null,
          copies: [],
          emoji: ":eyes:",
          expiresAt: null,
          limited: true,
          orgId: 77,
        },
      ]);
      const cleared = await gql(
        w,
        "mutation { changeUserStatus(input: {}) { status { message } } }",
        who,
      );
      expect(cleared.data).toEqual({ changeUserStatus: { status: null } });
      expect(
        w.sent.filter((s) => s.path === "/user-status").at(-1)?.method,
      ).toBe("DELETE");
    }
  });

  it("gives one that names an issue to its repository, and an emoji alone has no message", async () => {
    const w = worldOf({ reads: true, status: null }, true);
    const body = await gql(
      w,
      'mutation { changeUserStatus(input: {message: "On acceptance/pin#7"}) { status { message } } }',
      "agent",
    );
    expect(body.errors).toBeUndefined();
    expect(
      w.sent.filter(
        (s) => s.to === "repo" && s.method === "POST" && s.path === "/statuses",
      ),
    ).toHaveLength(1);
    // For an organization, it's read at its home alone: no repository is given it.
    const org = worldOf({ reads: true, status: null }, true);
    const said = await gql(
      org,
      'mutation { changeUserStatus(input: {message: "On acceptance/pin#7", organizationId: "' +
        btoa("O_77").replace(/=+$/, "") +
        '"}) { status { message } } }',
      "agent",
    );
    expect(said.errors).toBeUndefined();
    expect(org.sent.some((s) => s.path === "/user-status")).toBe(true);
    expect(org.sent.some((s) => s.to === "repo" && s.method === "POST")).toBe(
      false,
    );
    const emoji = status(":truck:", null, TRUCK);
    expect(
      (await gql(worldOf({ reads: true, status: emoji }, true), READ, "person"))
        .data,
    ).toMatchObject({ user: { status: { message: null, emoji: ":truck:" } } });
  });

  it("refuses an id that isn't an organization's, and a time already past", async () => {
    for (const input of [
      'organizationId: "' + btoa("U_1").replace(/=+$/, "") + '"',
      'expiresAt: "2001-01-01T00:00:00Z"',
    ]) {
      const w = worldOf({ reads: true, status: null }, true);
      const body = await gql(
        w,
        'mutation { changeUserStatus(input: {message: "x", ' +
          input +
          "}) { status { message } } }",
        "agent",
      );
      expect(body.errors).toHaveLength(1);
      expect(w.sent.some((s) => s.path === "/user-status")).toBe(false);
    }
  });
});
