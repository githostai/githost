// A program somebody means to start (githost/program#191): who may write one, who may press it, what a press
// freezes, and that a start that stopped partway goes on without making anything twice.
import { describe, expect, it } from "vitest";
import type * as Proposal from "../../src/proposal/proposal.ts";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import { makeWorld, principalSeal, serviceSeal, stubOf } from "./replay.ts";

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
    owner: "ada",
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

const made = async (
  hold: unknown,
  what: Proposal.Made,
  end: Proposal.MadeBody["end"] = null,
) =>
  await call(await signedIn(), "POST", `/proposals/${ID}/made`, {
    hold,
    made: what,
    end,
  });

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

describe("the press", () => {
  it("takes the person themselves, in a chat they connected too: never a fine-grained token or an agent", async () => {
    await makeWorld(SESSION_FIXTURES.start);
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
  });

  it("sent twice is one start, and one request takes its steps", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await press();
    const hold = at(first.body, "hold");
    expect(typeof hold).toBe("string");
    expect(at((await press()).body, "hold")).toBeNull();
    // A request without the hold records nothing.
    expect(await made("f".repeat(32), { repoId: 7 })).toMatchObject({
      status: 409,
      type: "not-held",
    });
    expect((await made(hold, { repoId: 7 })).body).toMatchObject({
      state: "starting",
      made: { repoId: 7 },
    });
  });

  it("goes on from where it stopped, with what was made kept as it was", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await press();
    const pressedAt = at(first.body, "proposal", "pressedAt");
    await made(at(first.body, "hold"), { repoId: 7, commit: "abc" }, "stopped");
    expect(
      (await call(await signedIn(), "GET", "/proposals")).body,
    ).toHaveLength(1);
    const again = await press();
    expect(again.body).toMatchObject({
      proposal: { made: { repoId: 7, commit: "abc" }, pressedAt },
    });
    const hold = at(again.body, "hold");
    // A thing made is never replaced by another.
    expect((await made(hold, { repoId: 8, issue: 1 })).body).toMatchObject({
      made: { repoId: 7, commit: "abc", issue: 1 },
    });
    await made(hold, { agentId: ACCOUNTS.agent, sessionId: "s1" }, "done");
    expect((await press()).body).toMatchObject({
      hold: null,
      proposal: { state: "started" },
    });
    expect((await call(await signedIn(), "GET", "/proposals")).body).toEqual(
      [],
    );
  });

  it("keeps the first press's time while the repository is the same, so what it made still reads as its own", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await press();
    const pressedAt = Number(at(first.body, "proposal", "pressedAt"));
    // The repository was made and its answer lost: nothing recorded, and only the budget changes.
    await made(at(first.body, "hold"), {}, "stopped");
    while (Date.now() <= pressedAt)
      await new Promise((resolve) => setTimeout(resolve, 2));
    const again = await press({ ...PLAN, budget: 30_000_000 });
    expect(at(again.body, "proposal", "pressedAt")).toBe(pressedAt);
    await made(at(again.body, "hold"), {}, "stopped");
    // Another repository is another press: one made before it isn't this start's.
    const other = await press({
      ...PLAN,
      repository: { ...PLAN.repository, name: "lisbon-streets" },
    });
    expect(Number(at(other.body, "proposal", "pressedAt"))).toBeGreaterThan(
      pressedAt,
    );
  });

  it("may change what isn't made yet, such as a name that was taken, and nothing that is", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const first = await press();
    await made(at(first.body, "hold"), {}, "stopped");
    const renamed: Proposal.Plan = {
      ...PLAN,
      repository: { ...PLAN.repository, name: "lisbon-streets" },
    };
    const second = await press(renamed);
    expect(second.status).toBe(200);
    await made(at(second.body, "hold"), { repoId: 7 }, "stopped");
    expect(await press(PLAN)).toMatchObject({
      status: 409,
      type: "proposal-changed",
    });
    const third = await press({ ...renamed, budget: 30_000_000 });
    expect(third.status).toBe(200);
    await made(at(third.body, "hold"), { agentId: ACCOUNTS.agent }, "stopped");
    // The lead has its budget now: a press can't raise it.
    expect(await press({ ...renamed, budget: 90_000_000 })).toMatchObject({
      status: 409,
      type: "proposal-changed",
    });
  });

  it("refuses a plan with a part missing or outside its limits", async () => {
    await makeWorld(SESSION_FIXTURES.start);
    const bad: readonly unknown[] = [
      { ...PLAN, budget: null },
      { ...PLAN, budget: 0 },
      { ...PLAN, place: null },
      { ...PLAN, words: "  " },
      { ...PLAN, lead: "two--hyphens" },
      { ...PLAN, files: ["../outside"] },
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
