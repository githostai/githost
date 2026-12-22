// What a connected chat proposes (program-tools.ts): what's stored is what the chat says, whole, with the page's
// own defaults, and nothing is said to be started until it is.
import {
  OBJECT_WITHIN_MS,
  SERVICE_WITHIN_MS,
} from "@githost/lib/answer-within";
import type * as Proposal from "@githost/auth/proposal";
import { AMOUNT, nameFrom } from "@githost/auth/proposal-defaults";
import { filesIn } from "@githost/auth/proposal-words";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeWorld, type Answer, type Sent } from "./fakes.ts";
import { PROPOSAL } from "./proposal.ts";
import { at, callTool, rpc } from "./rpc.ts";

const WORDS = "I want a site where people can look up old street names.";

/** GET /claude where githost can run a new agent of theirs. */
const KEPT = {
  containers: true,
  credential: { state: "kept", secret: "CLAUDE_CODE_OAUTH_TOKEN" },
};

/** An Account keeping one proposal: `as` to begin with; a write answers what it was asked, and a press starts it. */
function account(
  as: Proposal.View = PROPOSAL,
  claude: unknown = KEPT,
  inCodespaces: unknown = null,
  /** What each look after the press answers, the last again after that. */
  after: readonly Answer[] = [],
): (s: Sent) => Answer {
  let plan: unknown;
  let looks = 0;
  return (s) => {
    if (s.path.startsWith("/claude")) return { status: 200, body: claude };
    if (s.path === "/runners")
      return {
        status: 200,
        body: { runners: [], removed: [], codespaces: [], inCodespaces },
      };
    if (s.path.endsWith("/plan")) {
      plan = at(s.body, "plan");
      return { status: 200, body: { ...as, plan, state: "starting" } };
    }
    if (s.method === "GET" && plan !== undefined)
      return (
        after[Math.min(looks++, after.length - 1)] ?? {
          status: 200,
          body: { ...as, plan, state: "started" },
        }
      );
    if (s.method === "GET") return { status: 200, body: as };
    const ask: unknown = s.method === "PUT" ? at(s.body, "ask") : s.body;
    if (typeof ask !== "object") return { status: 422, body: {} };
    return { status: 200, body: { ...as, ...ask } };
  };
}

/** Which repositories the person can read, as repo's reads answer: `mona/kiosk`, private, unless `found` says. */
function reads(
  found: readonly { archived: boolean }[] = [{ archived: false }],
) {
  return (): Answer => ({
    status: 200,
    body: {
      asOf: 0,
      unread: { names: [], ids: [] },
      found: found.map((f) => ({
        asked: "mona/kiosk",
        repo: {
          repoId: 501,
          name: "kiosk",
          ownerLogin: "mona",
          visibility: "private",
          ...f,
        },
      })),
    },
  });
}

async function propose(
  args: Readonly<Record<string, unknown>>,
  as?: Proposal.View,
  found?: readonly { archived: boolean }[],
  claude?: unknown,
  inCodespaces?: unknown,
  after?: readonly Answer[],
) {
  const w = fakeWorld({
    account: account(as, claude, inCodespaces, after),
    reads: reads(found),
  });
  const r = await callTool(
    w,
    w.accounts.connector.token,
    "propose_program",
    args,
  );
  return {
    refused: at(r.body, "result", "isError") === true,
    text: String(at(r.body, "result", "content", 0, "text")),
    data: at(r.body, "result", "structuredContent"),
    writes: w
      .repoCalls()
      .filter((c) => c.to === "account" && c.method !== "GET"),
  };
}

describe("propose_program", () => {
  // The waits between looks at a start pass at once, and are kept to be read.
  const waits: number[] = [];
  beforeEach(() => {
    waits.length = 0;
    const real = globalThis.setTimeout;
    // How long a read is given to answer isn't one of them.
    const limits = [OBJECT_WITHIN_MS, SERVICE_WITHIN_MS];
    vi.stubGlobal("setTimeout", (f: () => void, ms = 0) => {
      if (limits.includes(ms)) return real(f, ms);
      if (ms >= 3000) waits.push(ms);
      return real(f, ms >= 3000 ? 0 : ms);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fills in what nobody said as the page does, stores it whole, and says it and its link", async () => {
    const r = await propose({ words: WORDS });
    expect(r.writes.map((c) => [c.method, c.path, c.body])).toEqual([
      [
        "POST",
        "/proposals",
        {
          words: WORDS,
          understood: null,
          repository: {
            owner: "mona",
            name: nameFrom(WORDS),
            visibility: "private",
            exists: false,
          },
          lead: "lead",
          budget: Number(AMOUNT) * 1_000_000,
        },
      ],
    ]);
    // A client that draws nothing has it all in words.
    expect(r.text).toContain("Nothing is made yet");
    expect(r.text).toContain("mona/" + nameFrom(WORDS));
    expect(r.text).toContain("mona/lead");
    expect(r.text).toContain("The most it can spend: $" + AMOUNT);
    expect(r.text).toContain("/new/program?proposal=" + PROPOSAL.id);
    expect(at(r.data, "state")).toBe("open");
    // And in the data, which is all Claude Code gives the model (githost/program#492).
    expect(at(r.data, "says")).toBe(r.text.split("\n{")[0]);
    expect(at(r.data, "says")).toContain("It runs on githost, on their own");
  });

  it("changes only what it's given, over the version it read", async () => {
    const r = await propose({ proposal: PROPOSAL.id, budget_usd: 12.5 });
    expect(r.writes.map((c) => [c.method, c.path, c.body])).toEqual([
      [
        "PUT",
        "/proposals/" + PROPOSAL.id,
        {
          ask: {
            words: PROPOSAL.words,
            understood: null,
            repository: PROPOSAL.repository,
            lead: "lead",
            budget: 12_500_000,
          },
          version: 3,
        },
      ],
    ]);
    expect(r.text).toContain("$12.50");
  });

  it("says how one stands, and changes nothing once it's pressed", async () => {
    const plan: Proposal.Plan = {
      words: PROPOSAL.words,
      understood: null,
      repository: {
        ownerId: 101,
        owner: "mona",
        name: "birds",
        visibility: "public",
        repoId: null,
      },
      files: [],
      lead: "wren",
      budget: 30_000_000,
      place: { place: "githost", runner: null },
    };
    const started: Proposal.View = {
      ...PROPOSAL,
      plan,
      state: "started",
      made: { issue: 1 },
    };
    // What they pressed, where they changed it on the page.
    const is = await propose({ proposal: PROPOSAL.id }, started);
    expect(is.data).toMatchObject({
      state: "started",
      repository: "mona/birds",
      lead: "mona/wren",
      budget_usd: 30,
    });
    expect(String(at(is.data, "issue"))).toMatch(/\/mona\/birds\/issues\/1$/);
    expect(String(at(is.data, "page"))).toMatch(
      new RegExp("/new/program/" + PROPOSAL.id + "$"),
    );
    const late = await propose(
      { proposal: PROPOSAL.id, budget_usd: 90 },
      started,
    );
    expect(late.text).toMatch(
      /^Nothing was changed, or started again\. Started\./,
    );
    const halfway = await propose(
      { proposal: PROPOSAL.id },
      { ...started, state: "starting" },
    );
    expect(halfway.text).toContain("still making it");
    const why = "There's an agent named mona/wren already.";
    const partway = await propose(
      { proposal: PROPOSAL.id },
      { ...started, state: "stopped", stopped: { at: "lead", why } },
    );
    expect(partway.text).toContain(why);
    expect(partway.data).toMatchObject({ state: "stopped", stopped: why });
    expect(at(partway.data, "page")).toBe(at(is.data, "page"));
    const over = await propose(
      { proposal: PROPOSAL.id },
      { ...PROPOSAL, state: "expired" },
    );
    expect(over.text).toContain("run out");
    for (const r of [is, late, halfway, partway, over])
      expect(r.writes).toEqual([]);
  });

  it("proposes it in a repository they have, which they can read, and says Start adds to it", async () => {
    const r = await propose({ words: WORDS, repository: "mona/kiosk" });
    expect(r.refused).toBe(false);
    expect(at(r.writes[0]?.body, "repository")).toEqual({
      owner: "mona",
      name: "kiosk",
      visibility: "private",
      exists: true,
    });
    expect(r.data).toMatchObject({ repository: "mona/kiosk", exists: true });
    expect(r.text).toContain("In mona/kiosk, which they have");
    expect(r.text).not.toContain("a new private repository");
    // Changed afterwards, it stays in that repository until a new one's name is given.
    const had = {
      ...PROPOSAL,
      repository: {
        owner: "mona",
        name: "kiosk",
        visibility: "private",
        exists: true,
      },
    } satisfies Proposal.View;
    const kept = await propose({ proposal: PROPOSAL.id, budget_usd: 5 }, had);
    expect(at(kept.writes[0]?.body, "ask", "repository", "exists")).toBe(true);
    const moved = await propose(
      { proposal: PROPOSAL.id, name: "kiosk-two" },
      had,
    );
    expect(at(moved.writes[0]?.body, "ask", "repository")).toMatchObject({
      name: "kiosk-two",
      exists: false,
    });
    for (const [found, why] of [
      [[], /no repository mona\/kiosk they can read/],
      [[{ archived: true }], /archived/],
    ] as const) {
      const no = await propose(
        { words: WORDS, repository: "mona/kiosk" },
        undefined,
        found,
      );
      expect([no.refused, no.writes]).toEqual([true, []]);
      expect(no.text).toMatch(why);
    }
    const both = await propose({
      words: WORDS,
      repository: "mona/kiosk",
      name: "x",
    });
    expect(both.text).toMatch(/give one of them/);
  });

  it("starts one they've agreed to, exactly as it was told, on githost", async () => {
    const r = await propose({ proposal: PROPOSAL.id, start: true });
    expect(r.writes.map((c) => [c.method, c.path, c.body])).toEqual([
      [
        "PUT",
        "/proposals/" + PROPOSAL.id + "/plan",
        {
          plan: {
            words: PROPOSAL.words,
            understood: null,
            repository: {
              ownerId: 101,
              owner: "mona",
              name: "field-guide",
              visibility: "private",
              repoId: null,
            },
            files: filesIn("roles"),
            lead: "lead",
            budget: 20_000_000,
            place: { place: "githost", runner: null },
          },
          version: 3,
        },
      ],
    ]);
    // It's answered once it has started, so the chat can say so.
    expect(at(r.data, "state")).toBe("started");
    expect(waits).toEqual([3000]);
    for (const said of [
      "mona/field-guide",
      "at most $20",
      "runs on githost, on their own Claude plan",
    ])
      expect(r.text).toContain(said);
  });

  it("looks again while it's being made, a few times, and says how it stands", async () => {
    const body = { ...PROPOSAL, state: "starting" };
    const started = { ...PROPOSAL, state: "started" };
    const away = { status: 503, body: { type: "unavailable", message: "no" } };
    const start = (...after: Answer[]) =>
      propose(
        { proposal: PROPOSAL.id, start: true },
        undefined,
        undefined,
        undefined,
        undefined,
        after,
      );
    const slow = await start({ status: 200, body });
    expect([slow.refused, at(slow.data, "state")]).toEqual([false, "starting"]);
    expect(waits).toEqual([3000, 4000, 10_000]);
    expect(slow.text).toContain("still making it");
    // A look that fails doesn't say the start did.
    const back = await start(away, { status: 200, body: started });
    expect([back.refused, at(back.data, "state")]).toEqual([false, "started"]);
    // One waiting for a merge is said at once.
    waits.length = 0;
    const made = { byPull: true, pull: 7 };
    const merge = await start({ status: 200, body: { ...body, made } });
    expect(waits).toEqual([3000]);
    expect(at(merge.data, "state")).toBe("starting");
  });

  it("says whose Claude it would use before they agree, a billed key as billed", async () => {
    for (const [secret, claude, words] of [
      ["CLAUDE_CODE_OAUTH_TOKEN", "plan", "on their own Claude plan"],
      ["ANTHROPIC_API_KEY", "api-key", "billed by Anthropic to the API key"],
    ] as const) {
      const r = await propose({ words: WORDS }, undefined, undefined, {
        containers: true,
        credential: { state: "kept", secret },
      });
      expect(at(r.data, "claude")).toBe(claude);
      expect(r.text).toContain(words);
      expect(r.text).toContain("`start: true`");
    }
    const none = await propose({ words: WORDS }, undefined, undefined, {
      containers: true,
      credential: { state: "none" },
    });
    expect(at(none.data, "claude")).toBeUndefined();
    expect(none.text).not.toContain("start: true");
  });

  it("proposes and starts in one go, once the amount is theirs", async () => {
    const r = await propose({ words: WORDS, budget_usd: 15, start: true });
    expect(r.writes.map((c) => c.path)).toEqual([
      "/proposals",
      "/proposals/" + PROPOSAL.id + "/plan",
    ]);
    expect(at(r.writes[1]?.body, "plan")).toMatchObject({
      words: WORDS,
      budget: 15_000_000,
    });
    // Nobody agreed to the amount githost would fill in.
    const unsaid = await propose({ words: WORDS, start: true });
    expect([unsaid.refused, unsaid.writes]).toEqual([true, []]);
    expect(unsaid.text).toMatch(/^budget_usd/);
    const odd = await propose({ proposal: PROPOSAL.id, start: "yes" });
    expect([odd.refused, odd.writes]).toEqual([true, []]);
  });

  it("starts nothing where the page has something to show them first, and says what", async () => {
    const paths = (r: Awaited<ReturnType<typeof propose>>) =>
      r.writes.map((c) => c.path);
    const there = await propose({
      words: WORDS,
      repository: "mona/kiosk",
      budget_usd: 15,
      start: true,
    });
    expect(paths(there)).toEqual(["/proposals"]);
    expect(there.text).toMatch(/^It isn't started[\s\S]*files it would add/);
    for (const [claude, why] of [
      [{ containers: false, credential: null }, /people's own computers/],
      [
        { containers: true, credential: { state: "none" } },
        /no Claude credential/,
      ],
      [
        {
          containers: true,
          credential: { state: "not-chosen", secret: "CLAUDE" },
        },
        /no Claude credential/,
      ],
    ] as const) {
      const r = await propose(
        { proposal: PROPOSAL.id, start: true },
        undefined,
        undefined,
        claude,
      );
      expect(r.writes).toEqual([]);
      expect(at(r.data, "state")).toBe("open");
      expect(r.text).toMatch(why);
      expect(r.text).toContain("/new/program?proposal=" + PROPOSAL.id);
    }
  });

  it("starts it in their codespaces where githost has no Claude credential, and only in one that's ready", async () => {
    const none = { containers: true, credential: { state: "none" } };
    const at1 = { name: "wren-1", displayName: "wren" };
    const start = (standing: unknown, claude: unknown = none) =>
      propose(
        { proposal: PROPOSAL.id, start: true },
        undefined,
        undefined,
        claude,
        standing,
      );
    const ready = { state: "ready", wakes: false, at: at1 };
    const there = await start(ready);
    expect(at(there.writes[0]?.body, "plan", "place")).toEqual({
      place: "codespaces",
      runner: null,
    });
    expect(there.text).toContain(
      "runs in their codespaces, as the Claude they're signed in to there",
    );
    for (const [state, why] of [
      ["sign-in", "nobody is signed in to Claude in wren"],
      ["full", "all of them are full"],
      ["not-standing-by", "change on wren's page"],
    ] as const) {
      const r = await start({ state, at: at1 });
      expect(r.writes, state).toEqual([]);
      expect(r.text).toContain(why);
    }
    // One kept on githost goes first, as on the page.
    const kept = await start(ready, KEPT);
    expect(at(kept.writes[0]?.body, "plan", "place", "place")).toBe("githost");
  });

  it("goes on with one that stopped partway, and presses nothing that's going or done", async () => {
    const plan: Proposal.Plan = {
      words: PROPOSAL.words,
      understood: null,
      repository: {
        ownerId: 101,
        owner: "mona",
        name: "field-guide",
        visibility: "private",
        repoId: null,
      },
      files: [],
      lead: "lead",
      budget: 20_000_000,
      place: { place: "githost", runner: null },
    };
    const stopped: Proposal.View = {
      ...PROPOSAL,
      plan,
      state: "stopped",
      stopped: { at: "form", why: "No key." },
    };
    const on = await propose({ proposal: PROPOSAL.id, start: true }, stopped);
    expect(on.writes.map((c) => at(c.body, "plan"))).toEqual([plan]);
    // A change belongs on its page, so it isn't passed over in silence.
    const changed = await propose(
      { proposal: PROPOSAL.id, lead: "wren", start: true },
      stopped,
    );
    expect(changed.writes).toEqual([]);
    expect(changed.text).toMatch(/^Nothing was changed, or started again/);
    for (const state of ["starting", "started", "expired"] as const) {
      const r = await propose(
        { proposal: PROPOSAL.id, start: true },
        { ...stopped, stopped: null, state },
      );
      expect(r.writes).toEqual([]);
    }
  });

  it("writes nothing it can't stand behind, and says what would do", async () => {
    for (const [args, why] of [
      [{}, /^words/],
      [
        { words: "\u79c1\u306e\u5ead\u306e\u8a18\u9332" },
        /^name: nothing in their words/,
      ],
      [
        { words: WORDS, name: "kiosk" },
        /mona\/kiosk already[\s\S]*`repository`: "mona\/kiosk"/,
      ],
      [
        { words: WORDS, lead: "scout" },
        /^lead: there's an agent named mona\/scout/,
      ],
      [{ words: WORDS, budget_usd: 0.001 }, /^budget_usd/],
      [{ words: WORDS, visibility: "secret" }, /visibility/],
      [{ proposal: "nope" }, /^proposal/],
    ] as const) {
      const r = await propose(args);
      expect([r.refused, r.writes], JSON.stringify(args)).toEqual([true, []]);
      expect(r.text).toMatch(why);
    }
  });

  it("names its view only to a client that draws views", async () => {
    const w = fakeWorld();
    const { token } = w.accounts.connector;
    const listed = async (extensions: object) => {
      const r = await rpc(w, {
        token,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": { extensions },
          },
        },
      });
      const tools = at(r.body, "result", "tools");
      return (Array.isArray(tools) ? tools : []).find(
        (t: unknown) => at(t, "name") === "propose_program",
      ) as unknown;
    };
    expect(
      at(
        await listed({ "io.modelcontextprotocol/ui": {} }),
        "_meta",
        "ui",
        "resourceUri",
      ),
    ).toBe("ui://githost/program");
    const plain = await listed({});
    expect(at(plain, "name")).toBe("propose_program");
    expect(at(plain, "_meta")).toBeUndefined();
  });
});
