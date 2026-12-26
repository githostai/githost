// One answer for a repository the caller can't see and for a name nothing has (rest/unseen.ts), on
// every route under a repository's path, whoever asks. The fakes answer some routes without asking who
// may, as no Domain does, so what's held here is each refusal; what a real instance answers each route
// is tests/system/repository-access.test.ts's.
import { sealExpiry } from "@githost/lib/claims";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES, apiMaxSubrequests } from "../src/routes.ts";
import { fakeWorld, type Sent } from "./fakes.ts";
import { call, type CallAnswer } from "./http.ts";

const ROUTES = API_ROUTES.filter((r) =>
  /^\/api\/(v3\/)?repos\/:owner\/:repo(\/|$)/.test(r.path),
);
const HERE = "acceptance/pin";
const NOWHERE = "acceptance/nowhere";

const at = (path: string, repo: string): string =>
  path
    .replace(":owner/:repo", repo)
    .replace(/\*\w+/g, "README.md")
    .replace(/:\w+(\([^)]*\))?/g, "1");

/** What an answer says, but for the request's own count of its limit. */
const said = (r: CallAnswer, repo: string): unknown => ({
  status: r.status,
  body: JSON.stringify(r.body).replaceAll(repo, "REPO"),
  headers: [...r.headers].filter(([name]) => !name.startsWith("x-ratelimit")),
});

const refused = (r: CallAnswer): boolean => r.status >= 400 && r.status < 500;

describe("a repository the caller can't see", () => {
  it("is refused as a name nothing has is, on every route", async () => {
    const told: string[] = [];
    let held = 0;
    for (const { method, path } of ROUTES)
      for (const body of method === "GET" ? [undefined] : [{}, { name: 1 }]) {
        const ask = async (repo: string): Promise<CallAnswer> => {
          const w = fakeWorld({ hidden: true });
          return await call(w, method, at(path, repo), {
            auth: "Bearer " + w.accounts.person.token,
            body,
          });
        };
        const there = await ask(HERE);
        if (!refused(there)) continue;
        held++;
        const none = await ask(NOWHERE);
        if (
          JSON.stringify(said(there, HERE)) !==
          JSON.stringify(said(none, NOWHERE))
        )
          told.push(
            `${method} ${path}: ${JSON.stringify(there.body)}, for no repository ${JSON.stringify(none.body)}`,
          );
      }
    expect(told).toEqual([]);
    expect(held).toBeGreaterThan(ROUTES.length / 2);
  });

  const invalid = async (
    o: Parameters<typeof fakeWorld>[0],
  ): Promise<{ r: CallAnswer; sent: readonly Sent[]; made: number }> => {
    const w = fakeWorld(o);
    const r = await call(w, "POST", `/api/v3/repos/${HERE}/rulesets`, {
      auth: "Bearer " + w.accounts.person.token,
      body: {},
    });
    return { r, sent: w.sent, made: w.subrequests() };
  };

  it("keeps a route's own refusal for who sees it, charged once and within the bound", async () => {
    const { r, sent, made } = await invalid({});
    expect(r.status).toBe(422);
    expect(sent.filter((s) => s.path === "/" && s.to === "repo")).toHaveLength(
      1,
    );
    expect(
      sent.filter((s) => /^\/rate\/charge|verify/.test(s.path)).length,
    ).toBeLessThanOrEqual(1);
    expect(made).toBeLessThanOrEqual(apiMaxSubrequests());
  });

  it("is never told the route's refusal when asking who sees it fails", async () => {
    const { r } = await invalid({
      repo: (s) =>
        s.path === "/" && s.method === "GET"
          ? { status: 503, body: { type: "unavailable", message: "x" } }
          : undefined,
    });
    expect(r.status).toBeGreaterThanOrEqual(500);
  });

  it("answers a slow request as a quick one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ask = async (repo: string): Promise<CallAnswer> => {
      const w = fakeWorld({
        hidden: true,
        service: () => {
          vi.setSystemTime(Date.now() + 10 * 60_000);
          return { status: 422, body: { error: "no" } };
        },
        // As a Repo object does: a seal past its end is refused before anything else.
        repo: (s) =>
          (sealExpiry(s.authorization?.replace(/^Bearer /, "") ?? "") ?? 0) <
          Date.now()
            ? {
                status: 401,
                body: { type: "claims-expired", message: "expired" },
              }
            : undefined,
      });
      const id = "00000000-0000-4000-8000-000000000001";
      return await call(
        w,
        "POST",
        `/api/repos/${repo}/imports/${id}/complete`,
        { auth: "Bearer " + w.accounts.person.token, body: { parts: [] } },
      );
    };
    const there = await ask(HERE);
    expect(there.status).toBe(404);
    expect(said(there, HERE)).toEqual(said(await ask(NOWHERE), NOWHERE));
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
