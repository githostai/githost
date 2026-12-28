// GitHub's Projects, end to end in the Workers runtime: an owner's Tenant numbers and makes one, the
// Project decides who reads and writes by the Tenant's word on the caller, and its items copy their
// issue's facts once, from the issue's own Repo on the caller's seal. Tenants, Repos and the directory
// are real.
import { isAgentId } from "@githost/directory/read";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import {
  seenAlone,
  seenAt,
  listedProjects,
  NEWEST_NUMBER,
  projectByNumber,
} from "@githost/directory/project-reads";
import { reads } from "@githost/directory/d1";
import type * as Audit from "@githost/lib/audit";
import type * as Issues from "../src/issues/issues.ts";
import * as Projects from "../src/projects/projects.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import { handleRepoService } from "../src/service.ts";
import { PROJECT_ITEMS_ROUTES } from "../src/project-items/project-items-routes.ts";
import { PROJECTS_ROUTES } from "../src/projects/projects-routes.ts";
import { OBJECT_ROWS } from "../src/routes.ts";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { anonymous, principal } from "@githost/lib/route-table";
import * as ProjectsOps from "../src/projects/projects-ops.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { endPitr, goBack, momentOf } from "./fixtures/recovery.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

/** An item archived or restored, its burn-up tree written: what the ops around setArchived do. */
function archiveOne(
  sql: DurableObjectState["storage"]["sql"],
  itemId: number,
  archivedAt: number | null,
  at: number,
): void {
  const tree: ProjectsSql.TreeChange[] = [];
  ProjectsSql.setArchived(sql, itemId, archivedAt, at, tree);
  ProjectsSql.addToTree(sql, tree);
}

const OWNER = 4801;
const MEMBER = 4802;
const STRANGER = 4803;
const ORG = 4804;

const person = (id: number): Principal => ({
  kind: "user",
  id,
  login: "p" + String(id),
  owner: null,
  chain: [],
  token: null,
  session: null,
  credential: { kind: "signed-in" },
  grantVersion: null,
});

const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: person(id) });

interface Answered<T> {
  readonly status: number;
  readonly body: T;
}

async function call<T>(
  stub: { fetch(url: string, init: RequestInit): Promise<Response> },
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answered<T>> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: "Bearer " + token }),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const answered: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: answered as T };
}

async function ok<T>(answer: Promise<Answered<T>>): Promise<T> {
  const { status, body } = await answer;
  if (status >= 300)
    throw new Error(String(status) + " " + JSON.stringify(body));
  return body;
}

const tenantOf = (id: number) =>
  env.TenantDomain.getByName("t" + String(id)) as never;
const repoOf = (id: number) =>
  env.RepoDomain.getByName("r" + String(id)) as never;
const projectOf = (id: number) =>
  env.ProjectDomain.getByName("p" + String(id)) as never;

async function fromAuth(
  tenantId: number,
  path: string,
  purpose: string,
  body: unknown,
): Promise<void> {
  const token = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
  await ok(call(tenantOf(tenantId), token, "POST", path, body));
}

/** A person joins an org: an owner invites them, and they accept. */
async function join(orgId: number, accountId: number): Promise<void> {
  const asked = await call(
    tenantOf(orgId),
    await sealOf(OWNER),
    "POST",
    "/reach/invitations",
    { kind: "org", repoId: null, inviteeId: accountId, role: "member" },
  );
  // A member already, from an earlier test: an invitation only ever adds one.
  if (Reflect.get(Object(asked.body), "type") === "already-a-member") return;
  const made = await ok(Promise.resolve(asked));
  const id = String(Reflect.get(Object(made), "inviteId"));
  await ok(
    call(
      tenantOf(orgId),
      await sealOf(accountId),
      "POST",
      "/reach/invitations/" + id + "/accept",
    ),
  );
}

let names = 0;
async function makeRepo(
  ownerId: number,
  visibility: "private" | "public" = "private",
): Promise<{ id: number; name: string }> {
  const name = "proj-" + String(names++);
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "create",
      // A person makes their own; an organization's is made by its owner.
      on: await sealOf(ownerId === ORG ? OWNER : ownerId),
    },
  });
  const res = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: ownerId },
        name,
        visibility,
      }),
    }),
    env,
  );
  const made: unknown = await res.json();
  if (res.status !== 201) throw new Error(JSON.stringify(made));
  return { id: Number(Reflect.get(Object(made), "repoId")), name };
}

async function makeProject(
  ownerId: number,
  ownerLogin: string,
  by: number,
  title: string,
): Promise<Projects.ProjectVal> {
  return ok(
    call<Projects.ProjectVal>(
      tenantOf(ownerId),
      await sealOf(by),
      "POST",
      "/projects",
      {
        title,
        ownerLogin,
      },
    ),
  );
}

beforeAll(async () => {
  await applyDirectory(env.directory);
  for (const id of [OWNER, MEMBER, STRANGER]) {
    await addAccount(env.directory, { id, login: "p" + String(id) });
    await fromAuth(id, "/", "construct", {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  }
  await addAccount(env.directory, { id: ORG, login: "projorg" });
  await env.directory
    .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
    .bind(ORG)
    .run();
  await fromAuth(ORG, "/", "construct", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: OWNER,
  });
  // Its own account's row, as auth sends it: what makes its owners its repositories' admins.
  await fromAuth(ORG, "/replication/deliver", "replication", {
    stream: { kind: "account", id: ORG },
    events: [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: ORG,
        login: "projorg",
        kind: "Organization",
        ownerId: null,
        name: "",
      },
    ],
  });
});

describe("a Project", () => {
  it("is numbered by its owner, from 1, and found by owner and number", async () => {
    const a = await makeProject(OWNER, "p4801", OWNER, "Roadmap");
    const b = await makeProject(OWNER, "p4801", OWNER, "Hooks");
    expect([a.number, b.number]).toEqual([1, 2]);
    expect(a.ownerType).toBe("User");
    const found = await projectByNumber(reads(env.directory), "P4801", 2);
    expect(found?.id).toBe(b.id);
    const page = await listedProjects(
      reads(env.directory),
      { owner: OWNER },
      seenAlone(OWNER),
      {
        query: "road",
        closed: undefined,
        sort: NEWEST_NUMBER,
        first: 10,
        after: undefined,
      },
    );
    expect(page.projects.map((p) => p.title)).toEqual(["Roadmap"]);
  });

  it("starts with GitHub's built-in fields and Status's three options", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Fields");
    const { fields } = await ok(
      call<Projects.Framed>(
        projectOf(p.id),
        await sealOf(OWNER),
        "GET",
        "/fields",
      ),
    );
    expect(fields.map((f) => f.name).slice(0, 3)).toEqual([
      "Title",
      "Assignees",
      "Status",
    ]);
    expect(
      fields.find((f) => f.name === "Status")?.options.map((o) => o.name),
    ).toEqual(["Todo", "In Progress", "Done"]);
  });

  it("keeps both of two changes made at once, and refuses the second where each says what it changes", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Shop");
    const P = projectOf(p.id);
    const atOnce = async (
      path: string,
      ...bodies: readonly object[]
    ): Promise<number[]> =>
      (await Promise.all(bodies.map((b) => call(P, owner, "PATCH", path, b))))
        .map((r) => r.status)
        .toSorted((a, b) => a - b);
    // Each asks the owner's Tenant first, so both have read the Project before either writes.
    expect(
      await atOnce("/", { public: true }, { readme: "How to pay" }),
    ).toEqual([200, 200]);
    const { project } = await ok(
      call<Projects.ProjectView>(P, owner, "GET", "/"),
    );
    expect([project.public, project.readme]).toEqual([true, "How to pay"]);
    expect(
      await atOnce(
        "/",
        { readme: "One", readmeWas: "How to pay" },
        { readme: "Two", readmeWas: "How to pay" },
      ),
    ).toEqual([200, 409]);
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Pay",
        body: "By card",
      }),
    );
    const at = "/items/" + String(item.itemId);
    expect(
      await atOnce(
        at,
        { draft: { title: "Pay online" } },
        { draft: { body: "By card or bank" } },
      ),
    ).toEqual([200, 200]);
    const now = (await ok(call<Projects.FramedItem>(P, owner, "GET", at))).item;
    expect(now.content).toMatchObject({
      draft: { title: "Pay online", body: "By card or bank" },
    });
    expect(
      await atOnce(
        at,
        { expect: now.updatedAt, draft: { title: "One" } },
        { expect: now.updatedAt, draft: { title: "Two" } },
      ),
    ).toEqual([200, 409]);
  });

  it("refuses a key in any of its words, and lets an old one be edited around and taken out", async () => {
    const owner = await sealOf(OWNER);
    // Made up, both.
    const key = "sk_live_" + "4eC39HqLyjWDarjtT1zdp7dc";
    const old = "sk_live_" + "9fB27KqMxkVEbsktU2aeq8ed";
    const p = await makeProject(OWNER, "p4801", OWNER, "Shop");
    const P = projectOf(p.id);
    const refused = async (
      where: string,
      method: string,
      path: string,
      body: unknown,
      at = P,
    ): Promise<void> => {
      const { status, body: said } = await call(at, owner, method, path, body);
      const text = JSON.stringify(said);
      expect(status, where).toBe(422);
      expect(text).toContain(`Stripe API Key in ${where} line 1`);
      expect(text).not.toContain(key);
    };
    const draft = async (body: string): Promise<number> =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
            title: "Pay",
            body,
          }),
        )
      ).item.itemId;
    await refused(
      "its title",
      "POST",
      "/projects",
      { title: key, ownerLogin: "p4801" },
      tenantOf(OWNER),
    );
    await refused("its title", "PATCH", "/", { title: key });
    await refused("its description", "PATCH", "/", { shortDescription: key });
    await refused("its README", "PATCH", "/", { readme: key });
    await refused("its title", "POST", "/drafts", { title: key });
    await refused("its text", "POST", "/drafts", { title: "Pay", body: key });
    await refused("its text", "POST", "/status-updates", { body: key });
    const update = await ok(
      call<Projects.StatusUpdateVal>(P, owner, "POST", "/status-updates", {
        body: "On track",
      }),
    );
    await refused("its text", "PATCH", "/status-updates/" + String(update.id), {
      body: key,
    });
    const { fieldId } = (
      await ok(
        call<Projects.FramedField>(P, owner, "POST", "/fields", {
          name: "Notes",
          dataType: "TEXT",
        }),
      )
    ).field;
    const itemId = await draft("Take payments");
    const item = "/items/" + String(itemId);
    await refused("its title", "PATCH", item, { draft: { title: key } });
    await refused("its text", "PATCH", item, { draft: { body: key } });
    const values = (text: string) => ({
      values: [{ fieldId, value: { text } }],
    });
    await refused("its Notes", "PATCH", item, values(key));
    await refused("its Notes", "POST", "/items/values", {
      fieldId,
      sets: [{ itemId, value: { text: key }, was: null }],
    });
    const repo = await makeRepo(OWNER);
    await refused("its Notes", "POST", "/items/batch", {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      numbers: [1],
      ...values(key),
    });
    // One there from before githost looked.
    await runInDurableObject(P, (_o: ProjectDomain, state) => {
      state.storage.sql.exec("UPDATE project SET readme = ?", old);
    });
    const readme = (text: string) =>
      call(P, owner, "PATCH", "/", { readme: text });
    expect((await readme(old + "\n\nHow to pay")).status).toBe(200);
    expect((await readme(old + "\n\n" + key)).status).toBe(422);
    expect((await readme("How to pay, with sk_live_…")).status).toBe(200);
    expect((await readme(old)).status).toBe(422);
  });

  it("is its owner's alone while private, and anyone's to read once public", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Private");
    expect(
      (await call(projectOf(p.id), await sealOf(STRANGER), "GET", "/")).status,
    ).toBe(404);
    expect((await call(projectOf(p.id), undefined, "GET", "/")).status).toBe(
      404,
    );
    await ok(
      call(projectOf(p.id), await sealOf(OWNER), "PATCH", "/", {
        public: true,
      }),
    );
    const seen = await ok(
      call<Projects.ProjectView>(
        projectOf(p.id),
        await sealOf(STRANGER),
        "GET",
        "/",
      ),
    );
    expect(seen.role).toBe("read");
    expect(
      (
        await call(projectOf(p.id), await sealOf(STRANGER), "POST", "/drafts", {
          title: "x",
        })
      ).status,
    ).toBe(403);
    const indexed = await projectByNumber(
      reads(env.directory),
      "p4801",
      p.number,
    );
    expect(indexed?.public).toBe(true);
  });

  it("shows its owner an item from an organization's private repository they own, asking each owner's Tenant, at most three", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Mine");
    const P = projectOf(p.id);
    const add = async (
      ownerId: number,
      login: string,
      visibility: "private" | "public",
    ) => {
      const repo = await makeRepo(ownerId, visibility);
      const { number } = await ok(
        call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
          title: "From " + login,
          body: "",
        }),
      );
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/items", {
          repoId: repo.id,
          owner: login,
          repo: repo.name,
          number,
        }),
      );
      return { itemId: item.itemId, repoId: repo.id };
    };
    const content = async (itemId: number, token = owner) =>
      (
        await ok(
          call<Projects.FramedItem>(
            P,
            token,
            "GET",
            "/items/" + String(itemId),
          ),
        )
      ).item.content;
    // The organization OWNER owns: two private repositories, so its Tenant is asked first of the others.
    const { itemId: org, repoId: orgRepo } = await add(
      ORG,
      "projorg",
      "private",
    );
    await add(ORG, "projorg", "private");
    const { itemId: member } = await add(MEMBER, "p4802", "public");
    const { itemId: stranger } = await add(STRANGER, "p4803", "public");
    expect(await content(org)).toMatchObject({
      type: "Issue",
      facts: { title: "From projorg" },
    });
    expect(await content(member)).toMatchObject({ type: "Issue" });
    // On a page of them all, a fourth owner's isn't asked: hidden, saying only why, though anyone
    // may read it. Alone, its own owner is asked.
    const { page } = await ok(
      call<Projects.FramedViewItems>(P, owner, "GET", "/views/0/items"),
    );
    const shown = new Map(page.rows.map((i) => [i.itemId, i.content]));
    expect(shown.get(org)).toMatchObject({ type: "Issue" });
    expect(shown.get(member)).toMatchObject({ type: "Issue" });
    expect(shown.get(stranger)).toEqual({ type: "Redacted", unasked: true });
    expect(await content(stranger)).toMatchObject({ type: "Issue" });
    const rows = async (token: string) =>
      new Map(
        (
          await ok(
            call<Projects.FramedViewItems>(P, token, "GET", "/views/0/items"),
          )
        ).page.rows.map((i) => [i.itemId, i.content]),
      );
    // Filtered, the item that wasn't checked is in no row, so the answer itself says it may be partial,
    // whether or not the item would match.
    const filtered = async (filter: string) => {
      const g = await ok(
        call<Projects.Grid>(
          P,
          owner,
          "GET",
          "/views/1/grid?filter=" + encodeURIComponent(filter),
        ),
      );
      return {
        unasked: g.unasked,
        items: g.groups.flatMap((x) =>
          x.cells.flatMap((c) => c.rows.map((i) => i.itemId)),
        ),
      };
    };
    const searched = async (query: string) => {
      const a = await ok(
        call<Projects.FramedArchive>(
          P,
          owner,
          "GET",
          "/archive?query=" + encodeURIComponent(query),
        ),
      );
      return { unasked: a.unasked, items: a.page.rows.map((i) => i.itemId) };
    };
    const archive = async (archived: boolean) =>
      ok(
        call(P, owner, "POST", "/archive", {
          items: [...shown.keys()],
          archived,
        }),
      );
    expect(await filtered("p4803")).toEqual({ unasked: true, items: [] });
    expect(await filtered("nothing-like-it")).toEqual({
      unasked: true,
      items: [],
    });
    // A search of the archive says so the same.
    await archive(true);
    expect(await searched("p4803")).toEqual({ unasked: true, items: [] });
    expect(await searched("nothing-like-it")).toEqual({
      unasked: true,
      items: [],
    });
    // Checking the other owners asks the next ones, three at most, and the next page shows what they
    // said, remembered for this caller's credential alone. Someone who can't read the Project asks no one.
    expect(
      (await call(P, await sealOf(STRANGER), "POST", "/owners/check", {}))
        .status,
    ).toBe(404);
    expect(
      await ok(
        call<Projects.OwnersChecked>(P, owner, "POST", "/owners/check", {}),
      ),
    ).toEqual({ left: 0 });
    expect(await searched("p4803")).toEqual({
      unasked: false,
      items: [stranger],
    });
    await archive(false);
    expect((await rows(owner)).get(stranger)).toMatchObject({
      type: "Issue",
      facts: { title: "From p4803" },
    });
    expect(await filtered("p4803")).toEqual({
      unasked: false,
      items: [stranger],
    });
    // Someone who reads the Project and not the organization's repository sees it redacted, as before.
    await ok(
      call(P, owner, "PUT", "/collaborators", {
        collaborators: [
          { id: MEMBER, login: "p4802", type: "User", role: "read" },
        ],
      }),
    );
    const reader = await sealOf(MEMBER);
    expect(await content(org, reader)).toEqual({ type: "Redacted" });
    expect((await rows(reader)).get(stranger)).toEqual({
      type: "Redacted",
      unasked: true,
    });
    // Given a role there, they see it; with it taken away, on the next load, they don't: the
    // organization's Tenant is asked each time.
    const invited = await ok(
      call(tenantOf(ORG), owner, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: orgRepo,
        inviteeId: MEMBER,
        role: "read",
        refs: null,
        paths: null,
      }),
    );
    await ok(
      call(
        tenantOf(ORG),
        reader,
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(invited), "inviteId")) +
          "/accept",
      ),
    );
    expect(await content(org, reader)).toMatchObject({ type: "Issue" });
    await ok(
      call(
        tenantOf(ORG),
        owner,
        "DELETE",
        "/reach/access/" + String(orgRepo) + "/" + String(MEMBER),
      ),
    );
    expect(await content(org, reader)).toEqual({ type: "Redacted" });
  });

  describe("read whole (the API's and MCP's), with items from many owners", () => {
    const OWNERS = Array.from({ length: 10 }, (_, i) => 4850 + i);
    let P: never;
    let items: number[] = [];
    let repos: number[] = [];
    const isSeen = (i: Projects.ItemVal) => i.content.type === "Issue";
    const read = (path: string, after: string | null, token?: string) =>
      call<Projects.FramedItems>(
        P,
        token,
        "GET",
        path + (after === null ? "" : "&after=" + encodeURIComponent(after)),
      );
    /** Every page by its cursor, as any client reads a list, `between` run before each next one. */
    const readAll = async (
      path: string,
      token?: string,
      between?: () => Promise<void>,
    ) => {
      const pages: Projects.FramedItems[] = [];
      let after: string | null = null;
      do {
        if (pages.length > 0) await between?.();
        const got: Projects.FramedItems = await ok(read(path, after, token));
        pages.push(got);
        after = got.page.after;
      } while (after !== null && pages.length < 50);
      return pages;
    };
    /** The object's memory of the owners' answers, lost as a restart loses it. */
    const forget = () =>
      runInDurableObject(P, (o: ProjectDomain) => {
        o.ownerAnswers.clear();
      });
    /** A table with this filter, sorted by Title unless `sorted` is false. */
    const viewOf = async (filter: string, sorted = true) => {
      const owner = await sealOf(OWNER);
      const { fields } = await ok(
        call<Projects.Framed>(P, owner, "GET", "/fields"),
      );
      const title = fields.find((f) => f.name === "Title");
      return (
        await ok(
          call<Projects.FramedView>(P, owner, "POST", "/views", {
            name: filter,
            layout: "table",
            filter,
            sortBy: sorted
              ? [{ fieldId: title?.fieldId, direction: "asc" }]
              : [],
          }),
        )
      ).view.number;
    };

    beforeAll(async () => {
      const owner = await sealOf(OWNER);
      const p = await makeProject(OWNER, "p4801", OWNER, "Many owners");
      P = projectOf(p.id);
      await ok(call(P, owner, "PATCH", "/", { public: true }));
      for (const id of OWNERS) {
        await addAccount(env.directory, { id, login: "p" + String(id) });
        await fromAuth(id, "/", "construct", {
          tenantId: id,
          kind: "User",
          firstOwner: null,
        });
        const repo = await makeRepo(id, "public");
        repos.push(repo.id);
        const { number } = await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title: "Plan " + String(id),
            body: "",
          }),
        );
        const { item } = await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p" + String(id),
            repo: repo.name,
            number,
          }),
        );
        items.push(item.itemId);
      }
    }, 120_000);

    it("lists every item in the Project's order, a page ending before the first whose owner it couldn't ask", async () => {
      for (const path of [
        "/items?whole=1&first=100",
        "/views/0/items?whole=1&first=100",
      ]) {
        const pages = await readAll(path, await sealOf(OWNER));
        expect(pages.map((p) => p.page.rows.length)).toEqual([2, 2, 2, 2, 2]);
        const rows = pages.flatMap((p) => p.page.rows);
        expect(rows.map((i) => i.itemId)).toEqual(items);
        expect(rows.every(isSeen)).toBe(true);
        expect(pages.every((p) => !p.unasked && p.page.total === 10)).toBe(
          true,
        );
      }
      // Not asked whole, as the web reads it: one page, the rest said to be unasked.
      const [first, ...more] = await readAll("/items?first=100");
      expect(more).toEqual([]);
      expect(first?.unasked).toBe(true);
      expect(first?.page.rows.filter(isSeen)).toHaveLength(2);
    });

    it("lists a filtered view a page at a time, each page's owners asked before it's filtered", async () => {
      const path =
        "/views/" +
        String(await viewOf("is:open", false)) +
        "/items?whole=1&first=4";
      await forget();
      const pages = await readAll(path);
      // Each page ends before the first owner not yet asked: every item matches, none waits on the rest.
      expect(pages.map((p) => p.page.rows.length)).toEqual([2, 2, 2, 2, 2]);
      expect(pages.every((p) => !p.unasked)).toBe(true);
      const first = await ok(
        call<Projects.FramedViewItems>(P, undefined, "GET", path),
      );
      expect(first.counted).toBe(false);
      expect(pages.flatMap((p) => p.page.rows).map((i) => i.itemId)).toEqual(
        items,
      );
    });

    it("lists a sorted view once every owner has answered, also when the answers are lost halfway", async () => {
      const path =
        "/views/" + String(await viewOf("is:open")) + "/items?whole=1&first=4";
      await forget();
      const pages = await readAll(path);
      // Ten owners, three a call: three that say they're still checking, then the rows.
      const checks = pages.filter((p) => p.unasked);
      expect(checks).toHaveLength(3);
      for (const p of checks)
        expect([p.page.rows, p.page.total]).toEqual([[], 0]);
      const rows = pages.filter((p) => !p.unasked);
      expect(rows.every((p) => p.page.total === 10)).toBe(true);
      expect(
        rows
          .flatMap((p) => p.page.rows)
          .map((i) => i.itemId)
          .sort((a, b) => a - b),
      ).toEqual(items);
      await forget();
      let calls = 0;
      const again = await readAll(path, undefined, async () => {
        if (++calls === 2) await forget();
      });
      expect(
        again
          .flatMap((p) => p.page.rows)
          .map((i) => i.itemId)
          .sort((a, b) => a - b),
      ).toEqual(items);
    });

    it("also finishes when the same request is made again, as go-github's 202 tells its caller to", async () => {
      const path =
        "/views/" +
        String(await viewOf("is:open")) +
        "/items?whole=1&first=100";
      await forget();
      const said = [];
      for (let calls = 0; calls < 4; calls++)
        said.push((await ok(read(path, null))).page.rows.length);
      expect(said).toEqual([0, 0, 0, 10]);
    });

    it("says it can't be done, and stops, when the answers never last until all are in", async () => {
      const path =
        "/views/" + String(await viewOf("is:open")) + "/items?whole=1&first=4";
      let after: string | null = null;
      let last: Answered<Projects.FramedItems> | undefined;
      for (let calls = 0; calls < 20; calls++) {
        await forget();
        last = await read(path, after);
        if (last.status !== 200) {
          // A call for each three of the ten owners, and SPARE_CHECKS more.
          expect(calls + 1).toBe(4 + Projects.SPARE_CHECKS);
          break;
        }
        after = last.body.page.after;
      }
      expect(last?.status).toBe(422);
      expect(JSON.stringify(last?.body)).toContain(
        "List its items with no sort or search",
      );
      // Nor how many owners, which a redacted item doesn't say.
      expect(JSON.stringify(last?.body)).not.toContain(String(OWNERS.length));
    });

    it("answers the same while checking whether or not a hidden item matches", async () => {
      const said = async (filter: string) => {
        const n = await viewOf(filter);
        await forget();
        const got = await ok(
          read("/views/" + String(n) + "/items?whole=1&first=4", null),
        );
        return { page: got.page, unasked: got.unasked };
      };
      expect(await said('"Plan 4859"')).toEqual(await said('"No such title"'));
      const unsorted = async (filter: string) => {
        const n = await viewOf(filter, false);
        await forget();
        const got = await ok(
          read("/views/" + String(n) + "/items?whole=1&first=4", null),
        );
        return { page: got.page, unasked: got.unasked };
      };
      expect(await unsorted('"Plan 4859"')).toEqual(
        await unsorted('"No such title"'),
      );
    });

    it("searches the archive the same way, and lists it whole", async () => {
      const owner = await sealOf(OWNER);
      await ok(call(P, owner, "POST", "/archive", { items, archived: true }));
      const listed = await readAll("/archive?whole=1&first=100");
      expect(listed.flatMap((p) => p.page.rows).every(isSeen)).toBe(true);
      expect(listed.flatMap((p) => p.page.rows)).toHaveLength(10);
      await forget();
      const found = await readAll("/archive?whole=1&first=100&query=plan");
      expect(found.filter((p) => p.unasked)).toHaveLength(3);
      expect(found.at(-1)?.page.total).toBe(10);
      expect(found.flatMap((p) => p.page.rows)).toHaveLength(10);
      await ok(call(P, owner, "POST", "/archive", { items, archived: false }));
    });

    it("fails to be tried again when an owner doesn't answer, never calling its item hidden", async () => {
      // The first item's repository, at an owner with no Tenant to answer.
      await addAccount(env.directory, { id: 4899, login: "p4899" });
      const move = (to: number) =>
        env.directory
          .prepare("UPDATE repos SET owner_id = ? WHERE id = ?")
          .bind(to, repos[0])
          .run();
      await move(4899);
      expect((await read("/items?whole=1&first=100", null)).status).toBe(503);
      await move(OWNERS[0] ?? 0);
      expect((await read("/items?whole=1&first=100", null)).status).toBe(200);
    });
  });

  it("gives a team's members its role on an organization's Project, as people, while the team lasts", async () => {
    await join(ORG, MEMBER).catch(() => undefined);
    const owner = await sealOf(OWNER);
    const member = await sealOf(MEMBER);
    const p = await makeProject(ORG, "projorg", OWNER, "Team board");
    const P = projectOf(p.id);
    await ok(call(P, owner, "PUT", "/base-role", { role: "none" }));
    expect((await call(P, member, "GET", "/")).status).toBe(404);
    const team = await ok(
      call(tenantOf(ORG), owner, "POST", "/reach/teams", {
        slug: "harbor-crew",
        name: "Harbor crew",
      }),
    );
    const teamId = Number(Reflect.get(Object(team), "teamId"));
    await ok(
      call(
        tenantOf(ORG),
        owner,
        "PUT",
        "/reach/teams/" + String(teamId) + "/members/" + String(MEMBER),
      ),
    );
    // A team's role: its member writes; the list says so, and the directory keeps a copy for the
    // team's page.
    const set = await ok(
      call<Projects.FramedCollaborators>(
        P,
        owner,
        "PUT",
        "/collaborators/teams",
        {
          teams: [{ teamId, role: "write" }],
        },
      ),
    );
    expect(set.teams).toEqual([{ teamId, role: "write" }]);
    expect((await call(P, member, "GET", "/")).status).toBe(200);
    expect(
      (await call(P, member, "POST", "/drafts", { title: "From the crew" }))
        .status,
    ).toBe(201);
    expect(
      (await call(P, member, "PUT", "/collaborators/teams", { teams: [] }))
        .status,
    ).toBe(403);
    const copied = await env.directory
      .prepare(
        "SELECT team_id, role FROM project_teams WHERE owner_id = ? AND project_id = ?",
      )
      .bind(ORG, p.id)
      .all();
    expect(copied.results).toEqual([{ team_id: teamId, role: "write" }]);
    // Someone not in the team gets nothing from it.
    expect((await call(P, await sealOf(STRANGER), "GET", "/")).status).toBe(
      404,
    );
    // A person's Project has no teams.
    const own = await makeProject(OWNER, "p4801", OWNER, "Mine alone");
    expect(
      (
        await call(projectOf(own.id), owner, "PUT", "/collaborators/teams", {
          teams: [{ teamId, role: "read" }],
        })
      ).status,
    ).toBe(422);
    // A member's fine-grained token holds the team's role to its Projects permission, as it holds
    // their own: none gives nothing through the team, read reads and writes nothing.
    const memberToken = (scopes: Record<string, "read" | "write">) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...person(MEMBER),
          token: {
            id: "t" + String(MEMBER),
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
    const noProjects = await memberToken({ contents: "write" });
    const readsProjects = await memberToken({ organization_projects: "read" });
    expect((await call(P, noProjects, "GET", "/")).status).toBe(404);
    expect((await call(P, readsProjects, "GET", "/")).status).toBe(200);
    expect(
      (await call(P, readsProjects, "POST", "/drafts", { title: "No" })).status,
    ).toBe(403);
    // Deleted, the team gives nothing, though the Project's row is still there.
    await ok(
      call(tenantOf(ORG), owner, "DELETE", "/reach/teams/" + String(teamId)),
    );
    expect((await call(P, member, "GET", "/")).status).toBe(404);
  });

  it("lets an organization's members write, and outsiders make none there", async () => {
    await join(ORG, MEMBER);
    const p = await makeProject(ORG, "projorg", MEMBER, "Board");
    expect(p.baseRole).toBe("write");
    const { item: draft } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        await sealOf(MEMBER),
        "POST",
        "/drafts",
        {
          title: "Plan it",
          body: "first",
        },
      ),
    );
    expect(draft.content.type).toBe("DraftIssue");
    expect(
      (
        await call(tenantOf(ORG), await sealOf(STRANGER), "POST", "/projects", {
          title: "no",
          ownerLogin: "projorg",
        })
      ).status,
    ).toBe(404);
    // Only an admin renames it: its creator is one (githost#133), a member who didn't make it isn't.
    expect(
      (
        await call(projectOf(p.id), await sealOf(MEMBER), "PATCH", "/", {
          title: "Mine",
        })
      ).status,
    ).toBe(200);
    const theirs = await makeProject(ORG, "projorg", OWNER, "Owner's board");
    expect(
      (
        await call(projectOf(theirs.id), await sealOf(MEMBER), "PATCH", "/", {
          title: "Mine",
        })
      ).status,
    ).toBe(403);
  });

  it("lets an organization's own agent read its Projects with organization_projects:read, and make one with write", async () => {
    // An agent the org owns, with all of its repositories, on a token with these permissions.
    const tokenOf = new Map<number, Record<string, "read" | "write">>();
    const grantAgent = (
      id: number,
      scopes: Record<string, "read" | "write">,
    ) => {
      tokenOf.set(id, scopes);
      return fromAuth(ORG, "/replication/deliver", "replication", {
        stream: { kind: "account", id },
        events: [
          {
            type: "account/created",
            seq: 1,
            at: 0,
            accountId: id,
            login: "a" + String(id),
            kind: "Bot",
            ownerId: ORG,
            name: "",
          },
          {
            type: "account/standing",
            seq: 2,
            at: 0,
            accountId: id,
            version: 0,
            state: "live",
            stopped: null,
            given: { role: "write", repos: "all" },
          },
        ],
      });
    };
    const agentSeal = (id: number) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "agent",
          id,
          login: "a" + String(id),
          owner: ORG,
          chain: [OWNER],
          token: {
            id: "t" + String(id),
            scopes: tokenOf.get(id) ?? {},
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
          session: null,
          credential: { kind: "signed-in" },
          grantVersion: 0,
        },
      });
    const NONE = 2 ** 40 + 4805;
    const READER = 2 ** 40 + 4806;
    const WRITER = 2 ** 40 + 4807;
    await grantAgent(NONE, { administration: "write", contents: "write" });
    await grantAgent(READER, { organization_projects: "read" });
    await grantAgent(WRITER, { organization_projects: "write" });
    const p = await makeProject(ORG, "projorg", OWNER, "Agents' board");
    const make = async (id: number) =>
      (
        await call<Projects.ProjectVal>(
          tenantOf(ORG),
          await agentSeal(id),
          "POST",
          "/projects",
          {
            title: "By an agent",
            ownerLogin: "projorg",
          },
        )
      ).status;
    const read = async (id: number) =>
      (await call(projectOf(p.id), await agentSeal(id), "GET", "/")).status;
    const draft = async (id: number) =>
      (
        await call(projectOf(p.id), await agentSeal(id), "POST", "/drafts", {
          title: "From " + String(id),
        })
      ).status;
    // The org's own agent reads its Projects without the permission, as its members do; writing and
    // making one take organization_projects:write.
    expect([await read(NONE), await draft(NONE), await make(NONE)]).toEqual([
      200, 403, 403,
    ]);
    // Read reads, and writes nothing whatever the base role (write).
    expect([
      await read(READER),
      await draft(READER),
      await make(READER),
    ]).toEqual([200, 403, 403]);
    // Write is a member's: it writes items and makes the org's Project, the agent its creator.
    expect([await read(WRITER), await draft(WRITER)]).toEqual([200, 201]);
    const made = await ok(
      call<Projects.ProjectVal>(
        tenantOf(ORG),
        await agentSeal(WRITER),
        "POST",
        "/projects",
        {
          title: "By an agent",
          ownerLogin: "projorg",
        },
      ),
    );
    expect([made.ownerId, made.ownerType, made.creator.id]).toEqual([
      ORG,
      "Organization",
      WRITER,
    ]);
    // A collaborator's role gives an agent no more than its token's organization_projects: none
    // without it, read with read. Write is the most a token gives (there's no admin level), so it
    // leaves the named role whole: admin.
    await ok(
      call(projectOf(p.id), await sealOf(OWNER), "PUT", "/collaborators", {
        collaborators: [NONE, READER, WRITER].map((id) => ({
          id,
          login: "a" + String(id),
          type: "Bot",
          role: "admin",
        })),
      }),
    );
    const rename = async (id: number) =>
      (
        await call(projectOf(p.id), await agentSeal(id), "PATCH", "/", {
          title: "Renamed by " + String(id),
        })
      ).status;
    expect([await draft(NONE), await rename(NONE)]).toEqual([403, 403]);
    expect([await draft(READER), await rename(READER)]).toEqual([403, 403]);
    expect([await draft(WRITER), await rename(WRITER)]).toEqual([201, 200]);
  });

  it("tells an agent an owner could make a member so, of a Project the organization's members see, and of no other", async () => {
    const AGENT = 2 ** 40 + 4811;
    await fromAuth(OWNER, "/replication/deliver", "replication", {
      stream: { kind: "account", id: AGENT },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: AGENT,
          login: "scout",
          kind: "Bot",
          ownerId: OWNER,
          name: "",
        },
        {
          type: "account/standing",
          seq: 2,
          at: 0,
          accountId: AGENT,
          version: 0,
          state: "live",
          stopped: null,
          given: null,
        },
      ],
    });
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: AGENT,
        login: "p4801/scout",
        owner: OWNER,
        chain: [OWNER],
        token: null,
        session: null,
        credential: { kind: "signed-in" },
        grantVersion: 0,
      },
    });
    const p = await makeProject(ORG, "projorg", OWNER, "Members' board");
    const read = async (token: string) => {
      const res = await call(projectOf(p.id), token, "GET", "/");
      return [res.status, JSON.stringify(res.body)] as const;
    };
    const [status, body] = await read(seal);
    expect(status).toBe(403);
    expect(body).toContain("can make p4801/scout a member");
    expect((await read(await sealOf(STRANGER)))[0]).toBe(404);
    // Kept from the members too, it isn't there for their agents either.
    await ok(
      call(projectOf(p.id), await sealOf(OWNER), "PUT", "/base-role", {
        role: "none",
      }),
    );
    expect((await read(seal))[0]).toBe(404);
  });

  it("keeps status updates: a writer posts, its writer or an admin changes or deletes it, a reader reads", async () => {
    const owner = await sealOf(OWNER);
    const writer = await sealOf(MEMBER);
    const reader = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Standing");
    const P = projectOf(p.id);
    await ok(
      call(P, owner, "PUT", "/collaborators", {
        collaborators: [
          { id: MEMBER, login: "p4802", type: "User", role: "write" },
          { id: STRANGER, login: "p4803", type: "User", role: "read" },
        ],
      }),
    );
    const post = (token: string, body: unknown) =>
      call<Projects.StatusUpdateVal>(P, token, "POST", "/status-updates", body);
    const first = await ok(
      post(writer, {
        status: "AT_RISK",
        startDate: "2026-12-01",
        targetDate: "2027-01-15",
        body: "  The ferry slip is late.  ",
      }),
    );
    expect([first.status, first.body, first.creator.id]).toEqual([
      "AT_RISK",
      "The ferry slip is late.",
      MEMBER,
    ]);
    expect((await post(reader, { status: "ON_TRACK" })).status).toBe(403);
    expect((await post(writer, {})).status).toBe(422);
    expect(
      (
        await post(writer, {
          startDate: "2027-02-01",
          targetDate: "2027-01-01",
        })
      ).status,
    ).toBe(422);
    expect((await post(writer, { status: "FINE" })).status).toBe(400);
    expect((await post(writer, { startDate: "2027-02-30" })).status).toBe(400);
    // The directory's row, which every list of Projects reads, holds what the newest says.
    const listed = async () => {
      const row = await projectByNumber(
        reads(env.directory),
        "p4801",
        p.number,
      );
      return [row?.status, row?.targetDate];
    };
    expect(await listed()).toEqual(["AT_RISK", "2027-01-15"]);
    const second = await ok(post(owner, { status: "ON_TRACK" }));
    expect(await listed()).toEqual(["ON_TRACK", undefined]);
    // Newest first, a page at a time, for anyone who reads the Project.
    const page1 = await ok(
      call<Projects.FramedStatusUpdates>(
        P,
        reader,
        "GET",
        "/status-updates?first=1",
      ),
    );
    expect([page1.updates.map((u) => u.id), page1.total, page1.role]).toEqual([
      [second.id],
      2,
      "read",
    ]);
    const page2 = await ok(
      call<Projects.FramedStatusUpdates>(
        P,
        reader,
        "GET",
        "/status-updates?first=1&after=" + String(page1.after),
      ),
    );
    expect([page2.updates.map((u) => u.id), page2.after]).toEqual([
      [first.id],
      null,
    ]);
    // Its writer changes it, what's left out staying; another writer can't; an admin can.
    const at = "/status-updates/" + String(first.id);
    const changed = await ok(
      call<Projects.StatusUpdateVal>(P, writer, "PATCH", at, {
        status: "OFF_TRACK",
        targetDate: null,
      }),
    );
    expect([
      changed.status,
      changed.startDate,
      changed.targetDate,
      changed.body,
    ]).toEqual(["OFF_TRACK", "2026-12-01", null, "The ferry slip is late."]);
    // An older one changed leaves the list as it was.
    expect(await listed()).toEqual(["ON_TRACK", undefined]);
    const theirs = "/status-updates/" + String(second.id);
    expect(
      (await call(P, writer, "PATCH", theirs, { status: "COMPLETE" })).status,
    ).toBe(403);
    expect((await call(P, writer, "DELETE", theirs)).status).toBe(403);
    expect((await call(P, reader, "DELETE", at)).status).toBe(403);
    expect((await call(P, owner, "DELETE", at)).status).toBe(204);
    expect((await call(P, owner, "DELETE", at)).status).toBe(404);
    // An id is never given out twice.
    const third = await ok(post(owner, { body: "Back on course." }));
    expect(third.id).toBeGreaterThan(second.id);
    // One that's only a note gives the list no status; with it deleted, the one before shows again.
    expect(await listed()).toEqual([undefined, undefined]);
    await call(P, owner, "DELETE", "/status-updates/" + String(third.id));
    expect(await listed()).toEqual(["ON_TRACK", undefined]);
    await call(P, owner, "DELETE", theirs);
    expect(await listed()).toEqual([undefined, undefined]);
    // Someone a private Project isn't shared with finds none.
    const other = await makeProject(OWNER, "p4801", OWNER, "Not shared");
    expect(
      (await call(projectOf(other.id), reader, "GET", "/status-updates"))
        .status,
    ).toBe(404);
  });

  it("gives a collaborator their own role on the Project, higher than their standing, and takes it away", async () => {
    const owner = await sealOf(OWNER);
    const stranger = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Shared");
    const P = projectOf(p.id);
    const set = (token: string, role: string) =>
      call<Projects.FramedCollaborators>(P, token, "PUT", "/collaborators", {
        collaborators: [{ id: STRANGER, login: "p4803", type: "User", role }],
      });
    const read = async () => (await call(P, stranger, "GET", "/")).status;
    const draft = async () =>
      (await call(P, stranger, "POST", "/drafts", { title: "theirs" })).status;
    expect(await read()).toBe(404);
    // Only an admin shares it.
    expect((await set(stranger, "write")).status).toBe(404);
    const shared = await ok(set(owner, "read"));
    // Its creator is its admin, a collaborator like any other (githost#133).
    const creator = {
      person: { id: OWNER, login: "p4801", type: "User" },
      role: "admin",
    };
    expect(shared.collaborators).toEqual([
      creator,
      { person: { id: STRANGER, login: "p4803", type: "User" }, role: "read" },
    ]);
    expect([await read(), await draft()]).toEqual([200, 403]);
    await ok(set(owner, "write"));
    expect([await read(), await draft()]).toEqual([200, 201]);
    const gone = await ok(set(owner, "none"));
    expect([gone.collaborators, await read()]).toEqual([[creator], 404]);
    // At most MAX_COLLABORATORS (100) a call, refused whole.
    const many = Array.from({ length: 101 }, (_, i) => ({
      id: 9000 + i,
      login: "c" + String(i),
      type: "User",
      role: "read",
    }));
    expect(
      (await call(P, owner, "PUT", "/collaborators", { collaborators: many }))
        .status,
    ).toBe(400);
  });

  describe("on an organization's Project, once whoever holds a role there has left", () => {
    const LEAVER = 4805;
    const AGENT = 1_073_748_905;
    const agent = (owner: number): Promise<string> =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...person(AGENT),
          kind: "agent",
          login: "p4805/helper",
          owner,
          chain: [LEAVER],
          credential: { kind: "signed-in" },
          grantVersion: 0,
        },
      });
    const give = async (P: never, id: number, role: string) =>
      ok(
        call<Projects.FramedCollaborators>(
          P,
          await sealOf(OWNER),
          "PUT",
          "/collaborators",
          {
            collaborators: [
              {
                id,
                login: "p" + String(id),
                type: isAgentId(id) ? "Bot" : "User",
                role,
              },
            ],
          },
        ),
      );
    const listed = async (P: never) =>
      (
        await ok(
          call<Projects.FramedAccess>(P, await sealOf(OWNER), "GET", "/access"),
        )
      ).collaborators.map((c) => c.person.id);
    const org = async (method: string, path: string, body?: unknown) =>
      ok(call(tenantOf(ORG), await sealOf(OWNER), method, path, body));
    const remove = (query = "") =>
      org("DELETE", "/reach/members/" + String(LEAVER) + query);

    /** An agent its home knows of: what its own seal is judged by. */
    const homed = (
      home: number,
      id: number,
      login: string,
      given: object | null,
    ) =>
      fromAuth(home, "/replication/deliver", "replication", {
        stream: { kind: "account", id },
        events: [
          {
            type: "account/created",
            seq: 1,
            at: 0,
            accountId: id,
            login,
            kind: "Bot",
            ownerId: home,
            name: "",
          },
          {
            type: "account/standing",
            seq: 2,
            at: 0,
            accountId: id,
            version: 0,
            state: "live",
            stopped: null,
            given,
          },
        ],
      });

    beforeAll(async () => {
      await addAccount(env.directory, { id: LEAVER, login: "p4805" });
      await fromAuth(LEAVER, "/", "construct", {
        tenantId: LEAVER,
        kind: "User",
        firstOwner: null,
      });
      await homed(LEAVER, AGENT, "helper", null);
    });

    /** Which of these a list of the organization's Projects shows whoever holds `seal`, by its Tenant's word of them. */
    const listsShow = async (
      seal: string,
      ids: readonly number[],
    ): Promise<boolean[]> => {
      const word = await ok(
        call<Projects.ListStanding>(
          tenantOf(ORG),
          seal,
          "GET",
          "/projects/standing",
        ),
      );
      const page = await listedProjects(
        reads(env.directory),
        { owner: ORG },
        seenAt(undefined, ORG, word),
        { query: "listed ", closed: undefined, first: 100, after: undefined },
      );
      const shown = new Set(page.projects.map((x) => x.id));
      expect(page.open + page.closed).toBe(shown.size);
      return ids.map((id) => shown.has(id));
    };

    /** The Project's alarm, once its next telling is due. */
    const tryNow = async (P: ReturnType<typeof projectOf>) => {
      await runInDurableObject(P, async (o: ProjectDomain, state) => {
        o.sql.exec("UPDATE project SET list_at = 0");
        await state.storage.setAlarm(Date.now() + 60_000);
      });
      await runDurableObjectAlarm(P);
    };

    it("shows members a private Project as it lets them open it: at once when made, by name, by team, and as roles end", async () => {
      await join(ORG, LEAVER);
      await join(ORG, MEMBER).catch(() => undefined);
      const [leaver, other, owner] = await Promise.all(
        [LEAVER, MEMBER, OWNER].map(sealOf),
      );
      if (leaver === undefined || other === undefined || owner === undefined)
        throw new Error("no seals");
      const open = await makeProject(ORG, "projorg", OWNER, "Listed open");
      const named = await makeProject(ORG, "projorg", OWNER, "Listed by name");
      const crew = await makeProject(ORG, "projorg", OWNER, "Listed by team");
      const ids = [open.id, named.id, crew.id];
      /** What each may open is what a list shows them. */
      const both = async (seal: string) => {
        const opens = await Promise.all(
          ids.map(
            async (id) =>
              (await call(projectOf(id), seal, "GET", "/")).status === 200,
          ),
        );
        expect(await listsShow(seal, ids)).toEqual(opens);
        return opens;
      };
      expect(await both(other)).toEqual([true, true, true]);

      for (const id of [named.id, crew.id]) {
        const set = await ok(
          call<Projects.BaseRoleSet>(
            projectOf(id),
            owner,
            "PUT",
            "/base-role",
            { role: "none" },
          ),
        );
        expect(set.listed).toBe(true);
      }
      expect(await both(owner)).toEqual([true, true, true]);
      expect(await both(other)).toEqual([true, false, false]);
      expect(await both(leaver)).toEqual([true, false, false]);

      await give(projectOf(named.id), LEAVER, "read");
      const { teamId } = await ok(
        call<{ teamId: number }>(tenantOf(ORG), owner, "POST", "/reach/teams", {
          slug: "listed",
          name: "Listed",
        }),
      );
      await org(
        "PUT",
        `/reach/teams/${String(teamId)}/members/${String(LEAVER)}`,
      );
      await ok(
        call(projectOf(crew.id), owner, "PUT", "/collaborators/teams", {
          teams: [{ teamId, role: "read" }],
        }),
      );
      // By name and by team on one: once in the count (listsShow).
      await give(projectOf(crew.id), LEAVER, "read");
      expect(await both(leaver)).toEqual([true, true, true]);
      expect(await both(other)).toEqual([true, false, false]);

      // Gone, and let in again: what they were given before is over, though the directory still has it.
      await remove();
      expect(await listsShow(leaver, ids)).toEqual([false, false, false]);
      await join(ORG, LEAVER);
      expect(await both(leaver)).toEqual([true, false, false]);
      await give(projectOf(named.id), LEAVER, "read");
      expect(await both(leaver)).toEqual([true, true, false]);
      await remove();
    });

    it("shows whoever is blocked none in a list, and an organization's own agent what it may open", async () => {
      const OWN = AGENT + 4;
      await homed(ORG, OWN, "own", { role: "write", repos: "all" });
      await join(ORG, LEAVER);
      const owner = await sealOf(OWNER);
      const open = await makeProject(ORG, "projorg", OWNER, "Listed for all");
      const named = await makeProject(ORG, "projorg", OWNER, "Listed for two");
      const shut = await makeProject(ORG, "projorg", OWNER, "Listed for none");
      const ids = [open.id, named.id, shut.id];
      for (const id of [named.id, shut.id])
        await ok(
          call(projectOf(id), owner, "PUT", "/base-role", { role: "none" }),
        );
      await give(projectOf(named.id), LEAVER, "read");
      await give(projectOf(named.id), OWN, "read");
      const own = await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...person(OWN),
          kind: "agent",
          login: "projorg/own",
          owner: ORG,
          chain: [OWNER],
          credential: { kind: "signed-in" },
          grantVersion: 0,
        },
      });
      const both = async (seal: string) => {
        const opens = await Promise.all(
          ids.map(
            async (id) =>
              (await call(projectOf(id), seal, "GET", "/")).status === 200,
          ),
        );
        expect(await listsShow(seal, ids)).toEqual(opens);
        return opens;
      };
      const leaver = await sealOf(LEAVER);
      expect(await both(leaver)).toEqual([true, true, false]);
      expect(await both(own)).toEqual([true, true, false]);
      // Only somebody who's no longer a member can be blocked. Named on it again since, they'd open it.
      await remove();
      await give(projectOf(named.id), LEAVER, "read");
      const opens = async () =>
        (await call(projectOf(named.id), leaver, "GET", "/")).status;
      expect(await opens()).toBe(200);
      await org("PUT", "/blocks/" + String(LEAVER));
      expect(await both(leaver)).toEqual([false, false, false]);
      await org("DELETE", "/blocks/" + String(LEAVER));
      expect(await opens()).toBe(200);
    });

    it("shows somebody outside the Projects that name them, as each lets them open it, and nothing of the others", async () => {
      const owner = await sealOf(OWNER);
      await remove().catch(() => undefined);
      const open = await makeProject(ORG, "projorg", OWNER, "Listed inside");
      const named = await makeProject(ORG, "projorg", OWNER, "Listed outside");
      const shut = await makeProject(ORG, "projorg", OWNER, "Listed nowhere");
      const ids = [open.id, named.id, shut.id];
      for (const id of [named.id, shut.id])
        await ok(
          call(projectOf(id), owner, "PUT", "/base-role", { role: "none" }),
        );
      /** What each may open is what a list shows them. It counts no more than it shows (listsShow). */
      const both = async (seal: string) => {
        const opens = await Promise.all(
          ids.map(
            async (id) =>
              (await call(projectOf(id), seal, "GET", "/")).status === 200,
          ),
        );
        expect(await listsShow(seal, ids)).toEqual(opens);
        return opens;
      };
      const limited = (
        id: number,
        scopes: Readonly<Record<string, "read" | "write">>,
      ) =>
        testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: {
            ...person(id),
            token: {
              id: "t1",
              scopes,
              repos: "all",
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
          },
        });
      const stranger = await sealOf(STRANGER);
      const helper = await agent(LEAVER);
      const none = [false, false, false];
      for (const seal of [stranger, helper])
        expect(await both(seal)).toEqual(none);

      // A person of no organization of the owner's, and another owner's agent.
      const P = projectOf(named.id);
      await give(P, STRANGER, "read");
      await give(P, AGENT, "read");
      for (const seal of [stranger, helper])
        expect(await both(seal)).toEqual([false, true, false]);
      // Naming an agent doesn't name its person.
      expect(await both(await sealOf(LEAVER))).toEqual(none);
      // On a limited token, only with its Projects permission.
      expect(await both(await limited(STRANGER, { issues: "read" }))).toEqual(
        none,
      );
      expect(
        await both(await limited(STRANGER, { organization_projects: "read" })),
      ).toEqual([false, true, false]);

      // Once they've been in the organization and left, what they were given before is over, and their agent's with it.
      await join(ORG, LEAVER);
      await give(P, LEAVER, "read");
      expect(await both(await sealOf(LEAVER))).toEqual([true, true, false]);
      await remove();
      expect(await both(await sealOf(LEAVER))).toEqual(none);
      expect(await both(helper)).toEqual(none);
      // Given again since, it counts again, though they're outside.
      await give(P, LEAVER, "read");
      expect(await both(await sealOf(LEAVER))).toEqual([false, true, false]);

      // Blocked, they find none, nor does an agent of theirs that's named too. Taken off the Project, neither does.
      await give(P, AGENT, "read");
      expect(await both(helper)).toEqual([false, true, false]);
      await org("PUT", "/blocks/" + String(LEAVER));
      for (const seal of [await sealOf(LEAVER), helper])
        expect(await both(seal)).toEqual(none);
      await org("DELETE", "/blocks/" + String(LEAVER));
      expect(await both(stranger)).toEqual([false, true, false]);
      await give(P, STRANGER, "none");
      expect(await both(stranger)).toEqual(none);
    });

    it("shows whoever a person's own private Project names that Project", async () => {
      const mine = await makeProject(OWNER, "p4801", OWNER, "Listed at home");
      const other = await makeProject(OWNER, "p4801", OWNER, "Listed to me");
      await give(projectOf(mine.id), STRANGER, "read");
      const shows = async (seal: string) => {
        const word = await ok(
          call<Projects.ListStanding>(
            tenantOf(OWNER),
            seal,
            "GET",
            "/projects/standing",
          ),
        );
        const page = await listedProjects(
          reads(env.directory),
          { owner: OWNER },
          seenAt(undefined, OWNER, word),
          { query: "listed ", closed: undefined, first: 100, after: undefined },
        );
        const ids = page.projects.map((x) => x.id);
        expect(page.open + page.closed).toBe(ids.length);
        return [ids.includes(mine.id), ids.includes(other.id)];
      };
      expect(await shows(await sealOf(STRANGER))).toEqual([true, false]);
      expect(await shows(await sealOf(MEMBER))).toEqual([false, false]);
    });

    it("tells the directory of a base role and of people when it can't be reached, and when an administrator asks", async () => {
      const owner = await sealOf(OWNER);
      const p = await makeProject(ORG, "projorg", OWNER, "Listed late");
      const P = projectOf(p.id);
      const row = async () =>
        (
          await env.directory
            .prepare(
              "SELECT members_read AS open, (SELECT json_group_array(account_id) FROM project_people WHERE project_id = p.id) AS people FROM projects p WHERE id = ?",
            )
            .bind(p.id)
            .all()
        ).results[0];
      expect(await row()).toEqual({ open: 1, people: "[]" });
      await env.directory
        .prepare(
          `CREATE TRIGGER shut BEFORE UPDATE ON projects WHEN new.id = ${String(p.id)} BEGIN SELECT RAISE(ABORT, 'away'); END`,
        )
        .run();
      const set = await ok(
        call<Projects.BaseRoleSet>(P, owner, "PUT", "/base-role", {
          role: "none",
        }),
      );
      expect([set.project.baseRole, set.listed]).toEqual(["none", false]);
      await give(P, MEMBER, "read");
      expect(await row()).toEqual({ open: 1, people: "[]" });
      await env.directory.prepare("DROP TRIGGER shut").run();
      await tryNow(P);
      const after = await row();
      expect(after?.["open"]).toBe(0);
      expect(JSON.parse(String(after?.["people"]))).toEqual([OWNER, MEMBER]);

      // What the directory lost, or never had, is told again when an administrator asks.
      await env.directory
        .prepare("UPDATE projects SET members_read = NULL WHERE id = ?")
        .bind(p.id)
        .run();
      await env.directory
        .prepare("DELETE FROM project_people WHERE project_id = ?")
        .bind(p.id)
        .run();
      // Renamed meanwhile, it still has the whole to tell.
      await ok(call(P, owner, "PATCH", "/", { title: "Listed later" }));
      expect(await row()).toEqual({ open: null, people: "[]" });
      expect((await call(P, owner, "POST", "/retell")).status).toBe(401);
      const retell = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose: "retell", for: OWNER },
      });
      expect(await ok(call(P, retell, "GET", "/retell"))).toEqual({
        telling: false,
      });
      expect(await ok(call(P, retell, "POST", "/retell"))).toEqual({
        telling: true,
      });
      await runDurableObjectAlarm(P);
      const whole = await row();
      expect(whole?.["open"]).toBe(0);
      expect(JSON.parse(String(whole?.["people"]))).toEqual([OWNER, MEMBER]);
      expect(await ok(call(P, retell, "GET", "/retell"))).toEqual({
        telling: false,
      });
    });

    it("tells the directory of roles that ended though the change that found them is refused", async () => {
      await join(ORG, LEAVER);
      const p = await makeProject(ORG, "projorg", OWNER, "Listed, refused");
      const P = projectOf(p.id);
      await give(P, LEAVER, "read");
      await remove();
      const many = Array.from(
        { length: Projects.MAX_COLLABORATORS },
        (_, i) => ({
          id: 60_000 + i,
          login: "q" + String(i),
          type: "User",
          role: "read",
        }),
      );
      expect(
        (
          await call(P, await sealOf(OWNER), "PUT", "/collaborators", {
            collaborators: many,
          })
        ).status,
      ).toBe(422);
      await tryNow(P);
      const { results } = await env.directory
        .prepare(
          "SELECT account_id AS id FROM project_people WHERE project_id = ?",
        )
        .bind(p.id)
        .all();
      expect(results).toEqual([{ id: OWNER }]);
    });

    it("counts none it was given before, the one from making a Project included, and none again when they join again", async () => {
      await join(ORG, LEAVER);
      const leaver = await sealOf(LEAVER);
      const shared = await makeProject(ORG, "projorg", OWNER, "Shared");
      const theirs = await makeProject(ORG, "projorg", LEAVER, "Theirs");
      const made = await ok(
        call<{ teamId: number }>(
          tenantOf(ORG),
          await sealOf(OWNER),
          "POST",
          "/reach/teams",
          { slug: "leavers", name: "Leavers" },
        ),
      );
      await org(
        "PUT",
        `/reach/teams/${String(made.teamId)}/members/${String(LEAVER)}`,
      );
      const teams = await makeProject(ORG, "projorg", OWNER, "The team's");
      const all = [shared, theirs, teams].map((p) => projectOf(p.id));
      for (const P of all)
        await ok(
          call(P, await sealOf(OWNER), "PUT", "/base-role", { role: "none" }),
        );
      await ok(
        call(
          projectOf(teams.id),
          await sealOf(OWNER),
          "PUT",
          "/collaborators/teams",
          { teams: [{ teamId: made.teamId, role: "write" }] },
        ),
      );
      await give(projectOf(shared.id), LEAVER, "write");
      const reads = () =>
        Promise.all(
          all.map(async (P) => (await call(P, leaver, "GET", "/")).status),
        );
      expect(await reads()).toEqual([200, 200, 200]);

      await remove();
      expect(await reads()).toEqual([404, 404, 404]);
      expect(await listed(projectOf(shared.id))).not.toContain(LEAVER);
      expect(await listed(projectOf(theirs.id))).not.toContain(LEAVER);

      await join(ORG, LEAVER);
      expect(await reads()).toEqual([404, 404, 404]);
      // Given one since, they have it, a member or not.
      const again = await give(projectOf(shared.id), LEAVER, "read");
      expect(again.collaborators.map((c) => c.person.id)).toContain(LEAVER);
      expect(await reads()).toEqual([200, 404, 404]);
      await remove();
      await give(projectOf(shared.id), LEAVER, "read");
      expect(await reads()).toEqual([200, 404, 404]);
    });

    it("keeps them for somebody kept with what they were given directly", async () => {
      await join(ORG, LEAVER);
      const p = await makeProject(ORG, "projorg", OWNER, "Kept");
      await give(projectOf(p.id), LEAVER, "write");
      await remove("?keep=1");
      expect(
        (await call(projectOf(p.id), await sealOf(LEAVER), "GET", "/")).status,
      ).toBe(200);
      expect(await listed(projectOf(p.id))).toContain(LEAVER);
    });

    it("counts none while they're blocked, for them or their agent, and says so to whoever gives one", async () => {
      const p = await makeProject(ORG, "projorg", OWNER, "Blocked");
      const P = projectOf(p.id);
      await give(P, LEAVER, "write");
      await give(P, AGENT, "write");
      const reads = async () =>
        Promise.all(
          [await sealOf(LEAVER), await agent(LEAVER)].map(
            async (seal) => (await call(P, seal, "GET", "/")).status,
          ),
        );
      expect(await reads()).toEqual([200, 200]);
      await org("PUT", "/blocks/" + String(LEAVER));
      expect(await reads()).toEqual([404, 404]);
      expect(await listed(P)).not.toContain(LEAVER);
      const refused = await call<{ message: string }>(
        P,
        await sealOf(OWNER),
        "PUT",
        "/collaborators",
        {
          collaborators: [
            { id: LEAVER, login: "p4805", type: "User", role: "read" },
          ],
        },
      );
      expect([refused.status, refused.body.message]).toEqual([
        422,
        "p4805 can't be given a role here: an owner can say why",
      ]);
      await org("DELETE", "/blocks/" + String(LEAVER));
      expect(await reads()).toEqual([200, 200]);
    });

    /** Whether the organization's own agent `id`, made by `chain`, administers P: only a role by name gives that. */
    const administers = async (P: never, id: number, chain: number[]) =>
      (
        await call(
          P,
          await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: {
              ...person(id),
              kind: "agent",
              login: "projorg/a" + String(id),
              owner: ORG,
              chain,
              token: {
                id: "t1",
                scopes: { organization_projects: "write" },
                repos: "all",
                refs: null,
                paths: null,
                expiresAt: null,
                agentsOrg: null,
              },
              grantVersion: 0,
            },
          }),
          "PUT",
          "/base-role",
          { role: "none" },
        )
      ).status;
    const given = { role: "write", repos: "all" };

    it("counts none for a leaver's own agent, and keeps an organization's own that they made", async () => {
      const ORGS = AGENT + 3;
      await homed(ORG, ORGS, "orgs", given);
      await join(ORG, LEAVER);
      const p = await makeProject(ORG, "projorg", OWNER, "Agents");
      const P = projectOf(p.id);
      await give(P, AGENT, "write");
      await give(P, ORGS, "admin");
      const stand = async () => [
        (await call(P, await agent(LEAVER), "GET", "/")).status,
        await administers(P, ORGS, [LEAVER]),
      ];
      expect(await stand()).toEqual([200, 200]);
      await remove();
      expect(await stand()).toEqual([404, 200]);
    });

    it("counts none for an organization's own agent once one above it is taken out", async () => {
      const TOP = AGENT + 1;
      const BELOW = AGENT + 2;
      await homed(ORG, TOP, "top", given);
      await homed(ORG, BELOW, "below", given);
      await org("PUT", "/reach/members/" + String(TOP), { role: "member" });
      const p = await makeProject(ORG, "projorg", OWNER, "Below");
      const P = projectOf(p.id);
      await give(P, BELOW, "admin");
      expect(await administers(P, BELOW, [TOP, OWNER])).toBe(200);
      await org("DELETE", "/reach/members/" + String(TOP));
      expect(await administers(P, BELOW, [TOP, OWNER])).toBeGreaterThanOrEqual(
        400,
      );
    });
  });

  it("judges the person under mcp's claim exactly as it judges them bare, and takes no other service's", async () => {
    const through = (
      on: string,
      iss: "mcp" | "api" = "mcp",
      purpose = "projects",
    ) =>
      testSeal({
        iss,
        key: iss === "mcp" ? TEST_KEYS.mcpPrivate : TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, on },
      });
    const own = await makeProject(OWNER, "p4801", OWNER, "Through mcp");
    const org = await makeProject(ORG, "projorg", OWNER, "Org through mcp");
    const read = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "GET", "/")).status;
    const draft = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "POST", "/drafts", { title: "t" }))
        .status;
    const readToken = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        ...person(OWNER),
        token: {
          id: "t-mcp",
          scopes: { organization_projects: "read" },
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
      },
    });
    for (const [pid, seal, expected] of [
      [own.id, await sealOf(OWNER), [200, 201]],
      [own.id, await sealOf(STRANGER), [404, 404]],
      [own.id, readToken, [404, 404]],
      [org.id, readToken, [200, 403]],
    ] as const) {
      expect([await read(pid, seal), await draft(pid, seal)]).toEqual(expected);
      const claim = await through(seal);
      expect([await read(pid, claim), await draft(pid, claim)]).toEqual(
        expected,
      );
    }
    // The list's question to the Tenant: the same standing either way.
    const standing = (token: string) =>
      ok(
        call<Projects.StandingAnswer>(
          tenantOf(OWNER),
          token,
          "POST",
          "/projects/standing",
          { repos: [] },
        ),
      );
    for (const id of [OWNER, STRANGER])
      expect(await standing(await through(await sealOf(id)))).toEqual(
        await standing(await sealOf(id)),
      );
    expect((await standing(await through(await sealOf(OWNER)))).standing).toBe(
      "owner",
    );
    // Another purpose of mcp's, or another service's, is refused, even on the owner's seal.
    for (const claim of [
      await through(await sealOf(OWNER), "mcp", "session"),
      await through(await sealOf(OWNER), "api"),
    ]) {
      expect([await read(own.id, claim), await draft(own.id, claim)]).toEqual([
        401, 401,
      ]);
      expect(
        (
          await call(tenantOf(OWNER), claim, "POST", "/projects/standing", {
            repos: [],
          })
        ).status,
      ).toBe(401);
    }
  });

  it("holds a person's fine-grained token to its Projects permission, and a full credential to none", async () => {
    const tokenSeal = (id: number, scopes: Record<string, "read" | "write">) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...person(id),
          token: {
            id: "t" + String(id),
            scopes,
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
    const org = await makeProject(ORG, "projorg", OWNER, "Token board");
    const own = await makeProject(OWNER, "p4801", OWNER, "Token own");
    const read = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "GET", "/")).status;
    const draft = async (pid: number, token: string) =>
      (await call(projectOf(pid), token, "POST", "/drafts", { title: "t" }))
        .status;
    const none = await tokenSeal(OWNER, { contents: "write" });
    const reads = await tokenSeal(OWNER, { organization_projects: "read" });
    const writes = await tokenSeal(OWNER, { organization_projects: "write" });
    // An org's Project: without the permission outside; read reads (the base role isn't none); write
    // keeps the owner's standing.
    expect([await read(org.id, none), await draft(org.id, none)]).toEqual([
      404, 404,
    ]);
    expect([await read(org.id, reads), await draft(org.id, reads)]).toEqual([
      200, 403,
    ]);
    expect([await read(org.id, writes), await draft(org.id, writes)]).toEqual([
      200, 201,
    ]);
    // Where the base role reads nothing, an owner on a read token still reads (both allow it); a
    // member on one doesn't.
    await ok(
      call(projectOf(org.id), await sealOf(OWNER), "PUT", "/base-role", {
        role: "none",
      }),
    );
    const memberReads = await tokenSeal(MEMBER, {
      organization_projects: "read",
    });
    expect([
      await read(org.id, reads),
      await read(org.id, memberReads),
    ]).toEqual([200, 404]);
    // A person's own Project: GitHub has no user permission for Projects, so a fine-grained token
    // doesn't reach it, whatever it holds; a full credential does.
    expect(await read(own.id, writes)).toBe(404);
    const full = await sealOf(OWNER);
    expect([await read(own.id, full), await draft(own.id, full)]).toEqual([
      200, 201,
    ]);
    // Nor does a collaborator's role reach past the token.
    await ok(
      call(projectOf(own.id), full, "PUT", "/collaborators", {
        collaborators: [
          { id: STRANGER, login: "p4803", type: "User", role: "admin" },
        ],
      }),
    );
    expect(
      await read(
        own.id,
        await tokenSeal(STRANGER, { organization_projects: "write" }),
      ),
    ).toBe(404);
    expect(await read(own.id, await sealOf(STRANGER))).toBe(200);
  });

  it("shows each viewer the items of the repositories it reads", async () => {
    const owner = await sealOf(OWNER);
    // Two private repositories, an issue in each, on their owner's board.
    const a = await makeRepo(OWNER);
    const b = await makeRepo(OWNER);
    const issue = async (repo: { id: number }, title: string) =>
      (
        await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const p = await makeProject(OWNER, "p4801", OWNER, "Across repositories");
    const P = projectOf(p.id);
    for (const [repo, title] of [
      [a, "Alpha task"],
      [b, "Bravo task"],
    ] as const)
      await ok(
        call(P, owner, "POST", "/items", {
          repoId: repo.id,
          owner: "p4801",
          repo: repo.name,
          number: await issue(repo, title),
        }),
      );
    // Two who read the Project: one reads b too, the other neither repository.
    const NOREPO = 4808;
    const READS_B = 4809;
    for (const id of [NOREPO, READS_B]) {
      await addAccount(env.directory, { id, login: "p" + String(id) });
      await fromAuth(id, "/", "construct", {
        tenantId: id,
        kind: "User",
        firstOwner: null,
      });
    }
    await ok(
      call(P, owner, "PUT", "/collaborators", {
        collaborators: [NOREPO, READS_B].map((id) => ({
          id,
          login: "p" + String(id),
          type: "User",
          role: "read",
        })),
      }),
    );
    const invited = await ok(
      call(tenantOf(OWNER), owner, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: b.id,
        inviteeId: READS_B,
        role: "read",
        refs: null,
        paths: null,
      }),
    );
    await ok(
      call(
        tenantOf(OWNER),
        await sealOf(READS_B),
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(invited), "inviteId")) +
          "/accept",
      ),
    );
    // The owner's agent, given read on repository a alone.
    const AGENT = 2 ** 40 + 4810;
    await fromAuth(OWNER, "/replication/deliver", "replication", {
      stream: { kind: "account", id: AGENT },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: AGENT,
          login: "a" + String(AGENT),
          kind: "Bot",
          ownerId: OWNER,
          name: "",
        },
        {
          type: "account/standing",
          seq: 2,
          at: 0,
          accountId: AGENT,
          version: 0,
          state: "live",
          given: null,
          stopped: null,
        },
      ],
    });
    // Its person accepts for it.
    await env.directory
      .prepare(
        "INSERT OR IGNORE INTO agents (id, owner_id, name, name_lc) VALUES (?, ?, 'scout', 'scout')",
      )
      .bind(AGENT, OWNER)
      .run();
    const made = await ok(
      call(tenantOf(OWNER), owner, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: a.id,
        inviteeId: AGENT,
        role: "read",
      }),
    );
    await ok(
      call(
        tenantOf(OWNER),
        owner,
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(made), "inviteId")) +
          "/accept",
      ),
    );
    const agent = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "agent",
        id: AGENT,
        login: "a" + String(AGENT),
        owner: OWNER,
        chain: [OWNER],
        token: null,
        session: null,
        credential: { kind: "signed-in" },
        grantVersion: 0,
      },
    });
    const shown = (rows: readonly Projects.ItemVal[]) =>
      rows.map((i) =>
        i.content.type === "Issue" ? i.content.facts.title : i.content.type,
      );
    const seenBy = async (token: string) => {
      const items = await ok(
        call<Projects.FramedItems>(P, token, "GET", "/items?first=10"),
      );
      const one = await ok(
        call<Projects.FramedItem>(
          P,
          token,
          "GET",
          "/items/" + String(items.page.rows[1]?.itemId),
        ),
      );
      const view = await ok(
        call<Projects.FramedItems>(P, token, "GET", "/views/1/items?first=10"),
      );
      const found = await ok(
        call<Projects.Grid>(P, token, "GET", "/views/1/grid?filter=Bravo"),
      );
      return {
        items: shown(items.page.rows),
        one: shown([one.item]),
        view: shown(view.page.rows),
        found: found.total,
      };
    };
    const hidden = {
      items: ["Alpha task", "Redacted"],
      one: ["Redacted"],
      view: ["Alpha task", "Redacted"],
      found: 0,
    };
    expect(await seenBy(agent)).toEqual(hidden);
    expect(await seenBy(await sealOf(NOREPO))).toEqual({
      ...hidden,
      items: ["Redacted", "Redacted"],
      view: ["Redacted", "Redacted"],
    });
    expect(await seenBy(await sealOf(READS_B))).toEqual({
      items: ["Redacted", "Bravo task"],
      one: ["Bravo task"],
      view: ["Redacted", "Bravo task"],
      found: 1,
    });
    expect(await seenBy(owner)).toEqual({
      items: ["Alpha task", "Bravo task"],
      one: ["Bravo task"],
      view: ["Alpha task", "Bravo task"],
      found: 1,
    });
    // Public, the Project is anyone's to read, and its private repositories' items still aren't,
    // nor the values the Project holds on them.
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const first = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items?first=1"),
    );
    const target = first.page.rows[0];
    await ok(
      call(P, owner, "PATCH", "/items/" + String(target?.itemId), {
        values: [
          {
            fieldId: status?.fieldId,
            value: { optionId: status?.options[0]?.id },
          },
        ],
        expect: target?.updatedAt,
      }),
    );
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const signedOut = await ok(
      call<Projects.FramedItems>(P, undefined, "GET", "/items?first=10"),
    );
    expect(shown(signedOut.page.rows)).toEqual(["Redacted", "Redacted"]);
    expect(signedOut.page.rows.map((r) => r.values)).toEqual([[], []]);
    const grid = await ok(
      call<Projects.Grid>(
        P,
        undefined,
        "GET",
        "/views/1/grid?filter=status:Todo",
      ),
    );
    expect(grid.total).toBe(0);
    const ownerSees = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items?first=1"),
    );
    expect(ownerSees.page.rows[0]?.values.length).toBeGreaterThan(0);
    // Archived, they're hidden the same, and no search finds, or counts, what its reader can't read.
    const all = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items?first=10"),
    );
    await ok(
      call(P, owner, "POST", "/archive", {
        items: all.page.rows.map((r) => r.itemId),
        archived: true,
      }),
    );
    const archived = async (token: string | undefined, query: string) => {
      const { page } = await ok(
        call<Projects.FramedArchive>(P, token, "GET", "/archive" + query),
      );
      return [page.total, shown(page.rows)];
    };
    const readsB = await sealOf(READS_B);
    expect(await archived(undefined, "")).toEqual([
      2,
      ["Redacted", "Redacted"],
    ]);
    expect(await archived(undefined, "?query=alpha")).toEqual([0, []]);
    expect(await archived(readsB, "")).toEqual([2, ["Bravo task", "Redacted"]]);
    expect(await archived(readsB, "?query=alpha")).toEqual([0, []]);
    expect(await archived(readsB, "?query=TASK")).toEqual([1, ["Bravo task"]]);
    expect(await archived(owner, "?query=task%20alp")).toEqual([
      1,
      ["Alpha task"],
    ]);
    // One who only reads the Project archives nothing and brings nothing back.
    expect(
      (
        await call(P, readsB, "POST", "/archive", {
          items: all.page.rows.map((r) => r.itemId),
          archived: false,
        })
      ).status,
    ).toBe(403);
  });
});

describe("a private Project", () => {
  it("is a 404 to whoever can't read it, whatever they ask", async () => {
    const owner = await sealOf(OWNER);
    const stranger = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Quiet");
    const P = projectOf(p.id);
    await ok(call(P, owner, "POST", "/drafts", { title: "One" }));
    const answer = (at: typeof P, token: string | undefined, path: string) =>
      call<{ message: string }>(at, token, "GET", path);
    const none = projectOf(p.id + 1_000_000);
    const asked = async (path: string, why: string) => {
      const read = await answer(P, owner, path);
      expect([path, read.status]).toEqual([path, 422]);
      expect(read.body.message).toContain(why);
      for (const token of [stranger, undefined]) {
        const missing = await answer(none, token, path);
        expect(missing.status).toBe(404);
        expect([path, await answer(P, token, path)]).toEqual([path, missing]);
      }
    };
    const cell = "group=all&column=all&after=nope";
    for (const path of [
      "/items?after=nope",
      "/views/1/items?after=nope",
      "/archive?after=nope",
      "/archive?query=one&after=nope",
      "/views/1/grid?" + cell,
    ])
      await asked(path, "isn't a cursor");
    // Past the most items its copy holds, as its row counts them.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE project SET items_open = ?",
        Projects.MAX_COPIED_ITEMS + 1,
      );
    });
    for (const path of [
      "/items?query=one",
      "/views/1/grid?filter=one",
      "/views/1/grid?layout=board",
      "/views/1/export",
      "/views/1/roadmap",
      "/insights",
      "/insights/burnup",
    ])
      await asked(path, "open items");
    const title = (
      await ok(call<Projects.Framed>(P, owner, "GET", "/fields"))
    ).fields.find((x) => x.name === "Title");
    await ok(
      call(P, owner, "PATCH", "/views/1", {
        sortBy: [{ fieldId: title?.fieldId, direction: "asc" }],
      }),
    );
    await asked("/views/1/items", "open items");
  });

  it("is a 404 to whoever can't read it, however the request is made", async () => {
    const owner = await sealOf(OWNER);
    const stranger = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Quiet");
    const P = projectOf(p.id);
    const none = projectOf(p.id + 1_000_000);
    const query =
      "?" +
      "first after archived items repoId numbers query sortBy perCell group column layout sliceBy fieldSums slice groupBy groups from to markers chart xField filter range texts drafts"
        .split(" ")
        .map((k) => k + "=%00")
        .join("&");
    // Every route a person calls, its ids real, its query and body nothing it takes.
    const open = PROJECTS_ROUTES.filter(
      (r) => r.accepts.includes(principal) && r.path !== "/",
    );
    expect(open.length).toBeGreaterThan(50);
    const refused: string[] = [];
    for (const r of open) {
      const path = r.path.replace(/:\w+\(\\d\+\)/g, "1") + query;
      const body = r.method === "GET" ? undefined : { nothing: ["like it"] };
      const ask = (at: typeof P, token: string | undefined) =>
        call(at, token, r.method, path, body);
      const key = r.method + " " + r.path;
      for (const token of r.accepts.includes(anonymous)
        ? [stranger, undefined]
        : [stranger])
        expect([key, await ask(P, token)]).toEqual([
          key,
          await ask(none, token),
        ]);
      const { status } = await ask(P, owner);
      if (status === 400 || status === 422) refused.push(key);
    }
    // Its owner hears what was wrong with those that parse anything.
    expect(refused.length).toBeGreaterThan(30);
    // So too its own path, and a delete.
    for (const [method, body] of [
      ["PATCH", { title: 5 }],
      ["DELETE", undefined],
    ] as const)
      expect(await call(P, stranger, method, "/", body)).toEqual(
        await call(none, stranger, method, "/", body),
      );
    expect((await call(P, owner, "PATCH", "/", { title: 5 })).status).toBe(400);
  });
});

describe("its fields and items", () => {
  it("a draft's assignees: set when it's made, replaced whole, taken off; at most 10, people and agents (githost#616)", async () => {
    const p = await makeProject(OWNER, "p6161", OWNER, "Crew");
    const owner = await sealOf(OWNER);
    const P = projectOf(p.id);
    const mara = { id: OWNER, login: "p6161", type: "User" } as const;
    const bot = { id: 9_616_001, login: "p6161/scout", type: "Bot" } as const;
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Paint the north pier",
        assignees: [mara, bot, mara],
      }),
    );
    const who = (i: Projects.ItemVal) =>
      i.content.type === "DraftIssue"
        ? i.content.draft.assignees.map((a) => a.id)
        : undefined;
    // Once each, in the order given; each named as they're called now when read.
    expect(who(item)).toEqual([OWNER, bot.id]);
    const at = "/items/" + String(item.itemId);
    const patch = (draft: unknown) =>
      call<Projects.ChangedItem>(P, owner, "PATCH", at, { values: [], draft });
    // A title alone leaves them; a set replaces them; [] takes everyone off.
    expect(who((await ok(patch({ title: "Paint the pier" }))).item)).toEqual([
      OWNER,
      bot.id,
    ]);
    expect(who((await ok(patch({ assignees: [bot] }))).item)).toEqual([bot.id]);
    expect(who((await ok(patch({ assignees: [] }))).item)).toEqual([]);
    const org = { id: 9_616_002, login: "harbor-org", type: "Organization" };
    expect((await patch({ assignees: [org] })).status).toBe(422);
    const eleven = Array.from({ length: 11 }, (_, k) => ({
      id: 9_616_100 + k,
      login: "crew" + String(k),
      type: "User",
    }));
    // More than the contract allows is the caller's mistake: the fronts cap at 10 first.
    expect((await patch({ assignees: eleven })).status).toBe(400);
    // Whom a writer is offered: a person's Project's owner, first.
    const offered = await ok(
      call<Projects.AssignableAnswer>(P, owner, "GET", "/assignable"),
    );
    expect(offered).toMatchObject({ ownerId: OWNER, ownerType: "User" });
    expect(offered.ids[0]).toBe(OWNER);
  });

  it("filters its items by a query, as a view's filter does, a page at a time (githost#616)", async () => {
    const p = await makeProject(OWNER, "p6162", OWNER, "Filtered");
    const owner = await sealOf(OWNER);
    const P = projectOf(p.id);
    const mara = { id: OWNER, login: "p6162", type: "User" } as const;
    for (const [title, assignees] of [
      ["Buoy one", [mara]],
      ["Buoy two", []],
      ["Buoy three", [mara]],
      ["Ferry slip", [mara]],
    ] as const)
      await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
          title,
          assignees,
        }),
      );
    const titles = (page: Projects.FramedItems) =>
      page.page.rows.map((i) =>
        i.content.type === "DraftIssue" ? i.content.draft.title : "",
      );
    const q = (query: string, extra = "") =>
      ok(
        call<Projects.FramedItems>(
          P,
          owner,
          "GET",
          "/items?first=1&query=" + encodeURIComponent(query) + extra,
        ),
      );
    const one = await q("buoy has:assignee");
    expect(titles(one)).toEqual(["Buoy one"]);
    expect(one.page.total).toBe(2);
    const two = await q(
      "buoy has:assignee",
      "&after=" + encodeURIComponent(one.page.after ?? ""),
    );
    expect(titles(two)).toEqual(["Buoy three"]);
    expect(two.page.after).toBeNull();
    expect((await q("no:assignee")).page.total).toBe(1);
    // Archived items aren't in what a query reads.
    expect(
      (
        await call(
          P,
          owner,
          "GET",
          "/items?archived=yes&query=" + encodeURIComponent("buoy"),
        )
      ).status,
    ).toBe(422);
  });

  it("assigns an item's issue in its repository, in the same write as a move, or changes nothing", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Lanes");
    const repo = await makeRepo(OWNER);
    const owner = await sealOf(OWNER);
    const P = projectOf(p.id);
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Relight the beacon",
        body: "",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const done = status?.options.find((o) => o.name === "Done")?.id;
    const at = "/items/" + String(item.itemId);
    const assignees = (i: Projects.ItemVal | undefined) =>
      i?.content.type === "Issue"
        ? i.content.facts.assignees.map((a) => a.id)
        : undefined;
    const put = await ok(
      call<Projects.ChangedItem>(P, owner, "PATCH", at, {
        values: [{ fieldId: status?.fieldId, value: { optionId: done } }],
        assignees: { add: [OWNER], remove: [] },
        expect: item.updatedAt,
      }),
    );
    // Its answer shows it, with who it was assigned to before; so does the issue.
    expect(assignees(put.item)).toEqual([OWNER]);
    expect(put.before.assignees).toEqual([]);
    const issue = async () =>
      ok(
        call<{ assignees: number[] }>(
          repoOf(repo.id),
          owner,
          "GET",
          "/issues/" + String(number),
        ),
      );
    expect((await issue()).assignees).toEqual([OWNER]);
    // The repository tells the Project what it already has: the item isn't changed again, so a page
    // drawn from the write's answer can move it once more.
    await runDurableObjectAlarm(repoOf(repo.id));
    const told = await ok(call<Projects.FramedItem>(P, owner, "GET", at));
    expect(told.item.updatedAt).toBe(put.item.updatedAt);

    // Someone its repository won't assign: refused, and the Project's own values stay as they were.
    const todo = status?.options.find((o) => o.name === "Todo")?.id;
    const refused = await call(P, owner, "PATCH", at, {
      values: [{ fieldId: status?.fieldId, value: { optionId: todo } }],
      assignees: { add: [2 ** 39], remove: [OWNER] },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    const still = await ok(call<Projects.FramedItem>(P, owner, "GET", at));
    expect(assignees(still.item)).toEqual([OWNER]);
    expect(
      still.item.values.find((v) => v.fieldId === status?.fieldId),
    ).toMatchObject({ optionId: done });

    const off = await ok(
      call<Projects.ChangedItem>(P, owner, "PATCH", at, {
        values: [],
        assignees: { add: [], remove: [OWNER] },
      }),
    );
    expect(assignees(off.item)).toEqual([]);
    expect(off.before.assignees?.map((a) => a.id)).toEqual([OWNER]);
    expect((await issue()).assignees).toEqual([]);

    // A draft has no issue to assign.
    const { item: draft } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Later",
        body: "",
      }),
    );
    expect(
      (
        await call(P, owner, "PATCH", "/items/" + String(draft.itemId), {
          values: [],
          assignees: { add: [OWNER], remove: [] },
        })
      ).status,
    ).toBe(422);
  });

  it("adds an issue with its facts, sets values, orders and archives items", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Work");
    const repo = await makeRepo(OWNER);
    const owner = await sealOf(OWNER);
    const opened = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Fix the hooks",
        body: "They drop deliveries",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: opened.number,
      }),
    );
    expect(item.content.type).toBe("Issue");
    if (item.content.type === "Issue") {
      expect(item.content.facts.title).toBe("Fix the hooks");
      expect(item.content.facts).not.toHaveProperty("body");
    }
    // Added again, it's the same item.
    const { item: again } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: opened.number,
      }),
    );
    expect(again.itemId).toBe(item.itemId);
    // Someone who can't read the repository can't add from it, even to a Project they write.
    const pub = await makeProject(STRANGER, "p4803", STRANGER, "Theirs");
    expect(
      (
        await call(
          projectOf(pub.id),
          await sealOf(STRANGER),
          "POST",
          "/items",
          {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number: opened.number,
          },
        )
      ).status,
    ).toBe(404);

    const { fields } = await ok(
      call<Projects.Framed>(projectOf(p.id), owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const done = status?.options.find((o) => o.name === "Done");
    const { field: due } = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Due",
        dataType: "DATE",
      }),
    );
    const { field: sprint } = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Sprint",
        dataType: "ITERATION",
        iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
      }),
    );
    expect(sprint.iteration?.iterations.map((i) => i.startDate)).toEqual([
      "2026-12-14",
      "2026-12-28",
      "2027-01-11",
    ]);
    const { item: set } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/items/" + String(item.itemId),
        {
          values: [
            { fieldId: status?.fieldId, value: { optionId: done?.id } },
            { fieldId: due.fieldId, value: { raw: "2027-01-05" } },
            {
              fieldId: sprint.fieldId,
              value: { iterationId: sprint.iteration?.iterations[0]?.id },
            },
          ],
        },
      ),
    );
    expect(set.values.map((v) => v.kind).sort()).toEqual([
      "date",
      "iteration",
      "option",
    ]);
    expect(
      (
        await call(
          projectOf(p.id),
          owner,
          "PATCH",
          "/items/" + String(item.itemId),
          {
            values: [{ fieldId: due.fieldId, value: { raw: "not a date" } }],
          },
        )
      ).status,
    ).toBe(422);

    const { item: second } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Second",
      }),
    );
    await ok(
      call(
        projectOf(p.id),
        owner,
        "PUT",
        "/items/" + String(second.itemId) + "/position",
        {
          after: null,
        },
      ),
    );
    const { page } = await ok(
      call<Projects.FramedItems>(
        projectOf(p.id),
        owner,
        "GET",
        "/items?first=1",
      ),
    );
    expect(page.rows.map((r) => r.itemId)).toEqual([second.itemId]);
    expect(page.total).toBe(2);
    const { page: next } = await ok(
      call<Projects.FramedItems>(
        projectOf(p.id),
        owner,
        "GET",
        "/items?first=1&after=" + String(page.after),
      ),
    );
    expect(next.rows.map((r) => r.itemId)).toEqual([item.itemId]);
    expect(next.after).toBeNull();

    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(item.itemId), {
        archived: true,
      }),
    );
    const { page: open } = await ok(
      call<Projects.FramedItems>(projectOf(p.id), owner, "GET", "/items"),
    );
    expect(open.rows.map((r) => r.itemId)).toEqual([second.itemId]);

    // Options replaced: a value naming one gone is cleared.
    await ok(
      call(
        projectOf(p.id),
        owner,
        "PATCH",
        "/fields/" + String(status?.fieldId),
        {
          options: [
            { name: "Todo", color: "GREEN", id: status?.options[0]?.id },
          ],
        },
      ),
    );
    const { item: after } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    expect(after.values.some((v) => v.kind === "option")).toBe(false);
  });

  it("says what a field's values are used by, changes one only as it was read, and keeps Status's workflows through a rename", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Fields");
    const P = projectOf(p.id);
    const { field: size } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: ["S", "M", "L"].map((name) => ({ name, color: "GRAY" })),
      }),
    );
    const at = "/fields/" + String(size.fieldId);
    const [s, m] = size.options;
    for (const [i, o] of [s, s, m].entries()) {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
          title: "Draft " + String(i),
        }),
      );
      await ok(
        call(P, owner, "PATCH", "/items/" + String(item.itemId), {
          values: [{ fieldId: size.fieldId, value: { optionId: o?.id } }],
          // An archived item's value goes with the field too, so it's counted.
          ...(i === 0 ? { archived: true } : {}),
        }),
      );
    }
    const use = await ok(
      call<Projects.FramedFieldUse>(P, owner, "GET", at + "/use"),
    );
    expect([use.used, use.usedBy]).toEqual([
      3,
      { [String(s?.id)]: 2, [String(m?.id)]: 1 },
    ]);
    const stranger = await sealOf(STRANGER);
    expect((await call(P, stranger, "GET", at + "/use")).status).toBe(404);

    const stale = await call(P, owner, "PATCH", at, {
      name: "Effort",
      expectUpdatedAt: use.field.updatedAt - 1,
    });
    expect(stale.status).toBe(409);
    const { field: named } = await ok(
      call<Projects.FramedField>(P, owner, "PATCH", at, {
        name: "Effort",
        expectUpdatedAt: use.field.updatedAt,
      }),
    );
    expect(named.name).toBe("Effort");

    // Status: never renamed, and "Done" under another name is still what closing sets.
    const status = use.fields.find((f) => f.name === "Status");
    const statusAt = "/fields/" + String(status?.fieldId);
    expect(
      (await call(P, owner, "PATCH", statusAt, { name: "Stage" })).status,
    ).toBe(422);
    const done = status?.options.find((o) => o.name === "Done");
    await ok(
      call(P, owner, "PATCH", statusAt, {
        options: status?.options.map((o) =>
          o === done ? { ...o, name: "Shipped" } : o,
        ),
      }),
    );
    const { workflows } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    expect(workflows.find((w) => w.kind === "item_closed")?.optionId).toBe(
      done?.id,
    );
  });

  /** A day `days` from today (UTC), as an iteration's startDate. */
  const dayFrom = (days: number): string =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  /**
   * A weekly iteration field of `completed` iterations ended by today, the active one (today's) and
   * `upcoming` after it, and its id.
   */
  async function weekly(
    P: ReturnType<typeof projectOf>,
    owner: string,
    completed: number,
    upcoming: number,
  ): Promise<Projects.FieldVal> {
    const iterations = Array.from(
      { length: completed + 1 + upcoming },
      (_, i) => ({
        title: "Week " + String(i + 1),
        startDate: dayFrom(7 * (i - completed)),
        duration: 7,
      }),
    );
    const { field } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Week",
        dataType: "ITERATION",
        iteration: {
          startDate: iterations[0]?.startDate,
          duration: 7,
          iterations,
        },
      }),
    );
    return field;
  }

  const storedIterations = (P: ReturnType<typeof projectOf>, fieldId: number) =>
    runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ title: string }>(
          "SELECT title FROM field_iterations WHERE field_id = ?",
          fieldId,
        )
        .toArray()
        .map((r) => r.title)
        .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5))),
    );

  it("keeps an iteration field's window: the active one, 50 upcoming and the last 3 completed", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Windowed");
    const P = projectOf(p.id);
    const week = await weekly(P, owner, 10, 60);
    const titles = week.iteration?.iterations.map((i) => i.title) ?? [];
    // Weeks 1-10 completed, 11 today's, 12-71 upcoming.
    expect(titles).toEqual([
      "Week 8",
      "Week 9",
      "Week 10",
      "Week 11",
      ...Array.from({ length: 50 }, (_, i) => "Week " + String(12 + i)),
    ]);
    // Read again after a wake, the same window; every iteration is still stored.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    const { field } = await ok(
      call<Projects.FramedField>(
        P,
        owner,
        "GET",
        "/fields/" + String(week.fieldId),
      ),
    );
    expect(field.iteration?.iterations.map((i) => i.title)).toEqual(titles);
    expect(await storedIterations(P, week.fieldId)).toHaveLength(71);
  });

  it("keeps a long active iteration however many have started since, and @current finds it", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Long sprint");
    const P = projectOf(p.id);
    // An iteration runs 98 days at most, as the field's own duration does.
    const tooLong = await call(P, owner, "POST", "/fields", {
      name: "Quarter",
      dataType: "ITERATION",
      iteration: {
        startDate: dayFrom(-60),
        duration: 7,
        iterations: [{ title: "Q", startDate: dayFrom(-60), duration: 99 }],
      },
    });
    expect(tooLong.status).toBe(422);
    expect(JSON.stringify(tooLong.body)).toContain("1 to 98 days");
    // One save gives MAX_ITERATIONS_SAVED at most, so what it writes is bounded.
    const tooMany = await call(P, owner, "POST", "/fields", {
      name: "Weeks",
      dataType: "ITERATION",
      iteration: {
        startDate: dayFrom(0),
        duration: 7,
        iterations: Array.from(
          { length: Projects.MAX_ITERATIONS_SAVED + 1 },
          (_, i) => ({
            title: "W" + String(i),
            startDate: dayFrom(7 * i),
            duration: 7,
          }),
        ),
      },
    });
    expect(tooMany.status).toBe(422);
    expect(JSON.stringify(tooMany.body)).toContain("100 iterations at most");
    // A 90-day iteration started 60 days ago, and 10 shorter ones started since (the last active).
    const iterations = [
      { title: "Long", startDate: dayFrom(-60), duration: 90 },
      ...Array.from({ length: 10 }, (_, i) => ({
        title: "Short " + String(i + 1),
        startDate: dayFrom(-59 + 6 * i),
        duration: 6,
      })),
    ];
    const { field } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Sprint",
        dataType: "ITERATION",
        iteration: { startDate: dayFrom(-60), duration: 7, iterations },
      }),
    );
    const titles = field.iteration?.iterations.map((i) => i.title) ?? [];
    expect(titles).toContain("Long");
    expect(titles).toContain("Short 10");
    // As read after a wake.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    const { field: read } = await ok(
      call<Projects.FramedField>(
        P,
        owner,
        "GET",
        "/fields/" + String(field.fieldId),
      ),
    );
    const long = read.iteration?.iterations.find((i) => i.title === "Long");
    expect(long).toBeDefined();
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "Big" }),
    );
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [
          { fieldId: field.fieldId, value: { iterationId: long?.id ?? "" } },
        ],
      }),
    );
    await ok(call(P, owner, "POST", "/drafts", { title: "Other" }));
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    const found = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/grid?filter=" + encodeURIComponent("sprint:@current"),
      ),
    );
    expect(found.total).toBe(1);
    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Now",
        layout: "table",
        filter: "sprint:@current",
      }),
    );
    const { page } = await ok(
      call<Projects.FramedViewItems>(
        P,
        owner,
        "GET",
        "/views/" + String(view.number) + "/items",
      ),
    );
    expect(page.rows.map((r) => r.itemId)).toEqual([item.itemId]);
  });

  it("reads a filtered view's page from the items it looks at, however many the Project holds (githost#715)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Scanned");
    const P = projectOf(p.id);
    const open = 300;
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const creator = { id: OWNER, login: "p4801", type: "User" } as const;
      ProjectsSql.takeItemIds(sql, open).forEach((id, i) =>
        ProjectsSql.insertItem(
          sql,
          id,
          {
            type: "DraftIssue",
            draft: {
              title: (i % 2 === 0 ? "Even " : "Odd ") + String(i),
              body: "",
              assignees: [],
            },
          },
          creator,
          i,
        ),
      );
    });
    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Evens",
        layout: "table",
        filter: "even",
      }),
    );
    const titleOf = (i: Projects.ItemVal): string =>
      i.content.type === "DraftIssue" ? i.content.draft.title : "";
    const at = "/views/" + String(view.number) + "/items?first=10";
    let first: Projects.FramedViewItems | undefined;
    // The first filtered read since the Project woke: what it reads is its page, not every open item.
    const used = await rowsOf(P, async () => {
      first = await ok(call<Projects.FramedViewItems>(P, owner, "GET", at));
    });
    expect(used.read).toBeLessThan(open);
    expect(first?.counted).toBe(false);
    expect(first?.page.rows.length).toBe(5);
    // Paged to the end, it shows every match once, in the Project's order.
    const titles: string[] = [];
    let after = first?.page.after ?? null;
    for (const r of first?.page.rows ?? []) titles.push(titleOf(r));
    while (after !== null) {
      const next = await ok(
        call<Projects.FramedViewItems>(
          P,
          owner,
          "GET",
          at + "&after=" + encodeURIComponent(after),
        ),
      );
      for (const r of next.page.rows) titles.push(titleOf(r));
      after = next.page.after;
    }
    expect(titles).toEqual(
      Array.from({ length: open / 2 }, (_, i) => "Even " + String(2 * i)),
    );
  });

  it("finds an older iteration a saved filter names by title", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Old sprint");
    const P = projectOf(p.id);
    const week = await weekly(P, owner, 10, 4);
    expect(
      week.iteration?.iterations.some(
        (i) => i.title === "Week 2" || i.title === "Week 3",
      ),
    ).toBe(false);
    const [stored] = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ iteration_id: string }>(
            "SELECT iteration_id FROM field_iterations WHERE field_id = ? AND title = 'Week 2'",
            week.fieldId,
          )
          .toArray(),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "Old" }),
    );
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [
          {
            fieldId: week.fieldId,
            value: { iterationId: stored?.iteration_id ?? "" },
          },
        ],
      }),
    );
    await ok(call(P, owner, "POST", "/drafts", { title: "New" }));
    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Week 2",
        layout: "table",
        filter: 'week:"week 2"',
      }),
    );
    const { page } = await ok(
      call<Projects.FramedViewItems>(
        P,
        owner,
        "GET",
        "/views/" + String(view.number) + "/items",
      ),
    );
    expect(page.rows.map((r) => r.itemId)).toEqual([item.itemId]);
    const grid = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/grid?filter=" + encodeURIComponent('week:"Week 2"'),
      ),
    );
    expect(grid.total).toBe(1);
    // A title no item names: read for the filter, and the answer's fields resolve it.
    const { view: none } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Week 3",
        layout: "table",
        filter: 'week:"Week 3"',
      }),
    );
    const empty = await ok(
      call<Projects.FramedViewItems>(
        P,
        owner,
        "GET",
        "/views/" + String(none.number) + "/items",
      ),
    );
    expect(empty.page.rows).toEqual([]);
    expect(
      empty.fields
        .find((f) => f.fieldId === week.fieldId)
        ?.iteration?.iterations.some((i) => i.title === "Week 3"),
    ).toBe(true);
  });

  it("counts an iteration offset past the kept window among every iteration (#501)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Offset sprints");
    const P = projectOf(p.id);
    // Week 11 is active; the window keeps Weeks 8 to 10 of those completed.
    const week = await weekly(P, owner, 10, 4);
    const stored = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ iteration_id: string; title: string }>(
            "SELECT iteration_id, title FROM field_iterations WHERE field_id = ? AND title IN ('Week 3', 'Week 6')",
            week.fieldId,
          )
          .toArray(),
    );
    const idOf = (title: string): string =>
      stored.find((r) => r.title === title)?.iteration_id ?? "";
    const made: Record<string, number> = {};
    for (const title of ["Week 3", "Week 6"]) {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      await ok(
        call(P, owner, "PATCH", "/items/" + String(item.itemId), {
          values: [
            { fieldId: week.fieldId, value: { iterationId: idOf(title) } },
          ],
        }),
      );
      made[title] = item.itemId;
    }
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    const found = async (filter: string): Promise<number[]> => {
      const { view } = await ok(
        call<Projects.FramedView>(P, owner, "POST", "/views", {
          name: filter,
          layout: "table",
          filter,
        }),
      );
      const { page } = await ok(
        call<Projects.FramedViewItems>(
          P,
          owner,
          "GET",
          "/views/" + String(view.number) + "/items",
        ),
      );
      return page.rows.map((r) => r.itemId);
    };
    // Only the items' weeks and the window are in hand: counted among them, -5 would be Week 3.
    expect(await found("week:@current-5")).toEqual([made["Week 6"]]);
    expect(await found("week:@current-8")).toEqual([made["Week 3"]]);
    expect(await found("week:@current-7..@current-5")).toEqual([
      made["Week 6"],
    ]);
    expect(await found("week:<@current-6")).toEqual([made["Week 3"]]);
    expect(await found("week:@current-12")).toEqual([]);
  });

  it("keeps the iterations a patch couldn't see, and items still name theirs", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Kept sprints");
    const P = projectOf(p.id);
    const week = await weekly(P, owner, 10, 4);
    // Items naming old completed weeks: set by id, though the window doesn't hold them.
    const stored = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ iteration_id: string; title: string }>(
            "SELECT iteration_id, title FROM field_iterations WHERE field_id = ?",
            week.fieldId,
          )
          .toArray(),
    );
    const idOf = (title: string): string =>
      stored.find((r) => r.title === title)?.iteration_id ?? "";
    expect(week.iteration?.iterations.some((i) => i.title === "Week 2")).toBe(
      false,
    );
    const items: number[] = [];
    for (const title of ["Week 2", "Week 5"]) {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      const { item: set, fields } = await ok(
        call<Projects.FramedItem>(
          P,
          owner,
          "PATCH",
          "/items/" + String(item.itemId),
          {
            values: [
              { fieldId: week.fieldId, value: { iterationId: idOf(title) } },
            ],
          },
        ),
      );
      expect(set.values).toContainEqual({
        fieldId: week.fieldId,
        kind: "iteration",
        iterationId: idOf(title),
      });
      expect(
        fields
          .find((f) => f.fieldId === week.fieldId)
          ?.iteration?.iterations.some((i) => i.id === idOf(title)),
      ).toBe(true);
      items.push(item.itemId);
    }
    // An id the field never held is still refused.
    expect(
      (
        await call(P, owner, "PATCH", "/items/" + String(items[0]), {
          values: [
            { fieldId: week.fieldId, value: { iterationId: "nothere" } },
          ],
        })
      ).status,
    ).toBe(422);

    // An editor that sees the window (3 completed) saves exactly what it saw.
    const { field: seen } = await ok(
      call<Projects.FramedField>(
        P,
        owner,
        "GET",
        "/fields/" + String(week.fieldId),
      ),
    );
    const shown = seen.iteration?.iterations ?? [];
    expect(shown.map((i) => i.title)).toEqual([
      "Week 8",
      "Week 9",
      "Week 10",
      "Week 11",
      "Week 12",
      "Week 13",
      "Week 14",
      "Week 15",
    ]);
    await ok(
      call(P, owner, "PATCH", "/fields/" + String(week.fieldId), {
        iteration: {
          startDate: shown[0]?.startDate,
          duration: 7,
          iterations: shown,
        },
      }),
    );
    expect(await storedIterations(P, week.fieldId)).toEqual(
      Array.from({ length: 15 }, (_, i) => "Week " + String(i + 1)),
    );
    // Each item still names its old week, and the answer's fields resolve it.
    for (const [i, title] of [
      [0, "Week 2"],
      [1, "Week 5"],
    ] as const) {
      const { item, fields } = await ok(
        call<Projects.FramedItem>(
          P,
          owner,
          "GET",
          "/items/" + String(items[i]),
        ),
      );
      expect(item.values).toContainEqual({
        fieldId: week.fieldId,
        kind: "iteration",
        iterationId: idOf(title),
      });
      expect(
        fields
          .find((f) => f.fieldId === week.fieldId)
          ?.iteration?.iterations.find((x) => x.id === idOf(title))?.title,
      ).toBe(title);
    }
    const { page, fields } = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items"),
    );
    expect(page.rows).toHaveLength(2);
    expect(
      fields
        .find((f) => f.fieldId === week.fieldId)
        ?.iteration?.iterations.map((x) => x.title),
    ).toEqual([
      "Week 2",
      "Week 5",
      "Week 8",
      "Week 9",
      "Week 10",
      "Week 11",
      "Week 12",
      "Week 13",
      "Week 14",
      "Week 15",
    ]);

    // A patch dropping a week it saw drops that one, and only that one.
    await ok(
      call(P, owner, "PATCH", "/fields/" + String(week.fieldId), {
        iteration: {
          startDate: shown[0]?.startDate,
          duration: 7,
          iterations: shown.filter((x) => x.title !== "Week 15"),
        },
      }),
    );
    expect(await storedIterations(P, week.fieldId)).toEqual(
      Array.from({ length: 14 }, (_, i) => "Week " + String(i + 1)),
    );
  });

  it("sets values by the names people see, and answers a view's page with the view and its tabs", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "By name");
    const P = projectOf(p.id);
    for (const field of [
      { name: "Points", dataType: "NUMBER" },
      { name: "Due", dataType: "DATE" },
      {
        name: "Sprint",
        dataType: "ITERATION",
        iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
      },
    ])
      await ok(call(P, owner, "POST", "/fields", field));
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const sprint = fields.find((f) => f.name === "Sprint")?.iteration
      ?.iterations[0];
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "One" }),
    );
    const set = (named: unknown) =>
      call<Projects.FramedItem>(
        P,
        owner,
        "PATCH",
        "/items/" + String(item.itemId),
        { named },
      );
    const { item: after } = await ok(
      set([
        { field: "status", value: "done" },
        { field: "Points", value: 3 },
        { field: "Due", value: "2027-01-05" },
        { field: "Sprint", value: sprint?.title },
      ]),
    );
    expect(after.values.map((v) => v.kind).sort()).toEqual([
      "date",
      "iteration",
      "number",
      "option",
    ]);
    // One wrong name refuses the whole write, and says what there is.
    const wrong = await set([
      { field: "Points", value: 8 },
      { field: "Status", value: "Shipped" },
    ]);
    expect(wrong.status).toBe(422);
    expect(JSON.stringify(wrong.body)).toContain("Todo, In Progress, Done");
    const nowhere = await set([{ field: "Size", value: 1 }]);
    expect(nowhere.status).toBe(422);
    expect(JSON.stringify(nowhere.body)).toContain("Points");
    const { item: same } = await ok(
      call<Projects.FramedItem>(
        P,
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    expect(same.values).toEqual(after.values);
    const { item: cleared } = await ok(set([{ field: "Points", value: null }]));
    expect(cleared.values.map((v) => v.kind)).not.toContain("number");

    // View 0 is the first tab, whichever view was moved there.
    const { view: made } = await ok(
      call<{ view: Projects.ViewVal }>(P, owner, "POST", "/views", {
        name: "Board",
        layout: "board",
      }),
    );
    await ok(
      call(P, owner, "PATCH", "/views/" + String(made.number), { after: null }),
    );
    const first = await ok(
      call<Projects.FramedViewItems>(P, owner, "GET", "/views/0/items"),
    );
    expect(first.view.name).toBe("Board");
    expect(first.views.map((v) => v.name)).toEqual(["Board", "View 1"]);
    expect(first.page.rows.map((r) => r.itemId)).toEqual([item.itemId]);
    expect((await call(P, owner, "GET", "/views/99/items")).status).toBe(404);
  });

  it("changes one column of a board and one option of its field, and leaves the others", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Columns");
    const P = projectOf(p.id);
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const [todo, doing, done] = status?.options ?? [];
    if (
      status === undefined ||
      todo === undefined ||
      doing === undefined ||
      done === undefined
    )
      throw new Error("no Status");
    const column = (body: unknown) =>
      call<Projects.FramedView>(P, owner, "PATCH", "/views/1/column", body);
    await ok(column({ key: doing.id, limit: 3 }));
    await ok(column({ key: done.id, hidden: true }));
    await ok(column({ key: todo.id, limit: 9 }));
    const { view } = await ok(column({ key: todo.id, limit: null }));
    expect(view.columns).toEqual({
      limits: { [doing.id]: 3 },
      hidden: [done.id],
    });
    expect(
      (await ok(column({ key: done.id, hidden: false }))).view.columns,
    ).toEqual({ limits: { [doing.id]: 3 }, hidden: [] });
    expect((await column({ key: done.id, limit: 0 })).status).toBe(422);
    expect((await column({ key: done.id, limit: "3" })).status).toBe(400);
    expect((await column({ limit: 3 })).status).toBe(400);

    // An item done stays done when Done is renamed; the other options are as they were.
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "One" }),
    );
    const { item: set } = await ok(
      call<Projects.FramedItem>(
        P,
        owner,
        "PATCH",
        "/items/" + String(item.itemId),
        { named: [{ field: "Status", value: "Done" }] },
      ),
    );
    const option = (body: unknown) =>
      call<Projects.FramedField>(
        P,
        owner,
        "PATCH",
        "/fields/" + String(status.fieldId) + "/option",
        body,
      );
    const shipped = {
      id: done.id,
      name: "Shipped",
      color: "PINK",
      description: "Live",
    };
    expect((await ok(option(shipped))).field.options).toEqual([
      todo,
      doing,
      shipped,
    ]);
    expect(
      (
        await ok(
          call<Projects.FramedItem>(
            P,
            owner,
            "GET",
            "/items/" + String(item.itemId),
          ),
        )
      ).item.values,
    ).toEqual(set.values);
    expect((await option({ ...shipped, name: todo.name })).status).toBe(422);
    expect((await option({ ...shipped, id: "gone" })).status).toBe(404);
  });

  /** A Project with `repos` repositories' issues as items, `each` from every one, and its Status. */
  async function pasting(repos: number, each: number) {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Paste");
    const P = projectOf(p.id);
    const items: { itemId: number; repoId: number; number: number }[] = [];
    for (let r = 0; r < repos; r++) {
      const repo = await makeRepo(OWNER);
      for (let i = 0; i < each; i++) {
        const { number } = await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title: "Ship",
          }),
        );
        const { item } = await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        );
        items.push({ itemId: item.itemId, repoId: repo.id, number });
      }
    }
    const { fields, workflows } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    const auto = workflows.find((w) => w.kind === "issue_auto_close");
    await ok(
      call(P, owner, "PATCH", "/workflows/" + String(auto?.number), {
        enabled: true,
      }),
    );
    const status = fields.find((f) => f.name === "Status");
    const option = (name: string) => ({
      raw: status?.options.find((o) => o.name === name)?.id ?? "",
    });
    return {
      owner,
      P,
      items,
      fields,
      status: status?.fieldId ?? 0,
      done: option("Done"),
      todo: option("Todo"),
      paste: (
        fieldId: number,
        sets: readonly object[],
        token: string = owner,
      ) =>
        call<Projects.FramedValuesSet>(P, token, "POST", "/items/values", {
          fieldId,
          sets,
        }),
      held: async (fieldId: number) =>
        (
          await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
        ).page.rows.map((r) => {
          const v = r.values.find((x) => x.fieldId === fieldId);
          return v?.kind === "number"
            ? v.number
            : v?.kind === "option"
              ? v.optionId
              : null;
        }),
      state: async (i: { repoId: number; number: number }) =>
        (
          await ok(
            call<{ state: string }>(
              repoOf(i.repoId),
              owner,
              "GET",
              "/issues/" + String(i.number),
            ),
          )
        ).state,
    };
  }

  /** The calls `act` has the Project's object make to other objects, by class. */
  async function callsOf(
    P: never,
    act: () => Promise<unknown>,
  ): Promise<Record<string, number>> {
    const calls: Record<string, number> = {};
    const swap = (make: (had: object) => object) =>
      runInDurableObject(P, (o: object) => {
        const had = Reflect.get(o, "env") as object;
        Reflect.set(o, "env", make(had));
        return had;
      });
    const had = await swap((was) => {
      const counted = Object.create(was) as object;
      for (const cls of ["RepoDomain", "TenantDomain"]) {
        const ns = Reflect.get(was, cls) as {
          getByName(name: string): {
            fetch(...a: unknown[]): Promise<Response>;
          };
        };
        Object.defineProperty(counted, cls, {
          value: {
            getByName: (name: string) => ({
              fetch: (...a: unknown[]) => {
                calls[cls] = (calls[cls] ?? 0) + 1;
                return ns.getByName(name).fetch(...a);
              },
            }),
          },
        });
      }
      return counted;
    });
    try {
      await act();
    } finally {
      await swap(() => had);
    }
    return calls;
  }

  it("sets one field on many items in one write, each its own, and refuses the lot for a value that doesn't fit", async () => {
    const { owner, P, items, fields, paste, held } = await pasting(1, 3);
    const all = items.map((i) => i.itemId);
    const [a = 0, b = 0] = all;
    const { field: hours } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Hours",
        dataType: "NUMBER",
      }),
    );
    const first = await ok(
      paste(hours.fieldId, [
        ...all.map((itemId, i) => ({
          itemId,
          value: { number: i + 1 },
          was: null,
        })),
        { itemId: 9999, value: { number: 9 }, was: null },
      ]),
    );
    expect(first.items.map((i) => i.itemId)).toEqual(all);
    expect(first.before.map((x) => [x.itemId, x.value])).toEqual(
      all.map((itemId) => [itemId, null]),
    );
    expect([first.changed, first.waiting]).toEqual([[], []]);
    expect(await held(hours.fieldId)).toEqual([1, 2, 3]);

    const refused = async (
      fieldId: number,
      sets: readonly object[],
      token?: string,
    ) => (await paste(fieldId, sets, token)).status;
    expect(
      await refused(hours.fieldId, [
        { itemId: a, value: { number: 7 }, was: { number: 1 } },
        { itemId: b, value: { optionId: "x" }, was: { number: 2 } },
      ]),
    ).toBe(422);
    // A field from the issue itself isn't the Project's to set.
    const title = fields.find((f) => f.dataType === "TITLE")?.fieldId ?? 0;
    expect(
      await refused(title, [{ itemId: a, value: { text: "x" }, was: null }]),
    ).toBe(422);
    const one = [{ itemId: a, value: null, was: { number: 1 } }];
    expect(await refused(hours.fieldId, one, await sealOf(STRANGER))).toBe(404);
    // What it was has to be said, and at most MAX_PASTE are set at once.
    expect(await refused(hours.fieldId, [{ itemId: a, value: null }])).toBe(
      400,
    );
    expect(
      await refused(
        hours.fieldId,
        Array.from({ length: Projects.MAX_PASTE + 1 }, (_, i) => ({
          itemId: i + 1,
          value: null,
          was: null,
        })),
      ),
    ).toBe(400);
    expect(await held(hours.fieldId)).toEqual([1, 2, 3]);
  });

  it("leaves an item that changed since the caller saw it, in a paste and between it and its Undo, and says which", async () => {
    const { owner, P, items, status, done, todo, paste, held, state } =
      await pasting(1, 3);
    const [a, b, c] = items;
    if (a === undefined || b === undefined || c === undefined)
      throw new Error("three items");
    const set = (itemId: number, value: object) =>
      ok(
        call(P, owner, "PATCH", "/items/" + String(itemId), {
          values: [{ fieldId: status, value }],
        }),
      );
    // Someone set the first to Todo after the page was drawn with none.
    await set(a.itemId, todo);
    const pasted = await ok(
      paste(
        status,
        items.map((i) => ({ itemId: i.itemId, value: done, was: null })),
      ),
    );
    expect(pasted.changed).toEqual([a.itemId]);
    expect(pasted.items.map((i) => i.itemId)).toEqual([b.itemId, c.itemId]);
    expect(await held(status)).toEqual([todo.raw, done.raw, done.raw]);
    // Auto-close closed the two it set, and not the one it left.
    expect(pasted.before.map((x) => x.autoClose)).toEqual(["closed", "closed"]);
    expect([await state(a), await state(b), await state(c)]).toEqual([
      "open",
      "closed",
      "closed",
    ]);

    // Between the paste and its Undo, someone moves the second on: Undo leaves it, its issue too.
    await set(b.itemId, todo);
    const undone = await ok(
      paste(
        status,
        pasted.before.map((x) => ({
          itemId: x.itemId,
          value: x.value,
          was: done,
          reopen: x.closedAt,
        })),
      ),
    );
    expect(undone.changed).toEqual([b.itemId]);
    expect(undone.before.map((x) => [x.itemId, x.reopened])).toEqual([
      [c.itemId, "reopened"],
    ]);
    expect(await held(status)).toEqual([todo.raw, todo.raw, null]);
    expect([await state(b), await state(c)]).toEqual(["closed", "open"]);
  });

  it("places several items together in the order given, around one that changed, and puts them back", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Stack");
    const P = projectOf(p.id);
    const ids: number[] = [];
    for (let i = 0; i < Projects.MAX_PASTE + 2; i += 1)
      ids.push(
        (
          await ok(
            call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
              title: "Card " + String(i),
            }),
          )
        ).item.itemId,
      );
    const { fields } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    const status = fields.find((f) => f.name === "Status");
    const option = (name: string) => ({
      raw: status?.options.find((o) => o.name === name)?.id ?? "",
    });
    const [todo, done] = [option("Todo"), option("Done")];
    const order = () =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ item_id: number }>(
            "SELECT item_id FROM items ORDER BY position, item_id",
          )
          .toArray()
          .map((r) => r.item_id),
      );
    const write = (sets: readonly object[]) =>
      ok(
        call<Projects.FramedValuesSet>(P, owner, "POST", "/items/values", {
          fieldId: status?.fieldId,
          sets,
        }),
      );
    /** The Undo the web sends: the last placed first, each with what it held and came after. */
    const undo = (w: Projects.FramedValuesSet, was: object | null) =>
      write(
        w.before
          .map((b) => ({
            itemId: b.itemId,
            value: b.value,
            was,
            after: b.after,
          }))
          .toReversed(),
      );
    const start = await order();
    expect(start).toEqual(ids);
    const [a, b, c, d, e, f] = ids;
    const rest = ids.slice(6);

    // B and E dropped after F: into Done, in the order given, and back where each was.
    const two = await write([
      { itemId: b, value: done, was: null, after: f },
      { itemId: e, value: done, was: null, after: b },
    ]);
    expect(await order()).toEqual([a, c, d, f, b, e, ...rest]);
    expect(two.before.map((x) => x.after)).toEqual([a, d]);
    await undo(two, done);
    expect(await order()).toEqual(start);

    // C holds something else by now: it stays, and D goes where C would have.
    await write([{ itemId: c, value: todo, was: null }]);
    const around = await write([
      { itemId: c, value: done, was: null, after: null },
      { itemId: d, value: done, was: null, after: c },
    ]);
    expect(around.changed).toEqual([c]);
    expect(await order()).toEqual([d, a, b, c, e, f, ...rest]);
    await undo(around, done);
    expect(await order()).toEqual(start);

    // As many as one write takes, into the room between two items: past what halving it holds.
    const many = ids.slice(2);
    let moved: Projects.FramedValuesSet | undefined;
    const used = await rowsOf(P, async () => {
      moved = await write(
        many.map((itemId, i) => ({
          itemId,
          value: done,
          was: itemId === c ? todo : null,
          after: i === 0 ? a : many[i - 1],
        })),
      );
    });
    console.log("placing", many.length, "items:", used);
    expect(await order()).toEqual([a, ...many, b]);
    const own = declared(PROJECTS_ROUTES, "POST", "/items/values");
    expect(used.read).toBeLessThanOrEqual(own.read);
    expect(used.written).toBeLessThanOrEqual(own.written);
    if (moved === undefined) throw new Error("nothing moved");
    const back = await undo(moved, done);
    expect(back.changed).toEqual([]);
    expect(await order()).toEqual(start);
  });

  it("tells a Status in one call a repository, at most MAX_PASTE_REPOS, however many items, and the same paste again does the rest", async () => {
    const repos = Projects.MAX_PASTE_REPOS + 2;
    const { P, items, status, done, paste, held, state } = await pasting(
      repos,
      3,
    );
    const sets = items.map((i) => ({
      itemId: i.itemId,
      value: done,
      was: null,
    }));
    let first: Projects.FramedValuesSet | undefined;
    let calls: Record<string, number> = {};
    const used = await rowsOf(P, async () => {
      calls = await callsOf(P, async () => {
        first = await ok(paste(status, sets));
      });
    });
    expect(calls).toEqual({
      TenantDomain: 1,
      RepoDomain: Projects.MAX_PASTE_REPOS,
    });
    // With the directory (1) and two more owners' Tenants (2), what the route declares.
    const route = PROJECTS_ROUTES.find((r) => r.path === "/items/values");
    expect(route?.subrequests).toBe(1 + 3 + Projects.MAX_PASTE_REPOS);
    const set = Projects.MAX_PASTE_REPOS * 3;
    expect(first?.items).toHaveLength(set);
    expect(first?.before.every((x) => x.autoClose === "closed")).toBe(true);
    expect(first?.waiting).toEqual(items.slice(set).map((i) => i.itemId));
    // Every object's rows together, under what this route and the Repos' declare for as many.
    const told = declared(
      PROJECT_ITEMS_ROUTES,
      "PUT",
      "/project-items/statuses/:projectId(\\d+)",
    );
    const own = declared(PROJECTS_ROUTES, "POST", "/items/values");
    expect(used.written).toBeLessThanOrEqual(
      ((told.written + own.written) * set) / Projects.MAX_PASTE + 40,
    );
    console.log("a paste of", set, "Statuses, closing each:", used);

    // The same paste again: those that hold it aren't told again, so it reaches the two left.
    const again = await callsOf(P, async () => {
      const rest = await ok(paste(status, sets));
      expect([rest.changed, rest.waiting]).toEqual([[], []]);
      expect(rest.items).toHaveLength(items.length);
    });
    expect(again).toEqual({ TenantDomain: 1, RepoDomain: 2 });
    expect(new Set(await held(status))).toEqual(new Set([done.raw]));
    const last = items.at(-1);
    expect(last === undefined ? "" : await state(last)).toBe("closed");
  }, 60_000);

  it("archives several items in one write, lists the latest archived first, and brings them back in place", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Archive");
    const P = projectOf(p.id);
    const ids: number[] = [];
    for (const title of ["One", "Two", "Three", "Four"])
      ids.push(
        (
          await ok(
            call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
          )
        ).item.itemId,
      );
    const [one = 0, two = 0, three = 0, four = 0] = ids;
    const set = async (items: readonly number[], archived: boolean) =>
      (
        await ok(
          call<Projects.FramedArchived>(P, owner, "POST", "/archive", {
            items,
            archived,
          }),
        )
      ).items.map((i) => i.itemId);
    const list = async (query: string) =>
      (
        await ok(
          call<Projects.FramedArchive>(P, owner, "GET", "/archive" + query),
        )
      ).page;
    const live = async () =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.map((r) => r.itemId);

    expect(await set([three], true)).toEqual([three]);
    await new Promise((r) => setTimeout(r, 5));
    // One there already, and one that isn't here, are left out of the answer.
    expect(await set([two, one, three, 9999], true)).toEqual([one, two]);
    expect(await live()).toEqual([four]);

    // Two went together, after Three: the latest first, a page at a time.
    const first = await list("?first=2");
    expect(first.rows.map((r) => r.itemId)).toEqual([two, one]);
    expect(first.total).toBe(3);
    const rest = await list("?first=2&after=" + String(first.after));
    expect(rest.rows.map((r) => r.itemId)).toEqual([three]);
    expect(rest.after).toBeNull();

    // Back where they were, and the directory's count with them.
    expect(await set([three, one], false)).toEqual([one, three]);
    expect(await live()).toEqual([one, three, four]);
    expect((await list("")).rows.map((r) => r.itemId)).toEqual([two]);
    const row = await projectByNumber(reads(env.directory), "p4801", p.number);
    expect(row?.items).toBe(3);
    // The counts kept on the Project's row (migration 0011's triggers) agree with its items, after
    // adds, archives, restores and a delete.
    const counts = () =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ all: number; open: number; n: number; m: number }>(
            'SELECT items_all AS "all", items_open AS open, (SELECT count(*) FROM items) AS n, ' +
              "(SELECT count(*) FROM items WHERE archived_at IS NULL) AS m FROM project",
          )
          .one(),
      );
    expect(await counts()).toEqual({ all: 4, open: 3, n: 4, m: 3 });
    for (const gone of [two, four])
      expect(
        (await call(P, owner, "DELETE", "/items/" + String(gone))).status,
      ).toBe(200);
    expect(await counts()).toEqual({ all: 2, open: 2, n: 2, m: 2 });
    // The archive's page, count and repositories read only the archived rows (items_archived).
    const plans = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      [
        "SELECT item_id FROM items WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, item_id DESC LIMIT 30",
        "SELECT count(*) AS n FROM items WHERE archived_at IS NOT NULL",
        "SELECT repo_id FROM items INDEXED BY items_archived WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL GROUP BY repo_id ORDER BY max(archived_at) DESC LIMIT 100",
      ].map((q) =>
        state.storage.sql
          .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + q)
          .toArray()
          .map((r) => r.detail)
          .join("; "),
      ),
    );
    for (const plan of plans) expect(plan).toContain("items_archived");

    const status = async (body: unknown) =>
      (await call(P, owner, "POST", "/archive", body)).status;
    expect(await status({ items: [], archived: true })).toBe(400);
    expect(await status({ items: [one] })).toBe(400);
    expect(
      await status({
        items: Array.from({ length: 101 }, (_, i) => i + 1),
        archived: true,
      }),
    ).toBe(400);
  });

  it("drops a card in one write, says what it was, and refuses a stale one", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Board");
    const other = await makeProject(OWNER, "p4801", OWNER, "Other");
    const statusOf = async (id: number) =>
      (
        await ok(call<Projects.Framed>(projectOf(id), owner, "GET", "/fields"))
      ).fields.find((f) => f.name === "Status");
    const status = await statusOf(p.id);
    // Each Project's own option ids, as GitHub's.
    expect(status?.options.map((o) => o.id)).not.toEqual(
      (await statusOf(other.id))?.options.map((o) => o.id),
    );
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
            title,
          }),
        )
      ).item;
    const a = await draft("A");
    const b = await draft("B");
    // The directory counts them, for a list that doesn't open each Project.
    expect(
      await projectByNumber(reads(env.directory), "p4801", p.number),
    ).toMatchObject({ items: 2, fields: 11 });
    const done = status?.options.find((o) => o.name === "Done");
    const dropped = await ok(
      call<Projects.ChangedItem>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/items/" + String(b.itemId),
        {
          values: [{ fieldId: status?.fieldId, value: { optionId: done?.id } }],
          position: { after: null },
          expect: b.updatedAt,
        },
      ),
    );
    expect(dropped.before).toEqual({
      values: [{ fieldId: status?.fieldId, value: null }],
      after: a.itemId,
    });
    expect(dropped.item.position < a.position).toBe(true);
    // Read before that drop: told, with the item as it is now.
    const stale = await call<Projects.FramedItem>(
      projectOf(p.id),
      owner,
      "PUT",
      "/items/" + String(b.itemId) + "/position",
      { after: a.itemId, expect: b.updatedAt - 1 },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.item.itemId).toBe(b.itemId);
  });

  it("is deleted by an admin, and the directory forgets it", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Gone");
    await ok(call(projectOf(p.id), await sealOf(OWNER), "DELETE", "/"));
    expect(
      await projectByNumber(reads(env.directory), "p4801", p.number),
    ).toBeUndefined();
    expect(
      (await call(projectOf(p.id), await sealOf(OWNER), "GET", "/")).status,
    ).toBe(404);
  });
});

describe("its items follow their issues", () => {
  const members = (repoId: number) =>
    runInDurableObject(repoOf(repoId), (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{
          number: number;
          project_id: number;
          item_id: number;
          pending: number;
          status_name: string | null;
        }>(
          "SELECT number, project_id, item_id, pending, status_name FROM project_items ORDER BY project_id",
        )
        .toArray(),
    );

  it("takes a change told while the issue is being added, by one add, a batch or a draft converted, and answers 404 when the add fails (githost#753)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Being added");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    const at = { repoId: repo.id, owner: "p4801", repo: repo.name };
    const issues: Issues.Val[] = [];
    for (const title of ["One", "Batch", "Draft", "Fails"]) {
      const { number } = await ok(
        call<{ number: number }>(R, owner, "POST", "/issues", {
          title,
          body: "",
        }),
      );
      issues.push(
        await ok(
          call<Issues.Val>(R, owner, "GET", "/issues/" + String(number)),
        ),
      );
    }
    const [one, batch, drafted, fails] = issues;
    if (
      one === undefined ||
      batch === undefined ||
      drafted === undefined ||
      fails === undefined
    )
      return expect.fail("issues");
    const { item: draft } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Draft",
        body: "",
        assignees: [],
      }),
    );
    const extras: Projects.ContentExtras = {
      parentTitle: null,
      draft: false,
      linkedPulls: [],
      reviewers: [],
    };
    const joined = (issue: Issues.Val): Projects.JoinAnswer => ({
      issue,
      extras,
      readAt: Date.now(),
    });

    /** `add`, stopped as it reads people's names; the issue's new title told then; the add let go on. */
    const between = (
      issue: Issues.Val,
      add: (ctx: ProjectsOps.ProjectContext) => Promise<unknown>,
      failing = false,
    ) =>
      runInDurableObject(P, async (o: ProjectDomain, state) => {
        const reading = Promise.withResolvers<void>();
        const go = Promise.withResolvers<void>();
        const ports: Partial<ProjectsOps.ProjectPorts> = {
          standing: () =>
            Promise.resolve({
              standing: "owner",
              readable: [repo.id],
              unasked: [],
              teams: [],
              cap: null,
              membersOnly: null,
              rolesEndedAt: 0,
            }),
          open: () => Promise.resolve({ number: issue.number }),
          join: () => Promise.resolve(joined(issue)),
          joinMany: (_repoId, b) =>
            Promise.resolve({
              joined: b.items.map((i) => ({
                ...joined(issue),
                itemId: i.itemId,
              })),
              unreadable: [],
            }),
          people: async () => {
            reading.resolve();
            await go.promise;
            if (failing) throw new Error("the directory is away");
            return [{ id: OWNER, login: "p4801", type: "User" }];
          },
          indexCounts: () => Promise.resolve(),
        };
        const ctx = {
          sql: o.sql,
          storage: state.storage,
          ports: ports as ProjectsOps.ProjectPorts,
          caller: { id: OWNER, login: "p4801", type: "User" },
          now: Date.now(),
          zone: undefined,
        } as ProjectsOps.ProjectContext;
        const adding = add(ctx).then(
          () => "added",
          () => "failed",
        );
        await reading.promise;
        const telling = ProjectsOps.contentChanged(ctx, {
          repoId: repo.id,
          repo: repo.name,
          ownerId: OWNER,
          issue: {
            ...issue,
            title: "Renamed",
            updatedAt: issue.updatedAt + 1,
          },
          extras,
          readAt: Date.now(),
          epoch: 0,
        }).then(
          (a) => a.itemId,
          (e: unknown) => Reflect.get(Object(e), "status") as unknown,
        );
        go.resolve();
        const outcome = await adding;
        const told = await telling;
        const itemId = ProjectsSql.itemOfContent(o.sql, repo.id, issue.number);
        const content =
          itemId === undefined
            ? undefined
            : ProjectsSql.selectItem(o.sql, itemId)?.content;
        return {
          outcome,
          told,
          itemId,
          title:
            content === undefined
              ? undefined
              : Projects.contentFacts(content)?.title,
        };
      });

    const ways = [
      await between(one, (ctx) =>
        ProjectsOps.addItem(ctx, { ...at, number: one.number }),
      ),
      await between(batch, (ctx) =>
        ProjectsOps.addItems(ctx, {
          ...at,
          numbers: [batch.number],
          values: [],
          named: [],
        }),
      ),
      await between(drafted, (ctx) =>
        ProjectsOps.convertDraft(ctx, draft.itemId, at),
      ),
    ];
    for (const w of ways) {
      expect(w.itemId).toBeTypeOf("number");
      expect(w).toEqual({
        outcome: "added",
        told: w.itemId,
        itemId: w.itemId,
        title: "Renamed",
      });
    }
    expect(
      await between(
        fails,
        (ctx) => ProjectsOps.addItem(ctx, { ...at, number: fails.number }),
        true,
      ),
    ).toEqual({
      outcome: "failed",
      told: 404,
      itemId: undefined,
      title: undefined,
    });
  });

  it("costs what its routes declare to be told an issue closed, which sets its Status, and nothing written when told the same again", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Told");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    const issue = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "Closes",
        body: "",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: issue.number,
      }),
    );
    const { fieldVals } = await ok(
      call<Projects.ProjectView>(P, owner, "GET", "/"),
    );
    const status = fieldVals.find((f) => f.name === "Status");
    const option = (name: string) =>
      status?.options.find((o) => o.name === name)?.id;
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [
          { fieldId: status?.fieldId, value: { optionId: option("Todo") } },
        ],
      }),
    );
    const told = {
      repoId: repo.id,
      repo: repo.name,
      ownerId: OWNER,
      extras: {
        parentTitle: null,
        draft: false,
        linkedPulls: [],
        reviewers: [],
      },
      readAt: Date.now(),
      epoch: 0,
    };
    const repoSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "project-facts", anonymous: true },
    });
    const tell = (val: object) =>
      ok(
        call<Projects.FactsAnswer>(P, repoSeal, "PUT", "/items/facts", {
          ...told,
          issue: val,
        }),
      );
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(issue.number), {
        state: "closed",
      }),
    );
    const closed = await ok(
      call<object>(R, owner, "GET", "/issues/" + String(issue.number)),
    );
    let answer: Projects.FactsAnswer | undefined;
    // Closed, the item's copy changes and the workflow sets its Status: the most this writes.
    const changing = await rowsOf(P, async () => {
      answer = await tell(closed);
    });
    expect(answer?.status?.optionId).toBe(option("Done"));
    const same = await rowsOf(P, () => tell(closed));
    const fields = await rowsOf(P, () => ok(call(P, owner, "GET", "/fields")));
    // 40 read and 7 written, 26 and none, and 11 read: more for an item with more values.
    const most = declared(PROJECTS_ROUTES, "PUT", "/items/facts");
    expect(changing.read).toBeLessThanOrEqual(most.read);
    expect(changing.written).toBeLessThanOrEqual(most.written);
    expect(changing.written).toBeGreaterThan(0);
    expect(same.written).toBe(0);
    expect(fields.read).toBeLessThanOrEqual(
      declared(PROJECTS_ROUTES, "GET", "/fields").read,
    );
    expect(fields.written).toBe(0);
  });

  it("costs what its route declares to be offered an issue: added with its Status, had already, or not one its filter takes", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Offered");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    await ok(
      call(P, owner, "POST", "/workflows/auto-add", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        filter: "is:issue launch",
        enabled: true,
      }),
    );
    await ok(call(P, owner, "PATCH", "/workflows/1", { enabled: true }));
    const opened = async (title: string): Promise<object> => {
      const { number } = await ok(
        call<{ number: number }>(R, owner, "POST", "/issues", {
          title,
          body: "",
        }),
      );
      return ok(call<object>(R, owner, "GET", "/issues/" + String(number)));
    };
    const [launch, other] = [await opened("Launch"), await opened("Other")];
    const repoSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "project-facts", anonymous: true },
    });
    const offer = (issue: object) =>
      ok(
        call<Projects.OfferAnswer>(P, repoSeal, "PUT", "/items/offer", {
          repoId: repo.id,
          repo: repo.name,
          ownerId: OWNER,
          extras: {
            parentTitle: null,
            draft: false,
            linkedPulls: [],
            reviewers: [],
          },
          readAt: Date.now(),
          epoch: 0,
          issue,
        }),
      );
    let answers: Projects.OfferAnswer[] = [];
    const told = async (issue: object) => {
      answers = [...answers, await offer(issue)];
    };
    const added = await rowsOf(P, () => told(launch));
    const had = await rowsOf(P, () => told(launch));
    const left = await rowsOf(P, () => told(other));
    expect(answers[0]?.status?.name).toBe("Todo");
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]?.itemId).toBeNull();
    const most = declared(PROJECTS_ROUTES, "PUT", "/items/offer");
    for (const used of [added, had, left]) {
      expect(used.read).toBeLessThanOrEqual(most.read);
      expect(used.written).toBeLessThanOrEqual(most.written);
    }
    expect(added.written).toBeGreaterThan(0);
    expect([had.written, left.written]).toEqual([0, 0]);
  });

  it("adds a repository's issues in one batch, each with the column's Status, and says which were here or unread", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Batch");
    const repo = await makeRepo(OWNER);
    const open = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const [one, two, three] = [
      await open("One"),
      await open("Two"),
      await open("Three"),
    ];
    const at = { repoId: repo.id, owner: "p4801", repo: repo.name };
    const { item: first } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        ...at,
        number: one,
      }),
    );
    const view = await ok(
      call<Projects.ProjectView>(projectOf(p.id), owner, "GET", "/"),
    );
    const status = view.fieldVals.find((f) => f.name === "Status");
    const doing = status?.options.find((o) => o.name === "In Progress");
    if (status === undefined || doing === undefined)
      throw new Error("no Status field");
    const batch = await ok(
      call<Projects.FramedItemsAdded>(
        projectOf(p.id),
        owner,
        "POST",
        "/items/batch",
        {
          ...at,
          numbers: [one, two, three, 999, two],
          values: [{ fieldId: status.fieldId, value: { optionId: doing.id } }],
        },
      ),
    );
    expect(
      batch.added.map((i) =>
        i.content.type === "Issue" ? i.content.facts.title : i.content.type,
      ),
    ).toEqual(["Two", "Three"]);
    expect(
      batch.added.every((i) =>
        i.values.some(
          (v) =>
            v.fieldId === status.fieldId &&
            v.kind === "option" &&
            v.optionId === doing.id,
        ),
      ),
    ).toBe(true);
    expect(batch.already).toEqual([one]);
    expect(batch.unreadable).toEqual([999]);
    // Its Repo holds each membership with the Status it has; the one already here kept its own.
    const held = await members(repo.id);
    expect(
      held
        .filter((m) => m.project_id === p.id)
        .map((m) => [m.number, m.status_name])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [one, null],
      [two, "In Progress"],
      [three, "In Progress"],
    ]);
    expect(
      held.find((m) => m.number === one && m.project_id === p.id)?.item_id,
    ).toBe(first.itemId);
    // Someone who can't read the repository adds none of it, and learns nothing of what's there.
    const theirs = await makeProject(STRANGER, "p4803", STRANGER, "Theirs");
    const none = await ok(
      call<Projects.FramedItemsAdded>(
        projectOf(theirs.id),
        await sealOf(STRANGER),
        "POST",
        "/items/batch",
        { ...at, numbers: [one, 999], values: [] },
      ),
    );
    expect([none.added, none.already, none.unreadable]).toEqual([
      [],
      [],
      [one, 999],
    ]);
    // A value that doesn't fit refuses the whole batch, before anything is added.
    const four = await open("Four");
    expect(
      (
        await call(projectOf(p.id), owner, "POST", "/items/batch", {
          ...at,
          numbers: [four],
          values: [{ fieldId: status.fieldId, value: { optionId: "nope" } }],
        })
      ).status,
    ).toBe(422);
    expect((await members(repo.id)).some((m) => m.number === four)).toBe(false);
  });

  it("closes an issue when a person sets its Status to Done and the workflow is on, only as they may close it there", async () => {
    const owner = await sealOf(OWNER);
    const stranger = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-close");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER, "public");
    const R = repoOf(repo.id);
    const issue = async () => {
      const { number } = await ok(
        call<{ number: number }>(R, owner, "POST", "/issues", {
          title: "Ship it",
          body: "",
        }),
      );
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/items", {
          repoId: repo.id,
          owner: "p4801",
          repo: repo.name,
          number,
        }),
      );
      return { number, itemId: item.itemId };
    };
    const { fields, workflows } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    const status = fields.find((f) => f.name === "Status");
    const option = (name: string) =>
      status?.options.find((o) => o.name === name)?.id;
    const set = (token: string, itemId: number, name: string) =>
      ok(
        call<Projects.ChangedItem>(
          P,
          token,
          "PATCH",
          "/items/" + String(itemId),
          {
            values: [
              { fieldId: status?.fieldId, value: { optionId: option(name) } },
            ],
          },
        ),
      );
    const read = (number: number) =>
      ok(
        call<{
          state: string;
          stateReason: string | null;
          closedBy: { accountId: number } | null;
        }>(R, owner, "GET", "/issues/" + String(number)),
      );
    const statusNow = async (itemId: number) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "GET", "/items/" + String(itemId)),
      );
      const v = item.values.find((x) => x.fieldId === status?.fieldId);
      return v?.kind === "option" ? v.optionId : null;
    };

    // Off until an admin turns it on.
    const auto = workflows.find((w) => w.kind === "issue_auto_close");
    expect(auto).toMatchObject({ enabled: false, optionId: option("Done") });
    const a = await issue();
    expect((await set(owner, a.itemId, "Done")).autoClose).toBeNull();
    expect((await read(a.number)).state).toBe("open");

    const turn = (number: number, patch: object) =>
      ok(call(P, owner, "PATCH", "/workflows/" + String(number), patch));
    await turn(auto?.number ?? 0, { enabled: true });
    // Set again to what it was, nothing changed; another Status closes nothing.
    expect((await set(owner, a.itemId, "Done")).autoClose).toBeNull();
    expect((await set(owner, a.itemId, "Todo")).autoClose).toBeNull();
    expect((await read(a.number)).state).toBe("open");
    expect((await set(owner, a.itemId, "Done")).autoClose).toBe("closed");
    expect(await read(a.number)).toMatchObject({
      state: "closed",
      stateReason: "completed",
      closedBy: { accountId: OWNER },
    });

    // Undo: the Status put back and the issue reopened, though its Repo has told of the close
    // meanwhile; and telling of the reopening moves the item nowhere, with "Item reopened" on.
    const reopenedFlow = workflows.find((w) => w.kind === "item_reopened");
    await turn(reopenedFlow?.number ?? 0, {
      enabled: true,
      optionId: option("In Progress"),
    });
    const undo = (done: Projects.ChangedItem, token = owner) =>
      call<Projects.ChangedItem>(
        P,
        token,
        "PATCH",
        "/items/" + String(done.item.itemId),
        {
          values: done.before.values,
          // As the web's Undo sends it, an option by its id (`raw`): what the move set must still
          // hold, whatever else changed.
          holds: [{ fieldId: status?.fieldId, value: { raw: option("Done") } }],
          reopen: Projects.contentFacts(done.item.content)?.closedAt,
        },
      );
    const u = await issue();
    await set(owner, u.itemId, "Todo");
    const did = await set(owner, u.itemId, "Done");
    expect(Projects.contentFacts(did.item.content)).toMatchObject({
      state: "closed",
      stateReason: "completed",
    });
    await runDurableObjectAlarm(R);
    const asClosed = await read(u.number);
    await new Promise((r) => setTimeout(r, 5));
    const undone = await ok(undo(did));
    expect(undone.reopened).toBe("reopened");
    expect((await read(u.number)).state).toBe("open");
    await runDurableObjectAlarm(R);
    expect(await statusNow(u.itemId)).toBe(option("Todo"));
    // The close told only now, late: the item stays as the reopening left it.
    const late = await ok(
      call<Projects.FactsAnswer>(
        P,
        await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "project-facts", anonymous: true },
        }),
        "PUT",
        "/items/facts",
        {
          repoId: repo.id,
          repo: repo.name,
          ownerId: OWNER,
          issue: asClosed,
          extras: {
            parentTitle: null,
            draft: false,
            linkedPulls: [],
            reviewers: [],
          },
          readAt: Date.now(),
          epoch: 0,
        },
      ),
    );
    expect(late.status?.optionId).toBe(option("Todo"));
    const { item: after } = await ok(
      call<Projects.FramedItem>(P, owner, "GET", "/items/" + String(u.itemId)),
    );
    expect(Projects.contentFacts(after.content)?.state).toBe("open");

    // Edited since it closed, as by someone renaming it: Undo still reopens it.
    const again = await set(owner, u.itemId, "Done");
    expect(again.autoClose).toBe("closed");
    await new Promise((r) => setTimeout(r, 5));
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(u.number), {
        title: "Ship it twice",
      }),
    );
    // Its repository tells the Project of the rename before Undo is pressed, as it would.
    await runDurableObjectAlarm(R);
    expect((await ok(undo(again))).reopened).toBe("reopened");
    expect((await read(u.number)).state).toBe("open");
    expect(await statusNow(u.itemId)).toBe(option("Todo"));
    // Closed again since, or said not planned: the card goes back, and the issue stays closed.
    for (const patches of [
      [{ state: "open" }, { state: "closed" }],
      [{ state: "closed", stateReason: "not_planned" }],
    ]) {
      const x = await issue();
      await set(owner, x.itemId, "Todo");
      const closed = await set(owner, x.itemId, "Done");
      expect(closed.autoClose).toBe("closed");
      for (const patch of patches) {
        await new Promise((r) => setTimeout(r, 5));
        await ok(call(R, owner, "PATCH", "/issues/" + String(x.number), patch));
      }
      await runDurableObjectAlarm(R);
      expect((await ok(undo(closed))).reopened).toBe("changed");
      expect((await read(x.number)).state).toBe("closed");
      expect(await statusNow(x.itemId)).toBe(option("Todo"));
    }
    // Moved again meanwhile, Undo is refused, and the later move stands.
    const later = await set(owner, u.itemId, "Done");
    await set(owner, u.itemId, "In Progress");
    expect((await undo(later)).status).toBe(409);
    expect(await statusNow(u.itemId)).toBe(option("In Progress"));

    // Someone who writes the Project, and only reads the repository.
    await ok(
      call(P, owner, "PUT", "/collaborators", {
        collaborators: [
          { id: STRANGER, login: "p4803", type: "User", role: "write" },
        ],
      }),
    );
    const b = await issue();
    expect((await set(stranger, b.itemId, "Done")).autoClose).toBe("refused");
    expect((await read(b.number)).state).toBe("open");
    expect(await statusNow(b.itemId)).toBe(option("Done"));
    // Nor may they reopen one that someone else's Status closed.
    const r = await issue();
    expect(
      (await ok(undo(await set(owner, r.itemId, "Done"), stranger))).reopened,
    ).toBe("refused");
    expect((await read(r.number)).state).toBe("closed");

    // Nor can they read this one: the answer says nothing of it, and it stays open.
    const hidden = await makeRepo(OWNER);
    const secret = await ok(
      call<{ number: number }>(repoOf(hidden.id), owner, "POST", "/issues", {
        title: "Not yours to see",
        body: "",
      }),
    );
    const { item: unseen } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: hidden.id,
        owner: "p4801",
        repo: hidden.name,
        number: secret.number,
      }),
    );
    const answer = await set(stranger, unseen.itemId, "Done");
    expect(answer.autoClose).toBeNull();
    expect(JSON.stringify(answer)).not.toContain("Not yours to see");
    expect(await statusNow(unseen.itemId)).toBe(option("Done"));
    expect(
      await ok(
        call<{ state: string }>(
          repoOf(hidden.id),
          owner,
          "GET",
          "/issues/" + String(secret.number),
        ),
      ),
    ).toMatchObject({ state: "open" });

    // A workflow's own Status closes nothing: here, what adding an item sets.
    const added = workflows.find((w) => w.kind === "item_added");
    await turn(added?.number ?? 0, {
      enabled: true,
      optionId: option("Done"),
    });
    const c = await issue();
    expect(await statusNow(c.itemId)).toBe(option("Done"));
    expect((await read(c.number)).state).toBe("open");

    // Closed at another Status, the issue's close doesn't move it on to Done.
    await turn(auto?.number ?? 0, { optionId: option("In Progress") });
    expect((await set(owner, c.itemId, "In Progress")).autoClose).toBe(
      "closed",
    );
    await runDurableObjectAlarm(R);
    expect(await statusNow(c.itemId)).toBe(option("In Progress"));
  });

  it("shows a label's and a milestone's new name on the cards that carry it, and drops a deleted one (githost/program#459)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Renames");
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    await ok(call(R, owner, "PUT", "/labels/urgnt", { color: "ff0000" }));
    const milestone = await ok(
      call<{ number: number }>(R, owner, "POST", "/milestones", {
        title: "Beta",
      }),
    );
    const opened = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "Ship it",
        body: "",
        labels: ["urgnt"],
        milestone: milestone.number,
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: opened.number,
      }),
    );
    const { fields } = await ok(
      call<Projects.Framed>(projectOf(p.id), owner, "GET", "/fields"),
    );
    const milestoneField = fields.find(
      (f) => f.dataType === "MILESTONE",
    )?.fieldId;
    /** What the card says, once the repository's queue has run. */
    const card = async () => {
      for (let i = 0; i < 10 && (await runDurableObjectAlarm(R)); i++);
      const { item: now } = await ok(
        call<Projects.FramedItem>(
          projectOf(p.id),
          owner,
          "GET",
          "/items/" + String(item.itemId),
        ),
      );
      if (now.content.type !== "Issue") throw new Error("not an issue");
      const { labels, milestone: m } = now.content.facts;
      // And as the web's table draws it, with the Milestone column shown.
      const g = await ok(
        call<Projects.Grid>(
          projectOf(p.id),
          owner,
          "GET",
          "/views/1/grid?fields=" + String(milestoneField),
        ),
      );
      const row = g.groups[0]?.cells[0]?.rows[0];
      expect(row?.milestone?.title ?? null).toBe(m?.title ?? null);
      return { labels: labels.map((l) => l.name), milestone: m?.title ?? null };
    };
    expect(await card()).toEqual({ labels: ["urgnt"], milestone: "Beta" });
    // Each change by itself: telling the card of one tells it the other's too.
    await ok(call(R, owner, "PUT", "/labels/urgnt", { newName: "urgent" }));
    expect(await card()).toEqual({ labels: ["urgent"], milestone: "Beta" });
    await ok(
      call(R, owner, "PATCH", "/milestones/" + String(milestone.number), {
        title: "1.0",
      }),
    );
    expect(await card()).toEqual({ labels: ["urgent"], milestone: "1.0" });
    await ok(call(R, owner, "DELETE", "/labels/urgent"));
    expect(await card()).toEqual({ labels: [], milestone: "1.0" });
    await ok(
      call(R, owner, "DELETE", "/milestones/" + String(milestone.number)),
    );
    expect(await card()).toEqual({ labels: [], milestone: null });
  });

  it("shows a person's login as it is now, and finds their cards by it or by their old one, in views and auto-archive (githost#679)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "People");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    const { number } = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "Theirs",
        body: "",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    const at = "/items/" + String(item.itemId);
    await ok(
      call(P, owner, "PATCH", at, { assignees: { add: [OWNER], remove: [] } }),
    );
    // As auth renames an account (accounts.ts renameAccount): the old login redirects to it.
    const rename = (from: string, to: string) =>
      env.directory.batch([
        env.directory
          .prepare("DELETE FROM owner_redirects WHERE login_lc = ?")
          .bind(to),
        env.directory
          .prepare(
            "INSERT INTO owner_redirects (login_lc, account_id, at) VALUES (?, ?, ?)",
          )
          .bind(from, OWNER, Date.now()),
        env.directory
          .prepare(
            "UPDATE accounts SET login = ?, login_lc = ?, login_v = login_v + 1 WHERE id = ?",
          )
          .bind(to, to, OWNER),
      ]);
    // Renamed with nothing told: the copy here keeps the login the issue last changed under.
    await rename("p4801", "p4801-renamed");
    try {
      const card = await ok(call<Projects.FramedItem>(P, owner, "GET", at));
      const facts = Projects.contentFacts(card.item.content);
      expect({
        author: facts?.author?.login,
        assignees: facts?.assignees.map((a) => a.login),
      }).toEqual({ author: "p4801-renamed", assignees: ["p4801-renamed"] });
      const found = async (filter: string) => {
        const g = await ok(
          call<Projects.Grid>(
            P,
            owner,
            "GET",
            "/views/1/grid?filter=" + encodeURIComponent(filter),
          ),
        );
        return g.groups.reduce((n, x) => n + x.count, 0);
      };
      expect({
        assignee: await found("assignee:p4801-renamed"),
        assigneeWas: await found("assignee:p4801"),
        author: await found("author:p4801-renamed"),
        someoneElse: await found("assignee:p4802"),
      }).toEqual({ assignee: 1, assigneeWas: 1, author: 1, someoneElse: 0 });
      // Auto-archive, with nobody reading, matches them by their new login too.
      await ok(
        call(P, owner, "PUT", "/workflows/auto-archive", {
          enabled: true,
          filter: "assignee:p4801-renamed",
        }),
      );
      await runInDurableObject(P, (_o, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE auto_archive SET next_at = 0");
      });
      await runDurableObjectAlarm(P);
      const archived = await ok(
        call<Projects.FramedItems>(P, owner, "GET", "/items?archived=yes"),
      );
      expect(archived.page.rows.map((r) => r.itemId)).toEqual([item.itemId]);
    } finally {
      await rename("p4801-renamed", "p4801");
    }
  });

  it("shows a repository's address as it is now, renamed or transferred, in its cards, filters and groups (githost#654)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Moves");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    const add = async (title: string) => {
      const { number } = await ok(
        call<{ number: number }>(R, owner, "POST", "/issues", {
          title,
          body: "",
        }),
      );
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/items", {
          repoId: repo.id,
          owner: "p4801",
          repo: repo.name,
          number,
        }),
      );
      return { number, itemId: item.itemId };
    };
    const quiet = await add("Untouched since");
    const busy = await add("Changed since");
    await ok(
      call(P, owner, "POST", "/workflows/auto-add", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        filter: "is:issue launch",
        enabled: true,
      }),
    );
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const byRepository = fields.find((f) => f.name === "Repository")?.fieldId;
    /** The Project's reads of the repository, all of which must say `address`. */
    const says = async (address: string) => {
      const { item } = await ok(
        call<Projects.FramedItem>(
          P,
          owner,
          "GET",
          "/items/" + String(quiet.itemId),
        ),
      );
      const facts = Projects.contentFacts(item.content);
      const g = await ok(
        call<Projects.Grid>(
          P,
          owner,
          "GET",
          "/views/1/grid?groupBy=" +
            String(byRepository) +
            "&filter=" +
            encodeURIComponent("repo:" + address),
        ),
      );
      const { autoAdds } = await ok(
        call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
      );
      return {
        card: `${String(facts?.owner)}/${String(facts?.repo)}`,
        groups: g.groups.map((x) => [x.name, x.count]),
        autoAdds: autoAdds.map((a) => `${a.owner}/${a.repo}`),
      };
    };
    /** The address each item's stored copy has, which a workflow's filter reads with no reader to ask. */
    const stored = () =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ facts: string }>("SELECT facts FROM items ORDER BY item_id")
          .toArray()
          .map((r) => {
            const f = JSON.parse(r.facts) as { owner: string; repo: string };
            return `${f.owner}/${f.repo}`;
          }),
      );
    const all = (address: string) => ({
      card: address,
      groups: [[address, 2]],
      autoAdds: [address],
    });
    const was = "p4801/" + repo.name;
    expect(await says(was)).toEqual(all(was));

    const name = repo.name + "-renamed";
    await ok(call(R, owner, "PATCH", "/", { name }));
    // One issue changes after it, so its copy here has the new name and the other's the old.
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(busy.number), {
        title: "Changed after",
      }),
    );
    for (let i = 0; i < 10 && (await runDurableObjectAlarm(R)); i++);
    expect(await says("p4801/" + name)).toEqual(all("p4801/" + name));
    expect(await stored()).toEqual(["p4801/" + name, "p4801/" + name]);

    await ok(
      call(R, owner, "POST", "/transfer", {
        from: OWNER,
        to: ORG,
        toTenant: ORG,
        reason: "user",
      }),
    );
    for (let i = 0; i < 10 && (await runDurableObjectAlarm(R)); i++);
    expect(await says("projorg/" + name)).toEqual(all("projorg/" + name));
    expect(await stored()).toEqual(["projorg/" + name, "projorg/" + name]);
  });

  it("takes a deleted issue's item out of its Projects, and a restore puts it back in its place with its fields (githost#551)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Taken out");
    const q = await makeProject(OWNER, "p4801", OWNER, "Archived here");
    const repo = await makeRepo(OWNER);
    const [P, Q, R] = [projectOf(p.id), projectOf(q.id), repoOf(repo.id)];
    const issue = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(R, owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const add = async (to: typeof P, number: number) =>
      (
        await ok(
          call<Projects.FramedItem>(to, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        )
      ).item.itemId;
    const drain = async () => {
      for (let i = 0; i < 10 && (await runDurableObjectAlarm(R)); i++);
    };
    const [first, secret, last, child] = [
      await issue("First"),
      await issue("Xylophone plans"),
      await issue("Last"),
      await issue("Child"),
    ];
    await ok(
      call(R, owner, "POST", `/issues/${String(secret)}/sub_issues`, {
        sub_issue_id: child,
      }),
    );
    for (const n of [first, secret, last, child]) await add(P, n);
    const archivedItem = await add(Q, secret);
    await ok(
      call(Q, owner, "POST", "/archive", {
        items: [archivedItem],
        archived: true,
      }),
    );
    const fieldNamed = async (name: string) =>
      (await ok(call<Projects.Framed>(P, owner, "GET", "/fields"))).fields.find(
        (f) => f.name === name,
      ) ?? expect.fail(name);
    for (const name of ["Notes", "Doomed"])
      await ok(call(P, owner, "POST", "/fields", { name, dataType: "TEXT" }));
    const [notes, doomed, status] = [
      await fieldNamed("Notes"),
      await fieldNamed("Doomed"),
      await fieldNamed("Status"),
    ];
    const items = async (of = P, query = "") =>
      (await ok(call<Projects.FramedItems>(of, owner, "GET", "/items" + query)))
        .page.rows;
    const itemId =
      (await items()).find(
        (i) => Projects.contentFacts(i.content)?.number === secret,
      )?.itemId ?? expect.fail("the item");
    await ok(
      call(P, owner, "PATCH", "/items/" + String(itemId), {
        values: [
          { fieldId: notes.fieldId, value: { text: "kept words" } },
          { fieldId: doomed.fieldId, value: { text: "lost words" } },
          {
            fieldId: status.fieldId,
            value: {
              optionId: status.options.find((o) => o.name === "In Progress")
                ?.id,
            },
          },
        ],
      }),
    );
    await drain();
    const burnup = async () =>
      (
        await ok(call<Projects.Burnup>(P, owner, "GET", "/insights/burnup"))
      ).points.at(-1)?.open;
    /** Every row of a Project that holds the word, whichever table it's in. */
    const holding = (of: typeof P, word: string) =>
      runInDurableObject(of, (_o, state: DurableObjectState) => {
        const { sql } = state.storage;
        return sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'",
          )
          .toArray()
          .map((t) => t.name)
          .filter((t) =>
            JSON.stringify(sql.exec(`SELECT * FROM "${t}"`).toArray()).includes(
              word,
            ),
          );
      });
    const before = await items();
    expect(before).toHaveLength(4);
    expect(await burnup()).toBe(4);
    const wasArchived = await items(Q, "?archived=yes");
    expect(wasArchived).toHaveLength(1);

    await ok(call(R, owner, "DELETE", "/issues/" + String(secret)));
    const hiding = await rowsOf(P, drain);
    // Gone from what anyone reads, the sub-issue's copy of its parent's title included.
    const hidden = await items();
    expect(JSON.stringify(hidden)).not.toContain("Xylophone");
    expect(hidden).toHaveLength(3);
    expect(await burnup()).toBe(3);
    expect(await items(Q, "?archived=yes")).toEqual([]);
    expect(await holding(P, "Xylophone")).toEqual(["deleted_items"]);
    // Each tells P about this issue and its sub-issue: within what the two routes declare together.
    const [facts, deleted] = (["/items/facts", "/items/deleted"] as const).map(
      (path) => declared(PROJECTS_ROUTES, "PUT", path),
    );
    const within = (used: { read: number; written: number }) => {
      expect(used.read).toBeLessThanOrEqual(
        (facts?.read ?? 0) + (deleted?.read ?? 0),
      );
      expect(used.written).toBeLessThanOrEqual(
        (facts?.written ?? 0) + (deleted?.written ?? 0),
      );
    };
    within(hiding);
    // Still its Projects' member, so a restore finds them.
    expect((await members(repo.id)).filter((m) => m.number === secret)).toEqual(
      [
        expect.objectContaining({ project_id: p.id, pending: 0 }),
        expect.objectContaining({ project_id: q.id, pending: 0 }),
      ],
    );
    // A telling read before the delete and arriving after it brings nothing back.
    const repoSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "project-facts", anonymous: true },
    });
    const stale = {
      repoId: repo.id,
      repo: repo.name,
      ownerId: OWNER,
      issue: {
        ...(await ok(
          call<object>(R, owner, "GET", "/issues/" + String(first)),
        )),
        number: secret,
        title: "Xylophone plans",
      },
      extras: {
        parentTitle: null,
        draft: false,
        linkedPulls: [],
        reviewers: [],
      },
      readAt: 1,
      epoch: 0,
    };
    for (const path of ["/items/facts", "/items/offer"])
      await ok(call(P, repoSeal, "PUT", path, stale));
    expect(await items()).toEqual(hidden);

    // A field deleted meanwhile doesn't come back with it. Its value is kept, for as long as the field may be.
    await ok(call(P, owner, "DELETE", "/fields/" + String(doomed.fieldId)));
    await ok(call(R, owner, "POST", `/issues/${String(secret)}/restore`));
    within(await rowsOf(P, drain));
    const lessDoomed = (all: readonly Projects.ItemVal[]) =>
      all.map((i) => ({
        ...i,
        updatedAt: 0,
        values: i.values
          .filter((v) => v.fieldId !== doomed.fieldId)
          .toSorted((a, b) => a.fieldId - b.fieldId),
      }));
    expect(lessDoomed(await items())).toEqual(lessDoomed(before));
    expect(await burnup()).toBe(4);
    expect(lessDoomed(await items(Q, "?archived=yes"))).toEqual(
      lessDoomed(wasArchived),
    );
    expect(await holding(P, "lost words")).toEqual(["item_values"]);
    await ok(
      call(P, owner, "DELETE", `/fields/${String(doomed.fieldId)}/deleted`),
    );
    // What its alarm does, which may be under way.
    await runInDurableObject(P, (o: ProjectDomain) => {
      while (ProjectsSql.openValuesPending(o.sql))
        ProjectsSql.fillOpenValues(o.sql);
    });
    expect(await holding(P, "lost words")).toEqual([]);
    // The kept copy in memory and the rows agree: read again from the rows, it's the same.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.forget(state.storage.sql);
    });
    expect(lessDoomed(await items())).toEqual(lessDoomed(before));

    // Deleted while it was being added: the delete reached P first, so nothing was added. Restored,
    // it can be.
    const late = await issue("Late");
    const gone = { repoId: repo.id, number: late, purged: false };
    const soon = Date.now() + 3_600_000;
    await ok(
      call(P, repoSeal, "PUT", "/items/deleted", { ...gone, deletedAt: soon }),
    );
    const adding = {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      number: late,
    };
    expect((await call(P, owner, "POST", "/items", adding)).status).toBe(404);
    const retold = {
      ...stale,
      issue: { ...stale.issue, number: late },
      readAt: soon + 1,
      epoch: 0,
    };
    expect(
      (await call(P, repoSeal, "PUT", "/items/facts", retold)).status,
    ).toBe(404);
    await add(P, late);

    // Deleted for good: nothing of it is left in either, and the memberships end.
    await ok(call(R, owner, "DELETE", "/issues/" + String(secret)));
    await drain();
    await ok(call(R, owner, "POST", `/issues/${String(secret)}/purge`));
    await drain();
    for (const of of [P, Q]) expect(await holding(of, "Xylophone")).toEqual([]);
    expect(await holding(P, "kept words")).toEqual([]);
    expect((await members(repo.id)).filter((m) => m.number === secret)).toEqual(
      [],
    );
  });

  it("adds an issue its repository has again, brought back to an earlier time, or another one under a deleted one's number (githost#551)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Brought back");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    const numbers = [];
    for (const title of ["Alone", "In a batch", "Another's number"])
      numbers.push(
        (
          await ok(
            call<{ number: number }>(R, owner, "POST", "/issues", {
              title,
              body: "",
            }),
          )
        ).number,
      );
    const [alone = 0, batched = 0, reused = 0] = numbers;
    const at = { repoId: repo.id, owner: "p4801", repo: repo.name };
    const add = async (number: number) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            ...at,
            number,
          }),
        )
      ).item;
    await ok(
      call(P, owner, "POST", "/fields", { name: "Notes", dataType: "TEXT" }),
    );
    const notes =
      (await ok(call<Projects.Framed>(P, owner, "GET", "/fields"))).fields.find(
        (f) => f.name === "Notes",
      )?.fieldId ?? expect.fail("Notes");
    const items = async () =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.map((i) => ({
        itemId: i.itemId,
        number: Projects.contentFacts(i.content)?.number,
        notes: i.values.filter((v) => v.fieldId === notes).length,
      }));
    for (const n of numbers)
      await ok(
        call(P, owner, "PATCH", "/items/" + String((await add(n)).itemId), {
          values: [{ fieldId: notes, value: { text: "kept words" } }],
        }),
      );
    const before = await items();
    // The Project heard of three deletes its repository no longer knows of, and nobody tells it so.
    const repoSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "project-facts", anonymous: true },
    });
    for (const number of numbers)
      await ok(
        call(P, repoSeal, "PUT", "/items/deleted", {
          repoId: repo.id,
          number,
          deletedAt: Date.now() - 1000,
          purged: false,
        }),
      );
    expect(await items()).toEqual([]);
    // The one it kept under the third's number was opened at another time: another issue.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE deleted_items SET kept = json_set(kept, '$.item.facts', json_set(json_extract(kept, '$.item.facts'), '$.createdAt', 1) || '') WHERE number = ?",
        reused,
      );
    });

    // Joined by an add that then failed, the new one changes: it's no item here, and the old one's isn't
    // its own.
    const changed = await call(P, repoSeal, "PUT", "/items/facts", {
      repoId: repo.id,
      repo: repo.name,
      ownerId: OWNER,
      issue: await ok(call(R, owner, "GET", "/issues/" + String(reused))),
      extras: {
        parentTitle: null,
        draft: false,
        linkedPulls: [],
        reviewers: [],
      },
      readAt: Date.now(),
      epoch: 0,
    });
    expect(changed.status).toBe(404);
    expect(await items()).toEqual([]);
    await add(alone);
    const batch = await ok(
      call<Projects.FramedItemsAdded>(P, owner, "POST", "/items/batch", {
        ...at,
        numbers: [batched],
        values: [],
        named: [{ field: "Status", value: "Todo" }],
      }),
    );
    expect(batch.already).toEqual([batched]);
    const fresh = await add(reused);
    const after = await items();
    // The repository names each as the item it is here, at the Status that one has.
    const known = await runInDurableObject(R, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec(
          "SELECT number, item_id AS itemId, status_name AS status FROM project_items ORDER BY number",
        )
        .toArray(),
    );
    expect(known).toEqual(
      after
        .toSorted((a, b) => (a.number ?? 0) - (b.number ?? 0))
        .map((i) => ({ number: i.number, itemId: i.itemId, status: null })),
    );
    expect(after.filter((i) => i.number !== reused)).toEqual(
      before.filter((i) => i.number !== reused),
    );
    expect(after.filter((i) => i.number === reused)).toEqual([
      { itemId: fresh.itemId, number: reused, notes: 0 },
    ]);
    expect(before.map((i) => i.itemId)).not.toContain(fresh.itemId);
    // The Project's count of open items in the directory's words: all three.
    expect(
      (
        await ok(call<Projects.Burnup>(P, owner, "GET", "/insights/burnup"))
      ).points.at(-1)?.open,
    ).toBe(3);
  });

  it("tells its Projects how its issues stand once the repository is recovered to an earlier moment, and again once that's undone (githost#745)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Recovered");
    const other = await makeProject(OWNER, "p4801", OWNER, "Added since");
    const repo = await makeRepo(OWNER);
    const [P, Q, R] = [projectOf(p.id), projectOf(other.id), repoOf(repo.id)];
    const open = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(R, owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const add = async (to: typeof P, number: number) =>
      (
        await ok(
          call<Projects.FramedItem>(to, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        )
      ).item.itemId;
    const rename = (number: number, title: string) =>
      ok(call(R, owner, "PATCH", "/issues/" + String(number), { title }));
    const drain = async () => {
      for (let i = 0; i < 30 && (await runDurableObjectAlarm(R)); i++);
    };
    const held = async (of: typeof P) =>
      (
        await ok(call<Projects.FramedItems>(of, owner, "GET", "/items"))
      ).page.rows.map((i) => [
        i.itemId,
        Projects.contentFacts(i.content)?.title,
      ]);
    const tables = ["issues", "issues_hidden", "project_items"];
    const [first, second] = [await open("First"), await open("Second")];
    const one = await add(P, first);
    const two = await add(P, second);
    await drain();
    const then = await momentOf(R, tables);

    // Since: one renamed, one deleted, more opened than one call sets aside, and all of it in another Project.
    await rename(first, "First, renamed");
    await ok(call(R, owner, "DELETE", "/issues/" + String(second)));
    const since: number[] = [];
    for (let i = 0; i < 12; i++) since.push(await open("Since " + String(i)));
    const made: number[] = [];
    for (const n of since) made.push(await add(P, n));
    const oneThere = await add(Q, first);
    await drain();
    const now = await momentOf(R, tables);
    const [before, there] = [await held(P), await held(Q)];
    expect(before).toEqual([
      [one, "First, renamed"],
      ...made.map((id, i) => [id, "Since " + String(i)]),
    ]);

    const at = Date.now();
    const end = async (moment: typeof then, when: number) => {
      const was = await goBack(R, moment);
      expect(
        await endPitr(R, { at: when, ownerId: OWNER, name: repo.name, was }),
      ).toMatchObject({ status: 200 });
      await drain();
    };
    await end(then, at);
    expect(await held(P)).toEqual([
      [one, "First"],
      [two, "Second"],
    ]);
    // Its row there went back with the rest, and it hears again all the same.
    expect(await held(Q)).toEqual([[oneThere, "First"]]);
    expect(await members(repo.id)).toEqual([
      expect.objectContaining({ number: first, project_id: p.id, pending: 0 }),
      expect.objectContaining({ number: second, project_id: p.id, pending: 0 }),
      expect.objectContaining({
        number: first,
        project_id: other.id,
        pending: 0,
      }),
    ]);
    await rename(first, "First, again");
    await drain();
    for (const of of [P, Q])
      expect((await held(of))[0]).toEqual([
        of === P ? one : oneThere,
        "First, again",
      ]);

    // Told before the recovery and arriving after it, under the epoch of then, it changes nothing: neither a
    // later state nor one of the issue that had the number.
    const repoSeal = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "project-facts", anonymous: true },
    });
    const issue = await ok(
      call<Issues.Val>(R, owner, "GET", "/issues/" + String(first)),
    );
    const standing = await held(P);
    for (const late of [
      { title: "Late", updatedAt: issue.updatedAt + 60_000 },
      { title: "Late", createdAt: 1 },
    ])
      await ok(
        call(P, repoSeal, "PUT", "/items/facts", {
          repoId: repo.id,
          repo: repo.name,
          ownerId: OWNER,
          issue: { ...issue, ...late },
          extras: {
            parentTitle: null,
            draft: false,
            linkedPulls: [],
            reviewers: [],
          },
          readAt: Date.now(),
          epoch: 0,
        }),
      );
    expect(await held(P)).toEqual(standing);

    // Undone: what was set aside is back, in its place.
    await end(now, at + 60_000);
    expect(await held(P)).toEqual(before);
    expect(await held(Q)).toEqual(there);
  });

  it("asks a Project with more than a page of a recovered repository's issues for each page, and keeps those that are there (githost#745)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Pages");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    const { number } = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "One",
        body: "",
      }),
    );
    await ok(
      call(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    /** Copies of a table's row, under `ids`. */
    const copies = (
      of: typeof P,
      table: string,
      set: Record<string, string>,
      ids: readonly number[],
    ) =>
      runInDurableObject(of, (o: object, state: DurableObjectState) => {
        const { sql } = state.storage;
        const columns = sql
          .exec<{ name: string }>(
            `SELECT name FROM pragma_table_xinfo('${table}') WHERE hidden = 0`,
          )
          .toArray()
          .map((c) => c.name);
        for (const n of ids)
          sql.exec(
            `INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map((c) => set[c] ?? c).join(", ")} FROM ${table} LIMIT 1`,
            ...(Object.keys(set).length > 0 ? [n] : []),
          );
        ProjectsSql.forget(sql);
        Reflect.set(o, "context", undefined);
      });
    // 130 more of its items: the repository has the first 60 of their issues, and never heard of them there.
    const all = Array.from({ length: 130 }, (_, i) => 1_001 + i);
    await copies(
      P,
      "items",
      {
        item_id: "?1",
        number: "?1",
        facts: "json_set(facts, '$.number', ?1) || ''",
      },
      all,
    );
    for (const table of ["issue_numbers", "issues"])
      await copies(R, table, { number: "?1" }, all.slice(0, 60));
    const drain = async () => {
      for (let i = 0; i < 400 && (await runDurableObjectAlarm(R)); i++);
    };
    await drain();
    const was = await goBack(R, {});
    expect(was?.projects).toEqual({
      projects: [p.id],
      autoAdds: [],
      cut: false,
    });
    expect(
      await endPitr(R, {
        at: Date.now(),
        ownerId: OWNER,
        name: repo.name,
        was,
      }),
    ).toMatchObject({ status: 200 });
    await drain();
    const there = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ number: number }>("SELECT number FROM items ORDER BY number")
        .toArray()
        .map((r) => r.number),
    );
    expect(there).toEqual([number, ...all.slice(0, 60)]);
    expect(
      (await members(repo.id)).map((m) => [m.number, m.pending]),
    ).toHaveLength(61);
    expect((await members(repo.id)).filter((m) => m.pending !== 0)).toEqual([]);
  });

  it("records the membership at the add, and a change reaches the item through the Repo's queue, closed → Done", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Follow");
    const gone = await makeProject(OWNER, "p4801", OWNER, "Deleted later");
    const repo = await makeRepo(OWNER);
    const opened = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Ship it",
        body: "",
      }),
    );
    const add = {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      number: opened.number,
    };
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", add),
    );
    const { item: other } = await ok(
      call<Projects.FramedItem>(
        projectOf(gone.id),
        owner,
        "POST",
        "/items",
        add,
      ),
    );
    expect(await members(repo.id)).toEqual([
      {
        number: opened.number,
        project_id: p.id,
        item_id: item.itemId,
        pending: 0,
        status_name: null,
      },
      {
        number: opened.number,
        project_id: gone.id,
        item_id: other.itemId,
        pending: 0,
        status_name: null,
      },
    ]);
    // For good: one that can still be restored goes on hearing its issues (projects-deleted.test.ts).
    await ok(call(projectOf(gone.id), owner, "DELETE", "/"));
    await ok(call(projectOf(gone.id), owner, "DELETE", "/deleted"));
    await runDurableObjectAlarm(projectOf(gone.id));

    // Two changes, one message per Project: the second finds each already waiting.
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        {
          title: "Shipped",
        },
      ),
    );
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        {
          state: "closed",
        },
      ),
    );
    expect((await members(repo.id)).map((m) => m.pending)).toEqual([1, 1]);
    const queued = await runInDurableObject(
      repoOf(repo.id),
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'project-items/facts'",
          )
          .toArray()[0]?.n,
    );
    expect(queued).toBe(2);
    await runDurableObjectAlarm(repoOf(repo.id));

    const now = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    if (now.item.content.type !== "Issue") throw new Error("not an issue");
    expect(now.item.content.facts.title).toBe("Shipped");
    expect(now.item.content.facts.state).toBe("closed");
    const status = now.fields.find((f) => f.name === "Status");
    const done = status?.options.find((o) => o.name === "Done");
    expect(now.item.values.find((v) => v.fieldId === status?.fieldId)).toEqual({
      fieldId: status?.fieldId,
      kind: "option",
      optionId: done?.id,
    });
    // The deleted Project answered 404: its membership is gone; the other's waits no more.
    expect(await members(repo.id)).toEqual([
      {
        number: opened.number,
        project_id: p.id,
        item_id: item.itemId,
        pending: 0,
        status_name: "Done",
      },
    ]);

    // Status set by hand on a closed item stays when the issue changes again.
    const todo = status?.options.find((o) => o.name === "Todo");
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(item.itemId), {
        values: [{ fieldId: status?.fieldId, value: { optionId: todo?.id } }],
      }),
    );
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        {
          title: "Shipped, twice",
        },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    const later = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    expect(
      later.item.values.find((v) => v.fieldId === status?.fieldId),
    ).toEqual({ fieldId: status?.fieldId, kind: "option", optionId: todo?.id });

    // The Status set by hand reached the Repo with the write; its list reads it.
    const listed = await ok(
      call<{
        rows: { projectId: number; itemId: number; status: unknown }[];
        total: number;
      }>(
        repoOf(repo.id),
        owner,
        "GET",
        "/project-items/" + String(opened.number),
      ),
    );
    expect(listed).toEqual({
      rows: [
        {
          projectId: p.id,
          itemId: item.itemId,
          status: { optionId: todo?.id, name: "Todo" },
        },
      ],
      total: 1,
      after: null,
    });
    // Home's ask: which Projects a few issues are on, in one read; a number on none is left out.
    const projectsOf = () =>
      ok(
        call<{ projects: { projectId: number; numbers: number[] }[] }>(
          repoOf(repo.id),
          owner,
          "GET",
          "/project-items/projects?numbers=" + String(opened.number) + ",9999",
        ),
      );
    expect(await projectsOf()).toEqual({
      projects: [{ projectId: p.id, numbers: [opened.number] }],
    });
    // Within the rows it declares, which don't grow with the Projects an issue is on.
    const used = await rowsOf(repoOf(repo.id), projectsOf);
    const most = declared(
      PROJECT_ITEMS_ROUTES,
      "GET",
      "/project-items/projects",
    );
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBeLessThanOrEqual(most.written);

    // Deleting the item ends the membership in the Repo, and answers the item as it was.
    const deleted = await ok(
      call<{ item: { itemId: number; content: { type: string } } }>(
        projectOf(p.id),
        owner,
        "DELETE",
        "/items/" + String(item.itemId),
      ),
    );
    expect(deleted.item.itemId).toBe(item.itemId);
    expect(deleted.item.content.type).toBe("Issue");
    expect(await members(repo.id)).toEqual([]);
  });

  it("sends a parent's new title to its sub-issues' items, as the Parent issue column shows it", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Parents");
    const repo = await makeRepo(OWNER);
    const open = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const parent = await open("Plan the harbor");
    const child = await open("Paint the pier");
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "POST",
        "/issues/" + String(parent) + "/sub_issues",
        { sub_issue_id: child },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: child,
      }),
    );
    const parentTitle = async () => {
      const now = await ok(
        call<Projects.FramedItem>(
          projectOf(p.id),
          owner,
          "GET",
          "/items/" + String(item.itemId),
        ),
      );
      if (now.item.content.type !== "Issue") throw new Error("not an issue");
      return now.item.content.facts.parentTitle;
    };
    expect(await parentTitle()).toBe("Plan the harbor");
    await ok(
      call(repoOf(repo.id), owner, "PATCH", "/issues/" + String(parent), {
        title: "Plan the new harbor",
      }),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    expect(await parentTitle()).toBe("Plan the new harbor");
  });

  it("fills what it keeps on waking with a read of each table, 2 + fields + options + iterations + views", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Woken");
    const P = projectOf(p.id);
    await ok(
      call(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "S", color: "GRAY", description: "" },
          { name: "M", color: "BLUE", description: "" },
          { name: "L", color: "RED", description: "" },
        ],
      }),
    );
    const page = () => ok(call(P, owner, "GET", "/views/1/items?first=10"));
    await page();
    const warm = await rowsOf(P, page);
    const cold = await rowsOf(P, async () => {
      await runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.forget(state.storage.sql);
      });
      return page();
    });
    const tables = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT (SELECT count(*) FROM fields) + (SELECT count(*) FROM field_options) + " +
              "(SELECT count(*) FROM field_iterations) + (SELECT count(*) FROM views) AS n",
          )
          .one().n,
    );
    // The Project's row, and a look at its deleted fields, of which there are none.
    expect(cold.read - warm.read).toBeLessThanOrEqual(2 + tables);
    expect(cold.written).toBe(warm.written);
  });

  it("pages a view in its own order down the index, and a sorted one from the items it keeps current", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Paged");
    const P = projectOf(p.id);
    const { field: points } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const ids: number[] = [];
    for (let i = 1; i <= 60; i++)
      ids.push(
        (
          await ok(
            call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
              title: "Item " + String(i),
            }),
          )
        ).item.itemId,
      );
    const setPoints = (id: number, n: number | null) =>
      ok(
        call(P, owner, "PATCH", "/items/" + String(id), {
          values: [
            {
              fieldId: points.fieldId,
              value: n === null ? null : { number: n },
            },
          ],
        }),
      );
    for (const [i, id] of ids.slice(0, 20).entries())
      await setPoints(id, i % 7);
    const pageOf = (n: number, after: string | null) =>
      ok(
        call<Projects.FramedViewItems>(
          P,
          owner,
          "GET",
          "/views/" +
            String(n) +
            "/items?first=25" +
            (after === null ? "" : "&after=" + encodeURIComponent(after)),
        ),
      );
    const whole = async (n: number) => {
      const seenIds: number[] = [];
      let after: string | null = null;
      let total = 0;
      do {
        const got: Projects.FramedViewItems = await pageOf(n, after);
        seenIds.push(...got.page.rows.map((r) => r.itemId));
        ({ after } = got.page);
        total = got.page.total;
      } while (after !== null);
      return { ids: seenIds, total };
    };
    // View 1 has no filter or sort: the Project's order, a page at a time, read down the index.
    expect(await whole(1)).toEqual({ ids, total: 60 });
    const coldPage = () =>
      rowsOf(P, async () => {
        await runInDurableObject(P, (_o, state: DurableObjectState) => {
          ProjectsSql.forget(state.storage.sql);
        });
        return pageOf(1, null);
      });
    const coldAt60 = await coldPage();

    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Most points",
        layout: "table",
        filter: "points:>=1",
        sortBy: [{ fieldId: points.fieldId, direction: "desc" }],
      }),
    );
    // What the object keeps, after each write, is what a fresh read gives.
    const kept = async (why: string) => {
      const warm = await whole(view.number);
      await runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.forget(state.storage.sql);
      });
      expect(warm, why).toEqual(await whole(view.number));
      return warm;
    };
    const start = await kept("as made");
    expect(start.total).toBe(17);
    const warmAt60 = await rowsOf(P, () => pageOf(view.number, null));

    const [a = 0, b = 0, c = 0, d = 0] = ids.slice(30);
    await setPoints(a, 9);
    await setPoints(ids[1] ?? 0, null);
    expect((await kept("values set and cleared")).ids[0]).toBe(a);
    await ok(
      call(P, owner, "PATCH", "/items/" + String(b), {
        values: [{ fieldId: points.fieldId, value: { number: 9 } }],
        position: { after: null },
      }),
    );
    // Equal points keep the Project's order: b, moved to the top, comes before a.
    expect((await kept("moved")).ids.slice(0, 2)).toEqual([b, a]);
    await ok(
      call(P, owner, "POST", "/archive", { items: [a], archived: true }),
    );
    expect((await kept("archived")).ids).not.toContain(a);
    await ok(
      call(P, owner, "POST", "/archive", { items: [a], archived: false }),
    );
    expect((await kept("restored")).ids).toContain(a);
    await ok(call(P, owner, "DELETE", "/items/" + String(b)));
    expect((await kept("deleted")).ids).not.toContain(b);
    await ok(
      call(P, owner, "PATCH", "/items/" + String(c), {
        draft: { title: "Renamed", body: null },
        values: [{ fieldId: points.fieldId, value: { number: 4 } }],
      }),
    );
    const { item: added } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title: "New" }),
    );
    await setPoints(added.itemId, 5);
    await setPoints(d, 2);
    const end = await kept("renamed and added");
    expect(end.ids).toContain(added.itemId);
    expect(end.ids).toContain(c);

    // Twice the items: a cold page in the Project's order, and a warm page of the sorted view, read
    // what they read at 60 (a page's rows and values, what the object keeps), not the items.
    for (let i = 1; i <= 60; i++)
      await ok(
        call(P, owner, "POST", "/drafts", { title: "More " + String(i) }),
      );
    const coldAt120 = await coldPage();
    await pageOf(view.number, null);
    const warmAt120 = await rowsOf(P, () => pageOf(view.number, null));
    expect(coldAt120.read).toBeLessThanOrEqual(coldAt60.read);
    expect(warmAt120.read).toBeLessThanOrEqual(warmAt60.read);
  });

  it("exports a view whole in one read: every item its filter and sort show, ungrouped, past a page", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4802", OWNER, "An export");
    const P = projectOf(p.id);
    for (let i = 1; i <= 130; i++)
      await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
          title: (i % 2 === 0 ? "Even " : "Odd ") + String(i).padStart(3, "0"),
        }),
      );
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const title = fields.find((f) => f.dataType === "TITLE");
    const got = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/export?perCell=1&filter=Even&sortBy=" +
          String(title?.fieldId) +
          ":desc",
      ),
    );
    const rows = got.groups.flatMap((g) => g.cells.flatMap((c) => c.rows));
    expect(got.groups.length).toBe(1);
    expect(got.total).toBe(65);
    expect(rows.map((r) => r.title)).toEqual(
      Array.from(
        { length: 65 },
        (_, k) => "Even " + String(130 - 2 * k).padStart(3, "0"),
      ),
    );
  });

  it("draws a table in its own order a page at a time, reading the same rows at 60 items as at 120", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "A long table");
    const P = projectOf(p.id);
    const ids: number[] = [];
    const add = async (n: number) => {
      for (let i = 1; i <= n; i++)
        ids.push(
          (
            await ok(
              call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
                title: "Row " + String(ids.length + 1),
              }),
            )
          ).item.itemId,
        );
    };
    await add(60);
    const page = (after: string | null) =>
      ok(
        call<Projects.Grid>(
          P,
          owner,
          "GET",
          "/views/1/grid?layout=table&perCell=25" +
            (after === null
              ? ""
              : "&group=all&column=all&after=" + encodeURIComponent(after)),
        ),
      );
    const whole = async () => {
      const got: number[] = [];
      let after: string | null = null;
      let total = 0;
      do {
        const g: Projects.Grid = await page(after);
        const cell = g.groups[0]?.cells[0];
        got.push(...(cell?.rows ?? []).map((r) => r.itemId));
        after = cell?.after ?? null;
        total = g.total;
        expect(cell?.count).toBe(total);
      } while (after !== null);
      return { got, total };
    };
    expect(await whole()).toEqual({ got: ids, total: 60 });
    const cold = () =>
      rowsOf(P, async () => {
        await runInDurableObject(P, (_o, state: DurableObjectState) => {
          ProjectsSql.forget(state.storage.sql);
        });
        return page(null);
      });
    const at60 = await cold();
    await add(60);
    expect(await whole()).toEqual({ got: ids, total: 120 });
    const at120 = await cold();
    expect(at120.read).toBeLessThanOrEqual(at60.read);
  });

  it("draws a board in its own order from its columns, as it draws one from every item", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "A long board");
    const P = projectOf(p.id);
    const { view, fields } = await ok(
      call<Projects.Grid>(P, owner, "GET", "/views/1/grid?layout=board"),
    );
    expect(view.number).toBe(1);
    const status = fields.find((f) => f.name === "Status");
    const [todo, doing, done] = status?.options ?? [];
    if (
      status === undefined ||
      todo === undefined ||
      doing === undefined ||
      done === undefined
    )
      throw new Error("no Status");
    const { field: sprint } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Sprint",
        dataType: "ITERATION",
        iteration: {
          startDate: "2020-01-06",
          duration: 7,
          iterations: [
            { title: "Long ago", startDate: "2020-01-06", duration: 7 },
            { title: "Ahead", startDate: "2099-01-05", duration: 7 },
          ],
        },
      }),
    );
    const its = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ iteration_id: string }>(
          "SELECT iteration_id FROM field_iterations WHERE field_id = ? ORDER BY start_date",
          sprint.fieldId,
        )
        .toArray()
        .map((r) => r.iteration_id),
    );
    const [old, ahead] = its;
    const add = (n: number) =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        const { sql } = state.storage;
        ProjectsSql.takeItemIds(sql, n).forEach((id, i) => {
          ProjectsSql.insertItem(
            sql,
            id,
            {
              type: "DraftIssue",
              draft: { title: "Card " + String(id), body: "", assignees: [] },
            },
            { id: OWNER, login: "p4801", type: "User" },
            i,
          );
          const option = [undefined, todo, doing, done, todo][i % 5];
          if (option !== undefined)
            ProjectsSql.setValue(
              sql,
              id,
              status.fieldId,
              { kind: "option", text: option.id },
              i,
            );
          const it = [undefined, old, ahead][i % 3];
          if (it !== undefined)
            ProjectsSql.setValue(
              sql,
              id,
              sprint.fieldId,
              { kind: "iteration", text: it },
              i,
            );
          if (i % 7 === 6) archiveOne(sql, id, i, i);
        });
        // Some moved, so the order isn't the ids'.
        const all = ProjectsSql.selectLiveItems(sql).map((i) => i.itemId);
        for (let i = 0; i < 20; i++)
          ProjectsSql.moveItem(
            sql,
            all[(i * 13) % all.length] ?? 0,
            all[(i * 29 + 5) % all.length],
          );
        while (ProjectsSql.openValuesPending(sql))
          ProjectsSql.fillOpenValues(sql);
      });
    await add(150);
    const mark = (state: "filled" | "filling") =>
      runInDurableObject(P, (_o, s: DurableObjectState) => {
        s.storage.sql.exec("UPDATE open_fields SET state = ?", state);
      });
    type Cell = Projects.GridCell;
    /** The board whole, every cell paged to its end, and its first page without its cursors. */
    const whole = async (query: string, token = owner) => {
      const at = "/views/1/grid?layout=board&perCell=7" + query;
      const first = await ok(call<Projects.Grid>(P, token, "GET", at));
      const cells: Record<string, number[]> = {};
      for (const c of first.groups[0]?.cells ?? []) {
        const ids = c.rows.map((r) => r.itemId);
        let after = c.after;
        while (after !== null) {
          const next: Projects.Grid = await ok(
            call<Projects.Grid>(
              P,
              token,
              "GET",
              at +
                `&group=all&column=${encodeURIComponent(c.column)}&after=${encodeURIComponent(after)}`,
            ),
          );
          expect(next.total).toBe(first.total);
          expect(next.columns).toEqual(first.columns);
          expect(next.groups.length).toBe(1);
          const cell: Cell | undefined = next.groups[0]?.cells[0];
          expect(cell?.column).toBe(c.column);
          expect(cell?.count).toBe(c.count);
          ids.push(...(cell?.rows ?? []).map((r) => r.itemId));
          after = cell?.after ?? null;
        }
        expect(ids.length).toBe(c.count);
        cells[c.column] = ids;
      }
      return {
        cells,
        first: {
          ...first,
          groups: first.groups.map((g) => ({
            ...g,
            cells: g.cells.map((c) => ({ ...c, after: c.after !== null })),
          })),
        },
      };
    };
    const same = async (query: string) => {
      await mark("filling");
      const fromAll = await whole(query);
      await mark("filled");
      const fromColumns = await whole(query);
      expect(fromColumns).toEqual(fromAll);
      return fromColumns;
    };
    await same("");
    const sprints = await same("&verticalGroupBy=" + String(sprint.fieldId));
    expect(sprints.first.columns.map((c) => c.name)).toEqual([
      "No Sprint",
      "Long ago",
      "Ahead",
    ]);
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE views SET columns = ?",
        JSON.stringify({ limits: { [todo.id]: 3 }, hidden: [done.id] }),
      );
      ProjectsSql.forget(state.storage.sql);
    });
    const hiding = await same("");
    expect(hiding.first.columns.find((c) => c.key === done.id)?.hidden).toBe(
      true,
    );

    // An option removed: its items are under No Status at once, before its values are cleared.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      ProjectsSql.setOptions(state.storage.sql, status.fieldId, [todo, done]);
      expect(ProjectsSql.openValuesPending(state.storage.sql)).toBe(true);
    });
    const going = await same("");
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      while (ProjectsSql.openValuesPending(state.storage.sql))
        ProjectsSql.fillOpenValues(state.storage.sql);
    });
    expect((await same("")).cells).toEqual(going.cells);

    // The same rows however many items, read cold.
    const cold = (query: string) =>
      rowsOf(P, async () => {
        await runInDurableObject(P, (_o, state: DurableObjectState) => {
          ProjectsSql.forget(state.storage.sql);
        });
        await ok(
          call(P, owner, "GET", "/views/1/grid?layout=board&perCell=7" + query),
        );
      });
    const before = await cold("");
    await add(300);
    const after = await cold("");
    // Two columns of 7 and the third's 1: each row shown may hold one more value than the last time.
    expect(after.read).toBeLessThanOrEqual(before.read + 2 * 15);
  });

  it("shows an item its caller can't read under No Status, never its column or its count", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Partly seen");
    const P = projectOf(p.id);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const { fields } = await ok(
      call<Projects.Grid>(P, owner, "GET", "/views/1/grid?layout=board"),
    );
    const status = fields.find((f) => f.name === "Status");
    const done = status?.options.at(-1);
    if (status === undefined || done === undefined)
      throw new Error("no Status");
    const repo = await makeRepo(OWNER);
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Private",
        body: "",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        owner: "p4801",
        repo: repo.name,
        repoId: repo.id,
        number,
      }),
    );
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const { sql } = state.storage;
      ProjectsSql.setValue(
        sql,
        item.itemId,
        status.fieldId,
        { kind: "option", text: done.id },
        1,
      );
      while (ProjectsSql.openValuesPending(sql))
        ProjectsSql.fillOpenValues(sql);
    });
    const counts = async (token: string) =>
      Object.fromEntries(
        (
          await ok(
            call<Projects.Grid>(P, token, "GET", "/views/1/grid?layout=board"),
          )
        ).columns
          .filter((c) => c.count > 0)
          .map((c) => [c.key, c.count]),
      );
    expect(await counts(owner)).toEqual({ [done.id]: 1 });
    expect(await counts(await sealOf(STRANGER))).toEqual({ none: 1 });
  });

  it("goes on from a column's cursor with what its caller can still read, once they lose a repository", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Seen, then not");
    const P = projectOf(p.id);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const repo = await makeRepo(OWNER);
    const show = async (visibility: "public" | "private") => {
      await ok(call(repoOf(repo.id), owner, "PATCH", "/", { visibility }));
      // Its owner's Tenant says who reads it, once the repository's alarm has told it.
      for (let i = 0; i < 4; i++)
        if (!(await runDurableObjectAlarm(repoOf(repo.id)))) break;
    };
    await show("public");
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Not for strangers",
        body: "",
      }),
    );
    for (const title of ["First", "Second"])
      await ok(call(P, owner, "POST", "/drafts", { title, body: "" }));
    await ok(
      call(P, owner, "POST", "/items", {
        owner: "p4801",
        repo: repo.name,
        repoId: repo.id,
        number,
      }),
    );
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      while (ProjectsSql.openValuesPending(state.storage.sql))
        ProjectsSql.fillOpenValues(state.storage.sql);
    });
    const at = "/views/1/grid?layout=board&perCell=2";
    const read = async (query: string) =>
      (
        await ok(
          call<Projects.Grid>(P, await sealOf(STRANGER), "GET", at + query),
        )
      ).groups[0]?.cells.find((c) => c.column === "none");
    const first = await read("");
    expect(first?.rows.length).toBe(2);
    // An item's place, so it was the columns that answered.
    expect(Projects.parseItemCursor(first?.after ?? "")).not.toBeNull();
    const more =
      "&group=all&column=none&after=" + encodeURIComponent(first?.after ?? "");
    expect(JSON.stringify(await read(more))).toContain("Not for strangers");
    await show("private");
    const hidden = await read(more);
    expect([hidden?.rows.length, hidden?.after]).toEqual([1, null]);
    expect(JSON.stringify(hidden)).not.toContain("Not for strangers");
  });

  it("says past 10,000 open items that it can't filter yet, still pages in order, and pauses auto-archive", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Too many");
    const P = projectOf(p.id);
    await ok(
      call(P, owner, "PUT", "/workflows/auto-archive", {
        enabled: true,
        filter: "is:closed",
      }),
    );
    const paused = async () =>
      (await ok(call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows")))
        .autoArchivePaused;
    expect(await paused()).toBeNull();
    // One past Projects.MAX_COPIED_ITEMS.
    const open = 10_001;
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const creator = { id: 1, login: "p4801", type: "User" } as const;
      ProjectsSql.takeItemIds(sql, open).forEach((id, i) =>
        ProjectsSql.insertItem(
          sql,
          id,
          {
            type: "DraftIssue",
            draft: { title: "Item " + String(i), body: "", assignees: [] },
          },
          creator,
          i,
        ),
      );
    });
    const refused = await call(
      P,
      owner,
      "GET",
      "/views/1/grid?filter=" + encodeURIComponent("Item"),
    );
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("10,001 open items");
    // In its own order, a page, at any size.
    const items = await ok(
      call<Projects.FramedViewItems>(P, owner, "GET", "/views/1/items?first=5"),
    );
    expect([items.page.rows.length, items.page.total]).toEqual([5, open]);
    const table = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/grid?layout=table&perCell=5",
      ),
    );
    expect(table.total).toBe(open);
    // A board by Status too, once its columns are filled; with a filter it's refused as a table is.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      while (ProjectsSql.openValuesPending(state.storage.sql))
        ProjectsSql.fillOpenValues(state.storage.sql);
    });
    const board = await ok(
      call<Projects.Grid>(
        P,
        owner,
        "GET",
        "/views/1/grid?layout=board&perCell=5",
      ),
    );
    expect([board.total, board.columns[0]?.count]).toEqual([open, open]);
    expect(board.groups[0]?.cells[0]?.rows.length).toBe(5);
    expect(
      (
        await call(
          P,
          owner,
          "GET",
          "/views/1/grid?layout=board&filter=" + encodeURIComponent("Item"),
        )
      ).status,
    ).toBe(422);
    expect(await paused()).toContain("10,001 open items");
  });

  it("sets an item, and pages its archived items, for the same rows at 100 items as at 200", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Growing");
    const P = projectOf(p.id);
    const { field: points } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const ids: number[] = [];
    const add = async (n: number) => {
      for (let i = 0; i < n; i++)
        ids.push(
          (
            await ok(
              call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
                title: "Item " + String(ids.length + 1),
              }),
            )
          ).item.itemId,
        );
    };
    await add(100);
    await ok(
      call(P, owner, "POST", "/archive", {
        items: ids.slice(10, 16),
        archived: true,
      }),
    );
    // The last item: everything else is ahead of it.
    const set = (n: number) =>
      rowsOf(P, () =>
        ok(
          call(P, owner, "PATCH", "/items/" + String(ids[99]), {
            values: [{ fieldId: points.fieldId, value: { number: n } }],
          }),
        ),
      );
    const archivedPages = async () => {
      const first = await ok(
        call<Projects.FramedItems>(
          P,
          owner,
          "GET",
          "/items?archived=yes&first=3",
        ),
      );
      const second = await rowsOf(P, () =>
        ok(
          call<Projects.FramedItems>(
            P,
            owner,
            "GET",
            "/items?archived=yes&first=3&after=" +
              encodeURIComponent(first.page.after ?? ""),
          ),
        ),
      );
      const firstRows = await rowsOf(P, () =>
        ok(call(P, owner, "GET", "/items?archived=yes&first=3")),
      );
      return {
        first: firstRows.read,
        second: second.read,
        ids: first.page.rows.map((r) => r.itemId),
      };
    };
    await set(1);
    const setAt100 = await set(2);
    const pagesAt100 = await archivedPages();
    expect(pagesAt100.ids).toEqual(ids.slice(10, 13));
    await add(100);
    await set(3);
    const setAt200 = await set(4);
    const pagesAt200 = await archivedPages();
    expect(setAt200.read).toBeLessThanOrEqual(setAt100.read);
    expect(pagesAt200.first).toBeLessThanOrEqual(pagesAt100.first);
    expect(pagesAt200.second).toBeLessThanOrEqual(pagesAt100.second);
    const plans = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      [
        "SELECT item_id FROM items WHERE (position, item_id) < (1, 1) ORDER BY position DESC, item_id DESC LIMIT 1",
        "SELECT item_id FROM items WHERE archived_at IS NOT NULL AND (position, item_id) > (1, 1) ORDER BY position, item_id LIMIT 4",
      ].map((q) =>
        state.storage.sql
          .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + q)
          .toArray()
          .map((r) => r.detail)
          .join("; "),
      ),
    );
    expect(plans[0]).toContain("items_position");
    expect(plans[1]).toContain("items_archived_order");
    for (const plan of plans) expect(plan).not.toContain("TEMP B-TREE");
  });

  it("reads its open items once a wake, at open items × (1 + values set) rows", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Many");
    const P = projectOf(p.id);
    const { field: points } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const { field: note } = await ok(
      call<{ field: Projects.FieldVal }>(P, owner, "POST", "/fields", {
        name: "Note",
        dataType: "TEXT",
      }),
    );
    // WAKE_ITEMS=10000 measures the larger figure; the suite holds the bound at 1,000.
    const open = 1000;
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const creator = { id: 1, login: "p4801", type: "User" } as const;
      const ids = ProjectsSql.takeItemIds(sql, open + 500);
      ids.forEach((id, i) => {
        ProjectsSql.insertItem(
          sql,
          id,
          {
            type: "DraftIssue",
            draft: { title: "Item " + String(i), body: "", assignees: [] },
          },
          creator,
          i,
        );
        ProjectsSql.setValue(
          sql,
          id,
          points.fieldId,
          { kind: "number", number: i % 13 },
          i,
        );
        ProjectsSql.setValue(
          sql,
          id,
          note.fieldId,
          { kind: "text", text: "n" + String(i) },
          i,
        );
        if (i >= open) archiveOne(sql, id, i, i);
      });
    });
    let count = 0;
    const read = await rowsOf(P, () =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.forget(state.storage.sql);
        count = ProjectsSql.selectLiveItems(state.storage.sql).length;
      }),
    );
    expect(count).toBe(open);
    // Each item's row and the step past its last value, and each value: not the archived ones. And a
    // look at which fields have values going (valueGone).
    expect(read.read).toBeLessThanOrEqual(open * (2 + 2) + 5);
    const plan = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT i.item_id FROM items i LEFT JOIN item_values v ON v.item_id = i.item_id WHERE i.archived_at IS NULL ORDER BY i.position, i.item_id",
        )
        .toArray()
        .map((r) => r.detail)
        .join("; "),
    );
    expect(plan).toContain("items_open");
    expect(plan).not.toContain("TEMP B-TREE");
    // Kept: the second ask reads nothing.
    const again = await rowsOf(P, () =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        ProjectsSql.selectLiveItems(state.storage.sql);
      }),
    );
    expect(again.read).toBe(0);
  });

  it("finds its archive's repositories one index entry each, however many items are archived", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Shelved a lot");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const numbers: number[] = [];
    for (let i = 1; i <= 12; i++)
      numbers.push(
        (
          await ok(
            call<{ number: number }>(
              repoOf(repo.id),
              owner,
              "POST",
              "/issues",
              {
                title: "Shelf " + String(i),
              },
            ),
          )
        ).number,
      );
    const added = await ok(
      call<Projects.FramedItemsAdded>(P, owner, "POST", "/items/batch", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        numbers,
        values: [],
      }),
    );
    await ok(
      call(P, owner, "POST", "/archive", {
        items: added.added.map((i) => i.itemId),
        archived: true,
      }),
    );
    let repos: number[] = [];
    const used = await rowsOf(P, () =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        repos = ProjectsSql.selectArchivedRepos(state.storage.sql);
      }),
    );
    expect(repos).toEqual([repo.id]);
    // A few rows for the repository and the step past it (5 measured), not the twelve items.
    expect(used.read).toBeLessThanOrEqual(6);
    const plan = await runInDurableObject(P, (_o, state: DurableObjectState) =>
      state.storage.sql
        .exec<{ detail: string }>(
          "EXPLAIN QUERY PLAN SELECT min(repo_id) FROM items WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL AND repo_id > 0",
        )
        .toArray()
        .map((r) => r.detail)
        .join("; "),
    );
    expect(plan).toContain("items_archived_repo");
    expect(plan).not.toContain("TEMP B-TREE");
    // And a search of the archive still finds them.
    const found = await ok(
      call<Projects.FramedArchive>(P, owner, "GET", "/archive?query=Shelf"),
    );
    expect(found.page.total).toBe(12);
  });

  it("adds a draft and a field to a 100-item Project for the rows it declares, as to an empty one", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "A hundred");
    const P = projectOf(p.id);
    const draft = (title: string) =>
      ok(call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }));
    for (let i = 1; i <= 100; i++) await draft("Item " + String(i));
    const most = (method: string, path: string) =>
      declared(PROJECTS_ROUTES, method, path);
    const added = await rowsOf(P, () => draft("One more"));
    expect(added.read).toBeLessThanOrEqual(most("POST", "/drafts").read);
    expect(added.written).toBeLessThanOrEqual(most("POST", "/drafts").written);
    const field = await rowsOf(P, () =>
      ok(call(P, owner, "POST", "/fields", { name: "Due", dataType: "DATE" })),
    );
    expect(field.read).toBeLessThanOrEqual(most("POST", "/fields").read);
    expect(field.written).toBeLessThanOrEqual(most("POST", "/fields").written);
  });

  it("says an issue's linked pull requests and a pull request's reviewers, as they change", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Linked");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const other = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    // An alarm's budget may go to the fan-out first, which leaves the Projects' news to the next one,
    // due at once. Four is ample: news still waiting after them is lost, not late.
    const told = async (): Promise<void> => {
      const waiting = (): Promise<number> =>
        runInDurableObject(
          R,
          (_o, state: DurableObjectState) =>
            state.storage.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM actor_queue WHERE type = 'project-items/facts'",
              )
              .one().n,
        );
      for (let i = 0; i < 4 && (await waiting()) > 0; i++)
        await runDurableObjectAlarm(R);
      expect(await waiting()).toBe(0);
    };
    const invited = await ok(
      call(tenantOf(OWNER), owner, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: repo.id,
        inviteeId: MEMBER,
        role: "write",
      }),
    );
    const invite = String(Reflect.get(Object(invited), "inviteId"));
    await ok(
      call(
        tenantOf(OWNER),
        await sealOf(MEMBER),
        "POST",
        "/reach/invitations/" + invite + "/accept",
      ),
    );
    const { number: issue } = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "Wrap the header",
        body: "",
      }),
    );
    const open = async (
      at: { id: number },
      title: string,
      body: string,
    ): Promise<number> =>
      (
        await ok(
          call<Pulls.Stored>(repoOf(at.id), owner, "POST", "/pulls", {
            title,
            body,
            head: { ref: title, oid: "b".repeat(40), repoId: at.id },
            base: { ref: "main", oid: "a".repeat(40), repoId: at.id },
          }),
        )
      ).issue.number;
    const add = async (number: number): Promise<number> =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        )
      ).item.itemId;
    const factsOf = async (itemId: number) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "GET", "/items/" + String(itemId)),
      );
      if (item.content.type !== "Issue" && item.content.type !== "PullRequest")
        throw new Error("no content");
      return item.content.facts;
    };

    const issueItem = await add(issue);
    expect((await factsOf(issueItem)).linkedPulls).toEqual([]);

    // A pull request here names it, and one in another private repository does too: only the first is
    // said, since whoever reads the item may not read the other.
    const pull = await open(repo, "wrap", "Fixes #" + String(issue));
    await open(
      other,
      "elsewhere",
      "For p4801/" + repo.name + "#" + String(issue),
    );
    await runDurableObjectAlarm(repoOf(other.id));
    await told();
    const linked = { number: pull, title: "wrap", merged: false, draft: false };
    expect((await factsOf(issueItem)).linkedPulls).toEqual([
      { ...linked, state: "open" },
    ]);

    // The pull request closes: the issue didn't change, and its item says so.
    await ok(
      call(R, owner, "PATCH", "/pulls/" + String(pull), { state: "closed" }),
    );
    await told();
    expect((await factsOf(issueItem)).linkedPulls).toEqual([
      { ...linked, state: "closed" },
    ]);

    // A reviewer is asked, then approves.
    const asking = await open(repo, "review-me", "");
    const pullItem = await add(asking);
    expect((await factsOf(pullItem)).reviewers).toEqual([]);
    const member = { id: MEMBER, login: "p4802", type: "User" };
    const path = "/pulls/" + String(asking);
    await ok(
      call(R, owner, "POST", path + "/requested_reviewers", {
        reviewers: [MEMBER],
      }),
    );
    await told();
    expect((await factsOf(pullItem)).reviewers).toEqual([
      { person: member, word: "requested" },
    ]);
    await ok(
      call(R, await sealOf(MEMBER), "POST", path + "/reviews", {
        event: "APPROVE",
      }),
    );
    await told();
    expect((await factsOf(pullItem)).reviewers).toEqual([
      { person: member, word: "approved" },
    ]);
    // Who only commented counts too, as GitHub's field has them, after who was asked and who gave a verdict.
    await ok(
      call(R, owner, "POST", path + "/reviews", {
        event: "COMMENT",
        body: "One question on the units",
      }),
    );
    await told();
    expect((await factsOf(pullItem)).reviewers).toEqual([
      { person: member, word: "approved" },
      {
        person: { id: OWNER, login: "p4801", type: "User" },
        word: "commented",
      },
    ]);
  });

  it("runs GitHub's review, linked pull request and sub-issue workflows as they happen (#504, #505, #506)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "More workflows");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const told = async (): Promise<void> => {
      const waiting = (): Promise<number> =>
        runInDurableObject(
          R,
          (_o, state: DurableObjectState) =>
            state.storage.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM actor_queue WHERE type IN ('project-items/facts', 'project-items/offer')",
              )
              .one().n,
        );
      for (let i = 0; i < 6 && (await waiting()) > 0; i++)
        await runDurableObjectAlarm(R);
      expect(await waiting()).toBe(0);
    };
    const invited = await ok(
      call(tenantOf(OWNER), owner, "POST", "/reach/invitations", {
        kind: "repo",
        repoId: repo.id,
        inviteeId: MEMBER,
        role: "write",
      }),
    );
    const invite = String(Reflect.get(Object(invited), "inviteId"));
    await ok(
      call(
        tenantOf(OWNER),
        await sealOf(MEMBER),
        "POST",
        "/reach/invitations/" + invite + "/accept",
      ),
    );
    const openIssue = async (title: string): Promise<number> =>
      (
        await ok(
          call<{ number: number }>(R, owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const openPull = async (title: string, body: string): Promise<number> =>
      (
        await ok(
          call<Pulls.Stored>(R, owner, "POST", "/pulls", {
            title,
            body,
            head: { ref: title, oid: "b".repeat(40), repoId: repo.id },
            base: { ref: "main", oid: "a".repeat(40), repoId: repo.id },
          }),
        )
      ).issue.number;
    const add = async (number: number): Promise<number> =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        )
      ).item.itemId;
    const { fields, workflows } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    const status = fields.find((f) => f.name === "Status");
    const option = (name: string) =>
      status?.options.find((o) => o.name === name)?.id ?? "";
    const statusOf = async (itemId: number) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "GET", "/items/" + String(itemId)),
      );
      const v = item.values.find((x) => x.fieldId === status?.fieldId);
      return v?.kind === "option" ? v.optionId : null;
    };
    const flow = (kind: Projects.WorkflowKind) =>
      workflows.find((w) => w.kind === kind) ?? { number: 0 };
    // GitHub's: all four off until someone turns them on; the sub-issues one sets no Status.
    expect(
      workflows
        .filter((w) => w.number >= 6)
        .map((w) => [w.kind, w.enabled, w.optionId]),
    ).toEqual([
      ["code_review_approved", false, option("In Progress")],
      ["code_changes_requested", false, option("In Progress")],
      ["pull_request_linked", false, option("In Progress")],
      ["sub_issues_added", false, null],
    ]);
    const turn = (kind: Projects.WorkflowKind, patch: object) =>
      ok(
        call(P, owner, "PATCH", "/workflows/" + String(flow(kind).number), {
          enabled: true,
          optionId: null,
          ...patch,
        }),
      );
    const refused = await call(
      P,
      owner,
      "PATCH",
      "/workflows/" + String(flow("sub_issues_added").number),
      { enabled: true, optionId: option("Done") },
    );
    expect(refused.status).toBe(422);

    // Off, a sub-issue of an item isn't added.
    const plan = await openIssue("Plan the harbor");
    const planItem = await add(plan);
    const early = await openIssue("Measure the pier");
    await ok(
      call(R, owner, "POST", "/issues/" + String(plan) + "/sub_issues", {
        sub_issue_id: early,
      }),
    );
    await told();
    const itemNumbers = async () =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items?first=50"))
      ).page.rows.flatMap((i) => {
        const f = Projects.contentFacts(i.content);
        return f === undefined ? [] : [f.number];
      });
    expect(await itemNumbers()).not.toContain(early);

    await turn("pull_request_linked", {});
    await turn("code_changes_requested", { optionId: option("Todo") });
    await turn("code_review_approved", { optionId: option("Done") });
    await turn("sub_issues_added", {});

    // A pull request names the issue: the issue's item moves to In Progress.
    await openPull("harbor", "Fixes #" + String(plan));
    await told();
    expect(await statusOf(planItem)).toBe(option("In Progress"));

    // Changes asked for, then approved: the pull's item follows each verdict.
    const pull = await openPull("pier", "");
    const pullItem = await add(pull);
    const reviews = "/pulls/" + String(pull) + "/reviews";
    await ok(
      call(R, await sealOf(MEMBER), "POST", reviews, {
        event: "REQUEST_CHANGES",
        body: "The units are off",
      }),
    );
    await told();
    expect(await statusOf(pullItem)).toBe(option("Todo"));
    await ok(
      call(R, await sealOf(MEMBER), "POST", reviews, { event: "APPROVE" }),
    );
    await told();
    expect(await statusOf(pullItem)).toBe(option("Done"));
    // A comment is no verdict: moved back by hand, it stays.
    await ok(
      call(P, owner, "PATCH", "/items/" + String(pullItem), {
        values: [
          { fieldId: status?.fieldId, value: { optionId: option("Todo") } },
        ],
      }),
    );
    await ok(
      call(R, owner, "POST", reviews, { event: "COMMENT", body: "Thanks" }),
    );
    await told();
    expect(await statusOf(pullItem)).toBe(option("Todo"));

    // On, a new sub-issue of an item is added, as whoever turned it on; one of an issue elsewhere isn't.
    const child = await openIssue("Paint the pier");
    await ok(
      call(R, owner, "POST", "/issues/" + String(plan) + "/sub_issues", {
        sub_issue_id: child,
      }),
    );
    const loose = await openIssue("Not in the Project");
    const stray = await openIssue("Its sub-issue");
    await ok(
      call(R, owner, "POST", "/issues/" + String(loose) + "/sub_issues", {
        sub_issue_id: stray,
      }),
    );
    await told();
    const numbers = await itemNumbers();
    expect(numbers).toContain(child);
    expect(numbers).not.toContain(stray);
    expect(numbers).not.toContain(early);
  });

  it("keeps no copy of an issue's text: asked for it, it says what the issue says now, to who can read it", async () => {
    const owner = await sealOf(OWNER);
    // The member reads the organization's Project as its member, whichever tests ran before this one.
    await join(ORG, MEMBER).catch(() => undefined);
    const p = await makeProject(ORG, "projorg", OWNER, "Says it now");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Reworded",
        body: "The first wording",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    const { item: draft } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "A draft",
        body: "The draft's own text",
      }),
    );
    const texts = async (by: string, ...ids: number[]) =>
      call<Projects.ItemTexts>(
        P,
        by,
        "GET",
        "/items/texts?items=" + ids.join(","),
      );
    const stored = () =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ facts: string }>("SELECT facts FROM items ORDER BY item_id")
          .toArray()
          .map((r) => r.facts),
      );
    expect((await stored())[0]).not.toContain("The first wording");
    expect((await ok(texts(owner, item.itemId, draft.itemId))).texts).toEqual([
      { itemId: item.itemId, body: "The first wording" },
    ]);

    await ok(
      call(repoOf(repo.id), owner, "PATCH", "/issues/" + String(number), {
        body: "The second wording",
      }),
    );
    // Before the repository has told the Project anything.
    expect((await ok(texts(owner, item.itemId))).texts).toEqual([
      { itemId: item.itemId, body: "The second wording" },
    ]);
    await runDurableObjectAlarm(repoOf(repo.id));
    expect((await stored())[0]).not.toContain("wording");

    // A member reads the Project and not the private repository; a stranger reads neither.
    expect(
      await texts(await sealOf(MEMBER), item.itemId, draft.itemId),
    ).toEqual({ status: 200, body: { texts: [] } });
    expect((await texts(await sealOf(STRANGER), item.itemId)).status).toBe(404);
    // Nor is the issue in a member's chart, which says one item is left out.
    const drawn = await ok(
      call<Projects.Insights>(P, await sealOf(MEMBER), "GET", "/insights"),
    );
    expect([drawn.total, drawn.unread]).toEqual([1, 1]);

    // A token says what it says of the repository itself: without Issues, no issue's text.
    const token = async (scopes: Record<string, "read">) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          ...person(OWNER),
          token: {
            id: "texts",
            scopes: { organization_projects: "read", ...scopes },
            repos: "all",
            refs: null,
            paths: null,
            expiresAt: null,
            agentsOrg: null,
          },
        },
      });
    const held = async (scopes: Record<string, "read">) =>
      (await ok(texts(await token(scopes), item.itemId))).texts.length;
    expect([
      await held({}),
      await held({ pull_requests: "read" }),
      await held({ issues: "read" }),
    ]).toEqual([0, 0, 1]);
    // And a pull request's text takes Pull requests, as reading it does.
    await runInDurableObject(
      repoOf(repo.id),
      (_o, state: DurableObjectState) => {
        state.storage.sql.exec(
          "UPDATE issues SET is_pull = 1 WHERE number = ?",
          number,
        );
      },
    );
    expect([
      await held({ issues: "read" }),
      await held({ pull_requests: "read" }),
    ]).toEqual([0, 1]);
  });

  it("says which of a repository's numbers are its items, archived ones too, to who reads the repository", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Which are mine");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const numbers: number[] = [];
    for (const title of ["One", "Two", "Three"])
      numbers.push(
        (
          await ok(
            call<{ number: number }>(
              repoOf(repo.id),
              owner,
              "POST",
              "/issues",
              {
                title,
              },
            ),
          )
        ).number,
      );
    const [one, two, three] = numbers as [number, number, number];
    const added: number[] = [];
    for (const number of [one, three])
      added.push(
        (
          await ok(
            call<Projects.FramedItem>(P, owner, "POST", "/items", {
              repoId: repo.id,
              owner: "p4801",
              repo: repo.name,
              number,
            }),
          )
        ).item.itemId,
      );
    await ok(
      call(P, owner, "POST", "/archive", { items: [added[1]], archived: true }),
    );
    const contains = (by: string, query: string) =>
      call<Projects.Contains>(P, by, "GET", "/items/contains?" + query);
    const asked = `repoId=${String(repo.id)}&numbers=${String(three)},${String(two)},${String(one)},999`;
    expect(await contains(owner, asked)).toEqual({
      status: 200,
      body: { numbers: [one, three] },
    });
    // A number asked twice is answered once.
    expect(
      (
        await ok(
          contains(
            owner,
            `repoId=${String(repo.id)}&numbers=${String(one)},${String(one)}`,
          ),
        )
      ).numbers,
    ).toEqual([one]);
    expect(
      (await ok(contains(owner, "repoId=" + String(repo.id) + "&numbers=")))
        .numbers,
    ).toEqual([]);
    // Within the rows it declares: a batch's numbers, found by the index on (repo_id, number).
    const used = await rowsOf(P, () =>
      contains(
        owner,
        `repoId=${String(repo.id)}&numbers=${Array.from({ length: 50 }, (_, i) => i + 1).join(",")}`,
      ),
    );
    const most = declared(PROJECTS_ROUTES, "GET", "/items/contains");
    expect(used.read).toBeLessThanOrEqual(most.read);
    expect(used.written).toBe(0);

    // A stranger can't read the private Project; once it's public, they read it and not the private
    // repository, so nothing about its issues.
    const stranger = await sealOf(STRANGER);
    expect((await contains(stranger, asked)).status).toBe(404);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    expect(await contains(stranger, asked)).toEqual({
      status: 200,
      body: { numbers: [] },
    });

    // At most a batch's numbers, and only numbers.
    const many = Array.from({ length: 51 }, (_, i) => i + 1); // MAX_BATCH_ADD and one more
    for (const query of [
      `repoId=${String(repo.id)}&numbers=${many.join(",")}`,
      `repoId=${String(repo.id)}&numbers=1,x`,
      "numbers=1",
    ])
      expect((await contains(owner, query)).status).toBe(400);
  });

  it("draws GitHub's burn-up from each item's kept history: added, closed, reopened, deleted, filtered, and the past seeded", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Burn up");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const issue = async (title: string) =>
      (
        await ok(
          call<{ number: number }>(R, owner, "POST", "/issues", {
            title,
            body: "",
          }),
        )
      ).number;
    const add = async (number: number) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/items", {
            repoId: repo.id,
            owner: "p4801",
            repo: repo.name,
            number,
          }),
        )
      ).item.itemId;
    const told = async (number: number, change: Record<string, unknown>) => {
      await ok(call(R, owner, "PATCH", "/issues/" + String(number), change));
      await runDurableObjectAlarm(R);
    };
    const [na, nb, nc] = [await issue("A"), await issue("B"), await issue("C")];
    const [a, b, c] = [await add(na), await add(nb), await add(nc)];
    await ok(call(P, owner, "POST", "/drafts", { title: "D" }));
    await told(na, { state: "closed" });
    await told(nb, { state: "closed", stateReason: "not_planned" });
    // A change that isn't one of state keeps no row.
    await told(nc, { title: "C, renamed" });

    const read = (q = "") =>
      ok(call<Projects.Burnup>(P, owner, "GET", "/insights/burnup" + q));
    const today = await read();
    expect([today.chart.range, today.step, today.points.length]).toEqual([
      "2w",
      "day",
      15,
    ]);
    expect(today.points.at(-1)).toMatchObject({
      at: today.to,
      open: 2,
      completed: 1,
      notPlanned: 1,
      closed: 0,
    });
    expect([today.historyFrom, today.cut, today.total, today.unread]).toEqual([
      null,
      null,
      4,
      0,
    ]);
    const rowsOfItem = (itemId: number) =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ state: string; was: string | null }>(
            "SELECT state, was FROM item_states WHERE item_id = ? ORDER BY at",
            itemId,
          )
          .toArray(),
      );
    expect(await rowsOfItem(a)).toEqual([
      { state: "open", was: null },
      { state: "completed", was: "open" },
    ]);
    expect(await rowsOfItem(c)).toEqual([{ state: "open", was: null }]);

    // Spread over days: all added ten days ago, A completed five days ago, B not planned two.
    const DAY = 86_400_000;
    // Seeded, the past is from before the log (migration 0026): the walk reads it.
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      sql.exec("DELETE FROM state_log");
      sql.exec("UPDATE item_states SET logged = 0");
      sql.exec(
        "UPDATE item_states SET at = at - ? WHERE was IS NULL",
        10 * DAY,
      );
      sql.exec(
        "UPDATE item_states SET at = at - ? WHERE item_id = ? AND was IS NOT NULL",
        5 * DAY,
        a,
      );
      sql.exec(
        "UPDATE item_states SET at = at - ? WHERE item_id = ? AND was IS NOT NULL",
        2 * DAY,
        b,
      );
    });
    const spread = await read();
    const day = (ago: number) => {
      const point = spread.points[14 - ago];
      return point === undefined
        ? undefined
        : [point.open, point.completed, point.notPlanned, point.closed];
    };
    expect(day(11)).toEqual([0, 0, 0, 0]);
    expect(day(10)).toEqual([4, 0, 0, 0]);
    expect(day(6)).toEqual([4, 0, 0, 0]);
    expect(day(5)).toEqual([3, 1, 0, 0]);
    expect(day(2)).toEqual([2, 1, 1, 0]);
    expect(day(0)).toEqual([2, 1, 1, 0]);

    // Everything starts where the kept history does, though each item's own add reads as today.
    const max = await read("?range=max");
    expect([max.points.length, Math.round((max.to - max.from) / DAY)]).toEqual([
      11, 10,
    ]);
    expect(max.points[0]).toMatchObject({ open: 4, completed: 0 });
    // A custom range ends on its own last day, as the items stood then: A was done, B still open.
    const custom = (from: number | null, to: number | null) =>
      read(
        "?range=custom" +
          (from === null ? "" : "&from=" + String(spread.to - from * DAY)) +
          (to === null ? "" : "&to=" + String(spread.to - to * DAY)),
      );
    const past = await custom(7, 3);
    expect([past.points.length, past.to]).toEqual([5, spread.to - 3 * DAY]);
    expect(past.points[0]).toMatchObject({ open: 4, completed: 0 });
    expect(past.points.at(-1)).toMatchObject({
      open: 3,
      completed: 1,
      notPlanned: 0,
    });
    // One begun before the first item starts with it; one over before then has nothing in it.
    expect((await custom(4_000, null)).points.length).toBe(11);
    expect((await custom(30, 20)).points).toEqual([
      {
        at: spread.to - 20 * DAY,
        open: 0,
        completed: 0,
        notPlanned: 0,
        closed: 0,
      },
    ]);

    // A filter like a view's, on what the items are now: the draft left out.
    const issues = await read("?filter=is%3Aissue");
    expect(issues.total).toBe(3);
    expect(issues.points.at(-1)).toMatchObject({ open: 1 });
    expect(issues.points[4]).toMatchObject({ open: 3 });

    // Reopened, A's change is kept with the state it left; deleted, C and its history go.
    await told(na, { state: "open" });
    expect((await rowsOfItem(a)).map((r) => [r.state, r.was])).toEqual([
      ["open", null],
      ["completed", "open"],
      ["open", "completed"],
    ]);
    await ok(call(P, owner, "DELETE", "/items/" + String(c)));
    expect(await rowsOfItem(c)).toEqual([]);
    const after = await read();
    expect(after.points.at(-1)).toMatchObject({
      open: 2,
      completed: 0,
      notPlanned: 1,
    });
    expect(after.points[9]).toMatchObject({ open: 2, completed: 1 });

    // Everything: from the oldest item's add. A range it doesn't know is refused.
    expect((await read("?range=max")).points.at(-1)).toMatchObject({ open: 2 });
    for (const no of [
      "range=1y",
      "range=custom&from=x",
      "range=custom&from=2&to=1",
      "range=2w&from=1",
    ])
      expect(
        (await call(P, owner, "GET", "/insights/burnup?" + no)).status,
      ).toBe(400);

    // Its rows stay within what the route declares, warm.
    const used = await rowsOf(P, () => read("?range=3m"));
    expect(used.read).toBeLessThanOrEqual(
      declared(PROJECTS_ROUTES, "GET", "/insights/burnup").read,
    );
    expect(used.written).toBe(0);

    // One whose history began after its items did says when.
    expect((await read()).historyFrom).toBeNull();
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE project SET states_from = 5");
    });
    expect((await read()).historyFrom).toBe(5);
  });

  it("starts a burn-up with more changes than it reads at the oldest one read, whatever range is asked, and says so", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Busy");
    const P = projectOf(p.id);
    const add = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
        )
      ).item.itemId;
    const busy = await add("Busy");
    const quiet = await add("Quiet");
    const DAY = 86_400_000;
    const now = Date.now();
    const added = now - 100 * DAY;
    // Restored with its history: both added 100 days ago, though the items themselves say today. One
    // then closes and opens again `times` times, ten minutes apart.
    const history = (times: number) =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        const sql = state.storage.sql;
        // All from before the log (migration 0026), as a Project's history from before it is.
        sql.exec("DELETE FROM item_states");
        sql.exec("DELETE FROM state_log");
        for (const id of [busy, quiet])
          sql.exec(
            "INSERT INTO item_states (item_id, at, state, was) VALUES (?, ?, 'open', NULL)",
            id,
            added,
          );
        sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?) " +
            "INSERT INTO item_states (item_id, at, state, was) SELECT ?, ? + (i + 1) * 600000, " +
            "iif(i % 2 = 0, 'completed', 'open'), iif(i % 2 = 0, 'open', 'completed') FROM n",
          times,
          busy,
          added,
        );
      });
    const read = (query: string) =>
      ok(call<Projects.Burnup>(P, owner, "GET", "/insights/burnup?" + query));
    const asked =
      "range=custom&from=" + String(now - 120 * DAY) + "&to=" + String(now);

    await history(Projects.MAX_STATE_ROWS + 1000);
    // The oldest of the changes read: 1,000 after the first.
    const oldest = added + 1001 * 600_000;
    // Nothing logged: counting every item is cut as short, so nothing says otherwise.
    expect((await read("range=max&filter=Quiet")).wholeWithout).toBe(false);
    for (const query of [
      "range=max",
      asked,
      // Of one that never changed, its add is as far past the changes read.
      "range=max&filter=Quiet",
    ]) {
      const cut = await read(query);
      expect([query, cut.cut, cut.from]).toEqual([query, oldest, oldest]);
      expect(cut.points[0]?.at).toBeGreaterThanOrEqual(oldest);
    }
    // A range that starts after it isn't cut.
    const later = now - 20 * DAY;
    const recent = await read(
      "range=custom&from=" + String(later) + "&to=" + String(now),
    );
    expect([recent.cut, recent.from]).toEqual([null, later]);

    // As many changes as it reads, the two adds among them: every one, so nothing is cut.
    await history(Projects.MAX_STATE_ROWS - 2);
    for (const query of ["range=max", asked]) {
      const whole = await read(query);
      expect([query, whole.cut, whole.from]).toEqual([query, null, added]);
    }

    // An item with no history kept (a backup from before it was) starts the chart no earlier.
    await history(2);
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec(
        "DELETE FROM item_states WHERE item_id = ?",
        quiet,
      );
    });
    const bare = await read("range=max");
    expect([bare.cut, bare.from]).toEqual([null, added]);
  });

  it("draws every day of a burn-up from the log, past the changes the walk reads, with archived and deleted items out of every day", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Logged");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const { number } = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "First",
        body: "",
      }),
    );
    await ok(
      call(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    const DAY = 86_400_000;
    const now = Date.now();
    const start = now - 150 * DAY;
    // A history of adds, closes, reopens, archives, restores and deletes, some in the same millisecond:
    // the first 400 changes from before the log, then more than the walk reads, logged.
    const truth = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const [first] = ProjectsSql.selectLiveItems(sql);
        if (first === undefined || first.content.type !== "Issue")
          throw new Error("no issue");
        const facts = first.content.facts;
        let seed = 483;
        const rnd = (n: number) => {
          seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
          return Math.floor((seed / 2_147_483_648) * n);
        };
        // The issue added through the API is only a template: its add is logged today, and the log's
        // times only grow, so it goes, and the log with it, before a history from the past is made.
        ProjectsSql.deleteItem(sql, first.itemId);
        sql.exec("DELETE FROM state_log");
        sql.exec("DELETE FROM removed_tree");
        const items = new Map<
          number,
          { facts: Projects.ContentFacts; archived: boolean }
        >();
        let at = start;
        let k = 0;
        const add = () => {
          k += 1;
          const f = {
            ...facts,
            number: 10_000 + k,
            title: "Item " + String(k),
          };
          const id = ProjectsSql.insertItem(
            sql,
            ProjectsSql.takeItemId(sql),
            { type: "Issue", facts: f },
            first.creator,
            at,
          );
          items.set(id, { facts: f, archived: false });
        };
        for (let i = 0; i < 30; i += 1) add();
        const changes = (n: number) => {
          for (let c = 0; c < n; c += 1) {
            at += rnd(4) === 0 ? 0 : 1 + rnd(30 * 60_000);
            const ids = [...items.keys()];
            const id = ids[rnd(ids.length)] ?? 0;
            const item = items.get(id);
            if (item === undefined) continue;
            const roll = rnd(100);
            if (roll < 4) add();
            else if (roll < 9) {
              archiveOne(sql, id, item.archived ? null : at, at);
              item.archived = !item.archived;
            } else if (roll < 10 && ids.length > 5) {
              ProjectsSql.deleteItem(sql, id);
              items.delete(id);
            } else {
              const reason = ["completed", "not_planned"][rnd(2)] ?? null;
              const f: Projects.ContentFacts =
                item.facts.state === "open"
                  ? { ...item.facts, state: "closed", stateReason: reason }
                  : { ...item.facts, state: "open", stateReason: null };
              ProjectsSql.setFacts(sql, id, f, at);
              item.facts = f;
            }
          }
        };
        changes(400);
        sql.exec("DELETE FROM state_log");
        sql.exec("DELETE FROM removed_tree");
        sql.exec("UPDATE item_states SET logged = 0");
        at += DAY;
        changes(Projects.MAX_STATE_ROWS + 2_000);
        expect(at).toBeLessThan(now);
        // What each state held at a time, from every change kept of the items counted now.
        const live = new Set(
          sql
            .exec<{ item_id: number }>(
              "SELECT item_id FROM items WHERE archived_at IS NULL",
            )
            .toArray()
            .map((r) => r.item_id),
        );
        const rows = sql
          .exec<{ item_id: number; at: number; state: Projects.ItemState }>(
            "SELECT item_id, at, state FROM item_states ORDER BY at",
          )
          .toArray()
          .filter((r) => live.has(r.item_id));
        return {
          logged: sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM item_states WHERE logged = 1",
            )
            .one().n,
          rows,
        };
      },
    );
    expect(truth.logged).toBeGreaterThan(Projects.MAX_STATE_ROWS);
    const expected = (t: number) => {
      const held = new Map<number, Projects.ItemState>();
      for (const r of truth.rows) if (r.at <= t) held.set(r.item_id, r.state);
      const c = { open: 0, completed: 0, notPlanned: 0, closed: 0 };
      for (const s of held.values())
        c[s === "not_planned" ? "notPlanned" : s] += 1;
      return { at: t, ...c };
    };
    const read = (query: string) =>
      ok(call<Projects.Burnup>(P, owner, "GET", "/insights/burnup?" + query));
    for (const query of [
      "range=max",
      "range=custom&from=" + String(start - DAY) + "&to=" + String(now),
      "range=1m",
      "range=3m",
    ]) {
      const chart = await read(query);
      expect([query, chart.cut]).toEqual([query, null]);
      expect(chart.points.length).toBeGreaterThan(20);
      expect(chart.points).toEqual(chart.points.map((pt) => expected(pt.at)));
    }
    // A filter takes the walk, which reads too few of the changes: cut short, and said so, with
    // whether counting every item would show every day (it would: 400 changes from before the log).
    const filtered = await read("range=max&filter=is%3Aissue");
    expect([filtered.cut === null, filtered.wholeWithout]).toEqual([
      false,
      true,
    ]);
    expect((await read("range=max")).wholeWithout).toBe(false);

    // Within what the route declares.
    const used = await rowsOf(P, () => read("range=max"));
    expect(used.read).toBeLessThanOrEqual(
      declared(PROJECTS_ROUTES, "GET", "/insights/burnup").read,
    );
    expect(used.written).toBe(0);
  });

  it("archives in bulk within what's declared, the burn-up's tree written once for all of them", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Bulk");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const { number } = await ok(
      call<{ number: number }>(R, owner, "POST", "/issues", {
        title: "Template",
        body: "",
      }),
    );
    await ok(
      call(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    const DAY = 86_400_000;
    const now = Date.now();
    // 600 issues over the last 30 days, each added, closed and opened again: three logged changes.
    const ids = await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      const [first] = ProjectsSql.selectLiveItems(sql);
      if (first === undefined || first.content.type !== "Issue")
        throw new Error("no issue");
      const facts = first.content.facts;
      ProjectsSql.deleteItem(sql, first.itemId);
      sql.exec("DELETE FROM state_log");
      sql.exec("DELETE FROM removed_tree");
      const made: number[] = [];
      for (let k = 0; k < 600; k += 1) {
        const at = now - 30 * DAY + k * 4_000_000;
        const f = { ...facts, number: 20_000 + k, title: "Bulk " + String(k) };
        const id = ProjectsSql.insertItem(
          sql,
          ProjectsSql.takeItemId(sql),
          { type: "Issue", facts: f },
          first.creator,
          at,
        );
        ProjectsSql.setFacts(
          sql,
          id,
          { ...f, state: "closed", stateReason: "completed" },
          at + 60_000,
        );
        ProjectsSql.setFacts(sql, id, f, at + 120_000);
        made.push(id);
      }
      return made;
    });
    const hundred = await rowsOf(P, () =>
      ok(
        call(P, owner, "POST", "/archive", {
          items: ids.slice(0, 100),
          archived: true,
        }),
      ),
    );
    // An auto-archive pass of MAX_ARCHIVE_PASS, as archiveDue writes it.
    const pass = await rowsOf(P, () =>
      runInDurableObject(P, (_o, state: DurableObjectState) => {
        const sql = state.storage.sql;
        const tree: ProjectsSql.TreeChange[] = [];
        for (const id of ids.slice(100, 100 + Projects.MAX_ARCHIVE_PASS))
          ProjectsSql.setArchived(sql, id, now, now, tree);
        ProjectsSql.addToTree(sql, tree);
      }),
    );
    expect(hundred.read).toBeLessThanOrEqual(
      declared(PROJECTS_ROUTES, "POST", "/archive").read,
    );
    expect(hundred.written).toBeLessThanOrEqual(
      declared(PROJECTS_ROUTES, "POST", "/archive").written,
    );
    // Measured 5,999 read and 11,605 written: the items' rows, about 2,000, and the tree's, about 6.4
    // for each of the 1,500 changes once the levels they share are written once. Within what the
    // Project's alarm declares for each item a pass archives.
    const alarm = OBJECT_ROWS["ProjectDomain"]?.alarm;
    const each = alarm?.each;
    if (alarm === undefined || each === undefined)
      throw new Error("no alarm rows");
    expect(each.most).toBe(Projects.MAX_ARCHIVE_PASS);
    expect(pass.read).toBeLessThanOrEqual(alarm.read + each.read * each.most);
    expect(pass.written).toBeLessThanOrEqual(
      alarm.written + each.written * each.most,
    );
  });

  it("draws insights charts: counts or sums by a field, grouped and filtered; saved, changed and deleted", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Insights");
    const P = projectOf(p.id);
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const optionOf = (name: string) =>
      status?.options.find((o) => o.name === name)?.id;
    const { field: points } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const { field: size } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "S", color: "GREEN", description: "" },
          { name: "L", color: "RED", description: "" },
        ],
      }),
    );
    const sizeOf = (name: string) =>
      size.options.find((o) => o.name === name)?.id;
    const add = async (
      title: string,
      st: string | null,
      n: number,
      sz: string,
    ) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      await ok(
        call(P, owner, "PATCH", "/items/" + String(item.itemId), {
          values: [
            ...(st === null
              ? []
              : [
                  {
                    fieldId: status?.fieldId,
                    value: { optionId: optionOf(st) },
                  },
                ]),
            { fieldId: points.fieldId, value: { number: n } },
            { fieldId: size.fieldId, value: { optionId: sizeOf(sz) } },
          ],
        }),
      );
    };
    await add("one", "Todo", 1, "S");
    await add("two", "Todo", 2, "L");
    await add("three", "Done", 5, "L");
    await add("four", null, 3, "S");

    // Before any is saved: the default, items by Status; "No Status" only because an item has none.
    const first = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights"),
    );
    expect(first.charts).toEqual([]);
    expect(first.chart).toMatchObject({
      number: 0,
      layout: "column",
      xField: status?.fieldId,
    });
    expect(first.x.map((h) => h.name)).toEqual([
      "No Status",
      "Todo",
      "In Progress",
      "Done",
    ]);
    expect(first.values).toEqual([[1], [2], [0], [1]]);
    expect(first.total).toBe(4);

    // Unsaved: Points summed, grouped by Size, filtered.
    const q = new URLSearchParams({
      sumField: String(points.fieldId),
      groupField: String(size.fieldId),
      filter: "-status:Done",
    });
    const drawn = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights?" + q.toString()),
    );
    expect(drawn.groups.map((h) => h.name)).toEqual(["S", "L"]);
    expect(drawn.x.map((h) => h.name)).toEqual([
      "No Status",
      "Todo",
      "In Progress",
      "Done",
    ]);
    expect(drawn.values).toEqual([
      [3, 0],
      [1, 2],
      [0, 0],
      [0, 0],
    ]);
    expect(drawn.total).toBe(6);

    // Saved, changed, refused where a field can't go, deleted.
    const made = await ok(
      call<{ number: number }>(P, owner, "POST", "/charts", {
        name: "Points by size",
        kind: "field",
        layout: "stacked_column",
        xField: status?.fieldId,
        groupField: size.fieldId,
        sumField: points.fieldId,
        filter: null,
      }),
    );
    expect(made.number).toBe(1);
    const changed = {
      kind: "field",
      layout: "stacked_bar",
      xField: status?.fieldId,
      groupField: null,
      sumField: points.fieldId,
      filter: null,
    };
    await ok(call(P, owner, "PATCH", "/charts/1", changed));
    const saved = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights?chart=1"),
    );
    expect(saved.charts).toEqual([
      { number: 1, name: "Points by size", ...changed, measure: "sum" },
    ]);
    expect(saved.groups.map((h) => h.name)).toEqual(["Sum of Points"]);
    expect(saved.values).toEqual([[3], [3], [0], [5]]);
    // The Y-axis reads the field four ways (GitHub's Sum, Average, Minimum and Maximum).
    const read = async (measure: string): Promise<Projects.Insights> =>
      ok(
        call<Projects.Insights>(
          P,
          owner,
          "GET",
          "/insights?chart=1&measure=" + measure,
        ),
      );
    const [avg, min, max] = [
      await read("average"),
      await read("min"),
      await read("max"),
    ];
    expect([avg, min, max].map((r) => r.groups.map((h) => h.name))).toEqual([
      ["Average of Points"],
      ["Minimum of Points"],
      ["Maximum of Points"],
    ]);
    saved.values.forEach(([sum], i) => {
      const [a, lo, hi] = [avg, min, max].map((r) => r.values[i]?.[0]);
      // Where nothing has Points, a sum is 0 and an average, minimum or maximum is nothing.
      if (sum === 0) return expect([a, lo, hi]).toEqual([null, null, null]);
      expect(lo).toBeLessThanOrEqual(a ?? NaN);
      expect(a).toBeLessThanOrEqual(hi ?? NaN);
      expect(hi).toBeLessThanOrEqual(sum ?? NaN);
    });
    // Each X's total is measured over its items, never added up from the groups'.
    expect(avg.totals).toEqual(avg.values.map(([v]) => v));
    expect(saved.other).toBeNull();
    await ok(
      call(P, owner, "PATCH", "/charts/1", { ...changed, measure: "max" }),
    );
    const kept = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights?chart=1"),
    );
    expect([kept.chart.measure, kept.values]).toEqual(["max", max.values]);
    expect(
      (await call(P, owner, "GET", "/insights?chart=1&measure=median")).status,
    ).toBe(400);
    await ok(call(P, owner, "PATCH", "/charts/1", changed));
    // A saved filter holds until the query gives another; an empty one takes it off.
    await ok(
      call(P, owner, "PATCH", "/charts/1", {
        ...changed,
        filter: "-status:Done",
      }),
    );
    const filterOf = async (q: string): Promise<string | null> =>
      (await ok(call<Projects.Insights>(P, owner, "GET", "/insights" + q)))
        .chart.filter;
    expect([
      await filterOf("?chart=1"),
      await filterOf("?chart=1&filter=status:Done"),
      await filterOf("?chart=1&filter="),
    ]).toEqual(["-status:Done", "status:Done", null]);
    await ok(call(P, owner, "PATCH", "/charts/1", changed));
    const title = fields.find((f) => f.dataType === "TITLE");
    expect(
      (
        await call(P, owner, "POST", "/charts", {
          name: "x",
          kind: "field",
          layout: "bar",
          xField: title?.fieldId,
          groupField: null,
          sumField: null,
          filter: null,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call(P, owner, "PATCH", "/charts/1", {
          ...changed,
          sumField: size.fieldId,
        })
      ).status,
    ).toBe(422);
    // A deleted field falls back as the chart is read.
    await ok(call(P, owner, "DELETE", "/fields/" + String(points.fieldId)));
    const fell = await ok(
      call<Projects.Insights>(P, owner, "GET", "/insights?chart=1"),
    );
    expect(fell.chart.sumField).toBeNull();
    expect(fell.total).toBe(4);
    expect((await call(P, owner, "DELETE", "/charts/1")).status).toBe(204);
    expect((await call(P, owner, "GET", "/insights?chart=1")).status).toBe(404);
    expect(
      (
        await call(P, await sealOf(STRANGER), "POST", "/charts", {
          name: "theirs",
          kind: "field",
          layout: "bar",
          xField: status?.fieldId,
          groupField: null,
          sumField: null,
          filter: null,
        })
      ).status,
    ).toBe(404);
  });

  it("saves charts over time: items or a number by state, with their range and filter, and Time or a field along X by turns", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Over time");
    const P = projectOf(p.id);
    const { fields } = await ok(
      call<Projects.Framed>(P, owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const { field: points } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Points",
        dataType: "NUMBER",
      }),
    );
    const DAY = 86_400_000;
    const now = Date.now();
    const add = async (title: string, n: number | null) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      if (n !== null)
        await ok(
          call(P, owner, "PATCH", "/items/" + String(item.itemId), {
            values: [{ fieldId: points.fieldId, value: { number: n } }],
          }),
        );
      return item.itemId;
    };
    // Added ten days ago, and one three days ago: 0.1 and 0.2, then one of 5 and one with none.
    const early = [await add("one", 0.1), await add("two", 0.2)];
    await add("later", 5);
    await add("unsized", null);
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE item_states SET at = ?", now - 3 * DAY);
      for (const id of early)
        sql.exec(
          "UPDATE item_states SET at = ? WHERE item_id = ?",
          now - 10 * DAY,
          id,
        );
    });

    const overTime = {
      kind: "time",
      range: "1m",
      from: null,
      to: null,
      sumField: points.fieldId,
      filter: null,
    };
    const save = (body: Record<string, unknown>) =>
      call<{ number: number }>(P, owner, "POST", "/charts", body);
    expect((await ok(save({ name: "Points done", ...overTime }))).number).toBe(
      1,
    );
    const read = (query: string) =>
      ok(call<Projects.Burnup>(P, owner, "GET", "/insights" + query));

    // Opened as it was saved, through the same address as any saved chart.
    const opened = await read("?chart=1");
    expect(opened.chart).toEqual({
      number: 1,
      name: "Points done",
      ...overTime,
    });
    expect(opened.charts).toEqual([opened.chart]);
    expect(opened.points.length).toBe(31);
    const openOn = (b: Projects.Burnup, ago: number) =>
      b.points.at(-1 - ago)?.open;
    expect([openOn(opened, 12), openOn(opened, 5), openOn(opened, 0)]).toEqual([
      0, 0.3, 5.3,
    ]);

    // The query changes it without saving: its range, what's summed, its filter.
    const asked = await read(
      "/burnup?chart=1&range=2w&sumField=&filter=" +
        encodeURIComponent("no:points"),
    );
    expect(asked.chart).toEqual({
      ...opened.chart,
      range: "2w",
      sumField: null,
      filter: "no:points",
    });
    expect([asked.points.length, openOn(asked, 0)]).toEqual([15, 1]);
    expect((await read("?chart=1")).chart).toEqual(opened.chart);
    // The Project's own Burn up is there whatever is saved.
    expect((await read("/burnup")).chart).toMatchObject({
      number: 0,
      name: "Burn up",
      range: "2w",
      sumField: null,
    });

    // A custom range keeps its moments, either one left open.
    const custom = { ...overTime, range: "custom", from: now - 5 * DAY };
    await ok(call(P, owner, "PATCH", "/charts/1", custom));
    const since = await read("?chart=1");
    expect(since.chart).toMatchObject({ name: "Points done", ...custom });
    expect([since.from, openOn(since, 5)]).toEqual([now - 5 * DAY, 0.3]);
    await ok(call(P, owner, "PATCH", "/charts/1", { name: "Since launch" }));
    expect((await read("?chart=1")).chart).toMatchObject({
      name: "Since launch",
      ...custom,
    });

    // A custom range with neither day is everything, and kept as Max.
    await ok(call(P, owner, "PATCH", "/charts/1", { ...custom, from: null }));
    expect((await read("?chart=1")).chart).toMatchObject({
      range: "max",
      from: null,
      to: null,
    });
    await ok(call(P, owner, "PATCH", "/charts/1", custom));
    // A field put in Time's place draws its items by that field, and Time in a field's the other way.
    const byStatus = await ok(
      call<Projects.Insights>(
        P,
        owner,
        "GET",
        "/insights?chart=1&xField=" + String(status?.fieldId),
      ),
    );
    expect(byStatus.chart).toMatchObject({
      number: 1,
      kind: "field",
      layout: "column",
      sumField: points.fieldId,
    });
    expect(byStatus.total).toBeCloseTo(5.3);
    const field = {
      kind: "field",
      layout: "bar",
      xField: status?.fieldId,
      groupField: null,
      sumField: null,
      filter: "is:draft",
    };
    await ok(save({ name: "By status", ...field }));
    expect((await read("/burnup?chart=2")).chart).toEqual({
      number: 2,
      name: "By status",
      ...overTime,
      range: "2w",
      sumField: null,
      filter: "is:draft",
    });
    // With no chart named, the current chart is the first of a field, not one over time.
    expect((await read("")).chart).toMatchObject({ number: 2, ...field });
    // Saved from one kind to the other, nothing of the first is left.
    await ok(call(P, owner, "PATCH", "/charts/2", overTime));
    expect((await read("?chart=2")).chart).toMatchObject(overTime);
    await ok(call(P, owner, "PATCH", "/charts/2", field));
    expect((await read("?chart=2")).chart).toEqual({
      number: 2,
      name: "By status",
      ...field,
      measure: "sum",
    });

    for (const [want, no] of [
      [422, { ...overTime, sumField: status?.fieldId }],
      [400, { ...overTime, range: "1y" }],
      [400, { ...overTime, from: now }],
      [400, { ...overTime, range: "custom", from: now, to: now - DAY }],
      [400, { ...overTime, range: "custom", from: "yesterday" }],
      [400, { ...overTime, kind: "both" }],
      [422, { ...overTime, name: " " }],
    ] as const)
      expect([no, (await save({ name: "x", ...no })).status]).toEqual([
        no,
        want,
      ]);
    expect(
      (await call(P, owner, "GET", "/insights/burnup?chart=9")).status,
    ).toBe(404);
    // Its field deleted, it counts items.
    await ok(call(P, owner, "DELETE", "/fields/" + String(points.fieldId)));
    const fell = await read("?chart=1");
    expect([fell.chart.sumField, openOn(fell, 0)]).toEqual([null, 4]);

    const used = await rowsOf(P, () => read("?chart=1"));
    expect(used.read).toBeLessThanOrEqual(
      declared(PROJECTS_ROUTES, "GET", "/insights/burnup").read,
    );
  });

  it("duplicates a workflow with a filter of its own, and the narrower one's Status stays (#553)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Filtered workflows");
    const repo = await makeRepo(OWNER);
    const at = projectOf(p.id);
    const listed = await ok(
      call<Projects.FramedWorkflows>(at, owner, "GET", "/workflows"),
    );
    const status = listed.fields.find((f) => f.name === "Status");
    const option = (name: string) =>
      status?.options.find((o) => o.name === name)?.id ?? "";
    await ok(
      call(at, owner, "PATCH", "/workflows/1", {
        enabled: true,
        optionId: option("Todo"),
      }),
    );
    const copied = await ok(
      call<Projects.FramedWorkflows>(
        at,
        owner,
        "POST",
        "/workflows/1/duplicate",
      ),
    );
    const copy = copied.workflows.find((w) => w.number === 10);
    // Right after the one it came from.
    expect(copied.workflows.map((w) => w.number).slice(0, 2)).toEqual([1, 10]);
    expect(copy).toMatchObject({
      number: 10,
      kind: "item_added",
      name: "Item added to project (copy)",
      enabled: false,
      optionId: option("Todo"),
      filter: null,
      builtIn: false,
    });
    await ok(
      call(at, owner, "PATCH", "/workflows/10", {
        enabled: true,
        optionId: option("In Progress"),
        filter: 'label:"needs review"',
        name: "Needs review added",
      }),
    );
    const add = async (title: string, labels: string[]): Promise<unknown> => {
      const opened = await ok(
        call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
          title,
          body: "",
          labels,
        }),
      );
      const { item } = await ok(
        call<Projects.FramedItem>(at, owner, "POST", "/items", {
          repoId: repo.id,
          owner: "p4801",
          repo: repo.name,
          number: opened.number,
        }),
      );
      return item.values.find((v) => v.fieldId === status?.fieldId);
    };
    const holds = (name: string) => ({
      fieldId: status?.fieldId,
      kind: "option",
      optionId: option(name),
    });
    expect(await add("Reviewed", ["needs review"])).toEqual(
      holds("In Progress"),
    );
    expect(await add("Plain", [])).toEqual(holds("Todo"));
    // GitHub's own keep their names and stay; a workflow's filter names nobody as @me.
    for (const [path, method, body] of [
      ["/workflows/1", "PATCH", { name: "Mine" }],
      ["/workflows/1", "DELETE", undefined],
      ["/workflows/10", "PATCH", { filter: "assignee:@me" }],
      ["/workflows/9/duplicate", "POST", undefined],
    ] as const)
      expect((await call(at, owner, method, path, body)).status).toBe(422);
    const gone = await ok(
      call<Projects.FramedWorkflows>(at, owner, "DELETE", "/workflows/10"),
    );
    expect(gone.workflows.map((w) => w.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    // A deleted duplicate's number isn't given again: a form still naming 10 finds nothing.
    const again = await ok(
      call<Projects.FramedWorkflows>(
        at,
        owner,
        "POST",
        "/workflows/1/duplicate",
      ),
    );
    expect(again.workflows.map((w) => w.number).slice(0, 2)).toEqual([1, 11]);
    expect(
      (await call(at, owner, "PATCH", "/workflows/10", { enabled: true }))
        .status,
    ).toBe(404);
  });

  it("runs its workflows as set: Item added, closed and reopened set Status, or nothing when off", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Workflows");
    const repo = await makeRepo(OWNER);
    const listed = await ok(
      call<Projects.FramedWorkflows>(
        projectOf(p.id),
        owner,
        "GET",
        "/workflows",
      ),
    );
    // GitHub's defaults: closed and merged set Done; the rest, auto-close among them, are off.
    expect(listed.workflows.map((w) => [w.number, w.name, w.enabled])).toEqual([
      [1, "Item added to project", false],
      [2, "Item reopened", false],
      [3, "Item closed", true],
      [4, "Pull request merged", true],
      [5, "Auto-close issue", false],
      [6, "Code review approved", false],
      [7, "Code changes requested", false],
      [8, "Pull request linked to issue", false],
      [9, "Auto-add sub-issues to project", false],
    ]);
    const status = listed.fields.find((f) => f.name === "Status");
    const option = (name: string) =>
      status?.options.find((o) => o.name === name)?.id ?? "";
    expect(listed.workflows[2]?.optionId).toBe(option("Done"));
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/workflows/1", {
        enabled: true,
        optionId: option("In Progress"),
      }),
    );
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/workflows/2", { enabled: true }),
    );
    const off = await ok(
      call<Projects.FramedWorkflows>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/workflows/3",
        {
          enabled: false,
        },
      ),
    );
    expect(off.workflows.map((w) => w.enabled)).toEqual([
      true,
      true,
      false,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
    const refused = await call(
      projectOf(p.id),
      owner,
      "PATCH",
      "/workflows/1",
      {
        optionId: "nope",
      },
    );
    expect(refused.status).toBe(422);

    const opened = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Wire it",
        body: "",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number: opened.number,
      }),
    );
    const statusOf = async (): Promise<unknown> =>
      (
        await ok(
          call<Projects.FramedItem>(
            projectOf(p.id),
            owner,
            "GET",
            "/items/" + String(item.itemId),
          ),
        )
      ).item.values.find((v) => v.fieldId === status?.fieldId);
    const holds = (name: string) => ({
      fieldId: status?.fieldId,
      kind: "option",
      optionId: option(name),
    });
    expect(await statusOf()).toEqual(holds("In Progress"));
    // Its Repo heard the Status the workflow set.
    const members = await ok(
      call<{ rows: { status: unknown }[] }>(
        repoOf(repo.id),
        owner,
        "GET",
        "/project-items/" + String(opened.number),
      ),
    );
    expect(members.rows[0]?.status).toEqual({
      optionId: option("In Progress"),
      name: "In Progress",
    });
    const { item: draft } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Later",
      }),
    );
    expect(draft.values.find((v) => v.fieldId === status?.fieldId)).toEqual(
      holds("In Progress"),
    );

    // Item closed is off: Status stays. Reopened is on, with its default, In Progress.
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(item.itemId), {
        values: [
          { fieldId: status?.fieldId, value: { optionId: option("Todo") } },
        ],
      }),
    );
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        { state: "closed" },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    expect(await statusOf()).toEqual(holds("Todo"));
    await ok(
      call(
        repoOf(repo.id),
        owner,
        "PATCH",
        "/issues/" + String(opened.number),
        { state: "open" },
      ),
    );
    await runDurableObjectAlarm(repoOf(repo.id));
    expect(await statusOf()).toEqual(holds("In Progress"));
  });

  it("says when a card last moved: its Status really changed, or its issue closed or reopened, and nothing else", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Moves");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const { fields } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    const status = fields.find((f) => f.name === "Status");
    const fieldId = status?.fieldId ?? 0;
    const option = (name: string) => ({
      optionId: status?.options.find((o) => o.name === name)?.id ?? "",
    });
    const workflow = (number: number, patch: object) =>
      ok(call(P, owner, "PATCH", "/workflows/" + String(number), patch));
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Wire it",
        body: "",
      }),
    );
    // The Status an item is added with is where it starts, not a move.
    await workflow(1, { enabled: true, optionId: option("Todo").optionId });
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    expect(item.movedAt).toBeNull();
    const { item: other } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Other",
      }),
    );
    expect(other.movedAt).toBeNull();

    // Read by its id and in the page of items Home reads.
    const movedAt = async (): Promise<number | null> => {
      const one = await ok(
        call<Projects.FramedItem>(
          P,
          owner,
          "GET",
          "/items/" + String(item.itemId),
        ),
      );
      const list = await ok(
        call<Projects.FramedItems>(P, owner, "GET", "/items"),
      );
      const shown = list.page.rows.find((r) => r.itemId === item.itemId);
      expect(shown?.movedAt).toBe(one.item.movedAt);
      return one.item.movedAt;
    };
    let last: number | null = null;
    const moves = async (what: () => Promise<unknown>): Promise<void> => {
      await scheduler.wait(2);
      const from = Date.now();
      await what();
      const now = await movedAt();
      expect(now).toBeGreaterThanOrEqual(from);
      last = now;
    };
    const stays = async (what: () => Promise<unknown>): Promise<void> => {
      await scheduler.wait(2);
      await what();
      expect(await movedAt()).toBe(last);
    };
    const patch = (body: object) =>
      ok(call(P, owner, "PATCH", "/items/" + String(item.itemId), body));
    const set = (value: object | null) =>
      patch({ values: [{ fieldId, value }] });
    // The alarm may be running already, which leaves nothing to run here: until the message has gone.
    const told = async () => {
      const R = repoOf(repo.id);
      const waiting = () =>
        runInDurableObject(
          R,
          (_o, state: DurableObjectState) =>
            state.storage.sql
              .exec(
                "SELECT 1 FROM actor_queue WHERE type = 'project-items/facts'",
              )
              .toArray().length,
        );
      await runDurableObjectAlarm(R);
      await expect.poll(waiting, { timeout: 10_000 }).toBe(0);
    };
    const issue = async (state: "open" | "closed", reason?: string) => {
      await ok(
        call(repoOf(repo.id), owner, "PATCH", "/issues/" + String(number), {
          state,
          ...(reason === undefined ? {} : { state_reason: reason }),
        }),
      );
      await told();
    };

    await stays(() => set(option("Todo")));
    await moves(() => set(option("In Progress")));
    await stays(() => set(option("In Progress")));
    await moves(() => set(null));
    await stays(() => set(null));
    const paste = (value: object | null, was: object | null) =>
      ok(
        call(P, owner, "POST", "/items/values", {
          fieldId,
          sets: [{ itemId: item.itemId, value, was }],
        }),
      );
    await moves(() => paste(option("Todo"), null));

    // Another field, its place, the archive and its title aren't moves.
    const { field: words } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Words",
        dataType: "TEXT",
      }),
    );
    await stays(() =>
      patch({ values: [{ fieldId: words.fieldId, value: { text: "a" } }] }),
    );
    await stays(() => patch({ position: { after: other.itemId } }));
    await stays(() =>
      patch({ archived: true }).then(() => patch({ archived: false })),
    );
    await stays(async () => {
      await ok(
        call(repoOf(repo.id), owner, "PATCH", "/issues/" + String(number), {
          title: "Wire it up",
        }),
      );
      await told();
    });

    // Closing and reopening are, with no workflow to set a Status; one way of being closed for
    // another isn't.
    await workflow(3, { enabled: false });
    await moves(() => issue("closed"));
    await stays(() => issue("closed", "not_planned"));
    await moves(() => issue("open"));
    // A workflow's Status moves it as a person's does, by the same news.
    await workflow(3, { enabled: true });
    await moves(() => issue("closed"));

    // Deleting the option it holds takes its Status away, and nobody moved the work.
    await set(option("Todo"));
    last = await movedAt();
    await stays(async () => {
      await ok(
        call(P, owner, "PATCH", "/fields/" + String(fieldId), {
          options: status?.options.filter((o) => o.name !== "Todo"),
        }),
      );
      await runDurableObjectAlarm(P);
      const { item: now } = await ok(
        call<Projects.FramedItem>(
          P,
          owner,
          "GET",
          "/items/" + String(item.itemId),
        ),
      );
      expect(now.values.some((v) => v.fieldId === fieldId)).toBe(false);
    });

    // Someone who reads the Project and not the issue's repository isn't told when.
    await ok(
      call(P, owner, "PUT", "/collaborators", {
        collaborators: [
          { id: MEMBER, login: "p4802", type: "User", role: "read" },
        ],
      }),
    );
    const { item: hidden } = await ok(
      call<Projects.FramedItem>(
        P,
        await sealOf(MEMBER),
        "GET",
        "/items/" + String(item.itemId),
      ),
    );
    expect([hidden.content.type, hidden.movedAt]).toEqual(["Redacted", null]);
  });

  it("lists who has a role to its admins only, and sets what an organization's members get, audited", async () => {
    const owner = await sealOf(OWNER);
    const member = await sealOf(MEMBER);
    await join(ORG, MEMBER).catch(() => undefined);
    const p = await makeProject(ORG, "projorg", OWNER, "Access");
    const P = projectOf(p.id);
    const was = await ok(
      call<Projects.FramedAccess>(P, owner, "GET", "/access"),
    );
    expect(was.collaborators.map((c) => [c.person.id, c.role])).toEqual([
      [OWNER, "admin"],
    ]);
    for (const role of ["read", "write"] as const) {
      await ok(call(P, owner, "PUT", "/base-role", { role }));
      const seen = await ok(call<Projects.ProjectView>(P, member, "GET", "/"));
      expect(seen.role).toBe(role);
      expect((await call(P, member, "GET", "/access")).status).toBe(403);
      expect(
        (await call(P, member, "PUT", "/base-role", { role: "admin" })).status,
      ).toBe(403);
    }
    await ok(call(P, owner, "PUT", "/base-role", { role: "none" }));
    expect((await call(P, member, "GET", "/")).status).toBe(404);
    expect(
      (await call(P, owner, "PUT", "/base-role", { role: "owner" })).status,
    ).toBe(400);
    const entries = await runInDurableObject(
      P,
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM audit_log WHERE entry LIKE '%base-role%'",
          )
          .one().n,
    );
    expect(entries).toBeGreaterThanOrEqual(3);
    const mine = await makeProject(OWNER, "p4801", OWNER, "No members");
    expect(
      (
        await call(projectOf(mine.id), owner, "PUT", "/base-role", {
          role: "read",
        })
      ).status,
    ).toBe(422);
  });

  it("adds what opens or changes in a repository where an auto-add's filter takes it, once, as its person", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-add");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    const open = (title: string) =>
      ok(
        call<{ number: number }>(R, owner, "POST", "/issues", {
          title,
          body: "",
        }),
      );
    const before = await open("Here already");
    const add = {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      filter: "is:issue launch",
      enabled: true,
    };
    // A part that doesn't apply would add more than was meant, and @me is nobody.
    for (const filter of ["nosuch:thing", "assignee:@me"])
      expect(
        (
          await call(P, owner, "POST", "/workflows/auto-add", {
            ...add,
            filter,
          })
        ).status,
      ).toBe(422);
    const set = await ok(
      call<Projects.FramedWorkflows>(
        P,
        owner,
        "POST",
        "/workflows/auto-add",
        add,
      ),
    );
    expect(set.autoAdds).toMatchObject([
      {
        number: 1,
        repo: repo.name,
        filter: "is:issue launch",
        enabled: true,
        by: { id: OWNER },
      },
    ]);
    const { fields } = set;
    const status = fields.find((f) => f.name === "Status");
    await ok(call(P, owner, "PATCH", "/workflows/1", { enabled: true }));
    const held = async (): Promise<string[]> =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.map((i) =>
        "facts" in i.content ? i.content.facts.title : "",
      );
    const taken = await open("Plan the launch");
    const left = await open("Something else");
    await runDurableObjectAlarm(R);
    expect(await held()).toEqual(["Plan the launch"]);
    const listed = await ok(
      call<{ rows: { projectId: number; status: { name: string } | null }[] }>(
        R,
        owner,
        "GET",
        "/project-items/" + String(taken.number),
      ),
    );
    expect(listed.rows).toMatchObject([
      { projectId: p.id, status: { name: "Todo" } },
    ]);
    const { page } = await ok(
      call<Projects.FramedItems>(P, owner, "GET", "/items"),
    );
    expect(page.rows[0]?.creator.id).toBe(OWNER);
    expect(
      page.rows[0]?.values.some((v) => v.fieldId === status?.fieldId),
    ).toBe(true);

    // A change is offered again: one that now matches, and one here before; an item once only.
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(left.number), {
        title: "Launch party",
      }),
    );
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(before.number), {
        title: "Launch list",
      }),
    );
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(taken.number), {
        title: "Plan the launch day",
      }),
    );
    await runDurableObjectAlarm(R);
    expect((await held()).sort()).toEqual([
      "Launch list",
      "Launch party",
      "Plan the launch day",
    ]);

    // Off, the repository stops offering; deleted, it's gone.
    await ok(
      call(P, owner, "PATCH", "/workflows/auto-add/1", { enabled: false }),
    );
    const listening = () =>
      runInDurableObject(
        R,
        (_o, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM auto_add_projects")
            .one().n,
      );
    expect(await listening()).toBe(0);
    await open("Launch, missed");
    await runDurableObjectAlarm(R);
    expect((await held()).length).toBe(3);
    await ok(
      call(P, owner, "PATCH", "/workflows/auto-add/1", { enabled: true }),
    );
    expect(await listening()).toBe(1);
    const none = await ok(
      call<Projects.FramedWorkflows>(
        P,
        owner,
        "DELETE",
        "/workflows/auto-add/1",
      ),
    );
    expect(none.autoAdds).toEqual([]);
    expect(await listening()).toBe(0);
  });

  it("offers an issue again when the Project didn't answer, and not once the repository stopped offering (githost#858)", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-add, later");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    const R = repoOf(repo.id);
    await ok(
      call(P, owner, "POST", "/workflows/auto-add", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        filter: "is:issue",
        enabled: true,
      }),
    );
    const open = (title: string) =>
      ok(call(R, owner, "POST", "/issues", { title, body: "" }));
    let offers = 0;
    /** From here on the Project answers an offer, or it doesn't. */
    const answering = (answers: boolean) =>
      runInDurableObject(R, (o: RepoDomain) => {
        offers = 0;
        o.ports = undefined; // else portsOf answers with the last stand-in
        const ports = o.portsOf(reads(env.directory));
        o.ports = {
          ...ports,
          projectFacts: {
            ...ports.projectFacts,
            offer: (projectId, told) => {
              offers++;
              return answers
                ? ports.projectFacts.offer(projectId, told)
                : Promise.reject(new Error("the Project is away"));
            },
          },
        };
      });
    /** What waits is tried now; how many offers were made since the Project last changed. */
    const tried = async (): Promise<number> => {
      await runInDurableObject(R, async (o: RepoDomain, state) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL",
        );
        await o.alarm();
      });
      return offers;
    };
    const held = async (): Promise<string[]> =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.map((i) =>
        "facts" in i.content ? i.content.facts.title : "",
      );
    await answering(false);
    await open("Joins late");
    expect(await tried()).toBeGreaterThan(0);
    expect(await held()).toEqual([]);
    await answering(true);
    expect(await tried()).toBe(1);
    expect(await held()).toEqual(["Joins late"]);

    await answering(false);
    await open("Never offered again");
    expect(await tried()).toBeGreaterThan(0);
    await ok(
      call(P, owner, "PATCH", "/workflows/auto-add/1", { enabled: false }),
    );
    await answering(true);
    expect(await tried()).toBe(0);
    expect(await held()).toEqual(["Joins late"]);
  });

  it("sets an auto-add only for an admin who reads the repository, and names it only to its readers", async () => {
    const owner = await sealOf(OWNER);
    const stranger = await sealOf(STRANGER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-add, who");
    const P = projectOf(p.id);
    const repo = await makeRepo(OWNER);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const add = {
      repoId: repo.id,
      owner: "p4801",
      repo: repo.name,
      filter: "",
      enabled: true,
    };
    // A reader of the Project: not an admin.
    expect(
      (await call(P, stranger, "POST", "/workflows/auto-add", add)).status,
    ).toBe(403);
    expect(
      (
        await call(P, stranger, "PUT", "/workflows/auto-archive", {
          enabled: true,
          filter: "is:closed",
        })
      ).status,
    ).toBe(403);
    // An admin of their own Project who can't read the repository: refused by the repository.
    const theirs = await makeProject(STRANGER, "p4803", STRANGER, "Theirs");
    expect(
      (
        await call(
          projectOf(theirs.id),
          stranger,
          "POST",
          "/workflows/auto-add",
          add,
        )
      ).status,
    ).toBe(404);
    const listening = await runInDurableObject(
      repoOf(repo.id),
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM auto_add_projects")
          .one().n,
    );
    expect(listening).toBe(0);
    await ok(call(P, owner, "POST", "/workflows/auto-add", add));
    const seen = await ok(
      call<Projects.FramedWorkflows>(P, stranger, "GET", "/workflows"),
    );
    expect(seen.autoAdds).toEqual([]);
    // Nobody but a repository offers, and nobody but a Project listens.
    expect(
      (await call(P, owner, "PUT", "/items/offer", {})).status,
    ).toBeGreaterThanOrEqual(401);
    expect(
      (
        await call(
          repoOf(repo.id),
          owner,
          "PUT",
          "/project-items/auto/" + String(p.id),
        )
      ).status,
    ).toBeGreaterThanOrEqual(401);
  });

  it("archives by itself what its filter matches, from the alarm, and nothing when the filter no longer applies", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Auto-archive");
    const P = projectOf(p.id);
    const { field: size } = await ok(
      call<Projects.FramedField>(P, owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [{ name: "S", color: "GREEN" }],
      }),
    );
    const draft = async (title: string, small: boolean) => {
      const { item } = await ok(
        call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
      );
      if (small)
        await ok(
          call(P, owner, "PATCH", "/items/" + String(item.itemId), {
            values: [
              {
                fieldId: size.fieldId,
                value: { optionId: size.options[0]?.id },
              },
            ],
          }),
        );
    };
    await draft("small", true);
    await draft("big", false);
    const live = async (): Promise<number> =>
      (
        await ok(call<Projects.FramedItems>(P, owner, "GET", "/items"))
      ).page.rows.filter((i) => i.archivedAt === null).length;
    const first = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    expect(first.autoArchive).toEqual({
      enabled: false,
      filter: "is:closed updated:<@today-2w",
      updatedAt: null,
    });
    for (const filter of ["", "nosuch:thing", "assignee:@me"])
      expect(
        (
          await call(P, owner, "PUT", "/workflows/auto-archive", {
            enabled: true,
            filter,
          })
        ).status,
      ).toBe(422);
    await ok(
      call(P, owner, "PUT", "/workflows/auto-archive", {
        enabled: true,
        filter: "size:S",
      }),
    );
    await runDurableObjectAlarm(P);
    expect(await live()).toBe(1);
    const counted = await env.directory
      .prepare("SELECT items FROM projects WHERE id = ?")
      .bind(p.id)
      .first<{ items: number }>();
    expect(counted?.items).toBe(1);
    // Due again later, not at once.
    const nextAt = () =>
      runInDurableObject(
        P,
        (_o, state: DurableObjectState) =>
          state.storage.sql
            .exec<{ next_at: number }>("SELECT next_at FROM auto_archive")
            .one().next_at,
      );
    expect(await nextAt()).toBeGreaterThan(Date.now() + 60_000);
    // A change brings the next look to within a minute: what came to match goes then, not hours on.
    const { item: later } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Sized later",
      }),
    );
    expect(await nextAt()).toBeLessThanOrEqual(Date.now() + 60_000);
    await ok(
      call(P, owner, "PATCH", "/items/" + String(later.itemId), {
        values: [
          { fieldId: size.fieldId, value: { optionId: size.options[0]?.id } },
        ],
      }),
    );
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec(
        "UPDATE auto_archive SET next_at = next_at - 60000",
      );
    });
    await runDurableObjectAlarm(P);
    expect(await live()).toBe(1);
    // One restored stays, however often it looks, until the filter stops matching it; then it can go.
    const look = async () => {
      await runInDurableObject(P, (_o, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE auto_archive SET next_at = 0");
      });
      await runDurableObjectAlarm(P);
    };
    const gone = (
      await ok(
        call<Projects.FramedItems>(P, owner, "GET", "/items?archived=yes"),
      )
    ).page.rows[0];
    if (gone === undefined) throw new Error("nothing was archived");
    const item = "/items/" + String(gone.itemId);
    await ok(call(P, owner, "PATCH", item, { archived: false }));
    await look();
    await look();
    expect(await live()).toBe(2);
    await ok(
      call(P, owner, "PATCH", item, {
        values: [{ fieldId: size.fieldId, value: null }],
      }),
    );
    await look();
    expect(await live()).toBe(2);
    await ok(
      call(P, owner, "PATCH", item, {
        values: [
          { fieldId: size.fieldId, value: { optionId: size.options[0]?.id } },
        ],
      }),
    );
    await look();
    expect(await live()).toBe(1);
    // Its field deleted, the filter doesn't apply whole: nothing more goes.
    await ok(call(P, owner, "DELETE", "/fields/" + String(size.fieldId)));
    await runInDurableObject(P, (_o, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE auto_archive SET next_at = 0");
    });
    await runDurableObjectAlarm(P);
    expect(await nextAt()).toBeGreaterThan(Date.now());
    expect(await live()).toBe(1);
    // Off, no alarm is left for it.
    await ok(
      call(P, owner, "PUT", "/workflows/auto-archive", {
        enabled: false,
        filter: "is:closed",
      }),
    );
  });

  it("marks an organization's Project as a template, the directory too, and no person's", async () => {
    const owner = await sealOf(OWNER);
    const org = await makeProject(ORG, "projorg", OWNER, "Template");
    const marked = await ok(
      call<Projects.ProjectVal>(projectOf(org.id), owner, "PATCH", "/", {
        template: true,
      }),
    );
    expect(marked.template).toBe(true);
    const row = await env.directory
      .prepare("SELECT template FROM projects WHERE id = ?")
      .bind(org.id)
      .first<{ template: number }>();
    expect(row?.template).toBe(1);
    const mine = await makeProject(OWNER, "p4801", OWNER, "Mine");
    const refused = await call(projectOf(mine.id), owner, "PATCH", "/", {
      template: true,
    });
    expect(refused.status).toBe(422);
  });

  it("refuses a README written over one that has changed since, and keeps the one there", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Two writers");
    const write = (body: object) =>
      call<Projects.ProjectVal>(projectOf(p.id), owner, "PATCH", "/", body);
    await ok(write({ readme: "one", readmeWas: "" }));
    expect((await write({ readme: "two", readmeWas: "" })).status).toBe(409);
    const seen = await ok(
      call<Projects.ProjectView>(projectOf(p.id), owner, "GET", "/"),
    );
    expect(seen.project.readme).toBe("one");
    // Read as it is now, the same text already there, or not asked: each goes through.
    expect((await ok(write({ readme: "two", readmeWas: "one" }))).readme).toBe(
      "two",
    );
    await ok(write({ readme: "two", readmeWas: "one" }));
    expect((await ok(write({ readme: "three" }))).readme).toBe("three");
  });

  it("copies a Project: its fields, views, workflows and drafts, numbered by the new owner, as the caller", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Source");
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/", {
        shortDescription: "What ships",
        readme: "# Read me",
      }),
    );
    const { field: size } = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "S", color: "GREEN" },
          { name: "L", color: "RED" },
        ],
      }),
    );
    await ok(
      call(projectOf(p.id), owner, "POST", "/views", {
        name: "By size",
        layout: "board",
        verticalGroupBy: [size.fieldId],
      }),
    );
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/workflows/3", { enabled: false }),
    );
    const { item: d } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Carry me",
        body: "Along",
      }),
    );
    const large = size.options.find((o) => o.name === "L")?.id;
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(d.itemId), {
        values: [{ fieldId: size.fieldId, value: { optionId: large } }],
      }),
    );
    const made = await ok(
      call<Projects.ProjectVal>(projectOf(p.id), owner, "POST", "/copy", {
        ownerId: OWNER,
        ownerLogin: "p4801",
        title: "[COPY] Source",
        includeDrafts: true,
      }),
    );
    expect([
      made.title,
      made.number > p.number,
      made.shortDescription,
      made.readme,
    ]).toEqual(["[COPY] Source", true, "What ships", "# Read me"]);
    const views = await ok(
      call<{ views: Projects.ViewVal[]; fields: Projects.FieldVal[] }>(
        projectOf(made.id),
        owner,
        "GET",
        "/views",
      ),
    );
    const copied = views.fields.find((f) => f.name === "Size");
    expect(copied?.options.map((o) => [o.id, o.name])).toEqual(
      size.options.map((o) => [o.id, o.name]),
    );
    expect(
      views.views.map((v) => [v.name, v.layout, v.verticalGroupBy]),
    ).toEqual([
      ["View 1", "table", []],
      ["By size", "board", [copied?.fieldId]],
    ]);
    const flows = await ok(
      call<Projects.FramedWorkflows>(
        projectOf(made.id),
        owner,
        "GET",
        "/workflows",
      ),
    );
    expect(flows.workflows.find((w) => w.number === 3)?.enabled).toBe(false);
    const { page: items } = await ok(
      call<Projects.FramedItems>(projectOf(made.id), owner, "GET", "/items"),
    );
    expect(
      items.rows.map((i) => [
        i.content.type === "DraftIssue" ? i.content.draft.title : "",
        i.values.find((v) => v.fieldId === copied?.fieldId),
      ]),
    ).toEqual([
      [
        "Carry me",
        { fieldId: copied?.fieldId, kind: "option", optionId: large },
      ],
    ]);
    // A stranger can't make a Project where they're outside.
    const refused = await call(
      projectOf(p.id),
      await sealOf(STRANGER),
      "POST",
      "/copy",
      {
        ownerId: OWNER,
        ownerLogin: "p4801",
        title: "Mine now",
        includeDrafts: false,
      },
    );
    expect(refused.status).toBe(404);
  });

  it("converts a draft to an issue in a repository: the same item, its values kept", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Convert");
    const repo = await makeRepo(OWNER);
    const { item: draft, fields } = await ok(
      call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
        title: "Sketch the panel",
        body: "First notes.",
      }),
    );
    const status = fields.find((f) => f.name === "Status");
    const todo = status?.options.find((o) => o.name === "Todo")?.id;
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/items/" + String(draft.itemId), {
        values: [{ fieldId: status?.fieldId, value: { optionId: todo } }],
      }),
    );
    const to = { repoId: repo.id, owner: "p4801", repo: repo.name };
    const { item } = await ok(
      call<Projects.FramedItem>(
        projectOf(p.id),
        owner,
        "POST",
        "/items/" + String(draft.itemId) + "/convert",
        to,
      ),
    );
    expect(item.itemId).toBe(draft.itemId);
    if (item.content.type !== "Issue") throw new Error("not an issue");
    expect(item.content.facts.title).toBe("Sketch the panel");
    // Its text went to the issue, and the Project keeps none of it.
    expect(item.content.facts).not.toHaveProperty("body");
    expect(
      (
        await ok(
          call<Projects.ItemTexts>(
            projectOf(p.id),
            owner,
            "GET",
            "/items/texts?items=" + String(item.itemId),
          ),
        )
      ).texts,
    ).toEqual([{ itemId: item.itemId, body: "First notes." }]);
    expect(item.values.find((v) => v.fieldId === status?.fieldId)).toEqual({
      fieldId: status?.fieldId,
      kind: "option",
      optionId: todo,
    });
    const issue = await ok(
      call<{ title: string }>(
        repoOf(repo.id),
        owner,
        "GET",
        "/issues/" + String(item.content.facts.number),
      ),
    );
    expect(issue.title).toBe("Sketch the panel");
    // An issue isn't a draft: a second convert is refused.
    const again = await call(
      projectOf(p.id),
      owner,
      "POST",
      "/items/" + String(draft.itemId) + "/convert",
      to,
    );
    expect(again.status).toBe(422);
  });

  it("opens one issue for a draft whose convert stopped partway and was tried again", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Convert again");
    const repo = await makeRepo(OWNER);
    const [P, R] = [projectOf(p.id), repoOf(repo.id)];
    const { item: draft } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Once",
        body: "",
      }),
    );
    const convert = () =>
      call<Projects.FramedItem>(
        P,
        owner,
        "POST",
        "/items/" + String(draft.itemId) + "/convert",
        { repoId: repo.id, owner: "p4801", repo: repo.name },
      );
    const inRepo = (sql: string) =>
      runInDurableObject(R, (_o, state: DurableObjectState) => {
        state.storage.sql.exec(sql);
      });
    // The issue opens, and its repository can't record that it's in the Project.
    const stop = () =>
      inRepo(
        "CREATE TRIGGER stopped BEFORE INSERT ON project_items BEGIN SELECT RAISE(ABORT, 'stopped'); END",
      );
    await stop();
    expect((await convert()).status).toBe(500);
    const numbers = () =>
      runInDurableObject(R, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ number: number }>("SELECT number FROM issues ORDER BY number")
          .toArray()
          .map((r) => r.number),
      );
    expect(await numbers()).toEqual([1]);
    await inRepo("DROP TRIGGER stopped");
    const { item } = await ok(convert());
    expect(await numbers()).toEqual([1]);
    expect(Projects.contentFacts(item.content)?.number).toBe(1);
  });

  it("takes the membership routes only from a Project", async () => {
    const repo = await makeRepo(OWNER);
    expect(
      (
        await call(
          repoOf(repo.id),
          await sealOf(OWNER),
          "POST",
          "/project-items/1",
          {
            projectId: 1,
            itemId: 1,
          },
        )
      ).status,
    ).toBe(401);
  });
});

describe("a Project's views", () => {
  it("moves a view first, last or after another, and still does once many moves have used up the room between two", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Moved views");
    const P = projectOf(p.id);
    for (const name of ["Two", "Three", "Four"])
      await ok(call(P, owner, "POST", "/views", { name, layout: "table" }));
    const listed = async () =>
      (
        await ok(call<Projects.FramedViews>(P, owner, "GET", "/views"))
      ).views.map((v) => v.number);
    const stored = () =>
      runInDurableObject(P, (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ number: number }>(
            "SELECT number FROM views ORDER BY position, view_id",
          )
          .toArray()
          .map((r) => r.number),
      );
    let order = [1, 2, 3, 4];
    const move = async (number: number, after: number | null) => {
      await ok(call(P, owner, "PATCH", "/views/" + String(number), { after }));
      const rest = order.filter((n) => n !== number);
      const at = after === null ? 0 : rest.indexOf(after) + 1;
      order = [...rest.slice(0, at), number, ...rest.slice(at)];
      expect(await listed()).toEqual(order);
      expect(await stored()).toEqual(order);
    };
    await move(3, null);
    await move(1, 4);
    await move(2, 3);
    // Each goes between view 3 and the one just put there: half the room is left every time.
    for (let i = 0; i < 60; i++) await move(i % 2 === 0 ? 4 : 2, 3);
    await move(1, null);
  });

  it("starts with GitHub's View 1, and keeps tables, boards and roadmaps a writer makes", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Views");
    const listed = await ok(
      call<Projects.FramedViews>(projectOf(p.id), owner, "GET", "/views"),
    );
    const id = (name: string): number =>
      listed.fields.find((f) => f.name === name)?.fieldId ?? 0;
    expect(listed.views).toHaveLength(1);
    expect(listed.views[0]).toMatchObject({
      number: 1,
      name: "View 1",
      layout: "table",
      visibleFields: [id("Title"), id("Assignees"), id("Status")],
      verticalGroupBy: [],
    });
    // A board takes Status columns when none are named, as GitHub's does.
    const board = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Sprint Board",
        layout: "board",
        filter: "is:issue is:open label:sprint",
      }),
    );
    expect(board.view).toMatchObject({
      number: 2,
      layout: "board",
      filter: "is:issue is:open label:sprint",
      verticalGroupBy: [id("Status")],
    });
    const refused = async (body: unknown, path = "/views", method = "POST") =>
      (await call(projectOf(p.id), owner, method, path, body)).status;
    expect(
      await refused({ name: "x", layout: "table", groupBy: [id("Title")] }),
    ).toBe(422);
    expect(
      await refused({
        name: "x",
        layout: "table",
        groupBy: [id("Status"), id("Labels")],
      }),
    ).toBe(422);
    expect(
      await refused({
        name: "x",
        layout: "board",
        verticalGroupBy: [id("Labels")],
      }),
    ).toBe(422);
    expect(
      await refused({
        name: "x",
        layout: "roadmap",
        visibleFields: [id("Title")],
      }),
    ).toBe(422);
    expect(await refused({ name: "x", layout: "gantt" })).toBe(400);
    // githost's own settings: a roadmap's date fields, its slice and sums, a board's column limits.
    const date = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Due",
        dataType: "DATE",
      }),
    );
    const estimate = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Estimate",
        dataType: "NUMBER",
      }),
    );
    const roadmap = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Roadmap",
        layout: "roadmap",
      }),
    );
    expect(roadmap.view.visibleFields).toEqual([]);
    // A new view's headings show their counts (Field sum › Count, on at first).
    expect(roadmap.view.fieldSums).toEqual({ fields: [], count: true });
    const set = await ok(
      call<Projects.FramedView>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/views/" + String(roadmap.view.number),
        {
          sliceBy: id("Status"),
          fieldSums: { fields: [estimate.field.fieldId], count: true },
          roadmap: {
            startField: null,
            targetField: date.field.fieldId,
            zoom: "quarter",
            markers: [
              { kind: "milestone" },
              { kind: "date", fieldId: date.field.fieldId },
            ],
          },
        },
      ),
    );
    expect(set.view.sliceBy).toBe(id("Status"));
    expect(set.view.roadmap.zoom).toBe("quarter");
    expect(
      await refused(
        { fieldSums: { fields: [date.field.fieldId] } },
        "/views/" + String(roadmap.view.number),
        "PATCH",
      ),
    ).toBe(422);
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/2", {
        columns: { limits: { someOption: 5 }, hidden: ["none"] },
      }),
    );
    // A deleted field leaves every view it was in.
    await ok(
      call(
        projectOf(p.id),
        owner,
        "DELETE",
        "/fields/" + String(date.field.fieldId),
      ),
    );
    const after = await ok(
      call<Projects.FramedView>(
        projectOf(p.id),
        owner,
        "GET",
        "/views/" + String(roadmap.view.number),
      ),
    );
    expect(after.view.roadmap.targetField).toBeNull();
    expect(after.view.roadmap.markers).toEqual([{ kind: "milestone" }]);
    // A view made whole in one create (Duplicate, "Save as new view"): githost's settings too.
    const whole = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Copy",
        layout: "table",
        groupBy: [id("Status")],
        sliceBy: id("Status"),
        fieldSums: { fields: [estimate.field.fieldId], count: true },
        roadmap: { startField: null, targetField: null, zoom: "year" },
        columns: { limits: {}, hidden: ["none"] },
      }),
    );
    expect(whole.view).toMatchObject({
      groupBy: [id("Status")],
      sliceBy: id("Status"),
      fieldSums: { fields: [estimate.field.fieldId], count: true },
      columns: { hidden: ["none"] },
    });
    expect(whole.view.roadmap.zoom).toBe("year");
    // Reordered (updateProjectV2ViewPosition): after a view, or first; a patch without `after`
    // leaves the order, and a null slice on the wire clears it.
    const order = async () =>
      (
        await ok(
          call<Projects.FramedViews>(projectOf(p.id), owner, "GET", "/views"),
        )
      ).views.map((v) => v.number);
    const before = await order();
    const w = String(whole.view.number);
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + w, { after: null }),
    );
    expect(await order()).toEqual([whole.view.number, ...before.slice(0, -1)]);
    const first = before[0] ?? 0;
    const moved = await ok(
      call<Projects.FramedView>(
        projectOf(p.id),
        owner,
        "PATCH",
        "/views/" + w,
        {
          after: first,
          sliceBy: null,
        },
      ),
    );
    expect(moved.view.sliceBy).toBeNull();
    expect(await order()).toEqual([
      first,
      whole.view.number,
      ...before.slice(1, -1),
    ]);
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + w, { name: "Copied" }),
    );
    expect(await order()).toEqual([
      first,
      whole.view.number,
      ...before.slice(1, -1),
    ]);
    expect(await refused({ after: Number(w) }, "/views/" + w, "PATCH")).toBe(
      422,
    );
    expect(await refused({ after: 999 }, "/views/" + w, "PATCH")).toBe(422);
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/" + w));
    // Deleted, a number isn't reused; the last view stays.
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/2"));
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/3"));
    const again = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Again",
        layout: "table",
      }),
    );
    expect(again.view.number).toBe(5);
    await ok(call(projectOf(p.id), owner, "DELETE", "/views/5"));
    expect(
      (await call(projectOf(p.id), owner, "DELETE", "/views/1")).status,
    ).toBe(422);
    // Only a writer makes one.
    expect(
      (
        await call(projectOf(p.id), await sealOf(STRANGER), "POST", "/views", {
          name: "no",
          layout: "table",
        })
      ).status,
    ).toBeGreaterThanOrEqual(403);
  });
});

describe("a view's grid", () => {
  it("draws a board in one read: No Status first, each column paged and counted, filters and overrides applied", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Grid");
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(projectOf(p.id), owner, "POST", "/drafts", {
            title,
          }),
        )
      ).item.itemId;
    const ids = [];
    for (const t of [
      "Plan alpha",
      "Plan beta",
      "Ship gamma",
      "Ship delta",
      "Fix epsilon",
    ])
      ids.push(await draft(t));
    const { fields } = await ok(
      call<Projects.Framed>(projectOf(p.id), owner, "GET", "/fields"),
    );
    const status = fields.find((f) => f.name === "Status");
    const [todo, doing, done] = status?.options ?? [];
    const pri = await ok(
      call<Projects.FramedField>(projectOf(p.id), owner, "POST", "/fields", {
        name: "Priority",
        dataType: "SINGLE_SELECT",
        options: [
          { name: "High", color: "RED", description: "" },
          { name: "Low", color: "GRAY", description: "" },
        ],
      }),
    );
    const [high, low] = pri.field.options;
    const set = (
      item: number | undefined,
      fieldId: number | undefined,
      optionId: string | undefined,
    ) =>
      ok(
        call(projectOf(p.id), owner, "PATCH", "/items/" + String(item), {
          values: [{ fieldId, value: { optionId } }],
        }),
      );
    await set(ids[0], status?.fieldId, todo?.id);
    await set(ids[1], status?.fieldId, todo?.id);
    await set(ids[2], status?.fieldId, doing?.id);
    await set(ids[3], status?.fieldId, done?.id);
    await set(ids[0], pri.field.fieldId, high?.id);
    await set(ids[2], pri.field.fieldId, low?.id);
    const board = await ok(
      call<Projects.FramedView>(projectOf(p.id), owner, "POST", "/views", {
        name: "Board",
        layout: "board",
      }),
    );
    const n = String(board.view.number);
    const grid = (query: string) =>
      ok(
        call<Projects.Grid>(
          projectOf(p.id),
          owner,
          "GET",
          "/views/" + n + "/grid" + query,
        ),
      );
    const g = await grid("?perCell=1");
    expect(g.columns.map((c) => [c.name, c.count])).toEqual([
      ["No Status", 1],
      ["Todo", 2],
      ["In Progress", 1],
      ["Done", 1],
    ]);
    expect(g.manualOrder).toBe(true);
    expect(g.total).toBe(5);
    expect(g.groups).toHaveLength(1);
    const todoCell = g.groups[0]?.cells[1];
    expect([todoCell?.count, todoCell?.rows.map((r) => r.title)]).toEqual([
      2,
      ["Plan alpha"],
    ]);
    // "Load more": the cell's next page.
    const more = await grid(
      "?perCell=1&group=all&column=" +
        encodeURIComponent(todo?.id ?? "") +
        "&after=" +
        encodeURIComponent(todoCell?.after ?? ""),
    );
    expect(
      more.groups[0]?.cells.map((c) => c.rows.map((r) => r.title)),
    ).toEqual([["Plan beta"]]);
    // Unsaved overrides: a filter (free text, a field, a negation), a sort, swimlanes by Priority.
    const f = await grid(
      "?filter=" +
        encodeURIComponent("plan -status:done bogus:x") +
        "&groupBy=" +
        String(pri.field.fieldId) +
        "&sortBy=" +
        String(fields.find((x) => x.name === "Title")?.fieldId) +
        ":desc",
    );
    expect(f.filterErrors.map((e) => e.qualifier)).toEqual(["bogus:x"]);
    expect(f.manualOrder).toBe(false);
    expect(f.total).toBe(2);
    expect(f.groups.map((x) => [x.name, x.count])).toEqual([
      ["No Priority", 1],
      ["High", 1],
      ["Low", 0],
    ]);
    // Hidden columns are listed and counted, with no cell.
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + n, {
        columns: { limits: { [todo?.id ?? ""]: 3 }, hidden: ["none"] },
      }),
    );
    const h = await grid("");
    expect(h.columns.map((c) => [c.key === "none", c.hidden, c.limit])).toEqual(
      [
        [true, true, null],
        [false, false, 3],
        [false, false, null],
        [false, false, null],
      ],
    );
    expect(h.groups[0]?.cells).toHaveLength(3);
    // An unsaved layout: View 1, a saved table, drawn as a board gets Status's columns.
    const asBoard = await ok(
      call<Projects.Grid>(
        projectOf(p.id),
        owner,
        "GET",
        "/views/1/grid?layout=board",
      ),
    );
    expect([
      asBoard.applied.layout,
      asBoard.columns.map((c) => c.name),
    ]).toEqual(["board", ["No Status", "Todo", "In Progress", "Done"]]);
    // GitHub's view items: the saved filter, in order.
    await ok(
      call(projectOf(p.id), owner, "PATCH", "/views/" + n, { filter: "ship" }),
    );
    const items = await ok(
      call<Projects.FramedViewItems>(
        projectOf(p.id),
        owner,
        "GET",
        "/views/" + n + "/items?first=1",
      ),
    );
    // A page of the items looked at, Plan alpha, which doesn't match: none, a cursor, no count.
    expect([
      items.page.rows.length,
      items.page.after !== null,
      items.counted,
    ]).toEqual([0, true, false]);
    const matched = [];
    for (let after = items.page.after; after !== null;) {
      const next: Projects.FramedViewItems = await ok(
        call<Projects.FramedViewItems>(
          projectOf(p.id),
          owner,
          "GET",
          "/views/" + n + "/items?first=2&after=" + encodeURIComponent(after),
        ),
      );
      matched.push(
        ...next.page.rows.map((r) =>
          r.content.type === "DraftIssue" ? r.content.draft.title : "",
        ),
      );
      after = next.page.after;
    }
    expect(matched).toEqual(["Ship gamma", "Ship delta"]);
  });

  it("draws a roadmap in one read: bars from date and iteration fields, spans over a whole group, markers' dates", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4802", OWNER, "Roadmap");
    const P = projectOf(p.id);
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
        )
      ).item.itemId;
    const a = await draft("Alpha");
    const b = await draft("Beta");
    const c = await draft("Gamma");
    const field = async (body: object) =>
      (await ok(call<Projects.FramedField>(P, owner, "POST", "/fields", body)))
        .field;
    const start = await field({ name: "Start", dataType: "DATE" });
    const launch = await field({ name: "Launch", dataType: "DATE" });
    const sprint = await field({
      name: "Sprint",
      dataType: "ITERATION",
      iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
    });
    const [s1, s2] = sprint.iteration?.iterations ?? [];
    const set = (item: number, values: object[]) =>
      ok(call(P, owner, "PATCH", "/items/" + String(item), { values }));
    await set(a, [
      { fieldId: start.fieldId, value: { date: "2026-12-10" } },
      { fieldId: sprint.fieldId, value: { iterationId: s1?.id } },
      { fieldId: launch.fieldId, value: { date: "2026-12-20" } },
    ]);
    await set(b, [
      { fieldId: start.fieldId, value: { date: "2026-12-16" } },
      { fieldId: sprint.fieldId, value: { iterationId: s2?.id } },
    ]);
    const v = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Plan",
        layout: "roadmap",
      }),
    );
    const n = String(v.view.number);
    await ok(
      call(P, owner, "PATCH", "/views/" + n, {
        roadmap: {
          startField: start.fieldId,
          targetField: sprint.fieldId,
          zoom: "month",
          markers: [
            { kind: "iteration", fieldId: sprint.fieldId },
            { kind: "date", fieldId: launch.fieldId },
            { kind: "milestone" },
          ],
        },
      }),
    );
    const read = (query: string) =>
      ok(
        call<Projects.Roadmap>(
          P,
          owner,
          "GET",
          "/views/" + n + "/roadmap" + query,
        ),
      );
    const r = await read("?perCell=2");
    expect([r.role, r.views.map((x) => x.layout)]).toEqual([
      "admin",
      ["table", "roadmap"],
    ]);
    expect(r.applied.targetField).toBe(sprint.fieldId);
    expect(r.groups).toHaveLength(1);
    const g = r.groups[0];
    // The span runs from the earliest start to the last day of the latest sprint, over all three.
    expect([g?.count, g?.span]).toEqual([
      3,
      { start: "2026-12-10", target: "2027-01-10" },
    ]);
    expect(g?.rows.map((x) => [x.title, x.start, x.target])).toEqual([
      ["Alpha", { date: "2026-12-10" }, { iteration: s1 }],
      ["Beta", { date: "2026-12-16" }, { iteration: s2 }],
    ]);
    expect(g?.rows[0]?.dates).toEqual({
      [String(launch.fieldId)]: "2026-12-20",
    });
    expect(r.iterations.map((x) => [x.fieldId, x.iterations.length])).toEqual([
      [sprint.fieldId, 3],
    ]);
    // The group's next page: its one cell, "all".
    const more = await read(
      "?perCell=2&group=all&column=all&after=" +
        encodeURIComponent(g?.after ?? ""),
    );
    expect(more.groups[0]?.rows.map((x) => [x.itemId, x.start])).toEqual([
      [c, null],
    ]);
    // Unsaved markers: a milestone line only, so no iterations and no marker dates.
    const m = await read("?markers=milestone");
    expect([
      m.applied.markers,
      m.iterations.length,
      m.groups[0]?.rows[0]?.dates,
    ]).toEqual([[{ kind: "milestone" }], 1, {}]);
    const bad = await call(
      P,
      owner,
      "GET",
      "/views/" + n + "/roadmap?markers=date:" + String(sprint.fieldId),
    );
    expect(bad.status).toBe(422);
    // An unsaved target field, and one that can't be a bar's end.
    const o = await read("?targetField=" + String(launch.fieldId));
    expect(o.groups[0]?.span).toEqual({
      start: "2026-12-10",
      target: "2026-12-20",
    });
    const title = (
      await ok(call<Projects.Framed>(P, owner, "GET", "/fields"))
    ).fields.find((f) => f.name === "Title");
    const refused = await call(
      P,
      owner,
      "GET",
      "/views/" + n + "/roadmap?targetField=" + String(title?.fieldId),
    );
    expect(refused.status).toBe(422);
    // A view page: the roadmap for a saved roadmap, a grid when the query draws it as a table.
    const page = (query: string) =>
      ok(
        call<Projects.ViewPage>(
          P,
          owner,
          "GET",
          "/views/" + n + "/page" + query,
        ),
      );
    const asSaved = await page("?perCell=2");
    expect([
      asSaved.kind,
      asSaved.kind === "roadmap" ? asSaved.roadmap.groups[0]?.span : undefined,
    ]).toEqual(["roadmap", { start: "2026-12-10", target: "2027-01-10" }]);
    const asTable = await page("?layout=table&from=2026-12-01&to=2026-12-31");
    expect([
      asTable.kind,
      asTable.kind === "grid" ? asTable.grid.applied.layout : undefined,
    ]).toEqual(["grid", "table"]);
  });

  it("keeps the target a roadmap was drawing when only a start is chosen, tried or saved", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4804", OWNER, "Dates one at a time");
    const P = projectOf(p.id);
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/drafts", {
        title: "Pilot guide",
      }),
    );
    const field = async (name: string) =>
      (
        await ok(
          call<Projects.FramedField>(P, owner, "POST", "/fields", {
            name,
            dataType: "DATE",
          }),
        )
      ).field.fieldId;
    const target = await field("Target date");
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [{ fieldId: target, value: { date: "2026-12-20" } }],
      }),
    );
    const { view } = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Plan",
        layout: "roadmap",
      }),
    );
    const at = "/views/" + String(view.number);
    const drawn = async (query: string) => {
      const r = await ok(
        call<Projects.Roadmap>(P, owner, "GET", at + "/roadmap" + query),
      );
      return [
        r.applied.startField,
        r.applied.targetField,
        r.groups[0]?.rows[0]?.target,
      ];
    };
    const dated = { date: "2026-12-20" };
    expect(await drawn("")).toEqual([null, target, dated]);
    const start = await field("Start date");
    expect(await drawn("?startField=" + String(start))).toEqual([
      start,
      target,
      dated,
    ]);
    await ok(
      call(P, owner, "PATCH", at, {
        roadmap: {
          zoom: "month",
          startField: start,
          targetField: null,
          markers: [],
        },
      }),
    );
    expect(await drawn("")).toEqual([start, target, dated]);
  });

  it("slices a view by a field, counting each value under the filter, and sums its number fields per column, group and cell", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4803", OWNER, "Slices");
    const P = projectOf(p.id);
    const draft = async (title: string) =>
      (
        await ok(
          call<Projects.FramedItem>(P, owner, "POST", "/drafts", { title }),
        )
      ).item.itemId;
    const a = await draft("Alpha");
    const b = await draft("Beta");
    await draft("Gamma");
    const field = async (body: object) =>
      (await ok(call<Projects.FramedField>(P, owner, "POST", "/fields", body)))
        .field;
    const points = await field({ name: "Points", dataType: "NUMBER" });
    const sprint = await field({
      name: "Sprint",
      dataType: "ITERATION",
      iteration: { startDate: "2026-12-14", duration: 14, iterations: [] },
    });
    const [s1] = sprint.iteration?.iterations ?? [];
    const set = (item: number, values: object[]) =>
      ok(call(P, owner, "PATCH", "/items/" + String(item), { values }));
    await set(a, [
      { fieldId: points.fieldId, value: { number: 3 } },
      { fieldId: sprint.fieldId, value: { iterationId: s1?.id } },
    ]);
    await set(b, [
      { fieldId: points.fieldId, value: { number: 5 } },
      { fieldId: sprint.fieldId, value: { iterationId: s1?.id } },
    ]);
    const v = await ok(
      call<Projects.FramedView>(P, owner, "POST", "/views", {
        name: "Sprint board",
        layout: "board",
      }),
    );
    const n = String(v.view.number);
    const grid = (query: string) =>
      ok(call<Projects.Grid>(P, owner, "GET", "/views/" + n + "/grid" + query));
    // No slice and no sums until the view asks.
    const plain = await grid("");
    expect([
      plain.slice,
      plain.groups[0]?.sums,
      plain.columns[0]?.sums,
    ]).toEqual([null, null, null]);
    // An unsaved slice and sums answer as saved ones would, and the view keeps neither.
    const unsaved = await grid(
      `?sliceBy=${String(sprint.fieldId)}&fieldSums=count,${String(points.fieldId)}`,
    );
    expect([unsaved.slice?.field, unsaved.groups[0]?.sums]).toEqual([
      sprint.fieldId,
      { count: 3, fields: { [String(points.fieldId)]: 8 } },
    ]);
    // A new view counts, and sums no field (SUMS_DEFAULT); the unsaved sums leave it so.
    expect([unsaved.view.sliceBy, unsaved.view.fieldSums]).toEqual([
      null,
      Projects.SUMS_DEFAULT,
    ]);
    // An unsaved field's values come with the rows, and only those asked for; the view keeps its own.
    const carried = (g: Projects.Grid) => [
      ...new Set(
        g.groups.flatMap((x) =>
          x.cells.flatMap((c) =>
            c.rows.flatMap((r) => r.values.map((v) => v.fieldId)),
          ),
        ),
      ),
    ];
    expect(carried(plain)).toEqual([]);
    const shown = await grid(`?visibleFields=${String(points.fieldId)}`);
    expect(carried(shown)).toEqual([points.fieldId]);
    expect(shown.view.visibleFields).toEqual(plain.view.visibleFields);
    await ok(
      call(P, owner, "PATCH", "/views/" + n, {
        sliceBy: sprint.fieldId,
        fieldSums: { fields: [points.fieldId], count: true },
      }),
    );
    const all = await grid("");
    expect(
      all.slice?.values.map((x) => [
        x.key === "none" ? "none" : x.name,
        x.count,
      ]),
    ).toEqual([
      ["none", 1],
      [s1?.title, 2],
      [sprint.iteration?.iterations[1]?.title, 0],
      [sprint.iteration?.iterations[2]?.title, 0],
    ]);
    expect([all.slice?.applied, all.total]).toEqual([null, 3]);
    const pts = String(points.fieldId);
    expect(all.groups[0]?.sums).toEqual({ count: 3, fields: { [pts]: 8 } });
    // Every item is in "No Status": its column and cell sum the same.
    expect(all.columns[0]?.sums).toEqual({ count: 3, fields: { [pts]: 8 } });
    expect(all.groups[0]?.cells[0]?.sums).toEqual({
      count: 3,
      fields: { [pts]: 8 },
    });
    // An address can turn the view's own off.
    const off = await grid("?sliceBy=&fieldSums=");
    expect([off.slice, off.groups[0]?.sums]).toEqual([null, null]);
    // The slice picks a value: counts stay the filter's, totals and sums are the slice's.
    const one = await grid("?slice=" + encodeURIComponent(s1?.id ?? ""));
    expect([
      one.slice?.applied,
      one.total,
      one.slice?.values[1]?.count,
    ]).toEqual([s1?.id, 2, 2]);
    expect(one.groups[0]?.sums).toEqual({ count: 2, fields: { [pts]: 8 } });
    const none = await grid(
      "?slice=none&filter=" + encodeURIComponent("-title:Gamma"),
    );
    expect([none.total, none.slice?.values[0]?.count]).toEqual([0, 0]);
  });
});

describe("a Project's admins (githost#133)", () => {
  /** An agent `ORG` owns, its grant as auth replicates it, and a seal for it made by `maker`. */
  async function orgAgent(
    id: number,
    maker: number,
    role: "read" | "write" | "admin" = "write",
  ): Promise<
    (
      stopped?: { at: number; by: string },
      token?: Principal["token"],
    ) => Promise<string>
  > {
    await fromAuth(ORG, "/replication/deliver", "replication", {
      stream: { kind: "account", id },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: id,
          login: "a" + String(id),
          kind: "Bot",
          ownerId: ORG,
          name: "",
        },
        {
          type: "account/standing",
          seq: 2,
          at: 0,
          accountId: id,
          version: 0,
          state: "live",
          stopped: null,
          given: { role, repos: "all" },
        },
        { type: "account/chain", seq: 3, at: 0, accountId: id, chain: [maker] },
      ],
    });
    // What it's made with is given it as a row of its own, from the Tenant's queue, whose alarm may
    // already be running: then this call finds none to run, and the row comes a moment later.
    await expect
      .poll(async () => {
        await runDurableObjectAlarm(tenantOf(ORG));
        return runInDurableObject(
          tenantOf(ORG),
          (_o, state: DurableObjectState) =>
            state.storage.sql
              .exec("SELECT 1 FROM agent_all WHERE account_id = ?", id)
              .toArray().length,
        );
      })
      .toBe(1);
    return (stopped, token = null) =>
      testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: {
          kind: "agent",
          id,
          login: "a" + String(id),
          owner: ORG,
          chain: [maker],
          token,
          session: null,
          credential: { kind: "signed-in" },
          grantVersion: 0,
          ...(stopped === undefined ? {} : { stopped }),
        },
      });
  }

  const rename = async (pid: number, token: string): Promise<number> =>
    (
      await call(projectOf(pid), token, "PATCH", "/", {
        title: "Renamed " + String(Date.now()),
      })
    ).status;

  /** The Project's own audit log, oldest first. */
  const auditOf = (pid: number): Promise<Audit.Entry[]> =>
    runInDurableObject(
      projectOf(pid),
      (_o, state: DurableObjectState): Audit.Entry[] =>
        state.storage.sql
          .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
          .toArray()
          // Written by the audit_entry trigger from an Act and a Def.
          .map((r) => JSON.parse(r.entry) as Audit.Entry),
    );

  it("leaves assigning to who may in the repository, whatever they may do in the Project", async () => {
    const p = await makeProject(ORG, "projorg", OWNER, "Not theirs");
    const repo = await makeRepo(ORG);
    const owner = await sealOf(OWNER);
    const P = projectOf(p.id);
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Only its people assign this",
        body: "",
      }),
    );
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "projorg",
        repo: repo.name,
        number,
      }),
    );
    // It writes the Project and reads the repository's issues, and its role writes none of them.
    const seal = await orgAgent(2 ** 40 + 4821, OWNER, "read");
    const tried = await call(
      P,
      await seal(),
      "PATCH",
      "/items/" + String(item.itemId),
      {
        values: [],
        assignees: { add: [OWNER], remove: [] },
      },
    );
    expect(tried.status).toBe(403);
    const now = await ok(
      call<{ assignees: number[] }>(
        repoOf(repo.id),
        owner,
        "GET",
        "/issues/" + String(number),
      ),
    );
    expect(now.assignees).toEqual([]);
  });

  it("makes an agent that creates one its admin, recorded, and its stop still stops it", async () => {
    const WRITER = 2 ** 40 + 4811;
    const seal = await orgAgent(WRITER, OWNER);
    const made = await ok(
      call<Projects.ProjectVal>(
        tenantOf(ORG),
        await seal(),
        "POST",
        "/projects",
        {
          title: "The program's",
          ownerLogin: "projorg",
        },
      ),
    );
    // Admin: it renames it, shares it, and links nothing it can't write.
    expect(await rename(made.id, await seal())).toBe(200);
    const shared = await ok(
      call<Projects.FramedCollaborators>(
        projectOf(made.id),
        await seal(),
        "PUT",
        "/collaborators",
        {
          collaborators: [
            { id: STRANGER, login: "p4803", type: "User", role: "read" },
          ],
        },
      ),
    );
    expect(shared.collaborators.map((c) => [c.person.id, c.role])).toEqual([
      [WRITER, "admin"],
      [STRANGER, "read"],
    ]);
    // Each role given is an entry: the creator's as the Project was made, then the share, by the agent.
    const entries = await auditOf(made.id);
    expect(
      entries.map((e) => [
        e.what,
        e.who?.id,
        e.on.kind,
        e.after?.["role"],
        e.from?.why ?? null,
      ]),
    ).toEqual([
      ["role", WRITER, "project", "admin", "project-made"],
      ["role", STRANGER, "project", "read", null],
    ]);
    expect(entries[1]?.by?.id).toBe(WRITER);
    // Copied to the owner's Tenant, where the organization's audit log reads it.
    await runDurableObjectAlarm(projectOf(made.id));
    const log = await ok(
      call<{
        entries: {
          entry: { on: { kind: string; id: number } };
          projects: { id: number; name: string }[];
        }[];
      }>(tenantOf(ORG), await sealOf(OWNER), "GET", "/audit?what=role"),
    );
    const onIt = log.entries.filter(
      (l) => l.entry.on.kind === "project" && l.entry.on.id === made.id,
    );
    expect(onIt.length).toBe(2);
    // Each names the Project by its title as now (renamed above), read in the page's one directory read.
    expect(
      onIt.map((l) => l.projects.map((n) => [n.id, /^Renamed /.test(n.name)])),
    ).toEqual([[[made.id, true]], [[made.id, true]]]);
    // Stopped, its admin acts are refused like any write of a stopped agent.
    const stopped = await seal({ at: Date.now(), by: "p4801" });
    expect(await rename(made.id, stopped)).toBe(403);
  });

  it("makes the org's admins admins of every Project in it, an agent only when its people are owners", async () => {
    const p = await makeProject(ORG, "projorg", OWNER, "Everyone's");
    const share = async (token: string) =>
      (
        await call(projectOf(p.id), token, "PUT", "/collaborators", {
          collaborators: [
            { id: STRANGER, login: "p4803", type: "User", role: "read" },
          ],
        })
      ).status;
    // Made by an owner, an administrator of all the org's repositories: an admin.
    const admin = await orgAgent(2 ** 40 + 4812, OWNER, "admin");
    expect(await share(await admin())).toBe(200);
    // The same role, made by a member: a member, so it writes items but isn't an admin.
    const members = await orgAgent(2 ** 40 + 4813, MEMBER, "admin");
    expect(await share(await members())).toBe(403);
    // On a token that only reads Projects: not an admin either.
    const reads = await admin(undefined, {
      id: "t-reads",
      scopes: { administration: "write", organization_projects: "read" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    });
    expect(await share(reads)).toBe(403);
  });

  it("deletes a retired agent's role as the list next changes, hides a revoked one's until it's restored, and gives neither one (githost#134)", async () => {
    const MAKER = 2 ** 40 + 4815;
    const OTHER = 2 ** 40 + 4816;
    const seal = await orgAgent(MAKER, OWNER);
    const made = await ok(
      call<Projects.ProjectVal>(
        tenantOf(ORG),
        await seal(),
        "POST",
        "/projects",
        { title: "Made by one retired since", ownerLogin: "projorg" },
      ),
    );
    await ok(
      call(projectOf(made.id), await sealOf(OWNER), "PUT", "/collaborators", {
        collaborators: [
          { id: OTHER, login: "a" + String(OTHER), type: "Bot", role: "write" },
        ],
      }),
    );
    // As auth's saga copies it to the directory: MAKER retired, OTHER revoked.
    await env.directory
      .prepare(
        "INSERT INTO agents (id, owner_id, name, name_lc, retired_at, revoked) VALUES (?, ?, ?, ?, ?, 0), (?, ?, ?, ?, NULL, 1)",
      )
      .bind(
        MAKER,
        ORG,
        "maker",
        "maker",
        Date.now(),
        OTHER,
        ORG,
        "other",
        "other",
      )
      .run();
    const put = async (collaborators: unknown[]) =>
      call<Projects.FramedCollaborators>(
        projectOf(made.id),
        await sealOf(OWNER),
        "PUT",
        "/collaborators",
        { collaborators },
      );
    // Neither is on the Manage access page, nor in what a base role's or a team's change answers.
    const shown = async (method: string, path: string, body?: unknown) =>
      (
        await ok(
          call<Projects.FramedCollaborators>(
            projectOf(made.id),
            await sealOf(OWNER),
            method,
            path,
            body,
          ),
        )
      ).collaborators.map((c) => c.person.id);
    expect(await shown("GET", "/access")).toEqual([]);
    expect(await shown("PUT", "/base-role", { role: "read" })).toEqual([]);
    expect(await shown("PUT", "/collaborators/teams", { teams: [] })).toEqual(
      [],
    );
    // Giving one a role is refused, and nothing changes.
    expect(
      (
        await put([
          { id: MAKER, login: "a" + String(MAKER), type: "Bot", role: "read" },
        ])
      ).status,
    ).toBe(422);
    // The next change deletes the retired one's, an act by nobody saying why, and hides the revoked one's.
    const after = await ok(
      put([{ id: STRANGER, login: "p4803", type: "User", role: "read" }]),
    );
    expect(after.collaborators.map((c) => c.person.id)).toEqual([STRANGER]);
    const swept = (await auditOf(made.id)).filter(
      (e) => e.after === null && e.on.kind === "project",
    );
    expect(swept.map((e) => [e.who?.id, e.by, e.from?.why])).toEqual([
      [MAKER, null, "agent-retired"],
    ]);
    // Restored, the revoked one has the role it had.
    await env.directory
      .prepare("UPDATE agents SET revoked = 0 WHERE id = ?")
      .bind(OTHER)
      .run();
    expect((await shown("GET", "/access")).sort((a, b) => a - b)).toEqual([
      STRANGER,
      OTHER,
    ]);
    const restored = await ok(
      put([{ id: STRANGER, login: "p4803", type: "User", role: "write" }]),
    );
    expect(
      restored.collaborators
        .map((c) => [c.person.id, c.role])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [STRANGER, "write"],
      [OTHER, "write"],
    ]);
  });

  it("links a repository only for an admin who writes it", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Links");
    const repo = await makeRepo(OWNER);
    // STRANGER is the Project's admin too, and reads the repository only.
    await ok(
      call(projectOf(p.id), await sealOf(OWNER), "PUT", "/collaborators", {
        collaborators: [
          { id: STRANGER, login: "p4803", type: "User", role: "admin" },
        ],
      }),
    );
    const link = async (id: number) =>
      (
        await call(
          projectOf(p.id),
          await sealOf(id),
          "PUT",
          "/links/" + String(repo.id),
        )
      ).status;
    // Not reading it, it's not there for them.
    expect(await link(STRANGER)).toBe(404);
    const invited = await ok(
      call(tenantOf(OWNER), await sealOf(OWNER), "POST", "/reach/invitations", {
        kind: "repo",
        repoId: repo.id,
        inviteeId: STRANGER,
        role: "read",
      }),
    );
    await ok(
      call(
        tenantOf(OWNER),
        await sealOf(STRANGER),
        "POST",
        "/reach/invitations/" +
          String(Reflect.get(Object(invited), "inviteId")) +
          "/accept",
      ),
    );
    // Reading it isn't enough: linking takes write on it.
    expect(await link(STRANGER)).toBe(403);
    // Its owner writes it, and links it.
    expect(await link(OWNER)).toBe(204);
  });
});

describe("what the lists of Projects have", () => {
  /** The directory refusing every change of this Project's row, until `back`. */
  const away = async (id: number) => {
    const name = "away_" + String(id);
    await env.directory
      .prepare(
        `CREATE TRIGGER ${name} BEFORE UPDATE ON projects WHEN new.id = ${String(id)} BEGIN SELECT RAISE(ABORT, 'away'); END`,
      )
      .run();
    return {
      back: () => env.directory.prepare("DROP TRIGGER " + name).run(),
    };
  };
  /** The titles a stranger's list of the owner's Projects shows, of those named `like`. */
  const strangerSees = async (like: string) =>
    (
      await listedProjects(
        reads(env.directory),
        { owner: OWNER },
        seenAlone(undefined),
        { query: like, closed: undefined, first: 10, after: undefined },
      )
    ).projects.map((x) => x.title);
  const behind = (P: ReturnType<typeof projectOf>) =>
    runInDurableObject(P, async (o: ProjectDomain, state) => ({
      row: ProjectsSql.selectUnlisted(o.sql),
      alarm: await state.storage.getAlarm(),
    }));
  /** The alarm, once the next try is due. */
  const tryNow = async (P: ReturnType<typeof projectOf>) => {
    await runInDurableObject(P, async (o: ProjectDomain, state) => {
      o.sql.exec("UPDATE project SET list_at = 0");
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    await runDurableObjectAlarm(P);
  };

  it("catch up with a change made while the directory was away", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Catching up");
    const P = projectOf(p.id);
    const patch = (body: unknown) =>
      ok(call<Projects.ProjectSaved>(P, owner, "PATCH", "/", body));
    expect((await patch({ public: true })).listed).toBe(true);
    expect((await behind(P)).row).toBeUndefined();
    expect(await strangerSees("catching up")).toEqual(["Catching up"]);

    const directory = await away(p.id);
    const saved = await patch({ public: false });
    expect([saved.public, saved.listed]).toEqual([false, false]);
    const waiting = await behind(P);
    expect(waiting.row?.tries).toBe(0);
    expect(waiting.alarm).not.toBeNull();
    // Still away: tried again later, and not given up.
    await tryNow(P);
    const later = await behind(P);
    expect(later.row?.tries).toBe(1);
    expect(later.row?.at).toBeGreaterThan(Date.now() + 5_000);
    expect(later.alarm).not.toBeNull();

    await directory.back();
    await tryNow(P);
    expect(await strangerSees("catching up")).toEqual([]);
    expect((await behind(P)).row).toBeUndefined();
  });

  it("are said to be stuck once telling them has failed for half an hour, until it's told", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Stuck");
    const P = projectOf(p.id);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const stuck = async () =>
      (
        await env.directory
          .prepare(
            "SELECT step, means FROM stuck_steps WHERE kind = 'project' AND number = ?",
          )
          .bind(p.id)
          .all()
      ).results;
    const kept = () =>
      runInDurableObject(P, (_: ProjectDomain, state) =>
        state.storage.kv.get("alarm-stuck"),
      );
    const directory = await away(p.id);
    await ok(call(P, owner, "PATCH", "/", { public: false }));
    await tryNow(P);
    // Failing, and not for long.
    expect(await stuck()).toEqual([]);
    await runInDurableObject(P, (_: ProjectDomain, state) => {
      state.storage.kv.put("alarm-stuck", {
        since: { "project/relist": Date.now() - 31 * 60_000 },
      });
    });
    await tryNow(P);
    expect(await stuck()).toEqual([
      { step: "project/relist", means: "access" },
    ]);

    await directory.back();
    await tryNow(P);
    expect(await stuck()).toEqual([]);
    expect(await kept()).toBeUndefined();
  });

  it("catch up with a Project from before this, when a stranger is refused it", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "From before");
    const P = projectOf(p.id);
    // As the migration leaves one whose row went stale before it.
    await env.directory
      .prepare("UPDATE projects SET public = 1 WHERE id = ?")
      .bind(p.id)
      .run();
    await runInDurableObject(P, async (o: ProjectDomain, state) => {
      o.sql.exec("UPDATE project SET unlisted = 1, list_at = 0");
      await state.storage.deleteAlarm();
    });
    expect(await strangerSees("from before")).toEqual(["From before"]);
    expect((await call(P, undefined, "GET", "/")).status).toBe(404);
    await runDurableObjectAlarm(P);
    expect(await strangerSees("from before")).toEqual([]);
    expect((await behind(P)).row).toBeUndefined();
  });

  it("still catch up when a smaller change is told before the alarm's try", async () => {
    const owner = await sealOf(OWNER);
    const draft = (P: ReturnType<typeof projectOf>) =>
      ok(call(P, owner, "POST", "/drafts", { title: "Meanwhile" }));
    // Its last change wasn't told; then an item's was.
    const a = await makeProject(OWNER, "p4801", OWNER, "Told in part");
    const A = projectOf(a.id);
    await ok(call(A, owner, "PATCH", "/", { public: true }));
    const directory = await away(a.id);
    await ok(call(A, owner, "PATCH", "/", { public: false }));
    const due = (await behind(A)).row?.at ?? 0;
    await directory.back();
    await draft(A);
    // The item's telling puts off nothing.
    expect((await behind(A)).row?.at).toBe(due);
    await tryNow(A);
    expect(await strangerSees("told in part")).toEqual([]);
    expect((await behind(A)).row).toBeUndefined();
    // One from before this, whose first request adds an item.
    const b = await makeProject(OWNER, "p4801", OWNER, "Before, in part");
    const B = projectOf(b.id);
    await env.directory
      .prepare("UPDATE projects SET public = 1 WHERE id = ?")
      .bind(b.id)
      .run();
    await runInDurableObject(B, async (o: ProjectDomain, state) => {
      o.sql.exec("UPDATE project SET unlisted = 1, list_at = 0");
      await state.storage.deleteAlarm();
    });
    await draft(B);
    await runDurableObjectAlarm(B);
    expect(await strangerSees("before, in part")).toEqual([]);
    expect((await behind(B)).row).toBeUndefined();
  });

  it("are told again when two changes were told at once, whichever arrived last", async () => {
    const p = await makeProject(OWNER, "p4801", OWNER, "Two at once");
    const P = projectOf(p.id);
    const told: boolean[] = [];
    const left = await runInDurableObject(
      P,
      async (o: ProjectDomain, state) => {
        const holds: (() => void)[] = [];
        const ports: Partial<ProjectsOps.ProjectPorts> = {
          standing: () =>
            Promise.resolve({
              standing: "owner",
              readable: [],
              unasked: [],
              teams: [],
              cap: null,
              membersOnly: null,
              rolesEndedAt: 0,
            }),
          indexSet: async (next) => {
            const { promise, resolve } = Promise.withResolvers<void>();
            holds.push(resolve);
            await promise;
            told.push(next.public);
          },
        };
        const ctx = {
          sql: o.sql,
          storage: state.storage,
          ports: ports as ProjectsOps.ProjectPorts,
          caller: { id: OWNER, login: "p4801", type: "User" },
          now: Date.now(),
          zone: undefined,
        } as ProjectsOps.ProjectContext;
        const change = (open: boolean) =>
          ProjectsOps.patch(ctx, {
            title: null,
            shortDescription: null,
            readme: null,
            readmeWas: null,
            closed: null,
            template: null,
            public: open,
          });
        const until = async (n: number) => {
          while (holds.length < n) await new Promise((r) => setTimeout(r, 1));
        };
        const first = change(true);
        await until(1);
        const second = change(false);
        await until(2);
        // The later change arrives first, so the directory ends with the earlier one.
        holds[1]?.();
        await second;
        holds[0]?.();
        await first;
        return ProjectsSql.selectUnlisted(o.sql);
      },
    );
    expect(told).toEqual([false, true]);
    expect(left).toBeDefined();
    await env.directory
      .prepare("UPDATE projects SET public = 1 WHERE id = ?")
      .bind(p.id)
      .run();
    await tryNow(P);
    expect(await strangerSees("two at once")).toEqual([]);
  });

  it("don't get a deleted Project back", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Gone while behind");
    const P = projectOf(p.id);
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    const directory = await away(p.id);
    await ok(call(P, owner, "PATCH", "/", { title: "Gone while behind, too" }));
    await directory.back();
    await ok(call(P, owner, "DELETE", "/"));
    await runDurableObjectAlarm(P);
    expect(await strangerSees("gone while behind")).toEqual([]);
    await ok(call(P, owner, "DELETE", "/deleted"));
    await runDurableObjectAlarm(P);
    expect(await strangerSees("gone while behind")).toEqual([]);
    expect(
      await runInDurableObject(P, (_o: ProjectDomain, state) =>
        state.storage.getAlarm(),
      ),
    ).toBeNull();
  });

  it("being away stops neither an added item's Status nor a status update", async () => {
    const owner = await sealOf(OWNER);
    const p = await makeProject(OWNER, "p4801", OWNER, "Items while away");
    const repo = await makeRepo(OWNER);
    const P = projectOf(p.id);
    const { number } = await ok(
      call<{ number: number }>(repoOf(repo.id), owner, "POST", "/issues", {
        title: "Added while away",
        body: "",
      }),
    );
    const { workflows } = await ok(
      call<Projects.FramedWorkflows>(P, owner, "GET", "/workflows"),
    );
    const added = workflows.find((w) => w.kind === "item_added");
    await ok(
      call(P, owner, "PATCH", "/workflows/" + String(added?.number), {
        enabled: true,
      }),
    );
    const directory = await away(p.id);
    const { item } = await ok(
      call<Projects.FramedItem>(P, owner, "POST", "/items", {
        repoId: repo.id,
        owner: "p4801",
        repo: repo.name,
        number,
      }),
    );
    expect(
      item.values.flatMap((v) => (v.kind === "option" ? [v.optionId] : [])),
    ).toEqual([added?.optionId]);
    await ok(call(P, owner, "POST", "/status-updates", { status: "ON_TRACK" }));
    await directory.back();
    await tryNow(P);
    const row = await projectByNumber(reads(env.directory), "p4801", p.number);
    expect([row?.items, row?.status]).toEqual([1, "ON_TRACK"]);
  });
});
