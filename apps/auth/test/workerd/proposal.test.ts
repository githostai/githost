// A program somebody means to start (githost/program#191): who may write one, who may press it, what a press
// freezes, and that a start that stopped partway goes on without making anything twice.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Codespace from "../../src/codespace/codespace.ts";
import * as CodespaceSql from "../../src/codespace/codespace-sql.ts";
import type * as Proposal from "../../src/proposal/proposal.ts";
import * as RunnerSql from "../../src/runner/runner-sql.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import {
  construct,
  keeps,
  makeWorld,
  namesRepo,
  principalSeal,
  sentTo,
  serviceSeal,
  setMembers,
  stubOf,
} from "./replay.ts";
import { closingReferences } from "../../../repo/src/issues/issues-closing.ts";
import {
  leadFor,
  nameFrom,
  namesAfter,
} from "../../src/proposal/proposal-defaults.ts";
import { pullWords } from "../../src/proposal/proposal-words.ts";
import type { Answer } from "./worker.ts";

const ID = "0123456789abcdef0123456789abcdef";
const ASK: Proposal.Ask = {
  words: "A site where people can look up old street names in Lisbon.\n",
  understood: null,
  repository: null,
  lead: null,
  budget: null,
};
const PLAN: Proposal.Plan = {
  words: ASK.words,
  understood: null,
  repository: {
    ownerId: ACCOUNTS.person,
    owner: "mona",
    name: "street-names",
    visibility: "private",
    repoId: null,
  },
  files: ["AGENTS.md", "roles/program-lead.md"],
  lead: "street-names-lead",
  budget: 20_000_000,
  place: { place: "githost", runner: null },
};

async function call(
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
  account: Named = "person",
): Promise<{ status: number; type: unknown; body: unknown }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: { Authorization: "Bearer " + bearer },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const answer: unknown = JSON.parse(await response.text());
  return {
    status: response.status,
    type: Reflect.get(Object(answer), "type"),
    body: answer,
  };
}

const at = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((v, k) => Reflect.get(Object(v), k), value);

const signedIn = () => principalSeal("person", "session");
/** A chat the person connected, as mcp's claim carries it. */
const chat = async () =>
  serviceSeal("mcp", "proposal", {
    on: await principalSeal("person", "session", true),
  });

const press = async (
  plan: Proposal.Plan = PLAN,
  version: number | null = null,
  id = ID,
) =>
  await call(await signedIn(), "PUT", `/proposals/${id}/plan`, {
    plan,
    version,
  });

/** What the start stands at, as the page reads it. */
const read = async (id = ID) =>
  (await call(await signedIn(), "GET", `/proposals/${id}`)).body;

/** Run the person's queue until the start is over, a failed step's wait passed over; the tries it took. */
async function drain(tries = 20): Promise<void> {
  for (let i = 0; i < tries; i++) {
    const left = await runInDurableObject(
      stubOf("person"),
      (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type = 'proposal/step'",
        );
        return state.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM actor_queue WHERE type = 'proposal/step'",
          )
          .one().n;
      },
    );
    if (left === 0) return;
    await runDurableObjectAlarm(stubOf("person"));
  }
}

const REPO = env.RepoDomain;

/** What `route` ("POST /repos") is answered next, in order, by one of repo's fakes. */
async function answers(
  stub: DurableObjectStub,
  route: string,
  given: readonly Answer[],
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put("answers:" + route, given);
  });
}

const DOWN: Answer = {
  status: 503,
  body: { type: "unavailable", message: "Down" },
};
const service = () => REPO.getByName("service");
const repository = () => REPO.getByName("r7");
const tenant = (id: number = ACCOUNTS.person) =>
  env.TenantDomain.getByName("t" + String(id));
const LEAD_ACCESS = "PUT /reach/access/7/";

/** The bodies `route` was sent. */
async function sent(
  namespace: DurableObjectNamespace,
  name: string,
  route: string,
): Promise<readonly unknown[]> {
  return (await sentTo(namespace, name))
    .filter((s) => (s.method + " " + s.path).startsWith(route))
    .map((s) => s.body);
}

/** The agents of that name `owner` has. */
async function agentsNamed(name: string, owner: Named = "person") {
  return await runInDurableObject(stubOf(owner), (_instance, state) =>
    state.storage.sql
      .exec<{ accountId: number }>(
        "SELECT accountId FROM OwnedAgent WHERE name = ?",
        name,
      )
      .toArray()
      .map((r) => r.accountId),
  );
}

/** A world with nothing left in repo's fakes, and nothing by the start's repository's name. */
async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  // What the lead runs on.
  await keeps(ACCOUNTS.person);
  await keeps(ACCOUNTS.org);
  // What the starts here make, or start in: repo's fakes answer for it, and this names it in the directory.
  await namesRepo("person", 903, "street-names");
  await namesRepo("person", 904, "lisbon-streets");
  await namesRepo("org", 905, "street-names");
  for (const stub of [service(), repository()])
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAll();
    });
}

/** Their own codespace, harbor: whether agents may work there. */
const harbor = async (standingBy: boolean): Promise<void> => {
  await runInDurableObject(stubOf("person"), (_instance, state) => {
    const { sql } = state.storage;
    const now = Date.now();
    RunnerSql.insert(sql, {
      accountId: ACCOUNTS.person,
      id: "rharbor",
      name: "harbor",
      kind: "codespace",
      capacity: 2,
      hash: null,
      agentId: null,
      createdBy: ACCOUNTS.person,
      createdAt: now,
    });
    CodespaceSql.insert(
      sql,
      {
        id: "rharbor",
        number: Codespace.newNumber(),
        name: Codespace.nameOf("harbor"),
        displayName: "harbor",
        on: null,
        size: "standard-1",
        idleMinutes: 30,
        retentionMinutes: 60,
        standingBy,
        key: null,
        madeWith: "signed-in",
        madeWithId: null,
      },
      now,
    );
  });
};

const TAKEN: Answer = {
  status: 422,
  body: {
    type: "validation",
    message: "Repository creation failed.",
    errors: [
      {
        resource: "Repository",
        field: "name",
        code: "custom",
        message: "name already exists on this account",
      },
    ],
  },
};

describe("a proposal", () => {
  it("keeps the words as they were said, and says which app wrote it from its seal", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const answer = await call(await chat(), "POST", "/proposals", {
      ...ASK,
      understood: "A searchable map.",
      client: "somebody else",
    });
    expect(answer.status).toBe(201);
    expect(answer.body).toMatchObject({
      words: ASK.words,
      understood: "A searchable map.",
      client: "Example (client.example)",
      state: "open",
      version: 1,
      plan: null,
      made: {},
    });
  });

  it("names a repository they have, or one to make when it doesn't say, and nothing else", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const theirs = { owner: "ada", name: "street-names", visibility: null };
    const had = await call(await chat(), "POST", "/proposals", {
      ...ASK,
      repository: { ...theirs, exists: true },
    });
    expect(had.status).toBe(201);
    expect(at(had.body, "repository", "exists")).toBe(true);
    const made = await call(await chat(), "POST", "/proposals", {
      ...ASK,
      repository: theirs,
    });
    expect(at(made.body, "repository", "exists")).toBe(false);
    const read = await call(
      await signedIn(),
      "GET",
      `/proposals/${String(at(had.body, "id"))}`,
    );
    expect(at(read.body, "repository", "exists")).toBe(true);
    const odd = await call(await chat(), "POST", "/proposals", {
      ...ASK,
      repository: { ...theirs, exists: "yes" },
    });
    expect(odd.status).toBe(422);
  });

  it("changes only at the version it was read at, and not once it's pressed", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { body } = await call(await chat(), "POST", "/proposals", ASK);
    const id = String(at(body, "id"));
    const change = async (version: number) =>
      await call(await chat(), "PUT", `/proposals/${id}`, {
        ask: { ...ASK, lead: "archivist" },
        version,
      });
    expect(await change(1)).toMatchObject({
      status: 200,
      body: { lead: "archivist", version: 2 },
    });
    expect(await change(1)).toMatchObject({
      status: 409,
      type: "proposal-changed",
    });
    // Pressed on the page as it was before the chat's change: the person hasn't seen this one.
    expect(await press(PLAN, 1, id)).toMatchObject({
      status: 409,
      type: "proposal-changed",
    });
    expect((await press(PLAN, 2, id)).status).toBe(200);
    expect(await change(3)).toMatchObject({
      status: 409,
      type: "proposal-pressed",
    });
  });

  it("is refused to a chat past twenty waiting, and none of them is lost", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await call(await chat(), "POST", "/proposals", ASK);
    for (let i = 1; i < 20; i++)
      expect((await call(await chat(), "POST", "/proposals", ASK)).status).toBe(
        201,
      );
    expect(await call(await chat(), "POST", "/proposals", ASK)).toMatchObject({
      status: 409,
      type: "too-many-proposals",
    });
    const kept = await call(
      await signedIn(),
      "GET",
      "/proposals/" + String(at(first.body, "id")),
    );
    expect(kept.status).toBe(200);
  });

  it("is nobody else's to read or write", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const { body } = await call(await signedIn(), "POST", "/proposals", ASK);
    const path = "/proposals/" + String(at(body, "id"));
    for (const as of ["stranger", "agent"] as const) {
      const seal = await principalSeal(as, "session");
      expect((await call(seal, "GET", path)).status, as).toBe(404);
      expect((await call(seal, "POST", "/proposals", ASK)).status, as).toBe(
        404,
      );
    }
  });
});

describe("where a chat could start it", () => {
  it("reads the person's codespaces for a chat they connected, and none for an agent's or a stranger's", async () => {
    await world();
    await harbor(true);
    const theirs = await call(await chat(), "GET", "/runners");
    expect(theirs.status).toBe(200);
    expect(at(theirs.body, "codespaces")).toHaveLength(1);
    expect(at(theirs.body, "inCodespaces", "state")).toBeTypeOf("string");
    for (const as of ["agent", "stranger"] as const) {
      const on = await principalSeal(as, "session");
      const no = await call(
        await serviceSeal("mcp", "proposal", { on }),
        "GET",
        "/runners",
      );
      expect(no.status, as).toBe(403);
      expect(JSON.stringify(no.body), as).not.toContain("harbor");
    }
  });
});

describe("the press", () => {
  it("takes the person themselves, in a chat they connected too: never a fine-grained token or an agent", async () => {
    await world();
    const body = { plan: PLAN, version: null };
    const path = `/proposals/${ID}/plan`;
    const refused = async (seal: string) =>
      (await call(seal, "PUT", path, body)).status;
    expect(await refused(await principalSeal("person", "fine-grained"))).toBe(
      403,
    );
    expect(await refused(await principalSeal("agent", "session"))).toBe(404);
    expect(await refused(await principalSeal("stranger", "session"))).toBe(404);
    // Nothing was kept by any of them.
    expect(
      (await call(await signedIn(), "GET", `/proposals/${ID}`)).status,
    ).toBe(404);
    // Their full-access token is them, and so is a chat they connected (githost#583).
    expect(
      (await call(await principalSeal("person", "full"), "PUT", path, body))
        .status,
    ).toBe(200);
    const byChat = `/proposals/${"c".repeat(ID.length)}/plan`;
    expect(
      (
        await call(
          await principalSeal("person", "session", true),
          "PUT",
          byChat,
          body,
        )
      ).status,
    ).toBe(200);
    // As mcp asks it, on its own claim.
    expect(
      (
        await call(
          await chat(),
          "PUT",
          `/proposals/${"d".repeat(ID.length)}/plan`,
          body,
        )
      ).status,
    ).toBe(200);
  });

  it("answers at once, and its queue makes everything once, with nobody on the page", async () => {
    await world();
    expect((await press()).body).toMatchObject({ state: "starting", made: {} });
    // Sent twice, it's one start.
    expect((await press()).body).toMatchObject({ state: "starting" });
    await drain();
    const [lead] = await agentsNamed(PLAN.lead);
    expect(await read()).toMatchObject({
      stopped: null,
      state: "started",
      made: { repoId: 7, commit: "c".repeat(40), issue: 1, agentId: lead },
    });
    expect((await press()).body).toMatchObject({
      stopped: null,
      state: "started",
    });
    await drain();
    const repos = await sent(REPO, "service", "POST /repos");
    expect(repos).toMatchObject([
      {
        owner: { id: ACCOUNTS.person },
        name: "street-names",
        visibility: "private",
        cause: { by: { id: ACCOUNTS.person }, admin: false },
      },
    ]);
    const act = at(repos[0], "cause", "act");
    const [files] = await sent(REPO, "r7", "POST /commits");
    expect(at(files, "edits")).toMatchObject([
      { path: "AGENTS.md", base: null },
      { path: "roles/program-lead.md", base: null },
    ]);
    // Their words are in the repository, where the lead reads them.
    expect(at(files, "edits", "0", "content")).toContain(ASK.words.trim());
    // Their issue, and then the lead has it (githost#1106).
    expect(await sent(REPO, "r7", "POST /issues")).toMatchObject([
      { body: PLAN.words },
      { assignees: [lead] },
    ]);
    // The lead's role on the repository follows the same press.
    expect(
      await sent(
        env.TenantDomain,
        "t" + String(ACCOUNTS.person),
        LEAD_ACCESS + String(lead),
      ),
    ).toMatchObject([{ cause: { act } }]);
    expect((await call(await signedIn(), "GET", "/proposals")).body).toEqual(
      [],
    );
  });

  it("asks for its repository on the press that first asked, even after it gave up and was pressed again", async () => {
    await world();
    await answers(service(), "POST /repos", Array<Answer>(9).fill(DOWN));
    await press();
    await drain();
    expect(await read()).toMatchObject({ state: "stopped", made: {} });
    await press();
    await drain();
    expect(await read()).toMatchObject({ state: "started" });
    // So repo can tell the one it made, and nobody else's (repo-create.test.ts).
    const acts = (await sent(REPO, "service", "POST /repos")).map((b) =>
      at(b, "cause", "act"),
    );
    expect(acts).toHaveLength(10);
    expect(new Set(acts).size).toBe(1);
  });

  it("keeps its lead where the role is refused, and goes on with it", async () => {
    await world();
    await runInDurableObject(tenant(), async (_instance, state) => {
      await state.storage.put("accessRefused", true);
    });
    await press();
    await drain();
    const [lead] = await agentsNamed(PLAN.lead);
    expect(await read()).toMatchObject({
      state: "stopped",
      made: { agentId: lead },
      stopped: { at: "form", why: "Not Found." },
    });
    await press();
    await drain();
    expect(await read()).toMatchObject({
      state: "started",
      made: { agentId: lead, role: true },
    });
    expect(await agentsNamed(PLAN.lead)).toEqual([lead]);
  });

  it("stops at a name that was taken before, takes another, and goes on", async () => {
    await world();
    await answers(service(), "POST /repos", [TAKEN]);
    await press();
    await drain();
    expect(await read()).toMatchObject({
      state: "stopped",
      made: {},
      stopped: {
        at: "name",
        why: "There's a repository named mona/street-names already. Give this one another name, or choose \u201cOne you have\u201d to start in it.",
      },
    });
    expect(
      (await call(await signedIn(), "GET", "/proposals")).body,
    ).toHaveLength(1);
    const renamed: Proposal.Plan = {
      ...PLAN,
      repository: { ...PLAN.repository, name: "lisbon-streets" },
    };
    expect((await press(renamed)).body).toMatchObject({
      state: "starting",
      stopped: null,
    });
    await drain();
    expect(await read()).toMatchObject({
      stopped: null,
      state: "started",
      plan: { repository: { name: "lisbon-streets" } },
    });
  });

  describe("where githost made the name up from the words (githost#1093)", () => {
    const own = nameFrom(ASK.words);
    const suggested: Proposal.Plan = {
      ...PLAN,
      repository: { ...PLAN.repository, name: own },
    };
    const HELD: Answer = {
      status: 409,
      body: { type: "restorable", message: "A deleted repository holds this" },
    };
    const asked = async () =>
      (await sent(REPO, "service", "POST /repos")).map((b) => at(b, "name"));

    /** A world where only these hold a name after its own. */
    const heldBy = async (names: readonly string[]): Promise<void> => {
      await world();
      await env.directory
        .prepare("DELETE FROM repos WHERE id BETWEEN 910 AND 999 RETURNING id")
        .all();
      for (const [i, name] of names.entries())
        await namesRepo("person", 910 + i, name);
    };

    it("takes the next free one by itself, whether a live or a deleted one holds it", async () => {
      for (const answer of [TAKEN, HELD]) {
        await heldBy([`${own}-2`, `${own}-3`]);
        await answers(service(), "POST /repos", [answer]);
        await press(suggested);
        await drain();
        expect(await read()).toMatchObject({
          made: { repoId: 7 },
          plan: { repository: { name: `${own}-4`, insteadOf: own } },
        });
        expect(await asked()).toEqual([own, `${own}-4`]);
      }
    });

    it("goes further along where another start took that one meanwhile, and never back", async () => {
      await heldBy([]);
      await answers(service(), "POST /repos", [TAKEN, TAKEN]);
      await press(suggested);
      await drain();
      expect(await read()).toMatchObject({
        made: { repoId: 7 },
        plan: { repository: { name: `${own}-3`, insteadOf: own } },
      });
      expect(await asked()).toEqual([own, `${own}-2`, `${own}-3`]);
    });

    it("stops once none is left to try", async () => {
      await heldBy(namesAfter(own));
      await answers(service(), "POST /repos", [TAKEN]);
      await press(suggested);
      await drain();
      expect(await read()).toMatchObject({
        state: "stopped",
        stopped: { at: "name" },
      });
      expect(await asked()).toEqual([own]);
    });

    it("stops at a name its person chose that a deleted one holds, and says what they can do", async () => {
      await world();
      await answers(service(), "POST /repos", [HELD]);
      await press();
      await drain();
      expect(await read()).toMatchObject({
        state: "stopped",
        stopped: {
          at: "name",
          why: "mona/street-names was deleted lately, and can still be brought back, so its name is taken. Give this one another name, or bring the old one back under Settings \u203a Repositories.",
        },
      });
      expect(await asked()).toEqual(["street-names"]);
    });
  });

  it("goes on from where it stopped, and what's made can't be changed by a press", async () => {
    await world();
    await answers(repository(), "POST /commits", [
      { status: 403, body: { type: "forbidden", message: "Not yours" } },
    ]);
    const first = await press();
    await drain();
    const stopped = await read();
    expect(stopped).toMatchObject({
      state: "stopped",
      made: { repoId: 7 },
      stopped: { at: "files" },
    });
    expect(
      await press({
        ...PLAN,
        repository: { ...PLAN.repository, name: "lisbon-streets" },
      }),
    ).toMatchObject({ status: 409, type: "proposal-changed" });
    expect((await press()).body).toMatchObject({
      state: "starting",
      pressedAt: at(first.body, "pressedAt"),
    });
    await drain();
    expect(await read()).toMatchObject({
      stopped: null,
      state: "started",
    });
    expect(await sent(REPO, "service", "POST /repos")).toHaveLength(1);
  });

  describe("where the default branch takes changes only by pull request", () => {
    const PULL = "GET /starts/pull/12";
    const OPEN: Answer = { status: 200, body: { state: "open" } };
    const CLOSED: Answer = {
      status: 200,
      body: { state: "closed", by: "hubot" },
    };
    const MERGED: Answer = {
      status: 200,
      body: { state: "merged", commit: "c".repeat(40), wrong: null },
    };
    /** Pressed there, its pull request #12 answered so. */
    const waiting = async (stands: readonly Answer[]): Promise<void> => {
      await world();
      await answers(repository(), "POST /commits", [
        {
          status: 409,
          body: {
            type: "protected",
            code: "branch_protected",
            message: "Protected",
          },
        },
      ]);
      await answers(repository(), "POST /starts/pull", [
        { status: 200, body: { number: 12 } },
      ]);
      await answers(repository(), PULL, stands);
      await press();
    };
    /** When its step runs next, in ms from now, and how many are queued. */
    const queued = async () =>
      await runInDurableObject(stubOf("person"), (_instance, state) =>
        state.storage.sql
          .exec<{ scheduled: number }>(
            "SELECT scheduled FROM actor_queue WHERE type = 'proposal/step'",
          )
          .toArray()
          .map((r) => r.scheduled - Date.now()),
      );

    it("a start's pull request closes no issue its person's words name, says no amount, and keeps their words whole (program#493)", () => {
      const of = {
        person: "ada",
        lead: "ada/lead",
        files: ["AGENTS.md", "roles/worker.md"],
      };
      for (const words of [
        "Fix #12 and close #15.",
        // Code of their own among them, an odd number of fences.
        "Like this:\n```js\nrun()\n```\nFix #12, then\n```\nCloses #15",
        "`one` ````` Fixes #12 ` resolves #15",
      ]) {
        const { title, body } = pullWords({ ...of, words });
        expect(closingReferences(title), words).toEqual([]);
        expect(closingReferences(body), words).toEqual([]);
        expect(body).toContain("#12");
        expect(body).toContain("#15");
        expect(body).not.toContain("$");
      }
      // Lines of their own stay as they were.
      const list = "A shop:\n\n- bread\n  - rye\n- cheese";
      expect(pullWords({ ...of, words: list }).body).toContain(
        "```text\n" + list + "\n```",
      );
      const long = "word ".repeat(60).trim();
      const { body } = pullWords({ ...of, words: long });
      const shown = /```text\n([\s\S]*?)\n```/.exec(body)?.[1] ?? "";
      expect(shown.replaceAll("\n", " ")).toBe(long);
      expect(
        Math.max(...shown.split("\n").map((l) => l.length)),
      ).toBeLessThanOrEqual(72);
    });

    it("opens one, starts nothing until it's merged, and then goes on by itself", async () => {
      await waiting([OPEN, OPEN, MERGED]);
      // One run of the queue: up to the first look at the pull request, whose next is a while away.
      await drain(1);
      expect(await read()).toMatchObject({
        state: "starting",
        made: { repoId: 7, pull: 12 },
      });
      expect(await sent(REPO, "r7", "POST /issues")).toHaveLength(0);
      expect(await agentsNamed(PLAN.lead)).toHaveLength(0);
      const [asked] = await sent(REPO, "r7", "POST /starts/pull");
      expect(asked).toMatchObject({ branch: "githost/start-" + ID });
      // It says to somebody who never heard of it what it is and what merging it does.
      const says = String(at(asked, "body"));
      expect(says).toContain("A site where people can look up old street");
      expect(says).toContain("mona/street-names-lead");
      // What the lead may spend is for those above it, and not for everyone who can read the repository.
      expect(says).not.toContain("$");
      // Looked at again within a minute; somebody asking brings that forward, and there's still one.
      const [later = 0, ...more] = await queued();
      expect(more).toEqual([]);
      expect(later).toBeGreaterThan(30_000);
      await press();
      const now = await queued();
      expect(now).toHaveLength(1);
      expect(now[0]).toBeLessThanOrEqual(0);
      await drain();
      expect(await read()).toMatchObject({
        state: "started",
        made: { pull: 12, commit: "c".repeat(40) },
      });
      expect(await sent(REPO, "r7", "POST /starts/pull")).toHaveLength(1);
      expect(await sent(REPO, "r7", "POST /issues")).toMatchObject([
        { body: PLAN.words },
        { assignees: await agentsNamed(PLAN.lead) },
      ]);
      expect(await agentsNamed(PLAN.lead)).toHaveLength(1);
    });

    it("stops when it's closed, says who closed it, and goes on once it's open again and merged", async () => {
      await waiting([CLOSED, OPEN, MERGED]);
      await drain();
      const stopped = await read();
      expect(stopped).toMatchObject({
        state: "stopped",
        stopped: { at: "closed" },
      });
      expect(at(stopped, "stopped", "why")).toContain("closed by hubot");
      expect(await agentsNamed(PLAN.lead)).toHaveLength(0);
      await press();
      await drain();
      expect(await read()).toMatchObject({ state: "started", stopped: null });
    });

    it("says it can't look, and not that it was closed, where its person can't read it", async () => {
      await waiting([
        { status: 404, body: { type: "not-found", message: "Not Found" } },
      ]);
      await drain();
      expect(await read()).toMatchObject({
        state: "stopped",
        made: { pull: 12 },
        stopped: { at: "unread" },
      });
    });

    it("starts nothing where the lead's role was taken out before the merge, and names it", async () => {
      await waiting([
        {
          status: 200,
          body: {
            state: "merged",
            commit: "c".repeat(40),
            wrong: "there's no roles/program-lead.md on main",
          },
        },
      ]);
      await drain();
      const stopped = await read();
      expect(stopped).toMatchObject({ stopped: { at: "files" } });
      expect(at(stopped, "stopped", "why")).toContain("roles/program-lead.md");
      expect(await agentsNamed(PLAN.lead)).toHaveLength(0);
    });

    it("is given up while it waits, by its person alone, and a merge starts nothing then", async () => {
      await waiting([OPEN, MERGED]);
      const giveUp = async (bearer: string) =>
        (await call(bearer, "DELETE", `/proposals/${ID}`)).status;
      // Its steps are going still.
      expect(await giveUp(await signedIn())).toBe(409);
      await drain(1);
      expect(await giveUp(await chat())).toBe(403);
      expect(await giveUp(await signedIn())).toBe(200);
      await drain();
      expect(
        (await call(await signedIn(), "GET", `/proposals/${ID}`)).status,
      ).toBe(404);
      expect(await agentsNamed(PLAN.lead)).toHaveLength(0);
    });
  });

  it("asks for the same issue and lead again when an answer is lost", async () => {
    await world();
    await answers(repository(), "POST /issues", [DOWN]);
    // The lead is made, and then its role on the repository isn't answered.
    await runInDurableObject(tenant(), async (_instance, state) => {
      await state.storage.put("accessDown", true);
    });
    await press();
    await drain();
    const issues = (await sent(REPO, "r7", "POST /issues")).filter(
      (b) => at(b, "assignees") === undefined,
    );
    expect(issues).toHaveLength(2);
    // With the time it was first asked, so repo can answer the one it made.
    expect(typeof at(issues[0], "since")).toBe("number");
    expect(at(issues[1], "since")).toBe(at(issues[0], "since"));
    const leads = await agentsNamed(PLAN.lead);
    expect(leads).toHaveLength(1);
    expect(await read()).toMatchObject({
      stopped: null,
      state: "started",
      made: { agentId: leads[0] },
    });
    expect(
      await sent(
        env.TenantDomain,
        "t" + String(ACCOUNTS.person),
        LEAD_ACCESS + String(leads[0]),
      ),
    ).toHaveLength(2);
  });

  it("answers the same session when the last answer is lost", async () => {
    await world();
    await press();
    await drain();
    const session = at(await read(), "made", "sessionId");
    expect(typeof session).toBe("string");
    // The answer never kept: the step is owed again.
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE Proposal SET made = json_remove(made, '$.sessionId'), doneAt = NULL, " +
          'stopped = \'{"at":"form","why":"x"}\'',
      );
    });
    await press();
    await drain();
    expect(at(await read(), "made", "sessionId")).toBe(session);
  });

  it("stops at a lead's name that's taken", async () => {
    await world();
    // The world's agent, made before this start.
    await press({ ...PLAN, lead: "scout" });
    await drain();
    expect(await read()).toMatchObject({
      state: "stopped",
      made: { repoId: 7, issue: 1 },
      stopped: {
        at: "lead",
        why: "There's an agent named mona/scout already. Give this one another name.",
      },
    });
    await press({ ...PLAN, lead: "scout-two" });
    await drain();
    expect(await read()).toMatchObject({
      stopped: null,
      state: "started",
    });
  });

  it("takes another name for a lead githost named after its repository (githost#1093)", async () => {
    await world();
    const lead = leadFor("street-names", true);
    // Another budget, so the second isn't told the first's lead is the one it made.
    for (const [id, budget, name] of [
      [ID, PLAN.budget, lead],
      ["fedcba9876543210fedcba9876543210", 5_000_000, `${lead}-2`],
    ] as const) {
      await press({ ...PLAN, lead, budget }, null, id);
      await drain();
      const start = await read(id);
      expect(start).toMatchObject({ state: "started", plan: { lead: name } });
      expect(await agentsNamed(name)).toEqual([at(start, "made", "agentId")]);
    }
  });

  it("gives up after a few minutes of failures, and a press goes on", async () => {
    await world();
    await answers(service(), "POST /repos", Array<Answer>(9).fill(DOWN));
    await press();
    await drain(8);
    expect(await read()).toMatchObject({ state: "starting" });
    await drain(1);
    expect(await read()).toMatchObject({
      state: "stopped",
      stopped: { at: "form" },
    });
    expect(await sent(REPO, "service", "POST /repos")).toHaveLength(9);
    await press();
    await drain();
    expect(await read()).toMatchObject({
      stopped: null,
      state: "started",
    });
  });

  it("makes an organization's program for its owner, and stops for anyone else", async () => {
    const plan: Proposal.Plan = {
      ...PLAN,
      repository: {
        ...PLAN.repository,
        ownerId: ACCOUNTS.org,
        owner: "octo-org",
      },
    };
    for (const owns of [true, false]) {
      await world();
      expect((await construct("org")).status).toBe(201);
      await setMembers("org", owns ? ["person"] : ["stranger"], ["person"]);
      await env.directory
        .prepare("UPDATE repos SET owner_id = ? WHERE id = 7")
        .bind(ACCOUNTS.org)
        .run();
      await press(plan);
      await drain();
      expect(await agentsNamed(PLAN.lead, "org")).toHaveLength(owns ? 1 : 0);
      expect(await read()).toMatchObject(
        owns
          ? { state: "started" }
          : { state: "stopped", stopped: { at: "lead" } },
      );
    }
  });

  it.each([
    { said: "githost was chosen", place: PLAN.place },
    { said: "nothing was", place: null },
  ])(
    "makes everything with nothing for the lead to run on, whose start waits: $said",
    async ({ place }) => {
      await world();
      await keeps(ACCOUNTS.person, { kept: false });
      expect((await press({ ...PLAN, place })).status).toBe(200);
      await drain();
      expect(await read()).toMatchObject({
        stopped: null,
        state: "started",
        plan: { place },
        made: { role: true, sessionId: null },
      });
      expect(await agentsNamed(PLAN.lead)).toHaveLength(1);
    },
  );

  it("makes nothing for a lead kept to codespaces while agents may work in none of them, and starts once they may", async () => {
    const plan: Proposal.Plan = {
      ...PLAN,
      place: { place: "codespaces", runner: null },
    };
    const refused = async (says: string) => {
      const answer = await press(plan);
      expect(answer).toMatchObject({ status: 422, type: "no-codespace" });
      expect(at(answer.body, "message")).toContain(says);
      // Not kept as pressed, so nothing is queued either.
      expect(
        (await call(await signedIn(), "GET", `/proposals/${ID}`)).status,
      ).toBe(404);
      await drain();
      expect(await sent(REPO, "service", "POST /repos")).toEqual([]);
      expect(await agentsNamed(PLAN.lead)).toEqual([]);
    };
    await world();
    await refused("You have no codespaces");
    await harbor(false);
    await refused("Let agents work here on harbor's page");
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      state.storage.sql.exec("UPDATE Codespace SET standingBy = 1");
    });
    expect((await press(plan)).status).toBe(200);
    await drain();
    expect(await read()).toMatchObject({ stopped: null, state: "started" });
  });

  it("makes nothing in an organization for a lead kept to codespaces, nor on a computer that isn't there", async () => {
    await world();
    const org = {
      ...PLAN.repository,
      ownerId: ACCOUNTS.org,
      owner: "octo-org",
    };
    for (const plan of [
      {
        ...PLAN,
        repository: org,
        place: { place: "codespaces", runner: null },
      },
      { ...PLAN, place: { place: "computer", runner: "gone" } },
    ] satisfies Proposal.Plan[]) {
      expect((await press(plan)).status).toBeGreaterThanOrEqual(400);
      await drain();
      expect(await sent(REPO, "service", "POST /repos")).toEqual([]);
    }
  });

  it("stops when the person's access ended after they pressed", async () => {
    await world();
    await answers(service(), "POST /repos", [DOWN]);
    await press();
    await drain(1);
    await runInDurableObject(stubOf("person"), (_instance, state) => {
      state.storage.sql.exec("UPDATE Account SET revokedAt = 1");
    });
    await drain(2);
    // Only the one before.
    expect(await sent(REPO, "service", "POST /repos")).toHaveLength(1);
    const kept = await runInDurableObject(
      stubOf("person"),
      (_instance, state) =>
        state.storage.sql
          .exec<{ stopped: string | null }>("SELECT stopped FROM Proposal")
          .one().stopped,
    );
    expect(kept).toContain("Your account can't start anything now");
  });

  it("makes no lead for a claim that acts for nobody who may", async () => {
    await world();
    const body = {
      name: "archivist",
      budget: 5_000_000,
      repoId: 7,
      place: PLAN.place,
      since: 1,
      cause: {
        act: "a1",
        at: 1,
        by: { id: ACCOUNTS.stranger, kind: "user", owner: null, chain: [] },
        admin: false,
        through: null,
        from: null,
      },
    };
    const as = async (id: number) =>
      (
        await call(
          await serviceSeal("auth", "program", { for: id }),
          "POST",
          "/proposals/lead",
          body,
        )
      ).status;
    expect(await as(ACCOUNTS.stranger)).toBe(403);
    // The press named isn't the person's own.
    expect(await as(ACCOUNTS.person)).toBe(422);
    // No front may ask it, nor the person themselves.
    for (const seal of [
      await serviceSeal("web", "program", { for: ACCOUNTS.person }),
      await signedIn(),
    ])
      expect(
        (await call(seal, "POST", "/proposals/lead", body)).status,
      ).toBeGreaterThanOrEqual(401);
    expect(await agentsNamed("archivist")).toHaveLength(0);
  });

  it("refuses a plan with a part missing or outside its limits", async () => {
    await world();
    const bad: readonly unknown[] = [
      { ...PLAN, budget: null },
      { ...PLAN, budget: 0 },
      { ...PLAN, place: undefined },
      { ...PLAN, words: "  " },
      { ...PLAN, lead: "two--hyphens" },
      { ...PLAN, files: ["../outside"] },
      { ...PLAN, files: ["README.md"] },
      { ...PLAN, repository: { ...PLAN.repository, visibility: null } },
    ];
    for (const plan of bad)
      expect(
        (
          await call(await signedIn(), "PUT", `/proposals/${ID}/plan`, {
            plan,
            version: null,
          })
        ).status,
        JSON.stringify(plan),
      ).toBe(422);
  });
});
