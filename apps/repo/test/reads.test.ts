// The merged reads in repo's service scope, end to end in the Workers runtime: real Tenants for the
// reads fixtures' world (member reads org's private ledger), the root reading member's home for its
// sources, and the child (in this same call, as handleRepoService runs it without ctx.exports)
// pulling each source on member's seal.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import type * as Reads from "../src/reads/reads.ts";
import * as DirectoryOps from "../src/tenant/directory/directory-ops.ts";
import type * as Directory from "../src/tenant/directory/directory.ts";
import * as ReviewsOps from "../src/tenant/reviews/reviews-ops.ts";
import type * as Feed from "../src/tenant/feed/feed.ts";
import type * as Reviews from "../src/tenant/reviews/reviews.ts";
import type * as Tenant from "../src/tenant/tenant.ts";
import * as Merge from "../src/reads/reads-merge.ts";
import * as Position from "../src/reads/reads-position.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Listing from "../src/tenant/listing/listing.ts";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import { declared, rowsOf } from "./rows-of.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import { reads } from "@githost/directory/d1";
import { indexFacts, type RepoFacts } from "@githost/directory/facts";
import { FACTS_MIGRATIONS } from "@githost/directory/schema";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { handleRepoService } from "../src/service.ts";
import {
  addAccount,
  addRepo as addDirectoryRepo,
  applyDirectory,
  placeRepo,
} from "./directory.ts";
import { expectFixtureAnswer } from "./domain-replay.ts";
import { ACCOUNTS as A, REPOS } from "./fixtures/fixture.ts";
import { READS_FIXTURES as F } from "./fixtures/reads.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import type * as Outcomes from "../src/tenant/outcomes/outcomes.ts";
import * as OutcomesOps from "../src/tenant/outcomes/outcomes-ops.ts";
import { PLAIN_FACTS } from "./fixtures/facts.ts";

const LOGINS = { person: "mona", org: "kiosk-co", member: "lisa" } as const;
type Who = keyof typeof LOGINS;

function user(who: Who): Principal {
  return {
    kind: "user",
    id: A[who],
    login: LOGINS[who],
    owner: null,
    chain: [],
    token: null,
    credential: { kind: "signed-in" },
    session: null,
    grantVersion: null,
  };
}

const principalSeal = (who: Who): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: user(who) });

/** A front's `reads` claim on `who`'s seal (api here: the tests hold api's ring). */
async function readsClaim(who: Who): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "reads", on: await principalSeal(who) },
  });
}

const authClaim = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const repoClaim = (purpose: string): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

async function tenant(
  id: number,
  method: string,
  path: string,
  token: string,
  body: unknown = null,
): Promise<unknown> {
  const res = await env.TenantDomain.getByName("t" + String(id)).fetch(
    "https://tenant.local" + path,
    {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    },
  );
  const text = await res.text();
  if (res.status >= 300)
    throw new Error(
      method + " " + path + " → " + String(res.status) + " " + text,
    );
  return text === "" ? null : JSON.parse(text);
}

async function deliver(
  id: number,
  stream: Ingest.StreamRef,
  events: readonly Ingest.StreamEvent[],
): Promise<void> {
  const token =
    stream.kind === "repo"
      ? await repoClaim("replication")
      : await authClaim("replication");
  await tenant(id, "POST", "/replication/deliver", token, { stream, events });
}

function created(who: Who, kind: "User" | "Organization"): Ingest.StreamEvent {
  return {
    type: "account/created",
    seq: 1,
    at: 0,
    accountId: A[who],
    login: LOGINS[who],
    kind,
    ownerId: null,
    name: LOGINS[who],
  };
}

async function addRepo(
  tenantId: number,
  repoId: number,
  name: string,
  visibility: "public" | "private" | "internal",
): Promise<void> {
  await placeRepo(env.directory, repoId, tenantId);
  await deliver(tenantId, { kind: "repo", id: repoId }, [
    {
      type: "repo/created",
      seq: 1,
      at: 0,
      repoId,
      name,
      ownerId: tenantId,
      visibility,
    },
  ]);
}

/** The reads fixtures' world: person owns org, whose private ledger member reads as a member. */
async function buildWorld(): Promise<void> {
  const del = await authClaim("delete");
  for (const id of [A.person, A.org, A.member])
    await tenant(id, "DELETE", "/", del);
  const construct = await authClaim("construct");
  await tenant(A.person, "POST", "/", construct, {
    tenantId: A.person,
    kind: "User",
    firstOwner: null,
  });
  await tenant(A.member, "POST", "/", construct, {
    tenantId: A.member,
    kind: "User",
    firstOwner: null,
  });
  await tenant(A.org, "POST", "/", construct, {
    tenantId: A.org,
    kind: "Organization",
    firstOwner: A.person,
  });
  await deliver(A.person, { kind: "account", id: A.person }, [
    created("person", "User"),
  ]);
  await deliver(A.member, { kind: "account", id: A.member }, [
    created("member", "User"),
  ]);
  await deliver(A.org, { kind: "account", id: A.org }, [
    created("org", "Organization"),
  ]);
  await addRepo(A.person, REPOS.personRepo, "kiosk", "public");
  await addRepo(A.org, REPOS.orgRepo, "ledger", "private");
  const person = await principalSeal("person");
  await tenant(A.org, "PUT", "/reach/base", person, { base: "read" });
  await tenant(A.org, "POST", "/reach/invitations", person, {
    kind: "org",
    repoId: null,
    inviteeId: A.member,
    role: "member",
  });
  await tenant(
    A.org,
    "POST",
    "/reach/invitations/1/accept",
    await principalSeal("member"),
  );
  // The org tells member's home it's a source through its queue: run it now.
  await runInDurableObject(
    env.TenantDomain.getByName("t" + String(A.org)),
    async (instance: TenantDomain, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
      await instance.alarm();
    },
  );
}

async function service(
  method: "GET" | "POST",
  path: string,
  token: string,
  body: unknown = null,
): Promise<Response> {
  return handleRepoService(
    new Request("https://repo.local" + path, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(body === null ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
}

async function readRepos(
  who: Who,
  q: string,
): Promise<{ names: string[]; cursor: string | null }> {
  const res = await service("GET", "/reads/repos" + q, await readsClaim(who));
  expect(res.status).toBe(200);
  const a = await res.json<Reads.ReposAnswer>();
  return { names: a.repos.map((r) => r.name), cursor: a.cursor };
}

describe("the merged reads", () => {
  beforeEach(buildWorld);

  it("answers the fixture: member's repositories, merged with the org's", async () => {
    await expectFixtureAnswer(
      F.webReadsAMembersRepositories,
      await service(
        "GET",
        F.webReadsAMembersRepositories.path,
        await readsClaim("member"),
      ),
    );
  });

  it("pages across sources in name order, nothing skipped or repeated", async () => {
    await addRepo(A.member, 601, "notes", "public");
    await addRepo(A.org, 602, "zeta", "private");
    await addRepo(A.org, 603, "abacus", "private");
    expect((await readRepos("member", "?limit=30")).names).toEqual([
      "abacus",
      "ledger",
      "notes",
      "zeta",
    ]);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await readRepos(
        "member",
        "?limit=1" + (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...page.names);
      cursor = page.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(["abacus", "ledger", "notes", "zeta"]);
    // The same pages by their numbers, and a cursor after one that goes on from it.
    const second = await readRepos("member", "?limit=2&skip=1");
    expect(second.names).toEqual(["ledger", "notes"]);
    const after = "?limit=2&cursor=" + String(second.cursor);
    expect((await readRepos("member", after)).names).toEqual(["zeta"]);
    expect(await readRepos("member", "?limit=2&skip=4")).toMatchObject({
      names: [],
      cursor: null,
    });
  });

  it("keeps the list to public or private repositories, and to owners by what the reader is to them", async () => {
    await addRepo(A.member, 601, "notes", "public");
    await addRepo(A.member, 602, "diary", "private");
    await addRepo(A.org, 603, "zeta", "public");
    const names = async (q: string): Promise<string[]> =>
      (await readRepos("member", "?limit=30" + q)).names;
    expect(await names("")).toEqual(["diary", "ledger", "notes", "zeta"]);
    expect(await names("&privacy=public")).toEqual(["notes", "zeta"]);
    expect(await names("&privacy=private")).toEqual(["diary", "ledger"]);
    expect(await names("&affiliations=owner")).toEqual(["diary", "notes"]);
    expect(await names("&affiliations=organization_member")).toEqual([
      "ledger",
      "zeta",
    ]);
    expect(await names("&affiliations=collaborator")).toEqual([]);
    expect(await names("&affiliations=owner,organization_member")).toEqual([
      "diary",
      "ledger",
      "notes",
      "zeta",
    ]);
    expect(await names("&affiliations=owner&privacy=private")).toEqual([
      "diary",
    ]);
    for (const bad of ["affiliations=boss", "privacy=secret"])
      expect(
        (
          await service(
            "GET",
            "/reads/repos?" + bad,
            await readsClaim("member"),
          )
        ).status,
      ).toBe(400);
  });

  it("reads a repository somebody was given as its collaborator, and not as a member", async () => {
    const person = await principalSeal("person");
    await tenant(A.person, "POST", "/reach/invitations", person, {
      kind: "repo",
      repoId: REPOS.personRepo,
      inviteeId: A.member,
      role: "write",
    });
    await tenant(
      A.person,
      "POST",
      "/reach/invitations/1/accept",
      await principalSeal("member"),
    );
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.person)),
      async (instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
      },
    );
    const names = async (q: string): Promise<string[]> =>
      (await readRepos("member", "?limit=30" + q)).names;
    expect(await names("")).toEqual(["kiosk", "ledger"]);
    expect(await names("&affiliations=collaborator")).toEqual(["kiosk"]);
    expect(await names("&affiliations=organization_member")).toEqual([
      "ledger",
    ]);
  });

  it("carries a source's sealed cursor past rows the reader can't see, and never their names", async () => {
    const person = await principalSeal("person");
    await tenant(A.org, "PUT", "/reach/base", person, { base: null });
    await addRepo(A.org, 602, "zz-open", "public");
    // 2,100 private repositories member can't see, between ledger and zz-open by name: the org's
    // scan stops among them.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.org)),
      (_instance: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100) " +
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at) " +
            "SELECT 10000 + i, 'hidden-' || printf('%04d', i), ?, 'private', 0, 0 FROM n",
          A.org,
        );
      },
    );
    const first = await readRepos("member", "?limit=30");
    expect(first.names).toEqual([]);
    expect(first.cursor).not.toBeNull();
    const cursor = first.cursor ?? "";
    const positions = atob(
      cursor.slice(3).replaceAll("-", "+").replaceAll("_", "/"),
    );
    expect(positions).toContain("s1.");
    expect(positions).not.toContain("hidden");
    expect(positions).not.toMatch(/1[01]\d{3}/);
    const next = await readRepos("member", "?limit=30&cursor=" + cursor);
    expect(next.names).toEqual(["zz-open"]);
    expect(next.cursor).toBeNull();
    // Counting stops where the scan does, so a numbered page is refused rather than empty.
    const counted = await service(
      "GET",
      "/reads/repos?limit=30&skip=30",
      await readsClaim("member"),
    );
    expect(counted.status).toBe(422);
    // Another reader can't resume from member's cursor: the org refuses it, and the merge reads
    // on without that source, as it would one that failed.
    const theirs = await readRepos("person", "?limit=30&cursor=" + cursor);
    expect(theirs.names.filter((n) => n.startsWith("hidden-"))).toEqual([]);
    expect(theirs.names).not.toContain("zz-open");
  });

  it("pages across sources by last update, newest first, for a reader's recent repositories", async () => {
    const updated = async (
      tenantId: number,
      repoId: number,
      updatedAt: number,
    ): Promise<void> => {
      await deliver(tenantId, { kind: "repo", id: repoId }, [
        {
          type: "repo/facts",
          ...PLAIN_FACTS,
          seq: 2,
          at: updatedAt,
          repoId,
          description: null,
          defaultBranch: "main",
          parentId: null,
          updatedAt,
          pushedAt: null,
          lastPush: null,
          refs: 0,
          openPulls: 0,
        },
      ]);
    };
    await addRepo(A.member, 601, "notes", "public");
    await addRepo(A.org, 602, "zeta", "private");
    await updated(A.member, 601, 300);
    await updated(A.org, 602, 500);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await readRepos(
        "member",
        "?sort=updated&limit=1" + (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...page.names);
      cursor = page.cursor;
      if (cursor === null) break;
    }
    // ledger was never updated past its creation, so it's oldest.
    expect(seen).toEqual(["zeta", "notes", "ledger"]);
    // Each order pages backward too, across the same sources.
    const pagedAll = async (order: string): Promise<string[]> => {
      const names: string[] = [];
      let at: string | null = null;
      for (let i = 0; i < 10; i++) {
        const page = await readRepos(
          "member",
          "?" + order + "&limit=1" + (at === null ? "" : "&cursor=" + at),
        );
        names.push(...page.names);
        at = page.cursor;
        if (at === null) break;
      }
      return names;
    };
    expect(await pagedAll("sort=updated&direction=asc")).toEqual([
      "ledger",
      "notes",
      "zeta",
    ]);
    expect(await pagedAll("sort=name&direction=desc")).toEqual([
      "zeta",
      "notes",
      "ledger",
    ]);
    expect(await pagedAll("sort=created")).toHaveLength(3);
    const bad = await service(
      "GET",
      "/reads/repos?sort=stars",
      await readsClaim("member"),
    );
    expect(bad.status).toBe(400);
  });

  it("pages across sources by last push, newest first, a repository never pushed last", async () => {
    const pushed = async (
      tenantId: number,
      repoId: number,
      pushedAt: number,
    ): Promise<void> => {
      await deliver(tenantId, { kind: "repo", id: repoId }, [
        {
          type: "repo/facts",
          ...PLAIN_FACTS,
          seq: 2,
          at: pushedAt,
          repoId,
          description: null,
          defaultBranch: "main",
          parentId: null,
          updatedAt: 1,
          pushedAt,
          lastPush: { accountId: A.member, ref: "refs/heads/main" },
          refs: 1,
          openPulls: 0,
        },
      ]);
    };
    await addRepo(A.member, 601, "notes", "public");
    await addRepo(A.org, 602, "zeta", "private");
    await pushed(A.member, 601, 700);
    await pushed(A.org, 602, 400);
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const page = await readRepos(
        "member",
        "?sort=pushed&limit=1" + (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...page.names);
      cursor = page.cursor;
      if (cursor === null) break;
    }
    // ledger was never pushed: last.
    expect(seen).toEqual(["notes", "zeta", "ledger"]);
    const all = await service(
      "GET",
      "/reads/repos?sort=pushed",
      await readsClaim("member"),
    );
    const a = await all.json<Reads.ReposAnswer>();
    expect(a.repos[0]).toMatchObject({
      name: "notes",
      pushedAt: 700,
      lastPush: { accountId: A.member, ref: "refs/heads/main" },
      refs: 1,
    });
  });

  it("reads the home and the org its reader founded, a source since the org's construction", async () => {
    expect((await readRepos("person", "")).names).toEqual(["kiosk", "ledger"]);
  });

  it("says how many sources it left out past 16, and nothing when it read them all", async () => {
    const answer = async (): Promise<Reads.ReposAnswer> => {
      const res = await service(
        "GET",
        "/reads/repos?limit=30",
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return res.json<Reads.ReposAnswer>();
    };
    expect(await answer()).not.toHaveProperty("omitted");
    // 16 more Tenants member reads, after the org by id: home, org and 14 of them are read.
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.member)),
      (_: TenantDomain, state: DurableObjectState) => {
        for (let i = 0; i < 16; i++)
          state.storage.sql.exec(
            "INSERT INTO sources (account_id, source_id, role) VALUES (?, ?, 'member')",
            A.member,
            950_000 + i,
          );
      },
    );
    const cut = await answer();
    expect(cut.omitted).toBe(2);
    expect(cut.repos.map((r) => r.name)).toEqual(["ledger"]);
  });

  it("answers reviews merged, and refuses a filter it doesn't know", async () => {
    const res = await service(
      "GET",
      "/reads/reviews?filter=all&state=open",
      await readsClaim("member"),
    );
    expect(await res.json()).toEqual({ reviews: [], cursor: null });
    const bad = await service(
      "GET",
      "/reads/reviews?filter=everyone",
      await readsClaim("member"),
    );
    expect(bad.status).toBe(400);
    const one = await service(
      "GET",
      "/reads/reviews?filter=all&repoId=" + String(REPOS.orgRepo),
      await readsClaim("member"),
    );
    expect(await one.json()).toEqual({ reviews: [], cursor: null });
    const badRepo = await service(
      "GET",
      "/reads/reviews?repoId=x",
      await readsClaim("member"),
    );
    expect(badRepo.status).toBe(400);
  });

  it("searches issue and pull request titles across sources, and in one repository", async () => {
    const upsert = (
      repoId: number,
      number: number,
      title: string,
      updatedAt: number,
    ): Ingest.StreamEvent => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      text: { body: "", comments: "" },
      seq: number + 1,
      at: updatedAt,
      entry: {
        repoId,
        number,
        kind: "issue",
        state: "open",
        title,
        authorId: A.person,
        authorRelation: "none",
        blocked: false,
        blocking: false,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        milestone: null,
        createdAt: 0,
        closedAt: null,
        mergedAt: null,
        queue: null,
        updatedAt,
        comments: 0,
        pull: null,
      },
    });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      upsert(REPOS.orgRepo, 1, "Login fails", 100),
      upsert(REPOS.orgRepo, 2, "Faster merges", 200),
    ]);
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [
      upsert(601, 1, "Remember the login", 300),
    ]);
    const search = async (q: string): Promise<[number, number][]> => {
      const res = await service(
        "GET",
        "/reads/reviews?filter=all&state=all&" + q,
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return (await res.json<Reads.ReviewsAnswer>()).reviews.map((r) => [
        r.repoId,
        r.number,
      ]);
    };
    expect(await search("q=login")).toEqual([
      [601, 1],
      [REPOS.orgRepo, 1],
    ]);
    expect(await search("q=login&repoId=" + String(REPOS.orgRepo))).toEqual([
      [REPOS.orgRepo, 1],
    ]);
    // A search's qualifiers reach every source, and a first page's count sums theirs.
    const counted = async (q: string) =>
      (
        await (
          await service(
            "GET",
            "/reads/reviews?filter=all&state=all&count=1&" + q,
            await readsClaim("member"),
          )
        ).json<Reads.ReviewsAnswer>()
      ).total;
    expect(await counted("q=login&limit=1")).toEqual({
      count: 2,
      capped: false,
    });
    expect(await search("updated=150..")).toEqual([
      [601, 1],
      [REPOS.orgRepo, 2],
    ]);
    expect(await counted("authorId=" + String(A.member))).toEqual({
      count: 0,
      capped: false,
    });
    // user: or org: an owner whose own Tenant the reader has reads that Tenant alone (#669): the
    // others hold none of its repositories, and walking them would only stop short.
    const owned = await service(
      "GET",
      "/reads/reviews?filter=all&state=all&limit=1&ownerId=" + String(A.org),
      await readsClaim("member"),
    );
    const page = await owned.json<Reads.ReviewsAnswer>();
    expect(page.reviews.map((r) => [r.repoId, r.number])).toEqual([
      [REPOS.orgRepo, 2],
    ]);
    expect([...Merge.decodeCursor(page.cursor).keys()]).toEqual([A.org]);
    expect(page).not.toHaveProperty("incomplete");
    expect(await search("ownerId=" + String(A.member))).toEqual([[601, 1]]);
    expect(
      (
        await service(
          "GET",
          "/reads/reviews?draft=maybe",
          await readsClaim("member"),
        )
      ).status,
    ).toBe(400);
    const long = await service(
      "GET",
      "/reads/reviews?q=" + "x".repeat(257),
      await readsClaim("member"),
    );
    expect(long.status).toBe(400);
  });

  it("reads one repository's reviews where it lives, for a stranger and a reader outside it too", async () => {
    const issue = (
      repoId: number,
      number: number,
      updatedAt: number,
    ): Ingest.StreamEvent => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      text: { body: "", comments: "" },
      seq: number + 1,
      at: updatedAt,
      entry: {
        repoId,
        number,
        kind: "issue",
        state: "open",
        title: "Issue " + String(number),
        authorId: A.person,
        authorRelation: "none",
        blocked: false,
        blocking: false,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        milestone: null,
        createdAt: 0,
        closedAt: null,
        mergedAt: null,
        queue: null,
        updatedAt,
        comments: 0,
        pull: null,
      },
    });
    await deliver(A.person, { kind: "repo", id: REPOS.personRepo }, [
      issue(REPOS.personRepo, 1, 100),
      issue(REPOS.personRepo, 2, 200),
    ]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      issue(REPOS.orgRepo, 1, 300),
    ]);
    const stranger = (): Promise<string> =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "reads", anonymous: true },
      });
    const read = async (
      token: string,
      q: string,
    ): Promise<Reads.ReviewsAnswer> => {
      const res = await service("GET", "/reads/reviews?" + q, token);
      expect(res.status).toBe(200);
      return res.json<Reads.ReviewsAnswer>();
    };
    const numbers = (a: Reads.ReviewsAnswer): number[] =>
      a.reviews.map((r) => r.number);
    const kiosk = "state=all&repoId=" + String(REPOS.personRepo);
    // member isn't in kiosk's Tenant's sources: it reads kiosk because kiosk is public.
    expect(numbers(await read(await readsClaim("member"), kiosk))).toEqual([
      2, 1,
    ]);
    expect(numbers(await read(await stranger(), kiosk))).toEqual([2, 1]);
    // A page at a time, with a count on the first.
    const first = await read(await stranger(), kiosk + "&limit=1&count=1");
    expect(numbers(first)).toEqual([2]);
    expect(first.total).toEqual({ count: 2, capped: false });
    expect(first.cursor).not.toBeNull();
    const second = await read(
      await stranger(),
      kiosk + "&limit=1&cursor=" + String(first.cursor),
    );
    expect(numbers(second)).toEqual([1]);
    const third =
      second.cursor === null
        ? { reviews: [], cursor: null }
        : await read(
            await stranger(),
            kiosk + "&limit=1&cursor=" + second.cursor,
          );
    expect(third).toEqual({ reviews: [], cursor: null });
    // The private ledger: its member reads it, a stranger reads nothing, as if it weren't there.
    const ledger = "state=all&repoId=" + String(REPOS.orgRepo);
    expect(numbers(await read(await readsClaim("member"), ledger))).toEqual([
      1,
    ]);
    expect(numbers(await read(await stranger(), ledger))).toEqual([]);
    // An internal repository reads as a private one to everyone outside its account: reach gives
    // only `public` a rank of its own, so member (outside person's account) and a stranger read
    // nothing, and person reads it.
    await addRepo(A.person, 602, "drafts", "internal");
    await deliver(A.person, { kind: "repo", id: 602 }, [issue(602, 1, 400)]);
    const drafts = "state=all&repoId=602";
    expect(numbers(await read(await readsClaim("person"), drafts))).toEqual([
      1,
    ]);
    expect(numbers(await read(await readsClaim("member"), drafts))).toEqual([]);
    expect(numbers(await read(await stranger(), drafts))).toEqual([]);
    // A repository the directory doesn't know: nothing.
    expect(await read(await stranger(), "repoId=999999")).toEqual({
      reviews: [],
      cursor: null,
    });
    // Across sources is a reader's own: a stranger has none.
    expect(
      (await service("GET", "/reads/reviews?state=all", await stranger()))
        .status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("merges open pull requests across sources the longest waiting first, a page at a time", async () => {
    const pullAt = (
      repoId: number,
      number: number,
      at: number,
    ): Ingest.StreamEvent => ({
      type: "review/upsert",
      added: { mentioned: [], commenter: null },
      text: { body: "", comments: "" },
      seq: number + 1,
      at,
      entry: {
        repoId,
        number,
        kind: "pull",
        state: "open",
        title: "Pull " + String(number),
        authorId: A.person,
        authorRelation: "none",
        blocked: false,
        blocking: false,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        milestone: null,
        createdAt: 0,
        closedAt: null,
        mergedAt: null,
        queue: null,
        updatedAt: at,
        comments: 0,
        pull: {
          baseRef: "main",
          draft: false,
          reviewState: "none",
          mergeable: "clean",
          waitingOn: { kind: "reviewers", accounts: [A.member] },
          failingRequired: [],
          failingUrls: [],
          checks: null,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          revision: 1,
          verdicts: [],
        },
      },
    });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      pullAt(REPOS.orgRepo, 1, 300),
      pullAt(REPOS.orgRepo, 2, 100),
    ]);
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [pullAt(601, 1, 200)]);
    const seen: [number, number][] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const res = await service(
        "GET",
        "/reads/reviews?filter=all&sort=waiting&limit=1" +
          (cursor === null ? "" : "&cursor=" + cursor),
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      const a = await res.json<Reads.ReviewsAnswer>();
      seen.push(
        ...a.reviews.map((r): [number, number] => [r.repoId, r.number]),
      );
      cursor = a.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([
      [REPOS.orgRepo, 2],
      [601, 1],
      [REPOS.orgRepo, 1],
    ]);
  });

  it("doesn't let a feed that found nothing for the reader blank everybody else's events (githost#869)", () => {
    const item = (seq: number, at: number): Feed.Item => ({
      seq,
      at,
      repoId: 1,
      actorId: 1,
      kind: "issues.opened",
      payload: {},
      subject: { kind: "issue", id: "1" },
      title: null,
    });
    // It looked back to 300 and has more; the other has one after that and one before.
    const quiet = { tenantId: 1, items: [], cursor: "201", readTo: 300 };
    const other = {
      tenantId: 2,
      items: [item(9, 500), item(8, 100)],
      cursor: null,
    };
    const first = Merge.mergeEvents([quiet, other], new Map(), 50);
    expect(first.items.map((e) => e.at)).toEqual([500]);
    expect(first.positions.get(1)).toBe("201:300");
    // Its next page has nothing newer than where the first one stopped.
    const next = Merge.mergeEvents(
      [
        { tenantId: 1, items: [item(200, 290)], cursor: null },
        { ...other, items: [item(8, 100)] },
      ],
      first.positions,
      50,
    );
    expect(next.items.map((e) => e.at)).toEqual([290, 100]);
  });

  it("pages events across sources newest first, then tails what arrives after", async () => {
    // seq follows delivery; `at` is the stream's own time, so a late arrival sits lower.
    const feed = (
      seq: number,
      at: number,
      repoId: number = REPOS.orgRepo,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at,
      repoId,
      actorId: A.person,
      actorHome: null,
      kind: "issues.opened",
      payload: { n: seq },
      involved: [],
      subject: { kind: "ref", id: "refs/heads/main" },
      title: null,
    });
    const orgAts = [100, 300, 200, 500];
    await deliver(
      A.org,
      { kind: "repo", id: REPOS.orgRepo },
      orgAts.map((at, i) => feed(i + 2, at)),
    );
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [
      feed(2, 250, 601),
      feed(3, 400, 601),
    ]);
    const all: Reads.MergedEvent[] = [];
    let cursor: string | null = null;
    let tail: string | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await service(
        "GET",
        "/reads/events?limit=2" + (cursor === null ? "" : "&cursor=" + cursor),
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      const a = await res.json<Reads.EventsAnswer>();
      expect(a.events.length).toBeLessThanOrEqual(2);
      all.push(...a.events);
      if (i === 0) tail = a.tail;
      else expect(a.tail).toBeNull();
      cursor = a.cursor;
      if (cursor === null) break;
    }
    expect(all.map((e) => [e.tenantId, e.at])).toEqual([
      [A.org, 500],
      [A.member, 400],
      [A.member, 250],
      [A.org, 200],
      // 300 came before 200 in org's feed, so it shows no later than 200.
      [A.org, 300],
      [A.org, 100],
    ]);

    // At a moment: the newest before it in each feed, and on from there.
    const from = async (q: string): Promise<Reads.EventsAnswer> => {
      const res = await service(
        "GET",
        "/reads/events?limit=2" + q,
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return res.json<Reads.EventsAnswer>();
    };
    const then = await from("&until=400");
    expect(then.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.member, 250],
      [A.org, 200],
    ]);
    // It isn't the newest page, so nothing follows on from it.
    expect(then.tail).toBeNull();
    const older = await from("&cursor=" + (then.cursor ?? ""));
    expect(older.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.org, 300],
      [A.org, 100],
    ]);
    expect((await from("&until=100")).events).toEqual([]);
    expect((await from("&until=501")).events[0]?.at).toBe(500);
    // One repository's, from its own owner's feed.
    const inOrg = await from("&until=400&repoId=" + String(REPOS.orgRepo));
    expect(inOrg.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.org, 200],
      [A.org, 300],
    ]);
    expect(inOrg.tail).toBeNull();
    const onward = await from(
      "&repoId=" + String(REPOS.orgRepo) + "&cursor=" + (inOrg.cursor ?? ""),
    );
    expect(onward.events.map((e) => e.at)).toEqual([100]);
    for (const bad of [
      "&until=noon",
      "&until=400&cursor=" + (then.cursor ?? ""),
    ])
      expect(
        (
          await service(
            "GET",
            "/reads/events?limit=2" + bad,
            await readsClaim("member"),
          )
        ).status,
      ).toBe(400);

    // The tail: nothing yet, then what both sources added, oldest first.
    const readTail = async (
      after: string,
      q = "",
    ): Promise<Reads.EventsAnswer> => {
      const res = await service(
        "GET",
        "/reads/events?after=" + after + q,
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return res.json<Reads.EventsAnswer>();
    };
    expect(tail).not.toBeNull();
    const quiet = await readTail(tail ?? "");
    // The tail stands where it did, sealed again.
    const at = (t: string | null): Promise<string | null> =>
      Position.open(env.DATA_KEYS, A.member, t);
    expect({ ...quiet, tail: await at(quiet.tail) }).toEqual({
      events: [],
      cursor: null,
      tail: await at(tail),
    });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      feed(6, 700),
      feed(7, 650),
    ]);
    await deliver(A.member, { kind: "repo", id: 601 }, [feed(4, 680, 601)]);
    const fresh = await readTail(tail ?? "", "&limit=2");
    expect(fresh.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.member, 680],
      [A.org, 700],
    ]);
    const rest = await readTail(fresh.tail ?? "");
    // 650 arrived after 700 in org's feed, so it shows no earlier than 700.
    expect(rest.events.map((e) => [e.tenantId, e.at])).toEqual([[A.org, 650]]);
    // Waiting with nothing new probes a fixed number of times, then answers empty.
    const started = Date.now();
    const waited = await readTail(rest.tail ?? "", "&wait=2");
    expect(waited.events).toEqual([]);
    expect(await at(waited.tail)).toBe(await at(rest.tail));
    expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
  });

  it("reads one repository's events, or one actor's, across sources", async () => {
    const feed = (
      seq: number,
      at: number,
      repoId: number,
      actorId: number,
    ): Ingest.StreamEvent => ({
      type: "feed/event",
      seq,
      at,
      repoId,
      actorId,
      actorHome: null,
      kind: "issues.opened",
      payload: { n: seq },
      involved: [],
      subject: { kind: "ref", id: "refs/heads/main" },
      title: null,
    });
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      feed(2, 100, REPOS.orgRepo, A.person),
      feed(3, 300, REPOS.orgRepo, A.member),
    ]);
    await addRepo(A.member, 601, "notes", "public");
    await deliver(A.member, { kind: "repo", id: 601 }, [
      feed(2, 200, 601, A.member),
    ]);
    const read = async (q: string): Promise<Reads.EventsAnswer> => {
      const res = await service(
        "GET",
        "/reads/events?" + q,
        await readsClaim("member"),
      );
      expect(res.status).toBe(200);
      return res.json<Reads.EventsAnswer>();
    };
    const inNotes = await read("repoId=601");
    const outside = await readsClaim("person");
    const inNotesOutside = await (
      await service("GET", "/reads/events?repoId=601", outside)
    ).json<Reads.EventsAnswer>();
    expect(inNotes.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.member, 200],
    ]);
    const mine = await read("actorId=" + String(A.member));
    expect(mine.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.org, 300],
      [A.member, 200],
    ]);
    // The tail keeps the filter: only the member's new event in notes shows.
    await deliver(A.member, { kind: "repo", id: 601 }, [
      feed(3, 400, 601, A.person),
      feed(4, 500, 601, A.member),
    ]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      feed(4, 600, REPOS.orgRepo, A.member),
    ]);
    const after = await read(
      "repoId=601&actorId=" +
        String(A.member) +
        "&after=" +
        encodeURIComponent(inNotes.tail ?? ""),
    );
    expect(after.events.map((e) => [e.tenantId, e.at])).toEqual([
      [A.member, 500],
    ]);
    // A public repository whose Tenant is none of the reader's sources, and for a stranger: theirs
    // from where it lives, and its tail. A private one shows neither of them anything.
    const inNotesBy = async (
      claim: string,
      q: string,
    ): Promise<[number, number][]> => {
      const res = await service("GET", "/reads/events?" + q, claim);
      expect(res.status).toBe(200);
      const a = await res.json<Reads.EventsAnswer>();
      return a.events.map((e) => [e.tenantId, e.at]);
    };
    const nobody = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", anonymous: true },
    });
    const all = [
      [A.member, 500],
      [A.member, 400],
      [A.member, 200],
    ];
    expect(await inNotesBy(outside, "repoId=601")).toEqual(all);
    expect(await inNotesBy(nobody, "repoId=601")).toEqual(all);
    expect(
      await inNotesBy(
        outside,
        "repoId=601&after=" + encodeURIComponent(inNotesOutside.tail ?? ""),
      ),
    ).toEqual([
      [A.member, 400],
      [A.member, 500],
    ]);
    expect(await inNotesBy(nobody, "repoId=" + String(REPOS.orgRepo))).toEqual(
      [],
    );
    expect(
      (
        await service(
          "GET",
          "/reads/events?repoId=x",
          await readsClaim("member"),
        )
      ).status,
    ).toBe(400);
  });

  const opened = (
    seq: number,
    at: number,
    repoId: number,
    actorId: number = A.person,
    kind: string = "issues.opened",
    payload: Readonly<Record<string, unknown>> = { n: seq },
  ): Ingest.StreamEvent => ({
    type: "feed/event",
    seq,
    at,
    repoId,
    actorId,
    actorHome: null,
    kind,
    payload,
    involved: [],
    subject: { kind: "ref", id: "refs/heads/main" },
    title: null,
  });
  const eventsOf = async (
    claim: string,
    q: string,
  ): Promise<Reads.EventsAnswer> => {
    const res = await service("GET", "/reads/events?" + q, claim);
    expect(res.status).toBe(200);
    return res.json<Reads.EventsAnswer>();
  };
  const ats = (a: Reads.EventsAnswer): number[] => a.events.map((e) => e.at);

  it("shows nothing from a repository the reader lost between two reads of one cursor", async () => {
    const start = (await eventsOf(await readsClaim("member"), "")).tail ?? "";
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(2, 100, REPOS.orgRepo),
    ]);
    const after = "after=" + encodeURIComponent(start);
    const inRepo = after + "&repoId=" + String(REPOS.orgRepo);
    const claim = await readsClaim("member");
    expect(ats(await eventsOf(claim, after))).toEqual([100]);
    expect(ats(await eventsOf(claim, inRepo))).toEqual([100]);
    // Still a member, but members no longer read the org's private repositories.
    const person = await principalSeal("person");
    await tenant(A.org, "PUT", "/reach/base", person, { base: null });
    const lost = await eventsOf(claim, after);
    expect(ats(lost)).toEqual([]);
    expect(ats(await eventsOf(claim, inRepo))).toEqual([]);
    expect(ats(await eventsOf(claim, ""))).toEqual([]);
    // What happens there next isn't shown either, and the cursor still moves on.
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(3, 200, REPOS.orgRepo),
    ]);
    const next = await eventsOf(
      claim,
      "after=" + encodeURIComponent(lost.tail ?? ""),
    );
    expect(ats(next)).toEqual([]);
    expect(next.tail).not.toBe(lost.tail);
  });

  it("follows an owner the reader gained since the cursor from its newest, and says so", async () => {
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(2, 100, REPOS.orgRepo),
    ]);
    const claim = await readsClaim("member");
    // A cursor from before the org was one of the member's sources.
    const old = await Position.given(env.DATA_KEYS, A.member, {
      events: [],
      cursor: null,
      tail: Merge.encodeCursor(new Map([[A.member, "0"]])),
    });
    const joined = await eventsOf(
      claim,
      "after=" + encodeURIComponent(old.tail ?? ""),
    );
    expect([ats(joined), joined.joined]).toEqual([[], [A.org]]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(3, 200, REPOS.orgRepo),
    ]);
    const next = await eventsOf(
      claim,
      "after=" + encodeURIComponent(joined.tail ?? ""),
    );
    expect([ats(next), next.joined]).toEqual([[200], undefined]);
  });

  it("gives a stranger a public repository's tail, and nothing of a private one's", async () => {
    await addRepo(A.member, 601, "notes", "public");
    const nobody = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", anonymous: true },
    });
    const tailOf = async (repoId: number): Promise<string> =>
      "repoId=" +
      String(repoId) +
      "&after=" +
      encodeURIComponent(
        (await eventsOf(nobody, "repoId=" + String(repoId))).tail ?? "",
      );
    const [open, closed] = [await tailOf(601), await tailOf(REPOS.orgRepo)];
    await deliver(A.member, { kind: "repo", id: 601 }, [opened(2, 100, 601)]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      opened(2, 100, REPOS.orgRepo),
    ]);
    expect(ats(await eventsOf(nobody, open))).toEqual([100]);
    expect(ats(await eventsOf(nobody, closed))).toEqual([]);
    const all = await service(
      "GET",
      "/reads/events?after=" +
        encodeURIComponent(Merge.encodeCursor(new Map([[A.org, "0"]])) ?? ""),
      nobody,
    );
    expect(all.status).toBe(401);
  });

  it("gives a public repository's events the ids and cursors that are its own", async () => {
    await addRepo(A.org, 603, "notes", "public");
    const nobody = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", anonymous: true },
    });
    const q = "repoId=603";
    const from = (a: Reads.EventsAnswer): string =>
      q + "&after=" + encodeURIComponent(a.tail ?? "");
    // A cursor is another each time, so its shape is what's compared: how long it is, and its prefix.
    const shape = (a: Reads.EventsAnswer): unknown => ({
      ...a,
      tail: a.tail?.replace(/^(c1\.).*/, "$1") + String(a.tail?.length),
    });
    await deliver(A.org, { kind: "repo", id: 603 }, [opened(2, 100, 603)]);
    const page = await eventsOf(nobody, q);
    const quiet = await eventsOf(nobody, from(page));
    expect(page.events).toHaveLength(1);
    expect(() => Merge.decodeCursor(page.tail)).toThrow();
    // Another repository's events don't change them.
    await deliver(
      A.org,
      { kind: "repo", id: REPOS.orgRepo },
      Array.from({ length: 12 }, (_, i) =>
        opened(2 + i, 110 + i, REPOS.orgRepo),
      ),
    );
    expect(shape(await eventsOf(nobody, q))).toEqual(shape(page));
    expect(shape(await eventsOf(nobody, from(page)))).toEqual(shape(quiet));

    // Following from it finds what's next, and once.
    await deliver(A.org, { kind: "repo", id: 603 }, [opened(3, 300, 603)]);
    const next = await eventsOf(nobody, from(page));
    expect(ats(next)).toEqual([300]);
    expect(ats(await eventsOf(nobody, from(next)))).toEqual([]);
    // Every reader has the same id for an event, and it's no order.
    const ids = (a: Reads.EventsAnswer): number[] => a.events.map((e) => e.seq);
    const seen = ids(await eventsOf(nobody, q));
    expect(seen).toEqual(ids(await eventsOf(await readsClaim("member"), q)));
    expect(seen).toEqual([...ids(next), ...ids(page)]);
    expect(seen.every(Number.isSafeInteger)).toBe(true);
    // The merge's own cursor, another reader's and one changed are none this feed gave: start again.
    const own = Merge.encodeCursor(new Map([[A.org, "1"]])) ?? "";
    const tail = page.tail ?? "";
    for (const [claim, name, c] of [
      [nobody, "after", own],
      [nobody, "cursor", own],
      [await readsClaim("member"), "after", tail],
      [nobody, "after", tail.slice(0, -4) + "AAAA"],
    ] as const) {
      const res = await service(
        "GET",
        "/reads/events?" + q + "&" + name + "=" + encodeURIComponent(c),
        claim,
      );
      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ type: "cursor-gone" });
    }
  });

  it("shows a narrowed token only the events its permissions open, says what's left out, and a public repository's whole", async () => {
    await addRepo(A.member, 601, "notes", "public");
    const claimOf = async (
      scopes: Readonly<Record<string, "read" | "write">>,
      repos: readonly number[] | "all" = "all",
    ): Promise<string> =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: {
          kind: "service",
          purpose: "reads",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: {
              ...user("member"),
              token: {
                id: "t1",
                scopes,
                repos,
                refs: null,
                paths: null,
                expiresAt: null,
                agentsOrg: null,
              },
            },
          }),
        },
      });
    const bare = await claimOf({ metadata: "read" });
    const start = (await eventsOf(bare, "")).tail ?? "";
    const of = (
      seq: number,
      repoId: number,
      kind: string,
      payload: Readonly<Record<string, unknown>>,
    ) => opened(seq, seq * 100, repoId, A.person, kind, payload);
    const kinds = [
      ["refs.pushed", {}],
      ["issues.opened", {}],
      ["issues.comment_created", { isPull: false }],
      ["issues.comment_created", { isPull: true }],
      ["pulls.review_submitted", {}],
      ["runs.completed", {}],
      ["statuses.created", {}],
    ] as const;
    await deliver(
      A.org,
      { kind: "repo", id: REPOS.orgRepo },
      kinds.map(([k, p], i) => of(i + 2, REPOS.orgRepo, k, p)),
    );
    await deliver(
      A.member,
      { kind: "repo", id: 601 },
      kinds.map(([k, p], i) => of(i + 2, 601, k, p)),
    );
    const inOrg = (a: Reads.EventsAnswer): string[] =>
      a.events.filter((e) => e.repoId === REPOS.orgRepo).map((e) => e.kind);
    // By a page, by the tail, and by the one repository: the same rule.
    for (const q of [
      "limit=100",
      "limit=100&after=" + encodeURIComponent(start),
    ]) {
      const none = await eventsOf(bare, q);
      expect(inOrg(none)).toEqual([]);
      // The public repository's are all there, as a visitor reads them.
      expect(none.events).toHaveLength(kinds.length);
      expect(none.withheld).toEqual([
        "actions",
        "administration",
        "checks",
        "contents",
        "issues",
        "pull_requests",
        "repository_hooks",
      ]);
    }
    const inRepo = "limit=100&repoId=" + String(REPOS.orgRepo);
    expect((await eventsOf(bare, inRepo)).events).toEqual([]);
    const issues = await eventsOf(await claimOf({ issues: "read" }), inRepo);
    expect(inOrg(issues).toSorted()).toEqual([
      "issues.comment_created",
      "issues.opened",
    ]);
    expect(issues.events.some((e) => e.payload["isPull"] === true)).toBe(false);
    expect(issues.withheld).not.toContain("issues");
    const files = await eventsOf(await claimOf({ contents: "read" }), inRepo);
    expect(inOrg(files).toSorted()).toEqual(["refs.pushed"]);
    const pulls = await eventsOf(
      await claimOf({ pull_requests: "write" }),
      inRepo,
    );
    expect(inOrg(pulls).toSorted()).toEqual([
      "issues.comment_created",
      "pulls.review_submitted",
    ]);
    const open = await eventsOf(bare, "limit=100&repoId=601");
    expect(open.events).toHaveLength(kinds.length);
    expect(open.withheld).toBeUndefined();
    // A signed-in person is narrowed by nothing.
    const whole = await eventsOf(await readsClaim("member"), inRepo);
    expect(whole.events).toHaveLength(kinds.length);
    expect(whole.withheld).toBeUndefined();
  });

  it("says once, in a search of issues and pull requests, what a narrowed token leaves out", async () => {
    const claim = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "reads",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: {
            ...user("member"),
            token: {
              id: "t1",
              scopes: { metadata: "read" },
              repos: "all",
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
          },
        }),
      },
    });
    const search = async (q: string, by: string) =>
      (
        await service("GET", "/reads/reviews?filter=all&state=all&" + q, by)
      ).json<Reads.ReviewsAnswer>();
    const inRepo = "repoId=" + String(REPOS.orgRepo);
    // Across every source, and the one repository's: the same rule, said the same way.
    for (const q of ["q=login", "q=login&" + inRepo]) {
      expect((await search(q, claim)).withheld).toEqual([
        "issues",
        "pull_requests",
      ]);
      expect((await search(q + "&kind=pull", claim)).withheld).toEqual([
        "pull_requests",
      ]);
      expect(
        (await search(q, await readsClaim("member"))).withheld,
      ).toBeUndefined();
    }
  });

  it("moves a filtered tail on past events its filter leaves out", async () => {
    await addRepo(A.member, 601, "notes", "public");
    const claim = await readsClaim("member");
    const q = "actorId=" + String(A.member);
    const start = (await eventsOf(claim, q)).tail ?? "";
    await deliver(A.member, { kind: "repo", id: 601 }, [
      opened(2, 100, 601),
      opened(3, 200, 601),
    ]);
    const quiet = await eventsOf(
      claim,
      q + "&after=" + encodeURIComponent(start),
    );
    expect(ats(quiet)).toEqual([]);
    const at = async (tail: string | null): Promise<number> =>
      Merge.tailSeq(
        Merge.decodeCursor(
          await Position.open(env.DATA_KEYS, A.member, tail),
        ).get(A.member),
      );
    expect((await at(quiet.tail)) - (await at(start))).toBe(2);
    await deliver(A.member, { kind: "repo", id: 601 }, [
      opened(4, 300, 601, A.member),
    ]);
    const next = await eventsOf(
      claim,
      q + "&after=" + encodeURIComponent(quiet.tail ?? ""),
    );
    expect(ats(next)).toEqual([300]);
  });

  it("names who the org's repository can be assigned to, and refuses one who can't see it", async () => {
    await applyDirectory(env.directory);
    await addAccount(env.directory, { id: A.person, login: "mona" });
    await addAccount(env.directory, { id: A.member, login: "lisa" });
    try {
      await addDirectoryRepo(env.directory, {
        ownerId: A.org,
        owner: "kiosk-co",
        repoId: REPOS.orgRepo,
        name: "ledger",
      });
    } catch {
      // Already there from an earlier test: the directory outlives buildWorld.
    }
    const f = F.webAsksWhoCanBeAssigned;
    await expectFixtureAnswer(
      f,
      await service("GET", f.path, await readsClaim("member")),
    );
    const narrowed = await service(
      "GET",
      "/reads/assignable?owner=kiosk-co&name=ledger&q=MO",
      await readsClaim("member"),
    );
    expect(await narrowed.json()).toEqual({
      assignees: [{ id: A.person, login: "mona", type: "User" }],
      more: false,
    });
    // Who can be asked to review comes in the same answer, by a prefix of its own.
    const both = await service(
      "GET",
      "/reads/assignable?owner=kiosk-co&name=ledger&q=MO&reviewers=li",
      await readsClaim("member"),
    );
    expect(await both.json()).toMatchObject({
      assignees: [{ login: "mona" }],
      reviewers: [{ login: "lisa" }],
      teams: [],
    });
    // Not a member, and the repository is private: as if it weren't there.
    await addAccount(env.directory, { id: A.stranger, login: "hubot" });
    const stranger = await service(
      "GET",
      "/reads/assignable?owner=kiosk-co&name=ledger",
      await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: {
          kind: "service",
          purpose: "reads",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: { ...user("member"), id: A.stranger, login: "hubot" },
          }),
        },
      }),
    );
    expect(stranger.status).toBe(404);
  });

  it("tells which names and ids the reader reads, a hidden repository absent exactly as a missing one", async () => {
    for (const r of [
      {
        ownerId: A.org,
        owner: "kiosk-co",
        repoId: REPOS.orgRepo,
        name: "ledger",
      },
      {
        ownerId: A.person,
        owner: "mona",
        repoId: REPOS.personRepo,
        name: "kiosk",
      },
    ])
      try {
        await addDirectoryRepo(env.directory, r);
      } catch {
        // Already there from an earlier test: the directory outlives buildWorld.
      }
    const names = [
      { owner: "KIOSK-CO", name: "Ledger" },
      { owner: "mona", name: "kiosk" },
      { owner: "mona", name: "nothing-here" },
    ];
    const asked = async (
      token: string,
      body: Reads.ReadableBody = { names },
    ): Promise<Reads.ReadableAnswer> => {
      const res = await service("POST", "/reads/readable", token, body);
      expect(res.status).toBe(200);
      return res.json<Reads.ReadableAnswer>();
    };
    const member = await asked(await readsClaim("member"));
    expect(
      member.found.map((f) => [f.asked, f.repo.repoId, f.repo.name]),
    ).toEqual([
      ["KIOSK-CO/Ledger", REPOS.orgRepo, "ledger"],
      ["mona/kiosk", REPOS.personRepo, "kiosk"],
    ]);
    // Not a member: the private ledger is as absent as a name that isn't there.
    const strangerClaim = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "reads",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: { ...user("member"), id: A.stranger, login: "hubot" },
        }),
      },
    });
    const stranger = await asked(strangerClaim);
    expect(stranger.found.map((f) => f.asked)).toEqual(["mona/kiosk"]);
    // Every owner answered, so a name left out is told from one that couldn't be read.
    expect(stranger.unread).toEqual({ names: [], ids: [] });
    // Nothing has been said of the branch yet: not known, never "no checks".
    expect(member.found[0]?.repo.checks).toBeNull();
    // By id, in the same read: each answered by its current name, and hidden alike.
    const ids = { names: [], ids: [REPOS.orgRepo, REPOS.personRepo, 999_999] };
    expect(
      (await asked(await readsClaim("member"), ids)).found.map((f) => [
        f.asked,
        f.repo.repoId,
      ]),
    ).toEqual([
      ["kiosk-co/ledger", REPOS.orgRepo],
      ["mona/kiosk", REPOS.personRepo],
    ]);
    expect((await asked(strangerClaim, ids)).found.map((f) => f.asked)).toEqual(
      ["mona/kiosk"],
    );
    // Signed out, and a CI job on its own token: what's public, never the private ledger, which the
    // job's own repository is no exception to (its own object answers for it).
    const front = async (sub: { anonymous: true } | { on: string }) =>
      testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "reads", ...sub },
      });
    for (const token of [
      await front({ anonymous: true }),
      await front({
        on: await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          aud: ["api", "repo"],
          sub: {
            kind: "job",
            repoId: REPOS.orgRepo,
            run: 1,
            job: 1,
            attempt: 1,
            perms: { contents: "read" },
          },
        }),
      }),
    ])
      for (const body of [{ names }, ids])
        expect((await asked(token, body)).found.map((f) => f.asked)).toEqual([
          "mona/kiosk",
        ]);
    const tooManyBoth = await service(
      "POST",
      "/reads/readable",
      await readsClaim("member"),
      {
        names: Array.from({ length: 60 }, () => names[0]),
        ids: Array.from({ length: 41 }, (_, i) => i + 1),
      },
    );
    expect(tooManyBoth.status).toBe(400);
    await tooManyBoth.text();
    const tooMany = await service(
      "POST",
      "/reads/readable",
      await readsClaim("member"),
      { names: Array.from({ length: 101 }, () => names[0]) },
    );
    expect(tooMany.status).toBe(400);
    await tooMany.text();
  });

  it("says what references point to, a hidden repository's and a missing issue's left out alike", async () => {
    const places = [
      {
        ownerId: A.org,
        owner: "kiosk-co",
        repoId: REPOS.orgRepo,
        name: "ledger",
        visibility: "private",
      },
      {
        ownerId: A.person,
        owner: "mona",
        repoId: REPOS.personRepo,
        name: "kiosk",
        visibility: "public",
      },
    ];
    for (const { visibility, ...r } of places) {
      try {
        await addDirectoryRepo(env.directory, r);
      } catch {
        // Already there from an earlier test: the directory outlives buildWorld.
      }
      const stub = env.RepoDomain.getByName("r" + String(r.repoId));
      const made = await stub.fetch("https://repo.local/", {
        method: "POST",
        headers: { Authorization: "Bearer " + (await repoClaim("construct")) },
        body: JSON.stringify({
          repoId: r.repoId,
          ownerId: r.ownerId,
          tenantId: r.ownerId,
          name: r.name,
          visibility,
        }),
      });
      expect(made.status).toBe(201);
      await runInDurableObject(
        stub,
        (_i: RepoDomain, state: DurableObjectState) => {
          for (const [number, isPull, title, at, merged] of [
            [1, 0, "Count the till in " + r.name, "open", null],
            [2, 1, "Round the totals", "closed", 5],
            [3, 1, "Drop the receipts", "closed", null],
          ]) {
            const { sql } = state.storage;
            sql.exec(
              "INSERT INTO issue_numbers (number, kind, at) VALUES (?, ?, 1)",
              number,
              isPull === 1 ? "pull" : "issue",
            );
            sql.exec(
              "INSERT INTO issues (number, is_pull, title, body, author_id, author_relation, state, merged_at, created_at, updated_at) VALUES (?, ?, ?, '', 1, 'none', ?, ?, 1, 1)",
              number,
              isPull,
              title,
              at,
              merged,
            );
          }
        },
      );
    }
    const refs: Reads.NamedRef[] = [
      { owner: "KIOSK-CO", name: "Ledger", number: 1 },
      { owner: "mona", name: "kiosk", number: 2 },
      { owner: "mona", name: "kiosk", number: 3 },
      { owner: "mona", name: "kiosk", number: 99 },
      { owner: "mona", name: "nothing-here", number: 1 },
    ];
    const asked = async (token: string): Promise<Reads.NamedAnswer> => {
      const res = await service("POST", "/reads/named", token, { refs });
      expect(res.status).toBe(200);
      return res.json<Reads.NamedAnswer>();
    };
    const open = [
      {
        ref: 1,
        repo: "mona/kiosk",
        title: "Round the totals",
        isPull: true,
        state: "merged",
        closedAt: expect.any(Number) as number,
      },
      {
        ref: 2,
        repo: "mona/kiosk",
        title: "Drop the receipts",
        isPull: true,
        state: "closed",
        closedAt: null,
      },
    ];
    // By their repositories' ids too, as a mention from one is kept.
    const byId = await service(
      "POST",
      "/reads/named",
      await readsClaim("member"),
      {
        refs: [
          { repoId: REPOS.personRepo, number: 2 },
          { repoId: 987_654, number: 1 },
          { owner: "mona", name: "kiosk", number: 3 },
        ] satisfies Reads.NamedRef[],
      },
    );
    expect(await byId.json<Reads.NamedAnswer>()).toEqual({
      found: open.map((o, i) => ({ ...o, ref: i * 2 })),
      unread: [],
    });
    expect(await asked(await readsClaim("member"))).toEqual({
      found: [
        {
          ref: 0,
          repo: "kiosk-co/ledger",
          title: "Count the till in ledger",
          isPull: false,
          state: "open",
          closedAt: null,
        },
        ...open,
      ],
      unread: [],
    });
    // One the reader may close says which of their agents have it as their goal, by name, and none that's retired (githost#1142).
    await runInDurableObject(
      env.RepoDomain.getByName("r" + String(REPOS.personRepo)),
      (_i: RepoDomain, { storage: { sql } }: DurableObjectState) => {
        sql.exec(
          "INSERT INTO issue_numbers (number, kind, at) VALUES (4, 'issue', 1)",
        );
        sql.exec(
          "INSERT INTO issues (number, is_pull, title, body, author_id, author_relation, state, created_at, updated_at) VALUES (4, 0, 'Mend the drawer', '', ?, 'none', 'open', 1, 1)",
          A.member,
        );
        for (const id of [2 ** 30 + 9101, 2 ** 30 + 9102])
          sql.exec(
            "INSERT INTO agent_goals (agent_id, owner_id, number, set_by, at) VALUES (?, ?, 4, ?, 1)",
            id,
            A.member,
            A.member,
          );
      },
    );
    await addAccount(env.directory, { id: A.member, login: "lisa" });
    for (const [id, name, retired] of [
      [2 ** 30 + 9101, "drawer", null],
      [2 ** 30 + 9102, "rested", 5],
    ] as const)
      await env.directory
        .prepare(
          "INSERT OR REPLACE INTO agents (id, owner_id, name, name_lc, maker_id, retired_at) VALUES (?1, ?2, ?3, ?3, ?2, ?4)",
        )
        .bind(id, A.member, name, retired)
        .run();
    const mine = await service(
      "POST",
      "/reads/named",
      await readsClaim("member"),
      { refs: [{ owner: "mona", name: "kiosk", number: 4, closing: true }] },
    );
    const [found] = (await mine.json<Reads.NamedAnswer>()).found;
    expect(found?.mayClose).toBe(true);
    expect(found?.goalOf).toEqual(["lisa/drawer"]);
    // Not a member: the private repository's issue is as absent as the one that isn't there.
    const stranger = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "reads",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: { ...user("member"), id: A.stranger, login: "hubot" },
        }),
      },
    });
    expect(await asked(stranger)).toEqual({ found: open, unread: [] });
    // Nor is it there for someone who isn't signed in, who reads what a public repository's point to.
    const visitor = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", anonymous: true },
    });
    expect(await asked(visitor)).toEqual({ found: open, unread: [] });
    for (const bad of [[], Array.from({ length: 101 }, () => refs[0])]) {
      const res = await service(
        "POST",
        "/reads/named",
        await readsClaim("member"),
        { refs: bad },
      );
      expect(res.status).toBe(400);
      await res.text();
    }
  });

  it("splits a readable part of more than four Tenants, and lists nothing from one that fails", async () => {
    const claim = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "service",
        purpose: "readable",
        on: await principalSeal("member"),
      },
    });
    const res = await service("POST", "/reads/readable/part", claim, {
      groups: [
        { tenantId: A.org, names: ["ledger"] },
        { tenantId: A.person, names: ["kiosk"] },
        { tenantId: 9001, names: ["x"] },
        { tenantId: 9002, names: ["x"] },
        { tenantId: 9003, names: ["x"] },
        { tenantId: 9004, names: ["x"] },
      ],
    } satisfies Reads.ReadablePartBody);
    expect(res.status).toBe(200);
    const a = await res.json<Reads.ReadablePartAnswer>();
    expect(a.repos.map((r) => r.name)).toEqual(["ledger", "kiosk"]);
    // The Tenants that aren't there failed, and the answer says so.
    expect(a.failed).toBe(true);
  });

  it("searches across sources by repo id, a page at a time", async () => {
    const f = F.webSearchesAMembersRepositories;
    await expectFixtureAnswer(
      f,
      await service("GET", f.path, await readsClaim("member")),
    );
    await addRepo(A.member, 601, "ledger-notes", "public");
    await addRepo(A.org, 602, "old-ledger", "private");
    await addRepo(A.org, 603, "zeta", "private");
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const res = await service(
        "GET",
        "/reads/search?q=LEDGER&limit=1" +
          (cursor === null ? "" : "&cursor=" + cursor),
        await readsClaim("member"),
      );
      const a = await res.json<Reads.SearchAnswer>();
      seen.push(...a.repos.map((r) => r.repoId));
      cursor = a.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([REPOS.orgRepo, 601, 602]);
  });

  it("orders a search by how names meet the words, then pushed, across sources; narrows and counts", async () => {
    await addAccount(env.directory, { id: A.org, login: LOGINS.org });
    await addRepo(A.member, 611, "ledger-notes", "public");
    await addRepo(A.org, 612, "old-ledger", "private");
    await addRepo(A.org, 613, "ledgerly", "private");
    await addRepo(A.org, 614, "zeta", "private");
    const facts = (
      repoId: number,
      pushedAt: number,
      description: string | null,
    ): Ingest.StreamEvent => ({
      type: "repo/facts",
      ...PLAIN_FACTS,
      seq: 2,
      at: pushedAt,
      repoId,
      description,
      defaultBranch: "main",
      parentId: null,
      updatedAt: pushedAt,
      pushedAt,
      lastPush: null,
      refs: 1,
      openPulls: 0,
    });
    // The newer push leads within a tier, whichever Tenant holds it.
    await deliver(A.member, { kind: "repo", id: 611 }, [facts(611, 100, null)]);
    await deliver(A.org, { kind: "repo", id: 613 }, [facts(613, 200, null)]);
    await deliver(A.org, { kind: "repo", id: 614 }, [
      facts(614, 300, "A ledger of zeta things"),
    ]);
    const search = async (
      query: string,
    ): Promise<{ ids: number[]; total: Reads.SearchAnswer["total"] }> => {
      const ids: number[] = [];
      let total: Reads.SearchAnswer["total"];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const res = await service(
          "GET",
          "/reads/search?" +
            query +
            "&limit=2" +
            (cursor === null ? "" : "&cursor=" + cursor),
          await readsClaim("member"),
        );
        expect(res.status).toBe(200);
        const a = await res.json<Reads.SearchAnswer>();
        if (i === 0) total = a.total;
        ids.push(...a.repos.map((r) => r.repoId));
        cursor = a.cursor;
        if (cursor === null) break;
      }
      return { ids, total };
    };
    // Exact, then prefix (pushed newest first), then within, then the description only.
    expect(await search("q=Ledger&count=1")).toEqual({
      ids: [REPOS.orgRepo, 613, 611, 612, 614],
      total: { count: 5, capped: false },
    });
    expect((await search("q=ledger&in=name")).ids).toEqual([
      REPOS.orgRepo,
      613,
      611,
      612,
    ]);
    expect((await search("q=ledger&in=description")).ids).toEqual([614]);
    // Every word matches, in any order, each in the name or the description.
    expect((await search("q=ZETA%20%20ledger")).ids).toEqual([614]);
    expect((await search("q=ledger%20zeta&in=name")).ids).toEqual([]);
    expect((await search("q=50%25")).ids).toEqual([]);
    expect(
      (await search("q=ledger&owner=" + LOGINS.org.toUpperCase())).ids,
    ).toEqual([REPOS.orgRepo, 613, 612, 614]);
    expect((await search("q=ledger&pushed=150..250")).ids).toEqual([613]);
    expect((await search("q=&pushed=1..&count=1")).total).toEqual({
      count: 3,
      capped: false,
    });
    for (const bad of ["in=title", "pushed=..", "count=2", "cursor=9.1.1"])
      expect(
        (
          await service(
            "GET",
            "/reads/search?q=ledger&" + bad,
            await readsClaim("member"),
          )
        ).status,
      ).toBe(400);
  });

  it("searches an owner's repositories for someone outside it, and shows and counts only what they read", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addAccount(env.directory, { id: A.org, login: LOGINS.org });
    await addRepo(A.person, 621, "atlas", "public");
    await addRepo(A.person, 622, "secret-plans", "private");
    await addRepo(A.person, 623, "inside-notes", "internal");
    const search = async (
      token: string,
      query: string,
    ): Promise<{
      repos: [number, string | null][];
      total: Reads.SearchAnswer["total"];
      cursor: string | null;
    }> => {
      const res = await service("GET", "/reads/search?" + query, token);
      expect(res.status).toBe(200);
      const a = await res.json<Reads.SearchAnswer>();
      return {
        repos: a.repos
          .map((r): [number, string | null] => [r.repoId, r.role])
          .toSorted((x, y) => x[0] - y[0]),
        total: a.total,
        cursor: a.cursor,
      };
    };
    const ofPerson = "q=&count=1&rank=bm25&owner=" + LOGINS.person;
    const open = {
      repos: [
        [REPOS.personRepo, "read"],
        [621, "read"],
      ].toSorted((x, y) => Number(x[0]) - Number(y[0])),
      total: { count: 2, capped: false },
      cursor: null,
    };
    const outsider = await readsClaim("member");
    expect(await search(outsider, ofPerson)).toEqual(open);
    expect(await search(outsider, ofPerson.replace("mona", "MONA"))).toEqual(
      open,
    );
    // The owner reads them all: the others are there to be hidden.
    expect((await search(await readsClaim("person"), ofPerson)).total).toEqual({
      count: 4,
      capped: false,
    });
    // A page at a time, no place in the cursor for what isn't shown.
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const page = await search(
        outsider,
        "q=&limit=1&rank=bm25&owner=" +
          LOGINS.person +
          (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...page.repos.map(([id]) => id));
      cursor = page.cursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toHaveLength(2);
    expect(new Set(seen)).toEqual(new Set(open.repos.map(([id]) => id)));
    // Named, a hidden one is as one that isn't there.
    expect(
      await search(outsider, "q=secret&count=1&owner=" + LOGINS.person),
    ).toEqual({ repos: [], total: { count: 0, capped: false }, cursor: null });
    // Without an owner, a search with nothing to rank stays the reader's own.
    expect(
      (await search(outsider, "q=&rank=bm25")).repos.map(([id]) => id),
    ).toEqual([REPOS.orgRepo]);
    // An owner nobody has: nothing, not the reader's own.
    expect(await search(outsider, "q=&count=1&owner=nobody")).toEqual({
      repos: [],
      total: { count: 0, capped: false },
      cursor: null,
    });
  });

  it("searches an owner's public repositories for a token held to others, as a visitor", async () => {
    await addAccount(env.directory, { id: A.person, login: LOGINS.person });
    await addRepo(A.person, 621, "atlas", "public");
    await addRepo(A.person, 622, "secret-plans", "private");
    const claim = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "reads",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: {
            ...user("person"),
            token: {
              id: "t1",
              scopes: { metadata: "read" },
              repos: [621],
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
          },
        }),
      },
    });
    const res = await service(
      "GET",
      "/reads/search?q=&count=1&owner=" + LOGINS.person,
      claim,
    );
    const a = await res.json<Reads.SearchAnswer>();
    expect(new Map(a.repos.map((r) => [r.repoId, r.role]))).toEqual(
      new Map([
        [621, "admin"],
        [REPOS.personRepo, null],
      ]),
    );
    expect(a.total).toEqual({ count: 2, capped: false });
  });

  it("reads for a connector as its person, and as far as the person reads", async () => {
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...user("member"),
        kind: "user",
        credential: { kind: "connector", app: "app" },
      },
    });
    const claim = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "reads", on: seal },
    });
    const res = await service("GET", "/reads/repos", claim);
    expect(res.status).toBe(200);
    const a = await res.json<Reads.ReposAnswer>();
    expect(a.repos.map((r) => r.name)).toEqual(
      (await readRepos("member", "")).names,
    );
  });

  it("refuses a principal's own seal and a cursor it didn't give", async () => {
    expect(
      (await service("GET", "/reads/repos", await principalSeal("member")))
        .status,
    ).toBe(403);
    expect(
      (
        await service(
          "GET",
          "/reads/repos?cursor=nope",
          await readsClaim("member"),
        )
      ).status,
    ).toBe(400);
  });

  it("splits a child of more than four sources, and answers null for one that fails", async () => {
    const claim = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "service",
        purpose: "sources",
        on: await principalSeal("member"),
      },
    });
    const ids = [A.org, A.person, A.member, 9001, 9002, 9003];
    const res = await service("POST", "/reads/sources", claim, {
      mode: "page",
      kind: "repos",
      limit: 30,
      filter: null,
      state: null,
      q: null,
      reviewKind: null,
      repoId: null,
      actorId: null,
      narrow: null,
      sources: ids.map((tenantId) => ({
        tenantId,
        sig: null,
        epoch: 0,
        cursor: null,
      })),
    } satisfies Reads.SourcesBody);
    expect(res.status).toBe(200);
    const a = await res.json<Reads.SourcesAnswer>();
    expect(a.pages.map((p) => p.tenantId)).toEqual(ids);
    expect(
      a.pages.map((p) => p.page?.repos?.map((r) => r.name) ?? null),
    ).toEqual([["ledger"], ["kiosk"], [], null, null, null]);
    expect(a.pages[0]?.ranked).not.toBeNull();
  });

  it("replays the child's fixture by shape", async () => {
    const f = F.theRootAsksItsChildForPages;
    const claim = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: {
        kind: "service",
        purpose: "sources",
        on: await principalSeal("member"),
      },
    });
    await expectFixtureAnswer(f, await service("POST", f.path, claim, f.body));
  });
});

describe("a reader who doesn't read every repository here", () => {
  beforeEach(buildWorld);
  const [OPEN, SHARED, OTHER] = [701, 702, 703];
  const T = 1_000_000;
  const account = (
    id: number,
    more: Partial<Extract<Directory.Reader, { kind: "account" }>> = {},
  ): Directory.Reader => ({
    kind: "account",
    accounts: [id],
    tokenRepos: null,
    tokenScopes: null,
    ...more,
  });
  const MEMBER = account(A.member);
  const [SCOUT, KEEPER] = [2 ** 30 + 7, 2 ** 30 + 8];
  const READERS: Readonly<Record<string, Directory.Reader>> = {
    "signed out": { kind: "public" },
    "somebody outside": account(999),
    "a member with one private repository": MEMBER,
    "a token held to one repository": account(A.person, {
      tokenRepos: [SHARED],
    }),
    "an agent with a role on one": account(A.person, {
      accounts: [SCOUT, A.person],
    }),
    "an agent kept out of one": account(A.person, {
      accounts: [KEEPER, A.person],
    }),
  };
  const ALL: Reviews.Query = {
    filter: "all",
    state: "all",
    repoId: null,
    kind: null,
    q: null,
    cursor: null,
    limit: 100,
  };
  const inOpen = { repoId: OPEN };
  const QUERIES: Readonly<Record<string, Partial<Reviews.Query>>> = {
    all: {},
    "a word": { q: "harbor" },
    "a word none has": { q: "anchor" },
    "in one": inOpen,
    "a word in one": { ...inOpen, q: "harbor" },
    "a word none has in one": { ...inOpen, q: "anchor" },
    "the other by id": { repoId: OTHER },
    issues: { kind: "issue", state: "open" },
    "an author's": { narrow: { authorId: 7 } },
    "an author's in one": { ...inOpen, narrow: { authorId: 7 } },
    "an author's open pulls": {
      kind: "pull",
      state: "open",
      narrow: { authorId: 7 },
    },
    "an author's open pulls in one": {
      ...inOpen,
      kind: "pull",
      state: "open",
      narrow: { authorId: 7 },
    },
    involves: { narrow: { involvesId: 7 } },
    mentions: { narrow: { mentionedId: 7 } },
    "a person's open pulls": {
      kind: "pull",
      state: "open",
      narrow: { requestedId: 7 },
    },
    waiting: { sort: "waiting", state: "open" },
    "a person's waiting": {
      sort: "waiting",
      state: "open",
      narrow: { requestedId: 7 },
    },
    milestone: { narrow: { milestone: "Elsewhere" } },
    type: { narrow: { type: "Harbor work" } },
    blocked: { narrow: { blocked: true } },
    "blocked in one": { ...inOpen, narrow: { blocked: true } },
    oldest: { narrow: { order: "updated-asc" } },
    "first made in one": { ...inOpen, narrow: { order: "created-asc" } },
    "a time": { narrow: { updated: { min: T, max: T + 9_000 } } },
    "an owner's": { narrow: { ownerId: A.org } },
    "an owner's, a word": { q: "harbor", narrow: { ownerId: A.org } },
    "an owner's waiting": {
      sort: "waiting",
      state: "open",
      narrow: { ownerId: A.org },
    },
  };

  /** The org's Tenant, on its own storage: the reads below ask its list as its routes do. */
  const inOrg = <R>(
    f: (context: Tenant.Context, storage: DurableObjectState["storage"]) => R,
  ): Promise<R> =>
    runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.org)),
      (tenantDomain: TenantDomain, state: DurableObjectState) => {
        const context = tenantDomain.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no Tenant");
        return f(context, state.storage);
      },
    );

  /** `n` entries of a repository: `word` in the first `said`, account 7's as `most` says. */
  function put(
    sql: Tenant.Context["sql"],
    repoId: number,
    n: number,
    o: {
      readonly word: string;
      readonly said: number;
      readonly most: boolean;
      readonly shift: number;
      readonly kind: "issue" | "both";
    },
  ): void {
    sql.exec(
      "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, waiting_since, type_id, blocked) " +
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?1) " +
        "SELECT ?2, x, CASE WHEN x % 4 = 0 AND ?3 = 'both' THEN 'pull' ELSE 'issue' END, 'open', 'Entry', " +
        "CASE WHEN ?4 = 1 OR x % 50 = 0 THEN 7 ELSE 1 END, '[]', ?5 + x * 10, ?5 + x * 10, ?6, ?4 FROM c",
      n,
      repoId,
      o.kind,
      o.most ? 1 : 0,
      T + o.shift,
      o.most ? 77 : null,
    );
    sql.exec(
      "INSERT INTO reviews_words (rowid, title, body, comments) SELECT rowid, CASE WHEN number <= ? THEN ? ELSE 'entry' END, '', '' " +
        "FROM reviews WHERE repo_id = ?",
      o.said,
      o.word,
      repoId,
    );
    sql.exec(
      "INSERT INTO review_people (repo_id, number, account_id, roles, waiting_since) " +
        "SELECT repo_id, number, 7, 6, CASE kind WHEN 'pull' THEN waiting_since END FROM reviews " +
        "WHERE repo_id = ? AND author_id = 7",
      repoId,
    );
  }

  /** Every page of every query, whole: what each reader is told. */
  const told = (
    context: Tenant.Context,
    reader: Directory.Reader,
  ): Record<string, Reviews.ReviewsAnswer[]> =>
    Object.fromEntries(
      Object.entries(QUERIES).map(([name, q]) => {
        const pages: Reviews.ReviewsAnswer[] = [];
        let cursor: string | null = null;
        do {
          const page: Reviews.ReviewsAnswer = ReviewsOps.list(context, reader, {
            ...ALL,
            ...q,
            cursor,
            narrow: { ...q.narrow, count: true },
          });
          pages.push(page);
          cursor = page.cursor;
        } while (cursor !== null && pages.length < 60);
        expect(cursor, name).toBeNull();
        return [name, pages];
      }),
    );

  async function setUp(): Promise<void> {
    await addRepo(A.org, OPEN, "open", "public");
    await addRepo(A.org, SHARED, "shared", "private");
    await addRepo(A.org, OTHER, "other", "private");
    await tenant(A.org, "PUT", "/reach/base", await principalSeal("person"), {
      base: null,
    });
    await inOrg(({ sql }, storage) => {
      AuditSql.act(storage, { actor: Audit.NOBODY, now: 1 }, () => {
        sql.exec(
          "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
          SHARED,
          A.member,
        );
        sql.exec(
          "INSERT INTO access (repo_id, account_id, role) VALUES (?, ?, 'read')",
          SHARED,
          SCOUT,
        );
        sql.exec(
          "INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (?, 'read', NULL, 0)",
          KEEPER,
        );
        sql.exec(
          "INSERT INTO shut_out (repo_id, account_id) VALUES (?, ?)",
          OTHER,
          KEEPER,
        );
      });
      sql.exec(
        "INSERT INTO issue_types (type_id, name, is_enabled, created_at, updated_at) VALUES (77, 'Harbor work', 1, 0, 0)",
      );
      const few = { word: "harbor", most: false, kind: "both" } as const;
      put(sql, OPEN, 1300, { ...few, said: 1000, shift: 0 });
      put(sql, SHARED, 40, { ...few, said: 0, shift: 3 });
    });
  }

  /** What the reader mustn't notice: newer, older and between, and account 7's nearly all. */
  function fill(context: Tenant.Context, kind: "issue" | "both"): void {
    const { sql } = context;
    put(sql, OTHER, 4400, {
      word: "harbor anchor",
      said: 4400,
      most: true,
      shift: -15_005,
      kind,
    });
    // A token that opens its pull requests may know its milestones.
    if (kind === "both")
      sql.exec(
        "INSERT INTO repo_milestones (repo_id, number, title, title_lc, deleted) VALUES (?, 1, 'Elsewhere', 'elsewhere', 0)",
        OTHER,
      );
  }

  for (const [name, reader] of Object.entries(READERS))
    it(
      "is told the same whatever the others hold: " + name,
      { timeout: 120_000 },
      async () => {
        await setUp();
        const before = await inOrg((context) => told(context, reader));
        const after = await inOrg((context) => {
          fill(context, "both");
          return told(context, reader);
        });
        for (const q of Object.keys(QUERIES))
          expect.soft(after[q], q).toEqual(before[q]);
        // And it finds what it reads: every entry, once.
        const readable =
          reader === MEMBER || name === "an agent kept out of one"
            ? 1340
            : name === "a token held to one repository" ||
                name === "an agent with a role on one"
              ? 40
              : 1300;
        const found = (after["all"] ?? []).flatMap((p) =>
          p.reviews.map((r) => `${String(r.repoId)}#${String(r.number)}`),
        );
        expect(new Set(found).size).toBe(found.length);
        expect(found.length).toBe(readable);
        expect(
          (after["a word in one"] ?? []).flatMap((p) => p.reviews),
        ).toHaveLength(1000);
      },
    );

  it(
    "is told the same whatever the others hold: a token without issues",
    { timeout: 120_000 },
    async () => {
      const reader = account(A.person, {
        tokenScopes: { metadata: "read", pull_requests: "read" },
      });
      await setUp();
      const before = await inOrg((context) => told(context, reader));
      const after = await inOrg((context) => {
        fill(context, "issue");
        return told(context, reader);
      });
      for (const q of Object.keys(QUERIES))
        expect.soft(after[q], q).toEqual(before[q]);
      expect((after["all"] ?? []).flatMap((p) => p.reviews)).toHaveLength(1310);
    },
  );

  /**
   * `n` more of the org's repositories from id `from`, of every kind: a third public, some archived, without a
   * wiki or never pushed to. Each of three teams and each person and agent below is given a few of `given`.
   */
  function many(
    { sql }: Tenant.Context,
    storage: DurableObjectState["storage"],
    from: number,
    n: number,
    given: boolean,
  ): void {
    AuditSql.act(storage, { actor: Audit.NOBODY, now: 1 }, () => {
      sql.exec(
        "WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i + 1 < ?1) " +
          "INSERT INTO repos (repo_id, name, owner_id, visibility, archived, has_wiki, pushed_at, created_at, updated_at) " +
          "SELECT ?2 + i, 'm-' || (?2 + i), CASE WHEN ?5 = 1 AND i % 41 = 0 THEN ?4 ELSE ?3 END, " +
          "CASE WHEN i % 3 = 0 THEN 'public' ELSE 'private' END, i % 7 = 0, i % 5 <> 0, " +
          "CASE WHEN i % 11 = 0 THEN 0 ELSE 1000 + (i * 7919) % 500 END, 0, 0 FROM c",
        n,
        from,
        A.org,
        MACHINE,
        given ? 1 : 0,
      );
      if (!given) return;
      sql.exec(
        "INSERT INTO accounts (account_id, login, kind, name, owner_id) VALUES (?, 'keeps-one', 'User', '', NULL), (?, 'machine', 'Bot', '', ?)",
        MAKER,
        MACHINE,
        MAKER,
      );
      for (const [k, id] of [IN_TEAMS, MAKER, SCOUT, KEEPER].entries())
        sql.exec(
          "INSERT INTO access (repo_id, account_id, role) SELECT repo_id, ?, 'read' FROM repos WHERE repo_id >= ? AND repo_id % 13 = ?",
          id,
          from,
          k,
        );
      sql.exec(
        "INSERT INTO shut_out (repo_id, account_id) SELECT repo_id, ? FROM repos WHERE repo_id >= ? AND repo_id % 17 = 0",
        KEEPER,
        from,
      );
      for (const [k, team] of [81, 82, 83].entries()) {
        sql.exec(
          "INSERT INTO teams (team_id, slug, name) VALUES (?1, 't' || ?1, 't')",
          team,
        );
        sql.exec(
          "INSERT INTO team_grants (repo_id, team_id, role) SELECT repo_id, ?, 'read' FROM repos WHERE repo_id >= ? AND repo_id % 19 = ?",
          team,
          from,
          k,
        );
        // The third is somebody else's.
        const who = k === 2 ? 8009 : IN_TEAMS;
        sql.exec(
          "INSERT INTO team_members (team_id, account_id, added_at) VALUES (?, ?, 0)",
          team,
          who,
        );
        sql.exec(
          "INSERT INTO team_ranks (account_id, repo_id, rank, team_id) SELECT ?, repo_id, 1, team_id FROM team_grants WHERE team_id = ?",
          who,
          team,
        );
      }
    });
  }
  const [IN_TEAMS, MAKER, MACHINE] = [8001, 8002, 2 ** 30 + 9];
  const LISTERS: Readonly<Record<string, Directory.Reader>> = {
    ...READERS,
    "somebody in two teams": account(IN_TEAMS),
    "the maker of an agent with repositories": account(MAKER),
    "that agent": account(MACHINE, { accounts: [MACHINE, MAKER] }),
    "an agent given all, its person two teams' worth": account(KEEPER, {
      accounts: [KEEPER, IN_TEAMS],
    }),
    "a token held to a few": account(IN_TEAMS, {
      tokenRepos: [30_000, 30_001, 30_002, 30_014, 30_019],
    }),
  };

  it("lists the repositories each reader reads, newest first: all that their role reaches, and no other", async () => {
    await setUp();
    await inOrg((context, storage) => {
      many(context, storage, 30_000, 600, true);
      const { sql } = context;
      let some = 0;
      for (const [name, reader] of Object.entries(LISTERS))
        for (const visits of [true, false])
          for (const archived of [null, true, false])
            for (const isPublic of [null, true, false])
              for (const wikiOf of [undefined, { owner: undefined }])
                for (const limit of [7, 1000]) {
                  // The rule itself, asked of every repository there is.
                  const rank = DirectoryOps.readerRank(reader, visits);
                  const token = DirectoryOps.readerGrants(reader);
                  const all = sql
                    .exec<{ repoId: number; isPublic: number }>(
                      "SELECT r.repo_id AS repoId, r.visibility = 'public' AS isPublic FROM repos r WHERE (" +
                        rank.sql +
                        ") > 0" +
                        (archived === null
                          ? ""
                          : " AND r.archived = " + (archived ? "1" : "0")) +
                        (isPublic === null
                          ? ""
                          : " AND r.visibility " +
                            (isPublic ? "=" : "<>") +
                            " 'public'") +
                        (wikiOf === undefined ? "" : " AND r.has_wiki = 1") +
                        " ORDER BY r.pushed_at DESC, r.repo_id DESC",
                      ...rank.args,
                    )
                    .toArray()
                    .map((r) => ({ ...r, isPublic: r.isPublic === 1 }))
                    .filter(
                      (r) =>
                        token === null ||
                        token.includes(r.repoId) ||
                        (visits && r.isPublic),
                    )
                    .slice(0, limit);
                  some += all.length;
                  expect(
                    DirectoryOps.readable(context, reader, {
                      visits,
                      archived,
                      isPublic,
                      wikiOf,
                      limit,
                    }),
                    JSON.stringify([name, visits, archived, isPublic, limit]),
                  ).toEqual(all);
                }
      expect(some).toBeGreaterThan(10_000);
    });
  });

  it("reads no more for them however many repositories the owner has", async () => {
    await setUp();
    const rowsOf = (context: Tenant.Context): Record<string, number> =>
      Object.fromEntries(
        Object.entries(LISTERS).flatMap(([name, reader]) =>
          [true, false].map((visits) => {
            const cursors: { readonly rowsRead: number }[] = [];
            const sql = new Proxy(context.sql, {
              get(target, key) {
                if (key !== "exec") return Reflect.get(target, key) as unknown;
                return (query: string, ...bindings: unknown[]) => {
                  const cursor = target.exec(query, ...bindings);
                  cursors.push(cursor);
                  return cursor;
                };
              },
            });
            DirectoryOps.readable({ ...context, sql }, reader, {
              visits,
              archived: false,
              isPublic: null,
              limit: 51,
            });
            return [
              name + (visits ? ", visiting" : ""),
              cursors.reduce((n, c) => n + c.rowsRead, 0),
            ];
          }),
        ),
      );
    const [few, lots] = await inOrg((context, storage) => {
      many(context, storage, 30_000, 600, true);
      const before = rowsOf(context);
      many(context, storage, 40_000, 6_000, false);
      return [before, rowsOf(context)] as const;
    });
    console.log("readable rows: " + JSON.stringify({ few, lots }));
    for (const [name, n] of Object.entries(few))
      expect.soft(lots[name], name).toBeLessThanOrEqual(n + 60);
    // One of the teams is given 1,000 of them too.
    const teamed = await inOrg((context, storage) => {
      const { sql } = context;
      AuditSql.act(storage, { actor: Audit.NOBODY, now: 1 }, () => {
        sql.exec(
          "INSERT INTO team_grants (repo_id, team_id, role) SELECT repo_id, 81, 'read' FROM repos WHERE repo_id >= 40000 AND repo_id < 41000",
        );
        sql.exec(
          "INSERT INTO team_ranks (account_id, repo_id, rank, team_id) SELECT ?, repo_id, 1, 81 FROM repos WHERE repo_id >= 40000 AND repo_id < 41000",
          IN_TEAMS,
        );
      });
      return rowsOf(context)["somebody in two teams, visiting"] ?? 0;
    });
    console.log("a team given 1,000: " + String(teamed));
    expect(teamed).toBeLessThan(5_000);
  });

  it("finds an owner's public entries for anyone who names it, with their own role there or none", async () => {
    await setUp();
    const found = (reader: Directory.Reader, ownerId: number) =>
      inOrg((context) => {
        const a = ReviewsOps.list(context, reader, {
          ...ALL,
          narrow: { ownerId, count: true },
        });
        return {
          total: a.total,
          roles: new Map(a.reviews.map((x) => [x.repoId, x.role])),
        };
      });
    // Past 1,000 walked, a count says "at least".
    const total = { count: 1000, capped: true };
    const [person, scout, held] = [
      READERS["somebody outside"] ?? MEMBER,
      READERS["an agent with a role on one"] ?? MEMBER,
      READERS["a token held to one repository"] ?? MEMBER,
    ];
    expect(await found(person, A.org)).toEqual({
      total,
      roles: new Map([[OPEN, "read"]]),
    });
    // An agent's own lists are what it has a role on; an owner's are what it reads there.
    expect((await found(scout, A.org)).total).toEqual(total);
    // A token's own repositories, and the public ones as a visitor reads them. The newest are the open one's.
    expect((await found(held, A.org)).roles).toEqual(new Map([[OPEN, null]]));
    expect((await found(person, 12345)).roles.size).toBe(0);

    // The whole way, from someone whose home has never heard of the owner.
    const outsider = await readsClaim("member");
    await addRepo(A.person, 621, "atlas", "public");
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.person)),
      (_: TenantDomain, state: DurableObjectState) => {
        const few = { word: "harbor", said: 1, most: false, shift: 0 } as const;
        put(state.storage.sql, 621, 3, { ...few, kind: "issue" });
        put(state.storage.sql, REPOS.personRepo, 2, { ...few, kind: "issue" });
      },
    );
    const whole = await service(
      "GET",
      "/reads/reviews?state=all&count=1&ownerId=" + String(A.person),
      outsider,
    );
    expect(whole.status).toBe(200);
    const answer = await whole.json<Reads.ReviewsAnswer>();
    expect(answer.reviews).toHaveLength(5);
    expect(answer.total).toEqual({ count: 5, capped: false });
  });

  it(
    "finds what somebody is asked in however many repositories they read, and says how many another list keeps to (#839)",
    { timeout: 300_000 },
    async () => {
      await setUp();
      const reader = account(IN_TEAMS);
      const listed = await inOrg((context, storage) => {
        const { sql } = context;
        const exec = sql.exec.bind(sql);
        // 1,001 private repositories, the first pushed to longest ago. In each: a pull request that asks them for a
        // review, an issue that's theirs, and two of somebody else's.
        sql.exec(
          "WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 1000) " +
            "INSERT INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) " +
            "SELECT 50000 + i, 'g-' || i, ?, 'private', 0, 0, i FROM c",
          A.org,
        );
        sql.exec(
          "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4) " +
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at, waiting_since) " +
            "SELECT r.repo_id, x, CASE x WHEN 1 THEN 'pull' ELSE 'issue' END, 'open', 'Entry', " +
            "CASE x WHEN 2 THEN ? ELSE 1 END, '[]', r.repo_id * 100 + x, r.repo_id * 100 + x " +
            "FROM repos r, c WHERE r.repo_id >= 50000",
          IN_TEAMS,
        );
        sql.exec(
          "INSERT INTO review_people (repo_id, number, account_id, roles, waiting_since) " +
            "SELECT repo_id, number, ?, 7, waiting_since FROM reviews WHERE repo_id >= 50000 AND number = 1",
          IN_TEAMS,
        );
        const give = (from: number, to: number): void => {
          AuditSql.act(storage, { actor: Audit.NOBODY, now: 1 }, () => {
            sql.exec(
              "INSERT INTO access (repo_id, account_id, role) SELECT repo_id, ?, 'write' FROM repos WHERE repo_id >= ? AND repo_id < ?",
              IN_TEAMS,
              50_000 + from,
              50_000 + to,
            );
          });
        };
        const read = (q: Partial<Reviews.Query>) => {
          const counted: ReturnType<typeof sql.exec>[] = [];
          Object.defineProperty(sql, "exec", {
            configurable: true,
            value: (text: string, ...b: unknown[]) => {
              const c = exec(text, ...b);
              counted.push(c);
              return c;
            },
          });
          try {
            const { reviews, heldTo, total } = ReviewsOps.list(
              context,
              reader,
              {
                ...ALL,
                ...q,
                narrow: { ...q.narrow, count: q.sort !== "waiting" },
              },
            );
            return {
              first: reviews.some((r) => r.repoId === 50_000),
              heldTo,
              total,
              rows: counted.reduce((n, c) => n + c.rowsRead, 0),
            };
          } finally {
            Reflect.deleteProperty(sql, "exec");
          }
        };
        // Oldest first, so the repository pushed to longest ago is on the first page if it's in the list at all.
        const order = "updated-asc" as const;
        const lists = {
          requested: { narrow: { requestedId: IN_TEAMS, order } },
          assigned: { narrow: { involvedId: IN_TEAMS, order } },
          mentioned: { narrow: { mentionedId: IN_TEAMS, order } },
          written: { narrow: { authorId: IN_TEAMS, order } },
          "involved in": { narrow: { involvesId: IN_TEAMS, order } },
          "waiting on them": {
            filter: "involved",
            state: "open",
            sort: "waiting",
          },
          everything: { narrow: { order } },
        } as const;
        const all = () =>
          Object.fromEntries(
            Object.entries(lists).map(([name, q]) => [name, read(q)]),
          );
        // They're in all 1,001 of them, and read 49, and one that's public.
        give(0, 49);
        const fifty = all();
        give(49, 1_000);
        const thousand = all();
        give(1_000, 1_001);
        return { fifty, thousand, past: all() };
      });
      const { fifty, thousand, past } = listed;
      for (const [name, a] of Object.entries(fifty)) {
        // Being in others they can't open is neither listed, counted nor said.
        expect
          .soft(a, name)
          .toMatchObject({ first: name !== "everything", heldTo: undefined });
        if (name !== "waiting on them" && name !== "everything")
          expect.soft(a.total, name).toEqual({
            count: name === "involved in" ? 98 : 49,
            capped: false,
          });
      }
      for (const [name, a] of Object.entries(thousand))
        if (name === "everything")
          expect.soft(a, name).toMatchObject({ first: false, heldTo: 50 });
        else {
          expect
            .soft(a, name)
            .toMatchObject({ first: true, heldTo: undefined });
          if (name !== "waiting on them" && name !== "involved in")
            expect.soft(a.total, name).toEqual({ count: 1000, capped: false });
        }
      // Past as many as an owner has unless an administrator raises it, their own lists say so too.
      for (const [name, a] of Object.entries(past))
        expect.soft(a.heldTo, name).toBe(name === "everything" ? 50 : 1_000);
      const { read } = declared(TENANT_ROUTES, "GET", "/reviews");
      for (const [name, a] of Object.entries({ ...thousand, ...past }))
        expect.soft(a.rows, name).toBeLessThanOrEqual(read);
    },
  );

  it("reads a bounded number of rows however much there is and however many repositories", async () => {
    await setUp();
    const read = await inOrg((context) => {
      const { sql } = context;
      const exec = sql.exec.bind(sql);
      const out: Record<string, number> = {};
      for (const [repos, each] of [
        [1, 3000],
        [50, 60],
        [50, 240],
        [300, 40],
      ] as const) {
        sql.exec("DELETE FROM reviews");
        sql.exec("DELETE FROM reviews_words");
        sql.exec("DELETE FROM review_people");
        for (let i = 0; i < repos; i++) {
          sql.exec(
            "INSERT OR IGNORE INTO repos (repo_id, name, owner_id, visibility, created_at, updated_at, pushed_at) VALUES (?, ?, ?, 'public', 0, 0, ?)",
            2000 + i,
            "r" + String(i),
            A.org,
            i,
          );
          put(sql, 2000 + i, each, {
            word: "harbor",
            said: each,
            most: false,
            shift: i,
            kind: "both",
          });
        }
        for (const [name, q] of Object.entries(QUERIES))
          for (const who of ["signed out", "an agent kept out of one"]) {
            const asked = q.repoId === undefined ? null : 2000;
            const counted: ReturnType<typeof sql.exec>[] = [];
            Object.defineProperty(sql, "exec", {
              configurable: true,
              value: (text: string, ...b: unknown[]) => {
                const c = exec(text, ...b);
                counted.push(c);
                return c;
              },
            });
            try {
              ReviewsOps.list(context, READERS[who] ?? MEMBER, {
                ...ALL,
                ...q,
                repoId: asked,
                // Nobody counts what's waiting.
                narrow: { ...q.narrow, count: q.sort !== "waiting" },
              });
            } finally {
              Reflect.deleteProperty(sql, "exec");
            }
            out[`${String(repos)}x${String(each)} ${who}: ${name}`] =
              counted.reduce((n, c) => n + c.rowsRead, 0);
          }
      }
      return out;
    });
    // Within what a page is declared to read (tenant-routes.ts); the longest waiting reads every pull
    // request open here, by one index, so it alone grows with something.
    const most = declared(TENANT_ROUTES, "GET", "/feed/pull").read;
    for (const [name, rows] of Object.entries(read))
      expect.soft(rows, name).toBeLessThanOrEqual(most);
  });
});

describe("a search ranked by relevance (rank=bm25)", () => {
  beforeEach(buildWorld);

  // A stranger's public repositories, in the fact store only; the member reads neither's Tenant.
  const stranger = (
    id: number,
    name: string,
    description: string,
  ): RepoFacts => ({
    id,
    tenant: 9100,
    owner: "stranger",
    name,
    createdAt: 1,
    epoch: 0,
    stateV: 1,
    visSeq: 1,
    public: true,
    description,
    entry: {
      ownerId: 9100,
      parentId: null,
      updatedAt: 1,
      lastPush: null,
      refs: 1,
      openPulls: 0,
    },
  });

  const search = async (query: string): Promise<Reads.SearchAnswer> => {
    const res = await service(
      "GET",
      "/reads/search?" + query,
      await readsClaim("member"),
    );
    expect(res.status).toBe(200);
    return res.json<Reads.SearchAnswer>();
  };

  it("ranks every public repository with the reader's own, the exact name first", async () => {
    await addRepo(A.org, 721, "quillwort", "private");
    await addRepo(A.member, 724, "quillwort-garden", "public");
    const w = { reads: reads(env.facts), expected: FACTS_MIGRATIONS };
    await indexFacts(w, [
      {
        ...stranger(722, "quillwort-tools", "quillwort quillwort"),
        pushedAt: 300,
      },
      {
        ...stranger(
          723,
          "notes",
          "about quillwort, among many other words in a long description",
        ),
        pushedAt: 500,
      },
      // The member's own public repository is in the store too: taken once, as theirs.
      { ...stranger(724, "quillwort-garden", "a garden"), tenant: A.member },
    ]);
    const a = await search("q=quillwort&rank=bm25&count=1");
    expect(a.repos.map((r) => r.repoId)).toEqual([721, 722, 724, 723]);
    const byId = new Map(a.repos.map((r) => [r.repoId, r]));
    expect(byId.get(721)).toMatchObject({ visibility: "private" });
    expect(byId.get(722)).toMatchObject({
      ownerLogin: "stranger",
      ownerId: 9100,
      visibility: "public",
      role: null,
    });
    expect(byId.get(724)?.role).not.toBeNull();
    expect(a.total).toEqual({ count: 4, capped: false });
    // Paged by offset, in the same order.
    const seen: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 6; i++) {
      const p: Reads.SearchAnswer = await search(
        "q=quillwort&rank=bm25&limit=1" +
          (cursor === null ? "" : "&cursor=" + cursor),
      );
      seen.push(...p.repos.map((r) => r.repoId));
      cursor = p.cursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual([721, 722, 724, 723]);
    // sort=updated: the newest push first, never pushed last.
    const updated = await search("q=quillwort&rank=bm25&sort=updated");
    expect(updated.repos.map((r) => r.repoId)).toEqual([723, 722, 721, 724]);
  });

  it("refuses another rank, a cursor it didn't give, and too many words", async () => {
    const claim = await readsClaim("member");
    for (const bad of [
      "q=a&rank=stars",
      "q=a&sort=updated",
      "q=a&rank=bm25&cursor=nope",
      "q=" +
        Array.from({ length: 17 }, (_, i) => "w" + String(i)).join("+") +
        "&rank=bm25",
    ])
      expect((await service("GET", "/reads/search?" + bad, claim)).status).toBe(
        400,
      );
  });
});

const BY_NAME = Merge.repoOrder({ sort: "name", direction: "asc" });

describe("the merge", () => {
  const entry = (name: string, repoId: number) => ({
    repoId,
    name,
    ownerId: 1,
    ownerLogin: "o",
    visibility: "public" as const,
    createdAt: 0,
    description: null,
    topics: [],
    defaultBranch: null,
    parentId: null,
    updatedAt: 0,
    pushedAt: null,
    lastPush: null,
    refs: 0,
    openPulls: 0,
    role: "read" as const,
  });

  it("takes nothing past the nearest source that has more", () => {
    const m = Merge.mergePages(
      BY_NAME,
      [
        {
          tenantId: 1,
          items: [entry("b", 1)],
          cursor: BY_NAME.after(entry("b", 1)),
        },
        { tenantId: 2, items: [entry("a", 2), entry("c", 3)], cursor: null },
      ],
      new Map(),
      10,
    );
    expect(m.items.map((e) => e.name)).toEqual(["a", "b"]);
    expect(m.positions.get(1)).toBe(BY_NAME.after(entry("b", 1)));
    expect(m.positions.get(2)).toBe(BY_NAME.after(entry("a", 2)));
  });

  it("ends a source that answered everything, and a cursor of all ends is null", () => {
    const m = Merge.mergePages(
      BY_NAME,
      [{ tenantId: 1, items: [entry("a", 1)], cursor: null }],
      new Map(),
      10,
    );
    expect(m.positions.get(1)).toBe(Merge.END);
    expect(Merge.encodeCursor(m.positions)).toBeNull();
  });

  it("merges events by each source's floor: every event once, in falling floors, at any page size", () => {
    let seed = 7;
    const rand = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    for (let round = 0; round < 50; round++) {
      // Three sources, each a feed newest-first by seq, with `at` that wanders.
      const feeds = [1, 2, 3].map((tenantId) => {
        const n = rand(12);
        const items = Array.from({ length: n }, (_, i) => ({
          seq: n - i,
          at: rand(1000),
          repoId: 1,
          actorId: null,
          kind: "k",
          payload: {},
          subject: { kind: "ref", id: "refs/heads/main" },
          title: null,
        }));
        return { tenantId, items };
      });
      const pull = (tenantId: number, cursor: string | null, limit: number) => {
        const items = (feeds.find((f) => f.tenantId === tenantId)?.items ?? [])
          .filter((e) => cursor === null || e.seq < Number(cursor))
          .slice(0, limit);
        const more =
          items.length === limit &&
          (feeds.find((f) => f.tenantId === tenantId)?.items ?? []).some(
            (e) => e.seq < (items.at(-1)?.seq ?? 0),
          );
        return { items, cursor: more ? String(items.at(-1)?.seq) : null };
      };
      const limit = 1 + rand(4);
      const seen: Reads.MergedEvent[] = [];
      let positions: Merge.Positions = new Map();
      for (let i = 0; i < 200; i++) {
        const pages = feeds
          .filter((f) => positions.get(f.tenantId) !== Merge.END)
          .map((f) => ({
            tenantId: f.tenantId,
            ...pull(
              f.tenantId,
              Merge.eventsCursor(positions.get(f.tenantId) ?? null),
              limit,
            ),
          }));
        const m = Merge.mergeEvents(pages, positions, limit);
        seen.push(...m.items);
        const c = Merge.encodeCursor(m.positions);
        if (c === null) break;
        positions = Merge.decodeCursor(c);
      }
      const want = feeds
        .flatMap((f) => f.items.map((e) => f.tenantId + "." + String(e.seq)))
        .toSorted();
      expect(
        seen.map((e) => String(e.tenantId) + "." + String(e.seq)).toSorted(),
      ).toEqual(want);
      // Within a source, newest seq first.
      for (const f of feeds) {
        const seqs = seen
          .filter((e) => e.tenantId === f.tenantId)
          .map((e) => e.seq);
        expect(seqs).toEqual(seqs.toSorted((a, b) => b - a));
      }
    }
  });

  it("keeps a source it took nothing from on its first page", () => {
    const m = Merge.mergePages(
      BY_NAME,
      [
        { tenantId: 1, items: [entry("a", 1)], cursor: null },
        { tenantId: 2, items: [entry("b", 2)], cursor: null },
      ],
      new Map(),
      1,
    );
    expect(m.items.map((e) => e.name)).toEqual(["a"]);
    expect([...m.positions]).toEqual([
      [1, Merge.END],
      [2, null],
    ]);
    expect(Merge.encodeCursor(m.positions)).not.toBeNull();
  });

  it("tails events by each source's ceiling: every new event once, at any page size", () => {
    let seed = 11;
    const rand = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    for (let round = 0; round < 50; round++) {
      // Three sources, each a feed oldest-first by seq, with `at` that wanders.
      const feeds = [1, 2, 3].map((tenantId) => ({
        tenantId,
        items: Array.from({ length: rand(12) }, (_, i) => ({
          seq: i + 1,
          at: rand(1000),
          repoId: 1,
          actorId: null,
          kind: "k",
          payload: {},
          subject: { kind: "ref", id: "refs/heads/main" },
          title: null,
        })),
      }));
      const pull = (tenantId: number, after: number, limit: number) => {
        const left = (
          feeds.find((f) => f.tenantId === tenantId)?.items ?? []
        ).filter((e) => e.seq > after);
        const items = left.slice(0, limit);
        const head = items.at(-1)?.seq ?? after;
        return {
          items,
          cursor: left.length > limit ? String(head) : null,
          head,
        };
      };
      const limit = 1 + rand(4);
      const seen: Reads.MergedEvent[] = [];
      let positions: Merge.Positions = new Map(
        feeds.map((f) => [f.tenantId, "0"]),
      );
      for (let i = 0; i < 200; i++) {
        const pages = feeds.map((f) => ({
          tenantId: f.tenantId,
          ...pull(f.tenantId, Merge.tailSeq(positions.get(f.tenantId)), limit),
        }));
        const m = Merge.mergeTail(pages, positions, limit);
        seen.push(...m.items);
        positions = Merge.decodeCursor(Merge.encodeCursor(m.positions));
        if (m.items.length === 0) break;
      }
      expect(
        seen.map((e) => String(e.tenantId) + "." + String(e.seq)).toSorted(),
      ).toEqual(
        feeds
          .flatMap((f) =>
            f.items.map((e) => String(f.tenantId) + "." + String(e.seq)),
          )
          .toSorted(),
      );
    }
  });

  it("round-trips a compound cursor", () => {
    const p = new Map<number, Merge.Position>([
      [1, null],
      [2, "name.asc.3.b"],
      [3, Merge.END],
    ]);
    const c = Merge.encodeCursor(p);
    expect(c).not.toBeNull();
    expect([...Merge.decodeCursor(c)]).toEqual([...p]);
  });
});

describe("what a merge got done, for Home (githost#218)", () => {
  beforeEach(buildWorld);

  const now = Date.now();
  // Two quarter hours: what spent between them is no part of this.
  const quarter = Math.floor(now / 900_000) * 900_000;
  const bounds = [quarter - 900_000, quarter].join(",");
  /** An issue's closing or reopening, as the repository's replication sends it. */
  const issue = (
    seq: number,
    repoId: number,
    n: number,
    kind: "issues.closed" | "issues.reopened",
    payload: Readonly<Record<string, unknown>>,
    at = now - 60_000 + seq,
    by: number = A.person,
  ): Ingest.StreamEvent => ({
    type: "feed/event",
    // Past the stream's repo/created (seq 1).
    seq: seq + 10,
    at,
    repoId,
    actorId: by,
    actorHome: null,
    kind,
    payload,
    involved: [],
    subject: { kind: "issue", id: String(n) },
    title: "Issue " + String(n),
  });
  const closed = (
    seq: number,
    repoId: number,
    n: number,
    pull: number | null,
  ) =>
    issue(seq, repoId, n, "issues.closed", {
      event: "closed",
      stateReason: "completed",
      commitOid: null,
      pull,
    });
  const doneFor = async (who: Who, since = 0) =>
    (
      (await tenant(
        A.org,
        "GET",
        "/agents/home?at=" +
          bounds +
          "&month=" +
          bounds +
          "&since=" +
          String(since),
        await principalSeal(who),
      )) as Listing.Home
    ).done;
  const issues = (d: Listing.Home["done"]) => d.closed.map((o) => o.issue);

  it("holds each issue closed as done, by a merge, a push or an agent, once, newest first, and lets one opened again go", async () => {
    const ledger = { kind: "repo", id: REPOS.orgRepo } as const;
    await deliver(A.org, ledger, [
      closed(1, REPOS.orgRepo, 1, 5),
      closed(2, REPOS.orgRepo, 2, 6),
      // Closed by a person's own hand, or as not planned: nothing to tell them.
      closed(3, REPOS.orgRepo, 3, null),
      issue(4, REPOS.orgRepo, 4, "issues.closed", {
        event: "closed",
        stateReason: "not_planned",
        pull: 7,
      }),
    ]);
    // The same closing again, as a replayed batch brings it: still one.
    await deliver(A.org, ledger, [closed(5, REPOS.orgRepo, 1, 5)]);
    const d = await doneFor("person");
    expect(issues(d)).toEqual([2, 1]);
    expect(d.closed[0]).toMatchObject({
      repoId: REPOS.orgRepo,
      pull: 6,
      title: "Issue 2",
    });
    expect(d.more).toBe(false);
    // Only what closed since the time asked.
    expect(issues(await doneFor("person", now - 60_000 + 1))).toEqual([2]);
    // Opened again, it isn't done.
    await deliver(A.org, ledger, [
      issue(6, REPOS.orgRepo, 2, "issues.reopened", { event: "reopened" }),
    ]);
    expect(issues(await doneFor("person"))).toEqual([1]);
    // A commit pushed straight to the default branch closed one, and an agent another with neither (githost#1114).
    const oid = "a".repeat(40);
    const byHand = { event: "closed", stateReason: "completed", pull: null };
    await deliver(A.org, ledger, [
      issue(7, REPOS.orgRepo, 7, "issues.closed", {
        ...byHand,
        commitOid: oid,
      }),
      issue(
        8,
        REPOS.orgRepo,
        8,
        "issues.closed",
        { ...byHand, commitOid: null },
        undefined,
        A.agent,
      ),
      // Closed by an agent as a duplicate: closed, but nothing got done.
      issue(
        9,
        REPOS.orgRepo,
        9,
        "issues.closed",
        { ...byHand, stateReason: "duplicate", commitOid: null },
        undefined,
        A.agent,
      ),
    ]);
    const { closed: all } = await doneFor("person");
    expect(all.map(({ issue: n, pull, commit }) => [n, pull, commit])).toEqual([
      [8, null, undefined],
      [7, null, oid],
      [1, 5, undefined],
    ]);
    // What the agent did, its commit told once its push is read; one that a merge closed keeps its pull request.
    const said = (
      seq: number,
      n: number,
      did: Outcomes.Did,
    ): Ingest.StreamEvent => ({
      type: "review/upsert",
      seq: seq + 10,
      at: now,
      entry: {
        repoId: REPOS.orgRepo,
        number: n,
        kind: "issue",
        state: "closed",
        title: "Closed",
        authorId: A.person,
        authorRelation: "none",
        blocked: false,
        blocking: false,
        involved: [],
        assignees: [],
        requested: [],
        labelIds: [],
        parent: null,
        typeId: null,
        milestone: null,
        createdAt: 0,
        closedAt: now,
        mergedAt: null,
        queue: null,
        updatedAt: now,
        comments: 0,
        pull: null,
      },
      added: { mentioned: [], commenter: null },
      text: { body: "", comments: "" },
      did,
    });
    const did = { commit: "b".repeat(40), comment: 31 };
    await deliver(A.org, ledger, [said(10, 8, did), said(11, 1, did)]);
    expect(
      (await doneFor("person")).closed.map((o) => [
        o.issue,
        o.pull,
        o.commit,
        o.comment,
      ]),
    ).toEqual([
      [8, null, did.commit, did.comment],
      [7, null, oid, undefined],
      [1, 5, undefined, undefined],
    ]);
    // Opened again, those go too; and one that a merge closed later is there once, as it was last closed, even if its
    // opening was never heard (the release before this one doesn't know of them).
    await deliver(A.org, ledger, [
      issue(12, REPOS.orgRepo, 8, "issues.reopened", { event: "reopened" }),
      closed(13, REPOS.orgRepo, 7, 12),
    ]);
    expect(
      (await doneFor("person")).closed.map((o) => [o.issue, o.pull]),
    ).toEqual([
      [7, 12],
      [1, 5],
    ]);
  });

  it("says what the pull request that closed it is called, where it's known (githost#1133)", async () => {
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.org)),
      (_: TenantDomain, state: DurableObjectState) => {
        // 6 is an issue: nothing calls it a pull request.
        for (const [number, kind] of [
          [5, "pull"],
          [6, "issue"],
        ] as const)
          state.storage.sql.exec(
            "INSERT INTO reviews (repo_id, number, kind, state, title, author_id, involved, updated_at) " +
              "VALUES (?, ?, ?, 'closed', 'Show tomorrow''s tides', ?, '[]', 0)",
            REPOS.orgRepo,
            number,
            kind,
            A.person,
          );
      },
    );
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      closed(1, REPOS.orgRepo, 1, 5),
      closed(2, REPOS.orgRepo, 2, 6),
    ]);
    expect(
      (await doneFor("person")).closed.map((o) => [o.issue, o.pullTitle]),
    ).toEqual([
      [2, undefined],
      [1, "Show tomorrow's tides"],
    ]);
  });

  it("leaves out an issue deleted since (githost#551)", async () => {
    const ledger = { kind: "repo", id: REPOS.orgRepo } as const;
    const gone: Ingest.StreamEvent = {
      type: "review/removed",
      // Past the closings' (`issue` adds 10).
      seq: 20,
      at: now,
      repoId: REPOS.orgRepo,
      number: 2,
      purged: false,
    };
    await deliver(A.org, ledger, [
      closed(1, REPOS.orgRepo, 1, 5),
      closed(2, REPOS.orgRepo, 2, 6),
    ]);
    expect(issues(await doneFor("person"))).toEqual([2, 1]);
    await deliver(A.org, ledger, [gone]);
    expect(issues(await doneFor("person"))).toEqual([1]);
  });

  it("shows only what's still here, counting toward the shown only those, and says there's more", async () => {
    const open = 2_000_001;
    await addRepo(A.org, open, "open-ledger", "public");
    await deliver(A.org, { kind: "repo", id: open }, [closed(1, open, 9, 20)]);
    await deliver(A.org, { kind: "repo", id: REPOS.orgRepo }, [
      closed(1, REPOS.orgRepo, 1, 5),
      closed(2, REPOS.orgRepo, 2, 6),
    ]);
    expect(issues(await doneFor("person"))).toEqual([2, 1, 9]);
    // Deleted, a repository's closings leave with it.
    await deliver(A.org, { kind: "repo", id: open }, [
      { type: "repo/deleted", seq: 20, at: now, repoId: open },
    ]);
    expect(issues(await doneFor("person"))).toEqual([2, 1]);
    // More closed than are answered: the newest, and "more".
    const last = OutcomesOps.DONE + 1;
    await deliver(
      A.org,
      { kind: "repo", id: REPOS.orgRepo },
      Array.from({ length: last - 2 }, (_, i) =>
        closed(i + 3, REPOS.orgRepo, i + 3, i + 7),
      ),
    );
    const owner = await doneFor("person");
    expect(issues(owner)).toEqual(
      Array.from({ length: OutcomesOps.DONE }, (_, i) => last - i),
    );
    expect(owner.more).toBe(true);
    // GET /agents/home is the Tenant's owners' (githost#209): a member reads none of it.
    await expect(doneFor("member")).rejects.toThrow(/404/);
  });

  it("reads a few rows however many closed in the 9 days", async () => {
    const home = (who: Who) =>
      rowsOf(env.TenantDomain.getByName("t" + String(A.org)), async () =>
        doneFor(who),
      );
    const before = { person: await home("person") };
    // 200 closings, in batches of 100, the most one takes.
    for (const b of [0, 100])
      await deliver(
        A.org,
        { kind: "repo", id: REPOS.orgRepo },
        Array.from({ length: 100 }, (_, i) =>
          closed(b + i + 1, REPOS.orgRepo, b + i + 1, 1000 + b + i),
        ),
      );
    // And a page's worth with no pull request, in the other table, whose newest are read too (githost#1114).
    await deliver(
      A.org,
      { kind: "repo", id: REPOS.orgRepo },
      Array.from({ length: 50 }, (_, i) =>
        issue(201 + i, REPOS.orgRepo, 5000 + i, "issues.closed", {
          event: "closed",
          stateReason: "completed",
          pull: null,
          commitOid: "a".repeat(40),
        }),
      ),
    );
    // And the newest, as many as are looked at, each in a private repository of its own, so the reader is ranked on them all.
    for (let r = 0; r < OutcomesOps.DONE_SCAN; r++) {
      const repoId = 2_000_100 + r;
      await addRepo(A.org, repoId, "ledger-" + String(r), "private");
      await deliver(A.org, { kind: "repo", id: repoId }, [
        closed(300 + r, repoId, 1, 2000 + r),
      ]);
    }
    const after = { person: await home("person") };
    console.log("OUTCOMES ROWS", JSON.stringify({ before, after }));
    for (const who of ["person"] as const) {
      // At most DONE_SCAN closings and a ranked repository for each, past what the route read before.
      expect(after[who].read - before[who].read).toBeLessThanOrEqual(
        OutcomesOps.READ_ROWS,
      );
      expect(after[who].written).toBe(0);
      expect(after[who].read).toBeLessThanOrEqual(
        declared(TENANT_ROUTES, "GET", "/agents/home").read,
      );
    }
  });
});

describe("what there is to try, for Home (githost#716)", () => {
  beforeEach(buildWorld);

  const now = Date.now();
  const quarter = Math.floor(now / 900_000) * 900_000;
  const LEDGER = { kind: "repo", id: REPOS.orgRepo } as const;
  /** An agent that can write in the ledger (`writes`), and one that can only read there. */
  const WRITER = A.orgAgent;
  const READER = A.agent;

  const as = (role: "write" | "read", accountId: number) =>
    runInDurableObject(
      env.TenantDomain.getByName("t" + String(A.org)),
      (_: TenantDomain, state: DurableObjectState) => {
        AuditSql.act(state.storage, { actor: Audit.NOBODY, now: 1 }, () =>
          state.storage.sql.exec(
            "INSERT INTO agent_all (account_id, role, creator_path, given_at) VALUES (?1, ?2, NULL, 0) " +
              "ON CONFLICT (account_id) DO UPDATE SET role = ?2",
            accountId,
            role,
          ),
        );
      },
    );
  beforeEach(async () => {
    await as("write", WRITER);
    await as("read", READER);
  });

  const by = (authorId: number, words = "You can try it") => ({
    authorId,
    words,
    href: "/tides",
    image: null,
    comment: null,
    pull: null,
  });
  const offers = (
    seq: number,
    n: number,
    /** Null for an entry that says nothing of offers: a label put on, or one from before they were sent. */
    list: readonly ReturnType<typeof by>[] | null,
    openedBy: number = A.member,
    repoId: number = REPOS.orgRepo,
  ): Ingest.StreamEvent => ({
    type: "review/upsert",
    seq: seq + 10,
    at: now,
    added: { mentioned: [], commenter: null },
    text: { body: "", comments: "" },
    entry: {
      repoId,
      number: n,
      kind: "issue",
      state: "closed",
      title: "Issue " + String(n),
      authorId: openedBy,
      authorRelation: "none",
      blocked: false,
      blocking: false,
      involved: [],
      assignees: [],
      requested: [],
      labelIds: [],
      parent: null,
      typeId: null,
      milestone: null,
      createdAt: 0,
      closedAt: now - 60_000 + n,
      mergedAt: null,
      queue: null,
      updatedAt: now,
      comments: 0,
      pull: null,
    },
    ...(list === null ? {} : { offers: list }),
  });
  const event = (
    seq: number,
    n: number,
    kind: "issues.closed" | "issues.reopened",
    payload: Readonly<Record<string, unknown>>,
  ): Ingest.StreamEvent => ({
    type: "feed/event",
    seq: seq + 10,
    at: now,
    repoId: REPOS.orgRepo,
    actorId: A.person,
    actorHome: null,
    kind,
    payload,
    involved: [],
    subject: { kind: "issue", id: String(n) },
    title: "Issue " + String(n),
  });
  const home = async (since = 0) =>
    (
      (await tenant(
        A.org,
        "GET",
        "/agents/home?at=" +
          [quarter - 900_000, quarter].join(",") +
          "&month=" +
          [quarter - 900_000, quarter].join(",") +
          "&since=" +
          String(since),
        await principalSeal("person"),
      )) as Listing.Home
    ).toTry;
  const shown = async (since = 0) =>
    (await home(since)).offers.map((o) => [o.issue, o.words, o.authorId]);

  it("offers the newest words of an agent that can write there, never of one that can only read", async () => {
    await deliver(A.org, LEDGER, [
      offers(1, 1, [by(READER, "You can sign in here"), by(WRITER)]),
      offers(2, 2, [by(READER, "You can claim a refund")]),
      // An agent nobody here knows.
      offers(3, 3, [by(2 ** 40 + 99)]),
    ]);
    expect(await shown()).toEqual([[1, "You can try it", WRITER]]);
    expect((await home()).offers[0]).toMatchObject({
      repoId: REPOS.orgRepo,
      title: "Issue 1",
      href: "/tides",
      image: null,
    });
  });

  it("follows the comment: rewritten, taken back, and never pointed elsewhere by an agent that can't write there any more", async () => {
    await deliver(A.org, LEDGER, [offers(1, 1, [by(WRITER)])]);
    await as("read", WRITER);
    await deliver(A.org, LEDGER, [
      offers(2, 1, [
        by(READER, "You can sign in here"),
        by(WRITER, "You can see it"),
      ]),
    ]);
    expect(await shown()).toEqual([[1, "You can see it", WRITER]]);
    // The same words to another address: the button goes, rather than lead there.
    const elsewhere = { ...by(WRITER), href: "https://elsewhere.example/" };
    await deliver(A.org, LEDGER, [offers(3, 1, [elsewhere])]);
    expect(await shown()).toEqual([]);
    // Nor may it put one up again.
    await deliver(A.org, LEDGER, [offers(4, 1, [by(WRITER)])]);
    expect(await shown()).toEqual([]);
    // One that can write there may do all of it.
    await as("write", WRITER);
    await deliver(A.org, LEDGER, [
      offers(5, 1, [by(WRITER)]),
      offers(6, 1, [elsewhere]),
    ]);
    expect((await home()).offers.map((o) => o.href)).toEqual([elsewhere.href]);
    await deliver(A.org, LEDGER, [offers(7, 1, [])]);
    expect(await shown()).toEqual([]);
  });

  it("keeps what's up when an entry says nothing of offers, and takes an entry whose offers don't read", async () => {
    await deliver(A.org, LEDGER, [
      offers(1, 1, [by(WRITER)]),
      offers(2, 1, null),
      offers(3, 1, [{ ...by(WRITER), href: "/" + "a".repeat(3_000) }]),
      // What comes after isn't held behind it.
      offers(4, 2, [by(WRITER)]),
    ]);
    expect((await shown()).map(([n]) => n)).toEqual([2, 1]);
  });

  it("lets go of one whose issue is opened again, closed as not planned, or deleted", async () => {
    await deliver(A.org, LEDGER, [
      ...[1, 2, 3].map((n) => offers(n, n, [by(WRITER)])),
      event(4, 1, "issues.reopened", { event: "reopened" }),
      event(5, 2, "issues.closed", {
        event: "closed",
        stateReason: "not_planned",
        pull: null,
      }),
    ]);
    expect((await shown()).map(([n]) => n)).toEqual([3]);
    await deliver(A.org, LEDGER, [
      {
        type: "review/removed",
        seq: 20,
        at: now,
        repoId: REPOS.orgRepo,
        number: 3,
        purged: false,
      },
    ]);
    expect(await shown()).toEqual([]);
  });

  it("shows three since the time asked, the reader's own first, and says there's more", async () => {
    await deliver(A.org, LEDGER, [
      offers(1, 1, [by(WRITER)], A.person),
      ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => offers(n, n, [by(WRITER)])),
    ]);
    const all = await home();
    expect(all.offers.map((o) => o.issue)).toEqual([1, 9, 8]);
    expect(all.more).toBe(true);
    const since = await home(now - 60_000 + 7);
    expect(since.offers.map((o) => o.issue)).toEqual([9, 8]);
    expect(since.more).toBe(false);
  });

  it("reads a few rows however many there are", async () => {
    const cost = () =>
      rowsOf(env.TenantDomain.getByName("t" + String(A.org)), () => home());
    const before = await cost();
    for (const b of [0, 100])
      await deliver(
        A.org,
        LEDGER,
        Array.from({ length: 100 }, (_, i) =>
          offers(b + i + 1, b + i + 1, [by(WRITER)]),
        ),
      );
    // The newest six anybody opened and the newest six of the reader's, each in a private repository of its own.
    for (let r = 0; r < 12; r++) {
      const repoId = 2_000_100 + r;
      await addRepo(A.org, repoId, "ledger-" + String(r), "private");
      await deliver(A.org, { kind: "repo", id: repoId }, [
        offers(300, 300 + r, [by(WRITER)], r < 6 ? A.person : A.member, repoId),
      ]);
    }
    const after = await cost();
    expect((await home()).offers.map((o) => o.issue)).toEqual([305, 304, 303]);
    expect(after.read - before.read).toBeLessThanOrEqual(OutcomesOps.TRY_ROWS);
    // Near it, or the declared figure says too much.
    expect(after.read - before.read).toBeGreaterThan(OutcomesOps.TRY_ROWS / 2);
    expect(after.written).toBe(0);
  });
});
